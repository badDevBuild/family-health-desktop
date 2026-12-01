import type { ClinicalFocusedReviewV1, MemberAssessmentCandidateV3, MemberEvidencePackageV3 } from '@contracts';
import { visibleAssessmentTextFields } from './assessment-validation.js';

const printedStandard = /(?:合格|达标|标准|参考(?:值|范围|区间)|界值|阈值)/u;
const statedJudgment = /(?:(?:达到|符合|视为|评为|判为)[^，。；!?\n]{0,28}(?:标准|合格|达标)|合格|达标|能力尚可)/u;
const statedLimitation = /(?:不能|无法|不足以|不代表|不等于|尚难|难以|是否|没有|未提供|未给出|缺少)/u;
const compare = (text: string) => text.normalize('NFKC').replace(/>=/gu, '≥').replace(/<=/gu, '≤').replace(/\s+/gu, '');
const judged = (text: string, bound = '') => text.split(/[。；!?！？\r\n]/u).some(part =>
  statedJudgment.test(part) && !statedLimitation.test(part) && (!bound || compare(part).includes(bound)));
const assertedStatus = /(?:(?:达到|符合|视为|评为|判为)[^，。；!?\n]{0,28}(?:标准|合格|达标)|(?:能力|结果|指标|数值|测试|检查)(?:已|均|为)?(?:合格|达标|尚可))/u;

/** 只核查原记录以比较符给出值界限、而结论把同一结果写成判定标准的情况。 */
export function recordedResultBoundaries(candidate: MemberAssessmentCandidateV3, evidence: MemberEvidencePackageV3) {
  const refs = new Map(evidence.evidenceCatalog.map(item => [item.id, item]));
  const facts = new Map(evidence.facts.map(fact => [fact.observationId, fact]));
  return candidate.claims.flatMap(claim => {
    if (claim.kind !== 'source_fact' || claim.criteriaBasis || !claim.evidenceIds.length) return [];
    const sources = claim.evidenceIds.map(id => refs.get(id));
    const observationId = sources[0]?.observationId;
    if (!observationId || sources.some(source => source?.observationId !== observationId
      || source.quote && printedStandard.test(source.quote))) return [];
    const fact = facts.get(observationId);
    if (!fact || fact.valueKind !== 'numeric' || !fact.qualifier || fact.qualifier === 'eq'
      || fact.referenceRange || fact.reportedAbnormalFlag !== 'unknown' || printedStandard.test(fact.rawValue)) return [];
    const bound = /[<>≤≥]-?(?:\d+(?:\.\d+)?|\.\d+)/u.exec(compare(fact.rawValue))?.[0];
    if (!bound) return [];
    const affected = [claim, ...candidate.actions.filter(action => action.claimIds.includes(claim.id)),
      ...[candidate.overview, ...candidate.systems].filter(node => node.claimIds.includes(claim.id))].flatMap(node => {
      const combined = 'claimIds' in node && (node.claimIds.length > 1 || 'actionIds' in node);
      return visibleAssessmentTextFields(node).filter(field => judged(field.text, combined ? bound : ''))
        .map(({ field }) => ({ targetId: node.id, field }));
    });
    if (!affected.some(item => item.targetId === claim.id)) return [];
    return [{ targetId: claim.id, affected, originalName: fact.originalName, rawValue: fact.rawValue,
      qualifier: fact.qualifier, unit: fact.unit, evidenceIds: claim.evidenceIds }];
  });
}

/** 提到合格标准与断言测量已合格不同。只补核依旧含肯定判断的字段。 */
export function unresolvedRecordedResultFields(candidate: MemberAssessmentCandidateV3,
  boundaries: ReturnType<typeof recordedResultBoundaries>) {
  const nodes = new Map([candidate.overview, ...candidate.systems, ...candidate.claims, ...candidate.actions]
    .map(node => [node.id, node]));
  return boundaries.flatMap(boundary => boundary.affected).filter(({ targetId, field }) => {
    const node = nodes.get(targetId);
    return node && visibleAssessmentTextFields(node).some(item => item.field === field
      && item.text.split(/[。；!?！？\r\n]/u).some(part => assertedStatus.test(part) && !statedLimitation.test(part)));
  });
}

function preservesOtherFields(before: unknown, after: unknown, allowed: ReadonlySet<string>, path = ''): boolean {
  if (allowed.has(path)) return typeof before === 'string' && typeof after === 'string';
  if (before === after) return true;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object'
    || Array.isArray(before) !== Array.isArray(after)) return false;
  const left = before as Record<string, unknown>;
  const right = after as Record<string, unknown>;
  return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.hasOwn(right, key)
    && preservesOtherFields(left[key], right[key], allowed, Array.isArray(before) ? `${path}[${key}]` : path ? `${path}.${key}` : key));
}

/** 补核只能改列出的正文。比较引用、单位以外的兄弟字段以及读回依赖都保持原绑定。 */
export function recordedResultEditsStayInScope(candidate: MemberAssessmentCandidateV3,
  fields: ReturnType<typeof unresolvedRecordedResultFields>, review: ClinicalFocusedReviewV1): boolean {
  const nodes = new Map([candidate.overview, ...candidate.systems, ...candidate.claims, ...candidate.actions]
    .map(node => [node.id, node]));
  return review.results.every(decision => {
    const before = nodes.get(decision.targetId);
    const allowed = new Set(fields.filter(item => item.targetId === decision.targetId).map(item => item.field));
    return before && allowed.size && (decision.verdict !== 'replace'
      || decision.replacement && preservesOtherFields(before, decision.replacement.value, allowed));
  });
}
