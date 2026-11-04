import { describe, expect, it, vi } from 'vitest';
import { stableHash } from '@core';
import type { AccountState } from '@contracts';
import type { PersonalWorkspaceService } from './workspace-service.js';
import { createJobRetryHandler } from './job-retry-ipc.js';

const account: AccountState = { status: 'connected', displayLabel: 'synthetic-recovery@example.test',
  quota: { status: 'available', primaryUsedPercent: 4, secondaryUsedPercent: null, resetsAt: null },
  runtimeVersion: 'synthetic', lastCheckedAt: '2026-01-03T00:00:00Z' };
function fixture() {
  const retryFailedJob = vi.fn<PersonalWorkspaceService['store']['retryFailedJob']>();
  const workspace = { store: { retryFailedJob } } as unknown as PersonalWorkspaceService;
  const deps = { validateSender: vi.fn(), getWorkspace: vi.fn(() => workspace as PersonalWorkspaceService | null),
    currentAccountState: vi.fn(() => account), isRebuildRunning: vi.fn(() => false),
    ensureRecoveryPointBeforeWrite: vi.fn(async () => undefined), runAvailableJobs: vi.fn() };
  return { ...deps, workspace, retryFailedJob, handler: createJobRetryHandler(deps) };
}
describe('正式断点恢复 IPC', () => {
  it('完整透传已确认的失败尝试，原账户绑定且先备份，不另建批次', async () => {
    const f = fixture();
    const result = await f.handler(null, { jobId: 'synthetic-job', unknownRequestRecovery: { attemptId: 'synthetic-attempt' } });
    expect(result).toEqual({ ok: true, data: { jobId: 'synthetic-job' } });
    expect(f.retryFailedJob).toHaveBeenCalledExactlyOnceWith('synthetic-job', { attemptId: 'synthetic-attempt',
      accountFingerprint: stableHash({ provider: 'codex-chatgpt', displayLabel: account.displayLabel }) },
    stableHash({ provider: 'codex-chatgpt', displayLabel: account.displayLabel }));
    expect(f.ensureRecoveryPointBeforeWrite.mock.invocationCallOrder[0]).toBeLessThan(f.retryFailedJob.mock.invocationCallOrder[0]!);
  });
  it('普通恢复同样透传当前账户，不能由排队动作绕过持久派发暂停', async () => {
    const f = fixture();
    expect(await f.handler(null, { jobId: 'synthetic-job' })).toMatchObject({ ok: true });
    expect(f.retryFailedJob).toHaveBeenCalledExactlyOnceWith('synthetic-job', undefined,
      stableHash({ provider: 'codex-chatgpt', displayLabel: account.displayLabel }));
  });
  it.each(['workspace', 'account', 'rebuild', 'backup'])('等待备份时%s变化不排队、不发资料', async change => {
    const f = fixture(); f.ensureRecoveryPointBeforeWrite.mockImplementation(async () => {
      if (change === 'workspace') f.getWorkspace.mockReturnValue(null);
      if (change === 'account') f.currentAccountState.mockReturnValue({ ...account, displayLabel: 'other@example.test' });
      if (change === 'rebuild') f.isRebuildRunning.mockReturnValue(true);
      if (change === 'backup') throw new Error('BACKUP_FAILED');
    });
    expect(await f.handler(null, { jobId: 'synthetic-job', unknownRequestRecovery: { attemptId: 'synthetic-attempt' } }))
      .toMatchObject({ ok: false });
    expect(f.retryFailedJob).not.toHaveBeenCalled(); expect(f.runAvailableJobs).not.toHaveBeenCalled();
  });
  it('未知字段或缺失败尝试不能降级为普通重试', async () => {
    const f = fixture();
    expect(await f.handler(null, { jobId: 'synthetic-job', unknownRequestRecovery: true })).toMatchObject({ ok: false });
    expect(f.ensureRecoveryPointBeforeWrite).not.toHaveBeenCalled(); expect(f.retryFailedJob).not.toHaveBeenCalled();
  });
});
