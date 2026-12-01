import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { directOriginalReadingResultSchema, directOriginalReadingRepairSchema,
  type DirectOriginalReadingResult, type DirectOriginalReadingRepair, type ObservationCandidate,
  type ReportMetadataCandidate } from '@contracts';
import { stableHash } from '@core';
import { decodeDirectOriginalReading, decodeDirectOriginalRepair, decodePartialFixedPdfBandReview, encodeDirectOriginalReading,
  encodeDirectOriginalRepair, directOriginalReadingWireSchema, directOriginalRepairWireSchema,
  DIRECT_ORIGINAL_WIRE_KEY_MAP, DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE, DIRECT_ORIGINAL_WIRE_VERSION,
  bindDirectOriginalApiRequest, directOriginalFixedReviewWire, DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE, DIRECT_ORIGINAL_SCOPED_P01_FORMAT_RECOVERY,
  compactFixedReviewItemSchemas, directOriginalStructureFailureReason, type DirectOriginalWireEnvelope } from './direct-original-wire.js';
import { restoreCodexOptionalFields, toCodexOutputSchema } from './structured-output-schema.js';
import { prepareDirectApiRequest } from './ai-providers/structured-review-request.js';
import { buildDirectOriginalRepairPrompt } from './prompts/direct-original.js';

type JsonObject = Record<string, unknown>;
const pageKey = (index: number) => `synthetic-page-${index + 1}`;
const ref = (sourceSpanId: string, quote: string | null = null) => ({ sourceSpanId, quote });

describe('固定原页复核的共用数组项', () => {
  it('只少发送重复定义，展开后逐字等于原授权 schema', () => {
    const page = pageKey(0);
    const schema = directOriginalFixedReviewWire({ documentId: 'synthetic-doc', originalReadingHash: 'a'.repeat(64),
      targets: [{ targetId: 'subject', nodeType: 'subject' }, { targetId: 'metadata', nodeType: 'metadata' },
        { targetId: page, nodeType: 'page' }, { targetId: 'e_a', nodeType: 'excerpt' }, { targetId: 'c_a', nodeType: 'candidate' }],
      allowedPageSourceSpanIds: [page] });
    const compact = compactFixedReviewItemSchemas(schema);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(schema).length);
    const wire = (make: JsonObject) => prepareDirectApiRequest('openai_compatible',
      { prompt: '# DIRECT_ORIGINAL_P03\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE, outputSchema: make });
    const ordinary = wire(schema);
    const proposed = wire(compact);
    expect(proposed.prompt).toBe(ordinary.prompt);
    const definitions = proposed.outputSchema.definitions as JsonObject;
    const shared = Object.keys(definitions).filter(id => /^directOriginalReviewItem\d+$/u.test(id));
    expect(shared.length).toBeGreaterThan(0);
    const expand = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(expand);
      if (!value || typeof value !== 'object') return value;
      const node = value as JsonObject;
      const id = typeof node.$ref === 'string' ? node.$ref.split('/').at(-1) : undefined;
      if (id && shared.includes(id)) return expand(definitions[id]);
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, expand(child)]));
    };
    const compactRoot = { ...proposed.outputSchema, definitions: Object.fromEntries(Object.entries(definitions)
      .filter(([id]) => !shared.includes(id))) };
    expect(JSON.stringify(expand(compactRoot))).toBe(JSON.stringify(ordinary.outputSchema));
    const malformed = { wireVersion: DIRECT_ORIGINAL_WIRE_VERSION, contract: 'repair',
      payload: { sv: 1, byTarget: { unauthorized: null } } };
    expect(proposed.restore(malformed)).toEqual(ordinary.restore(malformed));
  });
});

function metadata(): ReportMetadataCandidate {
  const field = (value: string) => ({ value, evidence: [ref('e_meta', '合成标题与来源编号')] });
  return {
    reportKind: field('合成报告'), title: field('仅供测试的完整原件'), organization: null,
    campus: field('合成来源地点'), department: null, reportNumber: field('synthetic-source-id'),
    encounterIdentifier: null, sampleIdentifiers: [], examItems: [field('合成项目')], primaryClinicalTimeIndex: null,
    times: [
      { value: '2026-02-03', precision: 'day', role: 'examined', evidence: [ref('e_date')] },
      { value: '2026-02-04', precision: 'day', role: 'report_issued', evidence: [ref('e_date')] },
      { value: '2025-01', precision: 'month', role: 'history_quoted', evidence: [ref('e_date')] },
      { value: '2024', precision: 'year', role: 'unknown', evidence: [ref('e_date')] },
      { value: '2026-02-03', precision: 'day', role: 'sampled', evidence: [ref('e_date')] },
      { value: '2026-02-03', precision: 'day', role: 'encounter', evidence: [ref('e_date')] }
    ]
  };
}

function candidate(index: number): ObservationCandidate {
  const finding = ref(`e_${index}`, null);
  const value: ObservationCandidate['value'] = index % 4 === 0
    ? { kind: 'numeric', rawText: '<2.50E＋02', decimal: '250', comparator: 'lt' }
    : index % 4 === 1 ? { kind: 'qualitative', rawText: '阴性（原文）', category: null }
      : index % 4 === 2 ? { kind: 'text', rawText: '原句保留\n左侧和右侧描述不同；不是一项新的诊断。' }
        : { kind: 'unknown', rawText: null, reason: 'original_blank' };
  return {
    localKey: `c_${index}`, originalName: `合成项目 ${index + 1}`, standardNameCandidate: null, value,
    unitRaw: 'U/mL', referenceRangeRaw: '0–300（合成范围）', reportedAbnormalFlag: 'unknown',
    specimen: null, method: '合成检查方法', bodySite: '左侧', clinicalDate: index % 2 === 0 ? '2026-02-03' : null,
    evidence: [finding, { ...ref('e_duplicate', '保留第二处来源'), sourceRole: 'duplicate_source', duplicateBasis: 'report_structure' }],
    ...(index % 4 === 1 ? { clinicalContext: null }
      : index % 4 === 2 ? { clinicalContext: { version: 1 as const, status: 'complete' as const, conditions: [] } }
        : index % 4 === 3 ? { clinicalContext: { version: 1 as const, status: 'complete' as const,
          conditions: [{ sourceSpanId: 'e_condition', quote: '检查条件：未散瞳；监测区间另有明示。' }] } } : {}),
    ...(index % 3 === 0 ? { sourceBinding: { headingEvidence: [ref('e_heading', '合成栏目')], findingEvidence: [finding] } } : {}),
    issues: index % 5 === 0 ? [{ code: 'synthetic_issue', message: '原句包含 sourceSpanId 与 clinicalDate，内容不能被短键替换。' }] : []
  };
}

/** 纯合成 32 页，原句只用于表示往返；不连接 SQLite、OCR、模型或原件。 */
function reading(pages = 32, count = 16): DirectOriginalReadingResult {
  const pageIds = Array.from({ length: pages }, (_, index) => pageKey(index));
  const sourceExcerpts: DirectOriginalReadingResult['sourceExcerpts'] = Array.from({ length: count }, (_, index) => ({
    localKey: `e_${index}`, pageSourceSpanId: pageIds[index % pages]!,
    quote: `合成项目 ${index + 1} 原句：值、比较符、否定、左右侧均保留。\n这是一段用于来源定位的合成正文。`,
    role: index % 4 === 3 ? 'instruction' : 'finding', clarity: index % 7 === 0 ? 'uncertain' : 'clear'
  }));
  sourceExcerpts.push(
    { localKey: 'e_meta', pageSourceSpanId: pageIds[0]!, quote: '合成标题与来源编号', role: 'heading', clarity: 'clear' },
    { localKey: 'e_date', pageSourceSpanId: pageIds[0]!, quote: '合成日期原句：本次、签发、历史列分开保留。', role: 'date', clarity: 'clear' },
    { localKey: 'e_condition', pageSourceSpanId: pageIds[0]!, quote: '检查条件：未散瞳；监测区间另有明示。', role: 'context', clarity: 'clear' },
    { localKey: 'e_duplicate', pageSourceSpanId: pageIds.at(-1)!, quote: '保留第二处来源', role: 'finding', clarity: 'clear' },
    { localKey: 'e_heading', pageSourceSpanId: pageIds[0]!, quote: '合成栏目', role: 'heading', clarity: 'clear' },
    { localKey: 'e_identity', pageSourceSpanId: pageIds[0]!, quote: '仅供测试的合成受检者', role: 'identity', clarity: 'clear' });
  return {
    schemaVersion: 1, documentId: 'synthetic-whole-document',
    pageReadings: pageIds.map((sourceSpanId, index) => ({ sourceSpanId,
      status: (['read', 'partial', 'unreadable', 'no_medical_content'] as const)[index % 4]! })),
    sourceExcerpts,
    extraction: { schemaVersion: 1, documentId: 'synthetic-whole-document',
      subject: { reportedName: '合成受检者', evidence: [ref('e_identity')], confidence: 'explicit' },
      reportMetadata: metadata(), coveredSourceSpanIds: pageIds, candidates: Array.from({ length: count }, (_, index) => candidate(index)) }
  };
}

function repair(original: DirectOriginalReadingResult): DirectOriginalReadingRepair {
  return {
    schemaVersion: 1, documentId: original.documentId,
    originalReadingHash: stableHash(directOriginalReadingResultSchema.parse(original)),
    results: [
      { targetId: 'c_0', action: 'replace', replacement: { nodeType: 'candidate', value: candidate(0) } },
      { targetId: 'e_0', action: 'replace', replacement: { nodeType: 'excerpt', value: original.sourceExcerpts[0]! } },
      { targetId: 'metadata', action: 'replace', replacement: { nodeType: 'metadata', value: metadata() } },
      { targetId: 'subject', action: 'replace', replacement: { nodeType: 'subject', value: original.extraction.subject } },
      { targetId: pageKey(0), action: 'replace', replacement: { nodeType: 'page', value: {
        sourceSpanId: pageKey(0), status: 'partial', newExcerpts: [], newCandidates: []
      } } },
      { targetId: 'c_1', action: 'unchanged', replacement: null }
    ]
  };
}

function payloadExtraction(wire: DirectOriginalWireEnvelope): JsonObject { return wire.payload.ex as JsonObject; }
function wireCandidate(wire: DirectOriginalWireEnvelope, index = 0): JsonObject {
  return (payloadExtraction(wire).cs as JsonObject[])[index]!;
}
function wireMetadata(wire: DirectOriginalWireEnvelope): JsonObject { return payloadExtraction(wire).md as JsonObject; }
function runtimeBoundary(wire: DirectOriginalWireEnvelope, schema: JsonObject): unknown {
  // 与 runtime 相同：先适配 strict schema，再从 JSON 回执按原 wire schema 恢复 optional。
  const adapted = toCodexOutputSchema(schema);
  expect(adapted.required).toEqual(['wireVersion', 'contract', 'payload']);
  const received: unknown = JSON.parse(JSON.stringify(wire));
  const restored = restoreCodexOptionalFields(received, schema);
  expect(restored).toEqual(wire);
  return restored;
}

function assertAllWireObjectsRequired(schema: JsonObject) {
  if (schema.type === 'object') {
    const properties = schema.properties as JsonObject;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(Object.keys(properties));
    Object.values(properties).forEach((field) => assertAllWireObjectsRequired(field as JsonObject));
  }
  if (schema.type === 'array') {
    expect(Array.isArray(schema.items)).toBe(false);
    assertAllWireObjectsRequired(schema.items as JsonObject);
  }
  for (const keyword of ['oneOf', 'anyOf']) {
    if (Array.isArray(schema[keyword])) (schema[keyword] as JsonObject[]).forEach(assertAllWireObjectsRequired);
  }
}

describe('direct original lossless wire codec', () => {
  it('直连 P01 由应用绑定文档 ID，保留完整结果和独立页清单', () => {
    const original = reading(1, 1);
    original.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'e_0', candidateKeys: ['c_0'] }];
    const { documentId, extraction, ...payload } = original;
    const { documentId: _nested, ...facts } = extraction;
    const direct = bindDirectOriginalApiRequest(DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE, directOriginalReadingWireSchema, documentId);
    expect(direct.outputSchema.properties).not.toHaveProperty('documentId');
    expect(Object.keys(direct.outputSchema.properties as JsonObject))
      .toEqual(['schemaVersion', 'extraction', 'sourceExcerpts', 'pageReadings']);
    expect(direct.prompt).toContain('candidateKeys 只能引用已输出的候选');
    expect(direct.prompt).toContain('分别盘点独立的“所见”和“提示／印象／结论”');
    expect(direct.prompt).toContain('存在未读全的结果段时，页面 status 为 partial');
    const reply = { ...payload, extraction: facts };
    expect(decodeDirectOriginalReading(direct.restore(reply))).toStrictEqual(directOriginalReadingResultSchema.parse(original));
    const { campus: _campus, ...remaining } = facts.reportMetadata!;
    const padding = { ...reply, extraction: { ...facts,
      reportMetadata: { ...remaining, campus: { value: null, evidence: [] as ReturnType<typeof ref>[] } } } };
    expect(decodeDirectOriginalReading(direct.restore(padding)).extraction).toMatchObject({
      candidates: original.extraction.candidates, reportMetadata: { ...remaining, campus: null }
    });
    padding.extraction.reportMetadata.campus.evidence.push(ref('e_meta'));
    expect(() => decodeDirectOriginalReading(direct.restore(padding))).toThrow();
    const [firstExcerpt, ...otherExcerpts] = reply.sourceExcerpts;
    const echoed = { ...reply, sourceExcerpts: [{ ...firstExcerpt!, clarity: 'clear' }, ...otherExcerpts],
      pageReadings: [{ ...reply.pageReadings[0]!, resultInventory: [{
        sourceSpanId: 'e_0', candidateKeys: ['c_0'],
        classification: { disposition: 'results', duplicateSourceSpanId: null, evidence: [ref('e_0', '否定')] }
      }] }] };
    expect(decodeDirectOriginalReading(direct.restore(echoed)).pageReadings[0]!.resultInventory)
      .toEqual([{ sourceSpanId: 'e_0', candidateKeys: ['c_0'] }]);
    echoed.pageReadings[0]!.resultInventory[0]!.classification.evidence = [ref('e_meta', '合成标题')];
    expect(() => decodeDirectOriginalReading(direct.restore(echoed))).toThrow();
    expect(() => decodeDirectOriginalReading(direct.restore({ ...reply, documentId: 'different-document' }))).toThrow();
  });

  it('直连初读恢复空槽位并保留登记流水号的原文，不把它当作检查结果', () => {
    const original = reading(1, 1);
    const page = original.pageReadings[0]!;
    const [first] = original.extraction.candidates;
    const reportId = { ...first!, localKey: 'c_reg', originalName: '登记流水号', standardNameCandidate: null,
      value: { kind: 'text', rawText: '10001234' }, unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null,
      specimen: null, bodySite: null, method: null, clinicalDate: null, evidence: [ref('e_reg')],
      sourceBinding: { headingEvidence: [ref('e_reg')], findingEvidence: [], structuredSlot: null } };
    const withId = { ...original, pageReadings: [{ ...page, resultInventory: [
      ...(page.resultInventory ?? []), { sourceSpanId: 'e_reg_date', candidateKeys: ['c_reg'] }] }],
    sourceExcerpts: [...original.sourceExcerpts,
      { localKey: 'e_reg', pageSourceSpanId: page.sourceSpanId, clarity: 'clear', role: 'identity', quote: '登记流水号：10001234' },
      { localKey: 'e_reg_date', pageSourceSpanId: page.sourceSpanId, clarity: 'clear', role: 'date', quote: '日期：2026-01-02' }],
    extraction: { ...original.extraction, candidates: [
      { ...first!, sourceBinding: { ...first!.sourceBinding, structuredSlot: null } }, reportId] } };
    const direct = bindDirectOriginalApiRequest('', directOriginalReadingWireSchema, original.documentId);
    const checked = decodeDirectOriginalReading(direct.restore(withId));
    expect(checked.extraction.candidates).toHaveLength(1);
    expect(checked.extraction.candidates[0]?.sourceBinding?.structuredSlot).toBeUndefined();
    expect(checked.pageReadings[0]?.resultInventory).toEqual(page.resultInventory ?? []);
    expect(checked.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_reg')?.role).toBe('identity');
    withId.sourceExcerpts.at(-1)!.role = 'finding';
    expect(() => decodeDirectOriginalReading(direct.restore(withId))).toThrow();
  });

  it('直连初读把缺少引用的报告级检查名称留给原页复核，保留已引用的名称和实际候选', () => {
    const original = reading(1, 1);
    const examItems = [{ value: '合成未引检查', evidence: [] }, { value: '合成已引检查', evidence: [ref('e_meta')] }];
    const reportMetadata = { ...original.extraction.reportMetadata, examItems };
    const input = { ...original, extraction: { ...original.extraction, reportMetadata } };
    const direct = bindDirectOriginalApiRequest('', directOriginalReadingWireSchema, original.documentId);
    const checked = decodeDirectOriginalReading(direct.restore(input));
    expect(checked.extraction.reportMetadata?.examItems).toEqual([examItems[1]]);
    expect(checked.extraction.candidates).toEqual(original.extraction.candidates);
    expect(input.extraction.reportMetadata.examItems).toHaveLength(2);
  });

  it('仅在单页容量恢复时省去初读的清单输出，原结果和页面身份完整保留', () => {
    const original = reading(1, 1);
    const { documentId, extraction, ...rest } = original;
    const { documentId: _nested, ...facts } = extraction;
    const direct = bindDirectOriginalApiRequest(`# DIRECT_ORIGINAL_P01\n${DIRECT_ORIGINAL_SCOPED_P01_FORMAT_RECOVERY}\n`,
      directOriginalReadingWireSchema, documentId);
    expect(direct.outputSchema.properties).not.toHaveProperty('pageReadings.items.properties.resultInventory');
    expect(direct.outputSchema.properties).toHaveProperty('pageReadings.items.properties.sourceSpanId');
    expect(direct.outputSchema.properties).toHaveProperty('extraction.properties.candidates');
    expect(decodeDirectOriginalReading(direct.restore({ ...rest, extraction: facts })))
      .toStrictEqual(directOriginalReadingResultSchema.parse(original));
  });

  it('直连初读仅移除不带日期、证据或索引的空时间占位', () => {
    const original = reading(1, 1);
    const { extraction } = original;
    const candidate = { ...extraction.candidates[0]!, clinicalDate: null };
    const time = { value: '', precision: 'day', role: 'report_issued', evidence: [] };
    const reportMetadata = { ...extraction.reportMetadata!, times: [time] };
    const input = { ...original, extraction: { ...extraction, candidates: [candidate], reportMetadata } };
    const direct = bindDirectOriginalApiRequest('', directOriginalReadingWireSchema, original.documentId);
    expect(decodeDirectOriginalReading(direct.restore(input)).extraction)
      .toMatchObject({ candidates: [candidate], reportMetadata: { ...reportMetadata, times: [] } });
    expect(input.extraction.reportMetadata.times).toEqual([time]);
    for (const metadata of [
      { ...reportMetadata, times: [{ ...time, evidence: [ref('e_date')] }] },
      { ...reportMetadata, times: [{ ...time, value: '2026-02-04' }] },
      { ...reportMetadata, primaryClinicalTimeIndex: 0 }
    ]) {
      expect(() => decodeDirectOriginalReading(direct.restore({ ...input,
        extraction: { ...input.extraction, reportMetadata: metadata }
      }))).toThrow();
    }
    expect(() => decodeDirectOriginalReading(direct.restore({ ...input,
      extraction: { ...input.extraction, candidates: [{ ...candidate, clinicalDate: '2026-02-03' }] }
    }))).toThrow();
  });

  it('直连初读把纯叙述枚举还原为文本，保留原句并拒绝带未授权字段的结果', () => {
    const original = reading(1, 1);
    const candidate = original.extraction.candidates[0]!;
    const value = { kind: 'narrative', rawText: '合成原句。' };
    const input = { ...original, extraction: { ...original.extraction, candidates: [{ ...candidate, value }] } };
    const direct = bindDirectOriginalApiRequest('', directOriginalReadingWireSchema, original.documentId);
    expect(decodeDirectOriginalReading(direct.restore(input)).extraction.candidates[0]?.value)
      .toEqual({ kind: 'text', rawText: value.rawText });
    expect(value.kind).toBe('narrative');
    Object.assign(value, { decimal: '2' });
    expect(() => decodeDirectOriginalReading(direct.restore(input))).toThrow();
  });

  it('直连 P03 绑定原请求哈希，只有可确定的可选标记由程序恢复', () => {
    const original = reading(1, 1);
    const patch = repair(original);
    const replacement = patch.results.find(result => result.targetId === 'c_0')!.replacement;
    if (replacement?.nodeType !== 'candidate') throw new Error('SYNTHETIC_CANDIDATE_REPLACEMENT_REQUIRED');
    replacement.value.value = { kind: 'qualitative', rawText: '未见异常', category: null };
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, rs } = wire.payload;
    const decisions = rs as Array<{ ta: string; rp: unknown }>;
    const byTarget = Object.fromEntries(decisions.map(item => [item.ta, item.rp]));
    const item = byTarget.c_0 as { va: { sb: JsonObject; va: JsonObject; _p: string[] } };
    item.va._p = item.va._p.filter(key => key !== 'sb');
    delete item.va.va.ct;
    const metadata = byTarget.metadata as { va: JsonObject };
    metadata.va.ei = { va: null, _p: [] };
    const direct = bindDirectOriginalApiRequest('P03', directOriginalFixedReviewWire({
      documentId: original.documentId, originalReadingHash: patch.originalReadingHash,
      allowedPageSourceSpanIds: [pageKey(0)],
      targets: patch.results.map(result => ({ targetId: result.targetId, nodeType: result.replacement?.nodeType ?? 'page' }))
    }));
    const reply = { ...wire, payload: { sv, byTarget } };
    expect(decodeDirectOriginalRepair(direct.restore(reply))).toStrictEqual(directOriginalReadingRepairSchema.parse(patch));
    const conflict = { ...reply, payload: { sv, byTarget, oh: 'b'.repeat(64) } };
    expect(() => decodeDirectOriginalRepair(direct.restore(conflict))).toThrow();
  });

  it.each([['ct', 'normal'], ['cm', 'lt']] as const)('直连复核只去除文字原值中的无内容 %s 填位', (field, nonempty) => {
    const original = reading(1, 1);
    const patch = repair(original);
    const candidate = patch.results.find(result => result.targetId === 'c_0')?.replacement;
    if (candidate?.nodeType !== 'candidate') throw new Error('SYNTHETIC_CANDIDATE_REPLACEMENT_REQUIRED');
    candidate.value.value = { kind: 'text', rawText: '尚未排除异常' };
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { va: JsonObject } | null }>)
      .map(({ ta, rp }) => [ta, rp]));
    const value = byTarget.c_0!.va.va as JsonObject;
    const reply = { ...wire, payload: { sv, d, oh, byTarget } };
    value[field] = null;
    expect(decodeDirectOriginalRepair(reply, true)).toStrictEqual(directOriginalReadingRepairSchema.parse(patch));
    expect(() => decodeDirectOriginalRepair(reply)).toThrow();
    value[field] = nonempty;
    expect(() => decodeDirectOriginalRepair(reply, true)).toThrow();
    value[field] = null;
    value.comparator = 'eq';
    expect(() => decodeDirectOriginalRepair(reply, true)).toThrow();
  });

  it('仅在直连 P03 的字段、出处与日期角色均和初读一致时解开误套的文字候选包装', () => {
    const original = reading(1, 1);
    const patch = repair(original);
    const previous = original.extraction.reportMetadata!;
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { va: JsonObject } | null }>)
      .map(({ ta, rp }) => [ta, rp]));
    const metadata = byTarget.metadata!.va;
    const wrap = (field: JsonObject, date?: string) => ({ nt: 'candidate', va: {
      n: '合成字段', va: { ty: 'text', rt: field.va }, ev: field.ev, sb: null, is: [], _p: [], dt: date ?? null
    } });
    const [day, ...others] = metadata.ts as JsonObject[];
    metadata.rn = wrap(metadata.rn as JsonObject);
    metadata.em = (metadata.em as JsonObject[]).map(field => wrap(field));
    metadata.ts = [{ ...wrap(day!, day!.va as string), pr: day!.pr, ro: day!.ro }, ...others];
    const reply = { ...wire, payload: { sv, d, oh, byTarget } };
    expect(() => decodeDirectOriginalRepair(reply, true)).toThrow();
    expect(() => decodeDirectOriginalRepair(reply, false, previous)).toThrow();
    expect(decodeDirectOriginalRepair(reply, true, previous)).toStrictEqual(patch);

    const changed = structuredClone(reply);
    const altered = changed.payload.byTarget.metadata!.va;
    const alteredDay = (altered.ts as JsonObject[])[0]!;
    const negatives: Array<() => void> = [
      () => { alteredDay.ro = 'report_issued'; },
      () => { alteredDay.pr = 'month'; },
      () => { (alteredDay.va as JsonObject).dt = '2026-02-04'; },
      () => { (((altered.rn as JsonObject).va as JsonObject).ev as JsonObject[])[0]!.s = 'e_other_page'; },
      () => { (((altered.rn as JsonObject).va as JsonObject).ev as JsonObject[])[0]!.q = '另一条同页引文'; },
      () => { (((altered.rn as JsonObject).va as JsonObject).va as JsonObject).rt = '另一条证件号'; },
      () => { ((altered.rn as JsonObject).va as JsonObject).sb = { he: [], fe: [], ss: null }; },
    ];
    for (const mutate of negatives) {
      Object.assign(altered, structuredClone(reply.payload.byTarget.metadata!.va));
      // 日期对象随快照一起恢复。
      Object.assign(alteredDay, (altered.ts as JsonObject[])[0]);
      (altered.ts as JsonObject[])[0] = alteredDay;
      mutate();
      expect(() => decodeDirectOriginalRepair(changed, true, previous)).toThrow();
    }
    expect(decodeDirectOriginalRepair(reply, true, previous)).toStrictEqual(patch);
  });

  it('错套的元数据候选只可引用自身原字段及已知同页栏目', () => {
    const original = reading(1, 1);
    const previous = original.extraction.reportMetadata!;
    previous.title!.evidence = [ref('e_heading', '合成栏目')];
    const patch = repair(original);
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { va: JsonObject } | null }>)
      .map(({ ta, rp }) => [ta, rp]));
    const items = byTarget.metadata!.va.em as JsonObject[];
    const field = items[0]!;
    const evidence = field.ev as JsonObject[];
    const heading = { ...evidence[0]!, s: 'e_heading', q: '合成栏目' };
    const binding = { he: [heading], fe: structuredClone(evidence), ss: null, _p: ['ss'] };
    items[0] = { n: '检查项目', va: { ty: 'text', rt: field.va }, ev: evidence, dt: null, sb: binding, is: [], _p: ['sb'] };
    const reply = { ...wire, payload: { sv, d, oh, byTarget } };
    expect(decodeDirectOriginalRepair(reply, true, previous)).toStrictEqual(patch);
    heading.s = 'e_0';
    expect(() => decodeDirectOriginalRepair(reply, true, previous)).toThrow();
    heading.s = 'e_heading';
    binding.fe[0]!.q = '另一个字段的原文';
    expect(() => decodeDirectOriginalRepair(reply, true, previous)).toThrow();
    binding.fe = structuredClone(evidence);
    items[0]!.bs = '错套的部位字段';
    expect(() => decodeDirectOriginalRepair(reply, true, previous)).toThrow();
  });

  it('已绑定的 PDF 行段可保留局部决策，错误日期角色、外来目标和越界引文各自止步', () => {
    const original = reading(1, 1);
    const patch = repair(original);
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { nt: string; va: JsonObject } | null }>)
      .map(({ ta, rp }) => [ta, rp]));
    const date = (byTarget.metadata!.va.ts as JsonObject[])[0]!;
    const echo = { nt: 'candidate', pr: date.pr, ro: date.ro,
      va: { n: '检查日期', va: { ty: 'text', rt: date.va }, ev: date.ev, dt: date.va } };
    byTarget.metadata!.va.ts = [echo];
    byTarget.metadata!.va.rn = { nt: 'candidate', va: { n: '报告编号', va: { ty: 'text', rt: '未能确认的编号' },
      ev: [{ s: 'e_meta', q: null }] } };
    const response = { ...wire, payload: { sv, d, oh, byTarget } };
    const request = { documentId: patch.documentId, originalReadingHash: patch.originalReadingHash,
      targets: patch.results.map(item => ({ targetId: item.targetId, nodeType: item.replacement?.nodeType ?? 'excerpt' as const })) };
    const sources = new Set([...original.sourceExcerpts.map(source => source.localKey), pageKey(0)]);
    const decode = () => decodePartialFixedPdfBandReview(response, request, sources, original);
    expect(() => decodeDirectOriginalRepair(response, true)).toThrow();
    const result = decode();
    expect(result?.discarded).toEqual(new Set(['metadata']));
    expect(result?.repair.results.filter(item => item.targetId !== 'metadata')).toStrictEqual(patch.results.filter(item => item.targetId !== 'metadata'));
    expect(result?.repeatedTimes).toStrictEqual([original.extraction.reportMetadata!.times[0]]);
    echo.ro = 'sampled';
    // 初读另有同日采集条目，但不同日期角色的并列输出必须各自有独立来源。
    echo.pr = 'month';
    expect(decode()?.repeatedTimes).toEqual([]);
    const heldNumber = byTarget.metadata!.va.rn as { va: { ev: Array<{ s: string }> } };
    heldNumber.va.ev[0]!.s = '另一原页';
    expect(decode()).toBeUndefined();
    heldNumber.va.ev[0]!.s = 'e_meta';
    response.payload.oh = 'f'.repeat(64);
    expect(decode()).toBeUndefined();
  });

  it('直连 P03 只用同一候选中唯一的完整引用还原来源绑定的短编号', () => {
    const original = reading(1, 1);
    const patch = repair(original);
    const replacement = patch.results.find(result => result.targetId === 'c_0')!.replacement;
    if (replacement?.nodeType !== 'candidate') throw new Error('SYNTHETIC_CANDIDATE_REPLACEMENT_REQUIRED');
    replacement.value.sourceBinding = { headingEvidence: [], findingEvidence: [replacement.value.evidence[0]!] };
    const wire = encodeDirectOriginalRepair(patch);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { va: JsonObject } | null }>)
      .map(({ ta, rp }) => [ta, rp]));
    const candidate = byTarget.c_0!.va;
    const binding = candidate.sb as JsonObject;
    const refs = candidate.ev as JsonObject[];
    binding.fe = [refs[0]!.s];
    const reply = { ...wire, payload: { sv, d, oh, byTarget } };
    const frozen = structuredClone(reply);
    expect(decodeDirectOriginalRepair(reply, true)).toStrictEqual(patch);
    expect(reply).toStrictEqual(frozen);
    expect(() => decodeDirectOriginalRepair(reply)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    refs.push({ ...refs[0], q: '另一段合成引文' });
    expect(() => decodeDirectOriginalRepair(reply, true)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    refs.pop();
    binding.fe = ['e_not_in_candidate'];
    expect(() => decodeDirectOriginalRepair(reply, true)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it('兼容 API 由外层授权目标绑定已有节点编号，冲突和未授权编号仍拒绝', () => {
    const original = reading(1, 2);
    const patch = repair(original);
    const page = pageKey(0);
    const pagePatch = patch.results.find(result => result.targetId === page)!.replacement!;
    if (pagePatch.nodeType !== 'page') throw new Error('SYNTHETIC_PAGE_EXPECTED');
    pagePatch.value.newExcerpts = [{ localKey: 'e_new', pageSourceSpanId: page,
      quote: '合成原句', role: 'context', clarity: 'clear' }];
    const canonical = encodeDirectOriginalRepair(patch);
    const { sv, rs } = canonical.payload;
    const targets = patch.results.map(result => ({ targetId: result.targetId, nodeType: result.replacement?.nodeType ?? 'candidate' }));
    const schema = directOriginalFixedReviewWire({ documentId: original.documentId, originalReadingHash: patch.originalReadingHash,
      allowedPageSourceSpanIds: [page], targets }, page);
    const direct = bindDirectOriginalApiRequest('P03', schema, undefined, true);
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { nt: string; va: JsonObject } | null }>)
      .map(({ ta, rp }) => {
        if (rp?.nt === 'candidate' || rp?.nt === 'excerpt') delete rp.va.k;
        if (rp?.nt === 'page') delete rp.va.s;
        return [ta, rp];
      }));
    const reply = { ...canonical, payload: { sv, byTarget } };
    const frozen = structuredClone(reply);
    expect(decodeDirectOriginalRepair(direct.restore(reply))).toEqual(directOriginalReadingRepairSchema.parse(patch));
    expect(reply).toEqual(frozen);
    const { payload } = direct.outputSchema.properties as Record<'payload', { properties: {
      byTarget: { properties: Record<string, { properties: { va: { required: string[] } } }> }
    } }>;
    const pageSchema = payload.properties.byTarget.properties[page]!;
    expect(pageSchema.properties.va.required).not.toContain('s');
    expect(JSON.stringify(pageSchema)).toContain('"k"');
    const conflict = structuredClone(reply);
    conflict.payload.byTarget.c_0!.va.k = 'c_1';
    expect(() => decodeDirectOriginalRepair(direct.restore(conflict))).toThrow();
    expect(() => decodeDirectOriginalRepair(direct.restore({ ...reply, payload: { sv,
      byTarget: { ...byTarget, foreign: null } } }))).toThrow();
  });

  it('直连固定目标提示只使用按键回包，不再要求回传旧协议 ID 或对照映射', () => {
    const original = reading(1, 2);
    const patch = repair(original);
    const request = { documentId: original.documentId, originalReadingHash: patch.originalReadingHash,
      allowedPageSourceSpanIds: [pageKey(0)], reviewPolicy: 'model_semantics_v1',
      targets: patch.results.map(result => ({ targetId: result.targetId, nodeType: result.replacement?.nodeType ?? 'candidate' as const })) };
    const prompt = buildDirectOriginalRepairPrompt(request, {}, []) + '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE;
    const direct = bindDirectOriginalApiRequest(prompt, directOriginalFixedReviewWire(request), undefined, true);
    expect(direct.prompt).toContain('payload 只返回 sv 和 byTarget');
    expect(direct.prompt).toContain('不输出 rs、smp、payload._p 或额外目标');
    expect(direct.prompt).not.toContain('documentId、originalReadingHash和目标类型保持绑定');
    expect(direct.prompt).not.toContain('sourceMappings显式声明');
    expect(direct.prompt).toContain('原图结果列原字为准');
    expect(direct.prompt).toContain('存在未读全的结果段时，页面 va.st 为 partial');
    expect(direct.prompt).toContain('复核为 null 时，原来的缺口继续保留');
  });

  it('格式恢复按目标类型共用 schema，拒绝把候选放在 metadata 键下', () => {
    const original = reading(1, 2);
    const patch = repair(original);
    const page = pageKey(0);
    const request = { documentId: original.documentId, originalReadingHash: patch.originalReadingHash,
      allowedPageSourceSpanIds: [page],
      targets: patch.results.map(result => ({ targetId: result.targetId, nodeType: result.replacement?.nodeType ?? 'candidate' as const })) };
    const direct = bindDirectOriginalApiRequest('P03', directOriginalFixedReviewWire(request, undefined, true), undefined, true);
    const { payload } = direct.outputSchema.properties as Record<'payload', { properties: {
      byTarget: { required: string[]; properties: Record<string, { $ref: string }> }
    } }>;
    const byTargetSchema = payload.properties.byTarget;
    expect(byTargetSchema.required).toEqual(request.targets.map(target => target.targetId));
    expect(byTargetSchema.properties.c_0).toEqual(byTargetSchema.properties.c_1);
    for (const { targetId, nodeType } of request.targets) {
      const definition = byTargetSchema.properties[targetId]!.$ref.split('/').at(-1)!;
      const schema = (direct.outputSchema.definitions as JsonObject)[definition];
      expect(schema).toMatchObject({ anyOf: [{ properties: { nt: { const: nodeType } } }, { type: 'null' }] });
    }
    const canonical = encodeDirectOriginalRepair(patch);
    const { sv, rs } = canonical.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: unknown }>).map(({ ta, rp }) => [ta, rp]));
    const reply = { ...canonical, payload: { sv, byTarget } };
    expect(decodeDirectOriginalRepair(direct.restore(reply), true)).toEqual(directOriginalReadingRepairSchema.parse(patch));
    byTarget.metadata = byTarget.c_0;
    expect(() => decodeDirectOriginalRepair(direct.restore(reply), true)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it.each(['identical', 'sibling', 'value', 'source', 'role', 'quote', 'duplicate_reference'] as const)(
    '复核元数据重复封套仅在兄弟字段及原出处一致时解包 %s', variant => {
      const original = reading(1, 2);
      const patch = repair(original);
      const wire = encodeDirectOriginalRepair(patch);
      const { sv, d, oh, rs } = wire.payload;
      const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: { nt: string; va: JsonObject } | null }>).map(({ ta, rp }) => [ta, rp]));
      const outer = byTarget.metadata!.va;
      const echo = structuredClone(outer);
      const field = echo.rn as { va: string; ev: Array<{ s: string; sr: string | null; q: string | null }> };
      const recordRef = field.ev[0]!;
      const previous = original.extraction.reportMetadata!;
      recordRef.q = null;
      if (variant === 'sibling') echo.ti = null;
      if (variant === 'value') field.va = '另一来源编号';
      if (variant === 'source') recordRef.s = 'e_date';
      if (variant === 'role') recordRef.sr = 'duplicate_source';
      if (variant === 'quote') recordRef.q = '另一段引文';
      if (variant === 'duplicate_reference') field.ev.push({ ...recordRef });
      outer.rn = { nt: 'metadata', va: echo };
      const reply = { ...wire, payload: { sv, d, oh, byTarget } };
      expect(() => decodeDirectOriginalRepair(reply, true)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
      if (variant !== 'identical') {
        expect(() => decodeDirectOriginalRepair(reply, true, previous)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
        return;
      }
      const resolved = decodeDirectOriginalRepair(reply, true, previous);
      expect(resolved.results.find(item => item.targetId === 'metadata')!.replacement).toEqual({ nodeType: 'metadata', value: {
        ...previous, reportNumber: { value: previous.reportNumber!.value, evidence: [{ ...previous.reportNumber!.evidence[0]!, quote: null }] }
      } });
      expect((outer.rn as JsonObject).va).toBe(echo);
    });

  it('固定目标回包可移除多报的必填标记，未知标记和领域字段仍按原契约校验', () => {
    const canonical = repair(reading(1, 2));
    const wire = encodeDirectOriginalRepair(canonical);
    const { sv, d, oh, rs } = wire.payload;
    const byTarget = Object.fromEntries((rs as Array<{ ta: string; rp: unknown }>).map(item => [item.ta, item.rp]));
    const binding = (byTarget.c_0 as { va: { sb: JsonObject } }).va.sb;
    binding._p = ['fe'];
    expect(decodeDirectOriginalRepair({ ...wire, payload: { sv, d, oh, byTarget } })).toStrictEqual(canonical);
    expect(() => decodeDirectOriginalRepair(wire)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    binding._p = ['fe', 'unknown_key'];
    expect(() => decodeDirectOriginalRepair({ ...wire, payload: { sv, d, oh, byTarget } })).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it('行列/轴/分量引用无损往返，旧缺省槽位不被补成已验证对象', () => {
    const canonical = reading(1, 2);
    canonical.extraction.candidates[0]!.sourceBinding = { headingEvidence: [], findingEvidence: [ref('e_0')],
      structuredSlot: { version: 1, kind: 'table_cell', contextEvidence: [ref('e_0')], rowEvidence: [ref('e_0', '合成行')],
        columnEvidence: [ref('e_heading', '本次')], axes: [{ kind: 'laterality', evidence: [ref('e_heading', '左侧')] }],
        component: { kind: 'quantitative', evidence: [ref('e_0', '<2.50E＋02')] } } };
    canonical.extraction.candidates[1]!.sourceBinding = { headingEvidence: [], findingEvidence: [ref('e_1')] };
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(decoded).toStrictEqual(canonical);
    expect(Object.hasOwn(decoded.extraction.candidates[1]!.sourceBinding!, 'structuredSlot')).toBe(false);
    expect((wireCandidate(wire, 0).sb as JsonObject)._p).toContain('ss');
    expect((wireCandidate(wire, 1).sb as JsonObject)._p).not.toContain('ss');
  });

  it('直连回包的空条件引文只从同页的清晰原摘录恢复', () => {
    const original = reading(2, 1);
    const candidate = original.extraction.candidates[0]!;
    candidate.sourceBinding = { headingEvidence: [], findingEvidence: [ref('e_0')] };
    const originalCondition = original.sourceExcerpts.find(source => source.localKey === 'e_condition')!;
    const { documentId, ...wire } = original;
    const { documentId: _extractionId, ...extraction } = original.extraction;
    const output = { ...wire, extraction: { ...extraction, candidates: [{ ...candidate,
      clinicalContext: { version: 1, status: 'complete', conditions: [{ sourceSpanId: 'e_condition', quote: null }] }
    }] } };
    const adapter = bindDirectOriginalApiRequest('', directOriginalReadingWireSchema, documentId);
    expect(decodeDirectOriginalReading(adapter.restore(output)).extraction.candidates[0]?.clinicalContext?.conditions)
      .toEqual([{ sourceSpanId: 'e_condition', quote: originalCondition.quote }]);
    originalCondition.pageSourceSpanId = pageKey(1);
    expect(() => decodeDirectOriginalReading(adapter.restore(output))).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });
  it.each(['absent', 'empty', 'same_original_field', 'uncertain'] as const)('P03来源映射%s仅按可选契约无损往返', (state) => {
    const canonical = repair(reading(1, 1));
    if (state !== 'absent') canonical.sourceMappings = state === 'empty' ? [] : [{ candidateKey: 'c_0',
      comparisonRecordKey: 'ro_record_1', relation: state }];
    const wire = encodeDirectOriginalRepair(canonical);
    expect(wire.payload._p).toEqual(expect.arrayContaining(state === 'absent' ? [] : ['smp']));
    expect((wire.payload._p as string[]).includes('smp')).toBe(state !== 'absent');
    expect(wire.payload.smp).toEqual(state === 'absent' ? null : state === 'empty' ? [] : [{ ck: 'c_0', crk: 'ro_record_1', rel: state }]);
    expect(decodeDirectOriginalRepair(runtimeBoundary(wire, directOriginalRepairWireSchema))).toStrictEqual(canonical);
    expect(stableHash(decodeDirectOriginalRepair(wire))).toBe(stableHash(canonical));
  });

  it('固定一对一映射，不改 schema 元关键词或枚举内容，所有 wire 对象全部 required', () => {
    const aliases = Object.values(DIRECT_ORIGINAL_WIRE_KEY_MAP);
    expect(new Set(aliases).size).toBe(aliases.length);
    expect(aliases).not.toContain('_p');
    expect(DIRECT_ORIGINAL_WIRE_VERSION).toBe('direct-original-wire-v1');
    expect(DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE).toContain('primaryClinicalTimeIndex');
    expect(DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE).toContain('clinicalContext');
    expect(DIRECT_ORIGINAL_WIRE_PROMPT_GUIDE).toContain('_p');
    for (const schema of [directOriginalReadingWireSchema, directOriginalRepairWireSchema]) {
      assertAllWireObjectsRequired(schema);
      assertAllWireObjectsRequired(toCodexOutputSchema(schema));
      expect(JSON.stringify(schema)).toContain('history_quoted');
      expect(JSON.stringify(schema)).toContain('duplicate_source');
      expect(JSON.stringify(schema)).toContain('"additionalProperties":false');
      expect(Object.isFrozen(schema)).toBe(true);
    }
  });

  it('完整读取往返保留原句、ID、日期角色、左右侧、条件、不等号与全部联合分支', () => {
    const canonical = directOriginalReadingResultSchema.parse(reading());
    const before = structuredClone(canonical);
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(decoded).toEqual(canonical);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(canonical));
    expect(stableHash(decoded)).toBe(stableHash(canonical));
    expect(decoded.extraction.candidates[0]!.value).toEqual({ kind: 'numeric', rawText: '<2.50E＋02', decimal: '250', comparator: 'lt' });
    expect(decoded.extraction.candidates[0]!.issues[0]!.message).toContain('sourceSpanId');
    expect(decoded.pageReadings.map((page) => page.sourceSpanId)).toEqual(canonical.pageReadings.map((page) => page.sourceSpanId));
    expect(canonical).toEqual(before);
    expect((wireCandidate(wire).va as JsonObject).cm).toBe('lt');
  });

  it.each(['eq', 'lt', 'lte', 'gt', 'gte'] as const)('比较符 %s 只搬运，不据原句重新推算', (comparator) => {
    const canonical = reading(1, 1);
    canonical.extraction.candidates[0]!.value = { kind: 'numeric', rawText: '  <2.50E＋02\n', decimal: '250', comparator };
    expect(decodeDirectOriginalReading(encodeDirectOriginalReading(canonical)).extraction.candidates[0]!.value)
      .toEqual(canonical.extraction.candidates[0]!.value);
  });

  it('临床条件 absent、null、complete-empty、完整原句在 strict/restore 边界仍不同', () => {
    const canonical = reading(1, 4);
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(Object.hasOwn(decoded.extraction.candidates[0]!, 'clinicalContext')).toBe(false);
    expect(Object.hasOwn(decoded.extraction.candidates[1]!, 'clinicalContext')).toBe(true);
    expect(decoded.extraction.candidates[1]!.clinicalContext).toBeNull();
    expect(decoded.extraction.candidates[2]!.clinicalContext).toEqual({ version: 1, status: 'complete', conditions: [] });
    expect(decoded.extraction.candidates[3]!.clinicalContext?.conditions[0]!.quote).toBe('检查条件：未散瞳；监测区间另有明示。');
    expect(wireCandidate(wire, 0)._p).not.toContain('cc');
    expect(wireCandidate(wire, 1)._p).toContain('cc');
    expect(wireCandidate(wire, 2)._p).toContain('cc');
  });

  it.each(['absent', 'null', 'object'] as const)('reportMetadata %s 不被旧 optional restore 合并', (state) => {
    const canonical = reading(1, 1);
    if (state === 'absent') delete canonical.extraction.reportMetadata;
    if (state === 'null') canonical.extraction.reportMetadata = null;
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(Object.hasOwn(decoded.extraction, 'reportMetadata')).toBe(state !== 'absent');
    expect(decoded.extraction.reportMetadata).toEqual(canonical.extraction.reportMetadata);
  });

  it('metadata selector 的 absent、null、0，以及样本空数组均原样还原', () => {
    for (const selector of [undefined, null, 0]) {
      const canonical = reading(1, 1);
      if (selector === undefined) delete canonical.extraction.reportMetadata!.primaryClinicalTimeIndex;
      else canonical.extraction.reportMetadata!.primaryClinicalTimeIndex = selector;
      const wire = encodeDirectOriginalReading(canonical);
      const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
      expect(Object.hasOwn(decoded.extraction.reportMetadata!, 'primaryClinicalTimeIndex')).toBe(selector !== undefined);
      expect(decoded.extraction.reportMetadata!.primaryClinicalTimeIndex).toBe(selector);
      expect(decoded.extraction.reportMetadata!.sampleIdentifiers).toEqual([]);
      expect(Object.hasOwn(decoded.extraction.reportMetadata!, 'sampleIdentifiers')).toBe(true);
      expect(decoded.extraction.reportMetadata!.encounterIdentifier).toBeNull();
    }
  });

  it('引用中的 absent/null duplicateBasis、primary/duplicate 枚举与 quote null 均原样保留', () => {
    const canonical = reading(1, 1);
    const first = canonical.extraction.candidates[0]!;
    first.evidence.push({ ...ref('e_0'), sourceRole: 'primary', duplicateBasis: null });
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(Object.hasOwn(decoded.extraction.candidates[0]!.evidence[0]!, 'sourceRole')).toBe(false);
    expect(Object.hasOwn(decoded.extraction.candidates[0]!.evidence[0]!, 'duplicateBasis')).toBe(false);
    expect(decoded.extraction.candidates[0]!.evidence[1]!.duplicateBasis).toBe('report_structure');
    expect(Object.hasOwn(decoded.extraction.candidates[0]!.evidence[2]!, 'duplicateBasis')).toBe(true);
    expect(decoded.extraction.candidates[0]!.evidence[2]!.duplicateBasis).toBeNull();
    expect(decoded.extraction.candidates[0]!.evidence[0]!.quote).toBeNull();
  });

  it('P03 所有 replacement 分支与 unchanged/null、hash、新增空数组均无损', () => {
    const canonical = directOriginalReadingRepairSchema.parse(repair(reading()));
    const wire = encodeDirectOriginalRepair(canonical);
    const decoded = decodeDirectOriginalRepair(runtimeBoundary(wire, directOriginalRepairWireSchema));
    expect(decoded).toEqual(canonical);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(canonical));
    expect(decoded.originalReadingHash).toBe(canonical.originalReadingHash);
    expect(decoded.results.at(-1)!.replacement).toBeNull();
    expect(stableHash(decoded)).toBe(stableHash(canonical));
  });

  it.each(['absent', 'empty', 'populated'] as const)('P03 page addon %s 区分缺省、空数组和完整新节点', (state) => {
    const canonical = repair(reading());
    const result = canonical.results[4]!.replacement!;
    if (result.nodeType !== 'page') throw new Error('SYNTHETIC_PAGE_REQUIRED');
    if (state === 'absent') { delete result.value.newExcerpts; delete result.value.newCandidates; }
    if (state === 'populated') {
      result.value.newExcerpts = [{ localKey: 'new-e', pageSourceSpanId: pageKey(0), quote: '合成遗漏的原句', role: 'finding', clarity: 'clear' }];
      result.value.newCandidates = [candidate(20)];
    }
    const wire = encodeDirectOriginalRepair(canonical);
    const decoded = decodeDirectOriginalRepair(runtimeBoundary(wire, directOriginalRepairWireSchema));
    expect(decoded).toEqual(canonical);
    const repairedPage = decoded.results[4]!.replacement!;
    if (repairedPage.nodeType !== 'page') throw new Error('SYNTHETIC_PAGE_REQUIRED');
    expect(Object.hasOwn(repairedPage.value, 'newCandidates')).toBe(state !== 'absent');
    expect(Object.hasOwn(repairedPage.value, 'newExcerpts')).toBe(state !== 'absent');
  });

  it.each([180, 350])('%s 个合成字段加完整32页回执：canonical 哈希稳定且只省重复属性名', (count) => {
    const canonical = directOriginalReadingResultSchema.parse(reading(32, count));
    const wire = encodeDirectOriginalReading(canonical);
    const decoded = decodeDirectOriginalReading(runtimeBoundary(wire, directOriginalReadingWireSchema));
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(canonical));
    expect(decoded.pageReadings).toHaveLength(32);
    expect(decoded.sourceExcerpts).toHaveLength(count + 6);
    expect(decoded.extraction.candidates).toHaveLength(count);
    expect(stableHash(decoded)).toBe(createHash('sha256').update(JSON.stringify(canonical)).digest('hex'));
    expect(JSON.stringify(wire).length).toBeLessThan(JSON.stringify(canonical).length * 0.9);
  });

  it('不把 canonical 长键对象当作 wire fallback，也拒绝错版本与跨任务 contract', () => {
    expect(() => decodeDirectOriginalReading(reading())).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    const wire = encodeDirectOriginalReading(reading());
    expect(() => decodeDirectOriginalReading({ ...wire, wireVersion: 'direct-original-wire-v0' })).toThrow('VERSION_MISMATCH');
    expect(() => decodeDirectOriginalRepair(wire)).toThrow('CONTRACT_MISMATCH');
    expect(() => decodeDirectOriginalReading({ ...wire, extra: 1 })).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    expect(() => decodeDirectOriginalReading({ contract: wire.contract, payload: wire.payload })).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it.each([
    ['envelope', 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID'],
    ['version', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_VERSION_MISMATCH'],
    ['contract', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_CONTRACT_MISMATCH'],
    ['payload', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID'],
    ['canonical', 'DIRECT_ORIGINAL_STRUCTURE_CANONICAL_SCHEMA_INVALID']
  ] as const)('%s失败只提供固定结构分类，不回显未知字段、私人值或Zod路径', (problem, reason) => {
    const wire = encodeDirectOriginalReading(reading(1, 2));
    const privateMarker = 'synthetic-private-value-and-field';
    if (problem === 'envelope') Object.assign(wire, { [privateMarker]: privateMarker });
    if (problem === 'version') Object.assign(wire, { wireVersion: privateMarker });
    if (problem === 'contract') Object.assign(wire, { contract: privateMarker });
    if (problem === 'payload') wireCandidate(wire)[privateMarker] = privateMarker;
    if (problem === 'canonical') wireCandidate(wire, 1).k = wireCandidate(wire, 0).k;
    let caught: unknown;
    try { decodeDirectOriginalReading(wire); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(directOriginalStructureFailureReason(caught)).toBe(reason);
    expect((caught as Error).message).toMatch(/^DIRECT_ORIGINAL_WIRE_[A-Z_]+$/u);
    expect((caught as Error).message).not.toContain(privateMarker);
    expect(caught).not.toHaveProperty('issues');
    expect(JSON.stringify(caught)).not.toContain(privateMarker);
  });

  it.each([
    new Error('synthetic-private-error-message'),
    { structureReason: 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID', message: 'synthetic-private-value' },
    new Proxy({}, { getPrototypeOf() { throw new Error('synthetic-private-prototype-error'); } }),
    null,
    'DIRECT_ORIGINAL_WIRE_INVALID'
  ])('未知或仿冒异常只归类为unexpected，不解析外部错误文本', (error) => {
    expect(directOriginalStructureFailureReason(error)).toBe('DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED');
  });

  it.each((['forged_prototype', 'shadowed_real_error'] as const).flatMap((problem) =>
    (['data', 'getter'] as const).map((shadow) => ({ problem, shadow }))))('$problem/$shadow不能用同名自有属性覆盖固定诊断码', ({ problem, shadow }) => {
    let realError: unknown;
    try { decodeDirectOriginalReading(null); } catch (error) { realError = error; }
    expect(realError).toBeInstanceOf(Error);
    const error = problem === 'forged_prototype' ? Object.create(Object.getPrototypeOf(realError)) : realError;
    Object.defineProperty(error, 'structureReason', shadow === 'data' ? { value: 'synthetic-private-marker' }
      : { get() { throw new Error('synthetic-private-marker'); } });
    const reason = directOriginalStructureFailureReason(error);
    expect(reason).toBe(problem === 'forged_prototype'
      ? 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED' : 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID');
    expect(reason).not.toContain('synthetic-private-marker');
  });

  const invalidMutations: Array<[string, (wire: DirectOriginalWireEnvelope) => void]> = [
    ['mixed long/short keys', (wire) => { wireCandidate(wire).originalName = '不允许混键'; }],
    ['unknown nested key', (wire) => { (wireCandidate(wire).va as JsonObject).arbitrary = null; }],
    ['missing required field', (wire) => { delete wireCandidate(wire).u; }],
    ['missing optional null slot', (wire) => { delete wireCandidate(wire, 1).sb; }],
    ['missing presence metadata', (wire) => { delete wireCandidate(wire)._p; }],
    ['presence non-array', (wire) => { wireCandidate(wire)._p = null; }],
    ['presence non-string key', (wire) => { wireCandidate(wire)._p = [5]; }],
    ['presence duplicate', (wire) => { wireCandidate(wire)._p = ['sb', 'sb']; }],
    ['presence required key', (wire) => { wireCandidate(wire)._p = ['va']; }],
    ['presence unknown key', (wire) => { wireCandidate(wire)._p = ['zz']; }],
    ['absent slot is non-null', (wire) => { wireCandidate(wire, 0).cc = { v: 1, st: 'complete', co: [] }; }],
    ['present nonnullable slot is null', (wire) => { wireCandidate(wire).sb = null; }],
    ['present sample array is null', (wire) => { wireMetadata(wire).si = null; }],
    ['presence on object without optional', (wire) => { (wireCandidate(wire).va as JsonObject)._p = []; }],
    ['wrong array type', (wire) => { payloadExtraction(wire).cs = {}; }],
    ['wrong numeric representation', (wire) => { (wireCandidate(wire).va as JsonObject).de = 250; }],
    ['wrong decimal syntax', (wire) => { (wireCandidate(wire).va as JsonObject).de = '2E2'; }],
    ['wrong enum', (wire) => { (wireCandidate(wire).va as JsonObject).cm = 'greater'; }],
    ['mixed union properties', (wire) => { (wireCandidate(wire).va as JsonObject).ct = 'positive'; }],
    ['wrong union branch type', (wire) => { (wireCandidate(wire).va as JsonObject).ty = 'qualitative'; }],
    ['null required string', (wire) => { wireCandidate(wire).n = null; }],
    ['negative selector index', (wire) => { wireMetadata(wire).pt = -1; }],
    ['noninteger selector index', (wire) => { wireMetadata(wire).pt = 0.5; }],
    ['unsafe integer selector index', (wire) => { wireMetadata(wire).pt = Number.MAX_SAFE_INTEGER + 1; }],
    ['wrong role string', (wire) => { (wireMetadata(wire).ts as JsonObject[])[0]!.ro = 'first_date'; }]
  ];
  it.each(invalidMutations)('解码前拒绝 %s，不用原文值猜测修复', (_name, mutate) => {
    const wire = encodeDirectOriginalReading(reading());
    mutate(wire);
    expect(() => decodeDirectOriginalReading(wire)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it('结构通过后仍执行原 canonical 的日期、文档与 key 唯一性 refinements', () => {
    const badDate = encodeDirectOriginalReading(reading());
    (wireMetadata(badDate).ts as JsonObject[])[0]!.va = '2026-02-30';
    expect(() => decodeDirectOriginalReading(badDate)).toThrow();
    const badPrecision = encodeDirectOriginalReading(reading());
    (wireMetadata(badPrecision).ts as JsonObject[])[0]!.pr = 'year';
    expect(() => decodeDirectOriginalReading(badPrecision)).toThrow();
    const badDocument = encodeDirectOriginalReading(reading());
    payloadExtraction(badDocument).d = 'different-document';
    expect(() => decodeDirectOriginalReading(badDocument)).toThrow('DIRECT_ORIGINAL_WIRE_CANONICAL_SCHEMA_INVALID');
    const duplicateKey = encodeDirectOriginalReading(reading());
    wireCandidate(duplicateKey, 1).k = wireCandidate(duplicateKey, 0).k;
    expect(() => decodeDirectOriginalReading(duplicateKey)).toThrow('DIRECT_ORIGINAL_WIRE_CANONICAL_SCHEMA_INVALID');
  });

  it('P03 也严格拒绝未知/缺键/presence/联合类型和错误 canonical hash 格式', () => {
    const wire = encodeDirectOriginalRepair(repair(reading()));
    const result = (wire.payload.rs as JsonObject[])[0]!;
    result.replacement = result.rp;
    expect(() => decodeDirectOriginalRepair(wire)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    const missing = encodeDirectOriginalRepair(repair(reading()));
    delete (missing.payload.rs as JsonObject[])[0]!.rp;
    expect(() => decodeDirectOriginalRepair(missing)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    const union = encodeDirectOriginalRepair(repair(reading()));
    ((union.payload.rs as JsonObject[])[0]!.rp as JsonObject).nt = 'unknown';
    expect(() => decodeDirectOriginalRepair(union)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
    const hash = encodeDirectOriginalRepair(repair(reading()));
    hash.payload.oh = 'not-a-canonical-hash';
    expect(() => decodeDirectOriginalRepair(hash)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });

  it('encoder 不把 JSON 不支持的 undefined/稀疏数组自动变成缺省或 null', () => {
    const undefinedField = reading();
    Object.defineProperty(undefinedField.extraction.candidates[0]!, 'clinicalContext', { value: undefined, enumerable: true });
    expect(() => encodeDirectOriginalReading(undefinedField)).toThrow('DIRECT_ORIGINAL_WIRE_CANONICAL_JSON_REQUIRED');
    const sparse = encodeDirectOriginalReading(reading());
    delete (sparse.payload.pg as unknown[])[1];
    expect(() => decodeDirectOriginalReading(sparse)).toThrow('DIRECT_ORIGINAL_WIRE_INVALID');
  });
});
