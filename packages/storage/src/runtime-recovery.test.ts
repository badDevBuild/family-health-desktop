import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeTurnRecovery } from '@contracts';
import { stableHash } from '@core';
import { WorkspaceStore } from './index.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{ recursive: true, force: true }); });
function setup() {
  const root = mkdtempSync(join(tmpdir(),'runtime-recovery-ledger-')); roots.push(root);
  let store = new WorkspaceStore({ rootDirectory: root });
  const person = store.createPerson({ displayName: '合成恢复成员', relation: '本人' });
  const source = store.putSourceObject({ bytes: Buffer.from('合成原件'), mediaType: 'text/plain', displayName: 'synthetic.txt' });
  const documentId = store.registerImportedDocument({ sourceObjectId: source.id, personId: person.id }).documentId;
  const consentId = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [person.id],
    accountFingerprint: 'synthetic-account', version: 1 });
  const jobId = store.createWaitingAuthBatch({ cutoff: new Date().toISOString(), initialStatus: 'queued', consentId,
    groups: [{ personId: person.id, documentIds: [documentId], inputSignature: 'synthetic-input' }] }).jobIds[0]!;
  const claim = () => {
    store.claimNextQueuedJob('synthetic-runner','synthetic-account');
    const attemptId = store.startJobAttempt(jobId,'synthetic-runtime','gpt-6.1-sol','medium');
    return { jobId, attemptId, consentId, accountFingerprint: 'synthetic-account' };
  };
  const guard = claim(); const signature = 'c'.repeat(64);
  const initial: RuntimeTurnRecovery = { version: 1, phase: 'thread_starting', threadStarts: 1, turnStarts: 0,
    threadId: null, turnId: null, turnStartedAt: null, terminalStatus: null,
    connectionErrorCount: 0, connectionRecoveryStartedAt: null };
  return { get store() { return store; }, guard, signature, initial, jobId, claim,
    resume() {
      store.finishJob(jobId,'failed'); store.finishJobAttempt({ attemptId: guard.attemptId, status: 'failed', errorCode: 'CODEX_RPC_TIMEOUT:turn/start' });
      store.close(); store = new WorkspaceStore({ rootDirectory: root });
      store.retryFailedJob(jobId); return claim();
    } };
}
describe('启动恢复的持久范围与预算', () => {
  it('明确拒绝入队的直连请求可按同一签名重试，断开的请求仍不能直接重发', () => {
    const f = setup();
    try {
      const started: RuntimeTurnRecovery = { ...f.initial, phase: 'turn_starting', threadId: 'api-pending-fixture',
        turnStarts: 1, turnStartedAt: new Date().toISOString() };
      const rejected: RuntimeTurnRecovery = { ...started, phase: 'turn_terminal', terminalStatus: 'failed', turnId: 'api-rejected-fixture' };
      const next: RuntimeTurnRecovery = { ...started, threadStarts: 2, turnStarts: 2 };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, started);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, rejected);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, next)).toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      const acknowledged = 'a'.repeat(64);
      f.store.saveRuntimeTurnRecovery(f.guard, acknowledged, started);
      f.store.saveRuntimeTurnRecovery(f.guard, acknowledged, { ...rejected, rejectedBeforeProcessing: true });
      f.store.saveRuntimeTurnRecovery(f.guard, acknowledged, next);
      expect(f.store.getRuntimeTurnRecovery(f.guard, acknowledged)).toEqual(next);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, acknowledged, next)).not.toThrow();
    } finally { f.store.close(); }
  });

  it('本机休眠中止的直连请求只可从原签名和原预算继续', () => {
    const f = setup();
    try {
      const sent: RuntimeTurnRecovery = { ...f.initial, phase: 'turn_starting', threadId: 'api-pending-sample',
        turnStarts: 1, turnStartedAt: new Date().toISOString() };
      const aborted: RuntimeTurnRecovery = { ...sent, phase: 'turn_terminal', terminalStatus: 'interrupted',
        turnId: 'api-aborted-sample', clientAbortedForDeviceSleep: true };
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, aborted))
        .toThrow('RUNTIME_RECOVERY_BUDGET_RESET');
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, sent);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, aborted);
      f.store.requeueJobAfterDeviceSleep({ guard: f.guard, analysisAiPreferences: { modelId: 'gpt-6.1-sol', reasoningEffort: 'medium' } });
      const guard = f.claim();
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toEqual(aborted);
      const next = { ...sent, threadStarts: 2, turnStarts: 2 };
      expect(() => f.store.saveRuntimeTurnRecovery(guard, f.signature, { ...next, threadId: 'api-other-request' }))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.saveRuntimeTurnRecovery(guard, f.signature, next);
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toEqual(next);
    } finally { f.store.close(); }
  });

  it('App 退出后的未知直连请求经明确确认后可按原签名补跑一次', () => {
    const f = setup();
    try {
      const sent: RuntimeTurnRecovery = { ...f.initial, phase: 'turn_starting', threadId: 'api-pending-fixture',
        turnStarts: 1, turnStartedAt: new Date().toISOString() };
      const next = { ...sent, threadStarts: 2, turnStarts: 2 };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, sent);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, next)).toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.finishJob(f.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'APP_RESTART_INTERRUPTED' });
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: f.guard.accountFingerprint });
      const guard = f.claim();
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toMatchObject({ phase: 'retry_authorized', turnStarts: 1 });
      f.store.saveRuntimeTurnRecovery(guard, f.signature, next);
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toEqual(next);
      expect(() => f.store.saveRuntimeTurnRecovery(guard, f.signature, { ...next, threadStarts: 3, turnStarts: 3 }))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
    } finally { f.store.close(); }
  });

  it('复核中断且缺真实回执时只确认最后一个复核请求，保留已处理的提取失败记录', () => {
    const f = setup();
    try {
      const sent: RuntimeTurnRecovery = { ...f.initial, phase: 'turn_starting', threadId: 'api-pending-fixture',
        turnStarts: 1, turnStartedAt: new Date().toISOString() };
      const failed: RuntimeTurnRecovery = { ...sent, phase: 'turn_terminal',
        terminalStatus: 'failed', turnId: 'api-failed-fixture' };
      const extraction = 'e'.repeat(64);
      const review = stableHash({ stage: 'P04', images: [] });
      f.store.saveRuntimeTurnRecovery(f.guard, extraction, sent);
      f.store.saveRuntimeTurnRecovery(f.guard, extraction, failed);
      f.store.updateJobStage(f.jobId, 'review_derived');
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, sent, review);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, failed, review);
      const next = { ...sent, threadStarts: 2, turnStarts: 2 };
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, next, review))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.finishJob(f.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'CODEX_CONNECTION_FAILED' });
      expect(f.store.listStoredJobs()[0]!.recoveryConfirmation).toEqual({ attemptId: f.guard.attemptId, requestCount: 1 });
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: f.guard.accountFingerprint });
      const guard = f.claim();
      expect(f.store.getRuntimeTurnRecovery(guard, extraction)).toEqual(failed);
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature, review)).toMatchObject({
        phase: 'retry_authorized', terminalStatus: null, turnStarts: 1
      });
      const probe = 'd'.repeat(64);
      expect(f.store.getRuntimeTurnRecovery(guard, probe)).toBeNull();
      expect(() => f.store.getRuntimeTurnRecovery(guard, probe, review)).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      f.store.saveRuntimeTurnRecovery(guard, f.signature, next, review);
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature, review)).toEqual(next);
    } finally { f.store.close(); }
  });

  it('只有明确恢复授权能为容量重分组让出旧未知请求，原回执与预算不能伪造或复活', () => {
    const f = setup();
    try {
      const operation = 'synthetic-review';
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial, operation);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, ready, operation);
      const sent = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, sent, operation);
      const running = { ...sent, phase: 'turn_running' as const, turnId: 'owned-turn', connectionErrorCount: 8 };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, running, operation);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, { ...running, phase: 'superseded' }, operation))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.finishJob(f.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'CODEX_CONNECTION_FAILED' });
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: 'synthetic-account' });
      const guard = f.claim();
      expect(() => f.store.getRuntimeTurnRecovery(guard, 'e'.repeat(64), operation)).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      expect(() => f.store.saveRuntimeTurnRecovery(guard, f.signature,
        { ...running, phase: 'superseded', threadId: 'different-thread' }, operation)).toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.saveRuntimeTurnRecovery(guard, f.signature, { ...running, phase: 'superseded' }, operation);
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toMatchObject({ terminalStatus: null, connectionErrorCount: 8,
        turnId: 'owned-turn', threadId: 'owned-thread', turnStarts: 1 });
      expect(f.store.getRuntimeTurnRecovery(guard, 'e'.repeat(64), operation)).toBeNull();
      expect(() => f.store.saveRuntimeTurnRecovery(guard, f.signature, { ...running, phase: 'turn_terminal', terminalStatus: 'failed' }, operation))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.saveRuntimeTurnRecovery(guard, 'e'.repeat(64), f.initial, operation);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, 'e'.repeat(64), f.initial, operation)).toThrow();
    } finally { f.store.close(); }
  });
  it('确认只绑定当前失败尝试和原账户，保留预算和旧请求审计，不能伪造失败终态', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, ready);
      const sent = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, sent);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard, f.signature, { ...sent, phase: 'retry_authorized' }))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      f.store.finishJob(f.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'CODEX_REQUEST_LIMITED_UNKNOWN' });
      expect(f.store.listStoredJobs()[0]!.recoveryConfirmation).toEqual({ attemptId: f.guard.attemptId, requestCount: 1 });
      expect(() => f.store.retryFailedJob(f.jobId, { attemptId: 'stale', accountFingerprint: 'synthetic-account' }))
        .toThrow('RUNTIME_RECOVERY_CONFIRMATION_STALE');
      expect(() => f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: 'other-account' }))
        .toThrow('JOB_AUTH_ACCOUNT_CHANGED');
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: 'synthetic-account' });
      expect(() => f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: 'synthetic-account' }))
        .toThrow('JOB_NOT_RETRYABLE');
      const guard = f.claim();
      expect(f.store.getRuntimeTurnRecovery(guard, f.signature)).toEqual({ ...sent, phase: 'retry_authorized' });
      f.store.saveRuntimeTurnRecovery(guard, f.signature, { ...f.initial, threadStarts: 2, turnStarts: 1,
        turnStartedAt: sent.turnStartedAt });
      const db = new Database(f.store.databasePath, { readonly: true });
      const audit = db.prepare("SELECT summary FROM audit_events WHERE event_type='runtime_recovery.explicit_restart_authorized'").all() as Array<{summary:string}>;
      db.close(); expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0]!.summary)).toMatchObject({ attemptId: f.guard.attemptId, priorState: sent });
    } finally { f.store.close(); }
  });
  it('失败重开保留请求状态和次数，不能把未知已发送变成新请求', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,f.initial);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,ready);
      const sent = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,sent);
      const resumed = f.resume();
      expect(f.store.getRuntimeTurnRecovery(resumed,f.signature)).toEqual(sent);
      expect(() => f.store.saveRuntimeTurnRecovery(resumed,f.signature,{ ...f.initial, threadStarts: 2 }))
        .toThrow('RUNTIME_RECOVERY_UNSAFE_RESEND');
      expect(() => f.store.saveRuntimeTurnRecovery(resumed,f.signature,f.initial)).toThrow('RUNTIME_RECOVERY_BUDGET_RESET');
      expect(f.store.getRuntimeTurnRecovery(resumed,'d'.repeat(64))).toBeNull();
    } finally { f.store.close(); }
  });
  it('旧attempt或错误账户不能取回或改写状态，连接次数不会因内容恢复而归零', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,f.initial);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,ready);
      const sent = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,sent);
      const running = { ...sent, phase: 'turn_running' as const, turnId: 'owned-turn', connectionErrorCount: 3 };
      f.store.saveRuntimeTurnRecovery(f.guard,f.signature,running);
      expect(() => f.store.saveRuntimeTurnRecovery(f.guard,f.signature,{ ...running, connectionErrorCount: 0 })).toThrow('RUNTIME_RECOVERY_BUDGET_RESET');
      expect(() => f.store.getRuntimeTurnRecovery({ ...f.guard, accountFingerprint: 'wrong-account' },f.signature)).toThrow();
      const resumed = f.resume();
      expect(() => f.store.getRuntimeTurnRecovery(f.guard,f.signature)).toThrow();
      expect(f.store.getRuntimeTurnRecovery(resumed,f.signature)?.connectionErrorCount).toBe(3);
    } finally { f.store.close(); }
  });
  it('固定诊断可追溯请求及阶段，但不能存自由错误、模型输出或路径', () => {
    const f = setup();
    try {
      const event = { kind: 'startup_waiting_late_reply' as const, method: 'turn/start' as const, requestId: 5,
        elapsedMs: 20_000, count: 0, threadId: 'owned-thread', turnId: null, failureCode: null };
      f.store.recordRuntimeRecoveryDiagnostic(f.guard,f.signature,event);
      f.store.recordRuntimeRecoveryDiagnostic(f.guard,f.signature,event);
      expect(() => f.store.recordRuntimeRecoveryDiagnostic(f.guard,f.signature,{ ...event, message: '不应保存正文' } as typeof event)).toThrow();
      const db = new Database(f.store.databasePath,{ readonly: true });
      try {
        const rows = db.prepare("SELECT summary FROM audit_events WHERE event_type='runtime_recovery'").all() as Array<{summary:string}>;
        expect(rows).toHaveLength(1); expect(JSON.parse(rows[0]!.summary)).toMatchObject(event);
        expect(JSON.stringify(rows)).not.toContain('不应保存正文');
      } finally { db.close(); }
    } finally { f.store.close(); }
  });
  it('两个报告共享原页像素时可分别派发，同一报告仍拒绝在未知回执期间更换输入', () => {
    const f = setup();
    try {
      const legacy = 'same-image-operation';
      const first = 'first-document-operation';
      const second = 'second-document-operation';
      const changed = 'e'.repeat(64);
      const other = 'f'.repeat(64);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial, first, legacy);
      expect(f.store.getRuntimeTurnRecovery(f.guard, other, second, legacy)).toBeNull();
      f.store.saveRuntimeTurnRecovery(f.guard, other, f.initial, second, legacy);
      expect(f.store.getRuntimeTurnRecovery(f.guard, f.signature, first, legacy)).toEqual(f.initial);
      expect(f.store.getRuntimeTurnRecovery(f.guard, other, second, legacy)).toEqual(f.initial);
      expect(() => f.store.getRuntimeTurnRecovery(f.guard, changed, first, legacy)).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      expect(() => f.store.getRuntimeTurnRecovery(f.guard, f.signature, second, legacy)).toThrow('RUNTIME_RECOVERY_SCOPE_MISMATCH');
    } finally { f.store.close(); }
  });

  it('升级后按完整请求签名继续旧未知操作，诚实保留门禁和原预算', () => {
    const f = setup();
    try {
      const legacy = 'old-operation';
      const scoped = 'bound-document-operation';
      const other = 'e'.repeat(64);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial, legacy);
      const pending = { ...f.initial, threadId: 'api-pending-unchanged', phase: 'turn_starting' as const,
        threadStarts: 1, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, { ...pending, phase: 'thread_ready', turnStarts: 0,
        turnStartedAt: null }, legacy);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, pending, legacy);
      expect(() => f.store.getRuntimeTurnRecovery(f.guard, other, scoped, legacy)).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      expect(f.store.getRuntimeTurnRecovery(f.guard, f.signature, scoped, legacy)).toEqual(pending);
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, pending, scoped, legacy);
      expect(() => f.store.getRuntimeTurnRecovery(f.guard, other, scoped, legacy)).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      expect(f.store.getRuntimeTurnRecovery(f.guard, other, 'different-document', legacy)).toBeNull();
    } finally { f.store.close(); }
  });

  it('同一操作回执未知时，改提示词或版本不能绕过绑定再次发送', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial, 'operation-hash');
      expect(() => f.store.getRuntimeTurnRecovery(f.guard, 'e'.repeat(64), 'operation-hash')).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
      expect(f.store.getRuntimeTurnRecovery(f.guard, 'e'.repeat(64), 'different-operation')).toBeNull();
      const resumed = f.resume();
      expect(() => f.store.saveRuntimeTurnRecovery(resumed, 'e'.repeat(64), f.initial, 'operation-hash')).toThrow('RUNTIME_RECOVERY_INPUT_CHANGED');
    } finally { f.store.close(); }
  });
  it('失败后迟到启动回执仅补齐所属轮次ID，撤权后不能写入', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, ready);
      const starting = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, starting);
      f.store.finishJob(f.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'CODEX_RPC_TIMEOUT:turn/start' });
      expect(f.store.saveRuntimeLateStartReceipt(f.guard, f.signature, 'foreign-thread', 'owned-turn')).toBe(false);
      expect(f.store.saveRuntimeLateStartReceipt(f.guard, f.signature, 'owned-thread', 'owned-turn')).toBe(true);
      expect(f.store.saveRuntimeLateStartReceipt(f.guard, f.signature, 'owned-thread', 'another-turn')).toBe(false);
      f.store.revokeConsent(f.guard.consentId);
      expect(f.store.saveRuntimeLateStartReceipt(f.guard, f.signature, 'owned-thread', 'owned-turn')).toBe(false);
    } finally { f.store.close(); }
  });
  it('新attempt接管后，旧attempt的迟到回执不能修改新恢复状态', () => {
    const f = setup();
    try {
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, f.initial);
      const ready = { ...f.initial, phase: 'thread_ready' as const, threadId: 'owned-thread' };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, ready);
      const starting = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: new Date().toISOString() };
      f.store.saveRuntimeTurnRecovery(f.guard, f.signature, starting);
      const resumed = f.resume();
      expect(f.store.saveRuntimeLateStartReceipt(f.guard, f.signature, 'owned-thread', 'late-turn')).toBe(false);
      expect(f.store.getRuntimeTurnRecovery(resumed, f.signature)).toEqual(starting);
    } finally { f.store.close(); }
  });
});
