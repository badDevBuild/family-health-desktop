import type { HealthClaim, MemberAssessmentCandidateV3, MemberEvidenceRef, OverviewNode, SystemNode } from '@contracts';
import { retainedAssessmentNarrative, retainedOverviewNarrative } from './assessment-presentation.js';
import { isGeneralLowRiskLifestyleAction } from './assessment-validation.js';

function personalSource(source: MemberEvidenceRef): boolean {
  if (source.knowledgeId !== null || !source.quote?.trim()) return false;
  if (source.kind === 'user_note') return true;
  return ['observation', 'clinical_finding', 'source_span'].includes(source.kind)
    && Boolean(source.documentId && source.sourceSpanId) && !source.id.startsWith('report-background:');
}

function claimSourceIds(claim: HealthClaim): string[] {
  return [...claim.evidenceIds, ...claim.counterEvidenceIds,
    ...(claim.changeAssessment?.currentEvidenceIds ?? []), ...(claim.changeAssessment?.previousEvidenceIds ?? []),
    ...(claim.criteriaBasis?.requirements.flatMap(item => item.evidenceIds) ?? [])];
}

/** P04 的 pass 不提供缺失的依赖。旧范围发生变更时，只有显式依赖能支持结论继续展示。 */
export function projectAssessmentSourceSupport(candidate: MemberAssessmentCandidateV3, evidenceCatalog: readonly MemberEvidenceRef[],
  options: { rebuildAggregates?: boolean; unavailableObservationIds?: ReadonlySet<string>;
    unavailableTrendIds?: ReadonlySet<string>; reviewedTargetIds?: ReadonlySet<string> } = {}) {
  const catalog = new Map<string, MemberEvidenceRef | null>();
  for (const source of evidenceCatalog) catalog.set(source.id, catalog.has(source.id) ? null : source);
  const refsExist = (ids: readonly string[]) => ids.every(id => Boolean(catalog.get(id)));
  const hasPersonalSource = (ids: readonly string[]) => ids.some(id => {
    const source = catalog.get(id);
    return source !== undefined && source !== null && personalSource(source);
  });
  const reviewed = (id: string) => options.reviewedTargetIds?.has(id) ?? true;
  const heldTargetIds: string[] = [];
  const rebuiltNodeIds: string[] = [];
  const claims = candidate.claims.filter(claim => {
    const retain = reviewed(claim.id) && refsExist(claimSourceIds(claim)) && hasPersonalSource(claim.evidenceIds)
      && !claim.trendIds.some(id => options.unavailableTrendIds?.has(id));
    if (!retain) heldTargetIds.push(claim.id);
    return retain;
  });
  const claimsById = new Map(claims.map(claim => [claim.id, claim]));
  const actions = candidate.actions.filter(action => {
    const retain = reviewed(action.id) && refsExist(action.evidenceIds) && action.claimIds.every(id => claimsById.has(id))
      && (!action.sourceInstructionObservationId || !options.unavailableObservationIds?.has(action.sourceInstructionObservationId))
      && (hasPersonalSource(action.evidenceIds) || action.claimIds.length > 0 || isGeneralLowRiskLifestyleAction(action));
    if (!retain) heldTargetIds.push(action.id);
    return retain;
  });
  const actionsById = new Map(actions.map(action => [action.id, action]));
  const questions = candidate.questions.filter(question => {
    const retain = reviewed(question.id) && refsExist(question.evidenceIds)
      && question.relatedClaimIds.every(id => claimsById.has(id))
      && (hasPersonalSource(question.evidenceIds) || question.relatedClaimIds.length > 0);
    if (!retain) heldTargetIds.push(question.id);
    return retain;
  });

  const project = <T extends OverviewNode | SystemNode>(node: T, systems: SystemNode[] = []): T => {
    const systemId = 'systemId' in node ? node.systemId : null;
    const linkedClaims = node.claimIds.map(id => claimsById.get(id)).filter((claim): claim is HealthClaim =>
      claim !== undefined && (!systemId || claim.systemIds.includes(systemId)));
    const linkedActions = node.actionIds.filter(id => {
      const action = actionsById.get(id);
      return action !== undefined && (!systemId || action.systemIds.includes(systemId));
    });
    const anchoredAction = linkedActions.some(id => {
      const action = actionsById.get(id)!;
      return hasPersonalSource(action.evidenceIds) || action.claimIds.some(claimId =>
        !systemId || claimsById.get(claimId)!.systemIds.includes(systemId));
    });
    if (!options.rebuildAggregates && (linkedClaims.length || anchoredAction)
      && linkedClaims.length === node.claimIds.length && linkedActions.length === node.actionIds.length) return node;
    const scopeClaims = systemId ? linkedClaims : claims;
    const claimIds = scopeClaims.map(claim => claim.id);
    const narrative = systemId ? retainedAssessmentNarrative(scopeClaims)
      : retainedOverviewNarrative(scopeClaims, [], 2_000, { systems, rebuiltNodeIds, actions,
        overviewClaimIds: linkedClaims.map(claim => claim.id) });
    const replacement = { ...node, ...narrative, claimIds, actionIds: linkedActions, limitations: [],
      ...(systemId ? { status: 'insufficient' as const } : {}) };
    if (JSON.stringify(replacement) === JSON.stringify(node)) return node;
    rebuiltNodeIds.push(node.id);
    return replacement;
  };
  const systems = candidate.systems.map(system => project(system));
  const overview = project(candidate.overview, systems);
  if (!heldTargetIds.length && !rebuiltNodeIds.length) return { candidate, heldTargetIds, rebuiltNodeIds };
  return { candidate: { ...candidate, claims, actions, questions, systems, overview }, heldTargetIds, rebuiltNodeIds };
}

/** 引用未列 observationId 时，只隔离同一出处中与被转待核内容重叠的原文。 */
export function assessmentCatalogAfterSourceHolds(evidenceCatalog: readonly MemberEvidenceRef[],
  heldObservationIds: ReadonlySet<string>, isLiveObservation: (source: MemberEvidenceRef) => boolean): MemberEvidenceRef[] {
  const heldSources = evidenceCatalog.filter(source => source.observationId && heldObservationIds.has(source.observationId));
  const normalizeQuote = (quote: string | null) => quote?.replace(/\s+/gu, '') ?? '';
  return evidenceCatalog.filter(source => {
    if (source.observationId) return !heldObservationIds.has(source.observationId) && isLiveObservation(source);
    if (source.kind !== 'source_span' || !source.documentId || !source.sourceSpanId) return true;
    const quote = normalizeQuote(source.quote);
    return !heldSources.some(held => held.documentId === source.documentId && held.sourceSpanId === source.sourceSpanId
      && (!quote || !normalizeQuote(held.quote) || quote.includes(normalizeQuote(held.quote)) || normalizeQuote(held.quote).includes(quote)));
  });
}
