import { healthClaimSchema, metricSeriesSummarySchema, type AssessmentComparisonRequest, type HealthClaim,
  type MemberAssessmentCandidateV3, type MemberAssessmentSnapshotV3, type MemberEvidencePackageV3, type MemberEvidenceRef } from '@contracts';
import { stableHash } from '@core';
import { z } from 'zod';
import { sameAssessmentFactLocation } from './assessment-evidence-resolution.js';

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

/** 逐侧对账，不能用两侧合并的集合证明时间角色正确。 */
export function matchesComparisonRequest(claim: HealthClaim, request: AssessmentComparisonRequest,
  sources: ReadonlyMap<string, MemberEvidenceRef>): boolean {
  const change = claim.changeAssessment;
  if (claim.topicKey !== request.topicKey || !change || change.direction === 'first_record') return false;
  const support = new Set([...claim.evidenceIds, ...claim.counterEvidenceIds]);
  const matchesSide = (evidenceIds: string[], observationIds: string[]) => {
    const observations = new Set(evidenceIds.map(id => support.has(id) ? sources.get(id)?.observationId : undefined));
    return observations.size === observationIds.length && observationIds.every(id => observations.has(id));
  };
  return matchesSide(change.currentEvidenceIds, request.currentObservationIds)
    && matchesSide(change.previousEvidenceIds, request.previousObservationIds);
}

/** 复核可修正医学判断，引用只能保留两侧项目的原位置或同一位置的合法别名。 */
export function preservesComparisonSources(original: HealthClaim, replacement: HealthClaim,
  request: AssessmentComparisonRequest, sources: ReadonlyMap<string, MemberEvidenceRef>): boolean {
  if (!original.changeAssessment || !matchesComparisonRequest(replacement, request, sources)) return false;
  const sameSide = (before: string[], after: string[]) => {
    const sameSource = (left: string, right: string) => {
      if (left === right) return true;
      const oldSource = sources.get(left), newSource = sources.get(right);
      return oldSource !== undefined && newSource !== undefined && sameAssessmentFactLocation(oldSource, newSource);
    };
    return before.every(left => after.some(right => sameSource(left, right)))
      && after.every(right => before.some(left => sameSource(left, right)));
  };
  return sameSide(original.changeAssessment.currentEvidenceIds, replacement.changeAssessment!.currentEvidenceIds)
    && sameSide(original.changeAssessment.previousEvidenceIds, replacement.changeAssessment!.previousEvidenceIds);
}

export function missingComparisonRequests(candidate: Pick<MemberAssessmentCandidateV3, 'claims'>,
  requests: readonly AssessmentComparisonRequest[], catalog: readonly MemberEvidenceRef[]): AssessmentComparisonRequest[] {
  const sources = new Map(catalog.map(ref => [ref.id, ref]));
  return requests.filter(request => {
    const fixed = candidate.claims.find(claim => claim.id === comparisonAdditionId(request));
    return fixed ? !matchesComparisonRequest(fixed, request, sources)
      : !candidate.claims.some(claim => matchesComparisonRequest(claim, request, sources));
  });
}

export function comparisonAdditionId(request: AssessmentComparisonRequest): string {
  return `comparison-${stableHash(request.topicKey).slice(0, 24)}`;
}

export function comparisonAdditionSchema(personId: string, inputSignature: string, count: number) {
  return z.object({ personId: z.literal(personId), inputSignature: z.literal(inputSignature),
    claims: z.array(healthClaimSchema).length(count) }).strict();
}

/** 比较补写只使用目标的两期事实及绑定出处，完整保留原字、单位、日期角色和检查条件。 */
export function comparisonCompletionEvidence(evidence: MemberEvidencePackageV3,
  requests: readonly AssessmentComparisonRequest[]): MemberEvidencePackageV3 {
  const observations = new Set(requests.flatMap(request => [...request.currentObservationIds, ...request.previousObservationIds]));
  const systems = new Set(requests.flatMap(request => request.systemIds));
  const facts = evidence.facts.filter(fact => observations.has(fact.observationId));
  const documents = new Set(facts.map(fact => fact.documentId));
  const timeAndConditionSpans = new Set(facts.flatMap(fact => [
    ...fact.effectiveTime?.evidence ?? [], ...fact.sourceTime?.evidence ?? [], ...fact.clinicalContext?.conditions ?? []
  ].map(ref => ref.sourceSpanId)));
  const reportBackground = evidence.reportBackground?.filter(item => documents.has(item.documentId));
  const personalContext = evidence.personalContext.filter(item => !item.systemIds.length || item.systemIds.some(id => systems.has(id)));
  const sources = new Set([...facts.flatMap(fact => fact.evidenceIds), ...reportBackground?.flatMap(item => item.evidenceIds) ?? [],
    ...personalContext.map(item => item.evidenceId)]);
  const evidenceCatalog = evidence.evidenceCatalog.filter(ref => sources.has(ref.id)
    || ref.observationId !== null && observations.has(ref.observationId)
    || ref.observationId === null && ref.documentId !== null && documents.has(ref.documentId)
      && ref.sourceSpanId !== null && timeAndConditionSpans.has(ref.sourceSpanId));
  // 不能把包含其他时期的整组趋势或全组统计量传成本次仅两期的结果。
  const trends = evidence.trends.filter(trend => {
    const series = metricSeriesSummarySchema.safeParse(trend.payload);
    return series.success && requests.some(request => {
      const eligible = new Set([...request.currentObservationIds, ...request.previousObservationIds]);
      return series.data.points.length >= 2 && series.data.points.every(point => eligible.has(point.observationId))
        && series.data.points.some(point => request.currentObservationIds.includes(point.observationId))
        && series.data.points.some(point => request.previousObservationIds.includes(point.observationId));
    });
  });
  return { identity: evidence.identity, facts, evidenceCatalog, trends, personalContext,
    ...(reportBackground?.length ? { reportBackground } : {}),
    unresolvedScope: evidence.unresolvedScope.filter(scope => documents.has(scope.documentId)),
    existingActions: [], knowledge: [], criteriaSets: [], partitionResults: [] };
}

/** 医学判断由模型返回，两期来源由应用按本轮主题绑定，避免重复生成已确定的编号。 */
export function comparisonCompletionWire(personId: string, inputSignature: string,
  requests: readonly AssessmentComparisonRequest[], evidence: MemberEvidencePackageV3) {
  const interpretation = healthClaimSchema.pick({ text: true, rationale: true, materialUncertainty: true,
    consequenceLevel: true, temporalStatus: true }).extend({ title: healthClaimSchema.shape.title.unwrap(),
    changeAssessment: healthClaimSchema.shape.changeAssessment.unwrap().omit({ currentEvidenceIds: true, previousEvidenceIds: true }).extend({
      direction: z.enum(['improving', 'worsening', 'stable', 'mixed', 'uncertain'])
    }).strict() }).strict();
  const targets = requests.map(request => ({ ...request, targetId: comparisonAdditionId(request) }));
  const schema = z.object({ byTarget: z.object(Object.fromEntries(targets.map(target => [target.targetId, interpretation]))).strict() }).strict();
  const facts = new Map(evidence.facts.map(fact => [fact.observationId, fact]));
  return { schema, decode(output: unknown) {
    const received = schema.safeParse(output);
    if (!received.success) return null;
    const claims: HealthClaim[] = [];
    for (const target of targets) {
      const result = received.data.byTarget[target.targetId];
      const choose = (ids: readonly string[]) => ids.flatMap(id => facts.get(id)?.evidenceIds ?? []);
      const currentEvidenceIds = choose(target.currentObservationIds), previousEvidenceIds = choose(target.previousObservationIds);
      if (!result || !currentEvidenceIds.length || !previousEvidenceIds.length
        || [...target.currentObservationIds, ...target.previousObservationIds].some(id => !facts.get(id)?.evidenceIds.length)) return null;
      claims.push({ ...result, id: target.targetId, topicKey: target.topicKey, systemIds: target.systemIds, kind: 'interpretation',
        evidenceIds: [...new Set([...currentEvidenceIds, ...previousEvidenceIds])], counterEvidenceIds: [], trendIds: [],
        knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null, diseaseName: null, diagnosticStatus: null,
        changeAssessment: { ...result.changeAssessment, currentEvidenceIds, previousEvidenceIds } });
    }
    return { personId, inputSignature, claims };
  } };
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
  const seen = new Set<string>();
  for (const claim of claims) {
    const request = requests.find((item) => item.topicKey === claim.topicKey);
    if (!request || seen.has(request.topicKey) || claim.id !== comparisonAdditionId(request)
      || occupied.has(claim.id) || !matchesComparisonRequest(claim, request, catalog) || claim.kind !== 'interpretation'
      || claim.systemIds.length === 0 || claim.systemIds.some((id) => !request.systemIds.includes(id)
        || !candidate.systems.some((system) => system.systemId === id))) return null;
    const scope = new Set([...request.currentObservationIds, ...request.previousObservationIds]);
    const evidence = [...claim.evidenceIds, ...claim.counterEvidenceIds];
    if (evidence.some((id) => !catalog.has(id) || !scope.has(catalog.get(id)!.observationId ?? '')
      || !knownFacts.has(catalog.get(id)!.observationId ?? ''))) return null;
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
