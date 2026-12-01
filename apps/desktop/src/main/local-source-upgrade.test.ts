import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import { buildImageManifest, prepareOriginalSource } from '@ingestion';
import { stableHash } from '@core';
import { PersonalWorkspaceService } from './workspace-service.js';
import { DocumentExtractionPipeline } from './processing-pipeline.js';
import { DirectOriginalExtractionPipeline } from './direct-original-extraction.js';
import { encodeDirectOriginalReading } from './direct-original-wire.js';

const services: PersonalWorkspaceService[] = [];
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const service of services.splice(0)) service.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(committed: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'family-health-source-upgrade-synthetic-'));
  roots.push(root);
  const service = new PersonalWorkspaceService(root, '合成升级工作区');
  services.push(service);
  const personId = service.ensurePrimaryMember({ displayName: '合成成员', relation: '本人' });
  const canvas = createCanvas(360, 160);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black'; ctx.font = '24px sans-serif'; ctx.fillText('QZ-7   27 U/L', 12, 85);
  const bytes = canvas.toBuffer('image/png');
  const source = service.store.putSourceObject({ bytes,
    mediaType: 'image/png', displayName: '合成图像.png' });
  const { documentId } = service.store.registerImportedDocument({ sourceObjectId: source.id, personId });
  const manifest = buildImageManifest({ sourceObjectId: source.id, documentId, sha256: source.sha256,
    mediaType: 'image/png', displayName: '合成图像.png', createdAt: '2026-01-01T00:00:00Z' });
  manifest.normalizerVersion += '+local-visual-evidence-v1';
  const oldSpan = manifest.spans[0]!;
  oldSpan.quote = '检查日期：2026-01-01\n合成项目甲\n18.2\nU/L';
  oldSpan.readability = 'clear';
  oldSpan.lineStart = 1;
  oldSpan.lineEnd = 4;
  service.store.saveSourceManifest(manifest);
  const candidate: ObservationCandidate = { localKey: 'synthetic-value', originalName: '合成项目甲',
    standardNameCandidate: null, value: { kind: 'numeric', rawText: '18.2', decimal: '18.2', comparator: 'eq' },
    unitRaw: 'U/L', referenceRangeRaw: null, reportedAbnormalFlag: null, specimen: null,
    method: null, bodySite: null, clinicalDate: null, evidence: [{ sourceSpanId: oldSpan.id, quote: oldSpan.quote }], issues: [] };
  if (committed) {
    const acceptanceId = service.store.saveAcceptanceDecision({ method: 'auto', actor: 'policy', rulesVersion: 'synthetic',
      inputSignature: stableHash(candidate), outputHash: stableHash(candidate), reviewRef: null, decision: 'accept' });
    service.store.publishFacts({ personId, documentId, documentCommitKey: stableHash({ documentId }),
      expectedRevision: 0, changeSetHash: stableHash(candidate), summary: '合成已接纳事实', observations: [{
        documentId, sourceSpanId: oldSpan.id, acceptanceId, originalName: candidate.originalName,
        conceptKey: candidate.originalName, rawText: '18.2', valueKind: 'numeric', decimalValue: '18.2',
        qualifier: 'eq', unit: 'U/L', referenceRange: null, abnormalFlag: 'unknown', clinicalDate: null,
        specimen: null, method: null, bodySite: null, evidence: candidate.evidence
      }], unresolvedReview: { kind: 'field_conflict', evidenceRefs: [oldSpan.id], candidateOptions: [candidate],
        reasonCodes: ['synthetic_old_binding_issue'] } });
  }
  const accountFingerprint = 'synthetic-account';
  const consentId = service.store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint, version: 1 });
  service.store.createWaitingAuthBatch({ cutoff: '2026-01-01T00:00:00Z', initialStatus: 'queued', consentId,
    groups: [{ personId, documentIds: [documentId], inputSignature: 'synthetic-old-original' }] });
  const job = service.store.claimNextQueuedJob('synthetic-runner', accountFingerprint)!;
  const attemptId = service.store.startJobAttempt(job.id, 'synthetic-runtime', 'gpt-6.1-sol', 'medium');
  return { service, personId, documentId, oldSpan, bytes, source, manifest, candidate,
    guard: { jobId: job.id, attemptId, consentId, accountFingerprint } };
}

describe('旧图像转写在有授权的原件重读中切换，并保留历史来源', () => {
  it('已接纳结果保留原值及原句，原页和新任务均不含旧 OCR 文本', async () => {
    const f = fixture(true);
    const store = f.service.store;
    const before = store.listAcceptedObservations(f.personId);
    const runStructuredTurn = vi.fn(async (input: { prompt: string; imagePaths?: string[] }) => {
      expect(input.imagePaths).toHaveLength(1);
      expect(existsSync(input.imagePaths![0]!)).toBe(true);
      expect(input.prompt).not.toContain('合成项目甲');
      throw new Error('SYNTHETIC_MODEL_INTERRUPTED');
    });
    await expect(new DocumentExtractionPipeline(store, { runStructuredTurn }, f.guard).process(f.documentId))
      .rejects.toThrow('SYNTHETIC_MODEL_INTERRUPTED');
    const current = store.getDocumentExtractionBundle(f.documentId).manifest;
    expect(current.spans).toHaveLength(1);
    expect(current.spans[0]).toMatchObject({ page: 1, quote: null, readability: 'unreadable' });
    expect(current.spans[0]!.id).not.toBe(f.oldSpan.id);
    expect(store.getEvidenceAccess({ sourceSpanId: f.oldSpan.id }).quote).toBe(f.oldSpan.quote);
    expect(store.listAcceptedObservations(f.personId)).toEqual(before);
    expect(runStructuredTurn).toHaveBeenCalledOnce();
  });

  it('已保存原件重读产生带模型回执的新事实，沿用相同原件与页面', async () => {
    const f = fixture(false);
    const store = f.service.store;
    const { manifest } = await prepareOriginalSource({ documentId: f.documentId, sourceObjectId: f.source.id,
      sha256: f.source.sha256, displayName: f.manifest.originalDisplayName, bytes: f.bytes, createdAt: f.manifest.createdAt });
    const page = manifest.spans[0]!.id;
    const quote = 'QZ-7 27 U/L';
    const output: DirectOriginalReadingResult = { schemaVersion: 1, documentId: f.documentId,
      pageReadings: [{ sourceSpanId: page, status: 'read', resultInventory: [{ sourceSpanId: 'q', candidateKeys: ['v'] }] }],
      sourceExcerpts: [{ localKey: 'q', pageSourceSpanId: page, quote, role: 'finding', clarity: 'clear' }],
      extraction: { schemaVersion: 1, documentId: f.documentId, subject: { reportedName: null, evidence: [], confidence: 'absent' },
        coveredSourceSpanIds: [page], reportMetadata: null, candidates: [{ ...f.candidate, originalName: 'QZ-7', localKey: 'v',
          value: { kind: 'numeric', rawText: '27', decimal: '27', comparator: 'eq' }, evidence: [{ sourceSpanId: 'q', quote }] }] } };
    const runStructuredTurn = vi.fn(async (input: { prompt: string; imagePaths?: string[] }) => {
      expect(input.imagePaths).toHaveLength(1);
      expect(input.prompt).not.toContain('18.2');
      return { threadId: 'synthetic-image-read', turnId: 'synthetic-first', output: encodeDirectOriginalReading(output) };
    });
    const result = await new DirectOriginalExtractionPipeline(store, { runStructuredTurn }, f.guard, { verifyOriginalPages: false }).process(f.documentId);
    expect(result).toMatchObject({ status: 'published', candidateCount: 1 });
    const [fact] = store.listAcceptedObservations(f.personId);
    expect(fact).toMatchObject({ originalName: 'QZ-7', rawText: '27', unit: 'U/L' });
    const proof = store.getDocumentExtractionBundle(f.documentId).manifest.spans.find(span => span.id === fact!.sourceSpanId);
    expect(proof?.modelEvidence).toMatchObject({ originalSha256: f.source.sha256, parentSourceSpanId: page,
      threadId: 'synthetic-image-read', turnId: 'synthetic-first' });
    expect(store.getEvidenceAccess({ sourceSpanId: f.oldSpan.id }).quote).toBe(f.oldSpan.quote);
  });

  it('新页号与不同内容的旧证据冲突时回滚，当前和历史都可读', async () => {
    const f = fixture(true);
    const store = f.service.store;
    const before = store.listAcceptedObservations(f.personId);
    const { manifest } = await prepareOriginalSource({ documentId: f.documentId, sourceObjectId: f.source.id,
      sha256: f.source.sha256, displayName: f.manifest.originalDisplayName, bytes: f.bytes, createdAt: f.manifest.createdAt });
    const collision = { ...manifest, spans: [{ ...manifest.spans[0]!, id: f.oldSpan.id }] };
    expect(() => store.saveSourceManifest(collision, { replaceLegacyVisualForJob: f.guard }))
      .toThrow('DIRECT_ORIGINAL_LEGACY_PAGE_ID_COLLISION');
    expect(store.getDocumentExtractionBundle(f.documentId).manifest.spans).toEqual([f.oldSpan]);
    expect(store.listAcceptedObservations(f.personId)).toEqual(before);
  });

  it('没有原件重读授权时维持旧来源的只读状态', async () => {
    const f = fixture(false);
    const runtime = { runStructuredTurn: vi.fn() };
    await expect(new DocumentExtractionPipeline(f.service.store, runtime).process(f.documentId))
      .rejects.toThrow('DIRECT_ORIGINAL_EXECUTION_GUARD_REQUIRED');
    expect(runtime.runStructuredTurn).not.toHaveBeenCalled();
    expect(f.service.store.getDocumentExtractionBundle(f.documentId).manifest.spans[0]).toEqual(f.oldSpan);
  });
});
