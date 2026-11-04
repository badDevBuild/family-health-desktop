import { healthClaimSchema, type AssessmentComparisonRequest, type HealthClaim,
  type MemberAssessmentCandidateV3, type MemberAssessmentSnapshotV3, type MemberEvidencePackageV3 } from '@contracts';
import { stableHash } from '@core';
import { z } from 'zod';

/** 历史输出只提供待比较的主题和位置，绝不将旧结论、方向、数值或拒绝原因当成事实。 */
export function buildComparisonRequests(personId: string, facts: MemberEvidencePackageV3['facts'],
  snapshots: readonly MemberAssessmentSnapshotV3[]): AssessmentComparisonRequest[] {
  const available = new Map(facts.map((fact) => [fact.observationId, fact]));
  const topics = new Map<string, AssessmentComparisonRequest>();
  const date = (id: string) => {
    const fact = available.get(id);
    const value = fact?.clinicalDate ?? (fact?.effectiveTime?.precision === 'day' ? fact.effectiveTime.value : null);
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  };
  const add = (request: AssessmentComparisonRequest) => {
    if (topics.has(request.topicKey)) return;
    const current = [...new Set(request.currentObservationIds)].sort();
    const previous = [...new Set(request.previousObservationIds)].sort();
    const ids = [...current, ...previous];
    if (!current.length || !previous.length || previous.some((id) => current.includes(id))
      || ids.some((id) => !available.has(id) || !date(id))) return;
    // 只接续可定位的先后两侧；未知日期、交叉时期不能在本地被猜成纵向比较。
    if (previous.map(date).sort().at(-1)! >= current.map(date).sort()[0]!) return;
    const systemIds = [...new Set(request.systemIds)].filter((system) =>
      ids.some((id) => available.get(id)!.systemIds.includes(system))).sort();
    if (!systemIds.length) return;
    topics.set(request.topicKey, { topicKey: request.topicKey, systemIds,
      currentObservationIds: current, previousObservationIds: previous });
  };
  for (const [index, snapshot] of snapshots.filter((item) => item.personId === personId).entries()) {
    if (index === 0) for (const request of snapshot.comparisonRequests ?? []) add(request);
    const catalog = new Map(snapshot.evidenceCatalog.map((source) => [source.id, source]));
    const mapSources = (ids: string[]) => {
      const mapped = ids.map((id) => {
        const source = catalog.get(id), fact = source?.observationId ? available.get(source.observationId) : null;
        return fact && source?.documentId === fact.documentId ? fact.observationId : null;
      });
      return mapped.every((id): id is string => id !== null) ? mapped : [];
    };
    const audit = snapshot.reviewAuditRecords;
    const heldClaims = audit?.personId === personId && audit.inputSignature === snapshot.inputSignature
      ? audit.records.flatMap((record) => {
        const { recordHash, ...payload } = record;
        return recordHash === stableHash(payload) && record.original.nodeType === 'claim' ? [record.original.value] : [];
      }) : [];
    // 接续最新已发布主题；前一版只补未发布审计中的主题，避免把旧版更名主题逐版累积。
    for (const claim of [...(index === 0 ? snapshot.claims : []), ...heldClaims]) {
      const change = claim.changeAssessment;
      if (!change) continue;
      add({ topicKey: claim.topicKey, systemIds: claim.systemIds,
        currentObservationIds: mapSources(change.currentEvidenceIds),
        previousObservationIds: mapSources(change.previousEvidenceIds) });
    }
  }
  return [...topics.values()].sort((a, b) => a.topicKey.localeCompare(b.topicKey));
}

export function missingComparisonRequests(candidate: MemberAssessmentCandidateV3,
  requests: readonly AssessmentComparisonRequest[], catalog: MemberEvidencePackageV3['evidenceCatalog']): AssessmentComparisonRequest[] {
  const observations = new Map(catalog.map((source) => [source.id, source.observationId]));
  return requests.filter((request) => !candidate.claims.some((claim) => {
    const comparison = claim.changeAssessment;
    if (claim.topicKey !== request.topicKey || !comparison?.currentEvidenceIds.length
      || !comparison.previousEvidenceIds.length) return false;
    const represented = new Set([...comparison.currentEvidenceIds, ...comparison.previousEvidenceIds]
      .map((id) => observations.get(id)));
    return [...request.currentObservationIds, ...request.previousObservationIds].every((id) => represented.has(id));
  }));
}

export function comparisonAdditionId(request: AssessmentComparisonRequest): string {
  return `comparison-${stableHash(request.topicKey).slice(0, 24)}`;
}

export function comparisonAdditionSchema(personId: string, inputSignature: string, count: number) {
  return z.object({ personId: z.literal(personId), inputSignature: z.literal(inputSignature),
    claims: z.array(healthClaimSchema).length(count) }).strict();
}

/** 只接入精确缺失主题的新模型节点；原候选的正文、行动及个人事实均不改写。 */
export function appendComparisonClaims(candidate: MemberAssessmentCandidateV3, claims: HealthClaim[],
  requests: readonly AssessmentComparisonRequest[], evidencePackage: MemberEvidencePackageV3): MemberAssessmentCandidateV3 | null {
  if (candidate.personId !== evidencePackage.identity.personId || claims.length !== requests.length) return null;
  const occupied = new Set([candidate.overview.id, ...candidate.claims.map((item) => item.id),
    ...candidate.actions.map((item) => item.id), ...candidate.systems.map((item) => item.id),
    ...candidate.questions.map((item) => item.id), ...candidate.knowledgeSources.map((item) => item.id)]);
  const catalog = new Map(evidencePackage.evidenceCatalog.map((source) => [source.id, source]));
  const knownFacts = new Set(evidencePackage.facts.map((fact) => fact.observationId));
  const mapped = (ids: string[]) => ids.map((id) => catalog.get(id)?.observationId);
  const seen = new Set<string>();
  for (const claim of claims) {
    const request = requests.find((item) => item.topicKey === claim.topicKey);
    const change = claim.changeAssessment;
    if (!request || seen.has(request.topicKey) || claim.id !== comparisonAdditionId(request)
      || occupied.has(claim.id) || !change || claim.kind !== 'interpretation'
      || claim.systemIds.length === 0 || claim.systemIds.some((id) => !request.systemIds.includes(id)
        || !candidate.systems.some((system) => system.systemId === id))) return null;
    const scope = new Set([...request.currentObservationIds, ...request.previousObservationIds]);
    const evidence = [...claim.evidenceIds, ...claim.counterEvidenceIds];
    if (evidence.some((id) => !catalog.has(id) || !scope.has(catalog.get(id)!.observationId ?? '')
      || !knownFacts.has(catalog.get(id)!.observationId ?? ''))
      || [...change.currentEvidenceIds, ...change.previousEvidenceIds].some((id) => !evidence.includes(id))) return null;
    const current = mapped(change.currentEvidenceIds), previous = mapped(change.previousEvidenceIds);
    if (request.currentObservationIds.some((id) => !current.includes(id))
      || request.previousObservationIds.some((id) => !previous.includes(id))
      || current.some((id) => !id || !request.currentObservationIds.includes(id))
      || previous.some((id) => !id || !request.previousObservationIds.includes(id))) return null;
    seen.add(request.topicKey);
  }
  const result = structuredClone(candidate);
  result.claims.push(...structuredClone(claims));
  // 只添加导航关系；摘要医学正文仍由后续模型复核及既有聚合流程处理。
  for (const system of result.systems) for (const claim of claims) {
    if (claim.systemIds.includes(system.systemId)) system.claimIds.push(claim.id);
  }
  return result;
}
