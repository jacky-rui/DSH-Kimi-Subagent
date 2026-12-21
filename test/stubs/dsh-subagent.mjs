// 测试替身：只实现本插件真正用到的那几个导出，语义与共享包保持一致。
// 注意：`settleRunResult` 的「永不 reject」与 `subprocessRunHandle.dispose` 的
// 单次幂等语义必须与 @deepseek-ai/dsh-subagent 对齐，否则宿主外测试会给出
// 与真实宿主不同的结论。
import { statSync } from 'node:fs';

export const NO_START_CAPABILITIES = Object.freeze({
  depthLimit: false,
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  inheritsParentContext: false,
});

export function assertUsableCwd(label, what, cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error(`${label}: ${what} is missing`);
  const stat = statSync(cwd);
  if (!stat.isDirectory()) throw new Error(`${label}: ${what} is not a directory`);
  return cwd;
}

export function assertPositiveFinite(label, key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label}: ${key} must be a positive finite number`);
  }
}

/** 与共享包相同：结果永不 reject；取消结算为 aborted；诊断只在失败时附带。 */
export function settleRunResult(parts) {
  return Promise.resolve()
    .then(() => parts.attempt())
    .then(
      (result) => (parts.cancelled() ? { output: parts.collectOutput(), stopReason: 'aborted' } : result),
      (error) => {
        if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' };
        try {
          parts.onError?.(error, 'error');
        } catch {
          /* diagnostic sink failures are contained */
        }
        const diagnostic = parts.collectDiagnostic?.();
        return {
          output: parts.collectOutput(),
          ...(diagnostic === undefined ? {} : { diagnostic }),
          stopReason: 'error',
        };
      },
    )
    .finally(() => parts.signal.removeEventListener('abort', parts.onAbort));
}

/** 与共享包相同：dispose 幂等，先撤监听、再取消、最后拆进程。 */
export function subprocessRunHandle(parts) {
  let disposal;
  return {
    id: parts.id,
    result: parts.result,
    dispose() {
      if (disposal !== undefined) return disposal;
      parts.signal.removeEventListener('abort', parts.onAbort);
      parts.requestCancel();
      disposal = parts.teardown();
      return disposal;
    },
  };
}
