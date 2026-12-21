// 本地联调：用 stub 的 framework 服务，真实拉起 kimi acp，验证 ACP 链路。
// 运行：node --import ./test/hooks.mjs test/run-local.mjs [prompt]
import { spawn as cpSpawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);
const scratch = join(pkgRoot, 'test', 'scratch');
mkdirSync(scratch, { recursive: true });

const { apply } = await import(pathToFileURL(join(pkgRoot, 'lib', 'index.js')).href);

/** 最小 SubprocessHandle：字段与真实 seam 对齐。 */
function shimSpawn(spec) {
  const [cmd, ...args] = spec.argv;
  const child = cpSpawn(cmd, args, {
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = new Promise((resolve) => {
    child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }));
    child.on('error', () => resolve({ exitCode: null, signal: null }));
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => process.stderr.write(`[kimi stderr] ${chunk}`));
  const stdin = child.stdin;
  let exited = false;
  const exitWaiters = [];
  child.on('exit', () => {
    exited = true;
    for (const resolve of exitWaiters.splice(0)) resolve(true);
  });
  return {
    stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    terminate: () => {
      try { stdin.end(); } catch { /* gone */ }
      const timer = setTimeout(() => {
        if (!exited) {
          try { child.kill(); } catch { /* gone */ }
        }
      }, spec.graceMs ?? 3000);
      timer.unref?.();
    },
    waitForExit: () => (exited ? Promise.resolve(true) : new Promise((resolve) => exitWaiters.push(resolve))),
  };
}

const ctx = {
  subagents: {
    providers: new Map(),
    registerProvider(provider) {
      this.providers.set(provider.name, provider);
    },
  },
  subprocess: { spawn: shimSpawn },
  logger: { warn: (message) => console.warn('[warn]', message) },
};

apply(ctx, { mode: process.env.KIMI_MODE ?? 'plan', providerName: 'kimi' });
const provider = ctx.subagents.providers.get('kimi');
if (!provider) throw new Error('provider was not registered');

console.log('provider:', provider.name, 'capabilities:', JSON.stringify(provider.capabilities));

const prompt = process.argv[2] ?? '只回复两个字：你好';
const controller = new AbortController();
const started = Date.now();

// KIMI_CANCEL_MS：模拟 DSH 侧取消（走 ACP session/cancel，不杀进程）
const cancelAfter = Number(process.env.KIMI_CANCEL_MS ?? 0);
if (cancelAfter > 0) {
  setTimeout(() => {
    console.log(`-- abort after ${cancelAfter} ms`);
    controller.abort(new Error('test cancel'));
  }, cancelAfter);
}

const run = await provider.start({
  prompt: [{ type: 'text', text: prompt }],
  cwd: scratch,
  signal: controller.signal,
});

console.log('published run id:', run.id, `(${Date.now() - started} ms)`);

try {
  const result = await run.result;
  console.log('\n== result ==');
  console.log('stopReason:', result.stopReason);
  console.log('output:', JSON.stringify(result.output, null, 2));
} catch (error) {
  console.error('\n== failed ==');
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await (run.dispose?.() ?? Promise.resolve()).catch(() => {});
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
