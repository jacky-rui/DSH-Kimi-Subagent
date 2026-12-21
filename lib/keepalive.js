/**
 * Kimi 会话保活（Host 侧）。
 *
 * 背景：Kimi Code 的服务端对输入做前缀缓存。一次 Kimi run 结束后，ACP 进程会退出，
 * 但 Kimi 会话仍在本地；如果隔太久才继续，服务端前缀缓存已经过期，下一轮会把整段
 * 上下文按未缓存输入重新计费。
 *
 * 本模块用一个很短的定时心跳维持前缀缓存：
 *  - 每个 Kimi 会话可单独开启，默认保活窗口 1 小时（最后一次真实活动后计时）；
 *  - 空闲时每 10 分钟发一次固定短消息，Kimi 只回复 OK；
 *  - 真实用户/子代理运行会重置空闲窗口，因此持续对话期间不会发心跳；
 *  - 到期、连续失败或用户停止时自动收尾；
 *  - 状态落盘，DSH 重启后若仍在窗口内会继续，已过期则标记 expired。
 *
 * 心跳不写入 run 台账，避免面板被“收到”刷屏；最近心跳/错误由本模块自己的状态
 * 暴露给 `/kimi-api`。
 *
 * @module @local/dsh-subagent-kimi/keepalive
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 默认保活窗口：1 小时。 */
export const DEFAULT_KEEPALIVE_MS = 60 * 60 * 1000;
/** 默认心跳间隔：10 分钟；低于常见的 20 分钟缓存窗口。 */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 10 * 60 * 1000;
/** 会话正忙时，延后多久再判断。 */
const DEFAULT_BUSY_RETRY_MS = 30 * 1000;
/** 连续失败多少次后停止保活。 */
const DEFAULT_MAX_FAILURES = 3;
/** 心跳失败后重试间隔的兜底值。 */
const DEFAULT_RETRY_MS = 60 * 1000;
/** 状态文件版本。 */
const KEEPALIVE_VERSION = 1;
/** 最多保留多少条状态（含已结束）。 */
const MAX_STATES = 200;
/** 错误文本落盘上限。 */
const MAX_ERROR_CHARS = 500;

/** 默认保活状态文件：与 runs.json 同目录。 */
export function defaultKeepaliveFile(runsFile) {
  if (typeof runsFile !== 'string' || runsFile.length === 0) return undefined;
  return join(dirname(runsFile), 'keepalive.json');
}

/** 把任意错误压成一行可读文本。 */
function errorText(error) {
  const text = error instanceof Error ? error.message : String(error ?? 'unknown error');
  return text.length <= MAX_ERROR_CHARS ? text : `${text.slice(0, MAX_ERROR_CHARS)}…`;
}

/** 只保留 JSON 安全的公开字段。 */
function cloneState(state) {
  return {
    sessionId: state.sessionId,
    status: state.status,
    cwd: state.cwd,
    parentSessionId: state.parentSessionId,
    permissionMode: state.permissionMode,
    durationMs: state.durationMs,
    intervalMs: state.intervalMs,
    startedAt: state.startedAt,
    lastActivityAt: state.lastActivityAt,
    expiresAt: state.expiresAt,
    nextAt: state.nextAt,
    lastAttemptAt: state.lastAttemptAt,
    lastPingAt: state.lastPingAt,
    pings: state.pings,
    failures: state.failures,
    lastError: state.lastError,
    stopReason: state.stopReason,
    updatedAt: state.updatedAt,
  };
}

/** 校验一个正数毫秒值；无效时返回 fallback。 */
function positiveMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 保活调度器。定时器、时钟与心跳执行函数都可注入，便于单测。
 */
export class KeepaliveManager {
  #states = new Map();
  #timers = new Map();
  #filePath;
  #logger;
  #run;
  #isBusy;
  #now;
  #setTimer;
  #cancelTimer;
  #busyRetryMs;
  #maxFailures;
  #persistTimer;
  #disposed = false;

  /**
   * @param options.filePath 状态文件；省略则只在内存
   * @param options.run async (state) => {ok:boolean,busy?:boolean,fatal?:boolean,error?:string}
   * @param options.isBusy (sessionId) => boolean
   * @param options.now 时钟
   * @param options.setTimeout / options.clearTimeout 定时器
   */
  constructor(options = {}) {
    this.#filePath = typeof options.filePath === 'string' && options.filePath.length > 0 ? options.filePath : undefined;
    this.#logger = options.logger;
    this.#run = typeof options.run === 'function' ? options.run : async () => ({ ok: false, fatal: true, error: 'keepalive runner is unavailable' });
    this.#isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false;
    this.#now = typeof options.now === 'function' ? options.now : Date.now;
    this.#setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    this.#cancelTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    this.#busyRetryMs = positiveMs(options.busyRetryMs, DEFAULT_BUSY_RETRY_MS);
    this.#maxFailures = Number.isInteger(options.maxFailures) && options.maxFailures > 0 ? options.maxFailures : DEFAULT_MAX_FAILURES;
    this.#load();
  }

  /** 当前所有保活状态（active 在前）。 */
  snapshot() {
    return [...this.#states.values()]
      .sort((left, right) => {
        if (left.status === 'active' && right.status !== 'active') return -1;
        if (right.status === 'active' && left.status !== 'active') return 1;
        return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
      })
      .map((state) => cloneState(state));
  }

  /** 单个会话的保活状态；没有则 undefined。 */
  get(sessionId) {
    const state = this.#states.get(sessionId);
    return state === undefined ? undefined : cloneState(state);
  }

  /**
   * 开启或更新一个会话的保活。
   * 已在保活中时只更新窗口/配置，并从最后一次真实活动重新计算到期时间。
   */
  start(options = {}) {
    if (this.#disposed) throw new Error('keepalive manager is disposed');
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    if (sessionId.length === 0) throw new Error('sessionId is required');
    const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';
    if (cwd.length === 0) throw new Error('cwd is required');
    const durationMs = positiveMs(options.durationMs, DEFAULT_KEEPALIVE_MS);
    const intervalMs = positiveMs(options.intervalMs, DEFAULT_KEEPALIVE_INTERVAL_MS);
    const now = this.#now();
    let state = this.#states.get(sessionId);

    if (state === undefined || state.status !== 'active') {
      state = {
        sessionId,
        status: 'active',
        cwd,
        parentSessionId: typeof options.parentSessionId === 'string' && options.parentSessionId.length > 0
          ? options.parentSessionId
          : undefined,
        permissionMode: typeof options.permissionMode === 'string' && options.permissionMode.length > 0
          ? options.permissionMode
          : undefined,
        durationMs,
        intervalMs,
        startedAt: now,
        lastActivityAt: now,
        expiresAt: now + durationMs,
        nextAt: now + intervalMs,
        lastAttemptAt: undefined,
        lastPingAt: undefined,
        pings: 0,
        failures: 0,
        lastError: undefined,
        stopReason: undefined,
        updatedAt: now,
      };
      this.#states.set(sessionId, state);
    } else {
      state.cwd = cwd;
      if (typeof options.parentSessionId === 'string' && options.parentSessionId.length > 0) {
        state.parentSessionId = options.parentSessionId;
      }
      if (typeof options.permissionMode === 'string' && options.permissionMode.length > 0) {
        state.permissionMode = options.permissionMode;
      }
      state.durationMs = durationMs;
      state.intervalMs = intervalMs;
      state.status = 'active';
      state.stopReason = undefined;
      state.failures = 0;
      state.lastError = undefined;
      state.expiresAt = state.lastActivityAt + durationMs;
      state.nextAt = Math.max(now + 1, Math.min(now + intervalMs, state.expiresAt));
      this.#touch(state);
    }

    // 时长很短时，保证至少有一次心跳机会；不改变常见 1h / 10m 的组合。
    if (state.intervalMs >= state.durationMs) {
      state.intervalMs = Math.max(1000, Math.floor(state.durationMs / 2));
      state.nextAt = now + state.intervalMs;
    }

    this.#schedule(state);
    this.#persistSoon();
    return cloneState(state);
  }

  /** 停止一个会话的保活；不会删除 Kimi 会话。 */
  stop(sessionId, reason = 'user') {
    const state = this.#states.get(sessionId);
    if (state === undefined) return undefined;
    this.#clearSessionTimer(sessionId);
    state.status = 'stopped';
    state.stopReason = reason;
    state.nextAt = undefined;
    this.#touch(state);
    this.#persistSoon();
    return cloneState(state);
  }

  /** 删除一个会话的保活状态（删除 Kimi 会话时调用）。 */
  remove(sessionId) {
    this.#clearSessionTimer(sessionId);
    const removed = this.#states.delete(sessionId);
    if (removed) this.#persistSoon();
    return removed;
  }

  /**
   * 真实活动（用户/子代理的普通 run 结束）刷新空闲窗口。
   * 心跳本身不调用这里，否则窗口永远不会到期。
   */
  noteActivity(sessionId, at = this.#now()) {
    const state = this.#states.get(sessionId);
    if (state === undefined || state.status !== 'active') return undefined;
    state.lastActivityAt = at;
    state.expiresAt = at + state.durationMs;
    state.nextAt = at + state.intervalMs;
    state.failures = 0;
    state.lastError = undefined;
    this.#touch(state);
    this.#schedule(state);
    this.#persistSoon();
    return cloneState(state);
  }

  /** 插件卸载：清掉所有计时器并落盘；active 状态留待下次启动恢复。 */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const sessionId of [...this.#timers.keys()]) this.#clearSessionTimer(sessionId);
    if (this.#persistTimer !== undefined) {
      this.#cancelTimer(this.#persistTimer);
      this.#persistTimer = undefined;
    }
    this.#persistNow();
  }

  #clearSessionTimer(sessionId) {
    const timer = this.#timers.get(sessionId);
    if (timer !== undefined) {
      try {
        this.#cancelTimer(timer);
      } catch {
        /* timer already gone */
      }
      this.#timers.delete(sessionId);
    }
  }

  #touch(state) {
    state.updatedAt = this.#now();
  }

  #schedule(state, { ignoreExpiry = false } = {}) {
    if (this.#disposed || state === undefined || state.status !== 'active') return;
    this.#clearSessionTimer(state.sessionId);
    const now = this.#now();
    let due = ignoreExpiry ? state.nextAt : state.expiresAt;
    if (!ignoreExpiry && typeof state.nextAt === 'number' && state.nextAt < due) due = state.nextAt;
    if (typeof due !== 'number' || !Number.isFinite(due)) due = now;
    // Node 的 setTimeout 超过 2^31-1 ms 会退化为 1ms；超长窗口分段等待。
    const delay = Math.max(0, Math.min(2_147_000_000, due - now));
    const timer = this.#setTimer(() => {
      this.#timers.delete(state.sessionId);
      void this.#tick(state.sessionId);
    }, delay);
    timer?.unref?.();
    this.#timers.set(state.sessionId, timer);
  }

  async #tick(sessionId) {
    if (this.#disposed) return;
    const state = this.#states.get(sessionId);
    if (state === undefined || state.status !== 'active' || state.ticking === true) return;

    const now = this.#now();
    let busy = false;
    try {
      busy = this.#isBusy(sessionId) === true;
    } catch {
      busy = false;
    }
    if (busy) {
      // 真实运行期间不发心跳；运行结束会通过 noteActivity 重新计算窗口。
      // 忙时只看 nextAt，忽略 expiresAt，否则会在到期点反复排 0ms 定时器。
      state.nextAt = now + this.#busyRetryMs;
      this.#touch(state);
      this.#schedule(state, { ignoreExpiry: true });
      this.#persistSoon();
      return;
    }
    if (now >= state.expiresAt) {
      this.#expire(state, now);
      return;
    }

    state.ticking = true;
    state.nextAt = undefined;
    state.lastAttemptAt = now;
    this.#touch(state);
    let result;
    try {
      result = await this.#run(cloneState(state));
    } catch (error) {
      result = { ok: false, error: errorText(error) };
    }
    state.ticking = false;

    // 等待期间可能已被用户停止/删除/替换。
    const current = this.#states.get(sessionId);
    if (this.#disposed || current !== state || state.status !== 'active') return;

    const at = this.#now();
    if (result?.busy === true) {
      state.nextAt = at + this.#busyRetryMs;
      this.#touch(state);
      this.#schedule(state);
      this.#persistSoon();
      return;
    }

    if (result?.ok === true) {
      state.pings += 1;
      state.lastPingAt = at;
      state.failures = 0;
      state.lastError = undefined;
      // 心跳不能把到期时间无限延后；越过窗口就正常退休。
      if (at >= state.expiresAt) {
        this.#expire(state, at);
        return;
      }
      state.nextAt = at + state.intervalMs;
      this.#touch(state);
      this.#schedule(state);
      this.#persistSoon();
      return;
    }

    state.failures += 1;
    state.lastError = errorText(result?.error ?? 'heartbeat failed');
    if (result?.fatal === true || state.failures >= this.#maxFailures) {
      state.status = 'error';
      state.stopReason = result?.fatal === true ? 'fatal' : 'heartbeat-failed';
      state.nextAt = undefined;
      this.#touch(state);
      this.#persistNow();
      this.#logger?.warn?.(`[subagent-kimi] keepalive for ${sessionId} stopped: ${state.lastError}`);
      return;
    }
    state.nextAt = at + Math.max(state.intervalMs, DEFAULT_RETRY_MS);
    this.#touch(state);
    this.#schedule(state);
    this.#persistSoon();
  }

  #expire(state, at) {
    state.status = 'expired';
    state.stopReason = 'idle-timeout';
    state.nextAt = undefined;
    this.#touch(state);
    this.#persistNow();
    this.#logger?.debug?.(`[subagent-kimi] keepalive for ${state.sessionId} expired at ${at}`);
  }

  #persistSoon() {
    if (this.#filePath === undefined || this.#disposed) return;
    if (this.#persistTimer !== undefined) {
      this.#cancelTimer(this.#persistTimer);
      this.#persistTimer = undefined;
    }
    this.#persistTimer = this.#setTimer(() => {
      this.#persistTimer = undefined;
      this.#persistNow();
    }, 250);
    this.#persistTimer?.unref?.();
  }

  #persistNow() {
    if (this.#filePath === undefined) return;
    try {
      // 只持久化 active 状态：重启后需要恢复的是计时器；stopped/expired/error
      // 只是本次进程内的 UI 事实，没必要长期累积在 JSON 里。
      const active = [...this.#states.values()].filter((state) => state.status === 'active');
      if (active.length === 0) {
        if (existsSync(this.#filePath)) unlinkSync(this.#filePath);
        return;
      }
      mkdirSync(dirname(this.#filePath), { recursive: true });
      const payload = {
        version: KEEPALIVE_VERSION,
        savedAt: this.#now(),
        states: active
          .slice(-MAX_STATES)
          .map((state) => cloneState({ ...state, ticking: false })),
      };
      const temporary = `${this.#filePath}.tmp`;
      writeFileSync(temporary, JSON.stringify(payload), 'utf8');
      renameSync(temporary, this.#filePath);
    } catch (error) {
      this.#logger?.warn?.(
        `[subagent-kimi] could not persist keepalive to ${this.#filePath}: ${errorText(error)}`,
      );
    }
  }

  #load() {
    if (this.#filePath === undefined || !existsSync(this.#filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'));
      const states = Array.isArray(parsed) ? parsed : parsed?.states;
      if (!Array.isArray(states)) return;
      const now = this.#now();
      for (const raw of states.slice(-MAX_STATES)) {
        if (raw === null || typeof raw !== 'object') continue;
        if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) continue;
        if (typeof raw.cwd !== 'string' || raw.cwd.length === 0) continue;
        const status = ['active', 'stopped', 'expired', 'error'].includes(raw.status) ? raw.status : 'stopped';
        const state = {
          sessionId: raw.sessionId,
          status,
          cwd: raw.cwd,
          parentSessionId: typeof raw.parentSessionId === 'string' ? raw.parentSessionId : undefined,
          permissionMode: typeof raw.permissionMode === 'string' ? raw.permissionMode : undefined,
          durationMs: positiveMs(raw.durationMs, DEFAULT_KEEPALIVE_MS),
          intervalMs: positiveMs(raw.intervalMs, DEFAULT_KEEPALIVE_INTERVAL_MS),
          startedAt: positiveMs(raw.startedAt, now),
          lastActivityAt: positiveMs(raw.lastActivityAt, now),
          expiresAt: positiveMs(raw.expiresAt, now),
          nextAt: typeof raw.nextAt === 'number' && Number.isFinite(raw.nextAt) ? raw.nextAt : undefined,
          lastAttemptAt: typeof raw.lastAttemptAt === 'number' ? raw.lastAttemptAt : undefined,
          lastPingAt: typeof raw.lastPingAt === 'number' ? raw.lastPingAt : undefined,
          pings: Number.isInteger(raw.pings) && raw.pings >= 0 ? raw.pings : 0,
          failures: Number.isInteger(raw.failures) && raw.failures >= 0 ? raw.failures : 0,
          lastError: typeof raw.lastError === 'string' ? raw.lastError : undefined,
          stopReason: typeof raw.stopReason === 'string' ? raw.stopReason : undefined,
          updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
        };
        if (state.status === 'active') {
          if (now >= state.expiresAt) {
            state.status = 'expired';
            state.stopReason = 'idle-timeout-during-downtime';
            state.nextAt = undefined;
          } else {
            const next = state.nextAt === undefined ? now + state.intervalMs : Math.max(now + 1000, state.nextAt);
            state.nextAt = Math.min(next, state.expiresAt);
          }
        }
        this.#states.set(state.sessionId, state);
        if (state.status === 'active') this.#schedule(state);
      }
    } catch (error) {
      this.#logger?.warn?.(
        `[subagent-kimi] could not read keepalive from ${this.#filePath}: ${errorText(error)}`,
      );
    }
  }
}
