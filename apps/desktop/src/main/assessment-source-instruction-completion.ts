import { z } from 'zod';
import { healthActionSchema, sourceInstructionActionMatches, type HealthAction, type SourceInstructionRequest,
  type MemberAssessmentCandidateV3, type MemberEvidencePackageV3 } from '@contracts';
import { stableHash } from '@core';
import { bindAssessmentSourceInstructions } from './assessment-source-instructions.js';

export function sourceInstructionAdditionId(request: SourceInstructionRequest): string {
  return `source-plan-${stableHash(request.observationId).slice(0, 24)}`;
}

export function missingSourceInstructions(candidate: MemberAssessmentCandidateV3,
  requests: readonly SourceInstructionRequest[]): SourceInstructionRequest[] {
  return requests.filter(request => !candidate.actions.some(action =>
    action.sourceInstructionObservationId === request.observationId));
}

/** 一次补齐阶段，每组至多八个完整来源，最多32组；不截断原句，不循环追加。 */
export function sourceInstructionCompletionGroups(requests: readonly SourceInstructionRequest[]): SourceInstructionRequest[][] {
  const groups: SourceInstructionRequest[][] = [];
  for (const request of requests) {
    let group = groups.at(-1);
    const cost = (items: readonly SourceInstructionRequest[]) => items.reduce((sum, item) =>
      sum + JSON.stringify(item).length + 2_000, 0);
    if (cost([request]) > 32_000) throw new Error('SOURCE_INSTRUCTION_COMPLETION_TOO_LARGE');
    if (!group || group.length >= 8 || cost([...group, request]) > 32_000) {
      group = []; groups.push(group);
    }
    group.push(request);
  }
  if (groups.length > 32) throw new Error('SOURCE_INSTRUCTION_COMPLETION_TOO_LARGE');
  return groups;
}

export function sourceInstructionAdditionSchema(personId: string, inputSignature: string, count: number) {
  return z.object({ personId: z.literal(personId), inputSignature: z.literal(inputSignature),
    actions: z.array(healthActionSchema).length(count) }).strict();
}

/** 只合入本组真实生成的缺项，其余正文和事实均不修改。所有新节点仍须本次P04。 */
export function appendSourceInstructions(candidate: MemberAssessmentCandidateV3, actions: HealthAction[],
  requests: readonly SourceInstructionRequest[], evidencePackage: MemberEvidencePackageV3): MemberAssessmentCandidateV3 | null {
  if (candidate.personId !== evidencePackage.identity.personId || actions.length !== requests.length) return null;
  const occupied = new Set(['overview', ...candidate.claims.map(item => item.id), ...candidate.actions.map(item => item.id),
    ...candidate.systems.map(item => item.id), ...candidate.questions.map(item => item.id), ...candidate.knowledgeSources.map(item => item.id)]);
  const binding = bindAssessmentSourceInstructions({ ...candidate, actions }, evidencePackage.facts, evidencePackage.evidenceCatalog);
  if (binding.issues.length) return null;
  const additions = binding.candidate.actions;
  const seen = new Set<string>();
  for (const action of additions) {
    const request = requests.find(item => item.observationId === action.sourceInstructionObservationId);
    const fact = evidencePackage.facts.find(item => item.observationId === request?.observationId);
    if (!request || !fact || seen.has(request.observationId) || !sourceInstructionActionMatches(action, request)
      || action.id !== sourceInstructionAdditionId(request) || occupied.has(action.id)
      || candidate.actions.some(item => item.sourceInstructionObservationId === request.observationId)
      || action.claimIds.length || action.knowledgeSourceIds.length
      || action.evidenceIds.some(id => !fact.evidenceIds.includes(id))
      || action.systemIds.some(id => !fact.systemIds.includes(id))) return null;
    seen.add(request.observationId);
  }
  const result = structuredClone(candidate);
  result.actions.push(...structuredClone(additions));
  // 仅追加系统导航边，不生成摘要或新的医学依赖。
  for (const system of result.systems) for (const action of additions) {
    if (action.systemIds.includes(system.systemId)) system.actionIds.push(action.id);
  }
  return result;
}
