import { z } from 'zod';
import { stableHash } from '@core';
import {
  clinicalFocusedReviewV1Schema, reviewReplacementSchema,
  healthClaimSchema, healthActionSchema, overviewNodeSchema, systemNodeSchema, questionNodeSchema, knowledgeSourceCandidateSchema,
  type ClinicalFocusedReviewV1
} from '@contracts';

// 复核只回传实际修改的字段，未列出的正文和引用按冻结原节点保留。
// 这是传输表示，不是放宽替换权限；展开后仍走完整 schema、来源、依赖和边界核对。
function editsFor<T extends string>(nodeType: T, schema: z.ZodObject) {
  const fields = Object.entries(schema.shape).filter(([field]) => field !== 'id').map(([field, value]) =>
    z.object({ field: z.literal(field), value: value instanceof z.ZodOptional ? value.unwrap() : value as z.ZodType }).strict());
  return z.object({ nodeType: z.literal(nodeType), originalNodeHash: z.string().regex(/^[a-f0-9]{64}$/),
    edits: z.array(z.union([fields[0]!, fields[1]!, ...fields.slice(2)])).min(1).max(fields.length)
  }).strict();
}

/** 输出阶段就限定原引用集合，避免整段重写时顺手换成同页相邻记录。 */
export function scopedFocusedReviewResultSchema(id: string, node: unknown, aliases: readonly string[] = [], modelSemantics = false) {
  // 知识来源也会成为复核目标；沿既有契约只允许确认或暂缓，不授予来源改写权限。
  const knowledge = knowledgeSourceCandidateSchema.safeParse(node);
  if (knowledge.success && knowledge.data.id === id) {
    return focusedReviewEditsSchema.shape.results.element.extend({ targetId: z.literal(id),
      verdict: z.enum(['pass', 'hold']), replacement: z.null() });
  }
  const shapes = [['claim', healthClaimSchema], ['action', healthActionSchema], ['overview', overviewNodeSchema],
    ['system', systemNodeSchema], ['question', questionNodeSchema]] as const;
  for (const [kind, schema] of shapes) {
    const parsed = schema.safeParse(node);
    if (!parsed.success || parsed.data.id !== id) continue;
    const original = parsed.data as unknown as Record<string, unknown>;
    const replacements: Record<string, z.ZodType> = {};
    for (const field of ['evidenceIds', 'counterEvidenceIds'] as const) {
      if (modelSemantics) continue; // 已提供来源集合在回包后按ID核对，不把整目录重复塞进每个schema分支。
      const values = original[field];
      if (!Array.isArray(values)) continue;
      const allowed = [...new Set([...(values as string[]), ...(field === 'evidenceIds' ? aliases : [])])];
      replacements[field] = allowed.length ? z.array(z.enum(allowed as [string, ...string[]])) : z.array(z.string()).max(0);
    }
    return focusedReviewEditsSchema.shape.results.element.extend({ targetId: z.literal(id),
      replacement: editsFor(kind, schema.extend(replacements)).nullable() });
  }
  // 兼容最小协议夹具；实际生产节点在发送前已通过完整候选schema。
  return null;
}

const patchSchema = z.union([
  editsFor('claim', healthClaimSchema), editsFor('action', healthActionSchema),
  editsFor('overview', overviewNodeSchema), editsFor('system', systemNodeSchema), editsFor('question', questionNodeSchema)
]);
export const focusedReviewEditsSchema = clinicalFocusedReviewV1Schema.extend({
  results: z.array(clinicalFocusedReviewV1Schema.shape.results.element.extend({ replacement: patchSchema.nullable() }))
});

export const FOCUSED_REVIEW_TARGET_FORMAT = 'focused-review-targets-v1';
const targetEnvelopeSchema = z.object({
  wireFormat: z.literal(FOCUSED_REVIEW_TARGET_FORMAT), schemaVersion: z.literal(1),
  personId: z.string(), inputSignature: z.string(), resultsByTarget: z.record(z.string(), z.unknown())
}).strict();

/** 固定目标各占一个属性，避免数组每一项都要选择所有目标的嵌套补丁分支。 */
export function unpackFocusedReviewTargets(output: unknown): unknown {
  if (!output || typeof output !== 'object' || !('wireFormat' in output)) return output;
  const parsed = targetEnvelopeSchema.safeParse(output);
  if (!parsed.success) return null;
  const { wireFormat: _format, resultsByTarget, ...header } = parsed.data;
  const results = Object.entries(resultsByTarget);
  if (!results.length || results.some(([id, result]) => !result || typeof result !== 'object'
    || !('targetId' in result) || result.targetId !== id)) return null;
  return { ...header, results: results.map(([, result]) => result) };
}

export function focusedReviewEditBindings(nodes: Array<{ id: string; node: unknown }>) {
  return nodes.map(({ id, node }) => ({ targetId: id, originalNodeHash: stableHash(node) }));
}

/** 原始回包独立留存；返回值只是在该回包明确列出的字段上应用补丁后的完整复核决定。 */
export function materializeFocusedReviewEdits(output: unknown, nodes: Array<{ id: string; node: unknown }>):
  ClinicalFocusedReviewV1 | null {
  // 已保存的旧完整节点回包仍可读取；新请求的输出契约只允许字段补丁。
  const unpacked = unpackFocusedReviewTargets(output);
  const legacy = clinicalFocusedReviewV1Schema.safeParse(unpacked);
  if (legacy.success) return legacy.data;
  const parsed = focusedReviewEditsSchema.safeParse(unpacked);
  if (!parsed.success) return null;
  const results: unknown[] = [];
  for (const result of parsed.data.results) {
    if (!result.replacement) { results.push(result); continue; }
    if (result.verdict !== 'replace') return null;
    const matches = nodes.filter((node) => node.id === result.targetId);
    const patch = result.replacement;
    if (matches.length !== 1 || stableHash(matches[0]!.node) !== patch.originalNodeHash) return null;
    const original = reviewReplacementSchema.safeParse({ nodeType: patch.nodeType, value: matches[0]!.node });
    if (!original.success || original.data.value.id !== result.targetId) return null;
    const edits = patch.edits as Array<{ field: string; value: unknown }>;
    if (new Set(edits.map((edit) => edit.field)).size !== edits.length) return null;
    results.push({ ...result, replacement: { nodeType: patch.nodeType,
      value: { ...structuredClone(original.data.value), ...Object.fromEntries(edits.map(({ field, value }) => [field, value])) } } });
  }
  const final = clinicalFocusedReviewV1Schema.safeParse({ ...parsed.data, results });
  return final.success ? final.data : null;
}

/** 可回溯到真实模型字段补丁，不把本机展开后的完整节点冒充原始模型回包。 */
export function focusedReviewPatchBinding(output: unknown, targetId: string) {
  const parsed = focusedReviewEditsSchema.safeParse(unpackFocusedReviewTargets(output));
  const matches = parsed.success ? parsed.data.results.filter((result) => result.targetId === targetId) : [];
  const patch = matches.length === 1 ? matches[0]!.replacement : null;
  if (!patch) return undefined;
  return { format: 'field_edits_v1' as const, originalNodeHash: patch.originalNodeHash,
    fields: (patch.edits as Array<{ field: string }>).map((edit) => edit.field), patchHash: stableHash(patch) };
}

export const FOCUSED_REVIEW_PATCH_PROTOCOL = `## 本次字段补丁契约
replace 不再复制整份节点。replacement={nodeType,originalNodeHash,edits:[{field,value}]}，originalNodeHash 按 REVIEW_REQUEST.replacementBindings 原样填写；field 是该节点实际需要修改的顶层字段，value 是该字段的完整新值。
未出现在 edits 中的所有字段逐字保留，尤其是 evidenceIds、counterEvidenceIds、新旧比较引用、条件和原医生安排。只改知识归属时仅列 knowledgeBasis/knowledgeSourceIds；只纠正问句措辞时仅列 question/whyItMatters 中实际改变的字段。不要为复制方便列出无关引用，也不要凭相邻编号替换来源。
确实需要改引用时明确列出对应字段，并遵守原来源权限及同次证明规则；未列出字段不表示删除。不能修改id，不能重复同一field；嵌套字段如changeAssessment/healthImprovement需提供完整该字段并保留未改部分。pass/hold仍为replacement=null。
按“原节点加本次明确编辑”所得完整内容核对个人依据、跨系统前提、反证和适用条件，不能只审改动词句。`;

export const FOCUSED_REVIEW_EDITS_INSTRUCTIONS = `${FOCUSED_REVIEW_PATCH_PROTOCOL}所有既有本地边界和同次P04证明要求保持。`;
