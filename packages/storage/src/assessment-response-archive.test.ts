import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import { WorkspaceStore } from './index.js';
import type { RuntimeTurnRecovery } from '@contracts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-assessment-archive-')); roots.push(root);
  const store = new WorkspaceStore({ rootDirectory: root });
  const personId = store.createPerson({ displayName: '合成留存成员', relation: '本人' }).id;
  const source = store.putSourceObject({ bytes: Buffer.from('合成资料'), displayName: '合成.txt', mediaType: 'text/plain' });
  const documentId = store.registerImportedDocument({ sourceObjectId: source.id, personId }).documentId;
  const accountFingerprint = 'synthetic';
  const consentId = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint, version: 1 });
  const jobId = store.createWaitingAuthBatch({ cutoff: new Date().toISOString(), initialStatus: 'queued', consentId,
    groups: [{ personId, documentIds: [documentId], inputSignature: 'synthetic', stage: 'analyze' }] }).jobIds[0]!;
  store.claimNextQueuedJob('synthetic', accountFingerprint);
  const guard = { jobId, consentId, accountFingerprint, attemptId: store.startJobAttempt(jobId, 'synthetic', 'gpt-6.1-sol', 'medium') };
  const transmissionId = store.beginAiTransmission({ guard, documentId, stage: 'focused_review' });
  const state: RuntimeTurnRecovery = { version: 1, phase: 'turn_terminal', threadStarts: 1, turnStarts: 1,
    threadId: 'synthetic-thread', turnId: 'synthetic-turn', turnStartedAt: new Date().toISOString(), terminalStatus: 'completed',
    connectionErrorCount: 0, connectionRecoveryStartedAt: null };
  // 合成运行时按正式状态接口登记真实完成身份；不读取家庭工作区。
  store.saveRuntimeTurnRecovery(guard, 'a'.repeat(64), state);
  const input = { guard, documentId, transmissionId, stage: 'focused_review', inputSignature: 'b'.repeat(64),
    requestSignature: 'c'.repeat(64), promptHash: 'd'.repeat(64), outputSchema: { type: 'object' },
    threadId: state.threadId!, turnId: state.turnId!, rawOutput: ' { "resultsByTarget": {"target": {"verdict":"pass"}} }\n' };
  const db = new Database(store.databasePath);
  return { store, db, guard, input, close: () => { db.close(); store.close(); } };
}
describe('综合完整原始回包留存', () => {
  it('发布清理缓存后及重新打开库仍逐字保留，所有pass决定和回执均可核查', () => {
    const f = fixture();
    try {
      f.store.archiveAssessmentResponse(f.input);
      f.store.archiveAssessmentResponse(f.input);
      const response = { threadId: f.input.threadId, turnId: f.input.turnId, output: JSON.parse(f.input.rawOutput) };
      f.store.saveAssessmentTurnCheckpoint({ guard: f.guard, documentId: f.input.documentId,
        signature: f.input.requestSignature, output: { phase: 'response_saved', response, responseHash: stableHash(response) } });
      f.store.finishAssessmentTransmission({ ...f.input, output: response.output });
      f.store.finishJob(f.guard.jobId, 'completed_with_issues');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'completed_with_issues' });
      const checkpoint = f.db.prepare('SELECT checkpoint_json FROM jobs WHERE id=?').get(f.guard.jobId) as { checkpoint_json: string };
      expect(JSON.parse(checkpoint.checkpoint_json).assessmentTurns).toBeUndefined();
      const rows = f.db.prepare('SELECT * FROM assessment_response_archives').all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ raw_output: f.input.rawOutput,
        raw_output_hash: createHash('sha256').update(f.input.rawOutput).digest('hex') });
      expect(f.db.prepare('SELECT * FROM ai_transmission_receipts').get()).toMatchObject({
        thread_id: f.input.threadId, turn_id: f.input.turnId, output_hash: stableHash(response.output) });
      const reopened = new Database(f.store.databasePath, { readonly: true });
      expect(reopened.prepare('SELECT raw_output FROM assessment_response_archives').get()).toEqual({ raw_output: f.input.rawOutput });
      reopened.close();
    } finally { f.close(); }
  });
  it('坏JSON仍保留真实文本；同请求回包冲突拒绝，不覆盖既有证据', () => {
    const f = fixture();
    try {
      f.input.rawOutput = '{broken'; f.store.archiveAssessmentResponse(f.input);
      expect(() => f.store.archiveAssessmentResponse({ ...f.input, rawOutput: '{different' })).toThrow('ARCHIVE_CONFLICT');
      expect(f.db.prepare('SELECT raw_output FROM assessment_response_archives').get()).toEqual({ raw_output: '{broken' });
    } finally { f.close(); }
  });
  it.each(['wrong_turn', 'wrong_transmission', 'wrong_consent', 'wrong_stage', 'cancelled'] as const)(
    '%s不允许迟到写入或冒用完成证明', mode => {
      const f = fixture();
      try {
        if (mode === 'wrong_turn') f.input.turnId = 'foreign';
        if (mode === 'wrong_transmission') f.input.transmissionId = 'foreign';
        if (mode === 'wrong_consent') f.input.guard = { ...f.guard, consentId: 'foreign' };
        if (mode === 'wrong_stage') f.input.stage = 'extract';
        if (mode === 'cancelled') f.store.requestJobCancellation(f.guard.jobId);
        expect(() => f.store.archiveAssessmentResponse(f.input)).toThrow();
        expect(f.db.prepare('SELECT * FROM assessment_response_archives').all()).toHaveLength(0);
      } finally { f.close(); }
    });
  it('显式撤权清理敏感原文，普通完成不会清理', () => {
    const f = fixture();
    try {
      f.store.archiveAssessmentResponse(f.input); f.store.revokeConsent(f.guard.consentId);
      expect(f.db.prepare('SELECT * FROM assessment_response_archives').all()).toHaveLength(0);
    } finally { f.close(); }
  });
  it('过期清理遇到带发送收据的尝试时只脱敏保留，不违反外键', () => {
    const f = fixture();
    try {
      f.store.finishAiTransmission(f.input.transmissionId, 'completed');
      f.store.finishJob(f.guard.jobId, 'failed');
      f.store.finishJobAttempt({ attemptId: f.guard.attemptId, status: 'failed', errorCode: 'CODEX_CONNECTION_FAILED' });
      const future = new Date(Date.now() + 365 * 86_400_000).toISOString();
      expect(() => f.store.cleanupTerminalTaskAttempts(future)).not.toThrow();
      expect(f.db.prepare('SELECT model, error_code FROM job_attempts WHERE id=?').get(f.guard.attemptId))
        .toEqual({ model: null, error_code: null });
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM ai_transmissions WHERE attempt_id=?').get(f.guard.attemptId))
        .toEqual({ n: 1 });
    } finally { f.close(); }
  });
});
