import { memberAssessmentCandidateV3Schema, sourceInstructionActionMatches,
  type ClinicalFocusedReviewV1, type MemberAssessmentCandidateV3, type MemberEvidencePackageV3 } from '@contracts';
import { assessmentAuditNode } from './assessment-review-audit.js';

/** 新流程只校验协议、归属、引用图和用户要求保留的原安排；不从文字判断医学含义。 */
export function validateModelReviewedAssessment(candidate: MemberAssessmentCandidateV3,
  evidence: MemberEvidencePackageV3, expected: Pick<MemberAssessmentCandidateV3, 'personId' | 'inputSignature' | 'mode' | 'requestedSystemIds'>): string[] {
  const issues: string[] = [];
  if (!memberAssessmentCandidateV3Schema.safeParse(candidate).success) return ['assessment_schema_invalid'];
  if (candidate.personId !== expected.personId || candidate.personId !== evidence.identity.personId
    || candidate.inputSignature !== expected.inputSignature || candidate.mode !== expected.mode) issues.push('scope_mismatch');
  const sameSet = (left: readonly string[], right: readonly string[]) => new Set(left).size === left.length
    && left.length === right.length && left.every(id => right.includes(id));
  if (!sameSet(candidate.requestedSystemIds, expected.requestedSystemIds)
    || !sameSet(candidate.systems.map(node => node.systemId), expected.requestedSystemIds)
    || candidate.systems.some(node => node.id !== `system:${node.systemId}`)) issues.push('system_scope_mismatch');
  const nodes = [candidate.overview, ...candidate.systems, ...candidate.claims, ...candidate.actions, ...candidate.questions];
  const allIds = [...nodes, ...candidate.knowledgeSources].map(node => node.id);
  if (new Set(allIds).size !== allIds.length) issues.push('duplicate_node_id');
  const refs = new Set(evidence.evidenceCatalog.map(ref => ref.id));
  const claims = new Set(candidate.claims.map(node => node.id));
  const actions = new Set(candidate.actions.map(node => node.id));
  const knowledge = new Set([...evidence.knowledge.map(node => node.id), ...candidate.knowledgeSources.map(node => node.id)]);
  const observationIds = new Set(evidence.facts.map(fact => fact.observationId));
  const trends = new Set(evidence.trends.map(trend => trend.id));
  for (const node of nodes) {
    if ('systemIds' in node && node.systemIds.some(id => !expected.requestedSystemIds.includes(id))) issues.push(`system_outside_scope:${node.id}`);
    if ('evidenceIds' in node && [...node.evidenceIds, ...('counterEvidenceIds' in node ? node.counterEvidenceIds : [])]
      .some(id => !refs.has(id))) issues.push(`unknown_evidence:${node.id}`);
    const dependencies = 'claimIds' in node ? node.claimIds : 'relatedClaimIds' in node ? node.relatedClaimIds : [];
    if (dependencies.some(id => !claims.has(id))) issues.push(`unknown_claim:${node.id}`);
    if ('actionIds' in node && node.actionIds.some(id => !actions.has(id))) issues.push(`unknown_action:${node.id}`);
    if ('knowledgeSourceIds' in node && node.knowledgeSourceIds.some(id => !knowledge.has(id))) issues.push(`unknown_knowledge:${node.id}`);
    if ('trendIds' in node && node.trendIds.some(id => !trends.has(id))) issues.push(`unknown_trend:${node.id}`);
    if ('criteriaBasis' in node && node.criteriaBasis) {
      if (!knowledge.has(node.criteriaBasis.sourceId)) issues.push(`unknown_knowledge:${node.id}`);
      if (node.criteriaBasis.requirements.some(requirement => requirement.evidenceIds.some(id => !refs.has(id)))) {
        issues.push(`unknown_evidence:${node.id}`);
      }
    }
    if ('sourceInstructionObservationId' in node && node.sourceInstructionObservationId
      && !observationIds.has(node.sourceInstructionObservationId)) issues.push(`unknown_instruction:${node.id}`);
    if ('changeAssessment' in node && node.changeAssessment
      && [...node.changeAssessment.currentEvidenceIds, ...node.changeAssessment.previousEvidenceIds].some(id => !refs.has(id))) {
      issues.push(`unknown_comparison_evidence:${node.id}`);
    }
  }
  // 原医生安排是保存承诺：要求逐项存在且冻结原句/原期限，不靠模型重新推断历史原话。
  for (const request of evidence.sourceInstructionRequests ?? []) {
    const matches = candidate.actions.filter(action => action.sourceInstructionObservationId === request.observationId);
    if (matches.length !== 1 || !sourceInstructionActionMatches(matches[0]!, request)) {
      issues.push(`source_instruction_preservation:${request.observationId}`);
    }
  }
  return [...new Set(issues)];
}

/** 一轮模型复核可以直接纠正正文；程序不再按数字、否定、日期词或风险词另判一次。 */
export function applyModelAssessmentReview(original: MemberAssessmentCandidateV3, review: ClinicalFocusedReviewV1,
  targetIds: readonly string[]): { candidate: MemberAssessmentCandidateV3; heldTargetIds: string[] } | null {
  if (review.personId !== original.personId || review.inputSignature !== original.inputSignature
    || review.results.length !== targetIds.length || new Set(review.results.map(item => item.targetId)).size !== targetIds.length
    || review.results.some(item => !targetIds.includes(item.targetId))) return null;
  const nodes = new Map(targetIds.map(id => [id, assessmentAuditNode(original, id)]));
  const held = new Set<string>();
  for (const result of review.results) {
    const before = nodes.get(result.targetId);
    if (!before) return null;
    if (result.verdict === 'replace') {
      if (before.nodeType === 'knowledge_source' || !result.replacement || result.replacement.nodeType !== before.nodeType
        || result.replacement.value.id !== result.targetId) return null;
      nodes.set(result.targetId, result.replacement);
    } else if (result.replacement) return null;
    if (result.verdict === 'hold') held.add(result.targetId);
  }
  // 没有模型确认的总述不由程序拼接替代；保留上一次综合并明确本次未发布。
  if (held.has(original.overview.id) || original.systems.some(node => held.has(node.id))) return null;
  const next = <T extends { id: string }>(node: T): T => (nodes.get(node.id)?.value ?? node) as T;
  const candidate = { ...original, overview: next(original.overview), systems: original.systems.map(next),
    claims: original.claims.filter(node => !held.has(node.id)).map(next),
    actions: original.actions.filter(node => !held.has(node.id)).map(next),
    questions: original.questions.filter(node => !held.has(node.id)).map(next),
    knowledgeSources: original.knowledgeSources.filter(node => !held.has(node.id)).map(next) };
  return { candidate, heldTargetIds: [...held] };
}
