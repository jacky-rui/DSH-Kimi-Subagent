// 把插件对 DSH 共享包的 import 重定向到 test/stubs/，
// 这样可以在宿主之外单独验证 ACP 链路。
import { registerHooks } from 'node:module';

const stubs = {
  '@deepseek-ai/dsh-subagent': new URL('./stubs/dsh-subagent.mjs', import.meta.url).href,
  '@deepseek-ai/dsh-brand': new URL('./stubs/dsh-brand.mjs', import.meta.url).href,
  '@deepseek-ai/schemastery': new URL('./stubs/schemastery.mjs', import.meta.url).href,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = stubs[specifier];
    if (target !== undefined) return { url: target, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
