// 纯函数级单元测试（不需要 kimi 进程）。
// 运行：node test/unit.mjs
import './hooks.mjs';

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const mod = await import(pathToFileURL(join(pkgRoot, 'lib', 'index.js')).href);
const { apply, describeAcpFailure, isAuthRequired, parseSessionChoice, resolveConfig, resolveMcpSelection } = mod;
const { classifyCompactionText, isCompactCommand, resolveSwarmPolicy, buildSwarmPrompt, swarmEnvironment } = mod;
const sessionsMod = await import(pathToFileURL(join(pkgRoot, 'lib', 'sessions.js')).href);
const { buildSessionReport, formatSessionDetail, formatSessionList, resolveSessionOrigin } = sessionsMod;
const configMod = await import(pathToFileURL(join(pkgRoot, 'lib', 'config-options.js')).href);
const { configOptionsToChoices, ensureCurrentChoice } = configMod;
const quotaMod = await import(pathToFileURL(join(pkgRoot, 'lib', 'quota.js')).href);
const { fetchKimiQuota, formatQuota } = quotaMod;
const agentRecordsMod = await import(pathToFileURL(join(pkgRoot, 'lib', 'agent-records.js')).href);
const { createAgentRecordStore, createWireReader, discoverSessionDir } = agentRecordsMod;
const keepaliveMod = await import(pathToFileURL(join(pkgRoot, 'lib', 'keepalive.js')).href);
const { KeepaliveManager, DEFAULT_KEEPALIVE_MS } = keepaliveMod;
const { keepaliveFailure } = mod;

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

/** 可推进的假时钟/定时器，避免保活测试依赖真实等待。 */
function fakeScheduler(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = [];
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const timer = { id: nextId, at: now + Math.max(0, Number(delay) || 0), fn };
      nextId += 1;
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        timers.sort((left, right) => left.at - right.at || left.id - right.id);
        const timer = timers.find((item) => item.at <= target);
        if (timer === undefined) break;
        timers.splice(timers.indexOf(timer), 1);
        now = timer.at;
        timer.fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.length,
  };
}

test('识别 ACP -32000 为未登录', () => {
  assert.equal(isAuthRequired({ code: -32000 }), true);
  assert.equal(isAuthRequired(new Error('auth_required: no token')), true);
  assert.equal(isAuthRequired(new Error('boom')), false);
  assert.equal(isAuthRequired(undefined), false);
});

test('未登录诊断给出可操作指令', () => {
  const text = describeAcpFailure('session-new', { code: -32000, message: 'auth_required' });
  assert.match(text, /not signed in/i);
  assert.match(text, /`kimi`/);
  assert.match(text, /session-new/);
});

test('未知 configId 诊断指向 Kimi configOptions 变化', () => {
  const text = describeAcpFailure('configure', { code: -32602, message: 'Invalid params: Unknown configId' });
  assert.match(text, /configOptions/i);
});

test('默认配置保持安全：plan + reject + clientFs', () => {
  const config = resolveConfig();
  assert.equal(config.mode, 'plan');
  assert.equal(config.permissionMode, 'reject');
  assert.equal(config.clientFs, true);
  assert.equal(config.reportToolActivity, false);
  assert.equal(config.permissionTimeoutMs, 180000);
  assert.equal(config.swarmMode, 'auto');
  assert.equal(config.swarmMaxConcurrency, 2);
  // 遗留字段仍能读取（旧 profile 兼容），但不再参与会话选择。
  assert.equal(config.sessionMode, 'new');
  assert.equal(config.sessionId, undefined);
});

test('parseSessionChoice 决定新会话 / 最近会话 / 指定会话', () => {
  assert.deepEqual(parseSessionChoice(undefined), { kind: 'new' });
  assert.deepEqual(parseSessionChoice(''), { kind: 'new' });
  assert.deepEqual(parseSessionChoice('  '), { kind: 'new' });
  assert.deepEqual(parseSessionChoice('new'), { kind: 'new' });
  assert.deepEqual(parseSessionChoice('latest'), { kind: 'latest' });
  assert.deepEqual(parseSessionChoice('auto'), { kind: 'latest' });
  assert.deepEqual(parseSessionChoice(' session_abc '), { kind: 'id', id: 'session_abc' });
});

test('MCP 选择：显式名字、会话复用、清空与未知名字', () => {
  const live = {
    mcpCatalog: [
      { name: 'dxfcad', command: 'python.exe', args: [] },
      { name: 'other', url: 'http://127.0.0.1:1/mcp' },
    ],
    mcpServers: [],
  };
  const explicit = resolveMcpSelection({
    request: { kimiMcpServers: ['dxfcad'] },
    choice: { kind: 'new' },
    cwd: 'D:/cad',
    live,
    runs: [],
  });
  assert.deepEqual(explicit.names, ['dxfcad']);
  assert.equal(explicit.configs[0].name, 'dxfcad');

  const reused = resolveMcpSelection({
    request: {},
    choice: { kind: 'id', id: 'session_s1' },
    cwd: 'D:/cad',
    live,
    runs: [{ sessionId: 'session_s1', cwd: 'D:/cad', mcpServers: ['dxfcad'] }],
  });
  assert.deepEqual(reused.names, ['dxfcad']);

  const cleared = resolveMcpSelection({
    request: { kimiMcpServers: [] },
    choice: { kind: 'id', id: 'session_s1' },
    cwd: 'D:/cad',
    live,
    runs: [{ sessionId: 'session_s1', cwd: 'D:/cad', mcpServers: ['dxfcad'] }],
  });
  assert.deepEqual(cleared.names, []);

  assert.throws(() => resolveMcpSelection({
    request: { kimiMcpServers: ['nope'] },
    choice: { kind: 'new' },
    cwd: 'D:/cad',
    live,
    runs: [],
  }), /unknown MCP server/);
});

test('MCP 选择：新 session 使用 provider 默认 MCP', () => {
  const result = resolveMcpSelection({
    request: {},
    choice: { kind: 'new' },
    cwd: 'D:/cad',
    live: {
      mcpCatalog: [],
      mcpServers: [{ name: 'base', command: 'base.exe', args: [] }],
    },
    runs: [],
  });
  assert.deepEqual(result.names, ['base']);
  assert.equal(result.configs[0].name, 'base');
});

test('保活：默认窗口 1 小时，心跳间隔 10 分钟', () => {
  const manager = new KeepaliveManager({ run: async () => ({ ok: true }) });
  const state = manager.start({ sessionId: 's1', cwd: 'D:/w' });
  assert.equal(state.durationMs, DEFAULT_KEEPALIVE_MS);
  assert.equal(state.intervalMs, 10 * 60 * 1000);
  assert.equal(state.status, 'active');
  manager.dispose();
});

test('保活：空闲时按间隔心跳，窗口到期后退休', async () => {
  const clock = fakeScheduler(1_000_000);
  let runs = 0;
  const manager = new KeepaliveManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => {
      runs += 1;
      return { ok: true };
    },
    isBusy: () => false,
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 100, intervalMs: 20 });
  await clock.advance(25);
  assert.equal(runs, 1);
  assert.equal(manager.get('s1').pings, 1);
  await clock.advance(75);
  const state = manager.get('s1');
  assert.equal(state.status, 'expired');
  assert.equal(state.stopReason, 'idle-timeout');
  assert.equal(state.pings, 4);
  manager.dispose();
});

test('保活：真实活动刷新空闲窗口，停止后不再心跳', async () => {
  const clock = fakeScheduler(2_000_000);
  let runs = 0;
  const manager = new KeepaliveManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => {
      runs += 1;
      return { ok: true };
    },
    isBusy: () => false,
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 100, intervalMs: 20 });
  await clock.advance(25);
  const before = manager.get('s1');
  manager.noteActivity('s1', clock.now());
  const after = manager.get('s1');
  assert.equal(after.expiresAt, before.expiresAt + 25);
  await clock.advance(50);
  assert.equal(manager.get('s1').pings, before.pings + 2);
  manager.stop('s1');
  const stopped = manager.get('s1').pings;
  await clock.advance(100);
  assert.equal(manager.get('s1').status, 'stopped');
  assert.equal(manager.get('s1').pings, stopped);
  assert.equal(runs, stopped);
  manager.dispose();
});

test('保活：会话忙时延后，不抢普通 run', async () => {
  const clock = fakeScheduler(3_000_000);
  let busy = true;
  let runs = 0;
  const manager = new KeepaliveManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => {
      runs += 1;
      return { ok: true };
    },
    isBusy: () => busy,
    busyRetryMs: 10,
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 100, intervalMs: 20 });
  await clock.advance(150);
  assert.equal(runs, 0);
  assert.equal(manager.get('s1').status, 'active');
  busy = false;
  await clock.advance(20);
  assert.equal(manager.get('s1').status, 'expired');
  manager.dispose();
});

test('保活：连续失败三次后停止并保留错误', async () => {
  const clock = fakeScheduler(4_000_000);
  const manager = new KeepaliveManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => ({ ok: false, error: 'boom' }),
    isBusy: () => false,
    maxFailures: 3,
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 300_000, intervalMs: 10 });
  await clock.advance(130_000);
  const state = manager.get('s1');
  assert.equal(state.status, 'error');
  assert.equal(state.failures, 3);
  assert.match(state.lastError, /boom/);
  manager.dispose();
});

test('保活：状态落盘后重启可恢复，过期则标记 expired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-keepalive-'));
  const file = join(dir, 'keepalive.json');
  const clock = fakeScheduler(5_000_000);
  const first = new KeepaliveManager({
    filePath: file,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => ({ ok: true }),
  });
  first.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 10_000, intervalMs: 1000 });
  first.dispose();
  assert.equal(existsSync(file), true);

  const second = new KeepaliveManager({
    filePath: file,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => ({ ok: true }),
  });
  assert.equal(second.get('s1').status, 'active');
  second.dispose();

  // 把时钟推过窗口再加载：应标记 expired，且不留下 active 计时器。
  await clock.advance(20_000);
  const third = new KeepaliveManager({
    filePath: file,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => ({ ok: true }),
  });
  assert.equal(third.get('s1').status, 'expired');
  third.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test('保活失败分类：忙 / 未登录 / 会话不存在 / 可重试', () => {
  assert.equal(keepaliveFailure(new Error('subagent-kimi: Kimi session s is already running in this provider')).busy, true);
  assert.equal(keepaliveFailure({ code: -32000, message: 'auth_required' }).fatal, true);
  assert.equal(keepaliveFailure(new Error('session/resume failed: unknown session')).fatal, true);
  assert.equal(keepaliveFailure(new Error('network hiccup')).fatal, undefined);
});

test('会话命令：只识别首个 /compact，不误判普通任务', () => {
  assert.equal(isCompactCommand(['/compact']), true);
  assert.equal(isCompactCommand(['  /compact keep the final OK marker  ']), true);
  assert.equal(isCompactCommand(['/compact\n']), true);
  assert.equal(isCompactCommand(['/compaction']), false);
  assert.equal(isCompactCommand(['please /compact this']), false);
  assert.equal(isCompactCommand(['/compactx']), false);
  assert.equal(isCompactCommand([]), false);
});

test('会话命令：识别压缩完成、取消、阻塞、失败与仅启动', () => {
  assert.equal(classifyCompactionText('Context compaction started — it runs in the background.'), undefined);
  assert.equal(classifyCompactionText('Compaction completed.\n- Messages compacted: 3'), 'completed');
  assert.equal(classifyCompactionText('Compaction cancelled.'), 'cancelled');
  assert.equal(classifyCompactionText('A context compaction is already running.'), 'blocked');
  assert.equal(classifyCompactionText('Compaction failed: provider error'), 'failed');
});

test('swarm：off 强制单并发，on/auto 使用显式或默认上限', () => {
  assert.deepEqual(resolveSwarmPolicy({ mode: 'off', maxSubagents: 8 }), { mode: 'off', maxSubagents: 1 });
  assert.deepEqual(resolveSwarmPolicy({ mode: 'on', maxSubagents: 6 }), { mode: 'on', maxSubagents: 6 });
  assert.deepEqual(resolveSwarmPolicy({ mode: 'auto' }), { mode: 'auto', maxSubagents: 2 });
  assert.deepEqual(resolveSwarmPolicy({ mode: 'bogus', maxSubagents: -1 }), { mode: 'auto', maxSubagents: 2 });
});

test('swarm：提示与子进程环境按策略注入', () => {
  const off = buildSwarmPrompt(['do work'], { policy: { mode: 'off', maxSubagents: 1 } });
  assert.match(off[0], /Do not call AgentSwarm or Agent/);
  assert.equal(off[1], 'do work');
  const capped = buildSwarmPrompt(['do work'], { policy: { mode: 'auto', maxSubagents: 3 } });
  assert.match(capped[0], /at most 3 subagents/);
  const compact = ['/compact'];
  assert.equal(buildSwarmPrompt(compact, { compactRequested: true, policy: { mode: 'off', maxSubagents: 1 } }), compact);
  assert.equal(buildSwarmPrompt(['keepalive'], { tracked: false, policy: { mode: 'off', maxSubagents: 1 } })[0], 'keepalive');
  assert.deepEqual(swarmEnvironment({ A: '1' }, { maxSubagents: 4 }), {
    A: '1',
    KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY: '4',
  });
});

test('保活：心跳成功后持久化最新 pings/nextAt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-keepalive-persist-'));
  const file = join(dir, 'keepalive.json');
  const clock = fakeScheduler(6_000_000);
  const manager = new KeepaliveManager({
    filePath: file,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    run: async () => ({ ok: true }),
    isBusy: () => false,
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 10_000, intervalMs: 1000 });
  await clock.advance(1100);
  const memory = manager.get('s1');
  assert.equal(memory.pings, 1);
  await clock.advance(300);
  const persisted = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(persisted.states[0].pings, 1);
  assert.equal(persisted.states[0].nextAt, memory.nextAt);
  manager.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test('保活：停止状态不落盘，避免终态累积', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-keepalive-stop-'));
  const file = join(dir, 'keepalive.json');
  const manager = new KeepaliveManager({
    filePath: file,
    run: async () => ({ ok: true }),
  });
  manager.start({ sessionId: 's1', cwd: 'D:/w', durationMs: 10_000, intervalMs: 1000 });
  manager.stop('s1');
  manager.dispose();
  assert.equal(existsSync(file), false);
  rmSync(dir, { recursive: true, force: true });
});

test('apply 忽略遗留的 sessionMode=fixed（会话选择改由每次调用决定）', () => {
  const ctx = { subagents: { registerProvider() {} }, subprocess: {} };
  assert.doesNotThrow(() => apply(ctx, { sessionMode: 'fixed' }));
  assert.doesNotThrow(() => apply(ctx, { sessionMode: 'auto' }));
});

test('permissionMode 支持 reject / allow / ask', () => {
  for (const mode of ['reject', 'allow', 'ask']) {
    assert.equal(resolveConfig({ permissionMode: mode }).permissionMode, mode);
  }
});

test('apply 拒绝负数 permissionTimeoutMs', () => {
  const ctx = {
    subagents: { registerProvider() {} },
    subprocess: {},
  };
  assert.throws(() => apply(ctx, { permissionTimeoutMs: -1 }), /permissionTimeoutMs/);
  assert.doesNotThrow(() => apply(ctx, { permissionTimeoutMs: 0 }));
});

test('apply 装配保活：可按会话开启/停止，不写 run 台账', () => {
  const providers = new Map();
  const ctx = {
    subagents: { registerProvider(provider) { providers.set(provider.name, provider); } },
    subprocess: { spawn() { throw new Error('should not spawn during this test'); } },
    logger: { warn() {} },
  };
  apply(ctx, {
    persistRuns: false,
    keepaliveDurationMs: 3600000,
    keepaliveIntervalMs: 600000,
  });
  const provider = providers.get('kimi');
  const state = provider.startKeepalive({ sessionId: 'session_keep', cwd: process.cwd() });
  assert.equal(state.status, 'active');
  assert.equal(state.durationMs, 3600000);
  assert.equal(provider.keepalive.snapshot().length, 1);
  const stopped = provider.stopKeepalive('session_keep');
  assert.equal(stopped.status, 'stopped');
  provider.dispose();
});

test('会话目录：合并 Kimi 列表与台账，输出工作概述', () => {
  const runs = [
    { id: 'r1', sessionId: 'session_a', label: '整理 ACP 文档', prompt: '读文档', answer: '已生成 ACP 文档', status: 'completed', startedAt: 1000, endedAt: 2000, cwd: 'D:/w', model: 'k3' },
    { id: 'r2', sessionId: 'session_a', label: '补充接口', prompt: '补接口', answer: '接口已补充', status: 'completed', startedAt: 3000, endedAt: 4000, cwd: 'D:/w', model: 'k3' },
    { id: 'r3', sessionId: 'session_b', label: '运行测试', prompt: '跑测试', answer: '测试失败', status: 'error', startedAt: 5000, endedAt: 6000, cwd: 'D:/w' },
  ];
  const kimi = [
    { sessionId: 'session_a', cwd: 'D:/w', title: 'ACP 文档', updatedAt: '2026-01-01T00:00:00Z' },
    { sessionId: 'session_b', cwd: 'D:/w', title: null, updatedAt: '2026-01-02T00:00:00Z' },
    { sessionId: 'session_c', cwd: 'D:/w', title: '旧会话', updatedAt: '2026-01-03T00:00:00Z' },
  ];
  const report = buildSessionReport({ runs, kimiSessions: kimi, cwd: 'D:/w', scope: 'all' });
  assert.equal(report.total, 3);
  assert.equal(report.sessions[0].id, 'session_c');
  const a = report.sessions.find((entry) => entry.id === 'session_a');
  assert.equal(a.runCount, 2);
  assert.equal(a.title, 'ACP 文档');
  const b = report.sessions.find((entry) => entry.id === 'session_b');
  assert.equal(b.title, '运行测试');
  assert.match(formatSessionList(report), /session_a/);
  assert.match(formatSessionList(report), /补充接口/);
  const detail = formatSessionDetail(a);
  assert.match(detail, /整理 ACP 文档/);
  assert.match(detail, /已生成 ACP 文档/);
});

test('会话目录：按 cwd 过滤；Kimi 查询失败时退回台账', () => {
  const runs = [
    { id: 'r1', sessionId: 'session_a', label: 'a', prompt: 'p', answer: 'x', status: 'completed', startedAt: 1, cwd: 'D:/w' },
    { id: 'r2', sessionId: 'session_b', label: 'b', prompt: 'q', answer: 'y', status: 'completed', startedAt: 2, cwd: 'D:/other' },
  ];
  const filtered = buildSessionReport({ runs, kimiSessions: [], cwd: 'D:/w' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.sessions[0].id, 'session_a');

  const fallback = buildSessionReport({ runs });
  assert.equal(fallback.sessions.length, 2);
  assert.match(fallback.warning, /ledger/);
  assert.equal(fallback.sessions.every((entry) => entry.listedByKimi === false), true);
});

test('会话归属：resolveSessionOrigin 区分 provider / external（含旧台账兼容）', () => {
  assert.equal(resolveSessionOrigin([], 's1', false), 'provider');
  assert.equal(resolveSessionOrigin([], 's1', true), 'external');
  assert.equal(resolveSessionOrigin([{ sessionId: 's1', origin: 'provider' }], 's1', true), 'provider');
  assert.equal(resolveSessionOrigin([{ sessionId: 's1', origin: 'external' }], 's1', true), 'external');
  // 任一 provider 证据优先于 external 记录
  assert.equal(
    resolveSessionOrigin([{ sessionId: 's1', origin: 'external' }, { sessionId: 's1', origin: 'provider' }], 's1', true),
    'provider',
  );
  // 旧台账无 origin：resumed!==true 的记录证明插件新建过 → provider
  assert.equal(resolveSessionOrigin([{ sessionId: 's1', resumed: false }], 's1', true), 'provider');
  assert.equal(resolveSessionOrigin([{ sessionId: 's1', resumed: true }], 's1', true), 'external');
  // 只统计目标会话的证据
  assert.equal(resolveSessionOrigin([{ sessionId: 'other', origin: 'provider' }], 's1', true), 'external');
});

test('会话目录：scope=mine 只留 provider，scope=all 全留，hiddenExternal 计数正确', () => {
  const runs = [
    { id: 'r1', sessionId: 'session_p', label: '插件任务', prompt: 'p', answer: 'x', status: 'completed', startedAt: 1, endedAt: 2, cwd: 'D:/w', origin: 'provider' },
    { id: 'r2', sessionId: 'session_x', label: '外部任务', prompt: 'q', answer: 'y', status: 'completed', startedAt: 3, endedAt: 4, cwd: 'D:/w', origin: 'external' },
  ];
  const kimi = [
    { sessionId: 'session_p', cwd: 'D:/w', title: '插件会话', updatedAt: '2026-01-01T00:00:00Z' },
    { sessionId: 'session_x', cwd: 'D:/w', title: '外部会话', updatedAt: '2026-01-02T00:00:00Z' },
    { sessionId: 'session_k', cwd: 'D:/w', title: '终端会话', updatedAt: '2026-01-03T00:00:00Z' },
  ];

  const mine = buildSessionReport({ runs, kimiSessions: kimi, cwd: 'D:/w' });
  assert.equal(mine.scope, 'mine');
  assert.deepEqual(mine.sessions.map((entry) => entry.id), ['session_p']);
  assert.equal(mine.total, 1);
  assert.equal(mine.hiddenExternal, 2);

  const all = buildSessionReport({ runs, kimiSessions: kimi, cwd: 'D:/w', scope: 'all' });
  assert.equal(all.scope, 'all');
  assert.equal(all.sessions.length, 3);
  assert.equal(all.hiddenExternal, 0);
  assert.equal(all.sessions.find((entry) => entry.id === 'session_x').origin, 'external');
  assert.equal(all.sessions.find((entry) => entry.id === 'session_k').origin, 'external');

  const listText = formatSessionList(mine);
  assert.match(listText, /scope=mine/);
  assert.match(listText, /2 external session\(s\) hidden/);
  assert.doesNotMatch(listText, /外部任务/);
  assert.match(formatSessionList(all), /外部任务/);
  assert.match(formatSessionList(all), /origin: external/);

  const detail = formatSessionDetail(all.sessions.find((entry) => entry.id === 'session_x'));
  assert.match(detail, /origin: external/);
  // scope=mine 下查 external 会话：详情不可用，warning 提示 scope="all"
  const mineDetail = buildSessionReport({ runs, kimiSessions: kimi, cwd: 'D:/w', session: 'session_x' });
  assert.equal(mineDetail.detail, undefined);
  assert.match(mineDetail.warning, /scope="all"/);
});

test('configOptions 转选项：name 优先、缺失 / 空列表 / 当前值不在列表', () => {
  const raw = [
    { id: 'model', category: 'model', currentValue: 'kimi-code/k3', options: ['kimi-code/k3', { value: 'kimi-code/k9', name: 'K9', description: 'K9 Preview' }, ''] },
    { id: 'thinking', category: 'thought_level', currentValue: 'max', options: ['low', 'high', 'max', { value: 'max2', name: 'Thinking Max 2' }] },
    { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default', description: 'Manual approvals' }, { value: 'yolo' }] },
    { id: '__bogus__', options: ['x'] },
  ];
  const choices = configOptionsToChoices(raw);
  assert.deepEqual(choices.model, [
    { value: 'kimi-code/k3', label: 'kimi-code/k3' },
    { value: 'kimi-code/k9', label: 'K9' },
  ]);
  assert.deepEqual(choices.thinking, [
    { value: 'low', label: 'low' },
    { value: 'high', label: 'high' },
    { value: 'max', label: 'max' },
    { value: 'max2', label: 'Thinking Max 2' },
  ]);
  assert.deepEqual(choices.mode, [
    { value: 'default', label: 'Default' },
    { value: 'yolo', label: 'yolo' },
  ]);

  // 缺失 model → 空数组；options 非数组 → 空数组；未知 id 忽略
  const partial = configOptionsToChoices([{ id: 'thinking', options: 'oops' }, { id: 'model' }]);
  assert.deepEqual(partial.model, []);
  assert.deepEqual(partial.thinking, []);

  // 空列表 / 非数组输入都安全降级
  assert.deepEqual(configOptionsToChoices([]), { model: [], thinking: [], mode: [] });
  assert.deepEqual(configOptionsToChoices(undefined), { model: [], thinking: [], mode: [] });
  assert.deepEqual(configOptionsToChoices('nope'), { model: [], thinking: [], mode: [] });

  // 当前值不在列表 → 补一项（值本身作 label）；空值/已存在 → 原样返回
  const withCurrent = ensureCurrentChoice(choices.model, 'kimi-code/legacy');
  assert.equal(withCurrent.length, 3);
  assert.deepEqual(withCurrent[2], { value: 'kimi-code/legacy', label: 'kimi-code/legacy' });
  assert.equal(ensureCurrentChoice(choices.model, 'kimi-code/k3').length, 2);
  assert.equal(ensureCurrentChoice(choices.model, '').length, 2);
  assert.equal(ensureCurrentChoice(choices.model, undefined).length, 2);
});

test('kimi quota：格式化 5 小时 / 7 天窗口与 Extra Usage', () => {
  const text = formatQuota({
    kind: 'ok',
    quota: {
      usages: {
        limit5h: { usedRatio: 0.0194, resetAt: '2026-11-08T13:20:19Z' },
        limit7d: { usedRatio: 0.0216, resetAt: '2026-11-12T01:20:19Z' },
      },
      extraUsage: null,
    },
  }, { now: Date.parse('2026-11-08T12:11:00Z') });
  assert.match(text, /5-hour: 1\.9% used/);
  assert.match(text, /7-day: 2\.2% used/);
  assert.match(text, /Extra Usage: not enabled/);
  assert.match(text, /Assessment: plenty/);
});

test('kimi quota：只展示账号返回的窗口，高利用率给 tight', () => {
  const text = formatQuota({
    kind: 'ok',
    quota: {
      usages: { limit5h: { usedRatio: 0.95 } },
      extraUsage: { balanceCents: 2500, totalCents: 2500, currency: 'CNY' },
    },
  });
  assert.match(text, /5-hour: 95% used/);
  assert.doesNotMatch(text, /7-day/);
  assert.match(text, /Assessment: tight/);
  assert.match(text, /Extra Usage: balance ¥25\.00/);
});

test('kimi quota：读取本地 server 实例和 token，解析 5h/7d', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kimi-quota-'));
  try {
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'test-token\n', 'utf8');
    writeFileSync(join(home, 'server', 'instances', 'instance.json'), JSON.stringify({
      server_id: 'test-server',
      pid: process.pid,
      host: '127.0.0.1',
      port: 59999,
      heartbeat_at: Date.now(),
    }), 'utf8');
    let seenUrl;
    let seenAuth;
    const data = await fetchKimiQuota({
      home,
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = init?.headers?.authorization;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            msg: 'success',
            data: {
              kind: 'ok',
              quota: {
                usages: {
                  limit5h: { usedRatio: 0.5, resetAt: '2026-11-08T13:20:19Z' },
                  limit7d: { usedRatio: 0.25, resetAt: '2026-11-12T01:20:19Z' },
                },
                extraUsage: null,
              },
            },
          }),
        };
      },
    });
    assert.match(seenUrl, /127\.0\.0\.1:59999\/api\/v1\/oauth\/usage$/);
    assert.equal(seenAuth, 'Bearer test-token');
    assert.equal(data.quota.usages.limit5h.usedRatio, 0.5);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('kimi quota：本地 server 不可用时给出可操作错误', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kimi-quota-'));
  try {
    await assert.rejects(
      fetchKimiQuota({
        home,
        fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
      }),
      /kimi web --no-open/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agent records：解析内部 agent 生命周期与事件', () => {
  const home = mkdtempSync(join(tmpdir(), 'kimi-agents-'));
  try {
    const sessionDir = join(home, 'sessions', 'wd_test', 'session_s1');
    const mainDir = join(sessionDir, 'agents', 'main');
    const childDir = join(sessionDir, 'agents', 'agent-0');
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });
    const line = (value) => JSON.stringify(value);
    writeFileSync(join(mainDir, 'wire.jsonl'), [
      line({ type: 'subagent.spawned', subagentId: 'agent-0', subagentName: 'explore', description: 'map it', model: 'kimi-code/kimi-for-coding', thinkingEffort: 'max', time: 1000 }),
      line({ type: 'subagent.started', subagentId: 'agent-0', time: 1001 }),
      line({ type: 'subagent.completed', subagentId: 'agent-0', time: 1006, resultSummary: 'done', contextTokens: 123 }),
    ].join('\n') + '\n', 'utf8');
    writeFileSync(join(childDir, 'wire.jsonl'), [
      line({ type: 'metadata', created_at: 1000 }),
      line({ type: 'profile.bind', modelAlias: 'kimi-code/kimi-for-coding', profileName: 'explore', thinkingEffort: 'max' }),
      line({ type: 'turn.prompt', input: [{ type: 'text', text: 'map it' }], time: 1001 }),
      line({ type: 'context.append_loop_event', time: 1002, event: { type: 'content.part', part: { type: 'think', think: 'thinking' } } }),
      line({ type: 'context.append_loop_event', time: 1003, event: { type: 'tool.call', toolCallId: 't1', name: 'Read', args: { path: 'a.js' }, display: { kind: 'file_io', operation: 'read', path: 'a.js' } } }),
      line({ type: 'context.append_loop_event', time: 1004, event: { type: 'tool.result', toolCallId: 't1', result: { output: 'file' } } }),
      line({ type: 'context.append_loop_event', time: 1005, event: { type: 'content.part', part: { type: 'text', text: 'answer' } } }),
      line({ type: 'agent.turn.ended', time: 1006, outcome: 'done' }),
    ].join('\n') + '\n', 'utf8');

    assert.equal(discoverSessionDir('session_s1', { home }), sessionDir);
    const store = createAgentRecordStore({ home });
    const list = store.list('session_s1', { parentStatus: 'completed' });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'agent-0');
    assert.equal(list[0].name, 'explore');
    assert.equal(list[0].description, 'map it');
    assert.equal(list[0].status, 'completed');
    assert.equal(list[0].eventCount, 3);
    assert.equal(list[0].toolCount, 1);
    assert.equal(list[0].contextTokens, 123);

    const detail = store.get('session_s1', 'agent-0', { parentStatus: 'completed' });
    assert.equal(detail.prompt, 'map it');
    assert.deepEqual(detail.events.map((event) => event.type), ['thought', 'tool', 'text']);
    assert.equal(detail.events[1].status, 'completed');
    assert.equal(detail.events[1].output, 'file');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agent records：增量 reader 只消费完整行', () => {
  const home = mkdtempSync(join(tmpdir(), 'kimi-agents-'));
  try {
    const file = join(home, 'wire.jsonl');
    writeFileSync(file, '{"type":"a"}\n{"type":"b"', 'utf8');
    const reader = createWireReader(file);
    assert.deepEqual(reader.readNew(), [{ type: 'a' }]);
    appendFileSync(file, '}\n', 'utf8');
    assert.deepEqual(reader.readNew(), [{ type: 'b' }]);
    assert.deepEqual(reader.readNew(), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agent records：无子目录时仍返回生命周期占位，缺失会话返回空', () => {
  const home = mkdtempSync(join(tmpdir(), 'kimi-agents-'));
  try {
    const sessionDir = join(home, 'sessions', 'wd_test', 'session_s2');
    mkdirSync(join(sessionDir, 'agents', 'main'), { recursive: true });
    writeFileSync(join(sessionDir, 'agents', 'main', 'wire.jsonl'), JSON.stringify({
      type: 'subagent.spawned', subagentId: 'agent-9', subagentName: 'explore', description: 'pending', time: 2000,
    }) + '\n', 'utf8');
    const list = createAgentRecordStore({ home }).list('session_s2', { parentStatus: 'running' });
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'running');
    assert.equal(list[0].eventCount, 0);
    assert.deepEqual(createAgentRecordStore({ home }).list('session_missing'), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('GET /kimi-api/models：listModels 成功、失败与未提供', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => {}; } };
  mountRunRoutes(webServer, registry, console, {
    listModels: async () => ({
      options: [{ id: 'model', options: ['kimi-code/k3'] }],
      choices: { model: [{ value: 'kimi-code/k3', label: 'kimi-code/k3' }], thinking: [], mode: [] },
      cachedAt: 123,
    }),
  });
  const ok = await invokeRoute(routes[0], 'GET', '/kimi-api/models');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.choices.model.length, 1);
  assert.equal(ok.body.cachedAt, 123);

  const failingRoutes = [];
  mountRunRoutes({ register(route) { failingRoutes.push(route); return () => {}; } }, registry, console, {
    listModels: async () => {
      throw new Error('kimi not signed in');
    },
  });
  const failed = await invokeRoute(failingRoutes[0], 'GET', '/kimi-api/models');
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /not signed in/);

  const bareRoutes = [];
  mountRunRoutes({ register(route) { bareRoutes.push(route); return () => {}; } }, registry, console, {});
  const bare = await invokeRoute(bareRoutes[0], 'GET', '/kimi-api/models');
  assert.equal(bare.status, 501);
  assert.equal(bare.body.ok, false);
});

test('注册模型工具：subagent_kimi 传会话选择，kimi_sessions 读目录', async () => {
  const capturedTools = [];
  const activations = [];
  const providers = new Map();
  const ctx = {
    subagents: {
      providers,
      registerProvider(provider) {
        providers.set(provider.name, provider);
      },
      async startActivation(spec) {
        activations.push(spec);
        return { childId: 'child-1' };
      },
    },
    subprocess: {},
    effect: (fn) => fn(),
    inject: (deps, callback) => {
      if (!deps.includes('tools')) return;
      callback({
        tools: {
          register(definition) {
            capturedTools.push(definition);
            return () => {};
          },
        },
        effect: (fn) => fn(),
      });
    },
    get: () => undefined,
    logger: { warn: () => {} },
  };
  apply(ctx, resolveConfig({}));
  const delegate = capturedTools.find((tool) => tool.name === 'subagent_kimi');
  const list = capturedTools.find((tool) => tool.name === 'kimi_sessions');
  assert.equal(delegate !== undefined, true);
  assert.equal(list !== undefined, true);
  assert.deepEqual(Object.keys(delegate.parameters.properties).sort(), ['cwd', 'description', 'maxSubagents', 'mcpServers', 'prompt', 'session', 'swarm']);

  const signal = new AbortController().signal;
  const started = await delegate.execute(
    { description: 'demo', prompt: '继续上次的活', session: 'session_x', swarm: 'on', maxSubagents: 4 },
    { agent: { id: 'parent' }, signal },
  );
  assert.equal(started.subagentId, 'child-1');
  assert.equal(activations[0].provider, 'kimi');
  assert.equal(activations[0].label, 'demo');
  assert.equal(activations[0].parent.id, 'parent');
  assert.equal(activations[0].kimiSession, 'session_x');
  assert.equal(activations[0].kimiSwarmMode, 'on');
  assert.equal(activations[0].kimiSwarmMax, 4);
  assert.equal(activations[0].kimiCwdExplicit, false);
  assert.equal('cwd' in activations[0], false);

  const provider = providers.get('kimi');
  provider.listSessions = async (args) => {
    assert.equal(args.cwd, 'D:/w');
    return { sessions: [], total: 0, limited: false, warning: undefined, detail: undefined };
  };
  const empty = await list.execute({ cwd: 'D:/w' }, {});
  assert.match(empty.text, /No Kimi sessions/i);
});

test('事件流：/runs 摘要不带 events，/run/:id 返回完整工具/思考/plan', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  registry.record({ id: 'r-events', label: '事件', prompt: 'p', cwd: 'D:/w', startedAt: 1, status: 'starting', tools: [] });
  registry.patch('r-events', {
    status: 'running',
    sessionId: 'session_e',
    events: [
      { type: 'thought', text: '先看项目', at: 10 },
      { type: 'tool', id: 't1', title: 'Running: node -v', kind: 'execute', status: 'completed', input: { command: 'node -v' }, content: [{ type: 'content', content: { type: 'text', text: 'v24.18.0' } }], startedAt: 11, endedAt: 12 },
      { type: 'text', text: '完成', at: 13 },
    ],
    plan: { entries: [{ content: '运行命令', status: 'completed', priority: 'medium' }], at: 14 },
    tools: [{ id: 't1', title: 'Running: node -v', kind: 'execute', status: 'completed' }],
  });

  const routes = [];
  mountRunRoutes({ register(route) { routes.push(route); return () => {}; } }, registry, console, {});
  const list = await invokeRoute(routes[0], 'GET', '/kimi-api/runs');
  assert.equal(list.status, 200);
  assert.equal(list.body.runs[0].events, undefined);
  assert.equal(list.body.runs[0].plan, undefined);
  assert.equal(list.body.runs[0].tools.length, 1);

  const detail = await invokeRoute(routes[0], 'GET', '/kimi-api/run/r-events');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.run.events.length, 3);
  assert.equal(detail.body.run.events[1].input.command, 'node -v');
  assert.equal(detail.body.run.plan.entries[0].status, 'completed');

  const missing = await invokeRoute(routes[0], 'GET', '/kimi-api/run/nope');
  assert.equal(missing.status, 404);
});

test('事件流：落盘/重载保留 events 与 plan', async () => {
  const { RunRegistry } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'kimi-events-'));
  const file = join(dir, 'runs.json');
  try {
    const first = new RunRegistry({ filePath: file, logger: console });
    first.record({ id: 'r-e', prompt: 'p', startedAt: 1, status: 'running', tools: [] });
    first.patch('r-e', {
      events: [{ type: 'text', text: '中间输出', at: 2 }],
      plan: { entries: [{ content: '任务', status: 'in_progress' }], at: 3 },
    });
    first.flush();
    const second = new RunRegistry({ filePath: file, logger: console });
    const run = second.get('r-e');
    assert.equal(run.events[0].text, '中间输出');
    assert.equal(run.plan.entries[0].status, 'in_progress');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('运行台账：记录、更新、快照与清理', async () => {
  const { RunRegistry, mountRunRoutes } = await import(
    pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href
  );
  const registry = new RunRegistry();
  registry.record({
    id: 'run-1',
    label: 'demo',
    prompt: 'hello',
    cwd: 'C:/work',
    startedAt: Date.now(),
    status: 'starting',
    tools: [],
  });
  registry.patch('run-1', { status: 'running', sessionId: 'session_x', tools: [{ title: 'Read', status: 'completed' }] });
  const snapshot = registry.snapshot();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].status, 'running');
  assert.equal(snapshot[0].tools[0].title, 'Read');
  assert.equal(snapshot[0].prompt, 'hello');

  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => {}; } };
  mountRunRoutes(webServer, registry, console, {
    version: 'test',
    settings: () => ({ describe: () => [{ ns: 'subagent-kimi', schema: { properties: { mode: {} } } }] }),
  });
  assert.equal(routes[0].path, '/kimi-api');

  const status = await invokeRoute(routes[0], 'GET', '/kimi-api/status');
  assert.equal(status.body.ok, true);
  assert.equal(status.body.settingsServed, true);

  const get = await invokeRoute(routes[0], 'GET', '/kimi-api/runs');
  assert.equal(get.status, 200);
  assert.equal(get.body.ok, true);
  assert.equal(get.body.runs.length, 1);

  registry.patch('run-1', { status: 'completed', endedAt: Date.now() });
  const cleared = await invokeRoute(routes[0], 'DELETE', '/kimi-api/runs');
  assert.equal(cleared.body.removed, 1);
  assert.equal(cleared.body.runs.length, 0);

  const missing = await invokeRoute(routes[0], 'GET', '/kimi-api/unknown');
  assert.equal(missing.status, 404);
});

test('运行台账：原子落盘、重启加载、未完成运行标记中断', async () => {
  const { RunRegistry } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'kimi-runs-'));
  const file = join(dir, 'runs.json');
  try {
    const first = new RunRegistry({ filePath: file, logger: console });
    first.record({ id: 'run-a', label: 'a', prompt: 'p', cwd: 'C:/w', startedAt: 1000, status: 'starting', tools: [] });
    first.patch('run-a', { status: 'running', sessionId: 'session_a' });
    first.record({ id: 'run-b', label: 'b', prompt: 'q', cwd: 'C:/w', startedAt: 2000, status: 'starting', tools: [] });
    first.patch('run-b', { status: 'completed', endedAt: 3000, answer: 'done' });
    first.flush();

    assert.equal(existsSync(file), true);
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(persisted.version, 1);
    assert.equal(persisted.runs.length, 2);

    const second = new RunRegistry({ filePath: file, logger: console });
    const loaded = second.snapshot();
    const interrupted = loaded.find((run) => run.id === 'run-a');
    const completed = loaded.find((run) => run.id === 'run-b');
    assert.equal(interrupted.status, 'aborted');
    assert.equal(interrupted.interrupted, true);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.answer, 'done');

    second.clearFinished();
    const third = new RunRegistry({ filePath: file, logger: console });
    assert.equal(third.snapshot().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('台账清理：清空后删除落盘文件，按会话删除只移除该会话', async () => {
  const { RunRegistry } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'kimi-runs-clean-'));
  const file = join(dir, 'runs.json');
  try {
    const registry = new RunRegistry({ filePath: file, logger: console });
    registry.record({ id: 'run-a', sessionId: 'session_a', startedAt: 1, status: 'completed', tools: [] });
    registry.record({ id: 'run-b', sessionId: 'session_b', startedAt: 2, status: 'completed', tools: [] });
    registry.flush();
    assert.equal(existsSync(file), true);

    assert.equal(registry.removeSession('session_a'), 1);
    assert.equal(registry.snapshot().length, 1);
    assert.equal(existsSync(file), true);

    assert.equal(registry.clearFinished(), 1);
    assert.equal(registry.snapshot().length, 0);
    assert.equal(existsSync(file), false);

    registry.record({ id: 'run-c', sessionId: 'session_c', startedAt: 3, status: 'running', tools: [] });
    registry.patch('run-c', { status: 'running' });
    registry.flush();
    assert.equal(existsSync(file), true);
    assert.equal(registry.clearAll(), 1);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DELETE /kimi-api/sessions/:id 调用 Kimi 删除并移除台账；失败时保留记录', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  registry.record({ id: 'r1', sessionId: 'session_a', startedAt: 1, status: 'completed', tools: [] });
  registry.record({ id: 'r2', sessionId: 'session_b', startedAt: 2, status: 'completed', tools: [] });

  const deleted = [];
  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => {}; } };
  mountRunRoutes(webServer, registry, console, {
    deleteSession: async (id) => {
      deleted.push(id);
    },
  });
  const ok = await invokeRoute(routes[0], 'DELETE', '/kimi-api/sessions/session_a');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.removed, 1);
  assert.equal(deleted[0], 'session_a');
  assert.equal(registry.snapshot().length, 1);

  registry.record({ id: 'r3', sessionId: 'session_c', startedAt: 3, status: 'completed', tools: [] });
  const failingRoutes = [];
  mountRunRoutes({ register(route) { failingRoutes.push(route); return () => {}; } }, registry, console, {
    deleteSession: async () => {
      throw new Error('session is running');
    },
  });
  const failed = await invokeRoute(failingRoutes[0], 'DELETE', '/kimi-api/sessions/session_c');
  assert.equal(failed.status, 409);
  assert.equal(registry.snapshot().some((run) => run.sessionId === 'session_c'), true);

  const cleared = await invokeRoute(routes[0], 'DELETE', '/kimi-api/runs?scope=all');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.scope, 'all');
  assert.equal(registry.snapshot().length, 0);
});

test('POST /kimi-api/prompt 校验并调用 startPrompt', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  const calls = [];
  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => {}; } };
  mountRunRoutes(webServer, registry, console, {
    startPrompt: async (payload) => {
      calls.push(payload);
      return { runId: 'run-new', sessionId: payload.sessionId };
    },
  });
  const bad = await invokeRoute(routes[0], 'POST', '/kimi-api/prompt', {});
  assert.equal(bad.status, 400);
  const badMode = await invokeRoute(routes[0], 'POST', '/kimi-api/prompt', { sessionId: 'session_x', prompt: '继续', permissionMode: 'yolo' });
  assert.equal(badMode.status, 400);
  const ok = await invokeRoute(routes[0], 'POST', '/kimi-api/prompt', { sessionId: 'session_x', prompt: '继续', cwd: 'C:/w', parentSessionId: 'dsh-session-1', permissionMode: 'allow' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.runId, 'run-new');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, '继续');
  assert.equal(calls[0].parentSessionId, 'dsh-session-1');
  assert.equal(calls[0].permissionMode, 'allow');
});

test('POST /kimi-api/keepalive 开关多个会话，/runs 带状态', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  const routes = [];
  const starts = [];
  const stops = [];
  const keepalive = {
    snapshot: () => [{ sessionId: 'session_x', status: 'active', durationMs: 3600000 }],
  };
  mountRunRoutes({ register(route) { routes.push(route); return () => {}; } }, registry, console, {
    keepalive,
    startKeepalive: async (payload) => {
      starts.push(payload);
      return { sessionId: payload.sessionId, status: 'active', durationMs: payload.durationMs };
    },
    stopKeepalive: (sessionId) => {
      stops.push(sessionId);
      return { sessionId, status: 'stopped' };
    },
  });
  const started = await invokeRoute(routes[0], 'POST', '/kimi-api/keepalive', {
    action: 'start',
    sessionIds: ['session_x', 'session_y'],
    durationMs: 7200000,
    intervalMs: 300000,
    cwd: 'C:/w',
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.keepalives.length, 2);
  assert.equal(started.body.keepalive.status, 'active');
  assert.equal(starts[0].durationMs, 7200000);
  assert.equal(starts[0].intervalMs, 300000);
  const stopped = await invokeRoute(routes[0], 'POST', '/kimi-api/keepalive', { action: 'stop', sessionIds: ['session_x', 'session_y'] });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stops, ['session_x', 'session_y']);
  const runs = await invokeRoute(routes[0], 'GET', '/kimi-api/runs');
  assert.equal(runs.body.keepalive[0].sessionId, 'session_x');
  const bad = await invokeRoute(routes[0], 'POST', '/kimi-api/keepalive', { sessionId: 'session_x', durationMs: -1 });
  assert.equal(bad.status, 400);
});

test('GET /kimi-api/quota 返回账号额度，失败不阻塞页面', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  const routes = [];
  mountRunRoutes({ register(route) { routes.push(route); return () => {}; } }, registry, console, {
    getQuota: async () => ({ kind: 'ok', quota: { usages: { limit5h: { usedRatio: 0.5 } } } }),
  });
  const ok = await invokeRoute(routes[0], 'GET', '/kimi-api/quota');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.quota.quota.usages.limit5h.usedRatio, 0.5);

  const failing = [];
  mountRunRoutes({ register(route) { failing.push(route); return () => {}; } }, registry, console, {
    getQuota: async () => { throw new Error('kimi web is not running'); },
  });
  const failed = await invokeRoute(failing[0], 'GET', '/kimi-api/quota');
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /kimi web/);
});

test('GET /run/:id 带子代理摘要，/run/:id/agents/:id 返回详情', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  registry.record({ id: 'run-agents', prompt: 'p', status: 'running', startedAt: 1, sessionId: 'session_s1' });
  const routes = [];
  mountRunRoutes({ register(route) { routes.push(route); return () => {}; } }, registry, console, {
    listSubagents: () => [{ id: 'agent-0', name: 'explore', status: 'running', eventCount: 2 }],
    getSubagent: (_run, agentId) => (agentId === 'agent-0' ? { id: agentId, name: 'explore', events: [] } : undefined),
  });
  const detail = await invokeRoute(routes[0], 'GET', '/kimi-api/run/run-agents');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.subagents[0].id, 'agent-0');
  const agent = await invokeRoute(routes[0], 'GET', '/kimi-api/run/run-agents/agents/agent-0');
  assert.equal(agent.status, 200);
  assert.equal(agent.body.agent.id, 'agent-0');
  const missing = await invokeRoute(routes[0], 'GET', '/kimi-api/run/run-agents/agents/nope');
  assert.equal(missing.status, 404);
});

test('POST /kimi-api/run/:id/cancel 只停止运行中的 run', async () => {
  const { RunRegistry, mountRunRoutes } = await import(pathToFileURL(join(pkgRoot, 'lib', 'runs.js')).href);
  const registry = new RunRegistry();
  registry.record({ id: 'run-live', prompt: 'p', status: 'running', startedAt: 1 });
  registry.record({ id: 'run-done', prompt: 'q', status: 'completed', startedAt: 2 });
  const calls = [];
  const routes = [];
  mountRunRoutes({ register(route) { routes.push(route); return () => {}; } }, registry, console, {
    cancelRun: (runId) => {
      calls.push(runId);
      return true;
    },
  });
  const ok = await invokeRoute(routes[0], 'POST', '/kimi-api/run/run-live/cancel');
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['run-live']);
  const done = await invokeRoute(routes[0], 'POST', '/kimi-api/run/run-done/cancel');
  assert.equal(done.status, 409);
  const missing = await invokeRoute(routes[0], 'POST', '/kimi-api/run/nope/cancel');
  assert.equal(missing.status, 404);
});

/** 最小 req/res 替身，验证同源路由的响应。 */
async function invokeRoute(route, method, url, body) {
  const chunks = [];
  const response = {
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      if (payload !== undefined) chunks.push(Buffer.from(payload));
      this.finished = true;
    },
    destroy() {},
  };
  const request = {
    url,
    method,
    on(event, callback) {
      if (event === 'data' && body !== undefined) callback(Buffer.from(JSON.stringify(body)));
      if (event === 'end') callback();
      return this;
    },
  };
  await route.handler(request, response);
  const text = Buffer.concat(chunks).toString('utf8');
  return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse(text) };
}

let failed = 0;
for (const { name, fn } of cases) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${error.message}`);
  }
}
console.log(failed === 0 ? '\nRESULT: PASS' : `\nRESULT: FAIL (${failed})`);
process.exit(failed === 0 ? 0 : 1);
