import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import type { RuntimeTurnRecovery } from '@contracts';
import { WorkspaceStore } from './index.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(withRecordedResult = false) {
  const root = mkdtempSync(join(tmpdir(), 'fhd-assessment-resume-')); roots.push(root);
  let date = '2026-10-30T12:00:00.000Z';
  const store = new WorkspaceStore({ rootDirectory: root, now: () => new Date(date) });
  const personId = store.createPerson({ displayName: '合成断点成员', relation: '本人' }).id;
  const other = store.createPerson({ displayName: '其他合成成员', relation: '其他' }).id;
  const source = store.putSourceObject({ bytes: Buffer.from('合成资料'), displayName: '合成.txt', mediaType: 'text/plain' });
  const documentId = store.registerImportedDocument({ sourceObjectId: source.id, personId }).documentId;
  if (withRecordedResult) {
    const sourceSpanId = 'synthetic-original-section';
    store.saveSourceManifest({
      id: 'synthetic-manifest', sourceObjectId: source.id, sha256: source.sha256, mediaType: 'text/plain',
      originalDisplayName: '合成.txt', totalUnits: 1, coveredUnitIndexes: [0], normalizerVersion: 'synthetic-v1',
      conversionWarnings: [], createdAt: date, spans: [{
        id: sourceSpanId, documentId, spanKind: 'line', page: 1, blockId: null, lineStart: 1, lineEnd: 1,
        readability: 'clear', quote: '合成项目 12'
      }]
    });
    const acceptanceId = store.saveAcceptanceDecision({ method: 'auto', actor: 'policy', decision: 'accept',
      rulesVersion: 'synthetic', inputSignature: 'synthetic-result', outputHash: 'synthetic-result', reviewRef: null });
    store.publishFacts({ personId, documentId, documentCommitKey: 'synthetic-commit', expectedRevision: 0,
      changeSetHash: 'synthetic-result', summary: '合成报告', observations: [{
        conceptKey: '合成项目', rawText: '12', valueKind: 'numeric', decimalValue: '12', qualifier: 'eq', unit: null,
        referenceRange: null, clinicalDate: null, abnormalFlag: 'unknown', documentId, sourceSpanId, acceptanceId,
        specimen: null, method: null, bodySite: null, evidence: [{ sourceSpanId, quote: '合成项目 12' }]
      }] });
  }
  const accountFingerprint = 'synthetic-account';
  const consentId = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint, version: 1 });
  const jobId = store.createWaitingAuthBatch({ cutoff: date, initialStatus: 'queued', consentId,
    groups: [{ personId, documentIds: [documentId], inputSignature: 'synthetic', stage: 'analyze' }] }).jobIds[0]!;
  const claim = () => {
    expect(store.claimNextQueuedJob('synthetic', accountFingerprint)?.id).toBe(jobId);
    return { jobId, consentId, accountFingerprint, attemptId: store.startJobAttempt(jobId, 'synthetic', 'gpt-6.1-sol', 'medium') };
  };
  const guard = claim();
  store.markJobDocumentProcessed(jobId, documentId, 'published', guard);
  const db = new Database(store.databasePath);
  const checkpoint = () => JSON.parse((db.prepare('SELECT checkpoint_json FROM jobs WHERE id=?').get(jobId) as { checkpoint_json: string }).checkpoint_json);
  const runtime = (signature: string, completed: boolean) => {
    const initial: RuntimeTurnRecovery = { version: 1, phase: 'thread_starting', threadStarts: 1, turnStarts: 0,
      threadId: null, turnId: null, turnStartedAt: null, terminalStatus: null, connectionErrorCount: 0, connectionRecoveryStartedAt: null };
    store.saveRuntimeTurnRecovery(guard, signature, initial);
    const ready = { ...initial, phase: 'thread_ready' as const, threadId: `thread-${signature}` };
    store.saveRuntimeTurnRecovery(guard, signature, ready);
    const starting = { ...ready, phase: 'turn_starting' as const, turnStarts: 1, turnStartedAt: date };
    store.saveRuntimeTurnRecovery(guard, signature, starting);
    const running = { ...starting, phase: 'turn_running' as const, turnId: `turn-${signature}`, connectionErrorCount: completed ? 0 : 2 };
    store.saveRuntimeTurnRecovery(guard, signature, running);
    if (completed) store.saveRuntimeTurnRecovery(guard, signature, { ...running, phase: 'turn_terminal', terminalStatus: 'completed' });
    return running;
  };
  for (const signature of ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(64))) {
    const running = runtime(signature, true);
    const response = { threadId: running.threadId, turnId: running.turnId, output: { synthetic: signature } };
    store.saveAssessmentTurnCheckpoint({ guard, documentId, signature,
      output: { version: 1, signature, phase: 'response_saved', attempts: 1, response, responseHash: stableHash(response) } });
  }
  const unknownSignature = 'f'.repeat(64);
  const unknown = runtime(unknownSignature, false);
  const transmission = store.beginAiTransmission({ guard, documentId, stage: 'member_assessment' });
  store.finishAiTransmission(transmission, 'completed');
  const originalTurns = checkpoint().assessmentTurns;
  const point = join(root, 'recovery-points', 'daily-2026-10-31.db');
  await store.createDatabaseBackup(point);
  store.requestJobCancellation(jobId);
  store.finishJob(jobId, 'cancelled');
  store.finishJobAttempt({ attemptId: guard.attemptId, status: 'cancelled', errorCode: 'JOB_CANCELLED' });
  date = '2026-10-31T12:00:00.000Z';
  return { root, store, db, point, guard, jobId, personId, other, documentId, consentId, accountFingerprint,
    originalTurns, unknown, unknownSignature, checkpoint, claim, close: () => { db.close(); store.close(); } };
}

describe('停止后的综合缓存受校验恢复', () => {
  it('旧恢复点缺参考范围状态列时兼容已有事实，已记录状态变化时拒绝恢复回包', async () => {
    const f = await fixture(true);
    try {
      const prior = new Database(f.point);
      try {
        prior.exec('ALTER TABLE observation_revisions DROP COLUMN reference_details_json; PRAGMA user_version=45;');
      } finally { prior.close(); }
      expect(f.store.listAcceptedObservations(f.personId)).toHaveLength(1);
      expect(f.store.canRecoverStoppedAssessment(f.jobId)).toBe(true);
      f.db.prepare('UPDATE observation_revisions SET reference_details_json=?')
        .run(JSON.stringify({ referenceRangeStatus: 'pending_review' }));
      expect(f.store.canRecoverStoppedAssessment(f.jobId)).toBe(false);
    } finally { f.close(); }
  });

  it('确认只恢复自动备份缓存，完整回包逐字保留，未知请求原ID和预算不回滚', async () => {
    const f = await fixture();
    try {
      const persons = f.db.prepare('SELECT * FROM persons ORDER BY id').all();
      const attempts = f.db.prepare('SELECT * FROM job_attempts').all();
      expect(f.checkpoint().assessmentTurns).toBeUndefined();
      expect(f.store.canRecoverStoppedAssessment(f.jobId)).toBe(true);
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: f.accountFingerprint });
      expect(f.checkpoint().assessmentTurns).toEqual(f.originalTurns);
      expect(f.checkpoint().runtimeTurns[f.unknownSignature].state).toEqual({ ...f.unknown, phase: 'retry_authorized' });
      expect(f.checkpoint().cancelRequested).toBeUndefined();
      expect(f.db.prepare('SELECT * FROM persons ORDER BY id').all()).toEqual(persons);
      expect(f.db.prepare('SELECT * FROM job_attempts').all()).toEqual(attempts);
      expect(f.db.prepare('SELECT count(*) AS n FROM observations').get()).toEqual({ n: 0 });
      expect(() => f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: f.accountFingerprint })).toThrow();
      const guard = f.claim();
      expect(f.store.getAssessmentReferenceDate(guard, '2026-10-31')).toBe('2026-10-30');
      expect(() => f.store.assertAssessmentStartCheckpoint(guard, f.documentId, 'a'.repeat(64))).not.toThrow();
      expect(() => f.store.assertAssessmentStartCheckpoint(guard, f.documentId, 'changed-input')).toThrow('ASSESSMENT_CHECKPOINT_INPUT_CHANGED');
    } finally { f.close(); }
  });

  it.each(['wrong_account', 'stale_attempt', 'revoked', 'clinical_change', 'response_hash', 'foreign_document', 'foreign_person',
    'foreign_batch', 'foreign_workspace', 'scope_change', 'runtime_receipt', 'no_backup', 'symlink', 'no_confirmation'] as const)(
    '%s 时原子拒绝，既不恢复缓存也不派发', async mode => {
    const f = await fixture();
    try {
      if (mode === 'revoked') f.store.revokeConsent(f.consentId);
      if (mode === 'clinical_change') f.store.createManualNote({ personId: f.personId, kind: 'free_text', immutableText: '新增合成补充',
        effectiveDate: null, structuredFields: {}, expectedContextRevision: 0 });
      if (mode === 'no_backup') rmSync(f.point);
      if (mode === 'symlink') { rmSync(f.point); symlinkSync(f.store.databasePath, f.point); }
      if (['response_hash', 'foreign_document', 'foreign_person', 'foreign_batch', 'foreign_workspace', 'scope_change', 'runtime_receipt'].includes(mode)) {
        const old = new Database(f.point);
        try {
          old.pragma('foreign_keys = OFF'); // 合成损坏恢复点，验证入口拒绝而非依赖写入方。
          if (mode === 'foreign_person') old.prepare('UPDATE jobs SET person_id=? WHERE id=?').run(f.other, f.jobId);
          else if (mode === 'foreign_batch') old.prepare('UPDATE jobs SET batch_id=? WHERE id=?').run('foreign', f.jobId);
          else if (mode === 'foreign_workspace') old.prepare('UPDATE workspaces SET id=?').run('foreign-workspace');
          else {
            const saved = JSON.parse((old.prepare('SELECT checkpoint_json FROM jobs WHERE id=?').get(f.jobId) as { checkpoint_json: string }).checkpoint_json);
            const turn = saved.assessmentTurns['a'.repeat(64)];
            if (mode === 'response_hash') turn.output.response.output.synthetic = 'tampered';
            if (mode === 'foreign_document') turn.documentId = 'foreign';
            if (mode === 'runtime_receipt') { turn.output.response.turnId = 'foreign'; turn.output.responseHash = stableHash(turn.output.response); }
            if (mode === 'scope_change') saved.processedDocumentIds = [];
            old.prepare('UPDATE jobs SET checkpoint_json=? WHERE id=?').run(JSON.stringify(saved), f.jobId);
          }
        } finally { old.close(); }
      }
      const before = f.db.prepare('SELECT * FROM jobs').all();
      const audit = f.db.prepare('SELECT * FROM audit_events').all();
      expect(() => f.store.retryFailedJob(f.jobId, mode === 'no_confirmation' ? undefined : {
        attemptId: mode === 'stale_attempt' ? 'stale' : f.guard.attemptId,
        accountFingerprint: mode === 'wrong_account' ? 'different' : f.accountFingerprint })).toThrow();
      expect(f.db.prepare('SELECT * FROM jobs').all()).toEqual(before);
      expect(f.db.prepare('SELECT * FROM audit_events').all()).toEqual(audit);
    } finally { f.close(); }
  });

  it('损坏检查点不影响任务列表，普通取消仍不可自动恢复', async () => {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE jobs SET checkpoint_json=? WHERE id=?').run('{broken', f.jobId);
      expect(f.store.canRecoverStoppedAssessment(f.jobId)).toBe(false);
    } finally { f.close(); }
  });

  it('已完成任务的显式新分析使用新参考日，不被旧完成回包拦住', async () => {
    const f = await fixture();
    try {
      f.store.retryFailedJob(f.jobId, { attemptId: f.guard.attemptId, accountFingerprint: f.accountFingerprint });
      const first = f.claim();
      expect(f.store.getAssessmentReferenceDate(first, '2026-10-31')).toBe('2026-10-30');
      f.store.finishJob(f.jobId, 'completed_with_issues');
      f.store.finishJobAttempt({ attemptId: first.attemptId, status: 'completed_with_issues' });
      f.store.retryFailedJob(f.jobId);
      const next = f.claim();
      expect(f.store.getAssessmentReferenceDate(next, '2026-10-31')).toBe('2026-10-31');
      expect(() => f.store.assertAssessmentStartCheckpoint(next, f.documentId, 'new-input')).not.toThrow();
    } finally { f.close(); }
  });
});
