import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { MemberEvidencePackageV3, MemberEvidenceRef } from '@contracts';
import {
  assertAssessmentPromptFits, createMemberEvidenceTransport, expandMemberEvidence,
  isAssessmentContextLimit, MAX_ASSESSMENT_PROMPT_CHARS,
  restoreMemberEvidenceReferences, aliasMemberEvidenceReferences, type CompactMemberEvidenceV2
} from './member-evidence-transport.js';
import { buildP02Prompt, buildP03Prompt, buildComparisonCompletionPrompt } from './prompts/lean.js';

function fixture(): MemberEvidencePackageV3 {
  const quote = '合成报告原文：左眼矫正视力 ≤5.0；右眼矫正视力 4.8。检查日期仅标明 2025-06，不能补成六月一日。';
  const evidence: MemberEvidenceRef = {
    id: 'evidence-000000000000000000000001', kind: 'observation',
    observationId: 'observation-000000000000000001', eventId: 'event-000000000000000000000001',
    documentId: 'document-000000000000000000001', sourceSpanId: 'span-000000000000000000000001',
    knowledgeId: null, label: '合成报告', locator: '第 2 页', quote
  };
  return {
    identity: { personId: 'person-00000000000000000000001', birthYear: null, genderContext: null, source: 'user_profile' },
    facts: [{
      observationId: evidence.observationId!, documentId: evidence.documentId!, originalName: '左眼矫正视力',
      modelStandardNameCandidate: null, rawValue: '≤5.0', valueKind: 'numeric', qualifier: 'lte',
      unit: null, referenceRange: null, clinicalDate: '2025-06', reportedAbnormalFlag: 'unknown',
      specimen: null, method: '未散瞳', bodySite: '左眼', systemIds: [], evidenceIds: [evidence.id], sourceKind: 'report'
    }],
    evidenceCatalog: [evidence, { ...evidence, id: 'evidence-000000000000000000000002', documentId: 'document-000000000000000000002' }],
    trends: [{ id: 'trend-000000000000000000000001', systemIds: [], payload: {
      time: { value: '2025-06', precision: 'month' }, trendFacts: { slope: null, count: 1 },
      points: [{ value: '≤5.0', evidence: { quote, sourceSpanId: evidence.sourceSpanId }, evidenceSources: [evidence] }],
      preserved: { $quote: 0, text: 'ref:1', $object: null }
    } }],
    personalContext: [], unresolvedScope: [{ documentId: evidence.documentId!, reasonCodes: ['DATE_UNKNOWN'] }],
    existingActions: [], knowledge: [], criteriaSets: [], partitionResults: []
  };
}

describe('成员综合资料无损传输', () => {
  it('完整还原数值、比较符、左右侧、日期精度、空值和所有依据，原包不变', () => {
    const source = fixture();
    const before = structuredClone(source);
    const transport = createMemberEvidenceTransport(source);
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(source);
    expect(source).toEqual(before);
    expect(transport.packet.format).toBe('member-evidence-table-v1');
    if (transport.packet.format !== 'member-evidence-table-v1') throw new Error('EXPECTED_LEGACY_PACKET');
    expect(transport.packet.quotes).toHaveLength(1);
    expect(JSON.stringify(transport.packet)).toContain('"$evidence":0');
    expect(JSON.stringify(transport.packet)).toContain('"$object"');
    const aliased = expandMemberEvidence(transport.packet);
    expect(aliased.identity).toEqual(source.identity);
    expect(aliased.facts[0]!.rawValue).toBe('≤5.0');
    expect(aliased.facts[0]!.evidenceIds[0]).toMatch(/^ref:/);
    expect(aliased.evidenceCatalog[0]!.documentId).not.toBe(aliased.evidenceCatalog[1]!.documentId);
  });

  it('按完整依据去重而非只看原文，相同文本的不同页和文件仍分别保留', () => {
    const source = fixture();
    const evidence = source.evidenceCatalog[0]!;
    const reordered = Object.fromEntries(Object.entries(evidence).reverse());
    source.trends[0]!.payload = { evidenceSources: [reordered, { ...evidence, locator: '第 3 页' }] };
    const transport = createMemberEvidenceTransport(source);
    expect(JSON.stringify(transport.packet)).toContain('"$evidence":0');
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(source);
  });

  it('预算不足时可为较小的混合字段包启用共享编码，保留顺序和可选检查条件', () => {
    const source = fixture();
    const fact = source.facts[0]!;
    source.facts = Array.from({ length: 100 }, (_, index) => ({ ...fact,
      observationId: `synthetic-observation-${String(index).padStart(5, '0')}`,
      ...(index % 2 ? { clinicalContext: { version: 1 as const, status: 'complete' as const,
        conditions: [{ sourceSpanId: source.evidenceCatalog[0]!.sourceSpanId!, quote: '原检查条件仅适用于所列日期及部位。' }] } } : {}) }));
    const legacy = createMemberEvidenceTransport(source);
    const shared = createMemberEvidenceTransport(source, true);
    expect(legacy.packet.format).toBe('member-evidence-table-v1');
    expect(shared.packet.format).toBe('member-evidence-table-v2');
    expect(Buffer.byteLength(JSON.stringify(shared.packet))).toBeLessThan(Buffer.byteLength(JSON.stringify(legacy.packet)));
    expect(expandMemberEvidence(shared.packet, shared.referenceIds)).toEqual(source);
    expect(shared.referenceIds).toEqual(legacy.referenceIds);
  });

  it('短编号只替换 ID 字段，不改正文；未知引用不能被伪造为有效依据', () => {
    const source = fixture();
    source.existingActions.push({ id: 'ref:1', title: '合成事项', detail: '', status: 'open', systemIds: [] });
    const transport = createMemberEvidenceTransport(source);
    expect(Object.keys(transport.referenceIds).every((id) => id.startsWith('ref2:'))).toBe(true);
    const original = {
      personId: source.identity.personId, text: source.evidenceCatalog[0]!.id,
      evidenceIds: [source.evidenceCatalog[0]!.id], counterEvidenceIds: [source.evidenceCatalog[1]!.id],
      trendIds: [source.trends[0]!.id], criteriaBasis: { requirements: [{ evidenceIds: [source.evidenceCatalog[0]!.id] }] }
    };
    const aliased = aliasMemberEvidenceReferences(original, transport.referenceIds);
    expect(aliased.text).toBe(original.text);
    expect(restoreMemberEvidenceReferences(aliased, transport.referenceIds)).toEqual(original);
    expect(restoreMemberEvidenceReferences({ evidenceIds: ['ref2:999999'], text: 'ref2:1' }, transport.referenceIds))
      .toEqual({ evidenceIds: ['ref2:999999'], text: 'ref2:1' });
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(source);
  });

  it('大量重复依据精简后仍保留全部记录，不靠截断满足输入容量', () => {
    const source = fixture();
    const evidence = source.evidenceCatalog[0]!;
    evidence.quote = '合成连续原文；'.repeat(500);
    source.trends = Array.from({ length: 300 }, (_, index) => ({
      id: `trend-long-synthetic-${String(index).padStart(10, '0')}`, systemIds: [],
      payload: { evidenceSources: [evidence], evidence: { quote: evidence.quote }, count: 1, value: `${index}` }
    }));
    const transport = createMemberEvidenceTransport(source);
    expect(JSON.stringify(source).length).toBeGreaterThan(1_048_576);
    expect(JSON.stringify(transport.packet).length).toBeLessThan(100_000);
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(source);
    expect(expandMemberEvidence(transport.packet).trends).toHaveLength(300);
  });

  it('容量检查在边界内允许完整发送，超限明确停止；不把普通错误当容量问题', () => {
    expect(() => assertAssessmentPromptFits('a'.repeat(MAX_ASSESSMENT_PROMPT_CHARS))).not.toThrow();
    expect(() => assertAssessmentPromptFits('a'.repeat(MAX_ASSESSMENT_PROMPT_CHARS + 1)))
      .toThrow('MEMBER_ASSESSMENT_INPUT_TOO_LARGE');
    expect(isAssessmentContextLimit(new Error('CODEX_CONTEXT_WINDOW_EXCEEDED'))).toBe(true);
    expect(isAssessmentContextLimit(new Error('CODEX_RPC_ERROR:-32602:Input exceeds the maximum length of 1048576 characters.'))).toBe(true);
    expect(isAssessmentContextLimit(new Error('NETWORK_ERROR'))).toBe(false);
    expect(isAssessmentContextLimit(new Error('CODEX_RPC_ERROR:-32602:invalid schema'))).toBe(false);
  });

  it('小包传输保持无损，生成与修复提示词登记结论条件对账后的签名', () => {
    const source = { evidenceCatalog: [], identity: { personId: 'synthetic-member' }, facts: [{
      observationId: 'synthetic-observation-0000000000001', rawValue: '≤5.0', bodySite: '左眼',
      clinicalDate: '2025-06', method: '未散瞳', conditions: ['既往结果；未见其他变化']
    }], personalContext: [{ id: 'synthetic-note-0000000000000000001', text: '合成补充，空腹情况未知' }] };
    const transport = createMemberEvidenceTransport(source);
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    expect(hash(JSON.stringify(transport))).toBe('69cebc749cc3b3e8370b44f125a8e99b7534e952f75d7149931e1778a637f39e');
    expect(hash(buildP02Prompt({}, transport.packet))).toBe('75aac240d41bb027f9f10370577852f19cf97acb9ab81bac4c8955743238cf64');
    expect(hash(buildP03Prompt({ stage: 'assessment' }, transport.packet, {})))
      .toBe('21ed4f0290fb2221688811d44790042292beaaefe0df822de76e4e557bddc6b5');
    expect(hash(buildComparisonCompletionPrompt({}, transport.packet)))
      .toBe('7eb828a1fa8f0abfe32ad8739d1146cbd01065ef3549335dcaceb57535d0f0bc');
  });

  it('大包共享完整重复背景，所有历史事实、同值两侧、跨系统关系和个人补充仍可逐字段还原', () => {
    const base = fixture();
    const context = '合成背景：原报告日期只用于资料所属时期；未散瞳，空腹情况未知，未见新增异常；不能替代单项检查日期。'.repeat(12);
    const facts = Array.from({ length: 1500 }, (_, i) => ({ ...base.facts[0]!,
      observationId: `synthetic-large-observation-${i.toString().padStart(6, '0')}`,
      documentId: `synthetic-large-document-${Math.floor(i / 50).toString().padStart(6, '0')}`,
      bodySite: i % 2 ? '右眼' : '左眼', rawValue: '≤5.0',
      clinicalDate: i < 750 ? '2024-06' : '2025-06',
      reportedAbnormalFlag: i % 2 ? 'normal' : 'unknown',
      conditions: [context], effectiveTime: { value: '2025-06', precision: 'month', basis: 'report', context },
      literal: { $s: 0, $v: 1, $r: [2, null], $object: '原数据字段' }
    }));
    const source = { ...base, analysisFormat: 'member-analysis-v2', facts,
      systemGroups: [{ observationIds: facts.map((f) => f.observationId), systemIds: ['metabolic', 'cardiovascular'] }],
      sourceContext: [{ observationIds: facts.map((f) => f.observationId), text: context }],
      personalContext: [{ evidenceId: 'synthetic-personal-context-00000001', text: '本人补充：近期睡眠不足，具体天数未知' }],
      existingActions: [{ id: 'synthetic-action-00000000000001', title: '已有事项', detail: '仅在原条件满足后回顾', status: 'open' }]
    };
    const original = JSON.stringify(source);
    const transport = createMemberEvidenceTransport(source);
    expect(transport.packet.format).toBe('member-evidence-table-v2');
    expect(original.length).toBeGreaterThan(MAX_ASSESSMENT_PROMPT_CHARS);
    expect(JSON.stringify(transport.packet).length).toBeLessThan(750_000);
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(source);
    expect(JSON.stringify(source)).toBe(original);
    const aliased = expandMemberEvidence<typeof source>(transport.packet);
    expect(aliased.facts).toHaveLength(1500);
    expect(new Set(aliased.facts.map((fact) => fact.observationId)).size).toBe(1500);
    expect(aliased.systemGroups[0]!.observationIds).toEqual(aliased.facts.map((fact) => fact.observationId));
    for (const prompt of [buildP02Prompt({}, transport.packet), buildP03Prompt({ stage: 'assessment' }, transport.packet, {}),
      buildComparisonCompletionPrompt({}, transport.packet)]) {
      expect(() => assertAssessmentPromptFits(prompt)).not.toThrow();
      expect(prompt).toContain('format=member-evidence-table-v2');
      expect(prompt).toContain('先递归展开 data');
      expect(prompt).toContain('一次完成跨系统综合');
      expect(prompt).toContain('facts.effectiveTime');
      expect(prompt).toContain('不能把 document 级时间套到历史列');
      expect(prompt).not.toContain('format=member-evidence-table-v1');
    }
  });

  it('共享包拒绝越界、循环、未知标记和缺列，不把损坏内容当作医疗值', () => {
    const packet: CompactMemberEvidenceV2 = {
      format: 'member-evidence-table-v2', strings: [], values: [], columns: [['evidenceCatalog']], data: { $r: [0, [[]]] }
    };
    expect(expandMemberEvidence(packet)).toEqual({ evidenceCatalog: [] });
    expect(() => expandMemberEvidence({ ...packet, data: { $s: 0 } })).toThrow('REFERENCE_INVALID');
    expect(() => expandMemberEvidence({ ...packet, values: [{ $v: 0 }], data: { $v: 0 } })).toThrow('CYCLE');
    expect(() => expandMemberEvidence({ ...packet, data: { $unknown: 0 } })).toThrow('TRANSPORT_INVALID');
    expect(() => expandMemberEvidence({ ...packet, data: { $r: [0, []] } })).toThrow('ROW_INVALID');
  });
});
