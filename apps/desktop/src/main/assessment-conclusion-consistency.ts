import type { MemberAssessmentCandidateV3 } from '@contracts';
import { stableHash } from '@core';

type Node = Record<string, unknown>;
const object = (value: unknown): Node => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Node : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const ids = (value: unknown): string[] => list(value).filter((id): id is string => typeof id === 'string');
const dependencies = (node: Node): string[] => ['claimIds', 'relatedClaimIds', 'actionIds'].flatMap(key => ids(node[key]));

/** 按实际依赖传播“变化解释需对账”，不从体重、改善等词语自动判定医学对错。 */
export function assessmentConclusionConsistencyTargets(candidate: MemberAssessmentCandidateV3): string[] {
  const nodes = [candidate.overview, ...candidate.systems, ...candidate.claims, ...candidate.actions, ...candidate.questions];
  const targets = new Set(candidate.claims.filter(claim => claim.changeAssessment
    && claim.changeAssessment.direction !== 'first_record').map(claim => claim.id));
  for (let size = -1; size !== targets.size;) {
    size = targets.size;
    for (const node of nodes) if (dependencies(node as unknown as Node).some(id => targets.has(id))) targets.add(node.id);
  }
  return nodes.filter(node => targets.has(node.id)).map(node => node.id);
}

/**
 * 每组使用实际提供的最终节点构建对账清单；不把旧枚举或摘要当成健康改善证明。
 * 只给已有节点增加复核任务，不补引文、不改候选、不生成健康正文。
 */
export function buildConclusionConsistencyContext(sourceContext: unknown, targetNodes: unknown) {
  const source = object(sourceContext);
  const targets = list(targetNodes).map(object);
  const candidates = [...list(source.readOnlyClaims), ...list(source.readOnlyActions),
    ...list(source.readOnlyNodes).map(value => object(value).node), ...targets.map(value => value.node)];
  const byId = new Map<string, Node>();
  const ambiguous = new Set<string>();
  for (const value of candidates) {
    const node = object(value);
    if (typeof node.id !== 'string') continue;
    const previous = byId.get(node.id);
    if (previous && stableHash(previous) !== stableHash(node)) ambiguous.add(node.id);
    else byId.set(node.id, node);
  }
  const entries = targets.flatMap(target => {
    const node = object(target.node);
    if (typeof target.id !== 'string' || node.id !== target.id) return [];
    const visited = new Set<string>(), pending = [target.id];
    const claimIds: string[] = [], actionIds: string[] = [], unresolvedIds: string[] = [];
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const dependency = byId.get(id);
      if (!dependency || ambiguous.has(id)) { unresolvedIds.push(id); continue; }
      if (dependency.kind === 'interpretation') claimIds.push(id);
      if (id !== target.id && typeof dependency.why === 'string') actionIds.push(id);
      pending.push(...dependencies(dependency));
    }
    if (!claimIds.length && !unresolvedIds.length) return [];
    const fields = typeof node.headline === 'string' ? ['headline', 'summary', 'limitations']
      : typeof node.why === 'string' ? ['title', 'why', 'healthImprovement.goal', 'healthImprovement.startingPoint',
        'healthImprovement.priorityReason', 'caution', 'healthImprovement.adjustment']
      : typeof node.text === 'string' ? ['title', 'text', 'rationale', 'materialUncertainty', 'changeAssessment']
      : ['question', 'whyItMatters'];
    return [{ targetId: target.id, interpretationClaimIds: [...new Set(claimIds)].sort(),
      supportingActionIds: [...new Set(actionIds)].sort(), unresolvedIds: [...new Set(unresolvedIds)].sort(), fields }];
  });
  return { version: 'conclusion-consistency-v1', targets: entries };
}
