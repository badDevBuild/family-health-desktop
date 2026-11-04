import type { HealthAction, MemberAssessmentSnapshotV3, MemberEvidencePackageV3,
  SourceInstructionRequest, SourceInstructionCoverage } from './member-assessment-v3.js';
import type { MemberEvidenceRef } from './member-v2.js';

export type SourceInstructionFact = Pick<MemberEvidencePackageV3['facts'][number],
  'observationId' | 'documentId' | 'rawValue' | 'valueKind' | 'sourceKind'>;

/** 跨页原句可由多个真实片段完整覆盖；只忽略排版空白，不补字、不改标点、不猜重复位置。 */
export function instructionTextEvidence(text: string, references: readonly MemberEvidenceRef[]): MemberEvidenceRef[] {
  const source = text.replace(/\s/gu, '');
  if (!source) return [];
  const covered = new Uint8Array(source.length);
  const used: MemberEvidenceRef[] = [];
  for (const ref of references) {
    const quote = ref.quote?.replace(/\s/gu, '');
    if (!quote) continue;
    if (quote.includes(source)) return [ref];
    const start = source.indexOf(quote);
    if (start < 0 || source.indexOf(quote, start + 1) >= 0) continue;
    covered.fill(1, start, start + quote.length); used.push(ref);
  }
  return covered.every(value => value === 1) ? used : [];
}

/** 必须仍能定位到当前同一原件的完整原句；不按主题、关键词或同值合并来源。 */
export function currentInstructionEvidence(fact: SourceInstructionFact,
  catalog: readonly MemberEvidenceRef[]): MemberEvidenceRef[] {
  return instructionTextEvidence(fact.rawValue, catalog.filter(ref => ['observation', 'clinical_finding'].includes(ref.kind)
    && ref.observationId === fact.observationId && ref.documentId === fact.documentId
    && ref.sourceSpanId !== null && ref.knowledgeId === null
    && catalog.filter(other => other.id === ref.id).length === 1));
}

/** 历史快照按新到旧传入，向前查找当前版本遗漏的来源，不复制旧分析、标题或行动解释。 */
export function buildSourceInstructionRequests(personId: string, facts: readonly SourceInstructionFact[],
  catalog: readonly MemberEvidenceRef[], snapshots: readonly MemberAssessmentSnapshotV3[]): SourceInstructionRequest[] {
  const requests = new Map<string, SourceInstructionRequest>();
  const factsById = new Map(facts.map(fact => [fact.observationId, fact]));
  for (const snapshot of snapshots) {
    if (snapshot.personId !== personId || !['current', 'stale'].includes(snapshot.status)
      || snapshot.validationMode !== 'local_and_focused_review') continue;
    for (const action of snapshot.actions) {
      const sourceId = action.sourceInstructionObservationId;
      const fact = sourceId ? factsById.get(sourceId) : undefined;
      if (!fact || requests.has(fact.observationId) || fact.valueKind !== 'text' || fact.sourceKind !== 'report'
        || facts.filter(other => other.observationId === fact.observationId).length !== 1
        || fact.rawValue !== action.firstStep
        || action.kind !== 'documented_plan' || !snapshot.reviewedTargetIds.includes(action.id)
        || snapshot.heldTargetIds.includes(action.id) || snapshot.actions.filter(other => other.id === action.id).length !== 1
        || !['documented', 'none'].includes(action.timingBasis)) continue;
      const oldRefs = currentInstructionEvidence(fact, snapshot.evidenceCatalog.filter(ref => action.evidenceIds.includes(ref.id)));
      const refs = instructionTextEvidence(fact.rawValue, currentInstructionEvidence(fact, catalog).filter(ref => oldRefs.some(old =>
        old.documentId === ref.documentId && old.sourceSpanId === ref.sourceSpanId)));
      if (!refs.length) continue;
      requests.set(fact.observationId, { observationId: fact.observationId, documentId: fact.documentId,
        firstStep: fact.rawValue, timing: action.timing, timingBasis: action.timingBasis as 'documented' | 'none',
        evidenceIds: refs.map(ref => ref.id).sort() });
    }
  }
  return [...requests.values()].sort((a, b) => a.observationId.localeCompare(b.observationId));
}

export function sourceInstructionActionMatches(action: HealthAction, request: SourceInstructionRequest): boolean {
  return action.kind === 'documented_plan' && action.sourceInstructionObservationId === request.observationId
    && action.firstStep === request.firstStep && action.timing === request.timing
    && action.timingBasis === request.timingBasis && request.evidenceIds.every(id => action.evidenceIds.includes(id));
}

/** 只能记录真实正文节点或真实隔离审计，缺少模型节点不能凭空造一个 held。 */
export function reconcileSourceInstructions(snapshot: Pick<MemberAssessmentSnapshotV3,
  'actions' | 'reviewedTargetIds' | 'heldTargetIds' | 'reviewAuditRecords'>,
  requests: readonly SourceInstructionRequest[]): SourceInstructionCoverage | null {
  const results: SourceInstructionCoverage['results'] = [];
  for (const request of requests) {
    const actions = snapshot.actions.filter(action => action.sourceInstructionObservationId === request.observationId);
    if (actions.length) {
      const action = actions[0]!;
      if (actions.length !== 1 || !sourceInstructionActionMatches(action, request)
        || !snapshot.reviewedTargetIds.includes(action.id) || snapshot.heldTargetIds.includes(action.id)) return null;
      results.push({ observationId: request.observationId, actionId: action.id, outcome: 'represented', reason: null });
      continue;
    }
    const records = snapshot.reviewAuditRecords?.records.filter(record => record.outcome === 'held'
      && snapshot.heldTargetIds.includes(record.targetId) && record.original.nodeType === 'action'
      && record.original.value.sourceInstructionObservationId === request.observationId
      && (record.modelDecision?.verdict === 'hold' || record.localReasonCodes.length > 0)) ?? [];
    const ids = [...new Set(records.map(record => record.targetId))];
    if (ids.length !== 1) return null;
    const record = records.at(-1)!;
    results.push({ observationId: request.observationId, actionId: record.targetId, outcome: 'held',
      reason: record.modelDecision?.verdict === 'hold' ? record.modelDecision.reason : record.localReasonCodes[0]! });
  }
  return { version: 1, requests: [...requests], results };
}
