import type { MemberAssessmentCandidateV3, MemberEvidencePackageV3 } from '@contracts';

/** 待核来源是范围说明，不是新事实。以真实文档引用关联主题，不靠医学关键词猜关系。 */
export function unresolvedScopeReviewTargets(candidate: MemberAssessmentCandidateV3, evidence: MemberEvidencePackageV3): string[] {
  // 已接纳而未分系统只是显示分类，不是原始检查结果缺失；沿原有分类提示处理。
  const documents = new Set(evidence.unresolvedScope.filter(scope => scope.affectedItemNames?.length
    && scope.reasonCodes.some(code => code !== 'FACT_SYSTEM_UNMAPPED')).map(scope => scope.documentId));
  if (!documents.size) return [];
  const refs = new Set(evidence.evidenceCatalog.filter(ref => ref.documentId && documents.has(ref.documentId)).map(ref => ref.id));
  const claims = candidate.claims.filter(claim => [...claim.evidenceIds, ...claim.counterEvidenceIds].some(id => refs.has(id)));
  const claimIds = new Set(claims.map(claim => claim.id));
  const systems = candidate.systems.filter(system => system.claimIds.some(id => claimIds.has(id)));
  return [...new Set([candidate.overview.id, ...systems.map(system => system.id), ...claimIds])];
}

export function unresolvedScopeReviewContext(candidate: MemberAssessmentCandidateV3, targetIds: readonly string[],
  evidence: MemberEvidencePackageV3) {
  const targets = new Set(targetIds);
  const documentIds = [...new Set(evidence.unresolvedScope.map(scope => scope.documentId))];
  return { version: 'unresolved-scope-review-v2',
    targetIds: unresolvedScopeReviewTargets(candidate, evidence).filter(id => targets.has(id)),
    // 原值不进入缺口目录；已有结果单列，禁止把有待核项的整份资料说成不存在。
    scopes: evidence.unresolvedScope,
    // 同报告可能有多个待核问题。目录只放一次，逐项原名称、ID、引用不删减。
    acceptedReports: documentIds.map(documentId => ({ documentId,
      acceptedItems: evidence.facts.filter(fact => fact.documentId === documentId).map(fact => ({
        observationId: fact.observationId, originalName: fact.originalName, evidenceIds: fact.evidenceIds
      })) })) };
}
