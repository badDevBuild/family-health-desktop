import { z } from 'zod';
import { clinicalFocusedReviewV1Schema, healthActionSchema, healthClaimSchema, memberEvidenceRefSchema,
  type AssessmentComparisonRequest, type ClinicalFocusedReviewV1, type MemberEvidencePackageV3, type MemberEvidenceRef } from '@contracts';
import { stableHash } from '@core';
import { buildP04Prompt } from './prompts/lean.js';
import { comparisonAdditionId, matchesComparisonRequest, preservesComparisonSources } from './assessment-comparison-continuity.js';
import { orderedReviewComponents, projectReviewGroup, restrictReviewPermissions, reviewNodeDependencies, scopeReviewGroupSources,
  type ReviewInput, type ReviewRequest } from './assessment-review-partition.js';
import { focusedReviewEditsSchema, focusedReviewEditBindings, materializeFocusedReviewEdits, scopedFocusedReviewResultSchema,
  unpackFocusedReviewTargets, FOCUSED_REVIEW_TARGET_FORMAT } from './assessment-review-edits.js';
import { sameAssessmentFactLocation } from './assessment-evidence-resolution.js';
import { terminalStructuredFailureCode } from './assessment-turn-checkpoint.js';
import { isAssessmentContextLimit } from './member-evidence-transport.js';
import { requestFitsTokenBudget, type RequestTokenBudget } from './ai-request-budget.js';
import { changedReviewTargets, readReviewedGroup, reviewGroupScope, saveReviewedGroup,
  type ReviewGroupCheckpoint } from './assessment-review-premise-cache.js';
import { restoreReviewComparisonSources } from './assessment-review-comparison-sources.js';

type TurnResponse = { threadId: string; turnId: string; output: unknown };
export type FocusedReviewReceipt = {
  response: TurnResponse;
  results: ClinicalFocusedReviewV1['results'];
  requestedTargetIds: string[];
  recheckedHeldPremiseIds?: string[] | undefined;
};
type ReviewOutcome = { ok: true; review: ClinicalFocusedReviewV1; receipts: FocusedReviewReceipt[] }
  | { ok: false; reason: string; exhaustedDependencyRepair?: FocusedReviewReceipt };
const outputLimit = 'CODEX_OUTPUT_LIMIT_EXCEEDED';

function boundComparisonTargets(request: ReviewRequest): ReadonlySet<string> {
  const recovery = request.coverageRecovery as { comparisonSourceTargetIds?: string[] } | undefined;
  return new Set(recovery?.comparisonSourceTargetIds ?? []);
}

function boundDependencyTargets(request: ReviewRequest): ReadonlySet<string> {
  const recovery = request.coverageRecovery as { invalidDependencyTargetIds?: string[] } | undefined;
  return new Set(recovery?.invalidDependencyTargetIds ?? []);
}

function suppliedReviewDependencies(input: ReviewInput) {
  const source = input.sourceContext as { readOnlyNodes?: ReviewInput['targetNodes'] };
  const visible = [...input.targetNodes, ...source.readOnlyNodes ?? []];
  return {
    claims: [...new Set(visible.filter(({ id, node }) => healthClaimSchema.safeParse(node).data?.id === id).map(item => item.id))],
    actions: [...new Set(visible.filter(({ id, node }) => healthActionSchema.safeParse(node).data?.id === id).map(item => item.id))]
  };
}

function invalidRecoveryDependencyTargets(input: ReviewInput, review: ClinicalFocusedReviewV1): string[] {
  if (!input.request.heldReviewRecovery) return [];
  const { claims, actions } = suppliedReviewDependencies(input);
  const claimIds = new Set(claims), actionIds = new Set(actions);
  const checkEmpty = boundDependencyTargets(input.request);
  return review.results.flatMap(result => {
    const value = result.replacement?.value as { claimIds?: string[]; actionIds?: string[]; relatedClaimIds?: string[] } | undefined;
    // 无法绑定任何前提时，删空依赖并再次写一份摘要不构成有效修复。
    if (checkEmpty.has(result.targetId) && result.replacement?.nodeType === 'system'
      && !value?.claimIds?.length && !value?.actionIds?.length) return [result.targetId];
    return value && ([...value.claimIds ?? [], ...value.relatedClaimIds ?? []].some(id => !claimIds.has(id))
      || value.actionIds?.some(id => !actionIds.has(id))) ? [result.targetId] : [];
  });
}

/** 补齐已请求回执不是可选文风修补，传输失败不得被后置阶段降级为可发布。 */
export class FocusedReviewCoverageRecoveryError extends Error {
  constructor(cause: unknown) { super('FOCUSED_REVIEW_COVERAGE_RECOVERY_INTERRUPTED', { cause }); }
}

/** 传输契约绑定本次确切范围；本地仍检查重复 ID，数组长度不能代替集合覆盖。 */
export function focusedReviewOutputSchema(request: ReviewRequest, input?: ReviewInput, fixedTargets = false,
  constrainEvidence = false): Record<string, unknown> {
  if (!request.targets.length || new Set(request.targets).size !== request.targets.length) {
    throw new Error('FOCUSED_REVIEW_COVERAGE_MISMATCH');
  }
  const context = input?.sourceContext as { evidenceCatalog?: unknown } | undefined;
  const catalog = z.array(memberEvidenceRefSchema).safeParse(context?.evidenceCatalog);
  const records = catalog.success ? catalog.data : [];
  const allowed = constrainEvidence ? [...new Set(records.map(ref => ref.id))] : undefined;
  const comparisons = boundComparisonTargets(request);
  const dependencyTargets = boundDependencyTargets(request);
  const dependencies = input && dependencyTargets.size ? suppliedReviewDependencies(input) : undefined;
  const scoped = input?.targetNodes.map(({ id, node }) => {
    const ids = (node as { evidenceIds?: string[] }).evidenceIds ?? [];
    const originals = request.reviewPolicy === 'model_semantics_v1' ? [] : records.filter(ref => ids.includes(ref.id));
    const aliases = originals.length ? records.filter(ref => originals.some(old => sameAssessmentFactLocation(old, ref))).map(ref => ref.id) : [];
    return scopedFocusedReviewResultSchema(id, node, aliases, request.reviewPolicy === 'model_semantics_v1', allowed, comparisons.has(id),
      dependencyTargets.has(id) ? dependencies : undefined);
  }).filter(schema => schema !== null);
  if (scoped?.length && scoped.length !== request.targets.length) throw new Error('FOCUSED_REVIEW_NODE_SCHEMA_INVALID');
  if (fixedTargets) {
    const byId = new Map(input?.targetNodes.map((node, index) => [node.id, scoped?.[index]]));
    return z.toJSONSchema(z.object({
      wireFormat: z.literal(FOCUSED_REVIEW_TARGET_FORMAT), schemaVersion: z.literal(1),
      personId: z.literal(request.personId), inputSignature: z.literal(request.inputSignature),
      resultsByTarget: z.object(Object.fromEntries(request.targets.map(id => [id, byId.get(id)
        ?? focusedReviewEditsSchema.shape.results.element.extend({ targetId: z.literal(id) })]))).strict()
    }).strict(), { target: 'draft-7' }) as Record<string, unknown>;
  }
  const item = scoped?.length ? scoped.length === 1 ? scoped[0]! : z.union([scoped[0]!, scoped[1]!, ...scoped.slice(2)])
    : focusedReviewEditsSchema.shape.results.element.extend({ targetId: z.enum(request.targets as [string, ...string[]]) });
  return z.toJSONSchema(focusedReviewEditsSchema.extend({
    personId: z.literal(request.personId), inputSignature: z.literal(request.inputSignature),
    results: z.array(item).length(request.targets.length)
  }), { target: 'draft-7' }) as Record<string, unknown>;
}

function invalidReferenceTargets(input: ReviewInput, review: ClinicalFocusedReviewV1): string[] {
  const source = input.sourceContext as { evidenceCatalog?: Array<{ id: string }> };
  const available = new Set(source.evidenceCatalog?.map(item => item.id) ?? []);
  const invalidRefs = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(invalidRefs);
    if (!node || typeof node !== 'object') return false;
    return Object.entries(node).some(([key, value]) =>
      ['evidenceIds', 'counterEvidenceIds', 'currentEvidenceIds', 'previousEvidenceIds'].includes(key)
        && Array.isArray(value) ? value.some(id => !available.has(id)) : invalidRefs(value));
  };
  return review.results.filter(item => item.replacement && invalidRefs(item.replacement.value)).map(item => item.targetId);
}

function unsentComparisonTargets(input: ReviewInput, review: ClinicalFocusedReviewV1): string[] {
  const context = input.sourceContext as { evidenceCatalog?: MemberEvidenceRef[] };
  const available = new Set(context.evidenceCatalog?.map(ref => ref.id) ?? []);
  const nodes = new Map(input.targetNodes.map(({ id, node }) => [id, node]));
  return review.results.flatMap(result => {
    if (result.verdict === 'hold') return [];
    const claim = healthClaimSchema.safeParse(nodes.get(result.targetId));
    const comparison = claim.success ? claim.data.changeAssessment : undefined;
    return comparison && [...comparison.currentEvidenceIds, ...comparison.previousEvidenceIds]
      .some(id => !available.has(id)) ? [result.targetId] : [];
  });
}

function changedComparisonSourceTargets(input: ReviewInput, review: ClinicalFocusedReviewV1,
  comparisons: readonly AssessmentComparisonRequest[]): string[] {
  if (!comparisons.length) return [];
  const context = input.sourceContext as { evidenceCatalog?: MemberEvidenceRef[] };
  const sources = new Map((context.evidenceCatalog ?? []).map(ref => [ref.id, ref]));
  const requests = new Map(comparisons.map(request => [request.topicKey, request]));
  const nodes = new Map(input.targetNodes.map(item => [item.id, item.node]));
  return review.results.flatMap(result => {
    if (result.verdict !== 'replace') return [];
    const original = healthClaimSchema.safeParse(nodes.get(result.targetId));
    if (!original.success) return [];
    const request = requests.get(original.data.topicKey);
    if (!request || (comparisonAdditionId(request) !== result.targetId
      && !matchesComparisonRequest(original.data, request, sources))) return [];
    return result.replacement?.nodeType === 'claim'
      && preservesComparisonSources(original.data, result.replacement.value, request, sources) ? [] : [result.targetId];
  });
}

function forwardDependencyTargets(input: ReviewInput, review: ClinicalFocusedReviewV1,
  pendingTargets: ReadonlySet<string> | undefined): string[] {
  if (!pendingTargets?.size) return [];
  const nodes = new Map(input.targetNodes.map(item => [item.id, item.node]));
  return review.results.filter(result => result.verdict !== 'hold'
    && reviewNodeDependencies(result.replacement?.value ?? nodes.get(result.targetId)).some(id => pendingTargets.has(id)))
    .map(result => result.targetId);
}

/** 同一个证据白名单可以约束多个字段，只在 JSON Schema 中共享其定义。 */
function shareEvidenceEnum(schema: Record<string, unknown>, input: ReviewInput): Record<string, unknown> {
  const source = input.sourceContext as { evidenceCatalog?: Array<{ id: string }> };
  const evidenceIds = [...new Set(source.evidenceCatalog?.map(item => item.id) ?? [])];
  if (!evidenceIds.length || schema.definitions !== undefined) return schema;
  let sharedCount = 0;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    if (Object.keys(node).length === 2 && node.type === 'string' && Array.isArray(node.enum)
      && node.enum.length === evidenceIds.length && node.enum.every((id, index) => id === evidenceIds[index])) {
      sharedCount++;
      return { $ref: '#/definitions/focusedReviewEvidenceId' };
    }
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]));
  };
  const shared = visit(schema) as Record<string, unknown>;
  return sharedCount > 1 ? { ...shared, definitions: { focusedReviewEvidenceId: { type: 'string', enum: evidenceIds } } } : schema;
}

type ReviewInspection = { ok: true; review: ClinicalFocusedReviewV1; missingIds: string[]; invalidFormatIds: string[] }
  | { ok: false; reason: string };

function inspectReview(response: TurnResponse, request: ReviewRequest, nodes: ReviewInput['targetNodes']): ReviewInspection {
  const parsed = clinicalFocusedReviewV1Schema.safeParse(materializeFocusedReviewEdits(response.output, nodes, boundComparisonTargets(request)));
  if (!parsed.success) return { ok: false, reason: 'focused_review_schema_invalid' };
  if (parsed.data.personId !== request.personId || parsed.data.inputSignature !== request.inputSignature) {
    return { ok: false, reason: 'FOCUSED_REVIEW_SCOPE_MISMATCH' };
  }
  const ids = parsed.data.results.map((result) => result.targetId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !request.targets.includes(id))) {
    return { ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' };
  }
  return { ok: true, review: parsed.data, missingIds: request.targets.filter((id) => !ids.includes(id)), invalidFormatIds: [] };
}

/** 仅在成员、签名和所有固定目标的键均对齐后，允许独立验证同一回包中的其余目标。 */
function inspectPartialFixedReview(response: TurnResponse, request: ReviewRequest, nodes: ReviewInput['targetNodes']): ReviewInspection {
  const raw = response.output as { wireFormat?: unknown } | null;
  if (raw?.wireFormat !== FOCUSED_REVIEW_TARGET_FORMAT) return { ok: false, reason: 'focused_review_schema_invalid' };
  const envelope = unpackFocusedReviewTargets(raw) as {
    personId: string; inputSignature: string; results: Array<{ targetId: string }>;
  } | null;
  if (!envelope || envelope.personId !== request.personId || envelope.inputSignature !== request.inputSignature
    || envelope.results.some(row => !request.targets.includes(row.targetId))) return { ok: false, reason: 'focused_review_schema_invalid' };
  const results: ClinicalFocusedReviewV1['results'] = [];
  const invalidFormatIds: string[] = [];
  for (const row of envelope.results) {
    const checked = materializeFocusedReviewEdits({ ...envelope, results: [row] }, nodes, boundComparisonTargets(request))?.results[0];
    if (checked) results.push(checked);
    else invalidFormatIds.push(row.targetId);
  }
  return results.length ? { ok: true, review: { schemaVersion: 1, personId: request.personId,
    inputSignature: request.inputSignature, results }, invalidFormatIds,
    missingIds: request.targets.filter(id => !envelope.results.some(row => row.targetId === id)) }
    : { ok: false, reason: 'focused_review_schema_invalid' };
}

/** 先到的决定不能为后来补核改动的前提背书；沿真实结构化依赖检查，不猜正文含义。 */
function changesEarlierPremise(input: ReviewInput, first: ClinicalFocusedReviewV1, second: ClinicalFocusedReviewV1): boolean {
  const nodes = new Map(input.targetNodes.map((item) => [item.id, item.node]));
  for (const result of first.results) if (result.replacement) nodes.set(result.targetId, result.replacement.value);
  const changed = new Set(second.results.filter((result) => result.verdict === 'hold'
    || result.verdict === 'replace' && result.replacement
      && stableHash(result.replacement.value) !== stableHash(nodes.get(result.targetId))).map((result) => result.targetId));
  return first.results.some((result) => {
    if (result.verdict === 'hold') return false;
    const visited = new Set<string>();
    const pending = reviewNodeDependencies(nodes.get(result.targetId));
    while (pending.length) {
      const id = pending.pop()!;
      if (changed.has(id)) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      pending.push(...reviewNodeDependencies(nodes.get(id)));
    }
    return false;
  });
}

function dependentReviewTargets(input: ReviewInput, review: ClinicalFocusedReviewV1, roots: ReadonlySet<string>): Set<string> {
  const affected = new Set(roots);
  const original = new Map(input.targetNodes.map(item => [item.id, item.node]));
  let size = 0;
  while (size !== affected.size) {
    size = affected.size;
    for (const result of review.results) {
      if (result.verdict === 'hold') continue;
      const dependencies = [...reviewNodeDependencies(original.get(result.targetId)), ...reviewNodeDependencies(result.replacement?.value)];
      if (dependencies.some(id => affected.has(id))) affected.add(result.targetId);
    }
  }
  return affected;
}

/**
 * 一个综合的各次 P04 共用一次缺回执补核机会。只补缺 ID，不把技术遗漏伪造为医学 hold。
 * run 必须沿既有完整请求检查点：重入按相同顺序重放已存回包，因此预算不会因进程重启归零。
 */
export function createCompleteFocusedReviewer(run: (input: {
  prompt: string; outputSchema: Record<string, unknown>; allowWebSearch: boolean; resumeOnly?: boolean;
}, protectPendingFieldReview?: boolean) => Promise<TurnResponse>, options: { maxRequestChars?: number; maxPartitionGroups?: number;
  maxOutputTargets?: number; maxOutputNodeChars?: number; maxOutputSchemaChars?: number;
  tokenBudget?: RequestTokenBudget;
  compactContext?: boolean;
  scopeSources?: boolean;
  comparisonRequests?: readonly AssessmentComparisonRequest[];
  comparisonEvidence?: Pick<MemberEvidencePackageV3, 'identity' | 'evidenceCatalog' | 'facts'>;
  groupCheckpoint?: ReviewGroupCheckpoint;
  /** 分组复核时为前组回执额外预留的字符数；缺省 0，仅 Antigravity 路径开启。 */
  partitionReviewReserveChars?: number } = {}):
  (input: ReviewInput, readSavedFieldReview?: true) => Promise<ReviewOutcome> {
  let coverageRecoveryUsed = false;
  let partitionGroupsUsed = 0;
  // 同时预算完整正文和输出契约，给协议与下一阶段回执留余量；不是token数量估算。
  const maxChars = options.maxRequestChars ?? 900_000;
  const maxGroups = options.maxPartitionGroups ?? 32;
  // 输入装得下不代表输出能完成。小批完整目标及字段规模控制输出风险，不截断正文或引用。
  const maxOutputTargets = options.maxOutputTargets ?? 8;
  const maxOutputNodeChars = options.maxOutputNodeChars ?? 32_000;
  const maxOutputSchemaChars = options.maxOutputSchemaChars ?? 120_000;
  const reserveChars = options.partitionReviewReserveChars ?? 0;
  const partitionOverhead = (request: ReviewRequest) => reserveChars > 0 && request.partitionReview
    ? JSON.stringify(request.partitionReview).length + reserveChars
    : 0;
  const prepare = ({ request, sourceContext, targetNodes }: ReviewInput, compact = false) => ({
    prompt: buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes, compact),
    outputSchema: focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }), allowWebSearch: false
  });
  const prepareFixed = (input: ReviewInput, constrainEvidence = false, compact = options.compactContext === true) => {
    const prepared = prepare(input, compact);
    const schema = focusedReviewOutputSchema(input.request, input, true, constrainEvidence);
    return { ...prepared,
      prompt: `## 固定目标回包\n本次输出 wireFormat="${FOCUSED_REVIEW_TARGET_FORMAT}"；results 数组改为 resultsByTarget 对象。每个请求目标必须且只能出现在自己的同名属性中，targetId 与属性名一致。每项仍完整给出 verdict/reason/replacement，字段补丁和全部来源、条件、依赖规则不变。只输出一个紧凑 JSON 对象，不输出排版空行。\n${prepared.prompt}`,
      outputSchema: constrainEvidence && compact ? shareEvidenceEnum(schema, input) : schema
    };
  };
  const runCurrent = async (input: ReviewInput, resumeOnly: boolean, constrainEvidence = false) => {
    const execute = async (turn: Parameters<typeof run>[0], scope = input) => ({
      response: input.request.recordedResultBoundsRecovery ? await run(turn, true) : await run(turn), scope
    });
    const legacy = prepare(input);
    const scopeSources = options.scopeSources && input.request.reviewPolicy === 'model_semantics_v1';
    if (resumeOnly && !scopeSources) return execute({ ...legacy, resumeOnly: true });
    // 签名完全保留：先复用旧组或核实其原请求。只有明确可替换才使用新传输格式。
    try { return await execute({ ...legacy, resumeOnly: true }); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
    }
    let current = prepareFixed(input, constrainEvidence);
    if (options.compactContext) {
      const previous = prepareFixed(input, constrainEvidence, false);
      if (previous.prompt !== current.prompt || stableHash(previous.outputSchema) !== stableHash(current.outputSchema)) {
        // 升级时先取回旧格式真实回执，未能证明未发送的请求仍交给原恢复门禁。
        try { return await execute({ ...previous, resumeOnly: true }); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
        }
      }
    }
    let scope = input;
    if (scopeSources) {
      // 旧的紧凑包也可能正在执行。先按完整原请求查询，只有没有可恢复请求才使用新范围。
      try { return await execute({ ...current, resumeOnly: true }); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
      }
      scope = scopeReviewGroupSources(input);
      current = prepareFixed(scope, constrainEvidence);
      const restored = restoreReviewComparisonSources(scope, options.comparisonEvidence);
      if (restored.input !== scope) {
        // 已发的组按旧白名单验收。只有上次请求可安全替换，才为新组补齐原两期来源。
        try { return await execute({ ...current, resumeOnly: true }, scope); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
        }
        scope = restored.input;
        current = prepareFixed(scope, constrainEvidence);
      }
    }
    if (resumeOnly) return execute({ ...current, resumeOnly: true }, scope);
    const priorOverhead = partitionOverhead(input.request);
    if (current.prompt.length + JSON.stringify(current.outputSchema).length > maxChars + priorOverhead
      || JSON.stringify(current.outputSchema).length > maxOutputSchemaChars) {
      throw new Error('FOCUSED_REVIEW_FIXED_TARGET_CAPACITY_INCOMPLETE');
    }
    if (options.tokenBudget && !requestFitsTokenBudget(options.tokenBudget, current)) {
      // 容量变更时先取回同组完整回包。仅在恢复确认可以重分时，按依赖范围拆小。
      try { return await execute({ ...current, resumeOnly: true }, scope); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
        throw new Error('CODEX_CONTEXT_WINDOW_EXCEEDED', { cause: error });
      }
    }
    return execute(current, scope);
  };
  const fits = (turn: ReturnType<typeof prepare>, extraChars = 0) =>
    turn.prompt.length + JSON.stringify(turn.outputSchema).length <= maxChars + extraChars;
  const outputFits = (input: ReviewInput) => input.request.targets.length <= maxOutputTargets
    && input.targetNodes.reduce((size, item) => size + JSON.stringify(item.node).length + 512, 0) <= maxOutputNodeChars
    && JSON.stringify(prepare(input).outputSchema).length <= maxOutputSchemaChars;
  const runSupplement = async (input: ReviewInput, constrainEvidence: boolean, pendingTargets?: ReadonlySet<string>) => {
    let response: TurnResponse, scope: ReviewInput;
    try {
      const turn = constrainEvidence ? prepareFixed(input, true) : prepare(input);
      if (!fits(turn) || !outputFits(input)) return { ok: false, reason: 'focused_review_capacity_incomplete' } as const;
      ({ response, scope } = await runCurrent(input, false, constrainEvidence));
    } catch (error) { throw new FocusedReviewCoverageRecoveryError(error); }
    const inspected = inspectReview(response, input.request, input.targetNodes);
    if (!inspected.ok) return inspected;
    if (inspected.missingIds.length) return { ok: false, reason: 'focused_review_coverage_incomplete' } as const;
    if (input.request.reviewPolicy === 'model_semantics_v1' && invalidReferenceTargets(scope, inspected.review).length) {
      return { ok: false, reason: 'focused_review_reference_outside_input' } as const;
    }
    const invalidDependencies = invalidRecoveryDependencyTargets(scope, inspected.review);
    if (invalidDependencies.length) {
      const retriedDependencies = boundDependencyTargets(input.request);
      const soleTargetExhausted = input.request.targets.length === 1 && retriedDependencies.has(invalidDependencies[0]!);
      return { ok: false, reason: 'focused_review_dependency_outside_input',
        ...(soleTargetExhausted ? { exhaustedDependencyRepair: { response, results: inspected.review.results,
          requestedTargetIds: input.request.targets } } : {}) } as const;
    }
    if (changedComparisonSourceTargets(input, inspected.review, options.comparisonRequests ?? []).length) {
      return { ok: false, reason: 'focused_review_comparison_sources_changed' } as const;
    }
    if (forwardDependencyTargets(input, inspected.review, pendingTargets).length) {
      return { ok: false, reason: 'focused_review_partition_dependency_changed' } as const;
    }
    return { ok: true, response, review: inspected.review } as const;
  };
  const reviewOne = async (input: ReviewInput, resumeOnly = false, pendingTargets?: ReadonlySet<string>): Promise<ReviewOutcome> => {
    // 冻结原输入、候选和真实回执；补核不能反向改变已经收到的决定。
    const frozen = structuredClone(input);
    const { request, targetNodes } = frozen;
    const nodeIds = targetNodes.map((item) => item.id);
    if (new Set(nodeIds).size !== nodeIds.length || nodeIds.length !== request.targets.length
      || nodeIds.some((id) => !request.targets.includes(id)) || targetNodes.some((item) => item.node === undefined)) {
      return { ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' };
    }
    const turn = prepare(frozen);
    const priorOverhead = partitionOverhead(frozen.request);
    if (!fits(turn, priorOverhead)) return { ok: false, reason: 'focused_review_capacity_incomplete' };
    let response: TurnResponse | undefined;
    let sentScope = frozen;
    let formatFailure: string | undefined;
    try { ({ response, scope: sentScope } = await runCurrent(frozen, resumeOnly)); }
    catch (error) {
      formatFailure = terminalStructuredFailureCode(error);
      if (!formatFailure || formatFailure === outputLimit || resumeOnly || request.reviewPolicy !== 'model_semantics_v1') throw error;
    }
    let inspected = response ? inspectReview(response, request, targetNodes) : undefined;
    if (inspected?.ok === false && inspected.reason === 'focused_review_schema_invalid'
      && !resumeOnly && request.reviewPolicy === 'model_semantics_v1') formatFailure = inspected.reason;
    if (formatFailure && request.recordedResultBoundsRecovery) return { ok: false, reason: 'focused_review_schema_invalid' };
    if (formatFailure) {
      // 旧版整组补核可能已有回包。新请求遇到个别补丁错误时优先保全同包可验回执。
      const formatRecovery: ReviewInput = { ...frozen, request: { ...request, formatRecovery: {
        originalRequestHash: stableHash(frozen), failureCode: formatFailure,
        constraint: '仅重新复核当前分组。输出一个合法完整的 JSON 对象，每个目标恰有一个对应属性。只列必需的字段改动，不重复输出节点或附加说明。'
      } } };
      const partial = response && options.scopeSources ? inspectPartialFixedReview(response, request, targetNodes) : undefined;
      if (partial?.ok) {
        inspected = partial;
        try {
          const saved = await runCurrent(formatRecovery, true);
          const complete = inspectReview(saved.response, request, targetNodes);
          if (complete.ok && !complete.missingIds.length) {
            inspected = complete;
            ({ response, scope: sentScope } = saved);
          }
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED' && !terminalStructuredFailureCode(error)) throw error;
        }
        formatFailure = undefined;
      } else {
        const recoveryTurn = prepareFixed(formatRecovery);
        if (!fits(recoveryTurn, priorOverhead) || !outputFits(formatRecovery)) {
          return { ok: false, reason: 'focused_review_capacity_incomplete' };
        }
        try { ({ response, scope: sentScope } = await runCurrent(formatRecovery, false)); }
        catch (error) {
          if (terminalStructuredFailureCode(error) === outputLimit) throw error;
          if (terminalStructuredFailureCode(error)) return { ok: false, reason: 'focused_review_schema_invalid' };
          throw new FocusedReviewCoverageRecoveryError(error);
        }
      }
    }
    if (!response) return { ok: false, reason: 'focused_review_schema_invalid' };
    const first = formatFailure ? inspectReview(response, request, targetNodes) : inspected!;
    if (!first.ok) return first;
    const invalidIds = request.reviewPolicy === 'model_semantics_v1' ? invalidReferenceTargets(sentScope, first.review) : [];
    const unsentComparisonIds = request.reviewPolicy === 'model_semantics_v1' && options.comparisonEvidence
      ? unsentComparisonTargets(sentScope, first.review) : [];
    const invalidDependencyIds = invalidRecoveryDependencyTargets(sentScope, first.review);
    const comparisonIds = changedComparisonSourceTargets(frozen, first.review, options.comparisonRequests ?? []);
    const forwardIds = forwardDependencyTargets(frozen, first.review, pendingTargets);
    let retryIds = new Set([...first.missingIds, ...first.invalidFormatIds, ...invalidIds, ...unsentComparisonIds,
      ...invalidDependencyIds, ...comparisonIds, ...forwardIds]);
    if (!retryIds.size) return { ok: true, review: first.review,
      receipts: [{ response, results: first.review.results, requestedTargetIds: request.targets }] };
    // 整组格式补发已经拿到完整决定时，仍可按目标补核越界引用。第二份回包也缺目标则停止。
    const retryScopeAfterFormatRecovery = Boolean(formatFailure)
      && (invalidIds.length > 0 || unsentComparisonIds.length > 0 || invalidDependencyIds.length > 0)
      && !first.missingIds.length && !first.invalidFormatIds.length;
    if ((formatFailure && !retryScopeAfterFormatRecovery) || request.recordedResultBoundsRecovery) return { ok: false, reason: invalidIds.length
      ? 'focused_review_reference_outside_input' : invalidDependencyIds.length ? 'focused_review_dependency_outside_input'
        : unsentComparisonIds.length ? 'focused_review_comparison_sources_incomplete' : comparisonIds.length
        ? 'focused_review_comparison_sources_changed' : forwardIds.length
        ? 'focused_review_partition_dependency_changed' : 'focused_review_coverage_incomplete' };
    if (first.missingIds.length) {
      if (coverageRecoveryUsed) return { ok: false, reason: 'focused_review_coverage_incomplete' };
      coverageRecoveryUsed = true;
    }
    // 原比较只因少传出处而需重核时，先验补证结果。依赖项仅在原结论实际改变后重审。
    const deferDependencies = unsentComparisonIds.length > 0 && [...retryIds].every(id => unsentComparisonIds.includes(id));
    const affected = first.invalidFormatIds.length || invalidIds.length || unsentComparisonIds.length || invalidDependencyIds.length || comparisonIds.length || forwardIds.length
      ? dependentReviewTargets(frozen, first.review, retryIds) : retryIds;
    if (!deferDependencies) retryIds = affected;
    const remaining = request.targets.filter(id => retryIds.has(id));
    const accepted = { ...first.review, results: first.review.results.filter(item => !retryIds.has(item.targetId)) };
    const receipts: FocusedReviewReceipt[] = [{ response, results: accepted.results, requestedTargetIds: request.targets }];
    const recoveryScope = retryScopeAfterFormatRecovery || unsentComparisonIds.length || invalidDependencyIds.length ? sentScope : frozen;
    const independentDecisions = accepted.results.filter(result => !affected.has(result.targetId));
    const comparisonScope = comparisonIds.length ? projectReviewGroup(recoveryScope, remaining, independentDecisions, 0) : null;
    const relatedDecisions = comparisonScope?.request.partitionReview as { readOnlyDecisions: unknown[] } | undefined;
    const recoveryNodes = targetNodes.filter(item => retryIds.has(item.id));
    const scopedRecovery = { ...recoveryScope, sourceContext: comparisonScope?.sourceContext ?? recoveryScope.sourceContext,
      targetNodes: recoveryNodes };
    const restored = unsentComparisonIds.length
      ? restoreReviewComparisonSources(scopedRecovery, options.comparisonEvidence) : { input: scopedRecovery, targetIds: [] };
    if (unsentComparisonIds.some(id => !restored.targetIds.includes(id))) {
      return { ok: false, reason: 'focused_review_comparison_sources_incomplete' };
    }
    const boundComparisons = [...new Set([...comparisonIds, ...unsentComparisonIds])];
    const recoveryRequest: ReviewRequest = { ...restrictReviewPermissions(request, remaining),
      coverageRecovery: {
        originalRequestHash: stableHash(frozen), originalTargets: request.targets,
        completedReceipt: { threadId: response.threadId, turnId: response.turnId, outputHash: stableHash(response.output) },
        readOnlyDecisions: relatedDecisions?.readOnlyDecisions ?? independentDecisions.map((decision) => ({ decision,
          originalNode: targetNodes.find((item) => item.id === decision.targetId)!.node })),
        ...(first.invalidFormatIds.length ? { invalidFormatTargetIds: first.invalidFormatIds,
          formatConstraint: '只核对当前 targets 的原节点。系统摘要修改 headline、summary 或 limitations 等系统字段；单条结论才使用 title、text 或 changeAssessment。需要修改时使用该目标实际节点类型和字段。' } : {}),
        ...(invalidIds.length ? { invalidEvidenceTargetIds: invalidIds,
          constraint: '只重新核对当前 targets。回包引用必须填写本组 evidenceCatalog[].id；observationId 和 sourceSpanId 不得填作证据。保留有据的当前与既往来源，不为通过校验删去必要引用。无法证实的内容明确 hold。' } : {}),
        ...(boundComparisons.length ? { comparisonSourceTargetIds: boundComparisons,
          comparisonConstraint: '这些目标按原节点的 currentEvidenceIds 与 previousEvidenceIds 分别核对两期原文。replace 只编辑标题、解释、依据和变化判断。changeAssessment 只填写 direction、basis、summary、reason，两期引用由应用保留原位置。不要引用同组其他资料替代两期来源。条件不同或方向难判时可以写 uncertain，说明原因。必须更换来源才能成立，或无法据所给两期资料可靠说明时，明确 hold。' } : {}),
        ...(invalidDependencyIds.length ? { invalidDependencyTargetIds: invalidDependencyIds,
          dependencyScopeConstraint: '仅核对当前目标和本次实际提供的只读前提。claimIds、relatedClaimIds 只使用所给主张编号，actionIds 只使用所给行动编号。没有相关前提时，这些数组须为空，且不能沿用原来的无据判断。无法给出有据的摘要时，明确返回 verdict=hold、replacement=null。hold 是复核决定，不是系统状态。' } : {}),
        ...(forwardIds.length ? { unreviewedDependencyTargetIds: forwardIds,
          dependencyConstraint: '本次只核对当前 targets。引用主张、行动与知识来源时使用本组可见节点或已有有效决定的前提。originalTargets 是整轮范围，不能引用尚未复核的后组目标。按现有依据重审受影响的正文；如果少了必要前提则 hold。不要只删除引用而保留无依据的判断。' } : {})
      }
    };
    const recovery = { ...restored.input, request: recoveryRequest };
    const second = await runSupplement(recovery, invalidIds.length > 0 || boundComparisons.length > 0, pendingTargets);
    if (!second.ok) return second;
    receipts.push({ response: second.response, results: second.review.results, requestedTargetIds: remaining });
    if (deferDependencies) {
      const changed = new Set(second.review.results.filter(result => result.verdict === 'hold' || result.replacement
        && stableHash(result.replacement.value) !== stableHash(targetNodes.find(item => item.id === result.targetId)?.node))
        .map(result => result.targetId));
      const impacted = dependentReviewTargets(frozen, accepted, changed);
      const dependentIds = request.targets.filter(id => impacted.has(id) && !retryIds.has(id));
      if (dependentIds.length) {
        const retained = { ...accepted, results: accepted.results.filter(result => !impacted.has(result.targetId)) };
        receipts[0] = { ...receipts[0]!, results: retained.results };
        const decided = [...retained.results, ...second.review.results];
        const narrowed = projectReviewGroup({ ...frozen, sourceContext: restored.input.sourceContext }, dependentIds, decided,
          (request.partitionReview as { groupIndex?: number } | undefined)?.groupIndex ?? 0);
        narrowed.request.coverageRecovery = {
          originalRequestHash: stableHash(frozen), originalTargets: request.targets,
          completedReceipt: { threadId: second.response.threadId, turnId: second.response.turnId, outputHash: stableHash(second.response.output) },
          changedPremiseTargetIds: [...changed],
          constraint: '只复核前提已经改动的关联目标。以只读决定的最终正文为准。前提已暂缓时，摘要须明确改写相关表述及依赖，只使用仍有效的独立依据；不能沿用原摘要或只删除引用。证据仍不足时 hold。'
        };
        const third = await runSupplement(narrowed, true, pendingTargets);
        if (!third.ok) return third;
        if (changesEarlierPremise(frozen, { ...accepted, results: decided }, third.review)) {
          return { ok: false, reason: 'focused_review_coverage_dependency_changed' };
        }
        const recheckedHeldPremiseIds = second.review.results.filter(result => result.verdict === 'hold').map(result => result.targetId);
        receipts.push({ response: third.response, results: third.review.results, requestedTargetIds: dependentIds,
          ...(recheckedHeldPremiseIds.length ? { recheckedHeldPremiseIds } : {}) });
        return { ok: true, review: { ...accepted, results: [...decided, ...third.review.results] }, receipts };
      }
    }
    if (changesEarlierPremise(frozen, accepted, second.review)) {
      return { ok: false, reason: 'focused_review_coverage_dependency_changed' };
    }
    // 合并仅供后续应用；每次审计使用 receipts 中原回包，绝不冒充最后一次模型输出。
    return { ok: true, review: { ...accepted, results: [...accepted.results, ...second.review.results] }, receipts };
  };
  const readLegacyGroup = async (input: ReviewInput): Promise<ReviewOutcome | null> => {
    // 先按旧分组的完整签名复用已有回包。没有可复用结果才分组；未知旧请求须有正式恢复授权。
    try { return await reviewOne(input, true); }
    catch (error) {
      if (error instanceof Error && error.message === 'CODEX_REVIEW_REPARTITION_REQUIRED') return null;
      throw error instanceof FocusedReviewCoverageRecoveryError ? error : new FocusedReviewCoverageRecoveryError(error);
    }
  };
  const reviewWithPremiseRecovery = async (group: ReviewInput, pendingTargets: ReadonlySet<string>): Promise<ReviewOutcome> => {
    const checkpoint = options.groupCheckpoint;
    if (!checkpoint) return reviewOne(group, false, pendingTargets);
    const scope = reviewGroupScope(group);
    const saved = readReviewedGroup(checkpoint, scope, group);
    if (!saved || invalidReferenceTargets(group, saved.review).length
      || changedComparisonSourceTargets(group, saved.review, options.comparisonRequests ?? []).length
      || forwardDependencyTargets(group, saved.review, pendingTargets).length) return reviewOne(group, false, pendingTargets);

    const affected = changedReviewTargets(group, scope, saved);
    if (!affected.length) return { ok: true, review: saved.review, receipts: saved.receipts };
    if (affected.length === group.request.targets.length) return reviewOne(group, false, pendingTargets);

    const retry = new Set(affected);
    const retained = { ...saved.review, results: saved.review.results.filter(result => !retry.has(result.targetId)) };
    const narrowed = projectReviewGroup(group, affected, retained.results, 0);
    const partition = group.request.partitionReview as { readOnlyDecisions: unknown[] };
    const local = narrowed.request.partitionReview as { readOnlyDecisions: unknown[] };
    narrowed.request.partitionReview = { ...partition,
      readOnlyDecisions: [...partition.readOnlyDecisions, ...local.readOnlyDecisions] };
    const updated = await reviewOne(narrowed, false, pendingTargets);
    if (!updated.ok) return updated;
    if (changesEarlierPremise(group, retained, updated.review)) {
      return { ok: false, reason: 'focused_review_partition_dependency_changed' };
    }
    const receipts = saved.receipts.map(receipt => ({ ...receipt,
      results: receipt.results.filter(result => !retry.has(result.targetId)) })).filter(receipt => receipt.results.length);
    const decisions = new Map([...retained.results, ...updated.review.results].map(result => [result.targetId, result]));
    return { ok: true, review: { ...retained, results: group.request.targets.map(id => decisions.get(id)!) },
      receipts: [...receipts, ...updated.receipts] };
  };
  return async (input, readSavedFieldReview) => {
    const frozen = structuredClone(input);
    const nodeIds = frozen.targetNodes.map((item) => item.id);
    if (!frozen.request.targets.length || new Set(frozen.request.targets).size !== frozen.request.targets.length
      || new Set(nodeIds).size !== nodeIds.length || nodeIds.length !== frozen.request.targets.length
      || nodeIds.some((id) => !frozen.request.targets.includes(id))
      || frozen.targetNodes.some((item) => item.node == null)) {
      return { ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' };
    }
    if (frozen.request.reviewPolicy === 'model_semantics_v1') {
      // 发送前规划完整一轮。预检不是模型通过回执，不注入虚构pass或改写任何来源。
      const components = orderedReviewComponents(frozen);
      const plan: string[][] = [];
      const currentFits = (candidate: ReviewInput, allowPriorDecisionsOverhead = false) => {
        // 使用原规划契约保持已发组的边界；实际发送可无损使用更短表示。
        const turn = prepareFixed(candidate, false, false);
        const priorOverhead = allowPriorDecisionsOverhead ? partitionOverhead(candidate.request) : 0;
        return candidate.request.targets.length <= maxOutputTargets
          && candidate.targetNodes.reduce((size, item) => size + JSON.stringify(item.node).length + 512, 0) <= maxOutputNodeChars
          && JSON.stringify(turn.outputSchema).length <= maxOutputSchemaChars && fits(turn, priorOverhead);
      };
      let offset = 0;
      while (offset < components.length) {
        let selected: string[] | null = null, end = offset;
        const ids: string[] = [];
        for (let index = offset; index < components.length; index++) {
          ids.push(...components[index]!);
          if (!currentFits(projectReviewGroup(frozen, ids, [], plan.length))) break;
          selected = [...ids]; end = index + 1;
        }
        if (!selected) return { ok: false, reason: 'focused_review_preflight_component_capacity' };
        plan.push(selected); offset = end;
      }
      if (frozen.request.recordedResultBoundsRecovery && plan.length !== 1) {
        return { ok: false, reason: 'focused_review_capacity_incomplete' };
      }
      if (readSavedFieldReview) {
        const group = projectReviewGroup(frozen, plan[0]!, [], partitionGroupsUsed);
        try { return await reviewOne(group, true); }
        catch (error) {
          if (error instanceof Error && error.message === 'CODEX_REVIEW_REPARTITION_REQUIRED') {
            return { ok: false, reason: 'focused_review_checkpoint_missing' };
          }
          if (terminalStructuredFailureCode(error)) return { ok: false, reason: 'focused_review_schema_invalid' };
          throw error;
        }
      }
      if (partitionGroupsUsed + plan.length > maxGroups) return { ok: false, reason: 'focused_review_preflight_group_budget' };
      const results: ClinicalFocusedReviewV1['results'] = [], receipts: FocusedReviewReceipt[] = [];
      while (plan.length) {
        if (partitionGroupsUsed >= maxGroups) return { ok: false, reason: 'focused_review_preflight_group_budget' };
        const ids = plan.shift()!;
        const group = projectReviewGroup(frozen, ids, results, partitionGroupsUsed);
        // 前组模型确实修改前提后仍要计算实际大小；这类变化单独报告，不误归网络中断。
        if (!currentFits(group, true)) return { ok: false, reason: 'focused_review_updated_dependency_capacity' };
        partitionGroupsUsed++;
        let outcome: ReviewOutcome;
        try { outcome = await reviewWithPremiseRecovery(group, new Set(plan.flat())); }
        catch (error) {
          const contextLimit = isAssessmentContextLimit(error)
            || error instanceof Error && error.message === 'MEMBER_ASSESSMENT_INPUT_TOO_LARGE';
          if (!contextLimit && terminalStructuredFailureCode(error) !== outputLimit) throw error;
          const parts = orderedReviewComponents(group);
          if (group.request.recordedResultBoundsRecovery || parts.length < 2 || partitionGroupsUsed + plan.length + 2 > maxGroups) {
            return { ok: false, reason: contextLimit ? 'focused_review_capacity_incomplete' : 'focused_review_output_limit' };
          }
          const middle = Math.ceil(parts.length / 2);
          // 只重分未得到完整回包的组，保留前面全部真实回执和强连通前提。
          plan.unshift(parts.slice(0, middle).flat(), parts.slice(middle).flat());
          continue;
        }
        if (!outcome.ok) return outcome;
        if (invalidRecoveryDependencyTargets(group, outcome.review).length) return { ok: false, reason: 'focused_review_dependency_outside_input' };
        const prior: ClinicalFocusedReviewV1 = { schemaVersion: 1, personId: frozen.request.personId,
          inputSignature: frozen.request.inputSignature, results };
        if (changesEarlierPremise(frozen, prior, outcome.review)) return { ok: false, reason: 'focused_review_partition_dependency_changed' };
        if (options.groupCheckpoint) saveReviewedGroup(options.groupCheckpoint, reviewGroupScope(group), outcome.review, outcome.receipts);
        results.push(...outcome.review.results); receipts.push(...outcome.receipts);
      }
      return { ok: true, review: { schemaVersion: 1, personId: frozen.request.personId,
        inputSignature: frozen.request.inputSignature, results }, receipts };
    }
    let onlySizedGroups = false;
    if (fits(prepare(frozen))) {
      if (outputFits(frozen)) return reviewOne(frozen);
      const saved = await readLegacyGroup(frozen);
      if (saved) return saved;
      onlySizedGroups = true;
    }
    const components = orderedReviewComponents(frozen);
    const results: ClinicalFocusedReviewV1['results'] = [], receipts: FocusedReviewReceipt[] = [];
    let offset = 0;
    while (offset < components.length) {
      if (partitionGroupsUsed >= maxGroups) return { ok: false, reason: 'focused_review_partition_budget_exhausted' };
      let group: ReviewInput | null = null, end = offset;
      const targets: string[] = [];
      // 每组只增加完整依赖组件。不能切开循环、删原文或依赖假通过回执来凑容量。
      for (let index = offset; index < components.length; index++) {
        targets.push(...components[index]!);
        if (onlySizedGroups && targets.length > maxOutputTargets) break;
        const candidate = projectReviewGroup(frozen, targets, results, partitionGroupsUsed);
        if (onlySizedGroups && !outputFits(candidate) || !fits(prepare(candidate))) break;
        group = candidate;
        end = index + 1;
      }
      if (!group) return { ok: false, reason: 'focused_review_capacity_incomplete' };
      let savedOutcome: ReviewOutcome | null = null;
      if (!outputFits(group)) {
        // 顶层已核实的整组不再重复查询；其余旧输入分组沿原groupIndex保留缓存签名。
        const saved = offset === 0 && end === components.length && fits(prepare(frozen)) ? null : await readLegacyGroup(group);
        if (saved) {
          savedOutcome = saved;
        } else {
          onlySizedGroups = true;
          group = null; end = offset;
          const outputTargets: string[] = [];
          for (let index = offset; index < components.length; index++) {
            outputTargets.push(...components[index]!);
            const candidate = projectReviewGroup(frozen, outputTargets, results, partitionGroupsUsed);
            if (!fits(prepare(candidate)) || !outputFits(candidate)) break;
            group = candidate; end = index + 1;
          }
          if (!group) return { ok: false, reason: 'focused_review_output_capacity_incomplete' };
        }
      }
      partitionGroupsUsed++;
      // 分组中断不能被后置的可选复核吞掉后发布半份综合。
      let outcome: ReviewOutcome;
      try { outcome = savedOutcome ?? await reviewOne(group); }
      catch (error) { throw error instanceof FocusedReviewCoverageRecoveryError ? error
        : new FocusedReviewCoverageRecoveryError(error); }
      if (!outcome.ok) return outcome;
      const known = new Set([...results.map((result) => result.targetId), ...group.request.targets]);
      if (outcome.review.results.some((result) => result.verdict !== 'hold'
        && reviewNodeDependencies(result.replacement?.value ?? group.targetNodes.find((node) => node.id === result.targetId)!.node)
          .some((id) => frozen.request.targets.includes(id) && !known.has(id)))) {
        return { ok: false, reason: 'focused_review_partition_dependency_changed' };
      }
      const prior: ClinicalFocusedReviewV1 = { schemaVersion: 1, personId: frozen.request.personId,
        inputSignature: frozen.request.inputSignature, results };
      if (changesEarlierPremise(frozen, prior, outcome.review)) {
        return { ok: false, reason: 'focused_review_partition_dependency_changed' };
      }
      results.push(...outcome.review.results);
      receipts.push(...outcome.receipts);
      offset = end;
    }
    const review: ClinicalFocusedReviewV1 = { schemaVersion: 1, personId: frozen.request.personId,
      inputSignature: frozen.request.inputSignature, results };
    const final = inspectReview({ threadId: 'local-coverage-check', turnId: 'local-coverage-check', output: review }, frozen.request, frozen.targetNodes);
    if (!final.ok || final.missingIds.length) return { ok: false, reason: 'focused_review_coverage_incomplete' };
    // 每条审计仍引用其原始模型回执；跨组结果只在本机组合，绝不伪造额外模型回包。
    return { ok: true, review, receipts };
  };
}
