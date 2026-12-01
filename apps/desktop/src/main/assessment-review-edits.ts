import { z } from 'zod';
import { stableHash } from '@core';
import { FOCUSED_REVIEW_SOURCE_SCOPE } from './assessment-review-partition.js';
import { compactReviewMaterial, compactReviewMaterialV2, expandReviewMaterial,
  REVIEW_TRANSPORT_PREFIX_VERSION, type ReviewTransport, type PrefixReviewTransport } from './assessment-review-transport.js';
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

const comparisonJudgmentSchema = healthClaimSchema.shape.changeAssessment.unwrap()
  .omit({ currentEvidenceIds: true, previousEvidenceIds: true });
const comparisonRepairFields = healthClaimSchema.pick({ title: true, text: true, rationale: true,
  materialUncertainty: true, consequenceLevel: true, temporalStatus: true }).extend({ changeAssessment: comparisonJudgmentSchema });
const comparisonRepairPatchSchema = editsFor('claim', comparisonRepairFields);

/** 输出阶段就限定原引用集合，避免整段重写时顺手换成同页相邻记录。 */
export function scopedFocusedReviewResultSchema(id: string, node: unknown, aliases: readonly string[] = [], modelSemantics = false,
  recoveryEvidenceIds?: readonly string[], boundComparison = false,
  recoveryDependencies?: { claims: readonly string[]; actions: readonly string[] }) {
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
    if (kind === 'claim' && boundComparison) {
      return focusedReviewEditsSchema.shape.results.element.extend({ targetId: z.literal(id),
        replacement: comparisonRepairPatchSchema.nullable() });
    }
    const original = parsed.data as unknown as Record<string, unknown>;
    const replacements: Record<string, z.ZodType> = {};
    if (recoveryDependencies) {
      const byField = { claimIds: recoveryDependencies.claims, relatedClaimIds: recoveryDependencies.claims, actionIds: recoveryDependencies.actions };
      for (const [field, allowed] of Object.entries(byField)) {
        if (Array.isArray(original[field])) replacements[field] = allowed.length ? z.array(z.enum([...allowed])) : z.array(z.string()).max(0);
      }
    }
    const scopedIds = recoveryEvidenceIds
      && (recoveryEvidenceIds.length ? z.array(z.enum([...recoveryEvidenceIds])) : z.array(z.string()).max(0));
    for (const field of ['evidenceIds', 'counterEvidenceIds'] as const) {
      const values = original[field];
      if (!Array.isArray(values)) continue;
      if (scopedIds) { replacements[field] = scopedIds; continue; }
      if (modelSemantics) continue; // 普通分组回包后核对；局部补核时才在输出契约内列举来源。
      const allowed = [...new Set([...(values as string[]), ...(field === 'evidenceIds' ? aliases : [])])];
      replacements[field] = allowed.length ? z.array(z.enum(allowed as [string, ...string[]])) : z.array(z.string()).max(0);
    }
    if (kind === 'claim' && scopedIds) {
      replacements.changeAssessment = healthClaimSchema.shape.changeAssessment.unwrap().extend({
        currentEvidenceIds: scopedIds.min(1), previousEvidenceIds: scopedIds
      });
      const criteria = healthClaimSchema.shape.criteriaBasis.unwrap();
      replacements.criteriaBasis = criteria.extend({
        requirements: z.array(criteria.shape.requirements.element.extend({ evidenceIds: scopedIds })).min(1).max(30)
      }).nullable();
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

function restoreComparisonJudgmentEdits(unpacked: unknown, nodes: Array<{ id: string; node: unknown }>,
  boundComparisons: ReadonlySet<string>): unknown {
  const review = jsonObject(unpacked);
  if (!review || !Array.isArray(review.results)) return unpacked;
  const originals = new Map(nodes.map(node => [node.id, node.node]));
  const results = review.results.map((row: unknown) => {
    const result = jsonObject(row);
    if (!result || result.verdict !== 'replace' || typeof result.targetId !== 'string'
      || !boundComparisons.has(result.targetId)) return row;
    const patch = comparisonRepairPatchSchema.safeParse(result.replacement);
    const original = originals.get(result.targetId);
    const claim = healthClaimSchema.safeParse(original);
    if (!patch.success || !claim.success || !claim.data.changeAssessment
      || patch.data.originalNodeHash !== stableHash(original)) return null;
    const { currentEvidenceIds, previousEvidenceIds } = claim.data.changeAssessment;
    const edits = patch.data.edits.map(edit => {
      if (edit.field !== 'changeAssessment') return edit;
      const judgment = comparisonJudgmentSchema.parse(edit.value);
      return { ...edit, value: { ...judgment, currentEvidenceIds, previousEvidenceIds } };
    });
    return { ...result, replacement: { ...patch.data, edits } };
  });
  return { ...review, results };
}

/** 原始回包独立留存；返回值只是在该回包明确列出的字段上应用补丁后的完整复核决定。 */
export function materializeFocusedReviewEdits(output: unknown, nodes: Array<{ id: string; node: unknown }>,
  boundComparisons?: ReadonlySet<string>):
  ClinicalFocusedReviewV1 | null {
  // 已保存的旧完整节点回包仍可读取；新请求的输出契约只允许字段补丁。
  const envelope = unpackFocusedReviewTargets(output);
  const unpacked = boundComparisons?.size ? restoreComparisonJudgmentEdits(envelope, nodes, boundComparisons) : envelope;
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
  const unpacked = unpackFocusedReviewTargets(output);
  const envelope = jsonObject(unpacked);
  // 固定目标键已与回执绑定。其他目标的格式问题不影响本目标独立核验后的审计。
  const local = jsonObject(output)?.wireFormat === FOCUSED_REVIEW_TARGET_FORMAT && Array.isArray(envelope?.results)
    ? { ...envelope, results: envelope.results.filter(result => jsonObject(result)?.targetId === targetId) } : unpacked;
  const parsed = focusedReviewEditsSchema.safeParse(local);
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

type ReviewJsonObject = Record<string, unknown>;
const jsonObject = (value: unknown): ReviewJsonObject | undefined => value !== null && typeof value === 'object'
  && !Array.isArray(value) ? value as ReviewJsonObject : undefined;

const reviewEvidenceKeys = new Set(['evidenceIds', 'counterEvidenceIds', 'currentEvidenceIds', 'previousEvidenceIds',
  'evidenceId', 'fromEvidenceId', 'toEvidenceId']);

export function scopeModelEvidenceOutput(outputSchema: ReviewJsonObject, ids: readonly string[],
  aliases: ReadonlyMap<string, string> = new Map()): ReviewJsonObject {
  if (!ids.length) return outputSchema;
  const scopeId = 'healthReviewEvidenceId';
  const scope = (node: unknown, key = ''): unknown => {
    if (Array.isArray(node)) return node.map(child => scope(child, key));
    const schema = jsonObject(node);
    if (!schema) return node;
    const fields = jsonObject(schema.properties);
    const editedField = jsonObject(fields?.field)?.const;
    if (reviewEvidenceKeys.has(key) && schema.type === 'string' && !schema.enum && !schema.const) {
      return { $ref: `#/definitions/${scopeId}` };
    }
    return Object.fromEntries(Object.entries(schema).map(([name, child]) => [name,
      name === 'properties' && fields ? Object.fromEntries(Object.entries(fields).map(([field, value]) => [field,
        scope(value, field === 'value' && typeof editedField === 'string' ? editedField : field)]))
        : name === 'enum' && Array.isArray(child) && child.every(id => typeof id === 'string' && aliases.has(id))
          ? child.map(id => aliases.get(id)) : scope(child, ['items', 'anyOf', 'oneOf'].includes(name) ? key : name)]));
  };
  const scoped = scope(outputSchema) as ReviewJsonObject;
  return { ...scoped, definitions: { ...jsonObject(scoped.definitions),
    [scopeId]: { type: 'string', enum: [...new Set(ids)] } } };
}

function mapFocusedReviewEvidence(value: unknown, aliases: ReadonlyMap<string, string>, key = ''): unknown {
  if (typeof value === 'string' && reviewEvidenceKeys.has(key)) return aliases.get(value) ?? value;
  if (Array.isArray(value)) return value.map(item => mapFocusedReviewEvidence(item, aliases, key));
  const node = jsonObject(value);
  if (!node) return value;
  // P04 补丁用 field/value 携带字段名；其他文字和内部业务 ID 都保留原样。
  return Object.fromEntries(Object.entries(node).map(([name, entry]) => [name,
    mapFocusedReviewEvidence(entry, aliases, name === 'value' && typeof node.field === 'string' ? node.field : name)]));
}

function aliasFocusedReviewMaterial(prompt: string): {
  prompt: string; aliases: ReadonlyMap<string, string>; originals: ReadonlyMap<string, string>;
} {
  const match = prompt.split('\n').find(line => line.startsWith('REVIEW_MATERIAL='));
  const aliases = new Map<string, string>();
  if (!match) return { prompt, aliases, originals: new Map() };
  const packet = JSON.parse(match.slice('REVIEW_MATERIAL='.length)) as ReviewTransport | PrefixReviewTransport;
  const material = expandReviewMaterial<{ sourceContext: { evidenceCatalog?: Array<{ id: string; observationId?: string | null }>;
    unresolvedScope?: { acceptedReports?: Array<{ acceptedItems: Array<{ observationId?: string;
      originalName: string; evidenceIds?: string[] }> }> } } }>(packet);
  const records = material.sourceContext.evidenceCatalog ?? [];
  const ids = new Set(records.map(record => record.id));
  const observations = new Set(records.flatMap(record => record.observationId ? [record.observationId] : []));
  let directoryChanged = false;
  for (const report of material.sourceContext.unresolvedScope?.acceptedReports ?? []) {
    // 全部原名称继续用于覆盖对照。分组正文中没有提供的编号不能作为复核引用。
    report.acceptedItems = report.acceptedItems.map(item => {
      const evidenceIds = item.evidenceIds?.filter(id => ids.has(id)) ?? [];
      if (item.observationId && observations.has(item.observationId) && evidenceIds.length === item.evidenceIds?.length) return item;
      directoryChanged = true;
      return { originalName: item.originalName,
        ...(item.observationId && observations.has(item.observationId) ? { observationId: item.observationId } : {}),
        ...(evidenceIds.length ? { evidenceIds } : {}) };
    });
  }
  const reserved = new Set(ids);
  const collectIds = (value: unknown, key = ''): void => {
    if (typeof value === 'string' && (key === 'id' || key.endsWith('Id') || key.endsWith('Ids'))) reserved.add(value);
    else if (Array.isArray(value)) value.forEach(item => collectIds(item, key));
    else for (const [field, child] of Object.entries(jsonObject(value) ?? {})) collectIds(child, field);
  };
  collectIds(material);
  let prefix = 'ev:';
  while ([...reserved].some(id => id.startsWith(prefix))) prefix = 'x' + prefix;
  [...ids].forEach((id, index) => aliases.set(id, `${prefix}${index + 1}`));
  if (!aliases.size && !directoryChanged) return { prompt, aliases, originals: new Map() };
  const transformed = mapFocusedReviewEvidence(material, aliases) as typeof material;
  if (aliases.size) transformed.sourceContext.evidenceCatalog = records.map((record, index) => ({
    ...transformed.sourceContext.evidenceCatalog![index]!, id: aliases.get(record.id)!
  }));
  const compacted = packet.format === REVIEW_TRANSPORT_PREFIX_VERSION ? compactReviewMaterialV2(transformed) : compactReviewMaterial(transformed);
  const header = prompt.split('\n').find(line => line.startsWith('REVIEW_REQUEST='));
  const aliased = prompt.replace(match, () => `REVIEW_MATERIAL=${JSON.stringify(compacted)}`)
    + (directoryChanged ? '\n已接纳目录保留全部项目原名称。没有随包证据编号的目录项只说明已接纳范围。' : '');
  return {
    prompt: header ? aliased.replace(header, () => `REVIEW_REQUEST=${JSON.stringify(mapFocusedReviewEvidence(JSON.parse(header.slice('REVIEW_REQUEST='.length)), aliases))}`) : aliased,
    aliases, originals: new Map([...aliases].map(([id, alias]) => [alias, id]))
  };
}

/** API 已从属性名绑定目标，同类型且约束逐字相同的决定可共用一个 Schema。 */
function shareIdenticalTargetSchemas(schema: ReviewJsonObject): ReviewJsonObject {
  const fields = jsonObject(schema.properties);
  const byTarget = jsonObject(fields?.resultsByTarget);
  const properties = jsonObject(byTarget?.properties);
  if (!fields || !byTarget || !properties) return schema;
  const groups = new Map<string, string[]>();
  for (const [id, value] of Object.entries(properties)) {
    const signature = JSON.stringify(value);
    const group = groups.get(signature) ?? [];
    group.push(id);
    groups.set(signature, group);
  }
  const definitions = { ...jsonObject(schema.definitions) };
  const shared = { ...properties };
  let next = 1;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    while (Object.hasOwn(definitions, `focusedDecision${next}`)) next++;
    const name = `focusedDecision${next++}`;
    definitions[name] = properties[group[0]!];
    for (const id of group) shared[id] = { $ref: `#/definitions/${name}` };
  }
  return next === 1 ? schema : { ...schema, definitions,
    properties: { ...fields, resultsByTarget: { ...byTarget, properties: shared } } };
}

const systemRepairFields = systemNodeSchema.omit({ id: true, systemId: true }).partial().strict();
const overviewRepairFields = overviewNodeSchema.omit({ id: true }).partial().strict();

/** 摘要字段对象与同类型的字段补丁是等价表示，仍需逐字段校验并保护系统身份。 */
function readAggregateRepair(kind: 'system' | 'overview', replacement: ReviewJsonObject, id: string, hash: string) {
  const fields = kind === 'system' ? systemRepairFields : overviewRepairFields;
  const direct = fields.safeParse(replacement);
  if (direct.success) return direct.data;
  const patch = patchSchema.safeParse({ ...replacement, originalNodeHash: hash });
  if (!patch.success || patch.data.nodeType !== kind) return undefined;
  const edits = new Map<string, unknown>();
  for (const { field, value } of patch.data.edits) {
    if (edits.has(field)) return undefined;
    edits.set(field, value);
  }
  if (kind === 'system' && edits.has('systemId')) {
    if (id !== `system:${edits.get('systemId')}`) return undefined;
    edits.delete('systemId');
  }
  const normalized = fields.safeParse(Object.fromEntries(edits));
  return normalized.success ? normalized.data : undefined;
}

/** 摘要类型已由原节点约束，定点补核直接返回所改摘要字段。 */
function aggregateFieldRepairKind(targetSchema: unknown): 'system' | 'overview' | undefined {
  const replacement = jsonObject(jsonObject(jsonObject(targetSchema)?.properties)?.replacement);
  for (const option of Array.isArray(replacement?.anyOf) ? replacement.anyOf : []) {
    const kind = jsonObject(jsonObject(jsonObject(option)?.properties)?.nodeType)?.const;
    if (kind === 'system' || kind === 'overview') return kind;
  }
  return undefined;
}

/** API 调用已绑定本批次、原节点和目标。模型只负责每个目标的决定及实际编辑。 */
export function bindFocusedReviewApiRequest(prompt: string, schema: ReviewJsonObject): {
  prompt: string; outputSchema: ReviewJsonObject; useNativeOutputSchema: true; restore: (value: unknown) => unknown;
} | undefined {
  const fields = jsonObject(schema.properties);
  const byTarget = jsonObject(fields?.resultsByTarget);
  const targets = jsonObject(byTarget?.properties);
  if (jsonObject(fields?.wireFormat)?.const !== FOCUSED_REVIEW_TARGET_FORMAT || !targets) return undefined;
  const line = prompt.split('\n').find(line => line.startsWith('REVIEW_REQUEST='));
  if (!line) return undefined;
  const header = z.looseObject({ personId: z.string(), inputSignature: z.string(), targets: z.array(z.string()),
    replacementBindings: z.array(z.object({ targetId: z.string(), originalNodeHash: z.string().regex(/^[a-f0-9]{64}$/u) })) });
  const parsed = header.safeParse(JSON.parse(line.slice('REVIEW_REQUEST='.length)));
  if (!parsed.success) return undefined;
  const { personId, inputSignature, targets: ids, replacementBindings, ...requestFields } = parsed.data;
  const bindings = new Map(replacementBindings.map(item => [item.targetId, item.originalNodeHash]));
  if (jsonObject(fields?.personId)?.const !== personId || jsonObject(fields?.inputSignature)?.const !== inputSignature
    || ids.length !== Object.keys(targets).length || ids.length !== bindings.size || new Set(ids).size !== ids.length
    || !ids.every(id => Object.hasOwn(targets, id) && bindings.has(id))) return undefined;

  const omit = (schema: ReviewJsonObject, keys: readonly string[], map: (key: string, value: unknown) => unknown = (_key, value) => value) => ({
    ...schema, properties: Object.fromEntries(Object.entries(jsonObject(schema.properties) ?? {}).flatMap(([key, value]) =>
      keys.includes(key) ? [] : [[key, map(key, value)]])),
    ...(Array.isArray(schema.required) ? { required: schema.required.filter(key => !keys.includes(key)) } : {})
  });
  const recovery = jsonObject(requestFields.coverageRecovery);
  const formatTargets = new Set(Array.isArray(recovery?.invalidFormatTargetIds) ? recovery.invalidFormatTargetIds : []);
  const aggregateRepairs = new Map(Object.entries(targets).flatMap(([id, schema]) => {
    const kind = formatTargets.has(id) && requestFields.sourceScope === FOCUSED_REVIEW_SOURCE_SCOPE
      ? aggregateFieldRepairKind(schema) : undefined;
    return kind ? [[id, kind] as const] : [];
  }));
  const withoutHash = (value: unknown): unknown => {
    const schema = jsonObject(value);
    if (!schema) return value;
    if (schema.type === 'object') return omit(schema, ['originalNodeHash']);
    return Array.isArray(schema.anyOf) ? { ...schema, anyOf: schema.anyOf.map(withoutHash) } : schema;
  };
  const props = Object.fromEntries(Object.entries(targets).map(([id, node]) => [id,
    omit(jsonObject(node)!, ['targetId'], (key, value) => {
      if (key !== 'replacement') return value;
      const kind = aggregateRepairs.get(id);
      if (!kind) return withoutHash(value);
      const outputFields = z.toJSONSchema(kind === 'system' ? systemRepairFields : overviewRepairFields, { target: 'draft-7' });
      const { $schema: _dialect, ...local } = outputFields;
      return { anyOf: [{ ...local, minProperties: 1 }, { type: 'null' }] };
    })]));
  const identity = { wireFormat: FOCUSED_REVIEW_TARGET_FORMAT, schemaVersion: 1, personId, inputSignature };
  const patchProtocol = FOCUSED_REVIEW_PATCH_PROTOCOL.replace(
    'replacement={nodeType,originalNodeHash,edits:[{field,value}]}，originalNodeHash 按 REVIEW_REQUEST.replacementBindings 原样填写；',
    'replacement={nodeType,edits:[{field,value}]}；');
  const repairProtocol = aggregateRepairs.size ? patchProtocol.replace(
    'replace 不再复制整份节点。replacement={nodeType,edits:[{field,value}]}；field 是该节点实际需要修改的顶层字段，value 是该字段的完整新值。',
    '只返回实际修改的字段。SUMMARY_REPAIR_TARGETS 中的目标直接填写摘要字段对象；其余目标使用 replacement={nodeType,edits:[{field,value}]}。') : patchProtocol;
  const fieldsFreePrompt = prompt.replace(line, () => `REVIEW_REQUEST=${JSON.stringify({ ...requestFields, targets: ids })}`)
    .replaceAll(FOCUSED_REVIEW_PATCH_PROTOCOL, repairProtocol)
    .replace('本次输出 wireFormat="focused-review-targets-v1"；results 数组改为 resultsByTarget 对象。每个请求目标必须且只能出现在自己的同名属性中，targetId 与属性名一致。',
      '本次输出仅含 resultsByTarget，每个请求目标必须且只能出现在自己的同名属性中。');
  const alias = aliasFocusedReviewMaterial(fieldsFreePrompt);
  const outputSchema = omit(schema, Object.keys(identity), (key, value) => key === 'resultsByTarget' ? { ...byTarget, properties: props } : value);
  const scopedSchema = scopeModelEvidenceOutput(outputSchema, [...alias.aliases.values()], alias.aliases);
  return {
    prompt: (aggregateRepairs.size ? `## 摘要补核回传格式
以下目标为摘要，replacement 只能是实际修改的摘要字段对象，键名直接用 headline、summary、limitations 等本目标 schema 中的字段。省略未改字段。不要输出 nodeType、edits、title、text、diseaseName 或比较结论字段。pass 或 hold 的 replacement 为 null。系统与原有证据、前提、范围仍按下文核对。
SUMMARY_REPAIR_TARGETS=${JSON.stringify(Object.fromEntries(aggregateRepairs))}\n\n` : '')
      + alias.prompt + '\n\n由应用绑定本次成员、签名、原节点哈希和 targetId。pass 或 hold 的 replacement 为 null，不回写证明。'
      + (alias.aliases.size ? '复核证据只使用 evidenceCatalog[].id 给出的短编号。不要把 observationId、sourceSpanId 或传输字典下标写进证据字段。未修改的来源无需回填。' : ''),
    outputSchema: requestFields.sourceScope === FOCUSED_REVIEW_SOURCE_SCOPE ? shareIdenticalTargetSchemas(scopedSchema) : scopedSchema,
    useNativeOutputSchema: true,
    restore: (value) => {
      const object = jsonObject(value);
      const received = jsonObject(object?.resultsByTarget);
      if (!object || !received || Object.entries(identity).some(([key, expected]) => Object.hasOwn(object, key) && object[key] !== expected)) return value;
      const decisions: Array<[string, unknown]> = [];
      for (const [id, item] of Object.entries(received)) {
        const result = jsonObject(item);
        const expected = bindings.get(id);
        if (!result || !expected || Object.hasOwn(result, 'targetId') && result.targetId !== id) return value;
        const replacement = jsonObject(result.replacement);
        if (replacement && Object.hasOwn(replacement, 'edits') && Object.hasOwn(replacement, 'originalNodeHash')
          && replacement.originalNodeHash !== expected) return value;
        // 摘要只有依赖引用，事实出处证明仅适用于叶子。保留原始回包，剔除摘要无法使用的错误证明字段。
        const decision: ReviewJsonObject = { ...result, targetId: id };
        if (requestFields.reviewPolicy === 'model_semantics_v1' && aggregateFieldRepairKind(targets[id])
          && !clinicalFocusedReviewV1Schema.shape.results.element.shape.evidenceResolutionProofs
            .safeParse(result.evidenceResolutionProofs).success) delete decision.evidenceResolutionProofs;
        const kind = aggregateRepairs.get(id);
        if (kind && replacement) {
          const fields = readAggregateRepair(kind, replacement, id, expected);
          if (!fields || !Object.keys(fields).length) return value;
          decisions.push([id, { ...decision, replacement: { nodeType: kind, originalNodeHash: expected,
            edits: Object.entries(fields).map(([field, value]) => ({ field, value })) } }]);
          continue;
        }
        decisions.push([id, { ...decision,
          ...(replacement && Object.hasOwn(replacement, 'edits') ? { replacement: { ...replacement, originalNodeHash: expected } } : {}) }]);
      }
      return { ...object, ...identity, resultsByTarget: Object.fromEntries(decisions.map(([id, decision]) =>
        [id, mapFocusedReviewEvidence(decision, alias.originals)])) };
    }
  };
}
