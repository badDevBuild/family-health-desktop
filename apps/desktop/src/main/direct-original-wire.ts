import { z } from 'zod';
import { directOriginalReadingResultSchema, directOriginalReadingRepairSchema, evidenceRefSchema, reportMetadataCandidateSchema,
  type DirectOriginalReadingResult, type DirectOriginalReadingRepair, type DirectOriginalRepairTarget,
  type ReportMetadataCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, isDirectOriginalConditionSourceRole, normalizeCalendarDate, stableHash } from '@core';
import { restoreCodexOptionalFields } from './structured-output-schema.js';

type JsonSchema = Record<string, unknown>;
type Contract = 'reading' | 'repair';

/** 只保存固定结构分类；不包含回执正文、动态字段名、校验路径或原始异常消息。 */
export type DirectOriginalStructureFailureReason =
  | 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID'
  | 'DIRECT_ORIGINAL_STRUCTURE_WIRE_VERSION_MISMATCH'
  | 'DIRECT_ORIGINAL_STRUCTURE_WIRE_CONTRACT_MISMATCH'
  | 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID'
  | 'DIRECT_ORIGINAL_STRUCTURE_CANONICAL_SCHEMA_INVALID'
  | 'DIRECT_ORIGINAL_STRUCTURE_DOCUMENT_MISMATCH'
  | 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED';

const structureFailureReasons = new Set<DirectOriginalStructureFailureReason>([
  'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID',
  'DIRECT_ORIGINAL_STRUCTURE_WIRE_VERSION_MISMATCH',
  'DIRECT_ORIGINAL_STRUCTURE_WIRE_CONTRACT_MISMATCH',
  'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID',
  'DIRECT_ORIGINAL_STRUCTURE_CANONICAL_SCHEMA_INVALID',
  'DIRECT_ORIGINAL_STRUCTURE_DOCUMENT_MISMATCH',
  'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED'
]);

type WireErrorCode = 'DIRECT_ORIGINAL_WIRE_INVALID' | 'DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED'
  | 'DIRECT_ORIGINAL_WIRE_AMBIGUOUS_UNION' | 'DIRECT_ORIGINAL_WIRE_CANONICAL_JSON_REQUIRED'
  | 'DIRECT_ORIGINAL_WIRE_VERSION_MISMATCH' | 'DIRECT_ORIGINAL_WIRE_CONTRACT_MISMATCH'
  | 'DIRECT_ORIGINAL_WIRE_CANONICAL_SCHEMA_INVALID';

class DirectOriginalWireError extends Error {
  readonly #structureReason: DirectOriginalStructureFailureReason;

  constructor(code: WireErrorCode, structureReason: DirectOriginalStructureFailureReason) {
    super(code);
    this.#structureReason = structureReason;
  }

  static structureReason(error: unknown): DirectOriginalStructureFailureReason {
    // 私有字段形成真实品牌检查；不读取可被自有属性遮蔽的 getter 或仿冒原型。
    if (typeof error === 'object' && error !== null && #structureReason in error) {
      const reason = error.#structureReason;
      if (structureFailureReasons.has(reason)) return reason;
    }
    return 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED';
  }
}

export function directOriginalStructureFailureReason(error: unknown): DirectOriginalStructureFailureReason {
  // 不按 Error.message、仿冒 code 属性或 Zod 内容猜原因，避免把私人内容带入持久记录。
  return DirectOriginalWireError.structureReason(error);
}

/** 只版本化传输表示；领域契约、检查点哈希和一次修复标记不因此变更。 */
export const DIRECT_ORIGINAL_WIRE_VERSION = 'direct-original-wire-v1' as const;

/** 固定的一对一领域键映射。枚举、字符串内容、来源 ID 与 JSON Schema 关键词从不改写。 */
export const DIRECT_ORIGINAL_WIRE_KEY_MAP = Object.freeze({
  schemaVersion: 'sv', documentId: 'd', pageReadings: 'pg', sourceExcerpts: 'sx', extraction: 'ex',
  sourceSpanId: 's', status: 'st', localKey: 'k', pageSourceSpanId: 'ps', quote: 'q', role: 'ro', clarity: 'cl',
  resultInventory: 'ri', candidateKeys: 'cks',
  pageRole: 'pgr', classification: 'clf', disposition: 'dsp', duplicateSourceSpanId: 'dss',
  subject: 'su', reportedName: 'pn', evidence: 'ev', confidence: 'cf', reportMetadata: 'md',
  coveredSourceSpanIds: 'cv', candidates: 'cs', originalName: 'n', standardNameCandidate: 'sn',
  value: 'va', kind: 'ty', rawText: 'rt', decimal: 'de', comparator: 'cm', unitRaw: 'u', referenceRangeRaw: 'rr',
  reportedAbnormalFlag: 'af', specimen: 'sp', method: 'me', bodySite: 'bs', clinicalDate: 'dt',
  clinicalContext: 'cc', version: 'v', conditions: 'co', sourceBinding: 'sb', headingEvidence: 'he',
  findingEvidence: 'fe', issues: 'is', code: 'cd', message: 'ms', sourceRole: 'sr', duplicateBasis: 'db',
  reportKind: 'rk', title: 'ti', organization: 'og', campus: 'ca', department: 'dp', reportNumber: 'rn',
  encounterIdentifier: 'ei', sampleIdentifiers: 'si', examItems: 'em', primaryClinicalTimeIndex: 'pt',
  times: 'ts', precision: 'pr', targetId: 'ta', originalReadingHash: 'oh', results: 'rs', action: 'ac',
  replacement: 'rp', nodeType: 'nt', newExcerpts: 'nx', newCandidates: 'nc', category: 'ct', reason: 're',
  sourceMappings: 'smp', candidateKey: 'ck', comparisonRecordKey: 'crk', relation: 'rel',
  structuredSlot: 'ss', contextEvidence: 'ce', rowEvidence: 'rwe', columnEvidence: 'cle', axes: 'axs', component: 'cmp',
  rowPosition: 'rpos', columnPosition: 'cpos', before: 'bef', row: 'rln', label: 'lbl', after: 'aft'
} as const);

/** 与短键一起交给提示词的表示说明，不重新定义医学字段的含义。 */
export const DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE = [
  `仅输出版本 ${DIRECT_ORIGINAL_WIRE_VERSION} 的对象：{wireVersion,contract,payload}。`,
  'contract 在整份读取时为 reading，在局部修复时为 repair；payload 使用以下固定短键。',
  '短键只替换属性名，不改变任何枚举、原句、数字字符串、比较符、日期角色、来源 ID、数组顺序或空数组。',
  '所有 schema 属性都必须输出。只有原领域对象有 optional 字段时才有 _p，内容是本对象真实存在的 optional 短键，不能重复。',
  'optional 字段缺省：槽输出 null，但不列入 _p。optional 字段显式为 null：槽输出 null，必须列入 _p，且原领域类型须允许 null。',
  'optional 字段是空数组：槽输出 []，必须列入 _p。required 字段不列入 _p。不要混用长键和短键，不要增加 schema 没有的属性。',
  `固定领域属性名→短键：${JSON.stringify(DIRECT_ORIGINAL_WIRE_KEY_MAP)}`
].join('\n');

export interface DirectOriginalWireEnvelope<T extends Contract = Contract> {
  wireVersion: typeof DIRECT_ORIGINAL_WIRE_VERSION;
  contract: T;
  payload: Record<string, unknown>;
}

interface Field {
  canonicalKey: string;
  wireKey: string;
  optional: boolean;
  node: Node;
}
type Node =
  | { kind: 'scalar'; schema: JsonSchema; wireSchema: JsonSchema }
  | { kind: 'object'; fields: Field[]; schema: JsonSchema; wireSchema: JsonSchema }
  | { kind: 'array'; item: Node; schema: JsonSchema; wireSchema: JsonSchema }
  | { kind: 'union'; mode: 'oneOf' | 'anyOf'; branches: Node[]; schema: JsonSchema; wireSchema: JsonSchema };

const scalarKeys = new Set(['type', 'const', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern']);
const supportedKeys = new Set([...scalarKeys, '$schema', 'additionalProperties', 'properties', 'required',
  'items', 'minItems', 'maxItems', 'oneOf', 'anyOf']);
const presenceKey = '_p';
const aliasByCanonical: Readonly<Record<string, string>> = DIRECT_ORIGINAL_WIRE_KEY_MAP;

function isRecord(value: unknown): value is JsonSchema {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.getOwnPropertySymbols(value).length === 0;
}

function fail(code: WireErrorCode,
  structureReason: DirectOriginalStructureFailureReason = 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED'): never {
  // 仅固定错误码；不把私人值、原句或路径写入错误信息。
  throw new DirectOriginalWireError(code, structureReason);
}

function compileNode(schema: JsonSchema): Node {
  if (Object.keys(schema).some((key) => !supportedKeys.has(key))) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
  const copy = { ...schema };
  delete copy.$schema;
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    if (schema.oneOf && schema.anyOf || Object.keys(copy).length !== 1) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    const mode = Array.isArray(schema.oneOf) ? 'oneOf' : 'anyOf';
    const children = schema[mode] as unknown[];
    if (children.length === 0 || children.some((child) => !isRecord(child))) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    const branches = children.map((child) => compileNode(child as JsonSchema));
    return { kind: 'union', mode, branches, schema: copy, wireSchema: { [mode]: branches.map((branch) => branch.wireSchema) } };
  }
  if (schema.type === 'object') {
    if (!isRecord(schema.properties) || schema.additionalProperties !== false || !Array.isArray(schema.required)) {
      fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    }
    const required = new Set(schema.required);
    if (schema.required.some((key) => typeof key !== 'string' || !Object.hasOwn(schema.properties as JsonSchema, key))) {
      fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    }
    const fields = Object.entries(schema.properties).map(([canonicalKey, child]): Field => {
      const wireKey = aliasByCanonical[canonicalKey];
      if (!wireKey || wireKey === presenceKey || !isRecord(child)) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
      return { canonicalKey, wireKey, optional: !required.has(canonicalKey), node: compileNode(child) };
    });
    if (new Set(fields.map((field) => field.wireKey)).size !== fields.length) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    const properties: JsonSchema = {};
    for (const field of fields) {
      properties[field.wireKey] = field.optional && !matchesNode(field.node, null, false)
        ? { anyOf: [field.node.wireSchema, { type: 'null' }] } : field.node.wireSchema;
    }
    const optionalKeys = fields.filter((field) => field.optional).map((field) => field.wireKey);
    if (optionalKeys.length > 0) properties[presenceKey] = {
      type: 'array', items: { type: 'string', enum: optionalKeys }, maxItems: optionalKeys.length
    };
    return { kind: 'object', fields, schema: copy, wireSchema: {
      type: 'object', properties, required: Object.keys(properties), additionalProperties: false
    } };
  }
  if (schema.type === 'array') {
    if (!isRecord(schema.items)) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
    const item = compileNode(schema.items);
    return { kind: 'array', item, schema: copy, wireSchema: { ...copy, items: item.wireSchema } };
  }
  if (!schema.type || Object.keys(copy).some((key) => !scalarKeys.has(key))) fail('DIRECT_ORIGINAL_WIRE_SCHEMA_UNSUPPORTED');
  return { kind: 'scalar', schema: copy, wireSchema: copy };
}

function matchesScalar(schema: JsonSchema, value: unknown): boolean {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const typeMatches = types.some((type) => type === 'null' ? value === null
    : type === 'string' ? typeof value === 'string'
      : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : type === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value)
          : type === 'boolean' ? typeof value === 'boolean' : false);
  if (!typeMatches || Object.hasOwn(schema, 'const') && value !== schema.const
    || Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) return false;
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    if (typeof schema.minLength === 'number' && length < schema.minLength
      || typeof schema.maxLength === 'number' && length > schema.maxLength
      || typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false;
  }
  return !(typeof value === 'number' && (typeof schema.minimum === 'number' && value < schema.minimum
    || typeof schema.maximum === 'number' && value > schema.maximum));
}

/** 校验 wire 与 canonical 都只核技术结构；不推断项目、数值或日期含义。 */
function matchesNode(node: Node, value: unknown, wire: boolean): boolean {
  if (node.kind === 'scalar') return matchesScalar(node.schema, value);
  if (node.kind === 'union') {
    const count = node.branches.filter((branch) => matchesNode(branch, value, wire)).length;
    return node.mode === 'oneOf' ? count === 1 : count > 0;
  }
  if (node.kind === 'array') {
    if (!Array.isArray(value) || Object.keys(value).length !== value.length
      || typeof node.schema.minItems === 'number' && value.length < node.schema.minItems
      || typeof node.schema.maxItems === 'number' && value.length > node.schema.maxItems) return false;
    return value.every((item) => matchesNode(node.item, item, wire));
  }
  if (!isRecord(value)) return false;
  const optional = node.fields.filter((field) => field.optional);
  const validKeys = new Set(node.fields.map((field) => wire ? field.wireKey : field.canonicalKey));
  if (wire && optional.length > 0) validKeys.add(presenceKey);
  if (Object.keys(value).some((key) => !validKeys.has(key))) return false;
  let present = new Set<string>();
  if (wire && optional.length > 0) {
    const keys = value[presenceKey];
    const optionalKeys = new Set(optional.map((field) => field.wireKey));
    if (!Array.isArray(keys) || new Set(keys).size !== keys.length
      || keys.some((key) => typeof key !== 'string' || !optionalKeys.has(key))) return false;
    present = new Set(keys as string[]);
  }
  return node.fields.every((field) => {
    const key = wire ? field.wireKey : field.canonicalKey;
    if (!Object.hasOwn(value, key)) return !wire && field.optional;
    if (wire && field.optional && !present.has(key)) return value[key] === null;
    return matchesNode(field.node, value[key], wire);
  });
}

function transformNode(node: Node, value: unknown, encode: boolean): unknown {
  if (node.kind === 'scalar') return value;
  if (node.kind === 'union') {
    const branches = node.branches.filter((branch) => matchesNode(branch, value, !encode));
    // 当前领域联合分支互斥；新增含糊分支必须明确升级 codec，不能猜测。
    if (branches.length !== 1) fail('DIRECT_ORIGINAL_WIRE_AMBIGUOUS_UNION', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID');
    return transformNode(branches[0]!, value, encode);
  }
  if (node.kind === 'array') return (value as unknown[]).map((item) => transformNode(node.item, item, encode));
  const input = value as JsonSchema;
  const output: JsonSchema = {};
  const presence = new Set(encode ? node.fields.filter((field) => field.optional && Object.hasOwn(input, field.canonicalKey))
    .map((field) => field.wireKey) : input[presenceKey] as string[] | undefined);
  for (const field of node.fields) {
    if (field.optional && !presence.has(field.wireKey)) {
      if (encode) output[field.wireKey] = null;
      continue;
    }
    output[encode ? field.wireKey : field.canonicalKey] = transformNode(field.node,
      input[encode ? field.canonicalKey : field.wireKey], encode);
  }
  if (encode && node.fields.some((field) => field.optional)) output[presenceKey] = [...presence];
  return output;
}

/** 只修复传输标记。可空字段的显式 null 按原标记保留，始终由领域契约继续验收。 */
function normalizePresenceMarks(node: Node, value: unknown, apiReply: boolean): unknown {
  if (node.kind === 'scalar' || matchesNode(node, value, true)) return value;
  if (node.kind === 'union') {
    const fixed = node.branches.map(branch => normalizePresenceMarks(branch, value, apiReply))
      .filter((candidate, index) => matchesNode(node.branches[index]!, candidate, true));
    return fixed.length === 1 ? fixed[0] : value;
  }
  if (node.kind === 'array') {
    return Array.isArray(value) ? value.map(item => normalizePresenceMarks(node.item, item, apiReply)) : value;
  }
  if (!isRecord(value)) return value;
  const fixed = { ...value };
  for (const field of node.fields) if (Object.hasOwn(fixed, field.wireKey)) {
    fixed[field.wireKey] = normalizePresenceMarks(field.node, fixed[field.wireKey], apiReply);
  }
  const optional = node.fields.filter(field => field.optional);
  const presence = Object.hasOwn(fixed, presenceKey) ? fixed[presenceKey] : apiReply && optional.length ? [] : undefined;
  if (Array.isArray(presence)) {
    const required = new Set(node.fields.filter(field => !field.optional).map(field => field.wireKey));
    const marks = presence.filter(key => !required.has(key));
    if (apiReply) for (const field of optional) {
      const key = field.wireKey;
      if (!Object.hasOwn(fixed, key)) {
        if (!marks.includes(key)) fixed[key] = null;
      } else if (fixed[key] !== null) {
        if (!marks.includes(key)) marks.push(key);
      } else if (!matchesNode(field.node, null, false)) {
        // 此槽只允许非空值或缺省。模型生成的传输填充 null 无法表示业务值。
        const index = marks.indexOf(key);
        if (index !== -1 && marks.lastIndexOf(key) === index) marks.splice(index, 1);
      }
    }
    fixed[presenceKey] = marks;
  }
  return fixed;
}

function freezeSchema(schema: JsonSchema): JsonSchema {
  for (const value of Object.values(schema)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isRecord(item)) freezeSchema(item);
      Object.freeze(value);
    } else if (isRecord(value)) freezeSchema(value);
  }
  return Object.freeze(schema);
}

function createCodec<T>(contract: Contract, canonicalSchema: z.ZodType<T>) {
  const canonicalJson = z.toJSONSchema(canonicalSchema, { target: 'draft-7' }) as JsonSchema;
  const node = compileNode(canonicalJson);
  const wireSchema = freezeSchema({ $schema: canonicalJson.$schema, type: 'object',
    properties: { wireVersion: { type: 'string', const: DIRECT_ORIGINAL_WIRE_VERSION },
      contract: { type: 'string', const: contract }, payload: node.wireSchema },
    required: ['wireVersion', 'contract', 'payload'], additionalProperties: false });
  return {
    wireSchema,
    encode(value: T): DirectOriginalWireEnvelope {
      const canonical = canonicalSchema.parse(value);
      if (!matchesNode(node, canonical, false)) fail('DIRECT_ORIGINAL_WIRE_CANONICAL_JSON_REQUIRED');
      return { wireVersion: DIRECT_ORIGINAL_WIRE_VERSION, contract,
        payload: transformNode(node, canonical, true) as JsonSchema };
    },
    decode(value: unknown, presencePolicy?: 'fixed_targets' | 'direct_api'): T {
      if (!isRecord(value) || Object.keys(value).length !== 3
        || !['wireVersion', 'contract', 'payload'].every((key) => Object.hasOwn(value, key))) {
        fail('DIRECT_ORIGINAL_WIRE_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID');
      }
      if (value.wireVersion !== DIRECT_ORIGINAL_WIRE_VERSION) {
        fail('DIRECT_ORIGINAL_WIRE_VERSION_MISMATCH', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_VERSION_MISMATCH');
      }
      if (value.contract !== contract) {
        fail('DIRECT_ORIGINAL_WIRE_CONTRACT_MISMATCH', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_CONTRACT_MISMATCH');
      }
      const payload = presencePolicy ? normalizePresenceMarks(node, value.payload, presencePolicy === 'direct_api') : value.payload;
      if (!matchesNode(node, payload, true)) {
        fail('DIRECT_ORIGINAL_WIRE_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID');
      }
      // 原领域 Zod 契约继续负责其 refinements；哈希只能在此 canonical 结果上计算。
      const parsed = canonicalSchema.safeParse(transformNode(node, payload, false));
      if (!parsed.success) fail('DIRECT_ORIGINAL_WIRE_CANONICAL_SCHEMA_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_CANONICAL_SCHEMA_INVALID');
      return parsed.data;
    }
  };
}

const readingCodec = createCodec('reading', directOriginalReadingResultSchema);
const repairCodec = createCodec('repair', directOriginalReadingRepairSchema);
const directApiReadingSchema = z.toJSONSchema(directOriginalReadingResultSchema, { target: 'draft-7' }) as JsonSchema;
export const DIRECT_ORIGINAL_SCOPED_P01_FORMAT_RECOVERY =
  '本轮为唯一一次输出格式恢复。只读取随附原页，返回逐页状态、真实摘录和全部候选，省略 resultInventory。' +
  '逐条画面盘点仍由随后的 P03 独立执行，P03 必须重新看原页并补齐清单。';

export const directOriginalReadingWireSchema = readingCodec.wireSchema;
export const directOriginalRepairWireSchema = repairCodec.wireSchema;
export const directOriginalRepairWithoutMappingsWireSchema = createCodec('repair', z.strictObject({
  ...directOriginalReadingRepairSchema.shape,
  sourceMappings: directOriginalReadingRepairSchema.shape.sourceMappings.unwrap().max(0).optional()
})).wireSchema;

function restrictReviewPageReferences(value: unknown, pageIds: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(item => restrictReviewPageReferences(item, pageIds));
  if (!isRecord(value)) return value;
  const schema = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, restrictReviewPageReferences(child, pageIds)]));
  if (pageIds.length && isRecord(schema.properties)) {
    // ps 是摘录所属页，含 st 的 s 是页面节点。候选证据中的 s 仍引用真实摘录。
    for (const field of ['ps', ...(Object.hasOwn(schema.properties, 'st') ? ['s'] : [])]) {
      if (Object.hasOwn(schema.properties, field)) schema.properties[field] = { type: 'string', enum: [...pageIds] };
    }
  }
  return schema;
}

const reviewDecisionDefinition = 'directOriginalReviewDecision';
const typedDecisionDefinition = (type: string) => `${reviewDecisionDefinition}_${type}`;

/** 复核协议只共享完全相同的数组项结构，各位置自身的字段和数组约束仍独立。 */
export function compactFixedReviewItemSchemas(schema: JsonSchema): JsonSchema {
  if (!isRecord(schema.definitions) || !Object.hasOwn(schema.definitions, reviewDecisionDefinition)) return schema;
  const items = new Map<string, { schema: JsonSchema; count: number }>();
  const transform = (node: unknown, replace?: (item: JsonSchema) => JsonSchema): unknown => {
    if (!isRecord(node)) return node;
    const result = { ...node };
    for (const key of ['properties', 'definitions'] as const) {
      const fields = node[key];
      if (isRecord(fields)) result[key] = Object.fromEntries(Object.entries(fields).map(([id, child]) => [id, transform(child, replace)]));
    }
    for (const key of ['anyOf', 'oneOf'] as const) {
      const branches = node[key];
      if (Array.isArray(branches)) result[key] = branches.map(child => transform(child, replace));
    }
    if (isRecord(node.items)) {
      if (node.items.type === 'object' && isRecord(node.items.properties)) {
        const key = JSON.stringify(node.items);
        if (replace) {
          const value = replace(node.items);
          if (value !== node.items) return { ...result, items: value };
        } else {
          const entry = items.get(key);
          if (entry) entry.count++;
          else items.set(key, { schema: node.items, count: 1 });
        }
      }
      result.items = transform(node.items, replace);
    }
    return result;
  };
  transform(schema);
  const shared = new Map([...items].filter(([key, item]) => item.count > 1 && key.length > 120)
    .map(([key, item], index) => [key, { ...item, id: `directOriginalReviewItem${index + 1}` }]));
  if (!shared.size || [...shared.values()].some(({ id }) => Object.hasOwn(schema.definitions as JsonSchema, id))) return schema;
  const reference = (item: JsonSchema) => {
    const entry = shared.get(JSON.stringify(item));
    return entry ? { $ref: `#/definitions/${entry.id}` } : item;
  };
  const compact = transform(schema, reference) as JsonSchema;
  const definitions = Object.fromEntries([...shared.values()].map(item => [item.id, transform(item.schema, reference)]));
  const result = { ...compact, definitions: { ...compact.definitions as JsonSchema, ...definitions } };
  return JSON.stringify(result).length < JSON.stringify(schema).length ? result : schema;
}

/** 每个目标仅占一个位置。null 表示保留，否则值是原 wire 替换对象。 */
export function directOriginalFixedReviewWire(request: { documentId: string; originalReadingHash: string;
  targets: readonly DirectOriginalRepairTarget[]; allowedPageSourceSpanIds: readonly string[] }, contextPage?: string,
  restrictTargetTypes = false): JsonSchema {
  const base = directOriginalRepairWithoutMappingsWireSchema;
  const payload = (base.properties as Record<string, JsonSchema>).payload!;
  const fields = payload.properties as Record<string, JsonSchema>;
  const results = fields.rs!.items as { properties: Record<string, JsonSchema> };
  const ids = request.targets.map(target => target.targetId);
  const decision = restrictReviewPageReferences(results.properties.rp, request.allowedPageSourceSpanIds) as JsonSchema;
  const nullable = decision.anyOf as JsonSchema[];
  const replacements = nullable[0]!;
  const choices = (replacements.oneOf ?? replacements.anyOf) as Array<{ properties: Record<string, JsonSchema> }>;
  let contextDecision: JsonSchema | undefined;
  if (contextPage) {
    const page = choices.find(choice => choice.properties.nt?.const === 'page')!;
    const value = page.properties.va!;
    const sourceFields = value.properties as Record<string, JsonSchema>;
    const newExcerpts = (sourceFields.nx!.anyOf as JsonSchema[]).find(choice => choice.type === 'array')!;
    contextDecision = { ...page, properties: { ...page.properties, va: { ...value,
      required: [...new Set([...(value.required as string[]), 'nx'])],
      properties: { ...sourceFields, s: { type: 'string', const: contextPage }, nx: { ...newExcerpts, minItems: 1 } } } } };
  }
  const requiredTypes = new Set(request.targets.filter(target => target.targetId !== contextPage).map(target => target.nodeType));
  const definitions = restrictTargetTypes
    ? Object.fromEntries(choices.flatMap(choice => {
      const type = choice.properties.nt?.const as DirectOriginalRepairTarget['nodeType'];
      return requiredTypes.has(type) ? [[typedDecisionDefinition(type), { anyOf: [choice, nullable[1]!] }]] : [];
    })) : { [reviewDecisionDefinition]: decision };
  return { ...base,
    definitions,
    properties: { ...base.properties as Record<string, JsonSchema>, payload: {
      ...payload, required: ['sv', 'd', 'oh', 'byTarget'],
      properties: { sv: fields.sv, d: { type: 'string', const: request.documentId },
        oh: { type: 'string', const: request.originalReadingHash },
        byTarget: { type: 'object', additionalProperties: false, required: ids,
          properties: Object.fromEntries(request.targets.map(({ targetId, nodeType }) => {
            const definition = restrictTargetTypes ? typedDecisionDefinition(nodeType) : reviewDecisionDefinition;
            return [targetId, targetId === contextPage ? contextDecision : { $ref: `#/definitions/${definition}` }];
          })) }
      }
    } }
  };
}

export const DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE =
  '回包使用固定目标格式。payload 只包含 sv、d、oh、byTarget。byTarget 对象用每个授权 targetId 作键，' +
  '每个键仅出现一次且必须填写。正确项的值为 null，需更正项的值为短键对象 {nt,va}，值的领域规则不变。' +
  '同页清单补齐也属于该页的一个更正值。摘录的 ps 用授权原页的完整 sourceSpanId。' +
  '已有摘录保留 k，新增摘录的 ps 等于所属页面的 targetId。不得再输出 rs、ta、ac、rp、smp 或顶层 _p。';

export function encodeDirectOriginalReading(value: DirectOriginalReadingResult): DirectOriginalWireEnvelope<'reading'> {
  return readingCodec.encode(value) as DirectOriginalWireEnvelope<'reading'>;
}
export function encodeDirectOriginalRepair(value: DirectOriginalReadingRepair): DirectOriginalWireEnvelope<'repair'> {
  return repairCodec.encode(value) as DirectOriginalWireEnvelope<'repair'>;
}
export function decodeDirectOriginalReading(value: unknown): DirectOriginalReadingResult {
  return readingCodec.decode(value);
}

function normalizeApiReviewCandidate(candidate: unknown): unknown {
  if (!isRecord(candidate)) return candidate;
  let value = candidate.va;
  if (isRecord(value) && value.ty === 'qualitative' && !Object.hasOwn(value, 'ct')) value = { ...value, ct: null };
  if (isRecord(value) && value.ty === 'text' && typeof value.rt === 'string' && Object.keys(value).length === 3
    && (value.ct === null || value.cm === null)) {
    // 文本分支没有分类或比较符。仅省略一个明确为 null 的传输填位。
    value = { ty: value.ty, rt: value.rt };
  }
  const binding = candidate.sb;
  if (!isRecord(binding) || !Array.isArray(candidate.ev)) return value === candidate.va ? candidate : { ...candidate, va: value };
  const refs = new Map<string, JsonSchema | null>();
  for (const ref of candidate.ev) if (isRecord(ref) && typeof ref.s === 'string') {
    refs.set(ref.s, refs.has(ref.s) ? null : ref);
  }
  // 短编号只允许复用同一候选中唯一的完整引用。段号、引文和来源角色仍按常规规则核对。
  const expand = (field: string) => Array.isArray(binding[field])
    ? binding[field].map(ref => typeof ref === 'string' ? refs.get(ref) ?? ref : ref) : binding[field];
  return { ...candidate, va: value, sb: { ...binding, he: expand('he'), fe: expand('fe') } };
}

const metadataTextKeys = ['reportKind', 'title', 'organization', 'campus', 'department', 'reportNumber',
  'encounterIdentifier'] as const;
const metadataEvidenceWire = compileNode(z.toJSONSchema(z.array(evidenceRefSchema), { target: 'draft-7' }) as JsonSchema);
const emptyMetadataEchoField = z.null().optional();
const metadataEchoCandidate = z.strictObject({
  n: z.string().min(1), va: z.strictObject({ ty: z.literal('text'), rt: z.string().min(1) }), ev: z.array(z.unknown()).min(1),
  dt: z.string().nullable().optional(), sn: emptyMetadataEchoField, u: emptyMetadataEchoField, rr: emptyMetadataEchoField,
  af: emptyMetadataEchoField, sp: emptyMetadataEchoField, me: emptyMetadataEchoField, bs: emptyMetadataEchoField,
  cc: emptyMetadataEchoField, sb: emptyMetadataEchoField, is: z.array(z.never()).optional(),
  _p: z.array(z.never()).optional()
});
const metadataBoundEchoCandidate = metadataEchoCandidate.extend({
  sb: z.strictObject({ he: z.array(z.unknown()).min(1), fe: z.array(z.unknown()).min(1),
    ss: emptyMetadataEchoField, _p: z.array(z.literal('ss')).max(1).optional() }),
  _p: z.array(z.literal('sb')).max(1).optional()
});

/** 复核把原样保留的元数据错套进文字候选时，只解包与初读同字段、同引用的内容。 */
function restoreMetadataEcho(value: unknown, previous: { value: string; evidence: z.infer<typeof evidenceRefSchema>[] } | null | undefined,
  time?: ReportMetadataCandidate['times'][number], knownHeadings?: ReadonlySet<string>): unknown {
  if (!previous || !isRecord(value)) return value;
  const wrapper = value.nt === 'candidate' && isRecord(value.va);
  if (time) {
    if (!wrapper || Object.keys(value).length !== 4 || value.pr !== time.precision || value.ro !== time.role) return value;
  } else if (wrapper ? Object.keys(value).length !== 2 : !knownHeadings) return value;
  const body = wrapper ? value.va : value;
  const simple = metadataEchoCandidate.safeParse(body);
  const parsed = simple.success || !knownHeadings ? simple : metadataBoundEchoCandidate.safeParse(body);
  if (!parsed.success || parsed.data.va.rt !== previous.value
    || (time ? parsed.data.dt !== time.value : parsed.data.dt != null)) return value;
  const evidenceRefs = (refs: unknown) => normalizePresenceMarks(metadataEvidenceWire, refs, true);
  const wireRefs = evidenceRefs(parsed.data.ev);
  if (!matchesNode(metadataEvidenceWire, wireRefs, true)
    || stableHash(transformNode(metadataEvidenceWire, wireRefs, false)) !== stableHash(previous.evidence)) return value;
  const binding = parsed.data.sb;
  if (binding) {
    const headings = evidenceRefs(binding.he);
    const findings = evidenceRefs(binding.fe);
    if (!knownHeadings || stableHash(findings) !== stableHash(wireRefs) || !matchesNode(metadataEvidenceWire, headings, true)
      || (transformNode(metadataEvidenceWire, headings, false) as typeof previous.evidence)
        .some(ref => !knownHeadings.has(stableHash(ref)))) return value;
  }
  return { va: parsed.data.va.rt, ev: wireRefs, ...(time ? { pr: value.pr, ro: value.ro } : {}) };
}

/** 只有整份外层元数据与内层重复、且被包字段的原值和出处一致时，移除重复封套。 */
function restoreRepeatedMetadata(value: JsonSchema, previous: ReportMetadataCandidate): JsonSchema {
  for (const field of metadataTextKeys) {
    const original = previous[field];
    const key = DIRECT_ORIGINAL_WIRE_KEY_MAP[field];
    const wrapper = value[key];
    if (!original?.evidence.length || !isRecord(wrapper) || Object.keys(wrapper).length !== 2
      || wrapper.nt !== 'metadata' || !isRecord(wrapper.va)) continue;
    const leaf = wrapper.va[key];
    if (!isRecord(leaf) || Object.keys(leaf).length !== 2 || leaf.va !== original.value || !Array.isArray(leaf.ev)) continue;
    const evidence = normalizePresenceMarks(metadataEvidenceWire, leaf.ev, true);
    if (!matchesNode(metadataEvidenceWire, evidence, true)) continue;
    const refs = transformNode(metadataEvidenceWire, evidence, false) as typeof original.evidence;
    if (refs.length !== original.evidence.length || refs.some((ref, index) => {
      const prior = original.evidence[index]!;
      // 空引文引用同一整段。保留当前回包原值，原有证据和出处仍走正式校验。
      return stableHash({ ...ref, quote: ref.quote ?? prior.quote }) !== stableHash(prior);
    })) continue;
    const unwrapped = { ...value, [key]: leaf };
    if (stableHash(unwrapped) === stableHash(wrapper.va)) return unwrapped;
  }
  return value;
}

function restoreApiReviewMetadata(value: JsonSchema, previous?: ReportMetadataCandidate | null): JsonSchema {
  const metadata = normalizeEmptyMetadataFields(previous ? restoreRepeatedMetadata(value, previous) : value, 'short');
  if (!previous) return metadata;
  const knownHeadings = new Set([previous.reportKind, previous.title, ...previous.examItems]
    .flatMap(field => (field?.evidence ?? []).map(ref => stableHash(ref))));
  for (const field of metadataTextKeys) {
    const key = DIRECT_ORIGINAL_WIRE_KEY_MAP[field];
    if (Object.hasOwn(metadata, key)) metadata[key] = restoreMetadataEcho(metadata[key], previous[field], undefined, knownHeadings);
  }
  for (const field of ['examItems', 'sampleIdentifiers'] as const) {
    const key = DIRECT_ORIGINAL_WIRE_KEY_MAP[field];
    if (Array.isArray(metadata[key]) && metadata[key].length === previous[field]?.length) {
      metadata[key] = metadata[key].map((entry, index) => restoreMetadataEcho(entry, previous[field]?.[index], undefined, knownHeadings));
    }
  }
  if (Array.isArray(metadata.ts) && metadata.ts.length === previous.times.length) {
    metadata.ts = metadata.ts.map((entry, index) => restoreMetadataEcho(entry, previous.times[index], previous.times[index]));
  }
  return metadata;
}

function normalizeApiReviewReplacement(replacement: unknown, previousMetadata?: ReportMetadataCandidate | null): unknown {
  if (!isRecord(replacement) || !isRecord(replacement.va)) return replacement;
  const value = replacement.va;
  if (replacement.nt === 'candidate') return { ...replacement, va: normalizeApiReviewCandidate(value) };
  if (replacement.nt === 'page' && Array.isArray(value.nc)) {
    return { ...replacement, va: { ...value, nc: value.nc.map(normalizeApiReviewCandidate) } };
  }
  return replacement.nt === 'metadata' ? { ...replacement, va: restoreApiReviewMetadata(value, previousMetadata) } : replacement;
}

export function decodeDirectOriginalRepair(value: unknown, apiReply = false,
  previousMetadata?: ReportMetadataCandidate | null): DirectOriginalReadingRepair {
  if (isRecord(value) && isRecord(value.payload) && Object.hasOwn(value.payload, 'byTarget')) {
    const { sv, d, oh, byTarget } = value.payload;
    if (Object.keys(value.payload).length !== 4 || !isRecord(byTarget)) {
      fail('DIRECT_ORIGINAL_WIRE_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID');
    }
    return repairCodec.decode({ ...value, payload: { sv, d, oh,
      rs: Object.entries(byTarget).map(([ta, rp]) => ({ ta, ac: rp === null ? 'unchanged' : 'replace',
        rp: apiReply ? normalizeApiReviewReplacement(rp, previousMetadata) : rp })), smp: null, _p: [] } },
    apiReply ? 'direct_api' : 'fixed_targets');
  }
  return repairCodec.decode(value, apiReply ? 'direct_api' : undefined);
}

/** 已绑定的行段回执局部坏形时，单独保留仍可验证的候选决策。 */
export function decodePartialFixedPdfBandReview(value: unknown, request: { documentId: string; originalReadingHash: string;
  targets: readonly DirectOriginalRepairTarget[] }, allowedSourceKeys: ReadonlySet<string>,
  reading: DirectOriginalReadingResult) {
  if (!isRecord(value) || Object.keys(value).length !== 3 || value.wireVersion !== DIRECT_ORIGINAL_WIRE_VERSION
    || value.contract !== 'repair' || !isRecord(value.payload)) return;
  const { sv, d, oh, byTarget } = value.payload;
  if (Object.keys(value.payload).length !== 4 || sv !== 1 || d !== request.documentId || oh !== request.originalReadingHash
    || !isRecord(byTarget) || Object.keys(byTarget).length !== request.targets.length) return;
  const envelope = (decisions: JsonSchema) => ({ ...value, payload: { sv, d, oh, byTarget: decisions } });
  const readable = new Set(allowedSourceKeys);
  for (const target of request.targets) {
    if (!Object.hasOwn(byTarget, target.targetId)) return;
    const decision = byTarget[target.targetId];
    if (decision === null) continue;
    if (!isRecord(decision) || decision.nt !== target.nodeType) return;
    const field = fixedTargetIdentityField(decision.nt);
    if (field && (!isRecord(decision.va) || decision.va[field] !== target.targetId)) return;
    if (decision.nt === 'page' && isRecord(decision.va) && Array.isArray(decision.va.nx)) {
      for (const excerpt of decision.va.nx) {
        if (isRecord(excerpt) && typeof excerpt.k === 'string' && excerpt.ps === target.targetId) readable.add(excerpt.k);
      }
    }
  }
  // 局部恢复之前先检查未解码的证据键。坏形不豁免请求范围。
  const inScope = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.every(inScope);
    if (!isRecord(node)) return true;
    return Object.entries(node).every(([key, child]) => {
      if ((key === 's' || key === 'dss' || key === 'sourceSpanId' || key === 'duplicateSourceSpanId') && typeof child === 'string') {
        return readable.has(child);
      }
      return inScope(child);
    });
  };
  const discarded = new Set<string>();
  const repeatedRows = new Set<string>();
  let repeatedTimes: ReportMetadataCandidate['times'] = [];
  const decisions = { ...byTarget };
  const previousMetadata = reading.extraction.reportMetadata;
  for (const target of request.targets) {
    const id = target.targetId;
    try { decodeDirectOriginalRepair(envelope({ [id]: byTarget[id] }), true, previousMetadata); }
    catch (error) {
      if (directOriginalStructureFailureReason(error) === 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED') throw error;
      if ((target.nodeType !== 'metadata' && target.nodeType !== 'candidate') || !inScope(byTarget[id])) return;
      discarded.add(id);
      if (target.nodeType === 'metadata') repeatedTimes = repeatedPdfBandReviewTimes(byTarget[id], previousMetadata);
      if (target.nodeType === 'candidate' && repeatedPdfBandReviewRow(byTarget[id], id, reading)) repeatedRows.add(id);
      decisions[id] = target.nodeType === 'metadata' ? { nt: 'metadata', va: null } : null;
    }
  }
  if (!discarded.size) return;
  const repair = decodeDirectOriginalRepair(envelope(decisions), true, previousMetadata);
  return { repair, discarded, repeatedTimes, repeatedRows };
}

/** 缺少结果和行位置的同值回执只提供重复读数。是否属于同一原表行由本机另行核实。 */
function repeatedPdfBandReviewRow(decision: unknown, id: string, reading: DirectOriginalReadingResult): boolean {
  const initial = reading.extraction.candidates.find(candidate => candidate.localKey === id);
  if (initial?.value.kind !== 'numeric' || initial.sourceBinding?.structuredSlot?.kind !== 'table_cell'
    || !isRecord(decision) || !isRecord(decision.va)) return false;
  const candidate = decision.va;
  const binding = candidate.sb;
  if (!isRecord(binding) || Object.keys(binding).some(key => !['he', 'fe', 'ss', '_p'].includes(key))
    || !Array.isArray(binding.fe) || binding.fe.length || !isRecord(binding.ss)) return false;
  const slot = binding.ss;
  if (slot.v !== 1 || slot.ty !== 'table_cell' || slot.cmp !== null || slot.rpos != null || slot.cpos != null
    || Object.keys(slot).some(key => !['v', 'ty', 'cmp', 'ce', 'rwe', 'cle', 'axs', 'rpos', 'cpos', '_p'].includes(key))
    || ['rwe', 'cle', 'axs'].some(key => !Array.isArray(slot[key]) || (slot[key] as unknown[]).length !== 0)) return false;
  if (!Array.isArray(candidate.ev) || candidate.ev.length !== 1
    || !Array.isArray(binding.he) || binding.he.length !== 1 || !Array.isArray(slot.ce) || slot.ce.length !== 1) return false;
  // 用领域编码逐项对照回包中的候选字段，任何原值、语义或可选扩展变化都不能借初读来源恢复。
  const sample = encodeDirectOriginalRepair({ schemaVersion: 1, documentId: reading.documentId, originalReadingHash: '0'.repeat(64),
    results: [{ targetId: id, action: 'replace', replacement: { nodeType: 'candidate', value: initial } }] });
  const fields = (sample.payload.rs as Array<{ rp: { va: JsonSchema } }>)[0]!.rp.va;
  if (Object.keys(candidate).some(key => !Object.hasOwn(fields, key))
    || Object.entries(fields).some(([key, field]) => !['sb', 'ev', '_p'].includes(key)
      && stableHash(field ?? null) !== stableHash(candidate[key] ?? null))) return false;
  const originalContext = initial.sourceBinding.structuredSlot.contextEvidence;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const cite = (raw: unknown) => {
    if (!isRecord(raw) || Object.keys(raw).some(key => !['s', 'q', 'sr', 'db', '_p'].includes(key))
      || typeof raw.s !== 'string' || raw.sr != null && raw.sr !== 'primary' || raw.db != null
      || raw.q !== null && typeof raw.q !== 'string') return undefined;
    const source = sources.get(raw.s);
    if (!source || source.clarity !== 'clear' || source.pageSourceSpanId !== reading.pageReadings[0]?.sourceSpanId) return undefined;
    const quote = (raw.q ?? source.quote) as string;
    return hasUniqueDirectOriginalReference(source.quote, quote) ? { source, quote } : undefined;
  };
  const context = cite(slot.ce[0]);
  const heading = cite(binding.he[0]);
  const name = cite(candidate.ev[0]);
  return Boolean(context && heading?.source.role === 'heading' && name?.source.role === 'finding'
    && originalContext.length === 1 && originalContext[0]?.sourceSpanId === context.source.localKey
    && (originalContext[0].quote ?? context.source.quote) === context.quote
    && hasUniqueDirectOriginalReference(context.quote, heading.quote)
    && name.quote.normalize('NFC').trim() === initial.originalName.normalize('NFC').trim());
}

/** 只留下两遍一致且角色明确的时间，物理行和日期角色另由调用方验证。 */
function repeatedPdfBandReviewTimes(decision: unknown, previous: ReportMetadataCandidate | null | undefined) {
  if (!previous || !isRecord(decision) || !isRecord(decision.va) || !Array.isArray(decision.va.ts)) return [];
  const times: ReportMetadataCandidate['times'] = [];
  for (const time of decision.va.ts) {
    if (!isRecord(time) || time.nt !== 'candidate' || Object.keys(time).length !== 4) continue;
    const wrapped = metadataEchoCandidate.safeParse(time.va);
    if (!wrapped.success || wrapped.data.dt !== wrapped.data.va.rt) continue;
    const wireRefs = normalizePresenceMarks(metadataEvidenceWire, wrapped.data.ev, true);
    if (!matchesNode(metadataEvidenceWire, wireRefs, true)) continue;
    const candidate = reportMetadataCandidateSchema.shape.times.element.safeParse({ value: wrapped.data.va.rt,
      precision: time.pr, role: time.ro, evidence: transformNode(metadataEvidenceWire, wireRefs, false) });
    if (!candidate.success) continue;
    const echoed = candidate.data;
    const matches = previous.times.filter(initial => initial.value === echoed.value && initial.precision === echoed.precision
      && initial.role === echoed.role && initial.evidence.length === echoed.evidence.length
      && initial.evidence.every((ref, index) => {
        const reviewed = echoed.evidence[index]!;
        return ref.sourceSpanId === reviewed.sourceSpanId && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
          && reviewed.sourceRole !== 'duplicate_source' && reviewed.duplicateBasis == null
          && (ref.quote === reviewed.quote || ref.quote === null || reviewed.quote === null);
      }));
    if (matches.length === 1) times.push(echoed);
  }
  return times;
}

/** 直连原件回包保留原始回执；此处只把可唯一确定的短键传输表示恢复为原协议。 */
export function normalizeDirectOriginalApiReply(value: unknown): unknown {
  if (!isRecord(value) || value.wireVersion !== DIRECT_ORIGINAL_WIRE_VERSION) return value;
  try {
    if (value.contract === 'reading') return readingCodec.encode(readingCodec.decode(value, 'direct_api'));
    if (value.contract === 'repair') return repairCodec.encode(decodeDirectOriginalRepair(value, true));
  } catch (error) {
    if (!(error instanceof DirectOriginalWireError)) throw error;
    return value;
  }
  return value;
}

function normalizeEmptyMetadataFields(metadata: JsonSchema, format: 'full' | 'short'): JsonSchema {
  const normalized = { ...metadata };
  const valueKey = format === 'short' ? 'va' : 'value';
  const evidenceKey = format === 'short' ? 'ev' : 'evidence';
  const empty = (value: unknown) => value === undefined || Array.isArray(value) && !value.length;
  for (const name of metadataTextKeys) {
    const key = format === 'short' ? DIRECT_ORIGINAL_WIRE_KEY_MAP[name] : name;
    const field = metadata[key];
    if (isRecord(field) && (field[valueKey] === null || field[valueKey] === '')
      && Object.keys(field).every(item => [valueKey, evidenceKey, presenceKey].includes(item))
      && empty(field[evidenceKey]) && empty(field[presenceKey])) normalized[key] = null;
  }
  return normalized;
}

const metadataTime = reportMetadataCandidateSchema.shape.times.element.shape;
const emptyApiTimeSchema = z.strictObject({
  value: z.union([z.literal(''), z.null()]), precision: metadataTime.precision, role: metadataTime.role,
  evidence: z.array(z.never()).length(0)
});

function normalizeApiInitialMetadata(reading: unknown): unknown {
  if (!isRecord(reading) || !isRecord(reading.extraction) || !isRecord(reading.extraction.reportMetadata)) return reading;
  const extraction = reading.extraction;
  const metadata = normalizeEmptyMetadataFields(reading.extraction.reportMetadata, 'full');
  if (Array.isArray(metadata.times)) {
    // 只统一模型已返回的单个日历日，保留日期角色、原引用和主要日期选择。
    metadata.times = metadata.times.map(time => {
      if (!isRecord(time) || time.precision !== 'day' || typeof time.value !== 'string') return time;
      const value = normalizeCalendarDate(time.value);
      return value === null || value === time.value ? time : { ...time, value };
    });
  }
  if (Array.isArray(metadata.examItems)) {
    // 初读只提供了报告级检查名称时，交给 P03 补真实原页引用。已引用的项目及所有实际结果原样保留。
    metadata.examItems = metadata.examItems.filter(item => !isRecord(item) || Object.keys(item).length !== 2
      || typeof item.value !== 'string' || !Array.isArray(item.evidence) || item.evidence.length > 0);
  }
  // 空日期、无引用且没有任何候选日期时，回包没有形成待接纳的时间。保留非空时间和既有索引的核对。
  if ((metadata.primaryClinicalTimeIndex === null || metadata.primaryClinicalTimeIndex === undefined)
    && Array.isArray(metadata.times) && metadata.times.length
    && metadata.times.every(time => emptyApiTimeSchema.safeParse(time).success)
    && Array.isArray(extraction.candidates)
    && extraction.candidates.every(candidate => isRecord(candidate) && candidate.clinicalDate === null)) {
    metadata.times = [];
  }
  return { ...reading, extraction: { ...extraction, reportMetadata: metadata } };
}

/** 参考说明仍是非结果原文。保持引文和清晰度，不能用它替代结果引用。 */
function normalizeApiInitialReferenceExcerpts(reading: JsonSchema): JsonSchema {
  if (!Array.isArray(reading.sourceExcerpts)) return reading;
  return { ...reading, sourceExcerpts: reading.sourceExcerpts.map(source => isRecord(source) && source.role === 'reference'
    ? { ...source, role: 'context' } : source) };
}

/** 直连回包偶尔把引文分量的 narrative 枚举用作结果类型。仅纯文本原样映射到 text。 */
function normalizeApiNarrativeValues(reading: JsonSchema): JsonSchema {
  const extraction = reading.extraction;
  if (!isRecord(extraction) || !Array.isArray(extraction.candidates)) return reading;
  const candidates = extraction.candidates.map((candidate: unknown) => {
    if (!isRecord(candidate) || !isRecord(candidate.value)) return candidate;
    const value = candidate.value;
    if (value.kind !== 'narrative' || typeof value.rawText !== 'string' || !value.rawText.trim()
      || Object.keys(value).length !== 2) return candidate;
    return { ...candidate, value: { ...value, kind: 'text' } };
  });
  return { ...reading, extraction: { ...extraction, candidates } };
}

function normalizeApiInitialBindings(reading: JsonSchema): JsonSchema {
  const extraction = reading.extraction;
  if (!isRecord(extraction) || !Array.isArray(extraction.candidates) || !Array.isArray(reading.sourceExcerpts)
    || !Array.isArray(reading.pageReadings)) return reading;
  const excerpts = new Map(reading.sourceExcerpts.filter(isRecord).map(source => [source.localKey, source]));
  const inventory = reading.pageReadings.filter(isRecord).flatMap(page =>
    Array.isArray(page.resultInventory) ? page.resultInventory.filter(isRecord) : []);
  const metadataRows = new Set<JsonSchema>();
  const candidates = extraction.candidates.flatMap((candidate: unknown) => {
    if (!isRecord(candidate) || !isRecord(candidate.sourceBinding) || candidate.sourceBinding.structuredSlot !== null) return [candidate];
    const { structuredSlot: _empty, ...sourceBinding } = candidate.sourceBinding;
    const { value, evidence } = candidate;
    // 空槽位没有行列依据。非空对象依然按完整的出处契约校验。
    const normalized = { ...candidate, sourceBinding };
    if (candidate.originalName !== '登记流水号' || !isRecord(value) || value.kind !== 'text'
      || typeof value.rawText !== 'string' || !/^\d{4,32}$/u.test(value.rawText)) return [normalized];
    const ref = Array.isArray(evidence) && evidence.length === 1 && isRecord(evidence[0]) ? evidence[0] : null;
    const identity = ref && excerpts.get(ref.sourceSpanId);
    const ownInventory = inventory.filter(entry => Array.isArray(entry.candidateKeys) && entry.candidateKeys.includes(candidate.localKey));
    const entry = ownInventory[0];
    const listed = entry && excerpts.get(entry.sourceSpanId);
    if (identity?.role === 'identity' && identity.clarity === 'clear' && typeof identity.quote === 'string'
      && identity.quote.normalize('NFKC').replace(/\s/gu, '') === `登记流水号:${value.rawText}`
      && Array.isArray(sourceBinding.findingEvidence) && !sourceBinding.findingEvidence.length
      && ['standardNameCandidate', 'unitRaw', 'referenceRangeRaw', 'reportedAbnormalFlag', 'specimen', 'method', 'bodySite', 'clinicalDate']
        .every(field => candidate[field] === null)
      && ownInventory.length === 1 && entry && entry.classification === undefined
      && Array.isArray(entry.candidateKeys) && entry.candidateKeys.length === 1
      && (listed === identity || listed?.role === 'date' && listed.pageSourceSpanId === identity.pageSourceSpanId && listed.clarity === 'clear')) {
      // 身份摘录保留，明确的登记流水号及其单独清单项不进入检查结果。
      metadataRows.add(entry);
      return [];
    }
    return [normalized];
  });
  const pageReadings = reading.pageReadings.map(page => isRecord(page) && Array.isArray(page.resultInventory)
    ? { ...page, resultInventory: page.resultInventory.filter(entry => !metadataRows.has(entry)) } : page);
  return { ...reading, pageReadings, extraction: { ...extraction, candidates } };
}

/** 空引文可表示引用整段。只有同页唯一、清晰且角色有效的摘录才能展开为原句。 */
function normalizeApiInitialConditions(reading: JsonSchema): JsonSchema {
  const extraction = reading.extraction;
  if (!isRecord(extraction) || !Array.isArray(extraction.candidates) || !Array.isArray(reading.sourceExcerpts)
    || !Array.isArray(reading.pageReadings)) return reading;
  const pages = new Set(reading.pageReadings.filter(isRecord).map(page => page.sourceSpanId));
  const excerpts = new Map<unknown, JsonSchema | null>();
  for (const source of reading.sourceExcerpts.filter(isRecord)) {
    excerpts.set(source.localKey, excerpts.has(source.localKey) ? null : source);
  }
  const candidates = extraction.candidates.map((candidate: unknown) => {
    if (!isRecord(candidate) || !isRecord(candidate.clinicalContext) || !Array.isArray(candidate.clinicalContext.conditions)
      || !isRecord(candidate.sourceBinding) || !Array.isArray(candidate.sourceBinding.findingEvidence)) return candidate;
    const citedPages = new Set(candidate.sourceBinding.findingEvidence.filter(isRecord)
      .map(ref => pages.has(ref.sourceSpanId) ? ref.sourceSpanId : excerpts.get(ref.sourceSpanId)?.pageSourceSpanId));
    if (citedPages.size !== 1) return candidate;
    const conditions = candidate.clinicalContext.conditions.map((condition: unknown) => {
      if (!isRecord(condition) || condition.quote !== null || Object.keys(condition).length !== 2) return condition;
      const source = excerpts.get(condition.sourceSpanId);
      if (!source || !pages.has(source.pageSourceSpanId) || !citedPages.has(source.pageSourceSpanId)
        || source.clarity !== 'clear' || typeof source.role !== 'string' || !isDirectOriginalConditionSourceRole(source.role)
        || typeof source.quote !== 'string' || !source.quote.trim() || source.quote.length > 2_000) return condition;
      return { ...condition, quote: source.quote };
    });
    return { ...candidate, clinicalContext: { ...candidate.clinicalContext, conditions } };
  });
  return { ...reading, extraction: { ...extraction, candidates } };
}

function normalizeApiInventoryClassification(reading: unknown): unknown {
  if (!isRecord(reading) || !Array.isArray(reading.pageReadings) || !Array.isArray(reading.sourceExcerpts)) return reading;
  const excerpts = new Map<string, JsonSchema>();
  for (const excerpt of reading.sourceExcerpts) if (isRecord(excerpt) && typeof excerpt.localKey === 'string') {
    excerpts.set(excerpt.localKey, excerpt);
  }
  const pageReadings = reading.pageReadings.map((page: unknown) => {
    if (!isRecord(page) || !Array.isArray(page.resultInventory)) return page;
    return { ...page, resultInventory: page.resultInventory.map((entry: unknown) => {
      if (!isRecord(entry) || !isRecord(entry.classification) || typeof entry.sourceSpanId !== 'string'
        || !Array.isArray(entry.candidateKeys) || !entry.candidateKeys.length) return entry;
      const { disposition, duplicateSourceSpanId, evidence } = entry.classification;
      if (Object.keys(entry.classification).length !== 3 || (disposition !== 'results' && disposition !== null)
        || duplicateSourceSpanId !== null || !Array.isArray(evidence)) return entry;
      const source = excerpts.get(entry.sourceSpanId);
      if (!source || source.pageSourceSpanId !== page.sourceSpanId || source.clarity !== 'clear'
        || (source.role !== 'finding' && source.role !== 'instruction') || typeof source.quote !== 'string') return entry;
      const quote = source.quote;
      const repeatsOwnQuote = evidence.every(ref => {
        if (!isRecord(ref) || Object.keys(ref).length !== 2 || ref.sourceSpanId !== entry.sourceSpanId
          || typeof ref.quote !== 'string' || !ref.quote.trim()) return false;
        const index = quote.indexOf(ref.quote);
        return index >= 0 && quote.indexOf(ref.quote, index + 1) === -1;
      });
      if (!repeatsOwnQuote) return entry;
      // 一般结果靠清单和候选关联证明。重复一遍同条原句的占位分类没有额外信息。
      const { classification: _classification, ...result } = entry;
      return result;
    }) };
  });
  return { ...reading, pageReadings };
}

const fixedTargetIdentityField = (type: unknown): 'k' | 's' | undefined =>
  type === 'candidate' || type === 'excerpt' ? 'k' : type === 'page' ? 's' : undefined;

function omitFixedTargetIdentity(value: unknown): unknown {
  if (!isRecord(value)) return value;
  for (const union of ['anyOf', 'oneOf']) {
    if (Array.isArray(value[union])) return { ...value, [union]: value[union].map(omitFixedTargetIdentity) };
  }
  const properties = value.properties;
  if (!isRecord(properties) || !isRecord(properties.nt)) return value;
  const field = fixedTargetIdentityField(properties.nt.const);
  const node = properties.va;
  if (!field || !isRecord(node) || !isRecord(node.properties) || !Array.isArray(node.required)) return value;
  const { [field]: _id, ...fields } = node.properties;
  return { ...value, properties: { ...properties, va: { ...node, properties: fields,
    required: node.required.filter(key => key !== field) } } };
}

function restoreFixedTargetIdentity(value: JsonSchema, requestedTargets: JsonSchema): JsonSchema | undefined {
  const entries: Array<[string, unknown]> = [];
  for (const [id, item] of Object.entries(value)) {
    if (!Object.hasOwn(requestedTargets, id)) return undefined;
    const target = requestedTargets[id];
    const targetRef = isRecord(target) ? target.$ref : undefined;
    if (item !== null && typeof targetRef === 'string' && targetRef.startsWith(`#/definitions/${reviewDecisionDefinition}_`)
      && (!isRecord(item) || typeof item.nt !== 'string' || targetRef !== `#/definitions/${typedDecisionDefinition(item.nt)}`)) return undefined;
    const field = isRecord(item) ? fixedTargetIdentityField(item.nt) : undefined;
    if (field && isRecord(item) && isRecord(item.va)) {
      if (Object.hasOwn(item.va, field) && item.va[field] !== id) return undefined;
      entries.push([id, { ...item, va: { ...item.va, [field]: id } }]);
    } else entries.push([id, item]);
  }
  return Object.fromEntries(entries);
}

const imageResultSectionsGuide = '读取原页图像时，按真实标题分别盘点独立的“所见”和“提示／印象／结论”等段。'
  + '完整清晰的段用各自的 heading 标题摘录及 finding 结果原文。'
  + '仍被遮挡或读不全的结果段只摘录可见标题或原句，标为 uncertain 的 finding。不要用相邻段或旧目录补全遮挡文字。';

/** 直连 HTTP 回包绑定本次实际请求，模型只填写观察和复核内容。 */
export function bindDirectOriginalApiRequest(prompt: string, schema: JsonSchema, readingDocumentId?: string, bindFixedTargets = false): {
  prompt: string; outputSchema: JsonSchema; useNativeOutputSchema?: true; restore: (value: unknown) => unknown;
} {
  const fields = schema.properties;
  const fallback = { prompt, outputSchema: schema, restore: normalizeDirectOriginalApiReply };
  if (!isRecord(fields) || !isRecord(fields.contract) || !isRecord(fields.payload)) return fallback;
  const payloadFields = fields.payload.properties;
  if (!isRecord(payloadFields)) return fallback;
  const omit = (object: JsonSchema, keys: readonly string[]): JsonSchema => ({
    ...object, properties: Object.fromEntries(Object.entries(object.properties as JsonSchema).filter(([key]) => !keys.includes(key))),
    required: (object.required as string[]).filter(key => !keys.includes(key))
  });
  if (fields.contract.const === 'reading' && readingDocumentId && isRecord(payloadFields.ex)) {
    const deferred = prompt.startsWith(`# DIRECT_ORIGINAL_P01\n${DIRECT_ORIGINAL_SCOPED_P01_FORMAT_RECOVERY}\n`);
    const outputSchema = omit(directApiReadingSchema, ['documentId']);
    const outputFields = outputSchema.properties as JsonSchema;
    const pageReadings = outputFields.pageReadings as JsonSchema;
    // 清单引用真实候选、摘录及分类证据。先让这些对象存在，再为原页列出引用。
    const properties = {
      schemaVersion: outputFields.schemaVersion,
      extraction: omit(outputFields.extraction as JsonSchema, ['documentId']),
      sourceExcerpts: outputFields.sourceExcerpts,
      pageReadings: deferred ? { ...pageReadings, items: omit(pageReadings.items as JsonSchema, ['resultInventory']) } : pageReadings
    };
    return {
      prompt: prompt.replace(DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE,
        '按 JSON Schema 使用完整字段名。先逐行阅读原页，再用一个紧凑 JSON 对象依次输出 schemaVersion、extraction、sourceExcerpts、pageReadings。省略缺省的可选字段。')
        .replace('本轮wire envelope的contract必须是reading。上文领域字段名只解释语义，实际payload只使用固定短键；完整原件输入中的字段名不改。', '')
        + '\n\n文档 ID 由应用从本次原件请求绑定，省略 documentId。每个确定结果的 value.rawText 保留原结果字符串。'
        + (deferred ? '' : '最后按原页重新盘点 resultInventory。sourceSpanId 必须是已输出的本页真实摘录，candidateKeys 只能引用已输出的候选。'
          + '普通结果清单项已有相同 sourceSpanId 时，把对应候选放在该项的 candidateKeys 中。不要按序列续造编号、重复清单项或引用尚未输出的对象。'
          + '只有具备真实分类证据的项目才填写 classification。')
        + '表格先在 sourceExcerpts 登记含列头与实际行的连续原文，再让各候选用该摘录编号引用实际行列。原页编号只用于页面节点。'
        + '\n' + imageResultSectionsGuide + '存在未读全的结果段时，页面 status 为 partial。'
        + (deferred ? '本轮仍省略清单字段，P03 再按原页复核清单。' : '该段列入 resultInventory，candidateKeys 留空。'),
      outputSchema: { ...outputSchema, properties, required: Object.keys(properties) }, useNativeOutputSchema: true,
      restore: (value) => {
        if (!isRecord(value) || !isRecord(value.extraction)
          || Object.hasOwn(value, 'documentId') && value.documentId !== readingDocumentId
          || Object.hasOwn(value.extraction, 'documentId') && value.extraction.documentId !== readingDocumentId) return normalizeDirectOriginalApiReply(value);
        const withIdentity = { ...value, documentId: readingDocumentId,
          extraction: { ...value.extraction, documentId: readingDocumentId } };
        const normalized = normalizeApiInitialBindings(normalizeApiNarrativeValues(normalizeApiInitialReferenceExcerpts(withIdentity)));
        const bound = normalizeApiInventoryClassification(normalizeApiInitialMetadata(normalizeApiInitialConditions(normalized)));
        const exact = directOriginalReadingResultSchema.safeParse(bound);
        const checked = exact.success ? exact : directOriginalReadingResultSchema.safeParse(restoreCodexOptionalFields(bound, outputSchema));
        return checked.success ? readingCodec.encode(checked.data) : value;
      }
    };
  }
  const documentId = isRecord(payloadFields.d) ? payloadFields.d.const : undefined;
  const readingHash = isRecord(payloadFields.oh) ? payloadFields.oh.const : undefined;
  if (fields.contract.const !== 'repair' || typeof documentId !== 'string' || typeof readingHash !== 'string'
    || !isRecord(payloadFields.byTarget)) return fallback;
  const projectedPayload = omit(fields.payload, ['d', 'oh']);
  const byTarget = payloadFields.byTarget;
  const targetSchemas = bindFixedTargets && isRecord(byTarget.properties) ? byTarget.properties : undefined;
  const definitions = isRecord(schema.definitions) ? schema.definitions : {};
  const boundTargets = targetSchemas ? { ...byTarget, properties: Object.fromEntries(Object.entries(targetSchemas)
    .map(([id, choice]) => [id, omitFixedTargetIdentity(choice)])) } : byTarget;
  const boundDefinitions = targetSchemas ? Object.fromEntries(Object.entries(definitions).map(([name, definition]) =>
    [name, name === reviewDecisionDefinition || name.startsWith(`${reviewDecisionDefinition}_`)
      ? omitFixedTargetIdentity(definition) : definition])) : definitions;
  const outputSchema = { ...schema,
    ...(targetSchemas ? { definitions: boundDefinitions } : {}),
    properties: { ...fields, payload: { ...projectedPayload,
      properties: { ...projectedPayload.properties as JsonSchema, byTarget: boundTargets } } } };
  const boundPrompt = targetSchemas && prompt.includes(DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE)
    ? prompt.replace(DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE, '')
      .replace('对每个授权目标返回typed replace/unchanged；正确内容原样保留，明确错漏在本轮更正。',
        '逐个核对授权目标。正确内容原样保留，明确错漏在本轮更正。')
      .replace('每个targetId必须且只能有一个结果，documentId、originalReadingHash和目标类型保持绑定。action=unchanged时replacement=null；replace时replacement={nodeType,value}。',
        '每个列出的目标键必须且只能出现在 byTarget 一次。无改动返回 null，有改动返回 {nt,va}。')
      .replace(/^已有记录对照是只读资料。[^\n]*\n/mu, '')
      .replace(/^本次没有旧版本映射授权，省略 sourceMappings。/mu, '') : prompt;
  return {
    prompt: boundPrompt.replace('documentId和originalReadingHash必须原样返回。', '')
      + '\n\n直连回包的文档 ID 和初读哈希由应用从本次复核请求绑定。payload 只返回 sv 和 byTarget，目标键逐字保留。'
      + (targetSchemas ? '\n替换已有候选和摘录时省略 va.k，替换页面时省略 va.s，由应用使用外层目标键。'
        + '核对后内容相同的键一律写 null。只在原页明确支持更正时给出更正对象。清单内容和状态都相同时，页面键也写 null。'
        + '不输出 rs、smp、payload._p 或额外目标。整组补漏只可放入对应页面的 va。'
        + '新增内容及证据引用仍填写自身的真实编号。已有候选的改动填它自己的目标，不能再次作为 newCandidates 新增。'
        + '证据数组每一项都用对象，例如 {"s":"e_1","q":null,"sr":null,"db":null,"_p":[]}。s 填目录或本页新增摘录的真实键。输入的目录下标及压缩数组不可用于回包。'
        + '数值的 va.rt 必须包含原结果的数字和原比较符，单位单独放 u；只更正引用时保留已确认的原结果。'
        + '↑、↓ 是印刷异常标志，放 af。只有结果数字旁印着 <、>、≤、≥ 或 = 才使用对应比较。va.rt 不写 eq、gte 等协议枚举。'
        + '表格须有包含真实列头与完整结果行的连续上下文，列引用指向该上下文中的实际列名。'
        + '\n' + imageResultSectionsGuide + '存在未读全的结果段时，页面 va.st 为 partial，对应清单项的 cks 留空。'
        + '复核为 null 时，原来的缺口继续保留。' : ''),
    outputSchema,
    ...(targetSchemas ? { useNativeOutputSchema: true as const } : {}),
    restore: (value) => {
      if (!isRecord(value) || value.contract !== 'repair' || !isRecord(value.payload) || !isRecord(value.payload.byTarget)
        || Object.hasOwn(value.payload, 'd') && value.payload.d !== documentId
        || Object.hasOwn(value.payload, 'oh') && value.payload.oh !== readingHash) return normalizeDirectOriginalApiReply(value);
      const restored = targetSchemas ? restoreFixedTargetIdentity(value.payload.byTarget, targetSchemas) : value.payload.byTarget;
      if (!restored) return value;
      return normalizeDirectOriginalApiReply({ ...value, payload: { ...value.payload, d: documentId, oh: readingHash, byTarget: restored } });
    }
  };
}
