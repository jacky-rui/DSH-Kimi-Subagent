/**
 * Kimi 内部子代理记录导入。
 *
 * Kimi Code 的父代理启动内部 agent 时，会在会话目录写入：
 *   sessions/<workspace>/<sessionId>/agents/main/wire.jsonl
 *   sessions/<workspace>/<sessionId>/agents/agent-N/wire.jsonl
 *
 * 父 wire 含 `subagent.spawned/started/completed/failed/cancelled` 生命周期；
 * 子 wire 含 `profile.bind`、`turn.prompt`、`context.append_loop_event` 等
 * 增量记录。本模块只读这些文件，把它们归一化成面板可消费的 summary/detail，
 * 并支持按字节偏移增量读取（实时导入）。不读取 credentials/token。
 *
 * @module @local/dsh-subagent-kimi/agent-records
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const MAX_AGENT_EVENT_TEXT_CHARS = 12000;
export const MAX_AGENT_EVENT_VALUE_CHARS = 20000;
export const MAX_AGENT_EVENTS = 120;

/** 解析 Kimi 数据根目录；支持显式 home / KIMI_CODE_HOME / ~/.kimi-code。 */
export function resolveKimiHome(home) {
  if (typeof home === 'string' && home.trim().length > 0) return resolve(home.trim());
  const configured = process.env.KIMI_CODE_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) return resolve(configured.trim());
  return join(homedir(), '.kimi-code');
}

function readJsonLines(file) {
  if (!existsSync(file)) return [];
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const result = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      const value = JSON.parse(line);
      if (value !== null && typeof value === 'object') result.push(value);
    } catch {
      /* 半行/损坏行：跳过，下一次增量读取会重试 */
    }
  }
  return result;
}

function statKey(file) {
  try {
    const info = statSync(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return undefined;
  }
}

function clip(text, max = MAX_AGENT_EVENT_TEXT_CHARS) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]`;
}

function clipValue(value, max = MAX_AGENT_EVENT_VALUE_CHARS) {
  if (typeof value === 'string') return clip(value, max);
  if (Array.isArray(value)) return value.map((item) => clipValue(item, max));
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = clipValue(item, max);
    return result;
  }
  return value;
}

function normalizeDir(path) {
  return typeof path === 'string' && path.length > 0 ? resolve(path).replace(/[\\/]+$/, '').toLowerCase() : undefined;
}

/** 在 sessions/<workspace>/<sessionId> 中找会话目录；重复时取最新。 */
export function discoverSessionDir(sessionId, { home } = {}) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return undefined;
  const root = join(resolveKimiHome(home), 'sessions');
  if (!existsSync(root)) return undefined;
  let best;
  let bestTime = -1;
  for (const workspace of readdirSync(root)) {
    const candidate = join(root, workspace, sessionId);
    if (!existsSync(candidate)) continue;
    let time = 0;
    try {
      time = statSync(candidate).mtimeMs;
    } catch {
      /* keep 0 */
    }
    if (time > bestTime) {
      best = candidate;
      bestTime = time;
    }
  }
  return best;
}

function sessionAgentsDir(sessionDir) {
  return join(sessionDir, 'agents');
}

function listAgentDirs(sessionDir) {
  const dir = sessionAgentsDir(sessionDir);
  if (!existsSync(dir)) return [];
  const result = [];
  for (const name of readdirSync(dir)) {
    if (name === 'main' || !name.startsWith('agent-')) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).isDirectory()) result.push({ id: name, dir: path, wire: join(path, 'wire.jsonl') });
    } catch {
      /* skip */
    }
  }
  result.sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
  return result;
}

function parseMainLifecycle(sessionDir) {
  const map = new Map();
  const file = join(sessionAgentsDir(sessionDir), 'main', 'wire.jsonl');
  for (const entry of readJsonLines(file)) {
    if (typeof entry.type !== 'string' || !entry.type.startsWith('subagent.')) continue;
    const id = typeof entry.subagentId === 'string' ? entry.subagentId : undefined;
    if (id === undefined) continue;
    const current = map.get(id) ?? { id, status: 'unknown' };
    switch (entry.type) {
      case 'subagent.spawned':
        current.name = typeof entry.subagentName === 'string' ? entry.subagentName : current.name;
        current.description = typeof entry.description === 'string' ? entry.description : current.description;
        current.parentToolCallId = typeof entry.parentToolCallId === 'string' ? entry.parentToolCallId : current.parentToolCallId;
        current.parentAgentId = typeof entry.parentAgentId === 'string' ? entry.parentAgentId : current.parentAgentId;
        current.callerAgentId = typeof entry.callerAgentId === 'string' ? entry.callerAgentId : current.callerAgentId;
        current.taskId = typeof entry.taskId === 'string' ? entry.taskId : current.taskId;
        current.model = typeof entry.model === 'string' ? entry.model : current.model;
        current.thinking = typeof entry.thinkingEffort === 'string' ? entry.thinkingEffort : current.thinking;
        current.startedAt = Number(entry.time) || current.startedAt;
        current.status = 'running';
        break;
      case 'subagent.started':
        current.startedAt = current.startedAt ?? (Number(entry.time) || undefined);
        if (current.status === 'unknown') current.status = 'running';
        break;
      case 'subagent.completed':
        current.status = 'completed';
        current.endedAt = Number(entry.time) || current.endedAt;
        current.resultSummary = typeof entry.resultSummary === 'string' ? clip(entry.resultSummary) : current.resultSummary;
        current.usage = entry.usage ?? current.usage;
        current.contextTokens = typeof entry.contextTokens === 'number' ? entry.contextTokens : current.contextTokens;
        break;
      case 'subagent.failed':
        current.status = 'failed';
        current.endedAt = Number(entry.time) || current.endedAt;
        current.error = typeof entry.error === 'string' ? entry.error : current.error;
        break;
      case 'subagent.cancelled':
        current.status = 'cancelled';
        current.endedAt = Number(entry.time) || current.endedAt;
        break;
      default:
        break;
    }
    map.set(id, current);
  }
  return map;
}

function toolKind(name) {
  switch (String(name ?? '').toLowerCase()) {
    case 'read':
    case 'readfile':
      return 'read';
    case 'write':
    case 'writefile':
      return 'edit';
    case 'edit':
    case 'applypatch':
      return 'edit';
    case 'bash':
    case 'shell':
    case 'run':
      return 'execute';
    case 'grep':
    case 'search':
    case 'glob':
      return 'read';
    case 'agent':
    case 'task':
      return 'other';
    default:
      return 'other';
  }
}

function toolTitle(name, args, display) {
  const input = args !== null && typeof args === 'object' ? args : {};
  const path = typeof input.path === 'string' ? input.path
    : typeof input.file_path === 'string' ? input.file_path
      : typeof display?.path === 'string' ? display.path : undefined;
  const command = typeof input.command === 'string' ? input.command : undefined;
  if (display !== null && typeof display === 'object') {
    if (display.kind === 'file_io') {
      const operation = typeof display.operation === 'string' ? display.operation : 'read';
      return `${operation[0].toUpperCase()}${operation.slice(1)} ${path ?? display.path ?? ''}`.trim();
    }
    if (display.kind === 'execute' && command !== undefined) return `Run ${command}`;
    if (display.kind === 'search') return `Search ${input.query ?? input.pattern ?? ''}`.trim();
  }
  if (command !== undefined) return `Run ${command}`;
  if (path !== undefined) return `${name ?? 'tool'} ${path}`;
  return typeof name === 'string' && name.length > 0 ? name : 'tool';
}

function toolDiffs(args) {
  if (args === null || typeof args !== 'object') return undefined;
  const path = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : undefined;
  const oldText = typeof args.old_string === 'string' ? args.old_string
    : typeof args.old_str === 'string' ? args.old_str
      : typeof args.oldText === 'string' ? args.oldText : undefined;
  const newText = typeof args.new_string === 'string' ? args.new_string
    : typeof args.new_str === 'string' ? args.new_str
      : typeof args.newText === 'string' ? args.newText : undefined;
  if (path === undefined || oldText === undefined || newText === undefined) return undefined;
  return [{ path, oldText, newText }];
}

function createToolEvent(event, at) {
  const args = event.args !== null && typeof event.args === 'object' ? event.args : {};
  const tool = {
    type: 'tool',
    id: typeof event.toolCallId === 'string' ? event.toolCallId : undefined,
    title: toolTitle(event.name, args, event.display),
    kind: toolKind(event.name),
    status: 'pending',
    input: clipValue(args),
    content: undefined,
    output: undefined,
    locations: undefined,
    diffs: toolDiffs(args),
    startedAt: at,
    endedAt: undefined,
  };
  return tool;
}

function applyToolResult(tool, event, at) {
  const result = event.result !== null && typeof event.result === 'object' ? event.result : { output: event.result };
  tool.status = result?.isError === true || event.isError === true ? 'failed' : 'completed';
  tool.output = clipValue(result?.output ?? result);
  if (Array.isArray(result?.content)) tool.content = clipValue(result.content);
  tool.endedAt = at;
  if (typeof result?.durationMs === 'number') tool.durationMs = result.durationMs;
}

function parseChildWire(sessionDir, agentId) {
  const file = join(sessionAgentsDir(sessionDir), agentId, 'wire.jsonl');
  const info = {
    id: agentId,
    name: undefined,
    description: undefined,
    model: undefined,
    thinking: undefined,
    profileName: undefined,
    prompt: undefined,
    events: [],
    tools: [],
    plan: undefined,
    usage: undefined,
    contextTokens: undefined,
    status: 'unknown',
    error: undefined,
    startedAt: undefined,
    endedAt: undefined,
    resultSummary: undefined,
    lastActivityAt: undefined,
  };
  const toolMap = new Map();
  let finalText = '';
  const push = (event) => {
    info.events.push(event);
    if (info.events.length > MAX_AGENT_EVENTS) info.events.splice(0, info.events.length - MAX_AGENT_EVENTS);
  };
  const updateToolMap = () => {
    info.tools = [...toolMap.values()].map((tool) => ({
      id: tool.id,
      title: tool.title,
      kind: tool.kind,
      status: tool.status,
      startedAt: tool.startedAt,
      endedAt: tool.endedAt,
    }));
  };
  for (const entry of readJsonLines(file)) {
    const at = Number(entry.time) || 0;
    info.lastActivityAt = Math.max(info.lastActivityAt ?? 0, at);
    switch (entry.type) {
      case 'metadata':
        info.startedAt = info.startedAt ?? (Number(entry.created_at) || at || undefined);
        break;
      case 'profile.bind':
        info.model = typeof entry.modelAlias === 'string' ? entry.modelAlias : info.model;
        info.profileName = typeof entry.profileName === 'string' ? entry.profileName : info.profileName;
        info.thinking = typeof entry.thinkingEffort === 'string' ? entry.thinkingEffort : info.thinking;
        break;
      case 'turn.prompt': {
        const parts = Array.isArray(entry.input) ? entry.input : [];
        const text = parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n').trim();
        if (text.length > 0) info.prompt = clip(text, 2000);
        break;
      }
      case 'context.append_loop_event': {
        const event = entry.event;
        if (event === null || typeof event !== 'object') break;
        if (event.type === 'content.part') {
          const part = event.part;
          if (part?.type === 'think' && typeof part.think === 'string' && part.think.length > 0) {
            push({ type: 'thought', text: clip(part.think), at });
          } else if (part?.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
            finalText = part.text;
            push({ type: 'text', text: clip(part.text), at });
          }
        } else if (event.type === 'tool.call') {
          const tool = createToolEvent(event, at);
          if (tool.id !== undefined) {
            toolMap.set(tool.id, tool);
            info.tools.push(tool);
            push(tool);
          }
        } else if (event.type === 'tool.result') {
          const id = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
          const tool = id === undefined ? undefined : toolMap.get(id);
          if (tool !== undefined) {
            applyToolResult(tool, event, at);
          }
        } else if (event.type === 'step.end') {
          if (event.usage !== undefined) info.usage = event.usage;
        }
        break;
      }
      case 'agent.message.appended': {
        const message = entry.message?.message ?? entry.message;
        if (message?.role === 'assistant') {
          for (const part of Array.isArray(message.content) ? message.content : []) {
            if (part?.type === 'think' && typeof part.think === 'string' && info.events.length === 0) {
              push({ type: 'thought', text: clip(part.think), at });
            } else if (part?.type === 'text' && typeof part.text === 'string' && info.events.length === 0) {
              finalText = part.text;
              push({ type: 'text', text: clip(part.text), at });
            }
          }
        }
        break;
      }
      case 'usage.record':
        if (entry.usage !== undefined) info.usage = entry.usage;
        break;
      case 'agent.turn.ended':
        info.endedAt = at || info.endedAt;
        if (entry.outcome === 'aborted') info.status = 'cancelled';
        else if (entry.outcome === 'failed') info.status = 'failed';
        else info.status = 'completed';
        break;
      case 'turn.ended':
        info.endedAt = at || info.endedAt;
        if (entry.reason === 'cancelled') info.status = 'cancelled';
        else if (entry.reason === 'failed') info.status = 'failed';
        else info.status = 'completed';
        break;
      case 'turn.cancel':
      case 'turn.step.interrupted':
        info.status = 'cancelled';
        info.endedAt = at || info.endedAt;
        break;
      default:
        break;
    }
  }
  info.tools = [...toolMap.values()].map((tool) => ({
    id: tool.id,
    title: tool.title,
    kind: tool.kind,
    status: tool.status,
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
  }));
  updateToolMap();
  if (info.status === 'unknown' && finalText.length > 0) info.status = 'completed';
  if (info.resultSummary === undefined && finalText.length > 0) info.resultSummary = clip(finalText);
  return info;
}

function mergeAgent(lifecycle, child, { parentStatus } = {}) {
  const status = lifecycle?.status && lifecycle.status !== 'unknown'
    ? lifecycle.status
    : child?.status && child.status !== 'unknown'
      ? child.status
      : parentStatus === 'aborted'
        ? 'cancelled'
        : parentStatus === 'error'
          ? 'failed'
          : parentStatus === 'running' || parentStatus === 'starting'
            ? 'running'
            : 'unknown';
  const startedAt = lifecycle?.startedAt ?? child?.startedAt;
  const endedAt = lifecycle?.endedAt ?? child?.endedAt;
  return {
    id: lifecycle?.id ?? child?.id,
    name: lifecycle?.name ?? child?.profileName ?? 'agent',
    description: lifecycle?.description,
    status,
    model: lifecycle?.model ?? child?.model,
    thinking: lifecycle?.thinking ?? child?.thinking,
    parentToolCallId: lifecycle?.parentToolCallId,
    parentAgentId: lifecycle?.parentAgentId,
    callerAgentId: lifecycle?.callerAgentId,
    taskId: lifecycle?.taskId,
    startedAt,
    endedAt,
    durationMs: typeof startedAt === 'number' && typeof endedAt === 'number' ? Math.max(0, endedAt - startedAt) : undefined,
    resultSummary: lifecycle?.resultSummary ?? child?.resultSummary,
    error: lifecycle?.error ?? child?.error,
    contextTokens: lifecycle?.contextTokens ?? child?.contextTokens,
    usage: lifecycle?.usage ?? child?.usage,
    eventCount: child?.events?.length ?? 0,
    toolCount: child?.tools?.length ?? 0,
    lastActivityAt: child?.lastActivityAt ?? endedAt ?? startedAt,
    prompt: child?.prompt,
    events: child?.events ?? [],
    tools: child?.tools ?? [],
    plan: child?.plan,
  };
}

/**
 * 列出一个 Kimi session 的内部 agent 摘要。
 * @param {string} sessionId
 * @param {{home?:string,parentStatus?:string}} [options]
 */
export function listAgentRecords(sessionId, { home, parentStatus } = {}) {
  const sessionDir = discoverSessionDir(sessionId, { home });
  if (sessionDir === undefined) return [];
  return listAgentRecordsInDir(sessionDir, { parentStatus });
}

function listAgentRecordsInDir(sessionDir, { parentStatus } = {}) {
  const lifecycle = parseMainLifecycle(sessionDir);
  const dirs = listAgentDirs(sessionDir);
  const dirMap = new Map(dirs.map((item) => [item.id, item]));
  const ids = new Set([...lifecycle.keys(), ...dirMap.keys()]);
  const result = [];
  for (const id of ids) {
    const child = dirMap.has(id) ? parseChildWire(sessionDir, id) : undefined;
    const detail = mergeAgent(lifecycle.get(id), child, { parentStatus });
    result.push(summaryOf(detail));
  }
  return result.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.id.localeCompare(right.id));
}

function summaryOf(detail) {
  return {
    id: detail.id,
    name: detail.name,
    description: detail.description,
    status: detail.status,
    model: detail.model,
    thinking: detail.thinking,
    parentToolCallId: detail.parentToolCallId,
    taskId: detail.taskId,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt,
    durationMs: detail.durationMs,
    resultSummary: detail.resultSummary,
    error: detail.error,
    contextTokens: detail.contextTokens,
    usage: detail.usage,
    eventCount: detail.eventCount,
    toolCount: detail.toolCount,
    lastActivityAt: detail.lastActivityAt,
  };
}

/**
 * 读取一个内部 agent 的完整记录（含 events/tools/prompt）。
 * @param {string} sessionId
 * @param {string} agentId
 * @param {{home?:string,parentStatus?:string}} [options]
 */
export function readAgentRecord(sessionId, agentId, { home, parentStatus } = {}) {
  const sessionDir = discoverSessionDir(sessionId, { home });
  if (sessionDir === undefined) return undefined;
  const lifecycle = parseMainLifecycle(sessionDir);
  const dirs = listAgentDirs(sessionDir);
  const dir = dirs.find((item) => item.id === agentId);
  const life = lifecycle.get(agentId);
  if (dir === undefined && life === undefined) return undefined;
  const child = dir === undefined ? undefined : parseChildWire(sessionDir, agentId);
  return mergeAgent(life, child, { parentStatus });
}

/**
 * 带 mtime/size 缓存的只读 store；供 Host 在每次轮询时复用。
 * - `list(sessionId, {parentStatus})`
 * - `get(sessionId, agentId, {parentStatus})`
 */
export function createAgentRecordStore({ home } = {}) {
  const root = resolveKimiHome(home);
  const childCache = new Map();
  const mainCache = new Map();

  const getSessionDir = (sessionId) => discoverSessionDir(sessionId, { home: root });

  const getMain = (sessionDir) => {
    const file = join(sessionAgentsDir(sessionDir), 'main', 'wire.jsonl');
    const key = statKey(file) ?? 'missing';
    const cached = mainCache.get(sessionDir);
    if (cached !== undefined && cached.key === key) return cached.value;
    const value = parseMainLifecycle(sessionDir);
    mainCache.set(sessionDir, { key, value });
    return value;
  };

  const getChild = (sessionDir, id) => {
    const file = join(sessionAgentsDir(sessionDir), id, 'wire.jsonl');
    const key = statKey(file) ?? 'missing';
    const cached = childCache.get(file);
    if (cached !== undefined && cached.key === key) return cached.value;
    const value = parseChildWire(sessionDir, id);
    childCache.set(file, { key, value });
    return value;
  };

  const buildList = (sessionDir, parentStatus) => {
    const lifecycle = getMain(sessionDir);
    const dirs = listAgentDirs(sessionDir);
    const dirMap = new Map(dirs.map((item) => [item.id, item]));
    const ids = new Set([...lifecycle.keys(), ...dirMap.keys()]);
    const result = [];
    for (const id of ids) {
      const child = dirMap.has(id) ? getChild(sessionDir, id) : undefined;
      result.push(summaryOf(mergeAgent(lifecycle.get(id), child, { parentStatus })));
    }
    return result.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.id.localeCompare(right.id));
  };

  return {
    home: root,
    list(sessionId, { parentStatus } = {}) {
      const sessionDir = getSessionDir(sessionId);
      return sessionDir === undefined ? [] : buildList(sessionDir, parentStatus);
    },
    get(sessionId, agentId, { parentStatus } = {}) {
      const sessionDir = getSessionDir(sessionId);
      if (sessionDir === undefined) return undefined;
      const lifecycle = getMain(sessionDir);
      const dir = listAgentDirs(sessionDir).find((item) => item.id === agentId);
      const life = lifecycle.get(agentId);
      if (dir === undefined && life === undefined) return undefined;
      return mergeAgent(life, dir === undefined ? undefined : getChild(sessionDir, agentId), { parentStatus });
    },
    clear() {
      childCache.clear();
      mainCache.clear();
    },
  };
}

/**
 * 增量读取 append-only NDJSON wire：只消费完整行，保留未完成尾行。
 * 每次调用重新 stat，文件变小（截断）时自动从头开始。
 */
export class WireReader {
  constructor(file) {
    this.file = file;
    this.offset = 0;
  }

  readNew() {
    let buffer;
    try {
      buffer = readFileSync(this.file);
    } catch {
      return [];
    }
    if (buffer.length < this.offset) this.offset = 0;
    const chunk = buffer.subarray(this.offset);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) return [];
    const complete = chunk.subarray(0, lastNewline + 1).toString('utf8');
    this.offset += lastNewline + 1;
    const result = [];
    for (const line of complete.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      try {
        const value = JSON.parse(line);
        if (value !== null && typeof value === 'object') result.push(value);
      } catch {
        /* ignore malformed complete line */
      }
    }
    return result;
  }
}

export function createWireReader(file) {
  return new WireReader(file);
}
