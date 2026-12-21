/**
 * Kimi Code subagent provider over the official Agent Client Protocol (ACP).
 *
 * 设计参照 `@deepseek-ai/dsh-subagent-codex`：
 *  - 每次 run 起一个 `kimi acp` 子进程，stdout 只承载 ACP 的 NDJSON；
 *  - 先 initialize、再 session/new，成功后才“发布”run；
 *  - 支持模型/思考档/权限档的会话内配置；
 *  - 声明 client fs 能力，让 Kimi 的文件读写回到 DSH 侧执行（沙箱边界）；
 *  - 取消走 ACP 的 session/cancel，不直接杀进程；
 *  - 权限询问可回环到 DSH 的用户提问通道（`permissionMode: ask`）。
 *
 * 测试与开发说明见仓库 README.md 与 test/。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import z from '@deepseek-ai/schemastery';
import {
  NO_START_CAPABILITIES,
  assertPositiveFinite,
  assertUsableCwd,
  settleRunResult,
  subprocessRunHandle,
} from '@deepseek-ai/dsh-subagent';
import { brandString } from '@deepseek-ai/dsh-brand';

import { defaultRunsFile, mountRunRoutes, RunRegistry } from './runs.js';
import {
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  DEFAULT_KEEPALIVE_MS,
  KeepaliveManager,
  defaultKeepaliveFile,
} from './keepalive.js';
import { configOptionsToChoices } from './config-options.js';
import { fetchKimiQuota, formatQuota } from './quota.js';
import { createAgentRecordStore } from './agent-records.js';
import {
  buildSessionReport,
  formatSessionDetail,
  formatSessionList,
  listCwd,
  normalizeDir,
  resolveSessionOrigin,
} from './sessions.js';

/** 从本包 package.json 读取版本，避免多处硬编码漂移。 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

/** 默认释放宽限（与 codex provider 保持一致）。 */
const DEFAULT_DISPOSE_GRACE_MS = 3000;
/** 面板“停止”后等待 ACP `session/cancel` 的宽限；超时则强制结束子进程。 */
const DEFAULT_CANCEL_GRACE_MS = 1500;
/** configOptions（模型/思考/权限档选项）的缓存有效期：10 分钟。 */
const CONFIG_OPTIONS_TTL_MS = 10 * 60 * 1000;
/** 账号额度查询缓存：30 秒，避免模型连续调用时反复打本地 server。 */
const QUOTA_TTL_MS = 30 * 1000;
/** 批准询问的默认超时；超时按拒绝处理（fail closed）。0 = 不超时。 */
const DEFAULT_PERMISSION_TIMEOUT_MS = 180000;
/** 保活心跳的固定短消息：不要求 Kimi 做任何工作，只把前缀留在缓存窗口里。 */
const KEEPALIVE_PROMPT = 'This is an automated cache keepalive. Reply with exactly "OK". Do not call tools.';
/** 单次心跳的等待上限；超时就释放 ACP 进程，避免占住会话。 */
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 120000;
/** `/compact` 的等待上限；压缩在 Kimi 侧异步执行，必须等完成事件再拆进程。 */
const DEFAULT_COMPACT_TIMEOUT_MS = 10 * 60 * 1000;

/** 是否是一个只包含 `/compact`（可带自定义压缩指令）的命令提示。 */
export function isCompactCommand(texts) {
  if (!Array.isArray(texts)) return false;
  const first = texts.find((text) => typeof text === 'string' && text.trim().length > 0);
  return first !== undefined && /^\/compact(?:\s|$)/i.test(first.trim());
}

/**
 * 从 Kimi 的流式文字判断压缩状态。
 * Kimi 没有结构化 compaction 事件；完成/取消/阻塞都通过自然语言文本返回。
 */
export function classifyCompactionText(text) {
  const value = String(text ?? '').toLowerCase();
  if (/compaction completed\.?/.test(value)) return 'completed';
  if (/compaction (?:was )?(?:cancelled|canceled)\.?/.test(value)) return 'cancelled';
  if (/compaction (?:is )?blocked|context compaction is already running|compaction already running/.test(value)) {
    return 'blocked';
  }
  if (/compaction failed|failed to compact/.test(value)) return 'failed';
  return undefined;
}

/** 规范化 AgentSwarm 控制参数；off 时强制并发上限为 1。 */
export function resolveSwarmPolicy({
  mode,
  maxSubagents,
  fallbackMode = 'auto',
  fallbackMax = DEFAULT_SWARM_MAX_CONCURRENCY,
} = {}) {
  const requestedMode = KIMI_SWARM_MODES.includes(mode) ? mode : fallbackMode;
  const requestedMax = Number(maxSubagents);
  const normalizedMax = Number.isInteger(requestedMax) && requestedMax >= 1 && requestedMax <= MAX_SWARM_SUBAGENTS
    ? requestedMax
    : fallbackMax;
  return {
    mode: requestedMode,
    maxSubagents: requestedMode === 'off' ? 1 : normalizedMax,
  };
}

/**
 * 把 swarm 策略变成发给 Kimi 的硬短指令。
 * AgentSwarm 只能由 Kimi 用户侧开启；这里控制的是模型是否使用、以及并发/总量上限。
 */
export function buildSwarmPrompt(texts, { compactRequested = false, tracked = true, policy } = {}) {
  if (!tracked || compactRequested || !Array.isArray(texts)) return texts;
  const lines = [];
  if (policy?.mode === 'off') {
    lines.push('Do not call AgentSwarm or Agent, and do not start any parallel or background subagents.');
    lines.push('Complete this task in the main agent only.');
  } else {
    if (policy?.mode === 'on') {
      lines.push('You may use AgentSwarm for genuinely independent subtasks.');
    }
    if (Number.isInteger(policy?.maxSubagents)) {
      lines.push(`Use at most ${policy.maxSubagents} subagents in total for this task.`);
    }
  }
  if (lines.length === 0) return texts;
  return [`[Execution constraint]\n${lines.join('\n')}\n[/Execution constraint]`, ...texts];
}

/** 把 swarm 并发上限写入子进程环境；Kimi 0.18+ 会识别该变量。 */
export function swarmEnvironment(env, policy) {
  const result = { ...(env ?? {}) };
  if (Number.isInteger(policy?.maxSubagents)) {
    result.KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY = String(policy.maxSubagents);
  }
  return result;
}
/** Kimi 的权限档（ACP `modes`）。 */
const KIMI_MODES = ['plan', 'default', 'auto', 'yolo'];
/** Kimi 的思考档。 */
const KIMI_THINKING = ['low', 'high', 'max'];
/** 对 Kimi 授权询问的应答策略。 */
const KIMI_PERMISSION_MODES = ['reject', 'allow', 'ask'];
/** Kimi AgentSwarm 控制模式。 */
const KIMI_SWARM_MODES = ['auto', 'off', 'on'];
/** 默认最多同时运行 2 个 swarm 子代理，避免一次研究任务打爆 5 小时限额。 */
const DEFAULT_SWARM_MAX_CONCURRENCY = 2;
/** AgentSwarm 官方上限。 */
const MAX_SWARM_SUBAGENTS = 128;
/** 旧配置字段的取值（仅用于兼容旧 profile；会话选择已改为每次调用的 `session` 参数）。 */
const KIMI_SESSION_MODES = ['new', 'auto', 'fixed'];
/** 用户提问里承载 Kimi 授权决策的 question id。 */
const PERMISSION_QUESTION_ID = 'kimi-permission';
/** 授权卡片的动作标签（与 ACP option kind 一一对应）。 */
const PERMISSION_LABELS = {
  approve: 'Approve once',
  always: 'Approve for this session',
  reject: 'Reject',
};

/** 流式事件落盘上限：单段文字/思考、单个工具字段、事件条数。 */
const MAX_EVENT_TEXT_CHARS = 12000;
const MAX_EVENT_VALUE_CHARS = 20000;
const MAX_EVENTS = 120;
/** 文字/思考块的补丁节流（毫秒）；工具与 plan 变化立即写。 */
const STREAM_PATCH_MS = 150;

/** 截断单段文字并标记。 */
function clipEventText(text, max = MAX_EVENT_TEXT_CHARS) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]`;
}

/** 深拷贝并按字符数截断 JSON 安全的工具字段（diff/命令输出可能很长）。 */
function clipEventValue(value, max = MAX_EVENT_VALUE_CHARS) {
  if (typeof value === 'string') return clipEventText(value, max);
  if (Array.isArray(value)) return value.map((item) => clipEventValue(item, max));
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = clipEventValue(item, max);
    return result;
  }
  return value;
}

/** 默认可执行文件位置：~/.kimi-code/bin/kimi.exe（Windows）或 PATH 中的 kimi。 */
function defaultExecutable() {
  const win = join(homedir(), '.kimi-code', 'bin', 'kimi.exe');
  if (existsSync(win)) return win;
  return 'kimi';
}

/** 把 ACP stopReason 映射为共享 subagent 的终止语义。 */
function stopReasonOf(reason) {
  switch (reason) {
    case 'end_turn':
      return 'completed';
    case 'max_tokens':
      return 'max-tokens';
    default:
      return undefined;
  }
}

/** 未登录（ACP -32000 / auth_required）的可操作诊断。 */
export function isAuthRequired(error) {
  if (error === undefined || error === null) return false;
  if (error.code === -32000) return true;
  return /auth[_-]?required/i.test(String(error.message ?? ''));
}

/**
 * 把启动/执行阶段的 ACP 失败翻译成面向模型与用户的固定事实。
 * @param stage 失败阶段
 * @param error 原始错误
 */
export function describeAcpFailure(stage, error) {
  const message = error instanceof Error ? error.message : String(error?.message ?? error);
  if (isAuthRequired(error)) {
    return `Kimi Code is not signed in (${stage}: ACP -32000 auth_required). Run \`kimi\` once in a terminal, finish the login, then retry.`;
  }
  if (error?.code === -32602 && /unknown configId/i.test(message)) {
    return `Kimi rejected a session config option (${stage}); its configOptions ids changed. Leave model/thinking/mode unset or update the provider config.`;
  }
  if (error?.code === -32601) {
    return `Kimi does not implement the requested ACP method (${stage}): ${message}`;
  }
  return message;
}

/**
 * ACP 传输层：JSON-RPC 2.0 over NDJSON（每行一个消息）。
 * 处理三类输入：请求的响应、agent 通知（session/update）、agent 反向请求。
 */
class AcpWire {
  #stdin;
  #pending = new Map();
  #buffer = '';
  #nextId = 1;
  #closed = false;
  #onUpdate;
  #onRequest;
  #sessionId;
  #messages = [];
  #currentMessageId;
  #currentText = '';

  constructor(stdin, stdout, { onUpdate, onRequest }) {
    this.#stdin = stdin;
    this.#onUpdate = onUpdate;
    this.#onRequest = onRequest;
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk) => this.#consume(chunk));
    stdout.on('error', () => this.#failAll(new Error('subagent-kimi: ACP stream error')));
  }

  get closed() {
    return this.#closed;
  }

  /** 当前 ACP 会话 id（configure/prompt 之后才有值）。 */
  get sessionId() {
    return this.#sessionId;
  }

  #consume(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // 非协议行（Kimi 理论上不写 stdout，容错忽略）
      }
      void this.#dispatch(message);
    }
  }

  async #dispatch(message) {
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) {
        const error = new Error(
          `subagent-kimi: ACP ${pending.method} failed: ${message.error.message ?? 'unknown'}`,
        );
        error.code = message.error.code;
        error.data = message.error.data;
        pending.reject(error);
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method === 'session/update') {
      const update = message.params?.update;
      if (update === undefined) return;
      if (this.#sessionId !== undefined && message.params.sessionId !== this.#sessionId) return;
      this.#onUpdate?.(update);
      return;
    }

    if (message.id !== undefined && message.method !== undefined) {
      try {
        const result = await this.#onRequest(message.method, message.params ?? {});
        this.#write({ jsonrpc: '2.0', id: message.id, result });
      } catch (error) {
        this.#write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  }

  #write(message) {
    if (this.#closed) return;
    try {
      this.#stdin.write(JSON.stringify(message) + '\n');
    } catch {
      /* 子进程已退出 */
    }
  }

  request(method, params, { timeoutMs } = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(new Error('subagent-kimi: ACP connection is closed'));
        return;
      }
      const entry = { resolve, reject, method };
      this.#pending.set(id, entry);
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`subagent-kimi: ACP ${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  /** 记录会话与流式文本（按 messageId 分组成多条消息）。 */
  setSession(sessionId) {
    this.#sessionId = sessionId;
  }

  appendChunk(update) {
    const text = update?.content?.text;
    if (typeof text !== 'string' || text.length === 0) return;
    const id = update.messageId ?? null;
    if (this.#currentMessageId === undefined) this.#currentMessageId = id;
    else if (id !== null && this.#currentMessageId !== null && id !== this.#currentMessageId) {
      this.flushMessage();
      this.#currentMessageId = id;
    }
    this.#currentText += text;
  }

  flushMessage() {
    const text = this.#currentText.trim();
    if (text.length > 0) this.#messages.push(text);
    this.#currentText = '';
  }

  /** 全部 assistant 文本，最后一条消息优先（与 codex 的取舍一致）。 */
  collectOutput() {
    this.flushMessage();
    const last = this.#messages.at(-1);
    return last === undefined ? [] : [{ type: 'text', text: last }];
  }

  collectAllOutput() {
    this.flushMessage();
    return this.#messages.map((text) => ({ type: 'text', text }));
  }

  close() {
    this.#closed = true;
    this.#failAll(new Error('subagent-kimi: ACP connection closed'));
  }

  #failAll(error) {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(error);
    }
  }
}

/** 读取文件（供 ACP `fs/read_text_file` 反向请求使用）。 */
function handleReadTextFile(params) {
  const path = params.path;
  if (typeof path !== 'string' || path.length === 0) throw new Error('fs/read_text_file: missing path');
  const raw = readFileSync(path, 'utf8');
  if (typeof params.limit === 'number') {
    const start = typeof params.line === 'number' ? Math.max(0, params.line - 1) : 0;
    return { content: raw.split('\n').slice(start, start + params.limit).join('\n') };
  }
  return { content: raw };
}

/** 写入文件（供 ACP `fs/write_text_file` 反向请求使用）。 */
function handleWriteTextFile(params) {
  const path = params.path;
  if (typeof path !== 'string' || path.length === 0) throw new Error('fs/write_text_file: missing path');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, params.content ?? '', 'utf8');
  return {};
}

/**
 * 结束 ACP 子进程：先 EOF 让 Kimi 自己收尾/落盘，宽限期内没退出才强杀。
 *
 * Windows 的 subprocess provider 的 `terminate()` 是立即终止；如果紧跟在
 * `session/prompt` 之后调用，Kimi 可能来不及把 `state.json` 从 tmp 重命名，
 * 新建的会话就不会出现在 `session/list` 里（下次无法 resume）。
 */
async function shutdownSubprocess(child, graceMs) {
  try {
    child.stdin?.end();
  } catch {
    /* already closed */
  }
  const exited = await Promise.race([
    child
      .waitForExit()
      .then(() => true)
      .catch(() => true),
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      timer.unref?.();
    }),
  ]);
  if (!exited) {
    try {
      child.terminate();
    } catch {
      /* already gone */
    }
  }
  try {
    await child.waitForExit();
  } catch {
    /* teardown failure is not fatal here */
  }
  await child.done?.catch?.(() => {});
}

/** 提取工具调用里的可读摘要（用于授权卡片与活动诊断）。 */
function describeToolCall(toolCall) {
  const title = typeof toolCall?.title === 'string' && toolCall.title.trim().length > 0
    ? toolCall.title.trim()
    : 'tool';
  const details = [];
  for (const item of toolCall?.content ?? []) {
    if (item?.type === 'content' && typeof item.content?.text === 'string') details.push(item.content.text.trim());
    else if (item?.type === 'diff') details.push(`${String(item.path ?? '')} (diff)`);
    else if (item?.type === 'terminal') details.push(`terminal ${String(item.terminalId ?? '')}`);
  }
  return { title, detail: details.filter((text) => text.length > 0).join('\n') };
}

/** 按 ACP option kind 选择首选项。 */
function optionOfKind(options, kind) {
  return options.find((option) => option?.kind === kind);
}

/** 用共享的 ACP 结果词汇构造“选中/取消”。 */
function selectedOutcome(option) {
  return option === undefined
    ? { outcome: { outcome: 'cancelled' } }
    : { outcome: { outcome: 'selected', optionId: option.optionId } };
}

/**
 * 把 Kimi 的授权询问呈现为 DSH 用户提问卡片，并把用户选择映射回 ACP。
 * 任何失败（无 UI、非根 agent、超时、取消）都 fail closed 为 cancelled。
 */
async function askUserForPermission(spec, params, activity, state) {
  const service = spec.userQuestions?.();
  if (service === undefined || typeof service.ask !== 'function') {
    activity.notes.push('permissionMode=ask but the user-questions service is not composed; failing closed');
    return { outcome: { outcome: 'cancelled' } };
  }
  const options = Array.isArray(params.options) ? params.options : [];
  const allowOnce = optionOfKind(options, 'allow_once');
  const allowAlways = optionOfKind(options, 'allow_always');
  const rejectOption = optionOfKind(options, 'reject_once') ?? optionOfKind(options, 'reject_always') ?? options.find(
    (option) => String(option?.kind ?? '').startsWith('reject'),
  );
  if (allowOnce === undefined && allowAlways === undefined) {
    activity.notes.push('Kimi asked for permission without any allow option; failing closed');
    return { outcome: { outcome: 'cancelled' } };
  }

  const { title, detail } = describeToolCall(params.toolCall);
  const actions = {
    approve: PERMISSION_LABELS.approve,
    reject: PERMISSION_LABELS.reject,
    ...(allowAlways === undefined ? {} : { always: PERMISSION_LABELS.always }),
  };
  const questionOptions = [
    {
      label: actions.approve,
      description: 'Allow this single Kimi tool call.',
    },
    {
      label: actions.reject,
      description: 'Deny it; Kimi is told the action was cancelled.',
    },
  ];
  if (actions.always !== undefined) {
    questionOptions.push({
      label: actions.always,
      description: 'Allow this and later Kimi tool calls in this run without asking again.',
    });
  }

  const question = {
    id: PERMISSION_QUESTION_ID,
    header: 'Kimi approval',
    question: `Kimi wants to run a tool: ${title}. Allow it?`,
    detail: detail.length > 0 ? detail : `Kimi requested permission for "${title}".`,
    options: questionOptions,
    intent: {
      kind: 'approval',
      approve: actions.approve,
      reject: actions.reject,
      ...(actions.always === undefined ? {} : { always: actions.always }),
      subject: { name: 'Kimi Code' },
      display: {
        question: {
          en: `Kimi wants to run: ${title}. Allow it?`,
          zh: `Kimi 想执行：${title}。是否允许？`,
        },
        detail: {
          en: detail.length > 0 ? detail : `Kimi requested permission for "${title}".`,
          zh: `Kimi 的授权询问来自工具调用：${title}。允许后它会在当前工作目录继续执行。`,
        },
        approve: { en: actions.approve, zh: '允许一次' },
      },
    },
  };

  const askController = new AbortController();
  const onRunAbort = () => askController.abort(new Error('subagent-kimi: run cancelled during approval'));
  if (spec.abortSignal?.aborted === true) askController.abort(spec.abortSignal.reason);
  else spec.abortSignal?.addEventListener('abort', onRunAbort, { once: true });
  const timeoutMs = spec.permissionTimeoutMs;
  const timer = timeoutMs > 0
    ? setTimeout(() => askController.abort(new Error('subagent-kimi: approval timed out')), timeoutMs)
    : undefined;

  try {
    const answer = await service.ask({
      agent: spec.parent,
      questions: [question],
      signal: askController.signal,
    });
    const item = (answer?.answers ?? []).find((entry) => entry.id === PERMISSION_QUESTION_ID);
    const selected = item?.selected?.[0];
    if (selected === actions.approve) return selectedOutcome(allowOnce ?? allowAlways);
    if (actions.always !== undefined && selected === actions.always) {
      state.autoApproveAll = true;
      return selectedOutcome(allowAlways);
    }
    if (selected === undefined && typeof item?.custom === 'string' && item.custom.length > 0) {
      activity.notes.push(`user replied to the Kimi approval with custom text: ${item.custom.slice(0, 200)}`);
    }
    return { outcome: { outcome: 'cancelled' } };
  } catch (error) {
    activity.notes.push(
      `approval could not be answered (${error instanceof Error ? error.message : String(error)}); failing closed`,
    );
    return { outcome: { outcome: 'cancelled' } };
  } finally {
    clearTimeout(timer);
    spec.abortSignal?.removeEventListener('abort', onRunAbort);
  }
}

/** 恢复一个既有 Kimi 会话（不回放历史；比 session/load 更适合一次性委派）。 */
async function resumeKimiSession(wire, spec, sessionId) {
  return await wire.request(
    'session/resume',
    { sessionId, cwd: spec.cwd, mcpServers: spec.mcpServers },
    { timeoutMs: spec.startupTimeoutMs },
  );
}

/**
 * 列出 Kimi 的全部会话（不按 cwd 过滤），供 `kimi_sessions` 与模型选择。
 * 每次调用起一个短命的 `kimi acp`；失败由调用方降级为“台账目录”。
 */
async function listKimiSessions(spec) {
  const child = spec.spawn({
    argv: [spec.executable, 'acp'],
    cwd: spec.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: spec.disposeGraceMs,
    env: spec.env,
  });
  const wire = new AcpWire(child.stdin, child.stdout, {
    onUpdate: () => {},
    onRequest: async (method) => {
      throw new Error(`subagent-kimi: ${method} is not supported during session listing`);
    },
  });
  try {
    await wire.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'DeepSeek Harness', version: VERSION },
        clientCapabilities: {},
      },
      { timeoutMs: spec.startupTimeoutMs },
    );
    const sessions = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const listed = await wire.request(
        'session/list',
        cursor === undefined ? {} : { cursor },
        { timeoutMs: spec.startupTimeoutMs },
      );
      for (const item of listed.sessions ?? []) {
        if (item !== null && typeof item === 'object' && typeof item.sessionId === 'string') sessions.push(item);
      }
      cursor = typeof listed.nextCursor === 'string' && listed.nextCursor.length > 0 ? listed.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    return sessions;
  } finally {
    wire.close();
    await shutdownSubprocess(child, spec.disposeGraceMs);
  }
}

/**
 * 把模型传入的 `session` 参数解析成会话策略：
 *  - `new` / 省略：新建；
 *  - `latest`（兼容 `auto`）：复用该 cwd 下最近的会话；
 *  - 其他字符串：固定 session id。
 */
export function parseSessionChoice(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return { kind: 'new' };
  const text = value.trim();
  if (text === 'new') return { kind: 'new' };
  if (text === 'latest' || text === 'auto') return { kind: 'latest' };
  return { kind: 'id', id: text };
}

/**
 * 打开一次 run 的 ACP 会话：按模型给出的策略新建、复用该 cwd 下最近的会话，
 * 或恢复指定 `sessionId`。成功后会话已被 claim，避免同 provider 并发使用同一会话。
 *
 * @returns 会话 id、是否恢复、以及会话的 configOptions
 */
async function openSession(wire, spec, activity) {
  const choice = spec.session ?? { kind: 'new' };

  if (choice.kind === 'id') {
    if (!spec.claimSession(choice.id)) {
      throw new Error(`subagent-kimi: Kimi session ${choice.id} is already running in this provider`);
    }
    try {
      const resumed = await resumeKimiSession(wire, spec, choice.id);
      return { sessionId: choice.id, resumed: true, configOptions: resumed.configOptions ?? [] };
    } catch (error) {
      spec.releaseSession(choice.id);
      throw error;
    }
  }

  if (choice.kind === 'latest') {
    let candidates = [];
    try {
      const listed = await wire.request(
        'session/list',
        { cwd: spec.cwd },
        { timeoutMs: spec.startupTimeoutMs },
      );
      candidates = (listed.sessions ?? [])
        .filter((session) => typeof session?.sessionId === 'string' && session.sessionId.length > 0)
        .filter((session) => !spec.isSessionActive(session.sessionId))
        .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));
    } catch (error) {
      activity.notes.push(
        `session/list failed, starting a new Kimi session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const candidate of candidates) {
      if (!spec.claimSession(candidate.sessionId)) continue;
      try {
        const resumed = await resumeKimiSession(wire, spec, candidate.sessionId);
        activity.notes.push(`resumed Kimi session ${candidate.sessionId} for this cwd`);
        return { sessionId: candidate.sessionId, resumed: true, configOptions: resumed.configOptions ?? [] };
      } catch (error) {
        spec.releaseSession(candidate.sessionId);
        activity.notes.push(
          `session/resume failed for ${candidate.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  const created = await wire.request(
    'session/new',
    { cwd: spec.cwd, mcpServers: spec.mcpServers },
    { timeoutMs: spec.startupTimeoutMs },
  );
  const sessionId = created.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('subagent-kimi: session/new returned no sessionId');
  }
  if (!spec.claimSession(sessionId)) {
    throw new Error(`subagent-kimi: Kimi session ${sessionId} is already running in this provider`);
  }
  return { sessionId, resumed: false, configOptions: created.configOptions ?? [] };
}

/**
 * 启动一次 `kimi acp` 运行。
 * @param request 共享 subagent 请求（prompt / cwd / signal）
 * @param spec    已解析的 provider 配置与进程服务
 */
async function startKimiRun(request, spec) {
  const texts = [];
  for (const block of request.prompt) {
    if (block.type !== 'text') throw new Error('subagent-kimi: the one-shot task must contain only text blocks');
    texts.push(block.text);
  }
  if (texts.length === 0 || texts.every((text) => text.trim().length === 0)) {
    throw new Error('subagent-kimi: the one-shot task must not be empty');
  }

  const runAbort = new AbortController();
  let cancelTimer;
  let forceClosed = false;
  let runSettled = false;
  const markSettled = () => {
    runSettled = true;
    if (cancelTimer !== undefined) {
      clearTimeout(cancelTimer);
      cancelTimer = undefined;
    }
  };
  const forceClose = () => {
    if (runSettled || forceClosed) return;
    forceClosed = true;
    activity.notes.push(
      `Kimi did not acknowledge session/cancel within ${spec.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS} ms; the ACP process was terminated.`,
    );
    wire.close();
    try {
      child.terminate();
    } catch {
      /* already gone */
    }
  };
  const onAbort = () => {
    if (runAbort.signal.aborted) return;
    runAbort.abort(new Error('subagent-kimi: run cancelled locally'));
    if (wire.sessionId !== undefined) wire.notify('session/cancel', { sessionId: wire.sessionId });
  };
  /**
   * 面板“停止”：先走 ACP 的 session/cancel；Kimi 若卡在生成中不响应，
   * 宽限期后强制关闭进程，保证按钮是“立即停止”而不是“请求停止”。
   */
  const requestCancel = () => {
    if (runAbort.signal.aborted) return;
    onAbort();
    if (cancelTimer === undefined) {
      cancelTimer = setTimeout(forceClose, spec.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
      cancelTimer.unref?.();
    }
  };

  // 运行台账：Client 面板用它展示当前状态与历史（外部 provider 没有本地 Session）。
  // 保活心跳不写台账：它是内部维护请求，不应该出现在用户的消息列表里。
  const tracked = spec.trackRun !== false;
  const runId = brandString(randomUUID());
  if (tracked) {
    spec.recordRun?.({
      id: runId,
      label: typeof request.label === 'string' ? request.label : '',
      prompt: texts.join('\n\n'),
      cwd: spec.cwd,
      parentSessionId: typeof request.parentSessionId === 'string' && request.parentSessionId.length > 0
        ? request.parentSessionId
        : (request.parent?.id === undefined ? undefined : String(request.parent.id)),
      startedAt: Date.now(),
      status: 'starting',
      model: spec.model,
      mode: spec.mode,
      thinking: spec.thinking,
      permissionMode: spec.permissionMode,
      mcpServers: Array.isArray(spec.mcpServerNames) ? [...spec.mcpServerNames] : [],
      tools: [],
    });
  }
  const patchRun = (patch) => {
    if (tracked) spec.patchRun?.(runId, patch);
  };

  /** 一次 run 内采集到的会话事实，用于授权决策、诊断与 UI 事件流。 */
  const activity = {
    tools: new Map(),
    toolEvents: new Map(),
    events: [],
    plan: undefined,
    usage: undefined,
    title: undefined,
    notes: [],
    failure: undefined,
  };
  const permissionState = { autoApproveAll: false };

  /**
   * `/compact` 是异步命令：`session/prompt` 只表示“压缩已启动”，完成/取消/阻塞
   * 会稍后以 assistant 文字返回。进程必须活到完成事件，否则 Kimi 的
   * `full_compaction.cancel` 会立刻发生。
   */
  const compactRequested = isCompactCommand(texts);
  const swarmPolicy = resolveSwarmPolicy({
    mode: spec.swarmMode,
    maxSubagents: spec.swarmMaxConcurrency,
  });
  const swarmTexts = buildSwarmPrompt(texts, { compactRequested, tracked, policy: swarmPolicy });
  const childEnv = swarmEnvironment(spec.env, swarmPolicy);
  const compaction = {
    text: '',
    outcome: undefined,
    waiters: new Set(),
  };
  const finishCompaction = (outcome) => {
    if (compaction.outcome !== undefined) return;
    compaction.outcome = outcome;
    for (const waiter of [...compaction.waiters]) {
      compaction.waiters.delete(waiter);
      waiter(outcome);
    }
  };
  const observeCompactionText = (text) => {
    if (!compactRequested || typeof text !== 'string' || text.length === 0) return;
    compaction.text += text;
    const outcome = classifyCompactionText(compaction.text);
    if (outcome !== undefined) finishCompaction(outcome);
  };
  const waitForCompaction = (signal) => {
    if (!compactRequested || compaction.outcome !== undefined) {
      return Promise.resolve(compaction.outcome);
    }
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('subagent-kimi: run cancelled while waiting for context compaction'));
        return;
      }
      let timer;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        compaction.waiters.delete(onOutcome);
        signal.removeEventListener('abort', onAbort);
      };
      const onOutcome = (outcome) => {
        cleanup();
        resolve(outcome);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('subagent-kimi: run cancelled while waiting for context compaction'));
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(
          `subagent-kimi: context compaction did not finish within ${DEFAULT_COMPACT_TIMEOUT_MS} ms`,
        ));
      }, DEFAULT_COMPACT_TIMEOUT_MS);
      timer.unref?.();
      compaction.waiters.add(onOutcome);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  /** 把内存事件流压成可落盘的快照（限长、限条数）。 */
  const snapshotEvents = () => activity.events.slice(-MAX_EVENTS).map((event) => {
    if (event.type === 'thought' || event.type === 'text') {
      return { type: event.type, text: clipEventText(event.text), at: event.at };
    }
    return {
      type: 'tool',
      id: event.id,
      title: event.title,
      kind: event.kind,
      status: event.status,
      input: clipEventValue(event.input),
      content: clipEventValue(event.content),
      output: clipEventValue(event.output),
      locations: clipEventValue(event.locations),
      diffs: clipEventValue(event.diffs),
      startedAt: event.startedAt,
      endedAt: event.endedAt,
    };
  });
  const toolsSummary = () => [...activity.tools.values()].map((tool) => ({
    id: tool.id,
    title: tool.title,
    kind: tool.kind,
    status: tool.status,
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
  }));
  let streamTimer;
  let streamDirty = false;
  const flushStream = () => {
    if (!streamDirty) return;
    streamDirty = false;
    patchRun({ events: snapshotEvents(), tools: toolsSummary(), plan: activity.plan });
  };
  const patchNow = () => {
    streamDirty = true;
    flushStream();
  };
  const scheduleStream = () => {
    streamDirty = true;
    if (streamTimer !== undefined) return;
    streamTimer = setTimeout(() => {
      streamTimer = undefined;
      flushStream();
    }, STREAM_PATCH_MS);
    streamTimer.unref?.();
  };
  const clearStreamTimer = () => {
    if (streamTimer !== undefined) {
      clearTimeout(streamTimer);
      streamTimer = undefined;
    }
  };
  const pushEvent = (event) => {
    activity.events.push(event);
    if (activity.events.length > MAX_EVENTS) activity.events.splice(0, activity.events.length - MAX_EVENTS);
  };
  /** 连续文字块追加到同一事件；类型切换（思考→正文→工具）自动开新块。 */
  const appendText = (type, text) => {
    if (typeof text !== 'string' || text.length === 0) return;
    const last = activity.events.at(-1);
    if (last !== undefined && last.type === type) last.text += text;
    else pushEvent({ type, text, at: Date.now() });
    scheduleStream();
  };
  /** 从 content 里收集 diff；后续 content 被 "Wrote N bytes" 覆盖后仍保留修改内容。 */
  const collectToolDiffs = (event, content) => {
    if (!Array.isArray(content)) return;
    const diffs = event.diffs ?? (event.diffs = []);
    for (const item of content) {
      if (item?.type !== 'diff' || typeof item.newText !== 'string') continue;
      const candidate = {
        path: typeof item.path === 'string' ? item.path : undefined,
        oldText: typeof item.oldText === 'string' ? item.oldText : '',
        newText: item.newText,
      };
      const key = JSON.stringify(candidate);
      if (!diffs.some((diff) => JSON.stringify(diff) === key)) diffs.push(candidate);
    }
  };

  const child = spec.spawn({
    argv: [spec.executable, 'acp'],
    cwd: spec.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: spec.disposeGraceMs,
    env: childEnv,
  });

  const wire = new AcpWire(child.stdin, child.stdout, {
    onUpdate: (update) => {
      switch (update.sessionUpdate) {
        case 'agent_message_chunk':
          wire.appendChunk(update);
          appendText('text', update.content?.text);
          observeCompactionText(update.content?.text);
          break;
        case 'agent_thought_chunk':
          appendText('thought', update.content?.text);
          break;
        case 'tool_call': {
          if (typeof update.toolCallId !== 'string') break;
          const startedAt = Date.now();
          const tool = {
            id: update.toolCallId,
            title: typeof update.title === 'string' ? update.title : 'tool',
            kind: typeof update.kind === 'string' ? update.kind : undefined,
            status: typeof update.status === 'string' ? update.status : 'pending',
            startedAt,
            endedAt: undefined,
          };
          activity.tools.set(tool.id, tool);
          const event = {
            type: 'tool',
            id: tool.id,
            title: tool.title,
            kind: tool.kind,
            status: tool.status,
            input: update.rawInput,
            content: update.content,
            output: update.rawOutput,
            locations: update.locations,
            diffs: [],
            startedAt,
            endedAt: undefined,
          };
          collectToolDiffs(event, update.content);
          activity.toolEvents.set(tool.id, event);
          pushEvent(event);
          patchNow();
          break;
        }
        case 'tool_call_update': {
          if (typeof update.toolCallId !== 'string') break;
          const id = update.toolCallId;
          let tool = activity.tools.get(id);
          let event = activity.toolEvents.get(id);
          if (tool === undefined) {
            // 少数实现可能先发 update：补一条与 tool_call 等价的事件。
            const startedAt = Date.now();
            tool = { id, title: 'tool', kind: undefined, status: 'pending', startedAt, endedAt: undefined };
            activity.tools.set(id, tool);
            event = {
              type: 'tool', id, title: tool.title, kind: tool.kind, status: tool.status,
              input: undefined, content: undefined, output: undefined, locations: undefined,
              diffs: [], startedAt, endedAt: undefined,
            };
            activity.toolEvents.set(id, event);
            pushEvent(event);
          }
          if (typeof update.status === 'string') {
            tool.status = update.status;
            event.status = update.status;
            if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled') {
              tool.endedAt = Date.now();
              event.endedAt = tool.endedAt;
            }
          }
          if (typeof update.title === 'string' && update.title.length > 0) {
            tool.title = update.title;
            event.title = update.title;
          }
          if (update.rawInput !== undefined) event.input = update.rawInput;
          if (update.rawOutput !== undefined) event.output = update.rawOutput;
          if (Array.isArray(update.content)) {
            event.content = update.content;
            collectToolDiffs(event, update.content);
          }
          if (Array.isArray(update.locations)) event.locations = update.locations;
          patchNow();
          break;
        }
        case 'plan':
          if (Array.isArray(update.entries)) {
            activity.plan = { entries: update.entries, at: Date.now() };
            patchNow();
          }
          break;
        case 'usage_update':
          if (typeof update.used === 'number') {
            activity.usage = {
              used: update.used,
              size: typeof update.size === 'number' ? update.size : undefined,
            };
            patchRun({ usage: activity.usage });
          }
          break;
        case 'session_info_update':
          if (typeof update.title === 'string' && update.title.trim().length > 0) {
            activity.title = update.title.trim();
            patchRun({ title: activity.title });
          }
          break;
        default:
          break;
      }
    },
    onRequest: async (method, params) => {
      switch (method) {
        case 'fs/read_text_file':
          return spec.clientFs ? handleReadTextFile(params) : {};
        case 'fs/write_text_file':
          return spec.clientFs ? handleWriteTextFile(params) : {};
        case 'session/request_permission': {
          const options = Array.isArray(params.options) ? params.options : [];
          const allowOnce = optionOfKind(options, 'allow_once');
          const allowAlways = optionOfKind(options, 'allow_always');

          if (spec.permissionMode === 'allow') {
            return selectedOutcome(allowOnce ?? allowAlways);
          }
          if (spec.permissionMode === 'ask') {
            if (permissionState.autoApproveAll) return selectedOutcome(allowOnce ?? allowAlways);
            return askUserForPermission(
              { ...spec, abortSignal: runAbort.signal },
              params,
              activity,
              permissionState,
            );
          }
          // reject（默认）：不弹窗，直接告诉 Kimi 该操作被取消。
          return { outcome: { outcome: 'cancelled' } };
        }
        case 'terminal/create':
        case 'terminal/output':
        case 'terminal/wait_for_exit':
        case 'terminal/kill':
        case 'terminal/release':
          // 未声明 terminal 能力，理论上不会到这里。
          throw new Error(`subagent-kimi: terminal capability is not offered (${method})`);
        case 'elicitation/create':
          throw new Error('subagent-kimi: elicitation is not supported');
        default:
          throw new Error(`subagent-kimi: unsupported ACP request ${method}`);
      }
    },
  });
  request.signal.addEventListener('abort', requestCancel, { once: true });

  // 调用方可能在 spawn 之前就已取消：补一次取消收敛。
  if (request.signal.aborted) requestCancel();

  let sessionId;
  let resumedSession = false;
  let startupStage = 'initialize';
  let processDisposed = false;

  const disposeProcess = async () => {
    if (processDisposed) return;
    processDisposed = true;
    clearStreamTimer();
    if (cancelTimer !== undefined) {
      clearTimeout(cancelTimer);
      cancelTimer = undefined;
    }
    request.signal.removeEventListener('abort', requestCancel);
    if (sessionId !== undefined) {
      spec.releaseSession(sessionId);
      sessionId = undefined;
    }
    wire.close();
    await shutdownSubprocess(child, spec.disposeGraceMs);
  };

  try {
    const init = await wire.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'DeepSeek Harness', version: VERSION },
        clientCapabilities: { fs: { readTextFile: spec.clientFs, writeTextFile: spec.clientFs } },
      },
      { timeoutMs: spec.startupTimeoutMs },
    );
    if (init.protocolVersion !== 1) {
      throw new Error(`subagent-kimi: unsupported ACP protocol version ${String(init.protocolVersion)}`);
    }

    startupStage = 'session-open';
    const opened = await openSession(wire, spec, activity);
    sessionId = opened.sessionId;
    resumedSession = opened.resumed;
    wire.setSession(sessionId);
    // 会话归属：本次新建 → provider；恢复时查台账历史决定 provider/external。
    const origin = resolveSessionOrigin(spec.listRuns?.() ?? [], sessionId, resumedSession);
    patchRun({ status: 'running', sessionId, resumed: resumedSession, origin });

    // 会话级配置：模型 / 思考档 / 权限档（Kimi 支持运行时切换）
    const options = new Map((opened.configOptions ?? []).map((item) => [item.id, item]));
    startupStage = 'configure';
    if (spec.model !== undefined && options.has('model') && spec.model !== options.get('model').currentValue) {
      await wire.request('session/set_config_option', { sessionId, configId: 'model', value: spec.model });
    }
    if (spec.thinking !== undefined && options.has('thinking') && spec.thinking !== options.get('thinking').currentValue) {
      await wire.request('session/set_config_option', { sessionId, configId: 'thinking', value: spec.thinking });
    }
    if (spec.mode !== undefined && options.has('mode') && spec.mode !== options.get('mode').currentValue) {
      await wire.request('session/set_config_option', { sessionId, configId: 'mode', value: spec.mode });
    }
  } catch (error) {
    const described = describeAcpFailure(startupStage, error);
    patchRun({ status: 'error', error: described, endedAt: Date.now() });
    await disposeProcess();
    throw new Error(`subagent-kimi: ${startupStage} failed: ${described}`, {
      cause: error,
    });
  }

  /** 把一次 run 的工具/用量/会话事实压成一段可放进完成通知的诊断文本。 */
  const describeActivity = () => {
    const lines = [];
    if (spec.reportToolActivity === true) {
      if (activity.tools.size > 0) {
        const tools = [...activity.tools.values()]
          .map((tool) => `${tool.title}${tool.status === 'completed' ? '' : `(${tool.status})`}`)
          .join(', ');
        lines.push(`Kimi tools: ${tools}`);
      }
      if (activity.usage !== undefined) {
        const size = activity.usage.size === undefined ? '?' : String(activity.usage.size);
        lines.push(`Kimi context: ${activity.usage.used}/${size} tokens`);
      }
    }
    if (sessionId !== undefined) {
      // 始终回传会话 id：模型下一次可以用它继续该会话（不必再猜）。
      lines.push(`Kimi session: ${sessionId}${resumedSession ? ' (resumed)' : ' (new)'}`);
    }
    return lines.length === 0 ? undefined : lines.join('\n');
  };

  const result = settleRunResult({
    attempt: async () => {
      if (runAbort.signal.aborted) throw new Error('subagent-kimi: run cancelled before the prompt');
      const response = await wire.request('session/prompt', {
        sessionId,
        prompt: swarmTexts.map((text) => ({ type: 'text', text })),
      });
      const mapped = stopReasonOf(response.stopReason);
      if (mapped === 'max-tokens') {
        return { output: wire.collectOutput(), stopReason: 'max-tokens' };
      }
      if (mapped !== 'completed') {
        if (response.stopReason === 'cancelled') {
          activity.failure = 'Kimi cancelled the turn before answering.';
          throw new Error('subagent-kimi: Kimi turn cancelled');
        }
        activity.failure = `Kimi ended the turn with stopReason ${String(response.stopReason)}.`;
        throw new Error(`subagent-kimi: Kimi turn ended with stopReason ${String(response.stopReason)}`);
      }
      if (compactRequested) {
        let outcome;
        try {
          outcome = await waitForCompaction(runAbort.signal);
        } catch (error) {
          activity.failure = error instanceof Error ? error.message : String(error);
          throw error;
        }
        if (outcome === 'cancelled') {
          activity.failure = 'Kimi cancelled the context compaction before it completed.';
          throw new Error('subagent-kimi: context compaction cancelled');
        }
        if (outcome === 'blocked') {
          activity.failure = 'Kimi reported that context compaction is already running or blocked.';
          throw new Error('subagent-kimi: context compaction blocked');
        }
        if (outcome === 'failed') {
          activity.failure = 'Kimi reported that context compaction failed.';
          throw new Error('subagent-kimi: context compaction failed');
        }
        if (outcome !== 'completed') {
          activity.failure = `Kimi context compaction ended without a completion signal (${String(outcome)}).`;
          throw new Error('subagent-kimi: context compaction ended without a completion signal');
        }
      }
      const output = wire.collectOutput();
      if (output.length === 0) {
        activity.failure = activity.notes.length > 0
          ? `Kimi completed without an answer.\n${activity.notes.join('\n')}`
          : 'Kimi completed without an answer.';
        throw new Error('subagent-kimi: Kimi completed without an answer');
      }
      const diagnostic = describeActivity();
      return { output, stopReason: 'completed', ...(diagnostic === undefined ? {} : { diagnostic }) };
    },
    collectOutput: () => wire.collectOutput(),
    collectDiagnostic: () => {
      if (activity.failure !== undefined) {
        const notes = activity.notes.length > 0 ? `\n${activity.notes.join('\n')}` : '';
        return `${activity.failure}${notes}`;
      }
      const described = describeActivity();
      const notes = activity.notes.length > 0 ? activity.notes.join('\n') : undefined;
      if (described === undefined) return notes;
      return notes === undefined ? described : `${described}\n${notes}`;
    },
    cancelled: () => runAbort.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort: requestCancel,
  });

  // 结算后把最终事实写回台账（result 永不 reject）。
  const notifySettled = (status) => {
    try {
      spec.onSettled?.({
        sessionId,
        runId,
        status,
        keepalive: spec.trackRun === false,
      });
    } catch (error) {
      spec.onError?.(error instanceof Error ? error : new Error(String(error)), 'settled');
    }
  };
  void result.then(
    (settled) => {
      markSettled();
      clearStreamTimer();
      const answer = (settled.output ?? [])
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('\n')
        .trim();
      const events = snapshotEvents();
      const plan = activity.plan;
      const tools = toolsSummary();
      if (settled.stopReason === 'aborted') {
        patchRun({ status: 'aborted', stopReason: 'aborted', answer, events, plan, tools, endedAt: Date.now() });
        notifySettled('aborted');
        void disposeProcess();
        return;
      }
      const status = settled.stopReason === 'completed'
        ? 'completed'
        : settled.stopReason === 'max-tokens'
          ? 'max-tokens'
          : 'error';
      patchRun({
        status,
        stopReason: settled.stopReason,
        answer,
        events,
        plan,
        tools,
        diagnostic: settled.diagnostic,
        ...(status === 'error' ? { error: settled.diagnostic ?? 'Kimi run failed' } : {}),
        endedAt: Date.now(),
      });
      notifySettled(status);
      void disposeProcess();
    },
    (error) => {
      markSettled();
      clearStreamTimer();
      const events = snapshotEvents();
      patchRun({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        events,
        plan: activity.plan,
        tools: toolsSummary(),
        endedAt: Date.now(),
      });
      notifySettled('error');
      void disposeProcess();
    },
  );

  return subprocessRunHandle({
    id: runId,
    result,
    signal: request.signal,
    onAbort: requestCancel,
    requestCancel,
    teardown: disposeProcess,
  });
}

/**
 * 读取一个配置字段：`.volatile()` 字段在宿主里是访问器（`config.x.get()`），
 * 而测试/直接调用传的是普通值。两者都支持。
 */
function readLive(raw, key, fallback) {
  const value = raw?.[key];
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const live = value.get();
    return live === undefined || live === null ? fallback : live;
  }
  return value === undefined ? fallback : value;
}

/**
 * 解析配置（apply 与测试共用）。未知键由 schemastery 在真实加载时报错。
 * @param raw 原始配置对象（可能含 volatile 访问器）
 */
export function resolveConfig(raw = {}) {
  return {
    providerName: readLive(raw, 'providerName', 'kimi'),
    executable: readLive(raw, 'executable', undefined) ?? defaultExecutable(),
    model: readLive(raw, 'model', undefined),
    thinking: readLive(raw, 'thinking', undefined),
    mode: readLive(raw, 'mode', 'plan'),
    permissionMode: readLive(raw, 'permissionMode', 'reject'),
    permissionTimeoutMs: readLive(raw, 'permissionTimeoutMs', DEFAULT_PERMISSION_TIMEOUT_MS),
    swarmMode: readLive(raw, 'swarmMode', 'auto'),
    swarmMaxConcurrency: readLive(raw, 'swarmMaxConcurrency', DEFAULT_SWARM_MAX_CONCURRENCY),
    sessionMode: readLive(raw, 'sessionMode', 'new'),
    sessionId: readLive(raw, 'sessionId', undefined),
    clientFs: readLive(raw, 'clientFs', true),
    reportToolActivity: readLive(raw, 'reportToolActivity', false),
    persistRuns: readLive(raw, 'persistRuns', true),
    runsFile: readLive(raw, 'runsFile', undefined) ?? defaultRunsFile(),
    mcpCatalog: readLive(raw, 'mcpCatalog', []),
    mcpServers: readLive(raw, 'mcpServers', []),
    keepaliveDurationMs: readLive(raw, 'keepaliveDurationMs', DEFAULT_KEEPALIVE_MS),
    keepaliveIntervalMs: readLive(raw, 'keepaliveIntervalMs', DEFAULT_KEEPALIVE_INTERVAL_MS),
    keepaliveTimeoutMs: readLive(raw, 'keepaliveTimeoutMs', DEFAULT_KEEPALIVE_TIMEOUT_MS),
    startupTimeoutMs: readLive(raw, 'startupTimeoutMs', 30000),
    disposeGraceMs: readLive(raw, 'disposeGraceMs', DEFAULT_DISPOSE_GRACE_MS),
    env: readLive(raw, 'env', {}),
  };
}

function mcpConfigName(config) {
  return config !== null && typeof config === 'object' && typeof config.name === 'string' && config.name.length > 0
    ? config.name
    : undefined;
}

/**
 * 解析一次 Kimi run 的 MCP 选择。
 * - `request.kimiMcpServers`（模型显式传的 name 数组）优先；
 * - 否则复用该 Kimi session 最近一次 run 的选择；
 * - 新 session 则使用 provider 的 `mcpServers` 默认项；
 * - `mcpCatalog` 提供可按名字选择的 server 定义。
 */
export function resolveMcpSelection({ request, choice, cwd, live, runs } = {}) {
  const catalog = new Map();
  for (const config of [...(live?.mcpCatalog ?? []), ...(live?.mcpServers ?? [])]) {
    const name = mcpConfigName(config);
    if (name !== undefined && !catalog.has(name)) catalog.set(name, config);
  }
  const defaults = (live?.mcpServers ?? []).filter((config) => mcpConfigName(config) !== undefined);
  const explicit = Array.isArray(request?.kimiMcpServers);
  let requested;
  if (explicit) {
    requested = request.kimiMcpServers;
  } else {
    const prior = (runs ?? []).find((run) => {
      if (run === null || typeof run !== 'object' || !Array.isArray(run.mcpServers)) return false;
      if (choice?.kind === 'id') return run.sessionId === choice.id;
      if (choice?.kind === 'latest') return normalizeDir(run.cwd) === normalizeDir(cwd);
      return false;
    });
    requested = prior === undefined ? defaults.map(mcpConfigName).filter(Boolean) : prior.mcpServers;
  }
  if (!Array.isArray(requested) || requested.some((name) => typeof name !== 'string' || name.length === 0)) {
    throw new Error('subagent-kimi: mcpServers must be an array of MCP server names');
  }
  const names = [];
  for (const name of requested) {
    if (!names.includes(name)) names.push(name);
  }
  const unknown = names.filter((name) => !catalog.has(name));
  if (unknown.length > 0) {
    const available = [...catalog.keys()];
    throw new Error(
      `subagent-kimi: unknown MCP server(s): ${unknown.join(', ')}. Available: ${available.length === 0 ? '(none)' : available.join(', ')}`,
    );
  }
  // 默认项始终保留；显式按名选择只追加/覆盖同名项。
  const selected = new Map();
  for (const config of defaults) selected.set(mcpConfigName(config), config);
  for (const name of names) selected.set(name, catalog.get(name));
  const configs = [...selected.values()];
  return {
    names: configs.map(mcpConfigName).filter(Boolean),
    configs,
  };
}

/**
 * 把一次心跳失败归类为：
 *  - busy：会话正被普通 run 占用，稍后重试；
 *  - fatal：未登录 / 会话不存在 / MCP 配置坏了，重试没有意义；
 *  - 其它：按可重试失败处理，连续失败由 KeepaliveManager 收尾。
 */
export function keepaliveFailure(error) {
  let current = error;
  let message = error instanceof Error ? error.message : String(error ?? 'keepalive failed');
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (isAuthRequired(current)) {
      return {
        ok: false,
        fatal: true,
        error: describeAcpFailure('keepalive', current),
      };
    }
    if (current instanceof Error && current.message.length > 0) message = current.message;
    current = current.cause;
  }
  if (/already running in this provider/i.test(message)) {
    return { ok: false, busy: true, error: message };
  }
  if (/unknown session|session.*not found|-32602/i.test(message)) {
    return { ok: false, fatal: true, error: message };
  }
  return { ok: false, error: message };
}

/** provider 实例：把配置与 ctx 服务绑定到一起。 */
class KimiProvider {
  name;
  capabilities = NO_START_CAPABILITIES;
  inheritsParentContext = false;
  /** 本 provider 进程内正在使用的 Kimi 会话（防止并发复用同一会话）。 */
  sessions = new Set();

  constructor(name, ctx, config, runs, keepaliveFile) {
    this.name = name;
    this.ctx = ctx;
    this.config = config;
    this.runs = runs;
    /** configOptions 缓存：{ at, value: { options, choices, cachedAt } }。 */
    this.configOptionsCache = undefined;
    /** 账号额度缓存：{ at, value: { kind, quota } }。 */
    this.quotaCache = undefined;
    /** 正在运行的 runId → subagent handle（面板停止按钮用）。 */
    this.activeRuns = new Map();
    /** 启动阶段就点了停止、等 handle 发布后再补发取消的 runId。 */
    this.cancelRequested = new Set();
    /** Kimi 内部子代理（agents/agent-*）只读导入。 */
    this.agentRecords = createAgentRecordStore();
    /** 会话保活：空闲心跳 + 到期退休，状态落盘。 */
    this.keepalive = new KeepaliveManager({
      filePath: keepaliveFile,
      logger: ctx.logger,
      run: (state) => this.runKeepalive(state),
      isBusy: (sessionId) => this.isSessionActive(sessionId),
    });
    /** 正在执行的保活心跳（每会话至多一个），停止时可直接拆掉。 */
    this.keepaliveRuns = new Map();
  }

  /** 列出一个 run 的内部子代理摘要（只读、实时）。 */
  listRunSubagents(run) {
    if (run === null || typeof run !== 'object' || typeof run.sessionId !== 'string') return [];
    return this.agentRecords.list(run.sessionId, { parentStatus: run.status });
  }

  /** 读取一个内部子代理的完整记录（events/tools/prompt）。 */
  getRunSubagent(run, agentId) {
    if (run === null || typeof run !== 'object' || typeof run.sessionId !== 'string') return undefined;
    return this.agentRecords.get(run.sessionId, agentId, { parentStatus: run.status });
  }

  /** 普通 run 结束：刷新该 Kimi 会话的空闲保活窗口。 */
  onRunSettled(event) {
    if (event?.keepalive === true) return;
    if (typeof event?.sessionId === 'string' && event.sessionId.length > 0) {
      this.keepalive.noteActivity(event.sessionId);
    }
  }

  /**
   * 开启/更新一个 Kimi 会话的保活。
   * 窗口从最后一次真实活动算起；只有空闲时才发心跳。
   */
  startKeepalive({ sessionId, cwd, durationMs, intervalMs, parentSessionId, permissionMode } = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (id.length === 0) throw new Error('sessionId is required');
    const live = resolveConfig(this.config);
    const recorded = this.runs
      ?.snapshot({ includeEvents: false })
      .find((run) => run.sessionId === id && typeof run.cwd === 'string' && run.cwd.length > 0);
    const directory = assertUsableCwd(
      'subagent-kimi',
      'keepalive cwd',
      typeof cwd === 'string' && cwd.length > 0 ? cwd : (recorded?.cwd ?? process.cwd()),
    );
    return this.keepalive.start({
      sessionId: id,
      cwd: directory,
      durationMs: typeof durationMs === 'number' ? durationMs : live.keepaliveDurationMs,
      intervalMs: typeof intervalMs === 'number' ? intervalMs : live.keepaliveIntervalMs,
      parentSessionId,
      permissionMode,
    });
  }

  /** 用户停止保活：清计时器；若心跳正在跑，直接拆掉该 ACP 进程。 */
  stopKeepalive(sessionId) {
    const state = this.keepalive.stop(sessionId, 'user');
    const handle = this.keepaliveRuns.get(sessionId);
    if (handle !== undefined) {
      this.keepaliveRuns.delete(sessionId);
      void Promise.resolve(handle.dispose?.()).catch(() => {});
    }
    return state;
  }

  /** 删除 Kimi 会话时一并清掉保活状态。 */
  removeKeepalive(sessionId) {
    const handle = this.keepaliveRuns.get(sessionId);
    if (handle !== undefined) {
      this.keepaliveRuns.delete(sessionId);
      void Promise.resolve(handle.dispose?.()).catch(() => {});
    }
    return this.keepalive.remove(sessionId);
  }

  /**
   * 执行一次保活心跳：恢复同一个 Kimi 会话，发一条固定短消息，等它回复 OK。
   * 不写 run 台账；权限固定 reject，避免心跳触发工具。
   */
  async runKeepalive(state) {
    const live = resolveConfig(this.config);
    const id = state?.sessionId;
    if (typeof id !== 'string' || id.length === 0) return { ok: false, fatal: true, error: 'missing session id' };
    let directory;
    try {
      directory = assertUsableCwd(
        'subagent-kimi',
        'keepalive cwd',
        typeof state.cwd === 'string' && state.cwd.length > 0 ? state.cwd : process.cwd(),
      );
    } catch (error) {
      return { ok: false, fatal: true, error: error instanceof Error ? error.message : String(error) };
    }
    let mcp;
    try {
      mcp = this.resolveMcpFor({}, { kind: 'id', id }, directory);
    } catch (error) {
      return { ok: false, fatal: true, error: error instanceof Error ? error.message : String(error) };
    }

    const request = {
      prompt: [{ type: 'text', text: KEEPALIVE_PROMPT }],
      cwd: directory,
      signal: new AbortController().signal,
      label: 'Keepalive',
      parentSessionId: state.parentSessionId,
    };
    let handle;
    try {
      handle = await startKimiRun(request, {
        ...live,
        // 不改会话的模型/思考/权限档；心跳只追加一轮最小对话。
        model: undefined,
        thinking: undefined,
        mode: undefined,
        permissionMode: 'reject',
        swarmMode: 'off',
        swarmMaxConcurrency: 1,
        cwd: directory,
        session: { kind: 'id', id },
        mcpServers: mcp.configs,
        mcpServerNames: mcp.names,
        trackRun: false,
        spawn: (spec) => this.ctx.subprocess.spawn(spec),
        userQuestions: () => this.ctx.get?.('userQuestions'),
        claimSession: (sessionId) => this.claimSession(sessionId),
        releaseSession: (sessionId) => this.releaseSession(sessionId),
        isSessionActive: (sessionId) => this.isSessionActive(sessionId),
        listRuns: () => this.runs?.snapshot({ includeEvents: false }) ?? [],
        onError: (error, stopReason) => {
          this.ctx.logger?.warn?.(
            `subagent-kimi "${this.name}": keepalive failed (${stopReason}): ${error.message}`,
          );
        },
      });
    } catch (error) {
      return keepaliveFailure(error);
    }

    this.keepaliveRuns.set(id, handle);
    let timer;
    let settledOk = false;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`keepalive timed out after ${live.keepaliveTimeoutMs} ms`)),
          live.keepaliveTimeoutMs,
        );
        timer.unref?.();
      });
      const settled = await Promise.race([handle.result, timeout]);
      settledOk = true;
      if (settled?.stopReason === 'completed') return { ok: true };
      return {
        ok: false,
        error: settled?.diagnostic ?? `keepalive ended with ${String(settled?.stopReason ?? 'unknown')}`,
      };
    } catch (error) {
      return keepaliveFailure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.keepaliveRuns.delete(id);
      if (!settledOk) {
        try {
          await handle.dispose?.();
        } catch {
          /* process may already be gone */
        }
      }
    }
  }

  /** 插件卸载：停掉保活计时器，并释放正在执行的心跳进程。 */
  dispose() {
    this.keepalive.dispose();
    for (const handle of this.keepaliveRuns.values()) {
      void Promise.resolve(handle.dispose?.()).catch(() => {});
    }
    this.keepaliveRuns.clear();
  }

  /** 记录可取消的 handle；run 结算后自动移除。 */
  registerActiveRun(handle) {
    if (handle === null || typeof handle !== 'object' || typeof handle.id !== 'string') return;
    this.activeRuns.set(handle.id, handle);
    if (this.cancelRequested.delete(handle.id)) {
      try {
        handle.requestCancel?.();
      } catch {
        /* run may have settled between registration and cancel */
      }
    }
    void handle.result.then(
      () => this.forgetActiveRun(handle.id),
      () => this.forgetActiveRun(handle.id),
    );
  }

  forgetActiveRun(runId) {
    this.activeRuns.delete(runId);
    this.cancelRequested.delete(runId);
  }

  /**
   * 面板“停止”：按 runId 找到 active handle 并取消。
   * 启动阶段（handle 尚未发布）先记入 cancelRequested，发布后立即取消。
   * @returns {boolean} 该 run 是否存在且仍可停止
   */
  cancelRun(runId) {
    if (typeof runId !== 'string' || runId.length === 0) return false;
    const handle = this.activeRuns.get(runId);
    if (handle !== undefined) {
      try {
        handle.requestCancel?.();
        return true;
      } catch {
        return false;
      }
    }
    const run = this.runs?.get(runId, { includeEvents: false });
    if (run === undefined) return false;
    if (run.status !== 'running' && run.status !== 'starting') return false;
    this.cancelRequested.add(runId);
    return true;
  }

  claimSession(sessionId) {
    if (this.sessions.has(sessionId)) return false;
    this.sessions.add(sessionId);
    return true;
  }

  releaseSession(sessionId) {
    this.sessions.delete(sessionId);
  }

  isSessionActive(sessionId) {
    return this.sessions.has(sessionId);
  }

  /**
   * 起一个短命 `kimi acp`，从 `session/new` 读取 configOptions（模型/思考/权限档选项），
   * 供 `GET /kimi-api/models` 与设置页做数据驱动的选项列表。临时会话尽力删除（失败忽略）。
   * 结果缓存 10 分钟，避免每次打开设置页都起进程。
   * @returns {Promise<{ options: object[], choices: {model:object[],thinking:object[],mode:object[]}, cachedAt: number }>}
   */
  async listConfigOptions() {
    const now = Date.now();
    const cached = this.configOptionsCache;
    if (cached !== undefined && now - cached.at < CONFIG_OPTIONS_TTL_MS) return cached.value;
    const live = resolveConfig(this.config);
    const directory = assertUsableCwd('subagent-kimi', 'config-options cwd', process.cwd());
    const child = this.ctx.subprocess.spawn({
      argv: [live.executable, 'acp'],
      cwd: directory,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: live.disposeGraceMs,
      env: live.env,
    });
    const wire = new AcpWire(child.stdin, child.stdout, {
      onUpdate: () => {},
      onRequest: async (method) => {
        throw new Error(`subagent-kimi: ${method} is not supported while reading config options`);
      },
    });
    try {
      await wire.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'DeepSeek Harness', version: VERSION },
          clientCapabilities: {},
        },
        { timeoutMs: live.startupTimeoutMs },
      );
      const created = await wire.request(
        'session/new',
        { cwd: directory, mcpServers: [] },
        { timeoutMs: live.startupTimeoutMs },
      );
      const raw = Array.isArray(created?.configOptions) ? created.configOptions : [];
      let options = [];
      try {
        options = JSON.parse(JSON.stringify(raw));
      } catch {
        options = [];
      }
      // 临时会话尽力删除；删不掉（如 -32602 未知会话）不影响结果。
      if (typeof created?.sessionId === 'string' && created.sessionId.length > 0) {
        try {
          await wire.request('session/delete', { sessionId: created.sessionId }, { timeoutMs: live.startupTimeoutMs });
        } catch {
          /* best effort */
        }
      }
      const value = { options, choices: configOptionsToChoices(options), cachedAt: now };
      this.configOptionsCache = { at: now, value };
      return value;
    } finally {
      wire.close();
      await shutdownSubprocess(child, live.disposeGraceMs);
    }
  }

  /** 当前可选的 MCP server 目录（不含 env/token）。 */
  listMcpCatalog() {
    const live = resolveConfig(this.config);
    const map = new Map();
    for (const config of [...(live.mcpCatalog ?? []), ...(live.mcpServers ?? [])]) {
      const name = mcpConfigName(config);
      if (name === undefined || map.has(name)) continue;
      const transport = typeof config.url === 'string'
        ? (config.type === 'sse' ? 'sse' : 'http')
        : 'stdio';
      map.set(name, {
        name,
        description: typeof config.description === 'string' ? config.description : '',
        transport,
        target: transport === 'stdio' ? (config.command ?? '') : (config.url ?? ''),
      });
    }
    return [...map.values()];
  }

  /** 某个 Kimi session 最近一次 run 记录的 MCP 选择。 */
  sessionMcpServers(sessionId) {
    const run = this.runs?.snapshot({ includeEvents: false }).find((item) => (
      item.sessionId === sessionId && Array.isArray(item.mcpServers)
    ));
    return run === undefined ? [] : run.mcpServers;
  }

  /** 解析这次 run 的 MCP 选择；显式 names / session 历史 / 默认项。 */
  resolveMcpFor(request, choice, cwd) {
    const live = resolveConfig(this.config);
    return resolveMcpSelection({
      request,
      choice,
      cwd,
      live,
      runs: this.runs?.snapshot({ includeEvents: false }) ?? [],
    });
  }

  /**
   * 查询账号级额度（5 小时 / 7 天窗口，以及 Extra Usage）。
   * 数据来自 `kimi web` 的本地 server；30 秒缓存，避免模型连续调用时重复请求。
   * @returns {Promise<{kind:'ok', quota:object}>}
   */
  async getQuota({ refresh = false } = {}) {
    const now = Date.now();
    if (refresh !== true && this.quotaCache !== undefined && now - this.quotaCache.at < QUOTA_TTL_MS) {
      return this.quotaCache.value;
    }
    const value = await fetchKimiQuota();
    this.quotaCache = { at: now, value };
    return value;
  }

  /**
   * 删除一个 Kimi 本地会话（ACP `session/delete`）。会话正在本 provider 运行时拒绝。
   * 台账记录由路由侧另行删除。
   */
  async deleteKimiSession(sessionId) {
    const live = resolveConfig(this.config);
    if (this.isSessionActive(sessionId)) {
      throw new Error('该 Kimi 会话正在运行，请先等待结束或取消后再删除');
    }
    const recorded = this.runs?.snapshot({ includeEvents: false }).find((run) => run.sessionId === sessionId);
    const directory = assertUsableCwd('subagent-kimi', 'session/delete cwd', recorded?.cwd ?? process.cwd());
    const child = this.ctx.subprocess.spawn({
      argv: [live.executable, 'acp'],
      cwd: directory,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: live.disposeGraceMs,
      env: live.env,
    });
    const wire = new AcpWire(child.stdin, child.stdout, {
      onUpdate: () => {},
      onRequest: async (method) => {
        throw new Error(`subagent-kimi: ${method} is not supported during session deletion`);
      },
    });
    try {
      await wire.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'DeepSeek Harness', version: '0.7.0' },
          clientCapabilities: {},
        },
        { timeoutMs: live.startupTimeoutMs },
      );
      try {
        await wire.request('session/delete', { sessionId }, { timeoutMs: live.startupTimeoutMs });
      } catch (error) {
        // -32602 unknown session：Kimi 侧已经不存在，按已删除处理。
        if (error?.code !== -32602) throw error;
      }
      return true;
    } catch (error) {
      throw new Error(
        `subagent-kimi: session/delete failed: ${describeAcpFailure('session/delete', error)}`,
        { cause: error },
      );
    } finally {
      wire.close();
      await shutdownSubprocess(child, live.disposeGraceMs);
    }
  }

  /**
   * 从面板输入框继续一个既有 Kimi 会话（不经过 DSH 工具调用）。
   * 授权询问挂到当前 live root agent 上，因此 `permissionMode: ask` 仍能弹卡片。
   */
  async startFollowup({ sessionId, prompt, cwd, parentSessionId, permissionMode }) {
    const live = resolveConfig(this.config);
    const directory = assertUsableCwd('subagent-kimi', 'follow-up cwd', cwd ?? process.cwd());
    const parent = this.ctx.get?.('agents')?.roots?.()[0];
    const approval = KIMI_PERMISSION_MODES.includes(permissionMode) ? permissionMode : live.permissionMode;
    const mcp = this.resolveMcpFor({}, { kind: 'id', id: sessionId }, directory);
    const request = {
      prompt: [{ type: 'text', text: prompt }],
      cwd: directory,
      signal: new AbortController().signal,
      label: '面板对话',
      parent,
      parentSessionId: typeof parentSessionId === 'string' && parentSessionId.length > 0 ? parentSessionId : undefined,
    };
    const handle = await startKimiRun(request, {
      ...live,
      permissionMode: approval,
      cwd: directory,
      session: { kind: 'id', id: sessionId },
      mcpServers: mcp.configs,
      mcpServerNames: mcp.names,
      parent,
      spawn: (spec) => this.ctx.subprocess.spawn(spec),
      userQuestions: () => this.ctx.get?.('userQuestions'),
      claimSession: (id) => this.claimSession(id),
      releaseSession: (id) => this.releaseSession(id),
      isSessionActive: (id) => this.isSessionActive(id),
      listRuns: () => this.runs?.snapshot({ includeEvents: false }) ?? [],
      recordRun: (run) => this.runs?.record(run),
      patchRun: (id, patch) => this.runs?.patch(id, patch),
      onSettled: (event) => this.onRunSettled(event),
      onError: (error, stopReason) => {
        this.ctx.logger?.warn?.(`subagent-kimi "${this.name}": panel run failed (${stopReason}): ${error.message}`);
      },
    });
    this.registerActiveRun(handle);
    void handle.result.catch(() => {});
    return { runId: handle.id, sessionId };
  }

  /**
   * 供 `kimi_sessions` 工具使用：把 Kimi 的会话目录与台账工作概述合并。
   * 只读；Kimi 查询失败时降级为台账并附警告。
   */
  async listSessions({ cwd, session, limit, scope } = {}) {
    const live = resolveConfig(this.config);
    const runs = this.runs?.snapshot({ includeEvents: false }) ?? [];
    let kimiSessions;
    let failure;
    try {
      const spawnCwd = assertUsableCwd('subagent-kimi', 'session/list cwd', process.cwd());
      kimiSessions = await listKimiSessions({
        ...live,
        cwd: spawnCwd,
        spawn: (spec) => this.ctx.subprocess.spawn(spec),
      });
    } catch (error) {
      failure = describeAcpFailure('session/list', error);
    }
    const report = buildSessionReport({
      runs,
      kimiSessions,
      cwd: listCwd(cwd),
      session,
      limit,
      scope,
    });
    if (failure !== undefined) {
      report.warning = report.warning === undefined ? failure : `${failure} ${report.warning}`;
    }
    return report;
  }

  start(request) {
    // volatile 字段每次运行重新读取：设置页改完无需重载 provider。
    const live = resolveConfig(this.config);
    const choice = parseSessionChoice(request.kimiSession);
    let cwd = assertUsableCwd('subagent-kimi', 'child cwd', request.cwd);

    // 显式会话绑定在它创建时的目录；省略 cwd 时自动回到该目录，显式给错则报错。
    if (choice.kind === 'id') {
      const known = this.runs
        ?.snapshot()
        .find((run) => run.sessionId === choice.id && typeof run.cwd === 'string' && run.cwd.length > 0);
      if (known !== undefined && normalizeDir(known.cwd) !== normalizeDir(cwd)) {
        if (request.kimiCwdExplicit === true) {
          throw new Error(
            `Kimi session ${choice.id} was created in ${known.cwd}. Pass that directory as \`cwd\`, or omit \`cwd\` to continue it there.`,
          );
        }
        cwd = assertUsableCwd('subagent-kimi', 'session cwd', known.cwd);
      }
    }

    const mcp = this.resolveMcpFor(request, choice, cwd);
    const swarm = resolveSwarmPolicy({
      mode: request.kimiSwarmMode,
      maxSubagents: request.kimiSwarmMax,
      fallbackMode: live.swarmMode,
      fallbackMax: live.swarmMaxConcurrency,
    });
    const starting = startKimiRun(request, {
      ...live,
      cwd,
      session: choice,
      swarmMode: swarm.mode,
      swarmMaxConcurrency: swarm.maxSubagents,
      mcpServers: mcp.configs,
      mcpServerNames: mcp.names,
      parent: request.parent,
      spawn: (spec) => this.ctx.subprocess.spawn(spec),
      userQuestions: () => this.ctx.get?.('userQuestions'),
      claimSession: (sessionId) => this.claimSession(sessionId),
      releaseSession: (sessionId) => this.releaseSession(sessionId),
      isSessionActive: (sessionId) => this.isSessionActive(sessionId),
      listRuns: () => this.runs?.snapshot({ includeEvents: false }) ?? [],
      recordRun: (run) => this.runs?.record(run),
      patchRun: (id, patch) => this.runs?.patch(id, patch),
      onSettled: (event) => this.onRunSettled(event),
      onError: (error, stopReason) => {
        this.ctx.logger?.warn?.(`subagent-kimi "${this.name}": child run failed (${stopReason}): ${error.message}`);
      },
    });
    return starting.then((handle) => {
      this.registerActiveRun(handle);
      return handle;
    });
  }
}

export const name = 'subagent-kimi';
export const inject = ['subagents', 'subprocess'];

const Config = z.object({
  providerName: z.string().min(1).default('kimi'),
  executable: z.string().min(1),
  // volatile：允许在 Settings 里热改，下一次委派立即生效（无需重载 provider）。
  model: z.string().min(1).volatile(),
  thinking: z.union(KIMI_THINKING).volatile(),
  mode: z.union(KIMI_MODES).default('plan').volatile(),
  permissionMode: z.union(KIMI_PERMISSION_MODES).default('reject').volatile(),
  permissionTimeoutMs: z.number().default(DEFAULT_PERMISSION_TIMEOUT_MS).volatile(),
  swarmMode: z.union(KIMI_SWARM_MODES).default('auto').volatile(),
  swarmMaxConcurrency: z.number().step(1).min(1).max(MAX_SWARM_SUBAGENTS).default(DEFAULT_SWARM_MAX_CONCURRENCY).volatile(),
  // 兼容旧 profile 里的值；会话选择已改为每次调用的 `session` 参数，这里不再参与决定。
  sessionMode: z.union(KIMI_SESSION_MODES).default('new').hidden(),
  sessionId: z.string().min(1).hidden(),
  clientFs: z.boolean().default(true).volatile(),
  reportToolActivity: z.boolean().default(false).volatile(),
  persistRuns: z.boolean().default(true),
  runsFile: z.string().min(1),
  /** 可供 subagent_kimi.mcpServers 按名字选用的 MCP server 目录。 */
  mcpCatalog: z.array(z.any()).default([]),
  /** 每个新会话默认携带的 MCP server（兼容旧配置；通常留空）。 */
  mcpServers: z.array(z.any()).default([]),
  /** 会话保活窗口：最后一次真实活动后维持多久（默认 1 小时）。 */
  keepaliveDurationMs: z.number().default(DEFAULT_KEEPALIVE_MS).volatile(),
  /** 空闲心跳间隔（默认 10 分钟，低于 Kimi 的缓存窗口）。 */
  keepaliveIntervalMs: z.number().default(DEFAULT_KEEPALIVE_INTERVAL_MS).volatile(),
  /** 单次心跳的等待上限。 */
  keepaliveTimeoutMs: z.number().default(DEFAULT_KEEPALIVE_TIMEOUT_MS).volatile(),
  startupTimeoutMs: z.number().default(30000),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
  env: z.dict(z.string()).default({}),
});

export { Config };

/** 模型可见的工具定义：会话目录 + 带会话选择的委派。 */
function kimiDelegateTool(ctx, provider) {
  return {
    name: 'subagent_kimi',
    description:
      'Delegate a self-contained task to Kimi Code — a separate agent with its own context and its own session memory. '
      + 'This tool starts it and returns its id immediately; the completion notice contains the final answer and the Kimi session id. '
      + 'Kimi keeps conversation memory per session. Omit `session` for a fresh, isolated session. '
      + 'To continue earlier Kimi work, call `kimi_sessions`, choose the session whose work summary fits, and pass its id as `session`; '
      + '`latest` continues the most recently active session in `cwd`. '
      + 'A session is bound to the directory it was created in: when continuing one, pass that directory as `cwd` if it differs from yours. '
      + 'For specialized MCP tools, call `kimi_mcp` and pass the needed names in `mcpServers`; a session remembers its selection for later runs. '
      + 'Control Kimi AgentSwarm with `swarm` and `maxSubagents`: pass swarm="off" for a task that must run only in the main agent, or cap the subagent count for research tasks. '
      + 'The default cap is 2 subagents; pass a higher number only when the task really needs parallel research. '
      + 'Before a long or expensive run, call `kimi_quota` to check the account subscription headroom.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: {
          type: 'string',
          description: 'Working directory for this run. Omit to inherit yours. A continued session runs in the directory it was created in; pass that directory when it differs.',
        },
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        prompt: {
          type: 'string',
          description: 'The complete, self-contained task for Kimi. A continued session also sees its earlier messages, so state what is new.',
        },
        session: {
          type: 'string',
          description: 'Kimi session to continue: an id from `kimi_sessions`, or `latest` for the newest session in `cwd`. Omit to start a new session.',
        },
        mcpServers: {
          type: 'array',
          items: { type: 'string' },
          description: 'MCP server names from `kimi_mcp` for this Kimi session (for example ["dxfcad"]). Omit to reuse the session\'s previous selection; pass [] to clear it.',
        },
        swarm: {
          type: 'string',
          enum: ['auto', 'off', 'on'],
          description: 'AgentSwarm policy. "off" explicitly forbids AgentSwarm/Agent/background subagents and forces concurrency to 1; "on" allows and encourages swarm use; "auto" leaves the choice to Kimi. Defaults to the provider config (auto).',
        },
        maxSubagents: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SWARM_SUBAGENTS,
          description: 'Maximum number of Kimi subagents for this task. It is enforced as a hard concurrency ceiling (KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY) and stated as a total budget in the prompt. Defaults to the provider config (2).',
        },
      },
      required: ['description', 'prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          subagentId: { type: 'string' },
        },
        required: ['kind', 'subagentId'],
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === undefined) throw new Error('subagent_kimi requires a calling agent');
      const hasCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0;
      const hasSession = typeof args.session === 'string' && args.session.trim().length > 0;
      const request = {
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        // 通过共享 seam 的 request 对象把“选哪个会话”传给 provider（同一进程、同一插件）。
        kimiCwdExplicit: hasCwd,
        ...(hasCwd ? { cwd: args.cwd } : {}),
        ...(hasSession ? { kimiSession: args.session.trim() } : {}),
        ...(Array.isArray(args.mcpServers) ? { kimiMcpServers: args.mcpServers } : {}),
        ...(typeof args.swarm === 'string' ? { kimiSwarmMode: args.swarm } : {}),
        ...(Number.isInteger(args.maxSubagents) ? { kimiSwarmMax: args.maxSubagents } : {}),
      };
      // DSH >= 0.2.1-rc.2: activation options are flat on SubagentActivationSpec.
      // The old nested `request` field would make spec.parent undefined and crash
      // inside startActivation (`spec.parent.id`).
      const activation = await ctx.subagents.startActivation({
        provider: provider.name,
        label: args.description,
        ...request,
        signal: exec.signal,
        delivery: 'parent',
      });
      return { kind: 'activation', subagentId: activation.childId };
    },
  };
}

/**
 * `kimi_quota`：只读账号额度，让主模型在委派长任务前判断订阅余量。
 * 额度是账号级利用率，不是具体任务的成本预测；工具描述里明确这一点。
 */
function kimiQuotaTool(provider) {
  return {
    name: 'kimi_quota',
    description:
      'Check the Kimi account quota before a long or expensive delegation. '
      + 'Returns the utilization and reset time of the 5-hour and 7-day windows (plus the monthly window or Extra Usage when the account reports them). '
      + 'Read-only. A high ratio is a risk signal, not an exact task cost estimate. '
      + 'The Kimi local server (`kimi web`) must be running; if it is not, the result explains how to start it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: {
          type: 'boolean',
          description: 'Bypass the 30-second cache and query the Kimi local server again.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const quota = await provider.getQuota({ refresh: args.refresh === true });
        return { text: formatQuota(quota) };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { text: /^Kimi quota/i.test(detail) ? detail : `Kimi quota unavailable: ${detail}` };
      }
    },
  };
}

/** `kimi_mcp`：只读 MCP 目录，告诉模型 subagent_kimi 可以按名字传哪些 server。 */
function kimiMcpTool(provider) {
  return {
    name: 'kimi_mcp',
    description:
      'List the MCP servers configured for Kimi subagents. Read-only. Pass the desired names as `subagent_kimi.mcpServers`; '
      + 'a Kimi session remembers its selection for later runs. Use this before assigning a specialized task such as CAD/DXF work.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: {
          type: 'string',
          description: 'Optional Kimi session id; also show the MCP set that session is currently using.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const catalog = provider.listMcpCatalog();
      const lines = ['Kimi MCP catalog:'];
      if (catalog.length === 0) {
        lines.push('- (none configured)');
      } else {
        for (const item of catalog) {
          const detail = item.description.length > 0 ? ` — ${item.description}` : '';
          lines.push(`- ${item.name} (${item.transport}: ${item.target})${detail}`);
        }
      }
      if (typeof args.session === 'string' && args.session.length > 0) {
        const selected = provider.sessionMcpServers(args.session);
        lines.push('', `Session ${args.session} MCP: ${selected.length === 0 ? '(none)' : selected.join(', ')}`);
      }
      lines.push('', 'Pass names to subagent_kimi.mcpServers, e.g. ["dxfcad"]. Omit to reuse the session default; pass [] to clear.');
      return { text: lines.join('\n') };
    },
  };
}

/** `kimi_sessions`：只读的会话目录/详情，让模型先看工作概述再决定复用哪个会话。 */
function kimiSessionsTool(provider) {
  return {
    name: 'kimi_sessions',
    description:
      'List Kimi Code sessions with their working directory, last activity, and a summary of the work delegated to each, so you can choose which session memory to continue. '
      + 'Read-only: it does not start or resume a session. Pass `session` to inspect one session\'s earlier tasks in detail, then pass that id to `subagent_kimi` as `session`. '
      + 'By default (scope="mine") only sessions created or continued by this plugin are listed; pass scope="all" to also see external sessions (e.g. created directly in a terminal).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: {
          type: 'string',
          description: 'Session id to inspect in detail instead of listing all sessions.',
        },
        cwd: {
          type: 'string',
          description: 'Only list sessions whose working directory is this path; relative paths resolve against the host process directory.',
        },
        scope: {
          type: 'string',
          enum: ['mine', 'all'],
          description: '"mine" (default): only sessions created or continued by this plugin. "all": every Kimi session on this machine, including ones created outside this plugin (e.g. in a terminal).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum sessions to list, newest first. Defaults to 12; at most 30.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const detail = typeof args.session === 'string' && args.session.trim().length > 0;
      const report = await provider.listSessions({
        cwd: args.cwd,
        session: detail ? args.session.trim() : undefined,
        limit: args.limit,
        scope: args.scope === 'all' ? 'all' : 'mine',
      });
      if (detail) {
        if (report.detail === undefined) {
          return { text: `${report.warning ?? 'Session not found.'}\nCall \`kimi_sessions\` without \`session\` to list ids.` };
        }
        return { text: formatSessionDetail(report.detail) };
      }
      return { text: formatSessionList(report, { cwd: listCwd(args.cwd) }) };
    },
  };
}

/** 在 `tools` 服务就绪后注册两个模型可见工具（headless/测试没有该服务时跳过）。 */
function registerKimiTools(ctx, provider) {
  if (typeof ctx.inject !== 'function') return;
  ctx.inject(['tools'], (scope) => {
    const tools = scope.tools;
    if (tools === undefined || typeof tools.register !== 'function') return;
    scope.effect?.(() => {
      const disposers = [
        tools.register(kimiDelegateTool(ctx, provider)),
        tools.register(kimiSessionsTool(provider)),
        tools.register(kimiQuotaTool(provider)),
        tools.register(kimiMcpTool(provider)),
      ];
      return () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* already unregistered */
          }
        }
      };
    });
  });
}

/** 注册 provider。 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config ?? {});
  assertPositiveFinite('subagent-kimi', 'startupTimeoutMs', resolved.startupTimeoutMs);
  assertPositiveFinite('subagent-kimi', 'disposeGraceMs', resolved.disposeGraceMs);
  assertPositiveFinite('subagent-kimi', 'keepaliveDurationMs', resolved.keepaliveDurationMs);
  assertPositiveFinite('subagent-kimi', 'keepaliveIntervalMs', resolved.keepaliveIntervalMs);
  assertPositiveFinite('subagent-kimi', 'keepaliveTimeoutMs', resolved.keepaliveTimeoutMs);
  if (!Number.isFinite(resolved.permissionTimeoutMs) || resolved.permissionTimeoutMs < 0) {
    throw new Error('subagent-kimi: permissionTimeoutMs must be a non-negative finite number');
  }
  if (!KIMI_SWARM_MODES.includes(resolved.swarmMode)) {
    throw new Error(`subagent-kimi: swarmMode must be one of ${KIMI_SWARM_MODES.join(', ')}`);
  }
  if (!Number.isInteger(resolved.swarmMaxConcurrency)
    || resolved.swarmMaxConcurrency < 1
    || resolved.swarmMaxConcurrency > MAX_SWARM_SUBAGENTS) {
    throw new Error(`subagent-kimi: swarmMaxConcurrency must be an integer from 1 to ${MAX_SWARM_SUBAGENTS}`);
  }

  const runs = new RunRegistry({
    filePath: resolved.persistRuns ? resolved.runsFile : undefined,
    logger: ctx.logger,
  });
  // 保活状态与台账同目录；persistRuns=false 时只保留在内存。
  const keepaliveFile = resolved.persistRuns ? defaultKeepaliveFile(resolved.runsFile) : undefined;
  // 传入原始 config（含 volatile 访问器），让 start() 每次读取最新值。
  const provider = new KimiProvider(resolved.providerName, ctx, config ?? {}, runs, keepaliveFile);
  ctx.subagents.registerProvider(provider);
  // 卸载/重载前落盘（运行结束时已经立即写过一次），并停掉保活计时器。
  ctx.effect?.(() => () => {
    provider.dispose();
    runs.flush();
  });
  // 模型侧：先用 kimi_sessions 看工作概述，再用 subagent_kimi 的 session 参数选择复用。
  registerKimiTools(ctx, provider);

  // 同源只读台账：供 Web Client 的 Kimi 运行面板拉取状态与历史。
  // `webServer` 只在 Web/Desktop profile 存在；headless/SDK 下这段不会激活。
  ctx.inject?.(['webServer'], (scope) => {
    scope.effect?.(() => {
      const dispose = mountRunRoutes(scope.webServer, runs, ctx.logger, {
        version: VERSION,
        settings: () => ctx.get?.('settings'),
        startPrompt: (payload) => provider.startFollowup(payload),
        cancelRun: (runId) => provider.cancelRun(runId),
        getQuota: (query) => provider.getQuota(query),
        listSubagents: (run) => provider.listRunSubagents(run),
        getSubagent: (run, agentId) => provider.getRunSubagent(run, agentId),
        deleteSession: (sessionId) => provider.deleteKimiSession(sessionId),
        listModels: () => provider.listConfigOptions(),
        keepalive: provider.keepalive,
        startKeepalive: (payload) => provider.startKeepalive(payload),
        stopKeepalive: (sessionId) => provider.stopKeepalive(sessionId),
        removeKeepalive: (sessionId) => provider.removeKeepalive(sessionId),
      });
      return () => {
        try {
          dispose();
        } catch {
          /* route already removed */
        }
      };
    });
  });
}
