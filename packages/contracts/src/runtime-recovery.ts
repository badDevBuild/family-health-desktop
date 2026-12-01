import { z } from 'zod';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/);
/** 仅保存恢复所需回执、有限预算和固定诊断，不包含提示词、模型正文、路径或账户明文。 */
export const runtimeTurnRecoverySchema = z.object({
  version: z.literal(1),
  phase: z.enum(['thread_starting', 'thread_ready', 'turn_starting', 'turn_running', 'turn_terminal', 'retry_authorized', 'superseded']),
  threadStarts: z.number().int().min(1).max(3),
  turnStarts: z.number().int().min(0).max(3),
  threadId: identifier.nullable(),
  turnId: identifier.nullable(),
  turnStartedAt: z.string().datetime().nullable(),
  terminalStatus: z.enum(['completed', 'failed', 'interrupted']).nullable(),
  rejectedBeforeProcessing: z.literal(true).optional(),
  gatewayQueueRejectionCount: z.number().int().min(1).max(3).optional(),
  clientAbortedForDeviceSleep: z.literal(true).optional(),
  connectionErrorCount: z.number().int().min(0).max(1000),
  connectionRecoveryStartedAt: z.string().datetime().nullable()
}).strict().refine(state => (!['thread_ready', 'turn_starting', 'turn_running', 'turn_terminal', 'retry_authorized', 'superseded'].includes(state.phase) || state.threadId !== null)
  && (!['turn_running', 'turn_terminal'].includes(state.phase) || state.turnId !== null)
  && (state.phase !== 'turn_terminal' || state.terminalStatus !== null)
  && (!state.rejectedBeforeProcessing || state.phase === 'turn_terminal' && state.terminalStatus === 'failed')
  && (state.gatewayQueueRejectionCount === undefined
    || state.rejectedBeforeProcessing === true && state.gatewayQueueRejectionCount <= state.turnStarts)
  && (!state.clientAbortedForDeviceSleep || state.phase === 'turn_terminal' && state.terminalStatus === 'interrupted')
  && (state.phase !== 'superseded' || state.terminalStatus === null)
  && (state.turnStarts === 0 || state.turnStartedAt !== null), 'RUNTIME_RECOVERY_STATE_INVALID');
export type RuntimeTurnRecovery = z.infer<typeof runtimeTurnRecoverySchema>;

export const runtimeRecoveryDiagnosticSchema = z.object({
  kind: z.enum(['startup_sent', 'startup_reply', 'startup_error_reply', 'startup_waiting_late_reply',
    'startup_event_receipt', 'startup_unknown', 'startup_cancelled', 'startup_late_reply',
    'connection_retry', 'connection_content_resumed', 'connection_ignored_unmatched',
    'connection_ignored_unclassified', 'connection_budget_exhausted', 'state_probe', 'state_unknown', 'state_superseded',
    'structured_output_limit']),
  method: z.enum(['thread/start', 'turn/start', 'thread/read', 'error']).nullable(),
  requestId: z.number().int().positive().nullable(),
  elapsedMs: z.number().int().min(0).max(86_400_000),
  count: z.number().int().min(0).max(1000),
  threadId: identifier.nullable(),
  turnId: identifier.nullable(),
  failureCode: z.enum(['CODEX_CONNECTION_FAILED', 'CODEX_QUOTA_EXHAUSTED', 'CODEX_RATE_LIMITED',
    'CODEX_REQUEST_LIMITED_UNKNOWN', 'CODEX_MODEL_BUSY', 'CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED', 'OTHER']).nullable(),
  outputLimit: z.object({ reason: z.enum(['total_bytes', 'consecutive_whitespace']),
    observed: z.number().int().nonnegative(), limit: z.number().int().positive() }).strict().optional()
}).strict();
export type RuntimeRecoveryDiagnostic = z.infer<typeof runtimeRecoveryDiagnosticSchema>;
