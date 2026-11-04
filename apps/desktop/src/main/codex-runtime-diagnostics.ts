import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const codes = new Set(['CODEX_RPC_FRAME_TOO_LARGE', 'CODEX_STDOUT_CLOSED', 'CODEX_RPC_SHUTDOWN',
  'CODEX_RUNTIME_EXITED', 'CODEX_RUNTIME_START_FAILED', 'CODEX_RUNTIME_TRANSPORT_CLOSED']);
export function safeRuntimeCloseCode(error: unknown): string {
  return error instanceof Error && codes.has(error.message) ? error.message : 'CODEX_RUNTIME_TRANSPORT_CLOSED';
}

/** 只存固定分类、退出码和信号；不写 stderr、模型输出、账户或原始错误。 */
export function recordRuntimeLifecycle(directory: string, event: 'closed' | 'exit' | 'spawn_error',
  cause: string | null, detail?: { code?: unknown; signal?: unknown }): void {
  const code = typeof detail?.code === 'number' && Number.isSafeInteger(detail.code) ? detail.code : null;
  const signal = typeof detail?.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(detail.signal) ? detail.signal : null;
  const record = { at: new Date().toISOString(), event, cause: cause && codes.has(cause) ? cause : null, code, signal };
  try {
    const path = join(directory, 'health-runtime-lifecycle.jsonl');
    if (existsSync(path) && statSync(path).size > 256 * 1024) renameSync(path, `${path}.previous`);
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch { /* 诊断写入失败不能吞掉原故障或触发新的模型请求。 */ }
}
