/**
 * Kimi subagent 的 Web Client 半边。
 *
 *  - 设置 → Kimi 子代理：默认模型、思考强度、权限档、授权策略、会话复用等；
 *    通过 ctx.configForms 读写 profile 中 `subagent-kimi` 这一行的配置。
 *  - 主面板：Kimi 对话页。左侧是用户输入/消息 + 输入框，右侧是 Kimi 的工具过程与结果。
 *    可从输入框继续既有 Kimi 会话（POST /kimi-api/prompt）。
 *
 * Host 侧台账由 `lib/runs.js` 通过同源 `/kimi-api` 暴露。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-subagent-kimi',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useRef, useState } = React;

    const API_ROOT = '/kimi-api';
    const ENTRY_ID = 'subagent-kimi';
    const PANEL_KEY = 'kimi-subagent';
    const DEFAULT_KEEPALIVE_MS = 60 * 60 * 1000;
    const DEFAULT_KEEPALIVE_INTERVAL_MS = 10 * 60 * 1000;
    const KEEPALIVE_DURATIONS = [
      [15 * 60 * 1000, '15 min'],
      [30 * 60 * 1000, '30 min'],
      [60 * 60 * 1000, '1 hour'],
      [2 * 60 * 60 * 1000, '2 hours'],
      [4 * 60 * 60 * 1000, '4 hours'],
      [8 * 60 * 60 * 1000, '8 hours'],
    ];
    const KEEPALIVE_INTERVALS = [
      [1 * 60 * 1000, '1 min'],
      [5 * 60 * 1000, '5 min'],
      [10 * 60 * 1000, '10 min'],
      [15 * 60 * 1000, '15 min'],
      [20 * 60 * 1000, '20 min'],
    ];

    let activeLocale = 'zh';
    function normalizeLocale(value) {
      return typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }
    function detectLocale(service) {
      try {
        const snapshot = service?.getSnapshot?.();
        const id = snapshot?.active ?? snapshot?.id;
        if (typeof id === 'string' && id.length > 0) return normalizeLocale(id);
      } catch {
        /* locale service is optional */
      }
      try {
        const lang = document.documentElement.lang || navigator.language;
        if (typeof lang === 'string' && lang.length > 0) return normalizeLocale(lang);
      } catch {
        /* document/navigator can be absent */
      }
      return 'zh';
    }
    const localeListeners = new Set();
    function applyLocale(next) {
      const normalized = normalizeLocale(next);
      if (normalized === activeLocale) return;
      activeLocale = normalized;
      for (const listener of [...localeListeners]) {
        try {
          listener();
        } catch {
          /* a crashing subscriber must not block others */
        }
      }
    }
    function L(en, zh) {
      return activeLocale === 'zh' ? zh : en;
    }
    function useLocale() {
      const [, force] = useState(0);
      useEffect(() => {
        const listener = () => force((value) => value + 1);
        localeListeners.add(listener);
        return () => localeListeners.delete(listener);
      }, []);
      return activeLocale;
    }

    /**
     * 宿主服务引用。
     *
     * `layout` / `configForms` 不是 `apply` 时一定存在的：本插件的 Client 半边
     * 声明了 `immediately`，可能先于这些服务的提供方激活。原来在 `apply` 里
     * `ctx.get(...)` 只取一次快照，服务晚到时引用会一直是 null，于是「返回对话」
     * 「打开面板」「设置页」全部变成静默 no-op；重启 DSH 后重新启用插件（此时
     * 服务已就绪）才恢复正常。改成用 `ctx.inject` 等待服务出现并回填。
     */
    const hostRef = { layout: null, configForms: null, ctx: null };
    let hostServicesVersion = 0;
    const hostServiceListeners = new Set();
    function notifyHostServices() {
      hostServicesVersion += 1;
      for (const listener of [...hostServiceListeners]) {
        try {
          listener();
        } catch {
          /* a crashing subscriber must not block others */
        }
      }
    }
    /** 订阅宿主服务就绪状态；返回值递增，供 effect 依赖使用。 */
    function useHostServices() {
      const [version, setVersion] = useState(hostServicesVersion);
      useEffect(() => {
        const listener = () => setVersion(hostServicesVersion);
        hostServiceListeners.add(listener);
        return () => hostServiceListeners.delete(listener);
      }, []);
      return version;
    }

    /**
     * 当前 DSH 会话 id。Kimi 面板是全局 main slot，本身不知道用户切到了哪个
     * conversation；header action 的 session prop 是可靠来源，写入这个轻量 store，
     * KimiPage 再按 run.parentSessionId 过滤。
     */
    let activeDshSessionId;
    const dshSessionListeners = new Set();
    function setActiveDshSessionId(value) {
      const next = typeof value === 'string' && value.length > 0 ? value : undefined;
      if (next === activeDshSessionId) return;
      activeDshSessionId = next;
      for (const listener of [...dshSessionListeners]) {
        try {
          listener();
        } catch {
          /* a crashing subscriber must not block others */
        }
      }
    }
    function useDshSessionId() {
      const [value, setValue] = useState(activeDshSessionId);
      useEffect(() => {
        const listener = () => setValue(activeDshSessionId);
        dshSessionListeners.add(listener);
        return () => dshSessionListeners.delete(listener);
      }, []);
      return value;
    }

    /* ------------------------------------------------------------------ */
    /* data                                                               */
    /* ------------------------------------------------------------------ */

    async function api(path, options = {}) {
      const response = await fetch(`${API_ROOT}${path}`, {
        method: options.method || 'GET',
        headers: options.json === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: options.json === undefined ? undefined : JSON.stringify(options.json),
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const type = response.headers.get('content-type') || '';
      const payload = type.includes('application/json') ? await response.json().catch(() => null) : null;
      if (!response.ok) {
        const detail = (payload && (payload.error || payload.message)) || `HTTP ${response.status}`;
        throw new Error(detail);
      }
      return payload ?? {};
    }

    function statusLabel(status) {
      switch (status) {
        case 'starting': return L('starting', '启动中');
        case 'running': return L('running', '运行中');
        case 'completed': return L('completed', '已完成');
        case 'aborted': return L('stopped', '已停止');
        case 'max-tokens': return L('token limit', 'token 用尽');
        case 'error': return L('failed', '失败');
        default: return String(status || 'unknown');
      }
    }

    function statusClass(status) {
      if (status === 'running' || status === 'starting' || status === 'in_progress') return 'ksub-dot ksub-dot-run';
      if (status === 'completed') return 'ksub-dot ksub-dot-ok';
      if (status === 'error' || status === 'failed' || status === 'cancelled') return 'ksub-dot ksub-dot-err';
      return 'ksub-dot ksub-dot-idle';
    }

    function matchesFilter(status, filter) {
      if (filter === 'running') return status === 'running' || status === 'starting';
      if (filter === 'completed') return status === 'completed';
      if (filter === 'failed') return status === 'error' || status === 'aborted' || status === 'max-tokens';
      return true;
    }

    function matchesSessionFilter(session, filter) {
      if (filter === 'all') return true;
      return session.runs.some((run) => matchesFilter(run.status, filter));
    }

    /** 把运行记录按 Kimi 会话分组，最近更新的会话在前。 */
    function groupSessions(runs) {
      const map = new Map();
      for (const run of runs) {
        const key = run.sessionId || '(starting)';
        const current = map.get(key);
        if (current === undefined) {
          map.set(key, { key, runs: [run], latest: run, resumed: run.resumed === true });
        } else {
          current.runs.push(run);
          if ((run.startedAt ?? 0) > (current.latest.startedAt ?? 0)) current.latest = run;
          if (run.resumed === true) current.resumed = true;
        }
      }
      return [...map.values()].sort((left, right) => (right.latest.startedAt ?? 0) - (left.latest.startedAt ?? 0));
    }

    function formatTime(ms) {
      if (typeof ms !== 'number' || ms <= 0) return '—';
      try {
        return new Date(ms).toLocaleTimeString(activeLocale === 'zh' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
      } catch {
        return '—';
      }
    }

    function formatDuration(run, now) {
      const end = typeof run.endedAt === 'number' ? run.endedAt : now;
      if (typeof run.startedAt !== 'number' || typeof end !== 'number') return '—';
      const seconds = Math.max(0, Math.round((end - run.startedAt) / 1000));
      if (seconds < 60) return `${seconds}s`;
      const minutes = Math.floor(seconds / 60);
      return `${minutes}m ${seconds % 60}s`;
    }

    /** 倒计时：用于保活下一次心跳和剩余窗口。 */
    function formatCountdown(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
      const total = Math.max(0, Math.ceil(ms / 1000));
      if (total < 60) return `${total}s`;
      const minutes = Math.floor(total / 60);
      if (minutes < 60) return `${minutes}m ${total % 60}s`;
      const hours = Math.floor(minutes / 60);
      return `${hours}h ${minutes % 60}m`;
    }

    function useRuns(intervalMs = 1500) {
      const [state, setState] = useState({ status: 'loading', runs: [], keepalive: [], error: null, at: 0 });
      const [reloadToken, setReloadToken] = useState(0);
      useEffect(() => {
        let alive = true;
        let timer;
        const load = async () => {
          try {
            const payload = await api('/runs');
            if (!alive) return;
            setState({
              status: 'ready',
              runs: Array.isArray(payload.runs) ? payload.runs : [],
              keepalive: Array.isArray(payload.keepalive) ? payload.keepalive : [],
              error: null,
              at: Date.now(),
            });
          } catch (error) {
            if (!alive) return;
            setState((current) => ({
              ...current,
              status: current.runs.length > 0 ? 'ready' : 'error',
              error: String(error && error.message ? error.message : error),
            }));
          } finally {
            if (alive) timer = setTimeout(load, intervalMs);
          }
        };
        load();
        return () => {
          alive = false;
          clearTimeout(timer);
        };
      }, [intervalMs, reloadToken]);
      return { ...state, refresh: () => setReloadToken((value) => value + 1) };
    }

    /**
     * 单条运行的完整事件流（工具详情/思考/中间输出）。
     * 运行中 600ms 轮询；结束后只取一次，不再打扰 Host。
     */
    function useRunDetail(runId, streaming) {
      const [state, setState] = useState({ status: 'idle', run: null, subagents: [], error: null });
      useEffect(() => {
        if (typeof runId !== 'string' || runId.length === 0) {
          setState({ status: 'idle', run: null, subagents: [], error: null });
          return undefined;
        }
        let alive = true;
        let timer;
        setState((current) => (current.run?.id === runId ? current : { status: 'loading', run: null, subagents: [], error: null }));
        const load = async () => {
          try {
            const payload = await api(`/run/${encodeURIComponent(runId)}`);
            if (!alive) return;
            setState({
              status: 'ready',
              run: payload.run ?? null,
              subagents: Array.isArray(payload.subagents) ? payload.subagents : [],
              error: null,
            });
          } catch (error) {
            if (!alive) return;
            setState((current) => ({
              ...current,
              status: current.run === null ? 'error' : 'ready',
              error: String(error && error.message ? error.message : error),
            }));
          } finally {
            if (alive && streaming) timer = setTimeout(load, 600);
          }
        };
        load();
        return () => {
          alive = false;
          clearTimeout(timer);
        };
      }, [runId, streaming]);
      return state;
    }

    /** 单个内部子代理的实时详情（运行中 600ms 轮询）。 */
    function useSubagentDetail(runId, agentId, streaming) {
      const [state, setState] = useState({ status: 'idle', agent: null, error: null });
      useEffect(() => {
        if (typeof runId !== 'string' || runId.length === 0 || typeof agentId !== 'string' || agentId.length === 0) {
          setState({ status: 'idle', agent: null, error: null });
          return undefined;
        }
        let alive = true;
        let timer;
        setState((current) => (current.agent?.id === agentId ? current : { status: 'loading', agent: null, error: null }));
        const load = async () => {
          try {
            const payload = await api(`/run/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`);
            if (!alive) return;
            setState({ status: 'ready', agent: payload.agent ?? null, error: null });
          } catch (error) {
            if (!alive) return;
            setState((current) => ({
              ...current,
              status: current.agent === null ? 'error' : 'ready',
              error: String(error && error.message ? error.message : error),
            }));
          } finally {
            if (alive && streaming) timer = setTimeout(load, 600);
          }
        };
        load();
        return () => {
          alive = false;
          clearTimeout(timer);
        };
      }, [runId, agentId, streaming]);
      return state;
    }

    /** 账号额度：60 秒轮询；失败不阻塞页面，只显示“额度 —”。 */
    function useQuota(intervalMs = 60000) {
      const [state, setState] = useState({ status: 'loading', data: null, error: null });
      useEffect(() => {
        let alive = true;
        let timer;
        const load = async () => {
          try {
            const payload = await api('/quota');
            if (!alive) return;
            if (payload && payload.ok === true && payload.quota) {
              setState({ status: 'ready', data: payload.quota, error: null });
            } else {
              setState({ status: 'ready', data: null, error: payload?.error || 'quota unavailable' });
            }
          } catch (error) {
            if (!alive) return;
            setState({ status: 'ready', data: null, error: String(error && error.message ? error.message : error) });
          } finally {
            if (alive) timer = setTimeout(load, intervalMs);
          }
        };
        load();
        return () => {
          alive = false;
          clearTimeout(timer);
        };
      }, [intervalMs]);
      return state;
    }

    function useNow(active) {
      const [now, setNow] = useState(Date.now());
      useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, [active]);
      return now;
    }

    function clampRatio(value) {
      if (!Number.isFinite(value)) return undefined;
      return Math.min(1, Math.max(0, value));
    }

    function meterColor(ratio) {
      if (ratio >= 1) return 'var(--dsw-alias-state-error-primary)';
      if (ratio >= 0.8) return 'var(--dsw-alias-state-warn-primary)';
      return 'var(--dsw-alias-brand-primary)';
    }

    function MeterRing({ label, ratio, resetAt, onOpen, active }) {
      const safe = clampRatio(ratio);
      const pct = Math.round(safe * 1000) / 10;
      const display = Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
      const circumference = 2 * Math.PI * 7;
      const resetDate = typeof resetAt === 'string' ? new Date(resetAt) : undefined;
      const resetText = resetDate !== undefined && !Number.isNaN(resetDate.getTime())
        ? L(`, resets ${resetDate.toLocaleString()}`, `，重置于 ${resetDate.toLocaleString()}`)
        : '';
      return h(
        'button',
        {
          type: 'button',
          className: `ksub-meter ksub-meter-button${active === true ? ' is-active' : ''}`,
          title: L(`${label}: ${display} used${resetText}`, `${label}：已用 ${display}${resetText}`),
          'aria-haspopup': 'dialog',
          'aria-expanded': active === true ? 'true' : 'false',
          onClick: (event) => onOpen?.(event),
        },
        h(
          'svg',
          { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 7, fill: 'none', stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 2 }),
          h('circle', {
            cx: 8,
            cy: 8,
            r: 7,
            fill: 'none',
            stroke: meterColor(safe),
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeDasharray: `${circumference}`,
            strokeDashoffset: `${circumference * (1 - safe)}`,
            transform: 'rotate(-90 8 8)',
          }),
        ),
        h('span', { className: 'ksub-meter-label' }, label),
        h('span', { className: 'ksub-meter-value' }, display),
      );
    }

    function GaugeGlyph() {
      return h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('path', { d: 'M2.5 12a5.5 5.5 0 1 1 11 0', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M8 12l3-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      );
    }

    /** 粗略 token 估计：CJK 约 1.5 字符/token，其余约 4 字符/token。 */
    function estimateTokens(text) {
      let cjk = 0;
      let other = 0;
      for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
          || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk += 1;
        else other += 1;
      }
      return cjk / 1.5 + other / 4;
    }

    /** 从已流式收到的思考/正文估算 tok/s；不是 provider 的精确 token 计数。 */
    function estimateTokPerSec(run, now) {
      if (run === null || typeof run !== 'object' || typeof run.startedAt !== 'number') return undefined;
      const end = typeof run.endedAt === 'number' ? run.endedAt : now;
      const seconds = Math.max(1, (end - run.startedAt) / 1000);
      const events = Array.isArray(run.events) ? run.events : [];
      let text = '';
      for (const event of events) {
        if ((event.type === 'thought' || event.type === 'text') && typeof event.text === 'string') text += event.text;
      }
      if (text.length === 0 && typeof run.answer === 'string') text = run.answer;
      if (text.length === 0) return undefined;
      const tokens = estimateTokens(text);
      return tokens > 0 ? tokens / seconds : undefined;
    }

    function formatTokPerSec(value) {
      if (!Number.isFinite(value)) return '—';
      return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value));
    }

    function UsageMeters({ quota, error, loading, tokPerSec, onOpen, activeTab }) {
      const usageData = quota?.quota !== undefined && quota.quota !== null ? quota.quota : quota;
      const usages = usageData?.usages !== undefined && usageData.usages !== null && typeof usageData.usages === 'object' ? usageData.usages : {};
      const meters = [];
      for (const [key, label] of [['limit5h', L('5h', '5小时')], ['limit7d', L('7d', '7天')]]) {
        const item = usages[key];
        if (item === null || typeof item !== 'object' || !Number.isFinite(Number(item.usedRatio))) continue;
        meters.push(h(MeterRing, {
          key,
          label,
          ratio: Number(item.usedRatio),
          resetAt: item.resetAt,
          active: activeTab === key,
          onOpen: (event) => onOpen?.(key, event),
        }));
      }
      const title = error
        ? L(`Quota unavailable: ${error}`, `额度不可用：${error}`)
        : L('Kimi account quota; shared by CLI, Desktop and API', 'Kimi 账号额度；CLI / Desktop / API 共享');
      return h(
        'div',
        { className: 'ksub-usage-bar', title },
        ...meters,
        meters.length === 0
          ? h('span', { className: 'ksub-meter-empty' }, loading ? L('quota…', '额度…') : L('quota —', '额度 —'))
          : null,
        tokPerSec !== undefined
          ? h(
              'span',
              {
                className: 'ksub-speed',
                title: L('Estimated from streamed thought/text characters, not provider token counts', '根据已流式收到的思考/正文估算，不是 provider 的精确 token 计数'),
              },
              h(GaugeGlyph),
              `~${formatTokPerSec(tokPerSec)} tok/s`,
            )
          : null,
      );
    }

    const QUOTA_WINDOW_KEYS = ['limit5h', 'limit7d', 'monthTotal', 'monthCode'];

    function quotaWindowLabel(key) {
      switch (key) {
        case 'limit5h': return L('5-hour', '5 小时');
        case 'limit7d': return L('7-day', '7 天');
        case 'monthTotal': return L('Monthly total', '月总额');
        case 'monthCode': return L('Monthly Code', '月度 Code');
        default: return key;
      }
    }

    function quotaUsageData(quota) {
      return quota?.quota !== undefined && quota.quota !== null ? quota.quota : quota;
    }

    function formatQuotaPercent(ratio) {
      if (!Number.isFinite(ratio)) return '—';
      const pct = Math.round(ratio * 1000) / 10;
      return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
    }

    function formatQuotaDate(value) {
      if (typeof value !== 'string' || value.length === 0) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '—';
      const pad = (item) => String(item).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function formatQuotaRemaining(value) {
      if (typeof value !== 'string' || value.length === 0) return '—';
      const time = new Date(value).getTime();
      if (!Number.isFinite(time)) return '—';
      const delta = time - Date.now();
      if (delta <= 0) return L('reset passed', '已重置');
      const minutes = Math.max(1, Math.round(delta / 60000));
      if (minutes < 60) return L(`in ${minutes}m`, `${minutes} 分钟`);
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return L(`in ${hours}h ${minutes % 60}m`, `${hours} 小时 ${minutes % 60} 分`);
      return L(`in ${Math.floor(hours / 24)}d ${hours % 24}h`, `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`);
    }

    function QuotaGauge({ ratio }) {
      const safe = clampRatio(ratio) ?? 0;
      const radius = 24;
      const circumference = 2 * Math.PI * radius;
      const gaugeColor = safe >= 0.8 ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)';
      return h(
        'div',
        { className: 'ksub-quota-gauge', style: { '--kq-gauge': gaugeColor } },
        h(
          'svg',
          { width: 64, height: 64, viewBox: '0 0 64 64', 'aria-hidden': 'true' },
          h('circle', { cx: 32, cy: 32, r: radius, fill: 'none', stroke: 'color-mix(in srgb, var(--kq-gauge) 16%, transparent)', strokeWidth: 5 }),
          h('circle', {
            cx: 32,
            cy: 32,
            r: radius,
            fill: 'none',
            stroke: 'var(--kq-gauge)',
            strokeWidth: 5,
            strokeLinecap: 'round',
            strokeDasharray: `${circumference}`,
            strokeDashoffset: `${circumference * (1 - safe)}`,
            transform: 'rotate(-90 32 32)',
          }),
        ),
        h('strong', null, formatQuotaPercent(ratio)),
      );
    }

    /**
     * 额度详情浮窗：胶囊卡片、可拖动、右上角关闭。
     * 视觉沿用 dsh-context 的 violet/cyan 渐变、半透明深色卡片和细高光边框。
     */
    function QuotaPopover({ quota, tab, x, y, onClose, onTab }) {
      const data = quotaUsageData(quota);
      const usages = data?.usages !== undefined && data.usages !== null && typeof data.usages === 'object' ? data.usages : {};
      const available = QUOTA_WINDOW_KEYS.filter((key) => {
        const item = usages[key];
        return item !== null && typeof item === 'object' && Number.isFinite(Number(item.usedRatio));
      });
      const activeKey = available.includes(tab) ? tab : available[0];
      const active = activeKey === undefined ? undefined : usages[activeKey];
      const ratio = Number(active?.usedRatio);
      const left = Number.isFinite(ratio) ? Math.max(0, 1 - ratio) : undefined;
      const panelRef = useRef(null);
      useNow(true);
      const [pos, setPos] = useState({ x, y });
      useEffect(() => { setPos({ x, y }); }, [x, y]);
      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose();
        };
        const onDown = (event) => {
          const target = event.target;
          if (target?.closest?.('.ksub-quota-pop') || target?.closest?.('.ksub-meter-button')) return;
          onClose();
        };
        window.addEventListener('keydown', onKey);
        document.addEventListener('pointerdown', onDown, true);
        return () => {
          window.removeEventListener('keydown', onKey);
          document.removeEventListener('pointerdown', onDown, true);
        };
      }, [onClose]);
      function startDrag(event) {
        if (event.button !== 0) return;
        event.preventDefault();
        const base = { ...pos };
        const startX = event.clientX;
        const startY = event.clientY;
        const move = (moveEvent) => {
          const width = panelRef.current?.offsetWidth ?? 320;
          const height = panelRef.current?.offsetHeight ?? 260;
          setPos({
            x: Math.min(document.documentElement.clientWidth - width - 8, Math.max(8, base.x + moveEvent.clientX - startX)),
            y: Math.min(document.documentElement.clientHeight - height - 8, Math.max(8, base.y + moveEvent.clientY - startY)),
          });
        };
        const stop = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', stop);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
      }
      return h(
        'aside',
        {
          ref: panelRef,
          className: 'ksub-quota-pop',
          role: 'dialog',
          'aria-label': L('Kimi quota details', 'Kimi 额度详情'),
          style: { left: `${pos.x}px`, top: `${pos.y}px` },
        },
        h(
          'div',
          { className: 'ksub-quota-pop-head', onPointerDown: startDrag, title: L('Drag to move', '拖动移动') },
          h(
            'div',
            { className: 'ksub-quota-pop-heading' },
            h('span', { className: 'ksub-quota-eyebrow' }, 'KIMI QUOTA'),
            h('strong', null, L('Account quota', '账号额度')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'ksub-quota-close',
              onClick: onClose,
              onPointerDown: (event) => event.stopPropagation(),
              'aria-label': L('Close quota details', '关闭额度详情'),
              title: L('Close', '关闭'),
            },
            h(
              'svg',
              { width: 11, height: 11, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
              h('path', { d: 'M3 3l6 6M9 3l-6 6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
            ),
          ),
        ),
        available.length > 1
          ? h(
              'div',
              { className: 'ksub-quota-tabs' },
              ...available.map((key) => h(
                'button',
                {
                  key,
                  type: 'button',
                  className: `ksub-quota-tab${activeKey === key ? ' is-active' : ''}`,
                  onClick: () => onTab(key),
                },
                quotaWindowLabel(key),
              )),
            )
          : null,
        h(
          'div',
          { className: 'ksub-quota-body' },
          active === undefined
            ? h('div', { className: 'ksub-muted' }, L('No quota data for this window.', '这个窗口没有额度数据。'))
            : h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'ksub-quota-hero' },
                  h(QuotaGauge, { ratio }),
                  h(
                    'div',
                    { className: 'ksub-quota-hero-copy' },
                    h('span', { className: 'ksub-quota-window' }, quotaWindowLabel(activeKey)),
                    h('strong', { className: 'ksub-quota-value' }, formatQuotaPercent(ratio)),
                    h('span', { className: 'ksub-quota-sub' }, `${formatQuotaPercent(left)} ${L('left', '剩余')}`),
                  ),
                  h(
                    'div',
                    { className: 'ksub-quota-meta' },
                    h(
                      'div',
                      { className: 'ksub-quota-meta-box' },
                      h('span', null, L('Resets at', '截止时间')),
                      h('b', null, formatQuotaDate(active.resetAt)),
                    ),
                    h(
                      'div',
                      { className: 'ksub-quota-meta-box' },
                      h('span', null, L('Remaining', '倒计时')),
                      h('b', null, formatQuotaRemaining(active.resetAt)),
                    ),
                  ),
                ),
              ),
          h('div', { className: 'ksub-quota-foot' }, L('Shared by Kimi Code CLI / Desktop / API', 'Kimi Code CLI / Desktop / API 共享额度')),
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* conversation page                                                  */
    /* ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ */
    /* run trace: thinking / text / tools / todo                           */
    /* ------------------------------------------------------------------ */

    function toolInput(tool) {
      return tool !== null && typeof tool === 'object' && tool.input !== null && typeof tool.input === 'object'
        ? tool.input
        : {};
    }

    function toolText(tool) {
      const parts = [];
      if (typeof tool?.output === 'string') parts.push(tool.output);
      else if (tool?.output !== null && typeof tool?.output === 'object') {
        for (const key of ['stdout', 'stderr', 'output', 'text']) {
          if (typeof tool.output[key] === 'string') parts.push(tool.output[key]);
        }
      }
      if (typeof tool?.content === 'string') parts.push(tool.content);
      for (const item of Array.isArray(tool?.content) ? tool.content : []) {
        if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
          parts.push(item.content.text);
        } else if (item?.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text);
        }
      }
      // rawOutput 与 content 常常是同一段文本，去重后再展示。
      return [...new Set(parts.map((part) => part.trim()).filter((part) => part.length > 0))].join('\n');
    }

    function toolCommand(tool) {
      const input = toolInput(tool);
      for (const key of ['command', 'cmd', 'shellCommand']) {
        if (typeof input[key] === 'string' && input[key].trim().length > 0) return input[key].trim();
      }
      return undefined;
    }

    function toolPath(tool) {
      const input = toolInput(tool);
      for (const key of ['path', 'file_path', 'filePath']) {
        if (typeof input[key] === 'string' && input[key].length > 0) return input[key];
      }
      const location = Array.isArray(tool?.locations) ? tool.locations[0] : undefined;
      return typeof location?.path === 'string' ? location.path : undefined;
    }

    function toolDiffs(tool) {
      const diffs = [];
      for (const item of Array.isArray(tool?.diffs) ? tool.diffs : []) {
        if (typeof item?.newText === 'string') {
          diffs.push({ path: item.path, oldText: typeof item.oldText === 'string' ? item.oldText : '', newText: item.newText });
        }
      }
      for (const item of Array.isArray(tool?.content) ? tool.content : []) {
        if (item?.type === 'diff' && typeof item.newText === 'string') {
          diffs.push({ path: item.path, oldText: typeof item.oldText === 'string' ? item.oldText : '', newText: item.newText });
        }
      }
      const input = toolInput(tool);
      const pairs = [
        ['old_string', 'new_string'],
        ['old_str', 'new_str'],
        ['oldText', 'newText'],
      ];
      if (diffs.length === 0) {
        for (const [oldKey, newKey] of pairs) {
          if (typeof input[oldKey] === 'string' && typeof input[newKey] === 'string') {
            diffs.push({ path: typeof input.path === 'string' ? input.path : undefined, oldText: input[oldKey], newText: input[newKey] });
            break;
          }
        }
      }
      const seen = new Set();
      return diffs.filter((diff) => {
        const key = `${diff.path ?? ''}\u0000${diff.oldText}\u0000${diff.newText}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    function isTodoTool(tool) {
      return Array.isArray(toolInput(tool).todos) || /todo/i.test(String(tool?.title ?? ''));
    }

    function toolStatusLabel(status) {
      switch (status) {
        case 'pending': return L('waiting', '等待');
        case 'in_progress': return L('running', '执行中');
        case 'completed': return L('done', '完成');
        case 'failed': return L('failed', '失败');
        case 'cancelled': return L('cancelled', '已取消');
        default: return String(status ?? '');
      }
    }

    function DiffView({ diff }) {
      if (diff === null || diff === undefined || typeof diff !== 'object') return null;
      const oldLines = String(diff.oldText ?? '').split('\n');
      const newLines = String(diff.newText ?? '').split('\n');
      const maxLines = 200;
      const line = (text, kind, index) => h('div', { key: `${kind}-${index}`, className: `ksub-diff-line is-${kind}` }, `${kind === 'del' ? '-' : '+'} ${text}`);
      const nodes = [];
      for (const [index, text] of oldLines.slice(0, maxLines).entries()) nodes.push(line(text, 'del', index));
      for (const [index, text] of newLines.slice(0, maxLines).entries()) nodes.push(line(text, 'add', index));
      if (oldLines.length > maxLines || newLines.length > maxLines) {
        nodes.push(h('div', { key: 'truncated', className: 'ksub-diff-line is-meta' }, '…'));
      }
      return h('div', { className: 'ksub-diff' }, h('div', { className: 'ksub-diff-path' }, diff.path || L('diff', '修改')), ...nodes);
    }

    function safeHref(value) {
      return /^(https?:\/\/|mailto:|\/|#)/i.test(value) ? value : undefined;
    }

    function inlineNodes(text) {
      const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)]+\))/g;
      const nodes = [];
      let last = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index));
        const token = match[0];
        const key = `md-${match.index}`;
        if (token.startsWith('`')) {
          nodes.push(h('code', { key }, token.slice(1, -1)));
        } else if (token.startsWith('**') || token.startsWith('__')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)));
        } else if (token.startsWith('*') || token.startsWith('_')) {
          nodes.push(h('em', { key }, token.slice(1, -1)));
        } else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
          if (link !== null) {
            const href = safeHref(link[2].trim());
            nodes.push(href === undefined
              ? token
              : h('a', { key, href, target: '_blank', rel: 'noreferrer noopener' }, link[1]));
          } else {
            nodes.push(token);
          }
        }
        last = match.index + token.length;
      }
      if (last < text.length) nodes.push(text.slice(last));
      return nodes;
    }

    function inlineWithBreaks(text) {
      const parts = String(text ?? '').split('\n');
      const nodes = [];
      parts.forEach((part, index) => {
        if (index > 0) nodes.push(h('br', { key: `br-${index}` }));
        nodes.push(...inlineNodes(part));
      });
      return nodes;
    }

    function isMdBlockStart(line) {
      return /^```/.test(line)
        || /^(#{1,6})\s+/.test(line)
        || /^\s*[-*+]\s+/.test(line)
        || /^\s*\d+[.)]\s+/.test(line)
        || /^\s*>\s?/.test(line)
        || /^\s*(---+|\*\*\*+|___+)\s*$/.test(line);
    }

    /** 极简 Markdown：标题、段落、列表、引用、代码块、粗体/斜体/行内代码/链接。 */
    function Markdown({ text }) {
      const source = String(text ?? '').replace(/\r\n?/g, '\n');
      if (source.length === 0) return null;
      const lines = source.split('\n');
      const blocks = [];
      let index = 0;
      let key = 0;
      while (index < lines.length) {
        const line = lines[index];
        if (/^\s*$/.test(line)) {
          index += 1;
          continue;
        }
        const fence = /^```(.*)$/.exec(line);
        if (fence !== null) {
          index += 1;
          const code = [];
          while (index < lines.length && !/^```\s*$/.test(lines[index])) {
            code.push(lines[index]);
            index += 1;
          }
          index += 1;
          blocks.push(h('pre', { key: `code-${key++}`, className: 'ksub-md-pre' }, h('code', null, code.join('\n'))));
          continue;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading !== null) {
          const level = heading[1].length;
          blocks.push(h(`h${level}`, { key: `heading-${key++}` }, ...inlineNodes(heading[2])));
          index += 1;
          continue;
        }
        if (/^\s*([-*+])\s+/.test(line)) {
          const items = [];
          while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
            items.push(lines[index].replace(/^\s*[-*+]\s+/, ''));
            index += 1;
          }
          blocks.push(h('ul', { key: `ul-${key++}` }, ...items.map((item, itemIndex) => h('li', { key: itemIndex }, ...inlineNodes(item)))));
          continue;
        }
        if (/^\s*\d+[.)]\s+/.test(line)) {
          const items = [];
          while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
            items.push(lines[index].replace(/^\s*\d+[.)]\s+/, ''));
            index += 1;
          }
          blocks.push(h('ol', { key: `ol-${key++}` }, ...items.map((item, itemIndex) => h('li', { key: itemIndex }, ...inlineNodes(item)))));
          continue;
        }
        if (/^\s*>\s?/.test(line)) {
          const quote = [];
          while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
            quote.push(lines[index].replace(/^\s*>\s?/, ''));
            index += 1;
          }
          blocks.push(h('blockquote', { key: `quote-${key++}` }, h('p', null, ...inlineWithBreaks(quote.join('\n')))));
          continue;
        }
        if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
          blocks.push(h('hr', { key: `hr-${key++}` }));
          index += 1;
          continue;
        }
        const paragraph = [];
        while (index < lines.length && !/^\s*$/.test(lines[index]) && !isMdBlockStart(lines[index])) {
          paragraph.push(lines[index]);
          index += 1;
        }
        blocks.push(h('p', { key: `p-${key++}` }, ...inlineWithBreaks(paragraph.join('\n'))));
      }
      return h(React.Fragment, null, ...blocks);
    }

    function MarkdownBubble({ text, streaming }) {
      return h(
        'div',
        { className: 'ksub-agent-bubble ksub-markdown' },
        h(Markdown, { text }),
        streaming ? h('span', { className: 'ksub-caret' }) : null,
      );
    }

    function PlanCard({ plan }) {
      const entries = (Array.isArray(plan?.entries) ? plan.entries : [])
        .filter((entry) => entry !== null && typeof entry === 'object');
      if (entries.length === 0) return null;
      const done = entries.filter((entry) => entry.status === 'completed').length;
      return h(
        'section',
        { className: 'ksub-plan' },
        h(
          'div',
          { className: 'ksub-plan-head' },
          h('span', { className: 'ksub-plan-title' }, L('Todo', '任务列表')),
          h('span', { className: 'ksub-muted' }, `${done}/${entries.length}`),
        ),
        ...entries.map((entry, index) => h(
          'div',
          { key: `${entry.content}-${index}`, className: 'ksub-plan-row' },
          h('span', { className: `ksub-plan-dot is-${entry.status || 'pending'}` }),
          h('span', { className: 'ksub-plan-text' }, entry.content || ''),
          entry.priority ? h('span', { className: 'ksub-plan-priority' }, entry.priority) : null,
        )),
      );
    }

    function ThinkingBlock({ text, streaming }) {
      const value = typeof text === 'string' ? text : '';
      return h(
        'section',
        { className: 'ksub-thinking' },
        h(
          'div',
          { className: 'ksub-thinking-head' },
          h('span', null, L('Thinking', '思考过程')),
          h('span', { className: 'ksub-muted' }, `${value.length} ${L('chars', '字')}`),
        ),
        h('pre', { className: 'ksub-thinking-text' }, value, streaming ? h('span', { className: 'ksub-caret' }) : null),
      );
    }

    function ToolCard({ tool, onOpen }) {
      if (tool === null || tool === undefined || typeof tool !== 'object') return null;
      const command = toolCommand(tool);
      const path = toolPath(tool);
      const meta = command !== undefined ? `$ ${command}` : path;
      return h(
        'button',
        {
          type: 'button',
          className: 'ksub-tool-card',
          title: L('Open tool details', '打开工具详情'),
          onClick: () => onOpen(tool),
        },
        h('span', { className: statusClass(tool.status) }),
        h('span', { className: 'ksub-tool-title' }, tool.title || 'tool'),
        meta ? h('span', { className: 'ksub-tool-meta' }, meta) : null,
        h('span', { className: 'ksub-tool-status' }, toolStatusLabel(tool.status)),
        h('span', { className: 'ksub-tool-open' }, '›'),
      );
    }

    /** 工具详情内容；嵌入右侧记录面板，不再使用浮层抽屉。 */
    function ToolDetails({ tool }) {
      if (tool === null || tool === undefined || typeof tool !== 'object') {
        return h('div', { className: 'ksub-muted' }, L('No details recorded for this tool call.', '这次工具调用没有记录到更多细节。'));
      }
      const input = toolInput(tool);
      const command = toolCommand(tool);
      const path = toolPath(tool);
      const text = toolText(tool);
      const diffs = toolDiffs(tool);
      const inputJson = Object.keys(input).length > 0 ? JSON.stringify(input, null, 2) : '';
      return h(
        'div',
        { className: 'ksub-detail-sections' },
        command !== undefined
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Command', '命令')), h('pre', { className: 'ksub-pre' }, `$ ${command}`))
          : null,
        path !== undefined
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Path', '路径')), h('pre', { className: 'ksub-pre' }, path))
          : null,
        diffs.length > 0
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Changes', '修改内容')), ...diffs.map((diff, index) => h(DiffView, { key: index, diff })))
          : null,
        inputJson.length > 0
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Input', '输入参数')), h('pre', { className: 'ksub-pre' }, inputJson))
          : null,
        text.length > 0
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Output', '输出')), h('pre', { className: 'ksub-pre' }, text))
          : null,
        Array.isArray(tool.locations) && tool.locations.length > 0
          ? h('section', { className: 'ksub-detail-section' }, h('div', { className: 'ksub-section-title' }, L('Locations', '位置')), h('pre', { className: 'ksub-pre' }, JSON.stringify(tool.locations, null, 2)))
          : null,
        inputJson.length === 0 && text.length === 0 && diffs.length === 0 && command === undefined && path === undefined
          ? h('div', { className: 'ksub-muted' }, L('No details recorded for this tool call.', '这次工具调用没有记录到更多细节。'))
          : null,
      );
    }

    function SubagentList({ subagents, onOpen }) {
      if (!Array.isArray(subagents) || subagents.length === 0) return null;
      return h(
        'section',
        { className: 'ksub-subagents' },
        h(
          'div',
          { className: 'ksub-subagents-head' },
          h('span', { className: 'ksub-section-title' }, L('Subagents', '子代理')),
          h('span', { className: 'ksub-muted' }, `${subagents.length}`),
        ),
        ...subagents.map((agent) => h(
          'button',
          {
            key: agent.id,
            type: 'button',
            className: 'ksub-subagent-card',
            onClick: () => onOpen(agent.id),
            title: agent.description || agent.name,
          },
          h('span', { className: statusClass(agent.status) }),
          h('span', { className: 'ksub-subagent-name' }, agent.name || agent.id),
          h('span', { className: 'ksub-subagent-desc' }, agent.description || agent.id),
          h('span', { className: 'ksub-subagent-meta' }, `${agent.eventCount ?? 0} ev · ${agent.toolCount ?? 0} tools`),
          h('span', { className: 'ksub-tool-open' }, '›'),
        )),
      );
    }

    /** 子代理事件流：与父代理相同的思考/文字/工具卡片。 */
    function SubagentTrace({ agent, now, streaming, onToolOpen }) {
      const events = (Array.isArray(agent?.events) ? agent.events : []).filter((event) => event !== null && typeof event === 'object');
      const body = [];
      if (agent?.plan !== undefined) body.push(h(PlanCard, { key: 'plan', plan: agent.plan }));
      const lastIndex = events.length - 1;
      events.forEach((event, index) => {
        if (event.type === 'thought') {
          body.push(h(ThinkingBlock, { key: `thought-${index}`, text: event.text || '', streaming: streaming && index === lastIndex }));
        } else if (event.type === 'text') {
          if (typeof event.text === 'string' && event.text.trim().length > 0) {
            body.push(h(MarkdownBubble, { key: `text-${index}`, text: event.text, streaming: streaming && index === lastIndex }));
          }
        } else if (event.type === 'tool') {
          body.push(h(ToolCard, { key: `tool-${event.id || index}`, tool: event, onOpen: (tool) => onToolOpen(tool, agent.id) }));
        }
      });
      if (!events.some((event) => event.type === 'text' && typeof event.text === 'string' && event.text.trim().length > 0) && typeof agent?.resultSummary === 'string' && agent.resultSummary.trim().length > 0) {
        body.push(h(
          'div',
          { key: 'result', className: 'ksub-trace-gap' },
          h('div', { className: 'ksub-section-title' }, L('Result', '结果')),
          h(MarkdownBubble, { text: agent.resultSummary }),
        ));
      }
      if (agent?.error) body.push(h('pre', { className: 'ksub-pre ksub-pre-error ksub-trace-gap' }, agent.error));
      if (body.length === 0) body.push(h('div', { className: 'ksub-muted' }, L('No child events yet.', '子代理还没有事件记录。')));
      return h(
        'div',
        { className: 'ksub-subagent-trace' },
        agent?.prompt
          ? h('details', { className: 'ksub-subagent-prompt' }, h('summary', null, L('Prompt', '提示词')), h('pre', { className: 'ksub-pre' }, agent.prompt))
          : null,
        ...body,
      );
    }

    /** 右侧嵌入记录面板：工具详情或内部子代理记录。 */
    function DetailPanel({ detail, run, subagents, now, streaming, onClose, onSelectSubagent, onToolOpen }) {
      const subagentId = detail?.kind === 'subagent'
        ? detail.id
        : detail?.kind === 'tool' && typeof detail.backTo === 'string' ? detail.backTo : undefined;
      const subagentState = useSubagentDetail(run?.id, subagentId, streaming);
      if (detail === null || detail === undefined) return null;
      const isTool = detail.kind === 'tool';
      const tool = isTool ? detail.tool : undefined;
      const agent = isTool ? undefined : subagentState.agent;
      const title = isTool ? (tool?.title || 'tool') : (agent?.description || agent?.name || detail.id);
      const status = isTool ? tool?.status : agent?.status;
      const backTo = isTool && typeof detail.backTo === 'string' ? detail.backTo : undefined;
      return h(
        'aside',
        { className: 'ksub-detail-pane', 'aria-label': L('Kimi records', 'Kimi 记录') },
        h(
          'div',
          { className: 'ksub-detail-head' },
          backTo !== undefined
            ? h('button', { type: 'button', className: 'ksub-button ksub-detail-back', onClick: () => onSelectSubagent(backTo) }, `← ${backTo}`)
            : null,
          h('span', { className: statusClass(status) }),
          h('strong', { className: 'ksub-detail-title', title: title || '' }, title || ''),
          h('span', { className: 'ksub-muted' }, toolStatusLabel(status)),
          !isTool && Array.isArray(subagents) && subagents.length > 0
            ? h(
                'select',
                {
                  className: 'ksub-input ksub-detail-select',
                  value: detail.id,
                  'aria-label': L('Select subagent', '选择子代理'),
                  onChange: (event) => onSelectSubagent(event.target.value),
                },
                ...subagents.map((item) => h('option', { key: item.id, value: item.id }, `${item.name || item.id} — ${item.description || item.id}`)),
              )
            : null,
          isTool && tool?.kind ? h('span', { className: 'ksub-muted ksub-detail-kind' }, tool.kind) : null,
          h('button', { type: 'button', className: 'ksub-button ksub-detail-close', onClick: onClose }, L('Close', '关闭')),
        ),
        h(
          'div',
          { className: 'ksub-detail-body' },
          isTool
            ? h(ToolDetails, { tool })
            : subagentState.status === 'loading' && agent === null
              ? h('div', { className: 'ksub-muted' }, L('Loading subagent…', '正在加载子代理…'))
              : agent === null
                ? h('div', { className: 'ksub-warn' }, subagentState.error || L('Subagent not found.', '找不到子代理记录。'))
                : h(
                    'div',
                    { className: 'ksub-subagent-detail' },
                    h(
                      'div',
                      { className: 'ksub-subagent-summary' },
                      h('span', null, agent.name || agent.id),
                      agent.description ? h('span', null, agent.description) : null,
                      agent.model ? h('span', null, `${L('model', '模型')} ${agent.model}`) : null,
                      agent.startedAt ? h('span', null, `${L('duration', '耗时')} ${formatDuration(agent, now)}`) : null,
                      typeof agent.contextTokens === 'number' ? h('span', null, `${L('context', '上下文')} ${agent.contextTokens}`) : null,
                    ),
                    h(SubagentTrace, { agent, now, streaming, onToolOpen }),
                  ),
        ),
      );
    }

    function AgentTrace({ run, subagents, now, streaming, onToolOpen, onSubagentOpen, onStop, stopping, stopError }) {
      const scrollRef = useRef(null);
      const eventsForScroll = Array.isArray(run?.events) ? run.events : [];
      const eventCount = eventsForScroll.length;
      const streamLength = eventsForScroll.reduce((sum, event) => sum + (typeof event?.text === 'string' ? event.text.length : 0), 0);
      useEffect(() => {
        if (!streaming || scrollRef.current === null) return;
        const element = scrollRef.current;
        if (element.scrollHeight - element.scrollTop - element.clientHeight < 90) {
          element.scrollTop = element.scrollHeight;
        }
      }, [streaming, eventCount, streamLength, run?.status]);
      if (run === undefined || run === null || typeof run !== 'object') {
        return h(
          'div',
          { className: 'ksub-trace-empty' },
          L('Select a message on the left to see the Kimi process here.', '在左侧选择一条消息，这里显示 Kimi 的工具过程与结果。'),
        );
      }
      const answer = typeof run.answer === 'string' ? run.answer.trim() : '';
      const tools = (Array.isArray(run.tools) ? run.tools : []).filter((tool) => tool !== null && typeof tool === 'object');
      const events = (Array.isArray(run.events) ? run.events : []).filter((event) => event !== null && typeof event === 'object');
      const plan = run.plan;
      const hasPlan = Array.isArray(plan?.entries) && plan.entries.length > 0;
      const hasEvents = events.length > 0;
      const textEvents = events.filter((event) => event.type === 'text' && typeof event.text === 'string' && event.text.trim().length > 0);
      const showResult = answer.length > 0 && !textEvents.some((event) => event.text.trim() === answer);

      const traceBody = [];
      if (Array.isArray(subagents) && subagents.length > 0) {
        traceBody.push(h(SubagentList, { key: 'subagents', subagents, onOpen: onSubagentOpen }));
      }
      if (hasPlan) traceBody.push(h(PlanCard, { key: 'plan', plan }));
      if (hasEvents) {
        const lastEventIndex = events.length - 1;
        events.forEach((event, index) => {
          if (event.type === 'thought') {
            traceBody.push(h(ThinkingBlock, { key: `thought-${index}`, text: event.text || '', streaming: streaming && index === lastEventIndex }));
          } else if (event.type === 'text') {
            if (typeof event.text === 'string' && event.text.trim().length > 0) {
              traceBody.push(h(MarkdownBubble, { key: `text-${index}`, text: event.text, streaming: streaming && index === lastEventIndex }));
            }
          } else if (event.type === 'tool') {
            if (hasPlan && isTodoTool(event)) return;
            traceBody.push(h(ToolCard, { key: `tool-${event.id || index}`, tool: event, onOpen: onToolOpen }));
          }
        });
      } else {
        tools.forEach((tool, index) => traceBody.push(h(ToolCard, { key: `tool-${tool.id || index}`, tool, onOpen: onToolOpen })));
      }

      return h(
        'div',
        { className: 'ksub-trace-inner' },
        h(
          'div',
          { className: 'ksub-trace-head' },
          h('span', { className: statusClass(run.status) }),
          h('strong', { className: 'ksub-trace-title' }, 'Kimi'),
          h('span', { className: 'ksub-muted' }, statusLabel(run.status)),
          h('span', { className: 'ksub-muted' }, `${L('duration', '耗时')} ${formatDuration(run, now)}`),
          run.usage && typeof run.usage.used === 'number'
            ? h('span', { className: 'ksub-muted' }, `${L('context', '上下文')} ${run.usage.used}${typeof run.usage.size === 'number' ? `/${run.usage.size}` : ''}`)
            : null,
          streaming ? h('span', { className: 'ksub-streaming' }, L('streaming', '流式接收中')) : null,
          onStop
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'ksub-button ksub-button-danger ksub-stop-button',
                  disabled: stopping === true,
                  onClick: onStop,
                  title: L('Stop this Kimi run and terminate its ACP process if needed', '停止这次 Kimi 运行；必要时直接结束 ACP 进程'),
                },
                stopping === true ? L('Stopping…', '停止中…') : L('Stop', '停止'),
              )
            : null,
          stopError ? h('span', { className: 'ksub-warn' }, stopError) : null,
        ),
        h(
          'div',
          { className: 'ksub-trace-scroll', ref: scrollRef },
          traceBody.length > 0
            ? traceBody
            : h('div', { className: 'ksub-muted ksub-trace-gap' }, L('No tool calls or output yet.', '还没有工具调用或输出。')),
          showResult
            ? h(
                'div',
                { className: 'ksub-trace-gap' },
                h('div', { className: 'ksub-section-title' }, L('Result', '结果')),
                h(MarkdownBubble, { text: answer }),
              )
            : null,
          run.error ? h('div', { className: 'ksub-section ksub-trace-gap' }, h('div', { className: 'ksub-section-title' }, L('Error', '错误')), h('pre', { className: 'ksub-pre ksub-pre-error' }, run.error)) : null,
          h(
            'div',
            { className: 'ksub-meta ksub-trace-gap' },
            run.model ? h('span', null, `${L('model', '模型')} ${run.model}`) : null,
            run.mode ? h('span', null, `${L('mode', '权限档')} ${run.mode}`) : null,
            run.thinking ? h('span', null, `${L('thinking', '思考')} ${run.thinking}`) : null,
            run.permissionMode ? h('span', null, `${L('approval', '授权')} ${run.permissionMode}`) : null,
          ),
        ),
      );
    }

    /**
     * 会话保活悬浮菜单：总时间、心跳间隔、作用会话（当前选择或任意多个）。
     * 头部只保留一个带状态灯的入口按钮；具体设置都在这里。
     */
    function KeepalivePopover({
      allSessions,
      selectedSessionKey,
      keepaliveBySession,
      durationMs,
      intervalMs,
      targets,
      onDuration,
      onInterval,
      onToggleTarget,
      onSelectAll,
      onClearTargets,
      onStart,
      onStopOne,
      onStopAll,
      busy,
      error,
      onClose,
      x,
      y,
    }) {
      const list = (allSessions ?? []).filter((item) => item.key !== '(starting)');
      const activeItems = list.filter((item) => keepaliveBySession.get(item.key)?.status === 'active');
      const activeCount = activeItems.length;
      const nextAt = activeItems
        .map((item) => keepaliveBySession.get(item.key)?.nextAt)
        .filter((value) => typeof value === 'number')
        .sort((left, right) => left - right)[0];
      const targetSet = new Set(targets);
      const selectedHasActive = targets.some((sessionId) => keepaliveBySession.get(sessionId)?.status === 'active');
      const allSelected = list.length > 0 && list.every((item) => targetSet.has(item.key));
      const value = durationMs;
      const durationOptions = KEEPALIVE_DURATIONS.some(([optionValue]) => optionValue === value)
        ? KEEPALIVE_DURATIONS
        : [[value, formatCountdown(value)], ...KEEPALIVE_DURATIONS];
      const intervalValue = intervalMs;
      const intervalBase = KEEPALIVE_INTERVALS.filter(([optionValue]) => optionValue < value);
      const intervalOptions = intervalBase.some(([optionValue]) => optionValue === intervalValue)
        ? intervalBase
        : [[intervalValue, formatCountdown(intervalValue)], ...intervalBase];
      const translateOption = (label) => L(
        label,
        label.replace('hours', '小时').replace('hour', '小时').replace('min', '分钟'),
      );
      return h(
        'div',
        {
          className: 'ksub-keepalive-pop',
          role: 'dialog',
          'aria-label': L('Session keep-alive', '会话保活'),
          style: { left: `${x}px`, top: `${y}px` },
        },
        h(
          'div',
          { className: 'ksub-keepalive-pop-head' },
          h(
            'div',
            { className: 'ksub-keepalive-pop-heading' },
            h('span', { className: 'ksub-keepalive-eyebrow' }, 'SESSION CACHE'),
            h('strong', null, L('Keep sessions warm', '会话保活')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'ksub-keepalive-close',
              onClick: onClose,
              'aria-label': L('Close keep-alive settings', '关闭保活设置'),
              title: L('Close', '关闭'),
            },
            h(
              'svg',
              { width: 11, height: 11, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
              h('path', { d: 'M3 3l6 6M9 3l-6 6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
            ),
          ),
        ),
        h(
          'div',
          { className: 'ksub-keepalive-pop-body' },
          h(
            'div',
            { className: 'ksub-keepalive-summary' },
            h('span', {
              className: activeCount > 0 ? 'ksub-dot ksub-dot-ok' : 'ksub-dot ksub-dot-idle',
            }),
            h(
              'span',
              { className: 'ksub-keepalive-summary-text' },
              activeCount > 0
                ? `${activeCount} ${L('sessions warm', '个会话保活中')} · ${L('next', '下次')} ${nextAt === undefined ? L('pinging…', '心跳中…') : formatCountdown(nextAt - Date.now())}`
                : L('Not enabled. Choose sessions and start.', '未开启。选择会话后开始保活。'),
            ),
          ),
          h(
            'div',
            { className: 'ksub-keepalive-fields' },
            h(
              'label',
              { className: 'ksub-keepalive-field' },
              h('span', null, L('Total time', '总时间')),
              h(
                'select',
                {
                  className: 'ksub-input',
                  value,
                  onChange: (event) => onDuration(Number(event.target.value)),
                },
                ...durationOptions.map(([optionValue, optionLabel]) => h(
                  'option',
                  { key: optionValue, value: optionValue },
                  translateOption(optionLabel),
                )),
              ),
            ),
            h(
              'label',
              { className: 'ksub-keepalive-field' },
              h('span', null, L('Interval', '间隔')),
              h(
                'select',
                {
                  className: 'ksub-input',
                  value: intervalValue,
                  onChange: (event) => onInterval(Number(event.target.value)),
                },
                ...intervalOptions.map(([optionValue, optionLabel]) => h(
                  'option',
                  { key: optionValue, value: optionValue },
                  translateOption(optionLabel),
                )),
              ),
            ),
          ),
          h('div', { className: 'ksub-keepalive-hint' }, L(
            'Heartbeats only run while the session is idle; each real turn resets the window.',
            '只在会话空闲时发送心跳；每次真实对话都会重置窗口。',
          )),
          h(
            'div',
            { className: 'ksub-keepalive-targets-head' },
            h('span', null, L('Sessions', '作用会话')),
            h(
              'div',
              { className: 'ksub-keepalive-target-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ksub-keepalive-link',
                  onClick: allSelected ? onClearTargets : onSelectAll,
                },
                allSelected ? L('Clear', '清空') : L('Select all', '全选'),
              ),
              selectedSessionKey !== undefined
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'ksub-keepalive-link',
                      onClick: () => onToggleTarget(selectedSessionKey, true),
                    },
                    L('Current', '当前会话'),
                  )
                : null,
            ),
          ),
          list.length === 0
            ? h('div', { className: 'ksub-keepalive-empty' }, L('No Kimi sessions yet.', '还没有 Kimi 会话。'))
            : h(
                'div',
                { className: 'ksub-keepalive-targets' },
                ...list.map((item) => {
                  const latest = item.latest;
                  const prompt = String(latest?.prompt || '').replace(/\s+/g, ' ').trim();
                  const title = (latest?.label && latest.label.trim()) || (prompt.length > 0 ? prompt.slice(0, 36) : L('Kimi session', 'Kimi 会话'));
                  const active = keepaliveBySession.get(item.key)?.status === 'active';
                  const checked = targetSet.has(item.key);
                  return h(
                    'div',
                    {
                      key: item.key,
                      className: `ksub-keepalive-target${checked ? ' is-selected' : ''}${item.key === selectedSessionKey ? ' is-current' : ''}`,
                    },
                    h(
                      'label',
                      { className: 'ksub-keepalive-target-main' },
                      h('input', {
                        type: 'checkbox',
                        checked,
                        onChange: () => onToggleTarget(item.key),
                      }),
                      h(
                        'span',
                        { className: 'ksub-keepalive-target-copy' },
                        h('span', { className: 'ksub-keepalive-target-title' }, title),
                        h('span', { className: 'ksub-keepalive-target-meta' }, [
                          item.key === selectedSessionKey ? L('current', '当前') : null,
                          `${item.runs.length} ${L('runs', '次')}`,
                          active ? `${keepaliveBySession.get(item.key).pings ?? 0} ${L('pings', '次心跳')}` : null,
                        ].filter(Boolean).join(' · ')),
                      ),
                    ),
                    active
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'ksub-keepalive-target-active',
                            title: L('Stop keep-alive for this session', '停止这个会话的保活'),
                            onClick: () => onStopOne(item.key),
                          },
                          L('warm', '保活中'),
                        )
                      : null,
                  );
                }),
              ),
          error ? h('div', { className: 'ksub-warn ksub-keepalive-error' }, error) : null,
          h(
            'div',
            { className: 'ksub-keepalive-pop-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'ksub-button ksub-button-primary',
                disabled: busy || targets.length === 0,
                onClick: onStart,
              },
              busy
                ? L('Working…', '处理中…')
                : selectedHasActive
                  ? L('Apply / update', '开启 / 更新保活')
                  : L('Start keep-alive', '开启保活'),
            ),
            activeCount > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'ksub-button ksub-button-danger',
                    disabled: busy,
                    onClick: onStopAll,
                  },
                  L('Stop all', '停止全部'),
                )
              : null,
          ),
        ),
      );
    }

    function KimiPage() {
      useLocale();
      const state = useRuns();
      const quotaState = useQuota();
      const dshSessionId = useDshSessionId();
      const [quotaPanel, setQuotaPanel] = useState(null);
      const anyRunning = state.runs.some((run) => run.status === 'running' || run.status === 'starting');
      const anyKeepalive = (state.keepalive ?? []).some((item) => item.status === 'active');
      const now = useNow(anyRunning || anyKeepalive);
      const [selectedSession, setSelectedSession] = useState(undefined);
      const [selectedRunId, setSelectedRunId] = useState(undefined);
      const [draft, setDraft] = useState('');
      const [sending, setSending] = useState(false);
      const [sendError, setSendError] = useState(null);
      const [stopping, setStopping] = useState(false);
      const [stopError, setStopError] = useState(null);
      const [permissionMode, setPermissionMode] = useState('ask');
      const [filter, setFilter] = useState('all');
      const [managing, setManaging] = useState(false);
      const [pendingAction, setPendingAction] = useState(null);
      const [actionState, setActionState] = useState(null);
      const [split, setSplit] = useState(0.46);
      const [detail, setDetail] = useState(null);
      const [detailSplit, setDetailSplit] = useState(0.46);
      const [keepaliveDuration, setKeepaliveDuration] = useState(DEFAULT_KEEPALIVE_MS);
      const [keepaliveInterval, setKeepaliveInterval] = useState(DEFAULT_KEEPALIVE_INTERVAL_MS);
      const [keepalivePanel, setKeepalivePanel] = useState(null);
      const [keepaliveTargets, setKeepaliveTargets] = useState([]);
      const [keepaliveBusy, setKeepaliveBusy] = useState(false);
      const [keepaliveError, setKeepaliveError] = useState(null);
      const gridRef = useRef(null);
      const detailRef = useRef(null);
      const draggingRef = useRef(false);

      const keepaliveBySession = useMemo(
        () => new Map((state.keepalive ?? []).map((item) => [item.sessionId, item])),
        [state.keepalive],
      );
      const activeKeepalives = useMemo(
        () => (state.keepalive ?? []).filter((item) => item.status === 'active'),
        [state.keepalive],
      );
      const keepaliveHasError = (state.keepalive ?? []).some((item) => item.status === 'error');
      const keepaliveDotClass = activeKeepalives.length > 0
        ? 'ksub-dot ksub-dot-ok'
        : keepaliveHasError
          ? 'ksub-dot ksub-dot-err'
          : 'ksub-dot ksub-dot-idle';
      // 保活菜单是全局会话选择器：不局限当前 DSH 会话，才能选“其他多个会话”。
      const keepaliveSessions = useMemo(() => groupSessions(state.runs), [state.runs]);

      const visibleRuns = useMemo(
        () => (dshSessionId === undefined
          ? state.runs
          : state.runs.filter((run) => run.parentSessionId === dshSessionId)),
        [state.runs, dshSessionId],
      );
      const allSessions = useMemo(() => groupSessions(visibleRuns), [visibleRuns]);
      const counts = useMemo(() => {
        const result = { all: allSessions.length, running: 0, completed: 0, failed: 0 };
        for (const item of allSessions) {
          if (item.runs.some((run) => run.status === 'running' || run.status === 'starting')) result.running += 1;
          if (item.runs.some((run) => run.status === 'completed')) result.completed += 1;
          if (item.runs.some((run) => run.status === 'error' || run.status === 'aborted' || run.status === 'max-tokens')) result.failed += 1;
        }
        return result;
      }, [allSessions]);

      const sessions = useMemo(
        () => allSessions.filter((item) => matchesSessionFilter(item, filter)),
        [allSessions, filter],
      );

      useEffect(() => {
        if (pendingAction === null) return undefined;
        const timer = setTimeout(() => setPendingAction(null), 4000);
        return () => clearTimeout(timer);
      }, [pendingAction]);

      useEffect(() => {
        if (keepalivePanel === null) return undefined;
        const onPointerDown = (event) => {
          const target = event.target;
          if (target?.closest?.('.ksub-keepalive-pop') || target?.closest?.('.ksub-keepalive-trigger')) return;
          setKeepalivePanel(null);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setKeepalivePanel(null);
        };
        window.addEventListener('pointerdown', onPointerDown);
        window.addEventListener('keydown', onKeyDown);
        return () => {
          window.removeEventListener('pointerdown', onPointerDown);
          window.removeEventListener('keydown', onKeyDown);
        };
      }, [keepalivePanel]);

      useEffect(() => {
        setSelectedSession(undefined);
        setSelectedRunId(undefined);
        setDetail(null);
        setKeepalivePanel(null);
      }, [dshSessionId]);

      useEffect(() => {
        if (sessions.length === 0) return;
        if (selectedSession === undefined || !sessions.some((session) => session.key === selectedSession)) {
          setSelectedSession(sessions[0].key);
        }
      }, [sessions, selectedSession]);

      const session = sessions.find((item) => item.key === selectedSession) ?? sessions[0];
      const runsAsc = session === undefined ? [] : [...session.runs].sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));

      // 切到另一个会话时，用该会话最近一次运行的授权策略作为初值；同一会话内保留用户本次选择。
      useEffect(() => {
        const next = session?.latest?.permissionMode;
        setPermissionMode(typeof next === 'string' && next.length > 0 ? next : 'ask');
      }, [session?.key]);

      useEffect(() => {
        if (runsAsc.length === 0) return;
        if (selectedRunId === undefined || !runsAsc.some((run) => run.id === selectedRunId)) {
          setSelectedRunId(runsAsc[runsAsc.length - 1].id);
        }
      }, [runsAsc, selectedRunId]);

      const active = runsAsc.find((run) => run.id === selectedRunId) ?? runsAsc[runsAsc.length - 1];
      const activeStreaming = active !== undefined && (active.status === 'running' || active.status === 'starting');
      const detailState = useRunDetail(active?.id, activeStreaming);
      // active 还没加载时 detailState.run 为 null；不要把它当成 viewRun。
      const viewRun = active !== undefined && detailState.run?.id === active.id ? detailState.run : active;
      const streaming = viewRun?.status === 'running' || viewRun?.status === 'starting';
      const tokPerSec = estimateTokPerSec(viewRun, now);
      const subagents = Array.isArray(detailState.subagents) ? detailState.subagents : [];
      const selectedTool = detail?.kind === 'tool'
        ? (Array.isArray(viewRun?.events) ? viewRun.events.find((event) => event.type === 'tool' && event.id === detail.tool?.id) : undefined) ?? detail.tool
        : undefined;
      const panelDetail = detail?.kind === 'tool' ? { ...detail, tool: selectedTool } : detail;
      const canSend = session !== undefined && session.key !== '(starting)' && !sending;

      useEffect(() => {
        setDetail(null);
        setStopError(null);
        setStopping(false);
      }, [active?.id]);

      async function send(event) {
        if (event !== undefined) event.preventDefault();
        const prompt = draft.trim();
        if (prompt.length === 0 || !canSend) return;
        setSending(true);
        setSendError(null);
        try {
          const started = await api('/prompt', {
            method: 'POST',
            json: {
              sessionId: session.key,
              prompt,
              permissionMode,
              ...(dshSessionId === undefined ? {} : { parentSessionId: dshSessionId }),
              ...(active?.cwd === undefined ? {} : { cwd: active.cwd }),
            },
          });
          setDraft('');
          state.refresh();
          if (typeof started.runId === 'string') setSelectedRunId(started.runId);
        } catch (error) {
          setSendError(String(error && error.message ? error.message : error));
        } finally {
          setSending(false);
        }
      }

      async function stopRun() {
        if (!streaming || viewRun === undefined || stopping) return;
        setStopping(true);
        setStopError(null);
        try {
          await api(`/run/${encodeURIComponent(viewRun.id)}/cancel`, { method: 'POST' });
          state.refresh();
        } catch (error) {
          setStopError(String(error && error.message ? error.message : error));
        } finally {
          setStopping(false);
        }
      }

      function toggleKeepaliveTarget(key, force) {
        setKeepaliveTargets((current) => {
          const next = new Set(current);
          if (force === true) next.add(key);
          else if (next.has(key)) next.delete(key);
          else next.add(key);
          return [...next];
        });
      }

      function openKeepalivePanel(event) {
        if (keepalivePanel !== null) {
          setKeepalivePanel(null);
          return;
        }
        const targets = new Set();
        if (session !== undefined && session.key !== '(starting)') targets.add(session.key);
        for (const item of activeKeepalives) targets.add(item.sessionId);
        setKeepaliveTargets([...targets]);
        const first = activeKeepalives[0];
        if (first !== undefined) {
          const duration = typeof first.durationMs === 'number' ? first.durationMs : DEFAULT_KEEPALIVE_MS;
          const interval = typeof first.intervalMs === 'number' ? first.intervalMs : DEFAULT_KEEPALIVE_INTERVAL_MS;
          setKeepaliveDuration(duration);
          setKeepaliveInterval(interval < duration ? interval : Math.max(60 * 1000, Math.floor(duration / 2)));
        }
        setKeepaliveError(null);
        setQuotaPanel(null);
        const width = 390;
        const height = 540;
        const rect = event?.currentTarget?.getBoundingClientRect?.();
        const x = rect === undefined
          ? Math.max(12, window.innerWidth - width - 16)
          : Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width));
        const y = rect === undefined
          ? 64
          : Math.max(12, Math.min(window.innerHeight - height - 12, rect.bottom + 10));
        setKeepalivePanel({ x, y });
      }

      function changeKeepaliveDuration(value) {
        setKeepaliveDuration(value);
        if (keepaliveInterval >= value) {
          const allowed = KEEPALIVE_INTERVALS.map(([item]) => item).filter((item) => item < value);
          setKeepaliveInterval(allowed.length > 0 ? allowed[allowed.length - 1] : 60 * 1000);
        }
      }

      async function startKeepalive() {
        if (keepaliveBusy) return;
        const ids = keepaliveTargets.filter((id) => typeof id === 'string' && id.length > 0 && id !== '(starting)');
        if (ids.length === 0) return;
        setKeepaliveBusy(true);
        setKeepaliveError(null);
        try {
          const result = await api('/keepalive', {
            method: 'POST',
            json: {
              action: 'start',
              sessionIds: ids,
              durationMs: keepaliveDuration,
              intervalMs: keepaliveInterval,
              parentSessionId: dshSessionId,
            },
          });
          if (Array.isArray(result.errors) && result.errors.length > 0) {
            setKeepaliveError(result.errors.map((item) => `${item.sessionId}: ${item.error}`).join('\n'));
          } else {
            setKeepalivePanel(null);
          }
          state.refresh();
        } catch (error) {
          setKeepaliveError(String(error && error.message ? error.message : error));
        } finally {
          setKeepaliveBusy(false);
        }
      }

      async function stopKeepaliveOne(sessionId) {
        if (keepaliveBusy) return;
        setKeepaliveBusy(true);
        setKeepaliveError(null);
        try {
          await api('/keepalive', {
            method: 'POST',
            json: { action: 'stop', sessionIds: [sessionId] },
          });
          state.refresh();
        } catch (error) {
          setKeepaliveError(String(error && error.message ? error.message : error));
        } finally {
          setKeepaliveBusy(false);
        }
      }

      async function stopAllKeepalive() {
        if (keepaliveBusy) return;
        const ids = activeKeepalives.map((item) => item.sessionId);
        if (ids.length === 0) return;
        setKeepaliveBusy(true);
        setKeepaliveError(null);
        try {
          await api('/keepalive', {
            method: 'POST',
            json: { action: 'stop', sessionIds: ids },
          });
          setKeepalivePanel(null);
          state.refresh();
        } catch (error) {
          setKeepaliveError(String(error && error.message ? error.message : error));
        } finally {
          setKeepaliveBusy(false);
        }
      }

      function openTool(tool, backTo) {
        setDetail({ kind: 'tool', tool, ...(typeof backTo === 'string' ? { backTo } : {}) });
      }

      function openSubagent(agentId) {
        setDetail({ kind: 'subagent', id: agentId });
      }

      function openQuotaPanel(tab, event) {
        setKeepalivePanel(null);
        const width = 330;
        const height = 360;
        const rect = event?.currentTarget?.getBoundingClientRect?.();
        const x = rect === undefined
          ? Math.max(12, window.innerWidth - width - 16)
          : Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width));
        const y = rect === undefined
          ? 72
          : Math.max(12, Math.min(window.innerHeight - height - 12, rect.bottom + 10));
        setQuotaPanel((current) => (current?.tab === tab ? null : { tab, x, y }));
      }

      function beginDetailSplit(event) {
        event.preventDefault();
        if (detailRef.current === null) return;
        const move = (moveEvent) => {
          const rect = detailRef.current?.getBoundingClientRect();
          if (rect === undefined || rect.width <= 0) return;
          const ratio = (rect.right - moveEvent.clientX) / rect.width;
          setDetailSplit(Math.min(0.68, Math.max(0.28, ratio)));
        };
        const stop = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', stop);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
      }

      async function runAction(kind) {
        if (pendingAction !== kind) {
          setPendingAction(kind);
          setActionState(null);
          return;
        }
        setPendingAction(null);
        setActionState({ pending: true });
        try {
          if (kind === 'session') {
            await api(`/sessions/${encodeURIComponent(session.key)}`, { method: 'DELETE' });
            setSelectedSession(undefined);
            setSelectedRunId(undefined);
          } else if (kind === 'all') {
            await api('/runs?scope=all', { method: 'DELETE' });
          } else {
            await api('/runs', { method: 'DELETE' });
          }
          setActionState({ ok: true });
          state.refresh();
        } catch (error) {
          setActionState({ error: String(error && error.message ? error.message : error) });
        }
      }

      function back() {
        try {
          /**
           * `null` 才是 DSH 约定“对话占据主栏”的状态。传字符串 `'conversation'`
           * 虽然能渲染出对话，但 `activePanelId !== null` 会让右侧边栏（及其
           * 快捷键 `sidebar.right.toggle`）以为当前没有会话在屏幕上，导致按钮
           * 点一下消失、面板不出现，直到切到别的会话才恢复。
           */
          layoutService()?.selectPanel?.(null);
        } catch {
          /* layout is optional */
        }
      }

      function beginSplit(event) {
        event.preventDefault();
        draggingRef.current = true;
        const move = (moveEvent) => {
          if (!draggingRef.current || gridRef.current === null) return;
          const rect = gridRef.current.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.min(0.72, Math.max(0.28, (moveEvent.clientX - rect.left) / rect.width));
          setSplit(ratio);
        };
        const stop = () => {
          draggingRef.current = false;
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', stop);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
      }

      const TABS = [
        ['all', L('All', '全部')],
        ['running', L('Running', '进行中')],
        ['completed', L('Completed', '已完成')],
        ['failed', L('Failed / stopped', '失败 / 停止')],
      ];

      return h(
        'div',
        { className: 'ksub-page ksub-chat' },
        h(
          'header',
          { className: 'ksub-chat-head' },
          h(
            'div',
            { className: 'ksub-chat-head-left' },
            h('button', { type: 'button', className: 'ksub-button', onClick: back }, L('← Back to conversation', '← 返回对话')),
            h('div', { className: 'ksub-chat-title' }, L('Kimi subagent', 'Kimi 子代理')),
          ),
          h('span', { className: 'ksub-chat-spacer' }),
          h(
            'div',
            { className: 'ksub-chat-head-actions' },
            h(UsageMeters, {
              quota: quotaState.data,
              error: quotaState.error,
              loading: quotaState.status === 'loading',
              tokPerSec,
              onOpen: openQuotaPanel,
              activeTab: quotaPanel?.tab,
            }),
            state.error ? h('span', { className: 'ksub-warn' }, state.error) : null,
            h('button', { type: 'button', className: 'ksub-button', onClick: state.refresh }, L('Refresh', '刷新')),
            h(
              'button',
              {
                type: 'button',
                className: 'ksub-button',
                onClick: () => {
                  setManaging((value) => !value);
                  setActionState(null);
                  setPendingAction(null);
                },
              },
              L('Manage', '管理'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: `ksub-button ksub-keepalive-trigger${activeKeepalives.length > 0 ? ' is-active' : ''}`,
                onClick: openKeepalivePanel,
                'aria-expanded': keepalivePanel !== null ? 'true' : 'false',
                title: activeKeepalives.length > 0
                  ? L(`${activeKeepalives.length} session(s) kept warm`, `${activeKeepalives.length} 个会话保活中`)
                  : L('Session keep-alive is off', '会话保活未开启'),
              },
              h('span', { className: keepaliveDotClass }),
              L('Keep alive', '会话保活'),
              activeKeepalives.length > 1
                ? h('span', { className: 'ksub-keepalive-trigger-count' }, activeKeepalives.length)
                : null,
            ),
          ),
        ),
        managing
          ? h(
              'div',
              { className: 'ksub-manage-row' },
              h(
                'button',
                { type: 'button', className: 'ksub-button', onClick: () => void runAction('finished') },
                pendingAction === 'finished' ? L('Click again to confirm', '再点一次确认') : L('Clear finished records', '清理已结束记录'),
              ),
              h(
                'button',
                { type: 'button', className: 'ksub-button', onClick: () => void runAction('all') },
                pendingAction === 'all' ? L('Click again to confirm', '再点一次确认') : L('Clear all records (delete file)', '清空全部记录（删除落盘文件）'),
              ),
              session !== undefined && session.key !== '(starting)'
                ? h(
                    'button',
                    { type: 'button', className: 'ksub-button ksub-button-danger', onClick: () => void runAction('session') },
                    pendingAction === 'session' ? L('Click again to confirm', '再点一次确认') : L('Delete this session (Kimi local history)', '删除当前会话（Kimi 本地历史）'),
                  )
                : null,
              actionState && actionState.error ? h('span', { className: 'ksub-warn' }, actionState.error) : null,
              actionState && actionState.ok ? h('span', { className: 'ksub-ok' }, L('Done.', '已执行。')) : null,
              actionState && actionState.pending ? h('span', { className: 'ksub-muted' }, L('Working…', '执行中…')) : null,
            )
          : null,
        h(
          'section',
          { className: 'ksub-session-panel' },
          h(
            'div',
            { className: 'ksub-session-panel-head' },
            h(
              'div',
              { className: 'ksub-session-panel-title' },
              h('span', null, L('Kimi sessions', 'Kimi 会话')),
              h('span', { className: 'ksub-muted' }, `${counts.all} ${L('sessions', '个')} · ${counts.running} ${L('running', '运行中')}`),
            ),
            h(
              'div',
              { className: 'ksub-session-tabs' },
              ...TABS.map(([value, label]) => h(
                'button',
                {
                  key: value,
                  type: 'button',
                  className: `ksub-tab${filter === value ? ' is-active' : ''}`,
                  onClick: () => {
                    setFilter(value);
                    setSelectedSession(undefined);
                    setSelectedRunId(undefined);
                  },
                },
                `${label} (${counts[value]})`,
              )),
            ),
          ),
          sessions.length === 0
            ? h(
                'div',
                { className: 'ksub-session-empty' },
                visibleRuns.length === 0
                  ? (dshSessionId === undefined
                    ? L('No Kimi sessions yet.', '还没有 Kimi 会话。')
                    : L('No Kimi runs in this conversation yet.', '当前会话还没有 Kimi 运行。'))
                  : L('No sessions match this filter.', '当前筛选下没有会话。'),
              )
            : h(
                'div',
                { className: 'ksub-session-grid' },
                ...sessions.map((item) => {
                  const latest = item.latest;
                  const prompt = String(latest.prompt || '').replace(/\s+/g, ' ').trim();
                  const title = (latest.label && latest.label.trim()) || (prompt.length > 0 ? prompt.slice(0, 24) : L('Kimi session', 'Kimi 会话'));
                  return h(
                    'button',
                    {
                      key: item.key,
                      type: 'button',
                      className: `ksub-session-card${session?.key === item.key ? ' is-active' : ''}`,
                      onClick: () => {
                        setSelectedSession(item.key);
                        setSelectedRunId(undefined);
                      },
                      title: item.key,
                    },
                    h(
                      'div',
                      { className: 'ksub-session-card-head' },
                      h('span', { className: statusClass(latest.status) }),
                      h('span', { className: 'ksub-session-card-title' }, title),
                      keepaliveBySession.get(item.key)?.status === 'active'
                        ? h('span', { className: 'ksub-keepalive-pill', title: L('Session cache is kept warm', '会话缓存保活中') }, L('warm', '保温'))
                        : null,
                      h('span', { className: 'ksub-session-card-count' }, `${item.runs.length} ${L('runs', '次')}`),
                    ),
                    h('div', { className: 'ksub-session-card-prompt' }, prompt || L('(no prompt)', '（无提示词）')),
                    h(
                      'div',
                      { className: 'ksub-session-card-meta' },
                      h('span', null, latest.model || L('Kimi default', 'Kimi 默认')),
                      latest.thinking ? h('span', null, `· ${latest.thinking}`) : null,
                      h('span', null, `${statusLabel(latest.status)}`),
                      latest.startedAt ? h('span', null, formatDuration(latest, now)) : null,
                    ),
                  );
                }),
              ),
        ),
        h(
          'div',
          {
            className: 'ksub-chat-grid',
            ref: gridRef,
            style: { gridTemplateColumns: `${split}fr 8px ${1 - split}fr` },
          },
          h(
            'section',
            { className: 'ksub-chat-left' },
            h(
              'div',
              { className: 'ksub-chat-scroll' },
              !visibleRuns.length && state.status === 'loading'
                ? h('div', { className: 'ksub-empty' }, L('Loading Kimi runs…', '正在加载 Kimi 运行…'))
                : null,
              !visibleRuns.length && state.status !== 'loading'
                ? h('div', { className: 'ksub-empty' }, dshSessionId === undefined
                  ? L('No Kimi runs yet. Call subagent_kimi to start one.', '还没有 Kimi 运行。调用 subagent_kimi 开始一次。')
                  : L('No Kimi runs in this conversation yet.', '当前会话还没有 Kimi 运行。'))
                : null,
              visibleRuns.length > 0 && session === undefined
                ? h('div', { className: 'ksub-empty' }, L('No session selected.', '没有选中的会话。'))
                : null,
              ...runsAsc.map((run) => h(
                'button',
                {
                  key: run.id,
                  type: 'button',
                  className: `ksub-user-bubble${active?.id === run.id ? ' is-active' : ''}`,
                  onClick: () => setSelectedRunId(run.id),
                },
                h(
                  'div',
                  { className: 'ksub-user-meta' },
                  h('span', null, L('You', '你')),
                  h('span', { className: 'ksub-muted' }, formatTime(run.startedAt)),
                  h('span', { className: statusClass(run.status) }),
                ),
                h('div', { className: 'ksub-user-text' }, run.prompt || L('(no prompt)', '（无提示词）')),
              )),
            ),
            h(
              'form',
              { className: 'ksub-composer', onSubmit: send },
              h('textarea', {
                className: 'ksub-input ksub-textarea',
                value: draft,
                rows: 3,
                placeholder: session === undefined
                  ? L('Start a Kimi session from the main conversation first.', '先在主会话调用 subagent_kimi 建立 Kimi 会话。')
                  : L('Continue this Kimi session… (Ctrl+Enter to send)', '继续这个 Kimi 会话…（Ctrl+Enter 发送）'),
                disabled: !canSend,
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    void send();
                  }
                },
              }),
              h(
                'div',
                { className: 'ksub-composer-row' },
                  h(
                    'label',
                    { className: 'ksub-composer-permission', title: L('Approval policy for this message', '本条消息的授权策略') },
                    h('span', { className: 'ksub-permission-label' }, L('Approval', '授权')),
                    h(
                      'select',
                      {
                        className: 'ksub-input ksub-permission-select',
                        value: permissionMode,
                        disabled: session === undefined || sending,
                        'aria-label': L('Approval policy', '授权策略'),
                        onChange: (event) => setPermissionMode(event.target.value),
                      },
                      h('option', { value: 'ask' }, L('Ask', '询问')),
                      h('option', { value: 'allow' }, L('Allow', '允许')),
                      h('option', { value: 'reject' }, L('Reject', '拒绝')),
                    ),
                    session === undefined ? h('span', { className: 'ksub-note' }, L('No session yet.', '还没有会话。')) : null,
                  ),
                h('button', { type: 'submit', className: 'ksub-button ksub-button-primary', disabled: !canSend || draft.trim().length === 0 }, sending ? L('Sending…', '发送中…') : L('Send', '发送')),
              ),
              sendError !== null ? h('div', { className: 'ksub-warn' }, sendError) : null,
            ),
          ),
          h('div', {
            className: 'ksub-splitter',
            role: 'separator',
            'aria-orientation': 'vertical',
            title: L('Drag to resize', '拖动调整宽度'),
            onPointerDown: beginSplit,
            onDoubleClick: () => setSplit(0.46),
          }),
          h(
            'section',
            { className: `ksub-chat-right${panelDetail ? ' is-split' : ''}`, ref: detailRef },
            h(
              'div',
              { className: 'ksub-trace-pane' },
              h(AgentTrace, {
                run: viewRun,
                subagents,
                now,
                streaming,
                onToolOpen: openTool,
                onSubagentOpen: openSubagent,
                onStop: streaming ? stopRun : undefined,
                stopping,
                stopError,
              }),
            ),
            panelDetail
              ? h('div', {
                  className: 'ksub-detail-splitter',
                  role: 'separator',
                  'aria-orientation': 'vertical',
                  title: L('Drag to resize records', '拖动调整记录面板宽度'),
                  onPointerDown: beginDetailSplit,
                  onDoubleClick: () => setDetailSplit(0.46),
                })
              : null,
            panelDetail
              ? h(
                  'div',
                  { className: 'ksub-detail-pane-wrap', style: { flexBasis: `${detailSplit * 100}%` } },
                  h(DetailPanel, {
                    detail: panelDetail,
                    run: viewRun,
                    subagents,
                    now,
                    streaming,
                    onClose: () => setDetail(null),
                    onSelectSubagent: openSubagent,
                    onToolOpen: openTool,
                  }),
                )
              : null,
          ),
        ),
        quotaPanel
          ? h(QuotaPopover, {
              quota: quotaState.data,
              tab: quotaPanel.tab,
              x: quotaPanel.x,
              y: quotaPanel.y,
              onClose: () => setQuotaPanel(null),
              onTab: (tab) => setQuotaPanel((current) => (current === null ? current : { ...current, tab })),
            })
          : null,
        keepalivePanel
          ? h(KeepalivePopover, {
              allSessions: keepaliveSessions,
              selectedSessionKey: session?.key,
              keepaliveBySession,
              durationMs: keepaliveDuration,
              intervalMs: keepaliveInterval,
              targets: keepaliveTargets,
              onDuration: changeKeepaliveDuration,
              onInterval: setKeepaliveInterval,
              onToggleTarget: toggleKeepaliveTarget,
              onSelectAll: () => setKeepaliveTargets(
                keepaliveSessions.filter((item) => item.key !== '(starting)').map((item) => item.key),
              ),
              onClearTargets: () => setKeepaliveTargets([]),
              onStart: startKeepalive,
              onStopOne: stopKeepaliveOne,
              onStopAll: stopAllKeepalive,
              busy: keepaliveBusy,
              error: keepaliveError,
              onClose: () => setKeepalivePanel(null),
              x: keepalivePanel.x,
              y: keepalivePanel.y,
            })
          : null,
      );
    }

    /* ------------------------------------------------------------------ */
    /* settings page                                                      */
    /* ------------------------------------------------------------------ */

    const MODE_OPTIONS = [
      ['plan', L('Plan — read-only', 'plan · 只读规划')],
      ['default', L('Default — ask on tools', 'default · 工具前询问')],
      ['auto', L('Auto — Kimi approves safe ops', 'auto · 自动批准安全操作')],
      ['yolo', L('YOLO — approve everything', 'yolo · 全部批准')],
    ];
    const PERMISSION_OPTIONS = [
      ['ask', L('Ask me — DSH approval card', '询问我 · 弹出 DSH 审批卡片')],
      ['reject', L('Reject — fail closed', '拒绝 · 默认拒绝')],
      ['allow', L('Allow — auto-approve', '允许 · 自动批准')],
    ];
    const THINKING_OPTIONS = [
      ['', L('Kimi default', 'Kimi 默认')],
      ['low', L('low', '低（low）')],
      ['high', L('high', '高（high）')],
      ['max', L('max', '最高（max）')],
    ];
    const MODEL_OPTIONS = [
      ['', L('Kimi default model', 'Kimi 默认模型')],
      ['kimi-code/kimi-for-coding', 'kimi-code/kimi-for-coding'],
      ['kimi-code/kimi-for-coding-highspeed', 'kimi-code/kimi-for-coding-highspeed'],
      ['kimi-code/k3', 'kimi-code/k3'],
      ['kimi-code/k3-256k', 'kimi-code/k3-256k'],
      ['kimi-code/k3.1-pro', 'kimi-code/k3.1-pro'],
      ['kimi-code/k3.1-pro-highspeed', 'kimi-code/k3.1-pro-highspeed'],
    ];

    /** 当前已保存的值不在选项列表里时补一项，避免下拉选中一个“看不见”的值。 */
    function withCurrentOption(options, current) {
      if (typeof current !== 'string' || current.length === 0) return options;
      if (options.some(([value]) => value === current)) return options;
      return [...options, [current, `${current} · ${L('current saved value', '当前保存值')}`]];
    }

    function readDraft(snapshot) {
      const value = (snapshot && snapshot.value) || {};
      return {
        model: typeof value.model === 'string' ? value.model : '',
        thinking: typeof value.thinking === 'string' ? value.thinking : '',
        mode: typeof value.mode === 'string' ? value.mode : 'plan',
        permissionMode: typeof value.permissionMode === 'string' ? value.permissionMode : 'reject',
        permissionTimeoutMs: typeof value.permissionTimeoutMs === 'number' ? value.permissionTimeoutMs : 180000,
        reportToolActivity: value.reportToolActivity === true,
        clientFs: value.clientFs !== false,
      };
    }

    function Field({ label, hint, children }) {
      return h(
        'label',
        { className: 'ksub-field' },
        h('span', { className: 'ksub-field-label' }, label),
        children,
        hint ? h('span', { className: 'ksub-note' }, hint) : null,
      );
    }

    function Select({ value, onChange, options, disabled }) {
      return h(
        'select',
        { className: 'ksub-input', value, disabled, onChange: (event) => onChange(event.target.value) },
        ...options.map(([optionValue, optionLabel]) => h('option', { key: optionValue, value: optionValue }, optionLabel)),
      );
    }

    function Toggle({ checked, onChange, label, disabled }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          className: `ksub-switch${checked ? ' ksub-switch-on' : ''}`,
          disabled,
          onClick: () => onChange(!checked),
        },
        h('span', { className: 'ksub-switch-knob' }),
      );
    }

    function SettingsPage() {
      useLocale();
      const servicesVersion = useHostServices();
      const [snapshot, setSnapshot] = useState({ status: 'loading' });
      const [draft, setDraft] = useState(null);
      const [saveState, setSaveState] = useState(null);
      const formRef = useRef(null);
      // Kimi configOptions 驱动的选项表（模型/思考/权限档）；null = 用内置备选常量。
      const [kimiChoices, setKimiChoices] = useState(null);
      const [kimiChoicesState, setKimiChoicesState] = useState('loading');

      useEffect(() => {
        let alive = true;
        api('/models')
          .then((payload) => {
            if (!alive) return;
            if (payload && payload.ok === true && payload.choices && Array.isArray(payload.choices.model)) {
              setKimiChoices(payload.choices);
              setKimiChoicesState('ready');
            } else {
              setKimiChoicesState('error');
            }
          })
          .catch(() => {
            if (alive) setKimiChoicesState('error');
          });
        return () => {
          alive = false;
        };
      }, []);

      useEffect(() => {
        const configForms = hostRef.configForms;
        if (!configForms || typeof configForms.get !== 'function') return undefined;
        const form = configForms.get(ENTRY_ID);
        formRef.current = form;
        const update = () => {
          const next = form.getSnapshot();
          setSnapshot(next);
          setDraft((current) => current ?? readDraft(next));
        };
        update();
        return form.subscribe(update);
      }, [servicesVersion]);

      const writable = snapshot.writable !== false;
      const current = draft ?? readDraft(snapshot);
      // 数据驱动的选项：Kimi configOptions 优先，拉取失败/加载中回退内置常量。
      const modelOptions = useMemo(() => {
        const base = kimiChoices === null
          ? MODEL_OPTIONS
          : [['', L('Kimi default model', 'Kimi 默认模型')], ...kimiChoices.model.map((option) => [option.value, option.label || option.value])];
        return withCurrentOption(base, current.model);
      }, [kimiChoices, current.model]);
      const thinkingOptions = useMemo(() => {
        const base = kimiChoices === null
          ? THINKING_OPTIONS
          : [['', L('Kimi default', 'Kimi 默认')], ...kimiChoices.thinking.map((option) => [option.value, option.label || option.value])];
        return withCurrentOption(base, current.thinking);
      }, [kimiChoices, current.thinking]);
      const modeOptions = useMemo(() => {
        const base = kimiChoices === null
          ? MODE_OPTIONS
          : kimiChoices.mode.map((option) => [option.value, option.label || option.value]);
        return withCurrentOption(base, current.mode);
      }, [kimiChoices, current.mode]);

      function modelListHint() {
        if (kimiChoicesState === 'ready') {
          return L('List comes from the Kimi session/new configOptions.', '列表来自 Kimi session/new 的 configOptions。留空使用 Kimi 自己的 default_model。');
        }
        if (kimiChoicesState === 'error') {
          return L('Could not fetch Kimi configOptions; showing the built-in fallback list.', '拉取 Kimi configOptions 失败，显示内置备选列表。');
        }
        return L('Fetching the list from Kimi…', '正在从 Kimi 拉取列表…');
      }
      const update = (key, next) => {
        setDraft((previous) => ({ ...(previous ?? readDraft(snapshot)), [key]: next }));
        setSaveState(null);
      };

      async function save() {
        const form = formRef.current;
        if (!form) return;
        const base = readDraft(snapshot);
        const ops = [];
        for (const key of ['model', 'thinking']) {
          if (current[key] === base[key]) continue;
          ops.push(current[key] === '' ? { op: 'unset', path: [key] } : { op: 'set', path: [key], value: current[key] });
        }
        for (const key of ['mode', 'permissionMode', 'permissionTimeoutMs', 'reportToolActivity', 'clientFs']) {
          if (current[key] === base[key]) continue;
          ops.push({ op: 'set', path: [key], value: current[key] });
        }
        if (!Number.isFinite(Number(current.permissionTimeoutMs)) || Number(current.permissionTimeoutMs) < 0) {
          setSaveState({ error: L('Approval timeout must be zero or a positive number.', '审批超时必须是 0 或正数。') });
          return;
        }
        if (!ops.length) {
          setSaveState({ ok: true, message: L('Nothing changed.', '没有变化。') });
          return;
        }
        setSaveState({ pending: true });
        try {
          const saved = await form.mutate(ops);
          setSaveState(
            saved
              ? { ok: true, message: L('Saved. Applies to the next delegation.', '已保存；下一次委派生效。') }
              : { error: L('The Host refused the write; the draft is kept.', 'Host 拒绝了写入；草稿已保留。') },
          );
        } catch (error) {
          setSaveState({ error: String(error && error.message ? error.message : error) });
        }
      }

      if (!hostRef.configForms) {
        return h('div', { className: 'ksub-page' }, h('div', { className: 'ksub-empty' }, L('The settings service is unavailable in this client.', '当前客户端没有设置服务。')));
      }

      return h(
        'div',
        { className: 'ksub-page ksub-settings' },
        h('h1', { className: 'ksub-title' }, L('Kimi subagent', 'Kimi 子代理')),
        h('p', { className: 'ksub-note' }, L(
          'Stored on the profile entry `subagent-kimi`; saving applies to the next delegation without restarting the provider.',
          '保存在 profile 的 `subagent-kimi` 配置行；保存后下一次委派生效，无需重启 provider。',
        )),
        !writable ? h('div', { className: 'ksub-warn' }, L('This configuration is read-only in this deployment.', '该配置在当前部署中只读。')) : null,
        h(
          'div',
          { className: 'ksub-form' },
          h(
            Field,
            { label: L('Default model', '默认模型'), hint: modelListHint() },
            h(Select, { value: current.model, onChange: (next) => update('model', next), options: modelOptions, disabled: !writable }),
          ),
          h(Field, { label: L('Thinking effort', '思考强度') }, h(Select, { value: current.thinking, onChange: (next) => update('thinking', next), options: thinkingOptions, disabled: !writable })),
          h(
            Field,
            { label: L('Permission mode', '权限档'), hint: L('Kimi-side tool permission ladder.', 'Kimi 侧的工具权限档。') },
            h(Select, { value: current.mode, onChange: (next) => update('mode', next), options: modeOptions, disabled: !writable }),
          ),
          h(
            Field,
            { label: L('Approval requests', '授权询问'), hint: L('How Kimi’s request_permission is answered.', '决定 Kimi 的 request_permission 如何应答。') },
            h(Select, { value: current.permissionMode, onChange: (next) => update('permissionMode', next), options: PERMISSION_OPTIONS, disabled: !writable }),
          ),
          h(
            Field,
            { label: L('Approval timeout (ms)', '审批超时（毫秒）'), hint: L('0 waits indefinitely.', '0 表示一直等待。') },
            h('input', {
              className: 'ksub-input',
              type: 'number',
              min: 0,
              step: 1000,
              value: current.permissionTimeoutMs,
              disabled: !writable,
              onChange: (event) => update('permissionTimeoutMs', Number(event.target.value)),
            }),
          ),
          h(
            'div',
            { className: 'ksub-memory-note' },
            h('div', { className: 'ksub-memory-note-title' }, L('Session memory is chosen per delegation', '会话记忆由每次委派决定')),
            h('p', { className: 'ksub-note' }, L(
              'The model reviews `kimi_sessions` — every session with a work summary — and passes the chosen session id to `subagent_kimi`; omitting `session` starts a new one. There is no global memory policy to configure here.',
              '模型会先调用 `kimi_sessions` 查看所有会话及工作概述，再把选中的会话 id 传给 `subagent_kimi`；不传 `session` 则新建会话。这里不再需要全局“会话记忆”策略。',
            )),
          ),
          h(
            Field,
            { label: L('Report tool activity', '上报工具活动'), hint: L('Adds a tool/usage summary to the completion notice.', '在完成通知里附带工具/用量摘要。') },
            h(Toggle, { checked: current.reportToolActivity, onChange: (next) => update('reportToolActivity', next), label: L('Report tool activity', '上报工具活动'), disabled: !writable }),
          ),
          h(
            Field,
            { label: L('Route file I/O through DSH', '文件 I/O 回环到 DSH'), hint: L('Kimi fs/read_text_file and fs/write_text_file are executed host-side.', 'Kimi 的文件读写由 Host 侧执行。') },
            h(Toggle, { checked: current.clientFs, onChange: (next) => update('clientFs', next), label: L('Route file I/O through DSH', '文件 I/O 回环到 DSH'), disabled: !writable }),
          ),
        ),
        h(
          'div',
          { className: 'ksub-form-footer' },
          h('button', { type: 'button', className: 'ksub-button ksub-button-primary', disabled: !writable || (saveState && saveState.pending), onClick: save }, L('Save', '保存')),
          saveState && saveState.ok ? h('span', { className: 'ksub-ok' }, saveState.message) : null,
          saveState && saveState.error ? h('span', { className: 'ksub-warn' }, saveState.error) : null,
          saveState && saveState.pending ? h('span', { className: 'ksub-muted' }, L('Saving…', '正在保存…')) : null,
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* header action / panel icon                                         */
    /* ------------------------------------------------------------------ */

    const HEADER_STYLE = {
      border: '0',
      outline: 'none',
      background: 'transparent',
      boxShadow: 'none',
      padding: '3px 2px',
      minHeight: '28px',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      fontSize: '12px',
      lineHeight: '18px',
      fontWeight: '500',
      cursor: 'pointer',
      color: 'var(--dsw-alias-label-tertiary)',
      borderRadius: '6px',
      appearance: 'none',
    };

    function ChatGlyph({ size = 16 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, className: 'ksub-glyph' },
        h('path', {
          d: 'M4 5.5h16v10.5H9l-5 3.5V5.5Z',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
        }),
      );
    }

    /** 每次点击时现取服务，避免 apply 早期快照为 null。 */
    function layoutService() {
      return hostRef.layout ?? hostRef.ctx?.get?.('layout') ?? null;
    }

    function openPanel() {
      try {
        layoutService()?.selectPanel?.(PANEL_KEY);
      } catch {
        /* the layout service is optional */
      }
    }

    function HeaderAction({ session }) {
      useLocale();
      const sessionId = typeof session?.sessionId === 'string' && session.sessionId.length > 0
        ? session.sessionId
        : typeof session?.id === 'string' && session.id.length > 0
          ? session.id
          : undefined;
      useEffect(() => {
        setActiveDshSessionId(sessionId);
      }, [sessionId]);
      const [running, setRunning] = useState(0);
      useEffect(() => {
        let alive = true;
        let timer;
        const tick = async () => {
          try {
            const payload = await api('/runs');
            if (!alive) return;
            setRunning((payload.runs || []).filter((run) => (
              (run.status === 'running' || run.status === 'starting')
              && (sessionId === undefined || run.parentSessionId === sessionId)
            )).length);
          } catch {
            if (alive) setRunning(0);
          } finally {
            if (alive) timer = setTimeout(tick, 5000);
          }
        };
        tick();
        return () => {
          alive = false;
          clearTimeout(timer);
        };
      }, [sessionId]);
      return h(
        'button',
        {
          type: 'button',
          className: 'ksub-header',
          style: HEADER_STYLE,
          title: L('Kimi subagent runs', 'Kimi 子代理运行'),
          onClick: openPanel,
          onMouseEnter: (event) => {
            event.currentTarget.style.color = 'var(--dsw-alias-label-primary)';
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.color = 'var(--dsw-alias-label-tertiary)';
          },
        },
        h('span', { className: 'ksub-header-label' }, L('Kimi subagent', 'Kimi 子代理')),
        running > 0 ? h('span', { className: 'ksub-header-count' }, String(running)) : null,
      );
    }

    function PanelIcon({ size = 18, active }) {
      return h(
        'span',
        { className: `ksub-panel-icon${active ? ' ksub-panel-icon-active' : ''}` },
        h(ChatGlyph, { size }),
      );
    }

    /* ------------------------------------------------------------------ */
    /* styles                                                             */
    /* ------------------------------------------------------------------ */

    const CSS = `
.ksub-page { position:relative; display:flex; flex-direction:column; gap:14px; padding:20px 24px 24px; color:var(--dsw-alias-label-primary); }
.ksub-chat { box-sizing:border-box; height:100%; min-height:0; gap:10px; padding:12px 16px 14px; }
.ksub-chat-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-height:32px; }
.ksub-chat-head-left, .ksub-chat-head-filters, .ksub-chat-head-actions { display:flex; align-items:center; gap:8px; min-width:0; }
.ksub-chat-head-actions { margin-left:auto; flex-wrap:wrap; justify-content:flex-end; }
.ksub-usage-bar { display:flex; align-items:center; gap:9px; min-height:26px; padding:3px 9px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; background:var(--dsw-alias-bg-layer-2); font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; max-width:100%; }
.ksub-meter { display:inline-flex; align-items:center; gap:4px; line-height:1; }
.ksub-meter-button { appearance:none; border:0; background:transparent; color:inherit; font:inherit; cursor:pointer; padding:2px 5px; margin:-2px -5px; border-radius:999px; }
.ksub-meter-button:hover { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.ksub-meter-button.is-active { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent); box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); }
.ksub-meter svg { flex:none; display:block; }
.ksub-meter-label { color:var(--dsw-alias-label-secondary); }
.ksub-meter-value { color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; font-weight:600; }
.ksub-speed { display:inline-flex; align-items:center; gap:4px; padding-left:9px; border-left:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; }
.ksub-speed svg { flex:none; color:var(--dsw-alias-label-secondary); }
.ksub-meter-empty { color:var(--dsw-alias-label-secondary); }
.ksub-quota-pop { --kq-violet:var(--color-violet-500,var(--dsw-alias-state-business-primary)); --kq-cyan:var(--color-teal-500,var(--dsw-alias-brand-primary)); position:fixed; z-index:200; width:min(330px,calc(100vw - 24px)); max-height:calc(100vh - 24px); box-sizing:border-box; overflow:auto; color:var(--dsw-alias-label-primary); border:1px solid color-mix(in srgb, var(--kq-violet) 30%, var(--dsw-alias-border-l2)); border-radius:16px; background:radial-gradient(circle at 8% 0%, color-mix(in srgb, var(--kq-violet) 17%, transparent), transparent 46%), linear-gradient(120deg, color-mix(in srgb, var(--kq-cyan) 7%, transparent), transparent 58%), var(--dsw-alias-bg-layer-1); box-shadow:0 18px 50px rgba(0,0,0,.38), 0 0 0 1px color-mix(in srgb, var(--kq-violet) 9%, transparent), 0 0 30px color-mix(in srgb, var(--kq-cyan) 8%, transparent); backdrop-filter:blur(16px); }
.ksub-quota-pop:after { content:""; position:absolute; left:0; right:0; bottom:0; height:2px; background:linear-gradient(90deg,var(--kq-violet),var(--kq-cyan),transparent 90%); opacity:.75; pointer-events:none; }
.ksub-quota-pop-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:12px 12px 8px; cursor:move; user-select:none; touch-action:none; }
.ksub-quota-pop-heading { display:flex; flex-direction:column; gap:2px; min-width:0; }
.ksub-quota-eyebrow { color:var(--kq-violet); letter-spacing:.18em; font-size:8.5px; font-weight:750; }
.ksub-quota-pop-heading strong { font-size:14px; letter-spacing:-.015em; }
.ksub-quota-close { appearance:none; flex:none; width:24px; height:24px; border:1px solid color-mix(in srgb, var(--kq-violet) 22%, var(--dsw-alias-border-l2)); border-radius:50%; background:color-mix(in srgb, var(--dsw-alias-bg-layer-1) 70%, transparent); color:var(--dsw-alias-label-secondary); cursor:pointer; display:grid; place-items:center; padding:0; }
.ksub-quota-close svg { display:block; }
.ksub-quota-close:hover { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--kq-violet) 55%, var(--dsw-alias-border-l2)); }
.ksub-quota-tabs { display:flex; gap:3px; margin:0 12px 9px; padding:3px; border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-bg-layer-2) 80%, transparent); border:1px solid color-mix(in srgb, var(--kq-violet) 12%, var(--dsw-alias-border-l1)); }
.ksub-quota-tab { appearance:none; flex:1 1 0; min-width:0; border:0; border-radius:999px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10.5px; padding:4px 6px; cursor:pointer; white-space:nowrap; }
.ksub-quota-tab:hover { color:var(--dsw-alias-label-primary); }
.ksub-quota-tab.is-active { color:var(--dsw-alias-label-primary); background:linear-gradient(120deg,color-mix(in srgb,var(--kq-violet) 30%, transparent),color-mix(in srgb,var(--kq-cyan) 20%, transparent)); box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--kq-violet) 28%, transparent); }
.ksub-quota-body { padding:0 12px 12px; }
.ksub-quota-hero { display:grid; grid-template-columns:64px minmax(70px,1fr) minmax(112px,128px); align-items:center; gap:9px; padding:2px 2px 9px; }
.ksub-quota-gauge { position:relative; flex:none; width:64px; height:64px; display:grid; place-items:center; }
.ksub-quota-gauge svg { grid-area:1/1; }
.ksub-quota-gauge strong { grid-area:1/1; color:var(--dsw-alias-label-primary); font-size:12.5px; font-variant-numeric:tabular-nums; }
.ksub-quota-hero-copy { display:flex; flex-direction:column; gap:1px; min-width:0; flex:1 1 auto; }
.ksub-quota-window { color:var(--dsw-alias-label-secondary); font-size:10.5px; }
.ksub-quota-value { font-size:22px; line-height:1.1; letter-spacing:-.03em; font-variant-numeric:tabular-nums; }
.ksub-quota-sub { color:var(--kq-cyan); font-size:10.5px; }
.ksub-quota-meta { display:flex; flex-direction:column; gap:5px; min-width:0; }
.ksub-quota-meta-box { display:flex; flex-direction:column; gap:2px; min-width:0; padding:6px 7px; border-radius:8px; border:1px solid color-mix(in srgb, var(--kq-violet) 14%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-bg-layer-1) 72%, transparent); }
.ksub-quota-meta-box span { color:var(--dsw-alias-label-secondary); font-size:8.5px; white-space:nowrap; }
.ksub-quota-meta-box b { color:var(--dsw-alias-label-primary); font-size:10px; font-weight:600; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ksub-quota-foot { margin-top:5px; padding-top:5px; border-top:1px solid color-mix(in srgb, var(--kq-violet) 10%, transparent); color:var(--dsw-alias-label-secondary); font-size:8.5px; text-align:right; }
.ksub-session-panel { flex:0 0 auto; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
.ksub-session-panel-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.ksub-session-panel-title { display:flex; align-items:baseline; gap:8px; font-size:13px; font-weight:600; }
.ksub-keepalive-trigger { display:inline-flex; align-items:center; gap:6px; height:28px; box-sizing:border-box; padding:0 11px; white-space:nowrap; }
.ksub-keepalive-trigger.is-active { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 42%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.ksub-keepalive-trigger .ksub-dot { width:7px; height:7px; }
.ksub-keepalive-trigger-count { min-width:16px; height:16px; display:inline-grid; place-items:center; padding:0 4px; box-sizing:border-box; border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); color:var(--dsw-alias-state-success-primary); font-size:9px; font-weight:700; }
.ksub-keepalive-pop { position:fixed; z-index:210; width:min(390px,calc(100vw - 24px)); max-height:calc(100vh - 24px); box-sizing:border-box; overflow:auto; color:var(--dsw-alias-label-primary); border:1px solid var(--dsw-alias-border-l2); border-radius:14px; background:linear-gradient(145deg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 5%, transparent), transparent 42%), var(--dsw-alias-bg-layer-1); box-shadow:0 18px 50px rgba(0,0,0,.36), 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); backdrop-filter:blur(16px); }
.ksub-keepalive-pop-head { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; padding:12px 14px 7px; }
.ksub-keepalive-pop-heading { display:flex; flex-direction:column; gap:2px; min-width:0; }
.ksub-keepalive-eyebrow { color:var(--dsw-alias-state-success-primary); letter-spacing:.16em; font-size:8.5px; font-weight:750; }
.ksub-keepalive-pop-heading strong { font-size:14px; letter-spacing:-.015em; }
.ksub-keepalive-close { appearance:none; flex:none; width:24px; height:24px; border:1px solid var(--dsw-alias-border-l2); border-radius:50%; background:color-mix(in srgb, var(--dsw-alias-bg-layer-1) 70%, transparent); color:var(--dsw-alias-label-secondary); cursor:pointer; display:grid; place-items:center; padding:0; }
.ksub-keepalive-close:hover { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-brand-primary); }
.ksub-keepalive-close svg { display:block; }
.ksub-keepalive-pop-body { display:flex; flex-direction:column; gap:9px; padding:0 14px 12px; }
.ksub-keepalive-summary { display:flex; align-items:center; gap:7px; min-width:0; padding:7px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); font-size:11px; }
.ksub-keepalive-summary-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-secondary); }
.ksub-keepalive-fields { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
.ksub-keepalive-field { display:flex; flex-direction:column; gap:4px; min-width:0; font-size:10.5px; color:var(--dsw-alias-label-secondary); }
.ksub-keepalive-field .ksub-input { width:100%; height:28px; box-sizing:border-box; padding:0 8px; font-size:11px; }
.ksub-keepalive-hint { color:var(--dsw-alias-label-secondary); font-size:10px; line-height:1.5; }
.ksub-keepalive-targets-head { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:11px; font-weight:600; }
.ksub-keepalive-target-actions { display:flex; align-items:center; gap:9px; }
.ksub-keepalive-link { appearance:none; border:0; background:transparent; color:var(--dsw-alias-brand-primary); font:inherit; font-size:10.5px; font-weight:500; padding:0; cursor:pointer; }
.ksub-keepalive-link:hover { text-decoration:underline; }
.ksub-keepalive-targets { display:flex; flex-direction:column; gap:4px; max-height:184px; overflow:auto; padding-right:2px; }
.ksub-keepalive-target { display:flex; align-items:center; gap:6px; min-width:0; padding:5px 6px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.ksub-keepalive-target.is-selected { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.ksub-keepalive-target.is-current { box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary); }
.ksub-keepalive-target-main { display:flex; align-items:center; gap:6px; min-width:0; flex:1 1 auto; cursor:pointer; }
.ksub-keepalive-target-main input { flex:none; accent-color:var(--dsw-alias-brand-primary); }
.ksub-keepalive-target-copy { display:flex; flex-direction:column; gap:1px; min-width:0; }
.ksub-keepalive-target-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; font-weight:600; }
.ksub-keepalive-target-meta { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-secondary); font-size:9.5px; }
.ksub-keepalive-target-active { appearance:none; flex:none; padding:2px 6px; border:1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, transparent); border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color:var(--dsw-alias-state-success-primary); font:inherit; font-size:9px; cursor:pointer; }
.ksub-keepalive-target-active:hover { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.ksub-keepalive-empty { padding:14px; text-align:center; color:var(--dsw-alias-label-secondary); font-size:11px; }
.ksub-keepalive-error { white-space:pre-wrap; font-size:10.5px; }
.ksub-keepalive-pop-foot { display:flex; align-items:center; justify-content:flex-end; gap:8px; padding-top:2px; }
.ksub-keepalive-pill { flex:none; padding:1px 5px; border-radius:999px; font-size:9px; line-height:1.4; color:var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent); border:1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent); }
.ksub-session-tabs { display:flex; align-items:center; gap:4px; background:var(--dsw-alias-bg-layer-2); padding:2px; border-radius:8px; }
.ksub-tab { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; padding:4px 9px; border-radius:6px; cursor:pointer; }
.ksub-tab:hover { color:var(--dsw-alias-label-primary); }
.ksub-tab.is-active { background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); box-shadow:0 0 0 1px var(--dsw-alias-border-l1); }
.ksub-session-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; grid-auto-rows:104px; max-height:216px; overflow-y:auto; padding-right:2px; }
.ksub-session-card { appearance:none; text-align:left; display:flex; flex-direction:column; gap:5px; min-width:0; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:10px; padding:8px 10px; cursor:pointer; overflow:hidden; }
.ksub-session-card:hover { border-color:var(--dsw-alias-border-l2); }
.ksub-session-card.is-active { border-color:var(--dsw-alias-brand-primary); }
.ksub-session-card-head { display:flex; align-items:center; gap:6px; min-width:0; }
.ksub-session-card-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; font-weight:600; }
.ksub-session-card-count { font-size:11px; color:var(--dsw-alias-label-secondary); flex:none; }
.ksub-session-card-prompt { font-size:11px; line-height:1.45; color:var(--dsw-alias-label-secondary); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; min-height:32px; }
.ksub-session-card-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:10px; color:var(--dsw-alias-label-secondary); }
.ksub-session-card-id { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:10px; color:var(--dsw-alias-label-secondary); opacity:.75; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ksub-session-empty { padding:18px; text-align:center; font-size:12px; color:var(--dsw-alias-label-secondary); }
.ksub-splitter { cursor:col-resize; border-radius:4px; background:var(--dsw-alias-border-l1); align-self:stretch; touch-action:none; }
.ksub-splitter:hover, .ksub-splitter:active { background:var(--dsw-alias-brand-primary); }
.ksub-chat-title { font-size:14px; font-weight:600; margin-right:4px; }
.ksub-chat-spacer { flex:1 1 auto; }
.ksub-session-select { width:auto; max-width:340px; }
.ksub-filter-select { width:auto; }
.ksub-manage-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.ksub-button-danger { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.ksub-button-danger:hover:not(:disabled) { border-color:var(--dsw-alias-state-error-primary); background:var(--dsw-alias-bg-layer-1); }
.ksub-chat-grid { flex:1 1 auto; min-height:0; display:grid; grid-template-columns:minmax(280px,0.92fr) minmax(320px,1.08fr); gap:12px; }
.ksub-chat-left, .ksub-chat-right { min-height:0; display:flex; flex-direction:column; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); overflow:hidden; }
.ksub-chat-right.is-split { flex-direction:row; }
.ksub-trace-pane { flex:1 1 0; min-width:0; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
.ksub-detail-pane-wrap { flex:0 0 auto; min-width:260px; max-width:70%; min-height:0; display:flex; overflow:hidden; }
.ksub-detail-splitter { flex:0 0 8px; cursor:col-resize; background:var(--dsw-alias-border-l1); border-radius:4px; touch-action:none; }
.ksub-detail-splitter:hover, .ksub-detail-splitter:active { background:var(--dsw-alias-brand-primary); }
.ksub-detail-pane { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; border-left:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-base); overflow:hidden; }
.ksub-detail-head { display:flex; align-items:center; gap:6px; height:42px; min-height:42px; box-sizing:border-box; padding:0 10px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); flex-wrap:nowrap; overflow:hidden; }
.ksub-detail-head > .ksub-muted { flex:none; white-space:nowrap; }
.ksub-detail-title { flex:1 1 0; min-width:40px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12.5px; line-height:1.25; }
.ksub-detail-kind { flex:none; max-width:64px; overflow:hidden; text-overflow:ellipsis; }
.ksub-detail-head .ksub-detail-close, .ksub-detail-head .ksub-detail-back { flex:none; height:28px; box-sizing:border-box; padding:0 10px; line-height:26px; }
.ksub-detail-head .ksub-detail-back { padding:0 8px; }
.ksub-detail-head .ksub-detail-select { flex:0 1 170px; width:auto; min-width:0; max-width:170px; height:28px; box-sizing:border-box; padding:0 24px 0 8px; font-size:11px; line-height:26px; }
.ksub-detail-body { flex:1 1 auto; min-height:0; overflow:auto; padding:10px; }
.ksub-detail-sections { display:flex; flex-direction:column; gap:12px; }
.ksub-detail-section { display:flex; flex-direction:column; gap:6px; }
.ksub-subagents { display:flex; flex-direction:column; gap:5px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); padding:8px; }
.ksub-subagents-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.ksub-subagent-card { appearance:none; text-align:left; display:flex; align-items:center; gap:6px; min-width:0; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); padding:6px 7px; cursor:pointer; font-size:11px; }
.ksub-subagent-card:hover { border-color:var(--dsw-alias-border-l2); }
.ksub-subagent-name { flex:none; font-weight:600; }
.ksub-subagent-desc { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--dsw-alias-label-secondary); }
.ksub-subagent-meta { flex:none; color:var(--dsw-alias-label-secondary); font-size:10px; }
.ksub-subagent-detail { display:flex; flex-direction:column; gap:8px; }
.ksub-subagent-summary { display:flex; flex-wrap:wrap; gap:7px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.ksub-subagent-summary > span:first-child { color:var(--dsw-alias-label-primary); font-weight:600; }
.ksub-subagent-prompt { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:5px 7px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.ksub-subagent-prompt summary { cursor:pointer; }
.ksub-subagent-prompt .ksub-pre { margin-top:6px; max-height:180px; }
.ksub-subagent-trace { display:flex; flex-direction:column; gap:6px; }
.ksub-chat-scroll { flex:1 1 auto; min-height:0; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:8px; }
.ksub-user-bubble { appearance:none; text-align:left; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:10px; padding:8px 10px; cursor:pointer; display:flex; flex-direction:column; gap:4px; }
.ksub-user-bubble:hover { border-color:var(--dsw-alias-border-l2); }
.ksub-user-bubble.is-active { border-color:var(--dsw-alias-brand-primary); }
.ksub-user-meta { display:flex; align-items:center; gap:8px; font-size:11px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.ksub-user-text { font-size:12px; line-height:1.55; white-space:pre-wrap; word-break:break-word; }
.ksub-composer { border-top:1px solid var(--dsw-alias-border-l1); padding:10px 12px; display:flex; flex-direction:column; gap:6px; background:var(--dsw-alias-bg-layer-1); }
.ksub-textarea { min-height:64px; max-height:180px; resize:vertical; font-family:inherit; line-height:1.5; }
.ksub-composer-row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.ksub-composer-permission { display:flex; align-items:center; gap:7px; flex:0 0 auto; white-space:nowrap; min-width:0; }
.ksub-composer-permission .ksub-note { white-space:nowrap; }
.ksub-permission-label { font-size:12px; color:var(--dsw-alias-label-secondary); flex:0 0 auto; white-space:nowrap; }
.ksub-input.ksub-permission-select {
  appearance:none;
  -webkit-appearance:none;
  width:auto;
  min-width:86px;
  padding:4px 25px 4px 11px;
  font-size:12px;
  line-height:18px;
  color:var(--dsw-alias-label-primary);
  background-color:var(--dsw-alias-bg-layer-2);
  border:1px solid var(--dsw-alias-border-l1);
  border-radius:999px;
  cursor:pointer;
  background-image:linear-gradient(45deg, transparent 50%, var(--dsw-alias-label-secondary) 50%), linear-gradient(135deg, var(--dsw-alias-label-secondary) 50%, transparent 50%);
  background-position:calc(100% - 14px) 50%, calc(100% - 9px) 50%;
  background-size:5px 5px, 5px 5px;
  background-repeat:no-repeat;
}
.ksub-input.ksub-permission-select:hover:not(:disabled) { border-color:var(--dsw-alias-border-l2); background-color:var(--dsw-alias-bg-base); }
.ksub-input.ksub-permission-select:focus { outline:none; border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); }
.ksub-input.ksub-permission-select:disabled { opacity:.55; cursor:default; }
.ksub-input.ksub-permission-select option { background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
.ksub-trace-inner { display:flex; flex-direction:column; min-height:0; height:100%; }
.ksub-trace-head { display:flex; align-items:center; gap:8px; padding:10px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); flex-wrap:wrap; }
.ksub-trace-title { font-size:13px; }
.ksub-trace-scroll { flex:1 1 auto; min-height:0; overflow:auto; padding:10px 12px 14px; display:flex; flex-direction:column; gap:6px; }
.ksub-tools { display:flex; flex-direction:column; gap:2px; }
.ksub-trace-gap { margin-top:10px; }
.ksub-agent-bubble { font-size:12px; line-height:1.6; white-space:pre-wrap; word-break:break-word; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-base); border-radius:10px; padding:10px 12px; }
.ksub-markdown { white-space:normal; }
.ksub-markdown p { margin:0 0 8px; }
.ksub-markdown p:last-child { margin-bottom:0; }
.ksub-markdown h1, .ksub-markdown h2, .ksub-markdown h3, .ksub-markdown h4, .ksub-markdown h5, .ksub-markdown h6 { margin:8px 0 5px; line-height:1.35; font-weight:600; }
.ksub-markdown h1 { font-size:17px; }
.ksub-markdown h2 { font-size:15px; }
.ksub-markdown h3 { font-size:13.5px; }
.ksub-markdown h4, .ksub-markdown h5, .ksub-markdown h6 { font-size:12.5px; }
.ksub-markdown h1:first-child, .ksub-markdown h2:first-child, .ksub-markdown h3:first-child { margin-top:0; }
.ksub-markdown ul, .ksub-markdown ol { margin:0 0 8px; padding-left:20px; }
.ksub-markdown li { margin:2px 0; }
.ksub-markdown blockquote { margin:0 0 8px; padding:2px 0 2px 10px; border-left:3px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); }
.ksub-markdown blockquote p { margin:0; }
.ksub-markdown code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; padding:1px 4px; border-radius:4px; background:var(--dsw-alias-bg-layer-2); }
.ksub-markdown .ksub-md-pre { margin:0 0 8px; padding:8px 10px; overflow:auto; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); }
.ksub-markdown .ksub-md-pre code { padding:0; background:transparent; }
.ksub-markdown a { color:var(--dsw-alias-brand-primary); text-decoration:underline; }
.ksub-markdown hr { margin:10px 0; border:0; border-top:1px solid var(--dsw-alias-border-l1); }
.ksub-streaming { font-size:11px; color:var(--dsw-alias-brand-primary); }
.ksub-stop-button { margin-left:auto; white-space:nowrap; }
.ksub-caret { display:inline-block; width:6px; height:13px; margin-left:2px; vertical-align:-2px; background:var(--dsw-alias-brand-primary); animation:ksub-blink 1s steps(2,start) infinite; }
@keyframes ksub-blink { 0%,50% { opacity:1; } 50.01%,100% { opacity:0; } }
.ksub-thinking { border-left:3px solid var(--dsw-alias-border-l2); border-radius:0 8px 8px 0; background:var(--dsw-alias-bg-layer-2); padding:8px 10px; display:flex; flex-direction:column; gap:5px; }
.ksub-thinking-head { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:11px; font-weight:600; color:var(--dsw-alias-label-secondary); text-transform:uppercase; letter-spacing:.04em; }
.ksub-thinking-text { margin:0; font-size:11.5px; line-height:1.55; white-space:pre-wrap; word-break:break-word; color:var(--dsw-alias-label-secondary); max-height:200px; overflow:auto; font-family:inherit; }
.ksub-plan { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); padding:9px 11px; display:flex; flex-direction:column; gap:4px; }
.ksub-plan-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.ksub-plan-title { font-size:12px; font-weight:600; }
.ksub-plan-row { display:flex; align-items:flex-start; gap:7px; font-size:12px; line-height:1.5; }
.ksub-plan-text { flex:1 1 auto; min-width:0; word-break:break-word; }
.ksub-plan-priority { font-size:10px; color:var(--dsw-alias-label-secondary); border:1px solid var(--dsw-alias-border-l1); border-radius:999px; padding:0 6px; flex:none; }
.ksub-plan-dot { width:8px; height:8px; border-radius:50%; margin-top:4px; flex:none; background:var(--dsw-alias-label-tertiary); }
.ksub-plan-dot.is-in_progress { background:var(--dsw-alias-brand-primary); box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
.ksub-plan-dot.is-completed { background:var(--dsw-alias-state-success-primary); }
.ksub-plan-dot.is-pending { background:var(--dsw-alias-border-l2); }
.ksub-tool-card { appearance:none; text-align:left; display:flex; align-items:center; gap:7px; min-width:0; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:9px; padding:7px 9px; cursor:pointer; font-size:12px; }
.ksub-tool-card:hover { border-color:var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); }
.ksub-tool-title { font-weight:500; flex:none; max-width:45%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ksub-tool-meta { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; color:var(--dsw-alias-label-secondary); }
.ksub-tool-status { flex:none; font-size:10.5px; color:var(--dsw-alias-label-secondary); }
.ksub-tool-open { flex:none; color:var(--dsw-alias-label-tertiary); font-size:14px; line-height:1; }

.ksub-diff { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; overflow:hidden; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; line-height:1.5; }
.ksub-diff-path { padding:5px 8px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); border-bottom:1px solid var(--dsw-alias-border-l1); }
.ksub-diff-line { padding:1px 8px; white-space:pre-wrap; word-break:break-word; }
.ksub-diff-line.is-del { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); color:var(--dsw-alias-state-error-primary); }
.ksub-diff-line.is-add { background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color:var(--dsw-alias-state-success-primary); }
.ksub-diff-line.is-meta { color:var(--dsw-alias-label-secondary); text-align:center; }
.ksub-trace-empty, .ksub-empty { padding:32px 20px; text-align:center; font-size:13px; color:var(--dsw-alias-label-secondary); border:1px dashed var(--dsw-alias-border-l1); border-radius:12px; }
.ksub-trace-empty { margin:14px; }
.ksub-title { margin:0 0 4px; font-size:18px; font-weight:600; line-height:1.3; }
.ksub-note { margin:0; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.ksub-memory-note { grid-column:1 / -1; display:grid; gap:6px; padding:12px 14px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); }
.ksub-memory-note-title { font-size:12.5px; font-weight:600; color:var(--dsw-alias-label-primary); }
.ksub-muted { font-size:12px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.ksub-warn { font-size:12px; color:var(--dsw-alias-state-error-primary); }
.ksub-ok { font-size:12px; color:var(--dsw-alias-state-success-primary); }
.ksub-button { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:8px; padding:5px 11px; font-size:12px; cursor:pointer; }
.ksub-button:hover:not(:disabled) { border-color:var(--dsw-alias-border-l2); }
.ksub-button:disabled { opacity:.5; cursor:default; }
.ksub-button-primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); }
.ksub-button-primary:hover:not(:disabled) { border-color:var(--dsw-alias-brand-primary); }
.ksub-button-primary:disabled { color:var(--dsw-alias-bg-base); }
.ksub-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--dsw-alias-state-idle-primary); }
.ksub-dot-run { background:var(--dsw-alias-state-warn-primary); }
.ksub-dot-ok { background:var(--dsw-alias-state-success-primary); }
.ksub-dot-err { background:var(--dsw-alias-state-error-primary); }
.ksub-section { display:flex; flex-direction:column; gap:4px; }
.ksub-section-title { font-size:11px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--dsw-alias-label-secondary); }
.ksub-pre { margin:0; padding:10px 12px; background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l1); border-radius:8px; font-size:12px; line-height:1.55; white-space:pre-wrap; word-break:break-word; max-height:320px; overflow:auto; }
.ksub-pre-error { border-color:var(--dsw-alias-state-error-primary); }
.ksub-tool { display:flex; align-items:center; gap:8px; font-size:12px; padding:3px 0; }
.ksub-tool-name { font-weight:500; }
.ksub-meta { display:flex; flex-wrap:wrap; gap:10px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.ksub-settings { max-width:980px; margin:0 auto; }
.ksub-form { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px 20px; }
.ksub-field { display:flex; flex-direction:column; gap:5px; }
.ksub-field-label { font-size:12px; font-weight:500; }
.ksub-input { box-sizing:border-box; width:100%; padding:6px 8px; font-size:12px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1); border-radius:8px; }
.ksub-input.ksub-session-select { width:auto; min-width:200px; max-width:300px; }
.ksub-input.ksub-filter-select { width:auto; min-width:110px; max-width:180px; }
.ksub-form-footer { display:flex; align-items:center; gap:12px; padding-top:4px; }
.ksub-switch { position:relative; width:34px; height:20px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); padding:0; cursor:pointer; }
.ksub-switch-on { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.ksub-switch-knob { position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:var(--dsw-alias-label-primary); transition:left .12s ease; }
.ksub-switch-on .ksub-switch-knob { left:16px; background:var(--dsw-alias-bg-base); }
.ksub-header { border:0 !important; background:transparent !important; box-shadow:none !important; }
.ksub-header-label { white-space:nowrap; }
.ksub-header-count { min-width:14px; color:var(--dsw-alias-brand-primary); font-weight:600; text-align:right; }
.ksub-glyph { flex:none; display:block; }
.ksub-panel-icon { display:inline-flex; align-items:center; justify-content:center; width:100%; height:100%; color:var(--dsw-alias-label-secondary); }
.ksub-panel-icon-active { color:var(--dsw-alias-brand-primary); }
@media (max-width: 760px) {
  .ksub-chat-grid { grid-template-columns:1fr; grid-template-rows:minmax(220px, 1fr) minmax(220px, 1fr); }
  .ksub-chat-right.is-split { flex-direction:column; }
  .ksub-detail-pane-wrap { min-height:220px; max-width:none; min-width:0; }
  .ksub-detail-splitter { flex-basis:8px; cursor:row-resize; }
}
`;

    /* ------------------------------------------------------------------ */
    /* plugin                                                             */
    /* ------------------------------------------------------------------ */

    class SlotBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      componentDidCatch(error) {
        try {
          console.error('[dsh-subagent-kimi] render crash', error);
        } catch {
          /* console is best effort */
        }
      }
      render() {
        if (this.state.error !== null) {
          const detail = this.state.error instanceof Error
            ? (this.state.error.stack || this.state.error.message)
            : String(this.state.error);
          return h(
            'div',
            { className: 'ksub-page' },
            h('div', { className: 'ksub-warn' }, L('Kimi panel failed to render.', 'Kimi 面板渲染失败。')),
            h('details', null, h('summary', { className: 'ksub-note' }, L('Show details', '查看详情')), h('pre', { className: 'ksub-pre' }, detail)),
          );
        }
        return this.props.children;
      }
    }

    function guarded(Component) {
      return function GuardedSlot(props) {
        return h(SlotBoundary, null, h(Component, props));
      };
    }

    /** 把样式表挂到 document.head 一次：页头按钮在面板未打开时也要有样式。 */
    function installStyles(ctx) {
      if (typeof document === 'undefined' || document.head === null) return;
      ctx.effect(() => {
        const id = 'dsh-kimi-subagent-ui';
        let tag = document.getElementById(id);
        if (tag === null) {
          tag = document.createElement('style');
          tag.id = id;
          document.head.appendChild(tag);
        }
        tag.textContent = CSS;
        return () => {
          try {
            tag.remove();
          } catch {
            /* already gone */
          }
        };
      });
    }

    return {
      /**
       * `locale` 必须在依赖里：本插件用 `immediately` 提前加载，若不等 locale
       * 就绪就 `ctx.get('locale')`，拿到的是 undefined，只能退回
       * `document.documentElement.lang`（此时通常是 en），且错过订阅，界面就
       * 永远停在英文 “Kimi subagent”。与 dsh-context 的做法保持一致。
       */
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.get('locale');
        applyLocale(detectLocale(locale));
        if (locale && typeof locale.subscribe === 'function') {
          try {
            const dispose = locale.subscribe(() => applyLocale(detectLocale(locale)));
            ctx.effect(() => dispose);
          } catch {
            /* locale subscription is optional */
          }
        }
        try {
          ctx.on?.('locale/change', () => applyLocale(detectLocale(locale)));
        } catch {
          /* event surface is optional */
        }
        hostRef.ctx = ctx;
        hostRef.layout = ctx.get('layout') ?? null;
        hostRef.configForms = ctx.get('configForms') ?? null;
        installStyles(ctx);

        /**
         * `layout` / `configForms` 可能在本插件激活之后才就绪（`immediately`
         * 会提前加载 Client 半边）。用 `inject` 等待并回填，避免永久停留在
         * apply 时的 null 快照上。
         */
        for (const key of ['layout', 'configForms']) {
          try {
            ctx.inject?.([key], (child) => {
              const service = child.get?.(key) ?? ctx.get?.(key);
              if (service === undefined || service === null) return;
              if (hostRef[key] === service) return;
              hostRef[key] = service;
              notifyHostServices();
            });
          } catch {
            /* the inject surface is optional */
          }
        }

        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, guarded(KimiPage)));
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_KEY, order: 30, label: () => L('Kimi subagent', 'Kimi 子代理') },
            guarded(PanelIcon),
          ),
        );
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: PANEL_KEY, order: 45, label: () => L('Kimi subagent', 'Kimi 子代理') },
            guarded(SettingsPage),
          ),
        );
        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register(
            { name: 'conversation.session.header.actions', id: PANEL_KEY, order: 45, label: () => L('Kimi subagent', 'Kimi 子代理') },
            guarded(HeaderAction),
          ),
        );
      },
    };
  },
});
