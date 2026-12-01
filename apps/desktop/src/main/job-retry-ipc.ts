import { randomUUID } from 'node:crypto';
import { healthAccountFingerprint } from '@core';
import type { AccountState } from '@contracts';
import {
  extendedJobRetryInputSchema,
  type DynamicAiDataRecipient
} from '../../../../packages/contracts/src/ai-connection.js';
import type { PersonalWorkspaceService } from './workspace-service.js';

type RecipientAwareRetryFn = (
  jobId: string,
  unknownRecovery?: { attemptId: string; accountFingerprint: string },
  expectedAccount?: string,
  recipientReauthorization?: {
    confirmedDataRecipient: DynamicAiDataRecipient;
    accountFingerprint: string;
    consentVersion?: number;
  }
) => void;

/** 正式恢复入口：确认绑定失败尝试或接收方重授权，等待备份时不能切换工作区或账户。 */
export function createJobRetryHandler(dependencies: {
  validateSender(event: unknown): void;
  getWorkspace(): PersonalWorkspaceService | null;
  currentAccountState(): AccountState;
  currentDataRecipient?: () => DynamicAiDataRecipient;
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
      const input = extendedJobRetryInputSchema.parse(rawInput);
      if (
        input.confirmedDataRecipient !== undefined &&
        input.confirmedDataRecipient !== (dependencies.currentDataRecipient?.() ?? 'OpenAI/Codex')
      ) {
        throw new Error('CONSENT_RECIPIENT_MISMATCH');
      }
      const fingerprint = () => {
        const account = dependencies.currentAccountState();
        return account.status === 'connected' && account.displayLabel
          ? healthAccountFingerprint(account) : null;
      };
      const expectedAccount = fingerprint();
      if ((input.unknownRequestRecovery || input.confirmedDataRecipient !== undefined) && !expectedAccount) {
        throw new Error('CODEX_AUTH_REQUIRED');
      }
      await dependencies.ensureRecoveryPointBeforeWrite();
      if (dependencies.getWorkspace() !== workspace) throw new Error('WORKSPACE_CHANGED');
      if (dependencies.isRebuildRunning()) throw new Error('PROCESSING_REBUILD_BUSY');
      if (fingerprint() !== expectedAccount) throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
      const unknownRecovery = input.unknownRequestRecovery
        ? {
            attemptId: input.unknownRequestRecovery.attemptId,
            accountFingerprint: expectedAccount!
          }
        : undefined;
      if (input.confirmedDataRecipient !== undefined) {
        const retryWithRecipient = workspace.store.retryFailedJob.bind(workspace.store) as RecipientAwareRetryFn;
        retryWithRecipient(input.jobId, unknownRecovery, expectedAccount!, {
          confirmedDataRecipient: input.confirmedDataRecipient,
          accountFingerprint: expectedAccount!,
          ...(input.consentVersion !== undefined ? { consentVersion: input.consentVersion } : {})
        });
      } else {
        workspace.store.retryFailedJob(input.jobId, unknownRecovery, expectedAccount ?? undefined);
      }
      dependencies.runAvailableJobs(workspace);
      return { ok: true as const, data: { jobId: input.jobId } };
    } catch (error) {
      const code = error instanceof Error ? error.message : 'JOB_RETRY_FAILED';
      return { ok: false as const, error: { code, messageKey: 'jobs.retry_failed', retryable: false, correlationId: randomUUID() } };
    }
  };
}
