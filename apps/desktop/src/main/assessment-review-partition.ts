import type { ClinicalFocusedReviewV1 } from '@contracts';
import { stableHash } from '@core';
import { isReportDemographicLabel } from './member-report-background.js';

export type ReviewRequest = Record<string, unknown> & { personId: string; inputSignature: string; targets: string[] };
export type ReviewInput = {
  request: ReviewRequest;
  sourceContext: unknown;
  targetNodes: Array<{ id: string; node: unknown }>;
};
type Decision = ClinicalFocusedReviewV1['results'][number];
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as ObjectValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const ids = (value: unknown): string[] => array(value).filter((id): id is string => typeof id === 'string');

export const FOCUSED_REVIEW_SOURCE_SCOPE = 'target-sources-v1';

function reviewSourceReferences(values: unknown[]) {
  const references = new Set<string>(), observations = new Set<string>(), spans = new Set<string>();
  const collect = (value: unknown, key = ''): void => {
    if (typeof value === 'string') {
      if (['evidenceIds', 'counterEvidenceIds', 'currentEvidenceIds', 'previousEvidenceIds', 'evidenceId', 'fromEvidenceId', 'toEvidenceId'].includes(key)) references.add(value);
      if (['observationId', 'sourceInstructionObservationId'].includes(key)) observations.add(value);
      if (key === 'sourceSpanId') spans.add(value);
    } else if (Array.isArray(value)) value.forEach((item) => collect(item, key));
    else for (const [field, child] of Object.entries(object(value))) collect(child, field);
  };
  values.forEach(value => collect(value));
  return { references, observations, spans };
}

/** 只省掉没有被本组及其前提引用的其他报告背景，保留全批的待核和已接纳目录。 */
export function scopeReviewGroupSources(input: ReviewInput): ReviewInput {
  const request: ReviewRequest = { ...input.request, sourceScope: FOCUSED_REVIEW_SOURCE_SCOPE };
  const source = object(input.sourceContext);
  const background = array(source.reportBackground).map(object);
  const catalog = array(source.evidenceCatalog).map(object);
  if (!background.length || input.request.targets.includes('overview')) return { ...input, request };

  const { references, observations, spans } = reviewSourceReferences([input.targetNodes,
    source.readOnlyNodes, source.readOnlyClaims, source.readOnlyActions, source.sourceInstructions,
    source.factTimes, source.factContexts, object(request.partitionReview).readOnlyDecisions,
    object(request.coverageRecovery).readOnlyDecisions]);
  const explicitlyUsed = (ref: ObjectValue) => references.has(ref.id as string)
    || observations.has(ref.observationId as string) || spans.has(ref.sourceSpanId as string);
  const documents = new Set(catalog.filter(explicitlyUsed).flatMap(ref => typeof ref.documentId === 'string' ? [ref.documentId] : []));
  if (!documents.size) return { ...input, request };
  const retained = background.filter(row => documents.has(row.documentId as string) || row.sourceRole === 'identity'
    || (typeof row.quote === 'string' && typeof row.sourceRole === 'string' && isReportDemographicLabel(row.quote, row.sourceRole))
    || spans.has(row.sourceSpanId as string) || ids(row.evidenceIds).some(id => references.has(id)));
  const backgrounds = new Set(background.flatMap(row => ids(row.evidenceIds)));
  const retainedIds = new Set(retained.flatMap(row => ids(row.evidenceIds)));
  return { ...input, request, sourceContext: { ...source, reportBackground: retained,
    evidenceCatalog: catalog.filter(ref => !backgrounds.has(ref.id as string) || retainedIds.has(ref.id as string) || explicitlyUsed(ref)) } };
}

/** 只读结构化引用；不从医学文本、器官名或相同数值猜依赖。 */
export function reviewNodeDependencies(node: unknown): string[] {
  const value = object(node);
  return [...new Set(['claimIds', 'relatedClaimIds', 'actionIds', 'knowledgeSourceIds'].flatMap((key) => ids(value[key])))];
}

export function restrictReviewPermissions(request: ReviewRequest, targets: readonly string[]): ReviewRequest {
  const result: ReviewRequest = { ...request, targets: [...targets] };
  for (const key of ['knowledgeOnlyTargetIds', 'rebuiltSystemStatusRestorations', 'actionDependencyRebindings']) {
    if (Array.isArray(request[key])) result[key] = request[key].filter((permission) =>
      targets.includes(typeof permission === 'string' ? permission : object(permission).targetId as string));
  }
  return result;
}

/** 强连通前提不能分开；其余按前提、行动、聚合顺序。原图和允许补边共同决定顺序。 */
export function orderedReviewComponents(input: ReviewInput): string[][] {
  const targetSet = new Set(input.request.targets);
  const nodes = new Map(input.targetNodes.map((item) => [item.id, item.node]));
  const source = object(input.sourceContext);
  for (const key of ['readOnlyClaims', 'readOnlyActions']) for (const value of array(source[key])) {
    const node = object(value);
    if (typeof node.id === 'string' && !nodes.has(node.id)) nodes.set(node.id, value);
  }
  const extra = new Map(array(input.request.actionDependencyRebindings).map((value) => {
    const entry = object(value);
    return [entry.targetId, ids(entry.allowedClaimIds)] as const;
  }));
  const edges = new Map<string, string[]>();
  for (const id of input.request.targets) {
    const visited = new Set<string>(), pending = [...reviewNodeDependencies(nodes.get(id)), ...(extra.get(id) ?? [])];
    while (pending.length) {
      const next = pending.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      pending.push(...reviewNodeDependencies(nodes.get(next)), ...(extra.get(next) ?? []));
    }
    edges.set(id, [...visited].filter((next) => targetSet.has(next)));
  }
  // 互相可达的目标合并；依赖闭包已计算，避免把循环拆成貌似独立的通过回执。
  const remaining = new Set(input.request.targets), components: string[][] = [];
  for (const id of input.request.targets) if (remaining.has(id)) {
    const component = input.request.targets.filter((other) => remaining.has(other)
      && (other === id || edges.get(id)!.includes(other) && edges.get(other)!.includes(id)));
    component.forEach((member) => remaining.delete(member));
    components.push(component);
  }
  const ordered: string[][] = [], done = new Set<string>();
  while (ordered.length < components.length) {
    const next = components.find((component) => !done.has(component[0]!)
      && component.every((id) => edges.get(id)!.every((dependency) => done.has(dependency) || component.includes(dependency))));
    if (!next) throw new Error('FOCUSED_REVIEW_DEPENDENCY_GRAPH_INVALID');
    ordered.push(next);
    next.forEach((id) => done.add(id));
  }
  return ordered;
}

/** 分组仍携带完整跨系统前提、反证和共同背景；已审前提使用真实最终回执，不能再改判。 */
export function projectReviewGroup(input: ReviewInput, targets: readonly string[], decisions: readonly Decision[], groupIndex: number): ReviewInput {
  const source = object(input.sourceContext), nodes = new Map(input.targetNodes.map((item) => [item.id, item.node]));
  for (const value of array(source.readOnlyNodes).map(object)) {
    if (typeof value.id === 'string' && value.node && !nodes.has(value.id)) nodes.set(value.id, value.node);
  }
  for (const key of ['readOnlyClaims', 'readOnlyActions']) for (const value of array(source[key])) {
    const node = object(value);
    if (typeof node.id === 'string' && !nodes.has(node.id)) nodes.set(node.id, value);
  }
  const prior = new Map(decisions.map((decision) => [decision.targetId, decision]));
  for (const decision of decisions) if (decision.replacement) nodes.set(decision.targetId, decision.replacement.value);
  const related = new Set(targets), pending = [...targets];
  while (pending.length) {
    const id = pending.pop()!;
    const permission = array(input.request.actionDependencyRebindings).map(object).find((item) => item.targetId === id);
    for (const dependency of [...reviewNodeDependencies(nodes.get(id)), ...ids(permission?.allowedClaimIds)]) {
      if (!related.has(dependency)) { related.add(dependency); pending.push(dependency); }
    }
  }
  const references = new Set<string>(), observations = new Set<string>();
  const collect = (value: unknown, key = ''): void => {
    if (typeof value === 'string') {
      if (['evidenceIds', 'counterEvidenceIds', 'currentEvidenceIds', 'previousEvidenceIds', 'evidenceId'].includes(key)) references.add(value);
      if (['observationId', 'sourceInstructionObservationId'].includes(key)) observations.add(value);
    } else if (Array.isArray(value)) value.forEach((item) => collect(item, key));
    else for (const [field, child] of Object.entries(object(value))) collect(child, field);
  };
  for (const id of related) collect(nodes.get(id));
  // 所有已提供的共同背景原样保留，不凭分组名称删掉年龄、方法或跨期条件。
  collect(source.reportBackground);
  const instructions = array(source.sourceInstructions).filter((value) => related.has(object(value).actionId as string));
  collect(instructions);
  const catalog = array(source.evidenceCatalog).map(object);
  for (const ref of catalog) if (references.has(ref.id as string) && typeof ref.observationId === 'string') observations.add(ref.observationId);
  const context: ObjectValue = { ...source,
    readOnlyClaims: array(source.readOnlyClaims).filter((value) => related.has(object(value).id as string)
      && prior.get(object(value).id as string)?.verdict !== 'hold').map((value) => nodes.get(object(value).id as string)),
    readOnlyActions: array(source.readOnlyActions).filter((value) => related.has(object(value).id as string)
      && prior.get(object(value).id as string)?.verdict !== 'hold').map((value) => nodes.get(object(value).id as string)),
    // 只读节点包含本轮先前分组实际替换后的值；held 的原值只保留在下面的回执中。
    readOnlyNodes: [...related].filter((id) => !targets.includes(id) && nodes.has(id) && prior.get(id)?.verdict !== 'hold')
      .map((id) => ({ id, node: nodes.get(id) })),
    sourceInstructions: instructions
  };
  if (Array.isArray(source.evidenceCatalog)) context.evidenceCatalog = catalog.filter((ref) =>
    references.has(ref.id as string) || observations.has(ref.observationId as string));
  for (const key of ['factTimes', 'factContexts']) if (Array.isArray(source[key])) {
    context[key] = source[key].filter((value) => observations.has(object(value).observationId as string));
  }
  const request = restrictReviewPermissions(input.request, targets);
  request.partitionReview = {
    version: 1, originalRequestHash: stableHash(input), originalTargets: input.request.targets, groupIndex,
    readOnlyDecisions: decisions.filter((decision) => related.has(decision.targetId)).map((decision) => ({
      decision, originalNode: input.targetNodes.find((item) => item.id === decision.targetId)!.node
    }))
  };
  return { request, sourceContext: context, targetNodes: input.targetNodes.filter((item) => targets.includes(item.id)) };
}
