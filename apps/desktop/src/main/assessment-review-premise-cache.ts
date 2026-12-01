import { clinicalFocusedReviewV1Schema, type ClinicalFocusedReviewV1 } from '@contracts';
import { stableHash } from '@core';
import { z } from 'zod';
import type { FocusedReviewReceipt } from './assessment-review-coverage.js';
import { reviewNodeDependencies, type ReviewInput } from './assessment-review-partition.js';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const groupSchema = z.object({
  scopeHash: hashSchema,
  premises: z.record(z.string(), hashSchema),
  review: clinicalFocusedReviewV1Schema,
  receipts: z.array(z.object({
    response: z.object({ threadId: z.string().min(1), turnId: z.string().min(1), output: z.unknown() }),
    requestedTargetIds: z.array(z.string()).min(1),
    results: clinicalFocusedReviewV1Schema.shape.results,
    recheckedHeldPremiseIds: z.array(z.string()).min(1).optional()
  }))
}).strict();

export type ReviewGroupCheckpoint = { read: (key: string) => unknown; save: (key: string, value: unknown) => void };
type Group = z.infer<typeof groupSchema>;

/** 锁定候选、授权和共同资料，只把结构化的只读前提拆出来逐项比对。 */
export function reviewGroupScope(input: ReviewInput) {
  const { partitionReview, ...request } = input.request;
  const { readOnlyDecisions = [], ...partition } = partitionReview as {
    originalRequestHash: string; readOnlyDecisions?: Array<{ decision: ClinicalFocusedReviewV1['results'][number]; originalNode: unknown }>;
  };
  const { readOnlyNodes = [], readOnlyClaims = [], readOnlyActions = [], ...context } = input.sourceContext as {
    readOnlyNodes?: Array<{ id: string; node: unknown }>;
    readOnlyClaims?: Array<{ id: string }>;
    readOnlyActions?: Array<{ id: string }>;
  };
  const byId = new Map<string, unknown[]>();
  const add = (id: string, value: unknown) => {
    const current = byId.get(id) ?? [];
    current.push(value);
    byId.set(id, current);
  };
  for (const node of readOnlyNodes) add(node.id, node);
  for (const node of [...readOnlyClaims, ...readOnlyActions]) add(node.id, node);
  for (const item of readOnlyDecisions) add(item.decision.targetId, item);
  return {
    key: stableHash({ version: 1, partition, targets: request.targets }),
    scopeHash: stableHash({ request, partition, context, targetNodes: input.targetNodes }),
    premises: Object.fromEntries([...byId].map(([id, values]) => [id, stableHash(values)]))
  };
}

export function saveReviewedGroup(checkpoint: ReviewGroupCheckpoint, scope: ReturnType<typeof reviewGroupScope>,
  review: ClinicalFocusedReviewV1, receipts: FocusedReviewReceipt[]) {
  const value = { scopeHash: scope.scopeHash, premises: scope.premises, review, receipts };
  checkpoint.save(scope.key, { value, hash: stableHash(value) });
}

export function readReviewedGroup(checkpoint: ReviewGroupCheckpoint, scope: ReturnType<typeof reviewGroupScope>,
  input: ReviewInput): Group | null {
  const raw = checkpoint.read(scope.key) as { value?: unknown; hash?: unknown } | null;
  if (!raw?.value || raw.hash !== stableHash(raw.value)) return null;
  const checked = groupSchema.safeParse(raw.value);
  if (!checked.success) return null;
  const group = checked.data;
  const { request } = input;
  if (group.scopeHash !== scope.scopeHash || group.review.personId !== request.personId
    || group.review.inputSignature !== request.inputSignature) return null;
  const expected = new Map(group.review.results.map(result => [result.targetId, stableHash(result)]));
  const audited = group.receipts.flatMap(receipt => receipt.results);
  if (expected.size !== request.targets.length || group.review.results.length !== expected.size
    || request.targets.some(id => !expected.has(id)) || audited.length !== expected.size
    || new Set(audited.map(result => result.targetId)).size !== expected.size
    || group.receipts.some(receipt => !Object.hasOwn(receipt.response, 'output')
      || receipt.results.some(result => !receipt.requestedTargetIds.includes(result.targetId)
        || expected.get(result.targetId) !== stableHash(result)))) return null;
  return group;
}

/** 同时检查原节点、上次修订节点及本目标的补边权限，并向依赖这些目标的节点传播。 */
export function changedReviewTargets(input: ReviewInput, scope: ReturnType<typeof reviewGroupScope>, previous: Group): string[] {
  const affected = new Set([...Object.keys(previous.premises), ...Object.keys(scope.premises)]
    .filter(id => previous.premises[id] !== scope.premises[id]));
  const results = new Map(previous.review.results.map(result => [result.targetId, result]));
  const permissions = new Map(((input.request.actionDependencyRebindings ?? []) as Array<{ targetId: string; allowedClaimIds: string[] }>)
    .map(permission => [permission.targetId, permission.allowedClaimIds]));
  const dependencies = input.targetNodes.map(({ id, node }) => ({ id, refs: [
    ...reviewNodeDependencies(node), ...reviewNodeDependencies(results.get(id)?.replacement?.value), ...permissions.get(id) ?? []
  ] }));
  let size = 0;
  while (size !== affected.size) {
    size = affected.size;
    for (const { id, refs } of dependencies) if (refs.some(ref => affected.has(ref))) affected.add(id);
  }
  return input.request.targets.filter(id => affected.has(id));
}
