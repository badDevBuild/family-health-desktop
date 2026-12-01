import { describe, expect, it, vi } from 'vitest';
import type { AccountState } from '@contracts';
import type { WorkspaceStore } from '@storage';
import { healthAccountFingerprint } from '@core';
import { requeueCurrentAccountWaitingJobs } from './account-job-recovery.js';

describe('账户与接收方变更恢复 (account-job-recovery)', () => {
  const connectedApiState: AccountState = {
    provider: 'direct_api' as AccountState['provider'],
    status: 'connected',
    displayLabel: 'Google/Gemini API · 已配置密钥',
    quota: { status: 'unknown', primaryUsedPercent: null, secondaryUsedPercent: null, resetsAt: null },
    runtimeVersion: 'https-direct',
    lastCheckedAt: '2026-11-11T00:00:00Z'
  };

  it('在已连接状态下恢复 waiting_auth 任务，并在显式传入新接收方授权时恢复 CONSENT_RECIPIENT_MISMATCH 任务', () => {
    const bindPendingAutomaticUploads = vi.fn(() => 1);
    const requeueWaitingJobs = vi.fn(() => 2);
    const requeueRecipientMismatchJobs = vi.fn(() => 3);

    const store = {
      bindPendingAutomaticUploads,
      requeueWaitingJobs,
      requeueRecipientMismatchJobs
    } as unknown as WorkspaceStore;

    const fp = healthAccountFingerprint(connectedApiState);
    const count = requeueCurrentAccountWaitingJobs(store, () => connectedApiState, {
      confirmedDataRecipient: 'Google/Gemini API',
      consentVersion: 1
    });

    expect(count).toBe(6);
    expect(bindPendingAutomaticUploads).toHaveBeenCalledExactlyOnceWith(fp);
    expect(requeueWaitingJobs).toHaveBeenCalledExactlyOnceWith('waiting_auth', fp);
    expect(requeueRecipientMismatchJobs).toHaveBeenCalledExactlyOnceWith('Google/Gemini API', fp, 1);
  });
});
