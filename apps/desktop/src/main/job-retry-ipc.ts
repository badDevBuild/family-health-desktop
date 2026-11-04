import { randomUUID } from 'node:crypto';
import { stableHash } from '@core';
import { jobRetryInputSchema, type AccountState } from '@contracts';
import type { PersonalWorkspaceService } from './workspace-service.js';

/** 正式恢复入口：确认绑定失败尝试，等待备份时不能切换工作区或账户。 */
export function createJobRetryHandler(dependencies: {
  validateSender(event: unknown): void;
  getWorkspace(): PersonalWorkspaceService | null;
  currentAccountState(): AccountState;
  isRebuildRunning(): boolean;
  ensureRecoveryPointBeforeWrite(): Promise<unknown>;
  runAvailableJobs(workspace: PersonalWorkspaceService): void;
}) {
  return async (event: unknown, rawInput: unknown) => {
    dependencies.validateSender(event);
    try {
      const workspace = dependencies.getWorkspace();
      if (!workspace) throw new Error('PERSONAL_WORKSPACE_REQUIRED');
      if (dependencies.isRebuildRunning()) throw new Error('PROCESSING_REBUILD_BUSY');
      const input = jobRetryInputSchema.parse(rawInput);
      const fingerprint = () => {
        const account = dependencies.currentAccountState();
        return account.status === 'connected' && account.displayLabel
          ? stableHash({ provider: 'codex-chatgpt', displayLabel: account.displayLabel }) : null;
      };
      const expectedAccount = fingerprint();
      if (input.unknownRequestRecovery && !expectedAccount) throw new Error('CODEX_AUTH_REQUIRED');
      await dependencies.ensureRecoveryPointBeforeWrite();
      if (dependencies.getWorkspace() !== workspace) throw new Error('WORKSPACE_CHANGED');
      if (dependencies.isRebuildRunning()) throw new Error('PROCESSING_REBUILD_BUSY');
      if (fingerprint() !== expectedAccount) throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
      workspace.store.retryFailedJob(input.jobId, input.unknownRequestRecovery ? {
        attemptId: input.unknownRequestRecovery.attemptId, accountFingerprint: expectedAccount!
      } : undefined, expectedAccount ?? undefined);
      dependencies.runAvailableJobs(workspace);
      return { ok: true as const, data: { jobId: input.jobId } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'JOB_RETRY_FAILED';
      return { ok: false as const, error: { code, messageKey: 'jobs.retry_failed', retryable: false, correlationId: randomUUID() } };
    }
  };
}
