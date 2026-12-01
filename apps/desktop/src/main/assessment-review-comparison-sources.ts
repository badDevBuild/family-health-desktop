import { healthClaimSchema, type MemberEvidencePackageV3, type MemberEvidenceRef } from '@contracts';
import type { ReviewInput } from './assessment-review-partition.js';

type ReviewEvidence = Pick<MemberEvidencePackageV3, 'identity' | 'evidenceCatalog' | 'facts'>;

export function focusedReviewFactContext(evidence: ReviewEvidence, ids: ReadonlySet<string>) {
  const observationIds = new Set(evidence.evidenceCatalog.filter(ref => ids.has(ref.id) && ref.observationId)
    .map(ref => ref.observationId));
  const facts = evidence.facts.filter(fact => observationIds.has(fact.observationId));
  return {
    factTimes: facts.map(fact => ({ observationId: fact.observationId, documentId: fact.documentId,
      clinicalDate: fact.clinicalDate,
      ...(fact.effectiveTime ? { effectiveTime: fact.effectiveTime } : {}),
      ...(fact.sourceTime ? { sourceTime: fact.sourceTime } : {}) })),
    factContexts: facts.map(fact => ({ observationId: fact.observationId, documentId: fact.documentId,
      provenance: 'accepted_report_observation' as const,
      originalName: fact.originalName, rawValue: fact.rawValue, qualifier: fact.qualifier, unit: fact.unit,
      ...(fact.referenceRangeStatus ? { referenceRangeStatus: fact.referenceRangeStatus } : {}),
      ...(fact.detectionLimitRaw !== undefined ? { detectionLimitRaw: fact.detectionLimitRaw } : {}),
      specimen: fact.specimen, method: fact.method, bodySite: fact.bodySite,
      clinicalContext: fact.clinicalContext ?? null, evidenceIds: fact.evidenceIds.filter(id => ids.has(id)) }))
  };
}

/** 只从本次本人事实包补回可见原节点已引用的两期证据，不根据回包添加授权。 */
export function restoreReviewComparisonSources(input: ReviewInput, evidence: ReviewEvidence | undefined) {
  const sourceContext = input.sourceContext as { evidenceCatalog?: MemberEvidenceRef[]; readOnlyClaims?: unknown[];
    readOnlyNodes?: Array<{ node: unknown }> };
  const originalIds = new Set(sourceContext.evidenceCatalog?.map(ref => ref.id) ?? []);
  const targetIds: string[] = [];
  if (!evidence || evidence.identity.personId !== input.request.personId) return { input, targetIds };
  const needed = new Set<string>();
  const sources = new Map<string, MemberEvidenceRef | null>();
  for (const ref of evidence.evidenceCatalog) sources.set(ref.id, sources.has(ref.id) ? null : ref);
  const forClaim = (node: unknown, targetId?: string) => {
    const claim = healthClaimSchema.safeParse(node);
    if (!claim.success || !claim.data.changeAssessment) return;
    const { currentEvidenceIds, previousEvidenceIds } = claim.data.changeAssessment;
    const missing = [...currentEvidenceIds, ...previousEvidenceIds].filter(id => !originalIds.has(id));
    if (!missing.length || !missing.every(id => sources.get(id))) return;
    missing.forEach(id => needed.add(id));
    if (targetId) targetIds.push(targetId);
  };
  input.targetNodes.forEach(({ id, node }) => forClaim(node, id));
  sourceContext.readOnlyClaims?.forEach(node => forClaim(node));
  sourceContext.readOnlyNodes?.forEach(({ node }) => forClaim(node));
  if (!needed.size) return { input, targetIds };
  const evidenceCatalog = [...sourceContext.evidenceCatalog ?? [], ...evidence.evidenceCatalog.filter(ref => needed.has(ref.id))];
  const facts = focusedReviewFactContext(evidence, new Set(evidenceCatalog.map(ref => ref.id)));
  return { input: { ...input, sourceContext: { ...sourceContext, evidenceCatalog, ...facts } }, targetIds };
}
