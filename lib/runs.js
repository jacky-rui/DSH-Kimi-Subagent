/**
 * Kimi 子代理运行台账（Host 侧）。
 *
 * 外部 provider 在 `@deepseek-ai/dsh-subagent` 里没有本地 Session，因此 DSH 的
 * 子智能体面板只能看到一个不可展开的 external 叶子。本模块把每次委派的关键事实
 * （提示词、答案、工具、用量、状态、Kimi 会话）记下来，通过同源 `/kimi-api`
 * 暴露给本包的 Client 面板，用来展示「历史记录 + 当前运行状态」。
 *
 * 持久化：默认写入 `%DSH_HOME%\\kimi-subagent\\runs.json`（没有 DSH_HOME 时用
 * `~/.dsh/kimi-subagent/runs.json`）。写入走 tmp + rename 的原子替换；运行结束时
 * 立即落盘，运行中 300ms 防抖。进程重启后加载历史，未结束的运行标记为
 * `aborted` + `interrupted`，并在诊断里说明。
 *
 * @module @local/dsh-subagent-kimi/runs
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** 最多保留的运行条数，避免长跑进程/文件无限增长。 */
const MAX_RUNS = 100;
/** 单条提示词/答复落盘时的最大字符数（面板的实时快照不截断）。 */
const MAX_TEXT_CHARS = 100_000;
/** 台账文件格式版本。 */
const RUNS_VERSION = 1;
/** 结束态集合：这些状态立即落盘。 */
const TERMINAL = new Set(['completed', 'error', 'aborted', 'max-tokens']);
/** API 前缀（与 Client 面板约定一致）。 */
export const API_PREFIX = '/kimi-api';

/**
 * 默认台账文件位置。优先 `DSH_HOME`，其次 `~/.dsh`。
 * @returns 绝对路径
 */
export function defaultRunsFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  return join(home, 'kimi-subagent', 'runs.json');
}

/** 按最大字符数截断，保留头部（提示词/答复的关键信息通常在前部）。 */
function truncate(text) {
  if (typeof text !== 'string' || text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n…[truncated ${text.length - MAX_TEXT_CHARS} chars]`;
}

/** 深拷贝 JSON 安全值（事件里的 input/content 可能是嵌套数组/对象）。 */
function cloneJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/** 只保留 JSON 安全的字段。 */
function cloneRun(run, { truncateText = false, includeEvents = true } = {}) {
  return {
    id: run.id,
    label: run.label,
    prompt: truncateText ? truncate(run.prompt) : run.prompt,
    cwd: run.cwd,
    parentSessionId: run.parentSessionId,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    endedAt: run.endedAt,
    status: run.status,
    stopReason: run.stopReason,
    sessionId: run.sessionId,
    resumed: run.resumed === true,
    title: run.title,
    model: run.model,
    mode: run.mode,
    thinking: run.thinking,
    permissionMode: run.permissionMode,
    mcpServers: Array.isArray(run.mcpServers) ? [...run.mcpServers] : [],
    tools: Array.isArray(run.tools) ? run.tools.map((tool) => ({ ...tool })) : [],
    usage: run.usage === undefined ? undefined : { ...run.usage },
    ...(includeEvents ? {
      events: Array.isArray(run.events) ? cloneJson(run.events) : undefined,
      plan: run.plan === undefined ? undefined : cloneJson(run.plan),
    } : {}),
    answer: truncateText ? truncate(run.answer) : run.answer,
    diagnostic: run.diagnostic,
    error: run.error,
    ...(run.origin === 'provider' || run.origin === 'external' ? { origin: run.origin } : {}),
    ...(run.interrupted === true ? { interrupted: true } : {}),
  };
}

/** 判断一个持久化条目是否像一个运行记录。 */
function isRunLike(value) {
  return value !== null && typeof value === 'object' && typeof value.id === 'string' && typeof value.startedAt === 'number';
}

/** 运行台账：record / patch / snapshot / clearFinished / flush，可选落盘。 */
export class RunRegistry {
  #runs = [];
  #filePath;
  #logger;
  #maxRuns;
  #timer;

  /**
   * @param options.filePath 落盘文件；省略则只在内存
   * @param options.logger 诊断输出
   * @param options.maxRuns 保留条数
   */
  constructor(options = {}) {
    this.#filePath = typeof options.filePath === 'string' && options.filePath.length > 0 ? options.filePath : undefined;
    this.#logger = options.logger;
    this.#maxRuns = Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : MAX_RUNS;
    this.#load();
  }

  /** 台账文件路径（未启用落盘时为 undefined）。 */
  get filePath() {
    return this.#filePath;
  }

  /** 新增一条运行记录（由 provider.start 在启动阶段调用）。 */
  record(run) {
    this.#runs.push({ ...run, updatedAt: Date.now() });
    if (this.#runs.length > this.#maxRuns) this.#runs.splice(0, this.#runs.length - this.#maxRuns);
    this.#scheduleSave();
  }

  /** 就地更新一条运行记录；未知 id 静默忽略（run 可能已被清理）。 */
  patch(id, patch) {
    const index = this.#runs.findIndex((run) => run.id === id);
    if (index < 0) return;
    this.#runs[index] = { ...this.#runs[index], ...patch, updatedAt: Date.now() };
    if (TERMINAL.has(patch.status)) this.flush();
    else this.#scheduleSave();
  }

  /**
   * 最新在前的快照，可直接 JSON 序列化。
   * @param options.includeEvents 是否带完整事件流（列表接口默认不带，详情接口带）
   */
  snapshot({ includeEvents = true } = {}) {
    return this.#runs
      .slice()
      .sort((left, right) => right.startedAt - left.startedAt)
      .map((run) => cloneRun(run, { includeEvents }));
  }

  /** 按 id 取单条运行（含事件流）；未知 id 返回 undefined。 */
  get(id, { includeEvents = true } = {}) {
    const run = this.#runs.find((item) => item.id === id);
    return run === undefined ? undefined : cloneRun(run, { includeEvents });
  }

  /** 删除所有已结束的运行，保留 starting / running。 */
  clearFinished() {
    const before = this.#runs.length;
    this.#runs = this.#runs.filter((run) => run.status === 'starting' || run.status === 'running');
    this.flush();
    return before - this.#runs.length;
  }

  /** 删除某个 Kimi 会话的全部台账记录（不触碰 Kimi 自己的会话文件）。 */
  removeSession(sessionId) {
    const before = this.#runs.length;
    this.#runs = this.#runs.filter((run) => run.sessionId !== sessionId);
    this.flush();
    return before - this.#runs.length;
  }

  /** 清空全部台账记录，并删除落盘文件。 */
  clearAll() {
    const removed = this.#runs.length;
    this.#runs = [];
    this.flush();
    return removed;
  }

  /** 立即把当前快照写入磁盘（幂等；未启用落盘时为空操作）。 */
  flush() {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#filePath === undefined) return;
    if (this.#runs.length === 0) {
      // 没有记录时直接删除落盘文件，而不是留下一个空 JSON。
      try {
        if (existsSync(this.#filePath)) unlinkSync(this.#filePath);
      } catch (error) {
        this.#logger?.warn?.(
          `[subagent-kimi] could not remove ${this.#filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      const payload = {
        version: RUNS_VERSION,
        savedAt: Date.now(),
        runs: this.#runs
          .slice()
          .sort((left, right) => right.startedAt - left.startedAt)
          .map((run) => cloneRun(run, { truncateText: true })),
      };
      const temporary = `${this.#filePath}.tmp`;
      writeFileSync(temporary, JSON.stringify(payload), 'utf8');
      renameSync(temporary, this.#filePath);
    } catch (error) {
      this.#logger?.warn?.(
        `[subagent-kimi] could not persist runs to ${this.#filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** 300ms 防抖落盘；计时器不阻止进程退出。 */
  #scheduleSave() {
    if (this.#filePath === undefined) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.flush();
    }, 300);
    this.#timer.unref?.();
  }

  /** 启动时加载磁盘历史；未完成的运行标记为中断。 */
  #load() {
    if (this.#filePath === undefined || !existsSync(this.#filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'));
      const runs = Array.isArray(parsed) ? parsed : parsed?.runs;
      if (!Array.isArray(runs)) return;
      const now = Date.now();
      this.#runs = runs
        .filter(isRunLike)
        .slice(-this.#maxRuns)
        .map((run) => {
          if (run.status !== 'running' && run.status !== 'starting') return { ...run };
          return {
            ...run,
            status: 'aborted',
            endedAt: typeof run.endedAt === 'number' ? run.endedAt : now,
            interrupted: true,
            diagnostic: run.diagnostic ?? 'Host restarted before this Kimi run finished.',
          };
        });
    } catch (error) {
      this.#logger?.warn?.(
        `[subagent-kimi] could not read runs from ${this.#filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** 写 JSON 响应（与 Host 其它同源路由一致）。 */
function json(res, status, value) {
  let body;
  try {
    body = Buffer.from(JSON.stringify(value), 'utf8');
  } catch {
    body = Buffer.from('{"ok":false,"error":"unserializable"}', 'utf8');
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** 读取小型 JSON 请求体（上限 64 KiB）。 */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * 挂载只读（外加清理/对话）台账路由：
 *   GET    /kimi-api/runs     → { ok, runs, now }
 *   DELETE /kimi-api/runs     → 清掉已结束记录
 *   POST   /kimi-api/prompt   → 在既有 Kimi 会话上继续一轮（面板输入框）
 *   POST   /kimi-api/keepalive → 开启/停止会话保活（面板保活条）
 *   GET    /kimi-api/keepalive → 当前保活状态（诊断用）
 *   POST   /kimi-api/run/:id/cancel → 停止一个运行中的 run（面板“停止”按钮）
 *   GET    /kimi-api/run/:id/agents/:agentId → 内部子代理记录（options.getSubagent）
 *   GET    /kimi-api/models   → Kimi configOptions 驱动的模型/思考/权限档选项（options.listModels）
 *   GET    /kimi-api/quota    → 账号 5 小时/7 天额度（options.getQuota）
 *   GET    /kimi-api/status   → 路由/设置命名空间/落盘位置（诊断用）
 *
 * @returns webServer 的注销函数
 */
export function mountRunRoutes(webServer, registry, logger, options = {}) {
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      if (path === `${API_PREFIX}/status`) {
        let settingsServed;
        let namespaces = [];
        let settingsKeys = [];
        try {
          const descriptors = options.settings?.()?.describe?.() ?? [];
          namespaces = descriptors.map((descriptor) => String(descriptor?.ns ?? '')).filter((ns) => ns.length > 0);
          settingsServed = namespaces.includes('subagent-kimi');
          const ours = descriptors.find((descriptor) => String(descriptor?.ns ?? '').includes('subagent-kimi'));
          const formSchema = ours?.schema ?? {};
          settingsKeys = Object.keys(formSchema.properties ?? formSchema.dict ?? {});
        } catch (error) {
          settingsServed = undefined;
          namespaces = [`error: ${error instanceof Error ? error.message : String(error)}`];
        }
        json(res, 200, {
          ok: true,
          version: options.version,
          runs: registry.snapshot({ includeEvents: false }).length,
          settingsServed,
          namespaces,
          settingsKeys,
          runsFile: registry.filePath,
          promptApi: typeof options.startPrompt === 'function',
          cancelApi: typeof options.cancelRun === 'function',
          quotaApi: typeof options.getQuota === 'function',
          agentRecordsApi: typeof options.getSubagent === 'function',
          sessionsApi: typeof options.deleteSession === 'function',
          keepaliveApi: typeof options.startKeepalive === 'function',
          now: Date.now(),
        });
        return;
      }
      if (path === `${API_PREFIX}/keepalive`) {
        if (req.method === 'GET' || req.method === undefined) {
          json(res, 200, {
            ok: true,
            keepalive: typeof options.keepalive?.snapshot === 'function' ? options.keepalive.snapshot() : [],
            now: Date.now(),
          });
          return;
        }
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          json(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_body' });
          return;
        }
        const requested = Array.isArray(body.sessionIds) ? body.sessionIds : [body.sessionId];
        const sessionIds = [...new Set(requested
          .filter((item) => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0))];
        if (sessionIds.length === 0) {
          json(res, 400, { ok: false, error: 'sessionId or sessionIds is required' });
          return;
        }
        const action = body.action === 'stop' ? 'stop' : 'start';
        const durationMs = body.durationMs === undefined ? undefined : Number(body.durationMs);
        if (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs <= 0)) {
          json(res, 400, { ok: false, error: 'durationMs must be a positive number' });
          return;
        }
        const intervalMs = body.intervalMs === undefined ? undefined : Number(body.intervalMs);
        if (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs <= 0)) {
          json(res, 400, { ok: false, error: 'intervalMs must be a positive number' });
          return;
        }
        const cwd = sessionIds.length === 1 && typeof body.cwd === 'string' ? body.cwd.trim() : '';
        const parentSessionId = typeof body.parentSessionId === 'string' ? body.parentSessionId.trim() : '';
        const permissionMode = typeof body.permissionMode === 'string' ? body.permissionMode.trim() : '';
        const keepalives = [];
        const errors = [];
        if (action === 'stop') {
          if (typeof options.stopKeepalive !== 'function') {
            json(res, 501, { ok: false, error: 'keepalive_unavailable' });
            return;
          }
          for (const sessionId of sessionIds) {
            try {
              const state = options.stopKeepalive(sessionId);
              if (state !== undefined && state !== null) keepalives.push(state);
            } catch (error) {
              errors.push({ sessionId, error: error instanceof Error ? error.message : String(error) });
            }
          }
        } else {
          if (typeof options.startKeepalive !== 'function') {
            json(res, 501, { ok: false, error: 'keepalive_unavailable' });
            return;
          }
          for (const sessionId of sessionIds) {
            try {
              const state = await options.startKeepalive({
                sessionId,
                ...(cwd.length === 0 ? {} : { cwd }),
                ...(durationMs === undefined ? {} : { durationMs }),
                ...(intervalMs === undefined ? {} : { intervalMs }),
                ...(parentSessionId.length === 0 ? {} : { parentSessionId }),
                ...(permissionMode.length === 0 ? {} : { permissionMode }),
              });
              if (state !== undefined && state !== null) keepalives.push(state);
            } catch (error) {
              errors.push({ sessionId, error: error instanceof Error ? error.message : String(error) });
            }
          }
        }
        json(res, 200, {
          ok: errors.length === 0,
          action,
          keepalives,
          errors,
          keepalive: keepalives[0] ?? null,
          now: Date.now(),
        });
        return;
      }
      if (path === `${API_PREFIX}/models`) {
        if (req.method !== 'GET' && req.method !== undefined) {
          json(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        if (typeof options.listModels !== 'function') {
          json(res, 501, { ok: false, error: 'models_unavailable' });
          return;
        }
        try {
          const listed = await options.listModels();
          json(res, 200, {
            ok: true,
            options: listed?.options ?? [],
            choices: listed?.choices ?? { model: [], thinking: [], mode: [] },
            cachedAt: listed?.cachedAt ?? null,
          });
        } catch (error) {
          // 拉取失败也回 JSON（不 500）：设置页据此回退内置列表。
          json(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (path === `${API_PREFIX}/quota`) {
        if (req.method !== 'GET' && req.method !== undefined) {
          json(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        if (typeof options.getQuota !== 'function') {
          json(res, 501, { ok: false, error: 'quota_unavailable' });
          return;
        }
        try {
          const quota = await options.getQuota({ refresh: url.searchParams.get('refresh') === '1' });
          json(res, 200, { ok: true, quota, now: Date.now() });
        } catch (error) {
          // 额度查询失败不阻塞页面：返回 200 + ok:false，客户端显示“额度 —”。
          json(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error), now: Date.now() });
        }
        return;
      }
      if (path.startsWith(`${API_PREFIX}/sessions/`) && req.method === 'DELETE') {
        const sessionId = decodeURIComponent(path.slice(`${API_PREFIX}/sessions/`.length));
        if (sessionId.length === 0) {
          json(res, 400, { ok: false, error: 'sessionId is required' });
          return;
        }
        let kimiDeleted = null;
        if (typeof options.deleteSession === 'function') {
          try {
            await options.deleteSession(sessionId);
            kimiDeleted = true;
          } catch (error) {
            json(res, 409, {
              ok: false,
              kimiDeleted: false,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
        }
        const removed = registry.removeSession(sessionId);
        let keepaliveRemoved = false;
        if (typeof options.removeKeepalive === 'function') {
          try {
            keepaliveRemoved = options.removeKeepalive(sessionId) === true;
          } catch (error) {
            logger?.warn?.(`[subagent-kimi] could not remove keepalive: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        json(res, 200, { ok: true, removed, kimiDeleted, keepaliveRemoved, runsFile: registry.filePath });
        return;
      }
      if (path === `${API_PREFIX}/prompt`) {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        if (typeof options.startPrompt !== 'function') {
          json(res, 501, { ok: false, error: 'prompt_unavailable' });
          return;
        }
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          json(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_body' });
          return;
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        const parentSessionId = typeof body.parentSessionId === 'string' ? body.parentSessionId.trim() : '';
        const permissionMode = typeof body.permissionMode === 'string' ? body.permissionMode.trim() : '';
        if (sessionId.length === 0 || prompt.length === 0) {
          json(res, 400, { ok: false, error: 'sessionId and prompt are required' });
          return;
        }
        if (permissionMode.length > 0 && !['ask', 'reject', 'allow'].includes(permissionMode)) {
          json(res, 400, { ok: false, error: 'permissionMode must be ask, reject, or allow' });
          return;
        }
        try {
          const started = await options.startPrompt({
            sessionId,
            prompt,
            cwd: cwd.length === 0 ? undefined : cwd,
            parentSessionId: parentSessionId.length === 0 ? undefined : parentSessionId,
            permissionMode: permissionMode.length === 0 ? undefined : permissionMode,
          });
          json(res, 200, { ok: true, ...started });
        } catch (error) {
          json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (path.startsWith(`${API_PREFIX}/run/`) && path.endsWith('/cancel') && req.method === 'POST') {
        const encoded = path.slice(`${API_PREFIX}/run/`.length, -'/cancel'.length);
        const runId = decodeURIComponent(encoded);
        if (runId.length === 0) {
          json(res, 400, { ok: false, error: 'runId is required' });
          return;
        }
        const run = registry.get(runId, { includeEvents: false });
        if (run === undefined) {
          json(res, 404, { ok: false, error: 'run_not_found' });
          return;
        }
        if (run.status !== 'running' && run.status !== 'starting') {
          json(res, 409, { ok: false, error: 'run_not_running', status: run.status });
          return;
        }
        if (typeof options.cancelRun !== 'function') {
          json(res, 501, { ok: false, error: 'cancel_unavailable' });
          return;
        }
        const cancelled = options.cancelRun(runId);
        if (!cancelled) {
          json(res, 409, { ok: false, error: 'run_not_active', status: run.status });
          return;
        }
        json(res, 200, { ok: true, runId, status: 'cancelling' });
        return;
      }
      if (path.startsWith(`${API_PREFIX}/run/`) && path.includes('/agents/') && (req.method === 'GET' || req.method === undefined)) {
        const rest = path.slice(`${API_PREFIX}/run/`.length);
        const marker = '/agents/';
        const splitAt = rest.indexOf(marker);
        if (splitAt > 0) {
          const runId = decodeURIComponent(rest.slice(0, splitAt));
          const agentId = decodeURIComponent(rest.slice(splitAt + marker.length));
          const run = registry.get(runId, { includeEvents: false });
          if (run === undefined) {
            json(res, 404, { ok: false, error: 'run_not_found' });
            return;
          }
          if (typeof options.getSubagent !== 'function') {
            json(res, 501, { ok: false, error: 'agent_records_unavailable' });
            return;
          }
          const agent = options.getSubagent(run, agentId);
          if (agent === undefined) {
            json(res, 404, { ok: false, error: 'agent_not_found', runId, agentId });
            return;
          }
          json(res, 200, { ok: true, agent, now: Date.now() });
          return;
        }
      }
      if (path.startsWith(`${API_PREFIX}/run/`) && (req.method === 'GET' || req.method === undefined)) {
        const runId = decodeURIComponent(path.slice(`${API_PREFIX}/run/`.length));
        const run = runId.length === 0 ? undefined : registry.get(runId, { includeEvents: true });
        if (run === undefined) {
          json(res, 404, { ok: false, error: 'run_not_found' });
          return;
        }
        let subagents = [];
        if (typeof options.listSubagents === 'function') {
          try {
            subagents = options.listSubagents(run);
          } catch (error) {
            logger?.warn?.(`[subagent-kimi] could not read internal agents: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        json(res, 200, { ok: true, run, subagents, now: Date.now() });
        return;
      }
      if (path === `${API_PREFIX}/runs` || path === `${API_PREFIX}/runs/`) {
        if (req.method === 'GET' || req.method === undefined) {
          json(res, 200, {
            ok: true,
            runs: registry.snapshot({ includeEvents: false }),
            keepalive: typeof options.keepalive?.snapshot === 'function' ? options.keepalive.snapshot() : [],
            now: Date.now(),
          });
          return;
        }
        if (req.method === 'DELETE') {
          const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'finished';
          const removed = scope === 'all' ? registry.clearAll() : registry.clearFinished();
          json(res, 200, {
            ok: true,
            removed,
            scope,
            runs: registry.snapshot({ includeEvents: false }),
            runsFile: registry.filePath,
          });
          return;
        }
        json(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      json(res, 404, { ok: false, error: 'not_found', path });
    } catch (error) {
      logger?.warn?.(`[subagent-kimi] run route failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal_error' });
      else res.destroy();
    }
  };
  return webServer.register({ kind: 'prefix', path: API_PREFIX, handler });
}
