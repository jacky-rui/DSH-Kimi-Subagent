/**
 * Kimi 账号额度（5 小时 / 7 天窗口）。
 *
 * Kimi Code 的 ACP `/usage` 只返回当前 session 的上下文 token 与会话累计用量，
 * 不含订阅额度。账号级额度由 Kimi 本地 server 的
 * `GET /api/v1/oauth/usage` 暴露：
 *
 *   { kind: 'ok', quota: { usages: { limit5h: { usedRatio, resetAt? }, ... },
 *                          extraUsage: null | {...} } }
 *
 * 该 server 由 `kimi web` 启动，监听 127.0.0.1（默认 58627），实例信息在
 * `$KIMI_CODE_HOME/server/instances/*.json`，Bearer token 在
 * `$KIMI_CODE_HOME/server.token`。本模块只读这些本地文件；不读取 OAuth 凭据，
 * 也不把 token 暴露给模型。
 *
 * @module @local/dsh-subagent-kimi/quota
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** `kimi web` 的默认端口。 */
export const DEFAULT_SERVER_PORT = 58627;

/** Kimi Code 数据根目录；支持 `KIMI_CODE_HOME`。 */
export function kimiHome() {
  const configured = process.env.KIMI_CODE_HOME;
  return typeof configured === 'string' && configured.trim().length > 0
    ? resolve(configured.trim())
    : join(homedir(), '.kimi-code');
}

/** 进程是否还活着（0 信号探测；EPERM 也视为存在）。 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 找最近心跳的本地 server 实例。找不到时返回 undefined，由调用方尝试默认端口。
 * @param {string} [home]
 * @returns {{host:string,port:number,pid?:number,serverId?:string,heartbeatAt?:number}|undefined}
 */
export function findServerInstance(home = kimiHome()) {
  const dir = join(home, 'server', 'instances');
  if (!existsSync(dir)) return undefined;
  let best;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    let info;
    try {
      info = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (info === null || typeof info !== 'object') continue;
    const port = Number(info.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (typeof info.host !== 'string' || info.host.length === 0) continue;
    if (!processAlive(Number(info.pid))) continue;
    const heartbeatAt = Number(info.heartbeat_at);
    if (best !== undefined && !(heartbeatAt > best.heartbeatAt)) continue;
    best = {
      host: info.host === '0.0.0.0' || info.host === '::' ? '127.0.0.1' : info.host,
      port,
      pid: Number.isInteger(Number(info.pid)) ? Number(info.pid) : undefined,
      serverId: typeof info.server_id === 'string' ? info.server_id : undefined,
      heartbeatAt: Number.isFinite(heartbeatAt) ? heartbeatAt : 0,
    };
  }
  return best;
}

/** 读取本地 server 的 Bearer token；文件不存在时返回 undefined。 */
export function readServerToken(home = kimiHome()) {
  try {
    const token = readFileSync(join(home, 'server.token'), 'utf8').trim();
    return token.length === 0 ? undefined : token;
  } catch {
    return undefined;
  }
}

function urlHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * 查询账号额度。先查实例注册表；失败后回退默认端口。
 * 上游 `kind: error` 会转成异常；网络/认证错误带可操作提示。
 *
 * @param {{home?:string, fetchImpl?:typeof fetch, timeoutMs?:number}} [options]
 * @returns {Promise<{kind:'ok', quota:object}>}
 */
export async function fetchKimiQuota({ home = kimiHome(), fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Kimi quota: fetch is not available in this runtime');
  const token = readServerToken(home);
  const instance = findServerInstance(home);
  const candidates = [];
  if (instance !== undefined) candidates.push(instance);
  if (instance === undefined || instance.port !== DEFAULT_SERVER_PORT) {
    candidates.push({ host: '127.0.0.1', port: DEFAULT_SERVER_PORT });
  }
  let lastError;
  for (const server of candidates) {
    try {
      const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
      const response = await fetchImpl(`http://${urlHost(server.host)}:${server.port}/api/v1/oauth/usage`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401) {
        throw new Error('the local Kimi server rejected the bearer token (run `kimi web` again or rotate its token)');
      }
      if (!response.ok) throw new Error(`local Kimi server returned HTTP ${response.status}`);
      const payload = await response.json().catch(() => undefined);
      if (payload === null || typeof payload !== 'object') throw new Error('local Kimi server returned invalid JSON');
      if (payload.code !== 0) throw new Error(`local Kimi server error: ${payload.msg ?? `code ${String(payload.code)}`}`);
      const data = payload.data;
      if (data === null || typeof data !== 'object') throw new Error('local Kimi server returned no usage data');
      if (data.kind === 'error') throw new Error(data.message ?? 'account usage query failed');
      if (data.kind !== 'ok' || data.quota === null || typeof data.quota !== 'object') {
        throw new Error('local Kimi server returned an unexpected usage shape');
      }
      return data;
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown error');
  throw new Error(
    `Kimi quota is unavailable: ${detail}. Start the local Kimi server with \`kimi web --no-open\` and retry.`,
  );
}

const WINDOW_LABELS = {
  limit5h: '5-hour',
  limit7d: '7-day',
  monthTotal: 'Monthly total',
  monthCode: 'Monthly code',
};

function percent(ratio) {
  if (!Number.isFinite(ratio)) return '?';
  return `${Math.round(Math.max(0, ratio) * 1000) / 10}%`;
}

function formatLocalTime(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (item) => String(item).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function resetText(item, now) {
  if (typeof item?.resetAt !== 'string') return '';
  const date = new Date(item.resetAt);
  if (Number.isNaN(date.getTime())) return '';
  const local = formatLocalTime(item.resetAt);
  const delta = date.getTime() - now;
  const relative = delta <= 0 ? 'reset passed' : `in ${formatDuration(delta)}`;
  return `; resets ${local} (${relative})`;
}

function money(cents, currency) {
  if (!Number.isFinite(cents)) return undefined;
  const symbol = /^(CNY|RMB)$/i.test(currency ?? '') ? '¥' : `${currency ?? ''} `;
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

/**
 * 把额度数据格式化成模型可读文本。只展示账号实际返回的窗口，因此新套餐
 * （无 7 天窗口）不会伪造 7 天行。
 */
export function formatQuota(data, { now = Date.now() } = {}) {
  if (data?.kind === 'error') return `Kimi quota unavailable: ${data.message ?? 'account usage query failed'}`;
  const quota = data?.kind === 'ok' ? data.quota : data?.quota ?? data;
  if (quota === null || typeof quota !== 'object') return 'Kimi quota unavailable: unexpected response.';
  const usages = quota.usages !== null && typeof quota.usages === 'object' ? quota.usages : {};
  const lines = ['Kimi quota (shared by CLI / Desktop / API):'];
  let maxUsed = 0;
  let any = false;
  for (const [key, item] of Object.entries(usages)) {
    if (item === null || typeof item !== 'object') continue;
    const ratio = Number(item.usedRatio);
    if (!Number.isFinite(ratio)) continue;
    any = true;
    maxUsed = Math.max(maxUsed, ratio);
    const label = WINDOW_LABELS[key] ?? key;
    const left = Math.max(0, 1 - ratio);
    lines.push(`- ${label}: ${percent(ratio)} used (${percent(left)} left)${resetText(item, now)}`);
  }
  if (!any) lines.push('- No quota windows were reported for this account.');

  const extra = quota.extraUsage;
  if (extra === null) {
    lines.push('- Extra Usage: not enabled');
  } else if (extra !== undefined && typeof extra === 'object') {
    const currency = typeof extra.currency === 'string' ? extra.currency : 'CNY';
    const balance = money(Number(extra.balanceCents), currency);
    const total = money(Number(extra.totalCents), currency);
    const used = money(Number(extra.monthlyUsedCents), currency);
    const parts = [];
    if (balance !== undefined) parts.push(`balance ${balance}${total === undefined ? '' : ` / ${total}`}`);
    if (used !== undefined) parts.push(`used this month ${used}`);
    if (extra.monthlyChargeLimitEnabled === true) {
      const cap = money(Number(extra.monthlyChargeLimitCents), currency);
      if (cap !== undefined) parts.push(`monthly cap ${cap}`);
    }
    lines.push(`- Extra Usage: ${parts.length === 0 ? 'enabled' : parts.join('; ')}`);
  }

  const assessment = maxUsed >= 1
    ? 'subscription quota exhausted'
    : maxUsed >= 0.9
      ? 'tight'
      : maxUsed >= 0.8
        ? 'high'
        : 'plenty';
  lines.push('');
  lines.push(
    `Assessment: ${assessment} (max window ${percent(maxUsed)} used). This is account utilization, not a task cost estimate.`,
  );
  return lines.join('\n');
}
