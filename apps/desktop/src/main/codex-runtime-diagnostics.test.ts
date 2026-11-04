import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordRuntimeLifecycle, safeRuntimeCloseCode } from './codex-runtime-diagnostics.js';

describe('运行时退出的固定诊断', () => {
  it('保留已知协议原因及退出信号，不记录自由错误正文', () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-diagnostic-'));
    try {
      recordRuntimeLifecycle(root, 'exit', safeRuntimeCloseCode(new Error('CODEX_RPC_FRAME_TOO_LARGE')), { code: null, signal: 'SIGTERM' });
      recordRuntimeLifecycle(root, 'closed', safeRuntimeCloseCode(new Error('private-body-secret')), { code: 'private-body-secret', signal: 'private-body-secret' });
      const text = readFileSync(join(root, 'health-runtime-lifecycle.jsonl'), 'utf8');
      expect(text).not.toContain('private-body-secret');
      expect(JSON.parse(text.split('\n')[0]!)).toMatchObject({ cause: 'CODEX_RPC_FRAME_TOO_LARGE', code: null, signal: 'SIGTERM' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
