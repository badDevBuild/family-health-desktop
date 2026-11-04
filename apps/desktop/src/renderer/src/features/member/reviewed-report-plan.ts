import { instructionTextEvidence, reviewedSourceInstructionEvidence, sourceInstructionActionMatches } from '@contracts';
import type { HealthAction, MemberAssessmentSnapshotV3, MemberEvidenceRef } from '@contracts';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** 仅供页面分类：跨页原句须由本次逐项对账、唯一已复核节点及全部同原件引文共同证明。
 * 不改变存储层的计划采纳规则；有新对账却不满足时，也不回退到旧单页识别。
 */
export function reviewedReportPlanEvidence(action: HealthAction,
  snapshot: MemberAssessmentSnapshotV3): MemberEvidenceRef[] {
  const coverage = snapshot.sourceInstructionCoverage;
  if (!coverage) return reviewedSourceInstructionEvidence(action, snapshot);
  if (!snapshot.id || !snapshot.personId || !['current', 'stale'].includes(snapshot.status)
    || snapshot.validationMode !== 'local_and_focused_review'
    || !snapshot.reviewedTargetIds.includes(action.id) || snapshot.heldTargetIds.includes(action.id)) return [];
  const nodes = snapshot.actions.filter(node => node.id === action.id);
  const requests = coverage.requests.filter(item => item.observationId === action.sourceInstructionObservationId);
  const results = coverage.results.filter(item => item.observationId === action.sourceInstructionObservationId
    || item.actionId === action.id);
  const request = requests.length === 1 ? requests[0] : undefined;
  if (nodes.length !== 1 || canonical(nodes[0]) !== canonical(action) || !request
    || !sourceInstructionActionMatches(action, request) || results.length !== 1
    || results[0]?.observationId !== request.observationId || results[0]?.actionId !== action.id
    || results[0]?.outcome !== 'represented' || results[0]?.reason !== null
    || new Set(request.evidenceIds).size !== request.evidenceIds.length) return [];
  const refs = request.evidenceIds.flatMap(id => {
    const matches = snapshot.evidenceCatalog.filter(source => source.id === id);
    const source = matches.length === 1 ? matches[0] : undefined;
    return source && ['observation', 'clinical_finding'].includes(source.kind)
      && source.observationId === request.observationId && source.documentId === request.documentId
      && source.sourceSpanId !== null && source.knowledgeId === null ? [source] : [];
  });
  return refs.length === request.evidenceIds.length && instructionTextEvidence(request.firstStep, refs).length
    ? refs : [];
}
