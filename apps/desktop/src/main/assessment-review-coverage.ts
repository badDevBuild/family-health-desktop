import { z } from 'zod';
import { clinicalFocusedReviewV1Schema, memberEvidenceRefSchema, type ClinicalFocusedReviewV1 } from '@contracts';
import { stableHash } from '@core';
import { buildP04Prompt } from './prompts/lean.js';
import { orderedReviewComponents, projectReviewGroup, restrictReviewPermissions, reviewNodeDependencies,
  type ReviewInput, type ReviewRequest } from './assessment-review-partition.js';
import { focusedReviewEditsSchema, focusedReviewEditBindings, materializeFocusedReviewEdits, scopedFocusedReviewResultSchema,
  FOCUSED_REVIEW_TARGET_FORMAT } from './assessment-review-edits.js';
import { sameAssessmentFactLocation } from './assessment-evidence-resolution.js';

type TurnResponse = { threadId: string; turnId: string; output: unknown };
export type FocusedReviewReceipt = {
  response: TurnResponse;
  results: ClinicalFocusedReviewV1['results'];
  requestedTargetIds: string[];
};
type ReviewOutcome = { ok: true; review: ClinicalFocusedReviewV1; receipts: FocusedReviewReceipt[] }
  | { ok: false; reason: string };

/** 补齐已请求回执不是可选文风修补，传输失败不得被后置阶段降级为可发布。 */
export class FocusedReviewCoverageRecoveryError extends Error {
  constructor(cause: unknown) { super('FOCUSED_REVIEW_COVERAGE_RECOVERY_INTERRUPTED', { cause }); }
}

/** 传输契约绑定本次确切范围；本地仍检查重复 ID，数组长度不能代替集合覆盖。 */
export function focusedReviewOutputSchema(request: ReviewRequest, input?: ReviewInput, fixedTargets = false): Record<string, unknown> {
  if (!request.targets.length || new Set(request.targets).size !== request.targets.length) {
    throw new Error('FOCUSED_REVIEW_COVERAGE_MISMATCH');
  }
  const context = input?.sourceContext as { evidenceCatalog?: unknown } | undefined;
  const catalog = z.array(memberEvidenceRefSchema).safeParse(context?.evidenceCatalog);
  const records = catalog.success ? catalog.data : [];
  const scoped = input?.targetNodes.map(({ id, node }) => {
    const ids = (node as { evidenceIds?: string[] }).evidenceIds ?? [];
    const originals = request.reviewPolicy === 'model_semantics_v1' ? [] : records.filter(ref => ids.includes(ref.id));
    const aliases = originals.length ? records.filter(ref => originals.some(old => sameAssessmentFactLocation(old, ref))).map(ref => ref.id) : [];
    return scopedFocusedReviewResultSchema(id, node, aliases, request.reviewPolicy === 'model_semantics_v1');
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

function inspectReview(response: TurnResponse, request: ReviewRequest, nodes: ReviewInput['targetNodes']):
  { ok: true; review: ClinicalFocusedReviewV1; missingIds: string[] } | { ok: false; reason: string } {
  const parsed = clinicalFocusedReviewV1Schema.safeParse(materializeFocusedReviewEdits(response.output, nodes));
  if (!parsed.success) return { ok: false, reason: 'focused_review_schema_invalid' };
  if (parsed.data.personId !== request.personId || parsed.data.inputSignature !== request.inputSignature) {
    return { ok: false, reason: 'FOCUSED_REVIEW_SCOPE_MISMATCH' };
  }
  const ids = parsed.data.results.map((result) => result.targetId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !request.targets.includes(id))) {
    return { ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' };
  }
  return { ok: true, review: parsed.data, missingIds: request.targets.filter((id) => !ids.includes(id)) };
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

/**
 * 一个综合的各次 P04 共用一次缺回执补核机会。只补缺 ID，不把技术遗漏伪造为医学 hold。
 * run 必须沿既有完整请求检查点：重入按相同顺序重放已存回包，因此预算不会因进程重启归零。
 */
export function createCompleteFocusedReviewer(run: (input: {
  prompt: string; outputSchema: Record<string, unknown>; allowWebSearch: boolean; resumeOnly?: boolean;
}) => Promise<TurnResponse>, options: { maxRequestChars?: number; maxPartitionGroups?: number;
  maxOutputTargets?: number; maxOutputNodeChars?: number; maxOutputSchemaChars?: number;
  /** 分组复核时为前组回执额外预留的字符数；缺省 0，仅 Antigravity 路径开启。 */
  partitionReviewReserveChars?: number } = {}):
  (input: ReviewInput) => Promise<ReviewOutcome> {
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
  const prepare = ({ request, sourceContext, targetNodes }: ReviewInput) => ({
    prompt: buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes),
    outputSchema: focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }), allowWebSearch: false
  });
  const prepareFixed = (input: ReviewInput) => {
    const prepared = prepare(input);
    return { ...prepared,
      prompt: `## 固定目标回包\n本次输出 wireFormat="${FOCUSED_REVIEW_TARGET_FORMAT}"；results 数组改为 resultsByTarget 对象。每个请求目标必须且只能出现在自己的同名属性中，targetId 与属性名一致。每项仍完整给出 verdict/reason/replacement，字段补丁和全部来源、条件、依赖规则不变。只输出一个紧凑 JSON 对象，不输出排版空行。\n${prepared.prompt}`,
      outputSchema: focusedReviewOutputSchema(input.request, input, true)
    };
  };
  const runCurrent = async (input: ReviewInput, resumeOnly: boolean) => {
    const legacy = prepare(input);
    if (resumeOnly) return run({ ...legacy, resumeOnly: true });
    // 签名完全保留：先复用旧组或核实其原请求。只有明确可替换才使用新传输格式。
    try { return await run({ ...legacy, resumeOnly: true }); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'CODEX_REVIEW_REPARTITION_REQUIRED') throw error;
    }
    const current = prepareFixed(input);
    const priorOverhead = partitionOverhead(input.request);
    if (current.prompt.length + JSON.stringify(current.outputSchema).length > maxChars + priorOverhead
      || JSON.stringify(current.outputSchema).length > maxOutputSchemaChars) {
      throw new Error('FOCUSED_REVIEW_FIXED_TARGET_CAPACITY_INCOMPLETE');
    }
    return run(current);
  };
  const fits = (turn: ReturnType<typeof prepare>, extraChars = 0) =>
    turn.prompt.length + JSON.stringify(turn.outputSchema).length <= maxChars + extraChars;
  const outputFits = (input: ReviewInput) => input.request.targets.length <= maxOutputTargets
    && input.targetNodes.reduce((size, item) => size + JSON.stringify(item.node).length + 512, 0) <= maxOutputNodeChars
    && JSON.stringify(prepare(input).outputSchema).length <= maxOutputSchemaChars;
  const reviewOne = async (input: ReviewInput, resumeOnly = false): Promise<ReviewOutcome> => {
    // 冻结原输入、候选和真实回执；补核不能反向改变已经收到的决定。
    const frozen = structuredClone(input);
    const { request, sourceContext, targetNodes } = frozen;
    const nodeIds = targetNodes.map((item) => item.id);
    if (new Set(nodeIds).size !== nodeIds.length || nodeIds.length !== request.targets.length
      || nodeIds.some((id) => !request.targets.includes(id)) || targetNodes.some((item) => item.node === undefined)) {
      return { ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' };
    }
    const turn = prepare(frozen);
    const priorOverhead = partitionOverhead(frozen.request);
    if (!fits(turn, priorOverhead)) return { ok: false, reason: 'focused_review_capacity_incomplete' };
    const response = await runCurrent(frozen, resumeOnly);
    const first = inspectReview(response, request, targetNodes);
    if (!first.ok) return first;
    const receipts: FocusedReviewReceipt[] = [{ response, results: first.review.results, requestedTargetIds: request.targets }];
    if (!first.missingIds.length) return { ok: true, review: first.review, receipts };
    if (coverageRecoveryUsed) return { ok: false, reason: 'focused_review_coverage_incomplete' };
    coverageRecoveryUsed = true;
    const recoveryRequest: ReviewRequest = { ...restrictReviewPermissions(request, first.missingIds),
      coverageRecovery: {
        originalRequestHash: stableHash(frozen), originalTargets: request.targets,
        completedReceipt: { threadId: response.threadId, turnId: response.turnId, outputHash: stableHash(response.output) },
        readOnlyDecisions: first.review.results.map((decision) => ({ decision,
          originalNode: targetNodes.find((item) => item.id === decision.targetId)!.node }))
      }
    };
    let supplement: TurnResponse;
    try {
      const supplementTurn = prepare({ request: recoveryRequest, sourceContext,
        targetNodes: targetNodes.filter((item) => first.missingIds.includes(item.id)) });
      if (!fits(supplementTurn) || !outputFits({ request: recoveryRequest, sourceContext,
        targetNodes: targetNodes.filter((item) => first.missingIds.includes(item.id)) })) {
        return { ok: false, reason: 'focused_review_capacity_incomplete' };
      }
      supplement = await runCurrent({ request: recoveryRequest, sourceContext,
        targetNodes: targetNodes.filter((item) => first.missingIds.includes(item.id)) }, false);
    } catch (error) { throw new FocusedReviewCoverageRecoveryError(error); }
    const second = inspectReview(supplement, recoveryRequest, targetNodes.filter((node) => first.missingIds.includes(node.id)));
    if (!second.ok) return second;
    if (second.missingIds.length) return { ok: false, reason: 'focused_review_coverage_incomplete' };
    if (changesEarlierPremise(frozen, first.review, second.review)) {
      return { ok: false, reason: 'focused_review_coverage_dependency_changed' };
    }
    receipts.push({ response: supplement, results: second.review.results, requestedTargetIds: first.missingIds });
    // 合并仅供后续应用；每次审计使用 receipts 中原回包，绝不冒充最后一次模型输出。
    return { ok: true, review: { ...first.review, results: [...first.review.results, ...second.review.results] }, receipts };
  };
  const readLegacyGroup = async (input: ReviewInput): Promise<ReviewOutcome | null> => {
    // 先按旧分组的完整签名复用已有回包。没有可复用结果才分组；未知旧请求须有正式恢复授权。
    try { return await reviewOne(input, true); }
    catch (error) {
      if (error instanceof Error && error.message === 'CODEX_REVIEW_REPARTITION_REQUIRED') return null;
      throw error instanceof FocusedReviewCoverageRecoveryError ? error : new FocusedReviewCoverageRecoveryError(error);
    }
  };
  return async (input) => {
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
        const turn = prepareFixed(candidate);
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
      if (partitionGroupsUsed + plan.length > maxGroups) return { ok: false, reason: 'focused_review_preflight_group_budget' };
      const results: ClinicalFocusedReviewV1['results'] = [], receipts: FocusedReviewReceipt[] = [];
      for (const ids of plan) {
        const group = projectReviewGroup(frozen, ids, results, partitionGroupsUsed);
        // 前组模型确实修改前提后仍要计算实际大小；这类变化单独报告，不误归网络中断。
        if (!currentFits(group, true)) return { ok: false, reason: 'focused_review_updated_dependency_capacity' };
        partitionGroupsUsed++;
        const outcome = await reviewOne(group);
        if (!outcome.ok) return outcome;
        const source = group.sourceContext as { evidenceCatalog?: Array<{ id: string }> };
        const available = new Set(source.evidenceCatalog?.map(item => item.id) ?? []);
        const invalidRefs = (node: unknown): boolean => {
          if (!node || typeof node !== 'object') return false;
          return Object.entries(node).some(([key, value]) =>
            ['evidenceIds', 'counterEvidenceIds', 'currentEvidenceIds', 'previousEvidenceIds'].includes(key)
              && Array.isArray(value) ? value.some(id => !available.has(id))
              : value !== null && typeof value === 'object'
                && (Array.isArray(value) ? value.some(invalidRefs) : invalidRefs(value)));
        };
        if (outcome.review.results.some(result => result.replacement && invalidRefs(result.replacement.value))) {
          return { ok: false, reason: 'focused_review_reference_outside_input' };
        }
        const known = new Set([...results.map(result => result.targetId), ...ids]);
        if (outcome.review.results.some(result => result.verdict !== 'hold'
          && reviewNodeDependencies(result.replacement?.value ?? group.targetNodes.find(node => node.id === result.targetId)!.node)
            .some(id => frozen.request.targets.includes(id) && !known.has(id)))) {
          return { ok: false, reason: 'focused_review_partition_dependency_changed' };
        }
        const prior: ClinicalFocusedReviewV1 = { schemaVersion: 1, personId: frozen.request.personId,
          inputSignature: frozen.request.inputSignature, results };
        if (changesEarlierPremise(frozen, prior, outcome.review)) return { ok: false, reason: 'focused_review_partition_dependency_changed' };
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
