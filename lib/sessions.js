/**
 * Kimi 会话汇总：把运行台账与 Kimi 自己的 `session/list` 合并成
 * “模型可读的会话目录 + 工作概述”。
 *
 * 模型在选择“复用哪个会话”之前，先调用 `kimi_sessions` 工具；工具输出由本模块
 * 生成。设计约束：
 *  - 只读、有界：默认最多 12 个会话，每条工作概述最多 3 次运行、答案截断；
 *  - 以 Kimi 的 session/list 为准：Kimi 已删除的会话不再出现在目录里；
 *  - list 失败时退回台账（并明确标注），不让工具整体失败；
 *  - 单会话详情模式给模型足够的上下文，但仍截断超长提示词/答案。
 *
 * @module @local/dsh-subagent-kimi/sessions
 */

import { isAbsolute, resolve } from 'node:path';

/** 会话目录默认/最大条数。 */
export const DEFAULT_SESSION_LIMIT = 12;
export const MAX_SESSION_LIMIT = 30;
/** 列表模式下最多展示每个会话的几次运行。 */
const LIST_RUNS_PER_SESSION = 3;
/** 详情模式最多展示的多次运行。 */
const DETAIL_RUNS_PER_SESSION = 10;
/** 各字段的截断长度（字符）。 */
const TITLE_CHARS = 80;
const EXCERPT_CHARS = 160;
const DETAIL_PROMPT_CHARS = 700;
const DETAIL_ANSWER_CHARS = 1200;

/**
 * 判断一次 run 的会话归属：本次新建 → 'provider'；
 * 恢复（resumed）时查历史台账：任一条 origin='provider'，或无 origin 但 resumed!==true
 * （v0.9 及更早的台账只记录“插件新建”的事实）→ 'provider'；否则 'external'。
 */
export function resolveSessionOrigin(runs, sessionId, resumed) {
  if (resumed !== true) return 'provider';
  if (typeof sessionId !== 'string' || sessionId.length === 0) return 'provider';
  for (const run of runs ?? []) {
    if (run?.sessionId !== sessionId) continue;
    if (run.origin === 'provider') return 'provider';
    // origin 缺失但 resumed!==true：旧版本台账里“插件新建”的证据。
    if (run.origin !== 'external' && run.resumed !== true) return 'provider';
  }
  return 'external';
}

/** 统一路径比较口径（Windows 大小写不敏感、尾分隔符不敏感）。 */
export function normalizeDir(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined;
  return resolve(path).replace(/[\\/]+$/, '').toLowerCase();
}

/** 把 ISO 时间或毫秒时间戳转成毫秒；无效时返回 undefined。 */
function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** 压成单行（提示词/答案在目录里只占一行）。 */
function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 按字符截断并标记省略。 */
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 本地时间 `YYYY-MM-DD HH:mm`（模型不需要时区换算，展示用）。 */
function formatTime(ms) {
  if (ms === undefined) return 'unknown';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return 'unknown';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 运行状态的模型可读标签。 */
function statusLabel(status) {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'running':
      return 'running';
    case 'starting':
      return 'starting';
    case 'max-tokens':
      return 'max-tokens';
    case 'error':
      return 'failed';
    case 'aborted':
      return 'stopped';
    default:
      return typeof status === 'string' && status.length > 0 ? status : 'unknown';
  }
}

/** 用一次运行生成一行“做了什么”。 */
function workLine(run) {
  const when = formatTime(run.endedAt ?? run.startedAt);
  const label = collapse(run.label);
  const answer = collapse(run.answer);
  const head = label.length > 0 ? `"${clip(label, 60)}"` : `"${clip(collapse(run.prompt), 60)}"`;
  const result = answer.length > 0 ? clip(answer, EXCERPT_CHARS) : `(${statusLabel(run.status)}${run.error ? `: ${clip(collapse(run.error), 80)}` : ''})`;
  return `${when} · ${statusLabel(run.status)} · ${head} → ${result}`;
}

/** 从运行里挑一个会话标题（Kimi 没给 title 时的兜底）。 */
function fallbackTitle(runs) {
  const ordered = runs.slice().sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
  for (const run of ordered) {
    const label = collapse(run.label);
    if (label.length > 0) return clip(label, TITLE_CHARS);
  }
  for (const run of ordered) {
    const prompt = collapse(run.prompt);
    if (prompt.length > 0) return clip(prompt, TITLE_CHARS);
  }
  return '(untitled)';
}

/**
 * 把台账运行与 Kimi session/list 合并成会话目录。
 *
 * @param options.runs 台账快照（可含其他 cwd 的运行）
 * @param options.kimiSessions Kimi `session/list` 结果；`undefined` 表示查询失败
 * @param options.cwd 只保留该目录的会话（可选）
 * @param options.session 只返回该会话的详情（可选）
 * @param options.limit 列表条数（默认 12，最大 30）
 * @param options.scope 'mine'（默认）只保留本插件创建/接管的会话；'all' 保留全部
 * @returns {{ sessions: object[], total: number, limited: boolean, warning?: string, detail?: object,
 *   scope: string, hiddenExternal: number }}
 */
export function buildSessionReport({ runs = [], kimiSessions, cwd, session, limit, scope } = {}) {
  const byId = new Map();

  if (Array.isArray(kimiSessions)) {
    for (const item of kimiSessions) {
      if (item === null || typeof item !== 'object') continue;
      if (typeof item.sessionId !== 'string' || item.sessionId.length === 0) continue;
      byId.set(item.sessionId, {
        id: item.sessionId,
        cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
        kimiTitle: typeof item.title === 'string' && item.title.trim().length > 0 ? item.title.trim() : undefined,
        updatedAt: toMs(item.updatedAt),
        runs: [],
        listedByKimi: true,
      });
    }
  }

  for (const run of runs) {
    if (run === null || typeof run !== 'object') continue;
    const id = run.sessionId;
    if (typeof id !== 'string' || id.length === 0) continue;
    let entry = byId.get(id);
    if (entry === undefined) {
      // Kimi 可能已删除该会话，或查询失败：保留台账证据，但明确标注来源。
      entry = {
        id,
        cwd: typeof run.cwd === 'string' ? run.cwd : undefined,
        kimiTitle: undefined,
        updatedAt: undefined,
        runs: [],
        listedByKimi: false,
      };
      byId.set(id, entry);
    }
    entry.runs.push(run);
  }

  const filter = cwd === undefined ? undefined : normalizeDir(cwd);
  const entries = [];
  for (const entry of byId.values()) {
    if (filter !== undefined && entry.cwd !== undefined && normalizeDir(entry.cwd) !== filter) continue;
    if (filter !== undefined && entry.cwd === undefined) continue;
    const ordered = entry.runs
      .slice()
      .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0));
    const lastRun = ordered[0];
    const started = ordered.map((run) => run.startedAt).filter((value) => typeof value === 'number');
    const created = started.length > 0 ? Math.min(...started) : undefined;
    const ended = ordered.map((run) => run.endedAt ?? run.startedAt).filter((value) => typeof value === 'number');
    const lastAt = Math.max(entry.updatedAt ?? 0, ...(ended.length > 0 ? ended : [0]));
    entries.push({
      id: entry.id,
      cwd: entry.cwd,
      title: entry.kimiTitle ?? fallbackTitle(ordered),
      updatedAt: lastAt > 0 ? lastAt : undefined,
      createdAt: created,
      runs: ordered,
      runCount: ordered.length,
      running: ordered.some((run) => run.status === 'running' || run.status === 'starting'),
      lastStatus: lastRun === undefined ? undefined : statusLabel(lastRun.status),
      model: lastRun?.model,
      listedByKimi: entry.listedByKimi,
      // 归属：任一台账证据表明本插件创建/接管过 → provider；否则 external
      // （Kimi 列表里有、台账没有的会话也算 external）。
      origin: ordered.some(
        (run) => run.origin === 'provider' || (run.origin !== 'external' && run.resumed !== true),
      )
        ? 'provider'
        : 'external',
    });
  }

  entries.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));

  const effectiveScope = scope === 'all' ? 'all' : 'mine';
  let hiddenExternal = 0;
  const scoped = [];
  for (const entry of entries) {
    if (effectiveScope === 'mine' && entry.origin !== 'provider') {
      hiddenExternal += 1;
      continue;
    }
    scoped.push(entry);
  }

  if (typeof session === 'string' && session.length > 0) {
    const found = scoped.find((entry) => entry.id === session);
    if (found !== undefined) {
      return {
        sessions: [found],
        total: scoped.length,
        limited: false,
        detail: found,
        scope: effectiveScope,
        hiddenExternal,
      };
    }
    const outsideScope = entries.find((entry) => entry.id === session);
    return {
      sessions: [],
      total: scoped.length,
      limited: false,
      scope: effectiveScope,
      hiddenExternal,
      warning:
        outsideScope !== undefined && outsideScope.origin === 'external'
          ? `Kimi session ${session} is external (not created by this plugin); pass scope="all" to inspect it.`
          : `Kimi session ${session} is not in the session directory.`,
    };
  }

  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_SESSION_LIMIT) : DEFAULT_SESSION_LIMIT;
  const limited = scoped.length > max;
  const stale = scoped.filter((entry) => entry.listedByKimi === false).length;
  return {
    sessions: scoped.slice(0, max),
    total: scoped.length,
    limited,
    stale,
    scope: effectiveScope,
    hiddenExternal,
    warning: Array.isArray(kimiSessions)
      ? stale > 0
        ? `${stale} session(s) come from the delegation ledger and are not listed by Kimi; they may have been deleted.`
        : undefined
      : 'Kimi session/list failed; this list comes from the delegation ledger only.',
  };
}

/** 会话目录的模型可读文本。 */
export function formatSessionList(report, { cwd } = {}) {
  const lines = [];
  const scope = typeof cwd === 'string' && cwd.length > 0 ? ` in ${cwd}` : '';
  if (report.warning !== undefined) lines.push(`warning: ${report.warning}`);
  if (report.sessions.length === 0) {
    lines.push(`No Kimi sessions${scope}. Omit \`session\` on subagent_kimi to start one.`);
    if (report.scope === 'mine' && report.hiddenExternal > 0) {
      lines.push(`… ${report.hiddenExternal} external session(s) hidden by scope=mine; call with scope="all" to see them.`);
    }
    return lines.join('\n');
  }
  lines.push(
    `Kimi sessions${scope}: ${report.total}${report.limited ? ` (showing the ${report.sessions.length} most recent)` : ''}.`,
  );
  lines.push('Pass a session id as `session` to subagent_kimi to continue it; omit `session` for a new one. `kimi_sessions` with `session` shows one session in detail.');
  if (report.scope === 'mine') {
    lines.push(
      'scope=mine — only sessions created or continued by this plugin. Pass scope="all" to also list external sessions (e.g. created in a terminal).',
    );
  }
  report.sessions.forEach((entry, index) => {
    lines.push('');
    lines.push(
      `${index + 1}. ${entry.id} · ${entry.runCount} run${entry.runCount === 1 ? '' : 's'} · last ${formatTime(entry.updatedAt)} · ${entry.running ? 'running' : entry.lastStatus ?? 'no runs recorded'}`,
    );
    lines.push(`   title: ${clip(collapse(entry.title), 100)}`);
    if (entry.cwd !== undefined) lines.push(`   cwd: ${entry.cwd}`);
    if (entry.model !== undefined) lines.push(`   model: ${entry.model}`);
    if (entry.origin === 'external') lines.push('   origin: external (not created by this plugin)');
    if (entry.listedByKimi === false) lines.push('   note: not in Kimi session/list; may be deleted');
    if (entry.runs.length === 0) {
      lines.push('   work: no delegation recorded by this plugin yet');
      return;
    }
    lines.push('   work:');
    for (const run of entry.runs.slice(0, LIST_RUNS_PER_SESSION)) lines.push(`     - ${workLine(run)}`);
    if (entry.runs.length > LIST_RUNS_PER_SESSION) {
      lines.push(`     - … ${entry.runs.length - LIST_RUNS_PER_SESSION} earlier run(s); inspect with \`kimi_sessions\` session=${entry.id}`);
    }
  });
  if (report.limited) {
    lines.push('');
    lines.push(`… ${report.total - report.sessions.length} older session(s) omitted; raise \`limit\` or filter with \`cwd\`.`);
  }
  if (report.scope === 'mine' && report.hiddenExternal > 0) {
    lines.push('');
    lines.push(`… ${report.hiddenExternal} external session(s) hidden by scope=mine; call with scope="all" to see them.`);
  }
  return lines.join('\n');
}

/** 单会话详情的模型可读文本。 */
export function formatSessionDetail(entry) {
  if (entry === undefined) return 'Session not found. Call `kimi_sessions` without `session` to list ids.';
  const lines = [];
  lines.push(`Kimi session ${entry.id}`);
  lines.push(`title: ${clip(collapse(entry.title), 160)}`);
  if (entry.cwd !== undefined) lines.push(`cwd: ${entry.cwd}`);
  lines.push(
    `${entry.runCount} run${entry.runCount === 1 ? '' : 's'} · last ${formatTime(entry.updatedAt)} · ${entry.running ? 'running' : entry.lastStatus ?? 'no runs recorded'}`,
  );
  if (entry.model !== undefined) lines.push(`model: ${entry.model}`);
  if (entry.origin === 'provider' || entry.origin === 'external') {
    lines.push(
      entry.origin === 'provider'
        ? 'origin: provider (created or continued by this plugin)'
        : 'origin: external (not created by this plugin; scope="all" lists it)',
    );
  }
  if (entry.listedByKimi === false) lines.push('note: not returned by Kimi session/list; it may have been deleted.');
  if (entry.runs.length === 0) {
    lines.push('');
    lines.push('No delegation recorded by this plugin for this session.');
    return lines.join('\n');
  }
  lines.push('');
  entry.runs.slice(0, DETAIL_RUNS_PER_SESSION).forEach((run, index) => {
    lines.push(
      `${index + 1}. ${formatTime(run.startedAt)} · ${statusLabel(run.status)}${run.model ? ` · ${run.model}` : ''}${run.label ? ` · ${clip(collapse(run.label), 60)}` : ''}`,
    );
    if (typeof run.prompt === 'string' && run.prompt.trim().length > 0) {
      lines.push(`   task: ${clip(collapse(run.prompt), DETAIL_PROMPT_CHARS)}`);
    }
    if (typeof run.answer === 'string' && run.answer.trim().length > 0) {
      lines.push(`   result: ${clip(run.answer.trim(), DETAIL_ANSWER_CHARS)}`);
    } else if (typeof run.error === 'string' && run.error.length > 0) {
      lines.push(`   error: ${clip(collapse(run.error), DETAIL_ANSWER_CHARS)}`);
    }
  });
  if (entry.runs.length > DETAIL_RUNS_PER_SESSION) {
    lines.push('');
    lines.push(`… ${entry.runs.length - DETAIL_RUNS_PER_SESSION} earlier run(s) omitted.`);
  }
  return lines.join('\n');
}

/** 只给模型看的紧凑会话 id 列表（错误提示用）。 */
export function knownSessionIds(report, max = 8) {
  return report.sessions.slice(0, max).map((entry) => entry.id).join(', ');
}

/** 绝对化目录参数（相对路径按宿主进程目录解析）。 */
export function listCwd(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}
