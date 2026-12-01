import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stableHash } from '@core';
import { proveDirectOriginalPdfPageTexts } from '@ingestion';
import type { WorkspaceStore, ObservationPageEvidenceCandidate, ObservationPageEvidenceContradiction } from '@storage';
import { auditDirectOriginalCandidatePageEvidence,
  DIRECT_ORIGINAL_PAGE_EVIDENCE_VERSION } from './direct-original-page-evidence.js';

const pageKey = (documentId: string, page: number) => JSON.stringify([documentId, page]);
const pageSignature = (candidates: readonly ObservationPageEvidenceCandidate[]) => stableHash([
  DIRECT_ORIGINAL_PAGE_EVIDENCE_VERSION, candidates[0]!.originalSha256, candidates[0]!.page,
  candidates.map((candidate) => [candidate.observationId, candidate.revisionSignature])
]);

/** 每个原件物理页只核验一次。照片、未知页面和无法证明的引用保持待验证。 */
export async function reviewStoredObservationPageEvidence(store: WorkspaceStore, isOpen: () => boolean): Promise<void> {
  const byDocument = new Map<string, ObservationPageEvidenceCandidate[]>();
  const contradictions = new Map<string, ObservationPageEvidenceContradiction[]>();
  const previousChecks = new Map(store.listObservationPageEvidenceChecks().map((check) =>
    [pageKey(check.documentId, check.page), check.inputSignature]));
  const examined: ObservationPageEvidenceCandidate[][] = [];
  for (const candidate of store.listObservationPageEvidenceCandidates()) {
    const group = byDocument.get(candidate.documentId) ?? [];
    group.push(candidate);
    byDocument.set(candidate.documentId, group);
  }

  for (const [documentId, candidates] of byDocument) {
    if (!isOpen()) return;
    let source: ReturnType<WorkspaceStore['getDocumentOriginalSource']>;
    try { source = store.getDocumentOriginalSource(documentId); } catch { continue; }
    const matchesOriginal = candidates.every((candidate) => candidate.personId === source.personId
      && candidate.sourceObjectId === source.sourceObjectId && candidate.originalSha256 === source.sha256);
    if (!matchesOriginal || source.excludedFromAnalysis || source.personArchived || source.mediaType !== 'application/pdf') continue;
    const pages = new Map<number, ObservationPageEvidenceCandidate[]>();
    for (const candidate of candidates) {
      const group = pages.get(candidate.page) ?? [];
      group.push(candidate);
      pages.set(candidate.page, group);
    }
    for (const [page, entries] of pages) {
      if (previousChecks.get(pageKey(documentId, page)) === pageSignature(entries)) pages.delete(page);
    }
    if (!pages.size) continue;
    const bytes = await readFile(source.sourcePath).catch(() => undefined);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== source.sha256) continue;
    const proofs = await proveDirectOriginalPdfPageTexts(bytes, [...pages.keys()]).catch(() => undefined);
    if (!proofs) continue;
    examined.push(...pages.values());
    for (const [page, proof] of proofs) {
      if (!isOpen()) return;
      const proofSha256 = stableHash(proof);
      for (const candidate of pages.get(page) ?? []) {
        if (auditDirectOriginalCandidatePageEvidence(proof, candidate) !== 'contradicted') continue;
        const group = contradictions.get(candidate.personId) ?? [];
        group.push({ ...candidate, proofSha256 });
        contradictions.set(candidate.personId, group);
      }
    }
  }

  if (!isOpen()) return;
  const held = new Set<string>();
  const contradicted = new Set<string>();
  for (const [personId, selected] of contradictions) {
    for (const candidate of selected) contradicted.add(candidate.observationId);
    for (const id of store.holdContradictedObservationPageEvidence(personId, selected).heldObservationIds) held.add(id);
  }
  store.saveObservationPageEvidenceChecks(examined.flatMap((entries) => {
    const remaining = entries.filter((row) => !held.has(row.observationId));
    const candidate = remaining[0];
    if (!candidate || remaining.some((row) => contradicted.has(row.observationId))) return [];
    return [{ documentId: candidate.documentId, page: candidate.page, inputSignature: pageSignature(remaining) }];
  }));
}
