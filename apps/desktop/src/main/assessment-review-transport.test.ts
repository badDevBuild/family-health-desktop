import { describe, expect, it } from 'vitest';
import { compactReviewMaterial, compactReviewMaterialV2, expandReviewMaterial } from './assessment-review-transport.js';
import { buildP03Prompt, buildP04Prompt } from './prompts/lean.js';

describe('复核资料无损传输', () => {
  it('新表示共享各不相同的长来源前缀，完整项目、标识、顺序和特殊字符逐字还原', () => {
    const source = { items: Array.from({ length: 200 }, (_, index) => ({
      id: `observation:${String(index).padStart(36, '0')}`,
      refs: Array.from({ length: 6 }, (_, slot) => `observation:${String(index).padStart(36, '0')}:revision:1:source:${slot}`),
      name: `合成项目${index}：左右、未散瞳、≤5.0`, value: null
    })), $p: [1, '原文并非传输标记'], empty: '', unicode: '🫀' };
    const before = structuredClone(source), legacy = compactReviewMaterial(source), next = compactReviewMaterialV2(source);
    expect(legacy.format).toBe('assessment-review-table-v1');
    expect(legacy).not.toHaveProperty('prefixes');
    expect(next.format).toBe('assessment-review-table-v2');
    expect(next.prefixes.length).toBeGreaterThan(0);
    expect(JSON.stringify(next).length).toBeLessThan(JSON.stringify(legacy).length * 0.8);
    expect(expandReviewMaterial(next)).toEqual(before);
    expect(expandReviewMaterial(legacy)).toEqual(before);
    expect(source).toEqual(before);
    expect(() => expandReviewMaterial({ ...next, data: { $p: [next.prefixes.length, 'x'] } })).toThrow('REFERENCE_INVALID');
    expect(() => expandReviewMaterial({ ...next, data: { $p: [0, 7] } })).toThrow('PREFIX_INVALID');
    expect(() => expandReviewMaterial({ ...legacy, data: { $p: [0, 'x'] } })).toThrow('PREFIX_INVALID');
  });
  it('大量重复日期和长来源编号共享存储，逐字段还原全部条件和跨系统引用', () => {
    const date = { value: '2026-01-02', role: 'reported', evidence: [{ id: 'date-source-'.repeat(12), quote: '合成报告日期原句。' }] };
    const quote = '合成表格完整上下文；左侧、未完成某检查、结果<7、否定条件均保留。'.repeat(35);
    const evidence = Array.from({ length: 900 }, (_, i) => ({ id: `synthetic-evidence-${i}-${'id'.repeat(36)}`,
      observationId: `observation-${i}`, documentId: 'same-document', quote, sourceTime: date }));
    const source = { sourceContext: { evidenceCatalog: evidence, factContexts: [], backgrounds: evidence.map((item) => ({
      quote, sourceTime: date, evidenceIds: [item.id] })) }, targetNodes: evidence.map((item, i) => ({
      id: `target-${i}`, node: { evidenceIds: [item.id], currentEvidenceIds: [item.id],
        previousEvidenceIds: [evidence[(i + 1) % evidence.length]!.id], systemIds: ['system-a', 'system-b'] }
    })) };
    const before = structuredClone(source);
    const packet = compactReviewMaterial(source);
    expect(JSON.stringify(source).length).toBeGreaterThan(1_000_000);
    expect(JSON.stringify(packet).length).toBeLessThan(650_000);
    expect(expandReviewMaterial(packet)).toEqual(before);
    expect(source).toEqual(before);
    const prompt = buildP04Prompt({ targets: ['target-0'] }, source.sourceContext, source.targetNodes);
    expect(prompt).toContain('REVIEW_MATERIAL=');
    expect(prompt.length).toBeLessThan(900_000);
    expect(expandReviewMaterial(JSON.parse(prompt.split('REVIEW_MATERIAL=')[1]!))).toEqual(source);
    const aggregateRepair = buildP03Prompt({ stage: 'assessment', targets: ['target-0'] }, source.sourceContext, source.targetNodes);
    expect(aggregateRepair.length).toBeLessThan(900_000);
    expect(expandReviewMaterial(JSON.parse(aggregateRepair.split('REVIEW_MATERIAL=')[1]!))).toEqual(source);
  });

  it('原文中的传输标记、空值、Unicode、数组顺序和同值不同字段均原样还原', () => {
    const value = { $s: 0, $v: { $r: [1, ['x']] }, text: '🫀\u3000左/右 < -0.75',
      rows: [{ value: null, side: 'left' }, { value: null, side: 'right' }], array: [false, 0, '', null] };
    expect(expandReviewMaterial(compactReviewMaterial(value))).toEqual(value);
  });

  it('不接受越界字典、坏行和循环共享值', () => {
    const packet = compactReviewMaterial({ value: 'synthetic' });
    expect(() => expandReviewMaterial({ ...packet, data: { $s: 9 } })).toThrow('REFERENCE_INVALID');
    expect(() => expandReviewMaterial({ ...packet, data: { $r: [0, []] } })).toThrow('ROW_INVALID');
    expect(() => expandReviewMaterial({ ...packet, values: [{ $v: 0 }], data: { $v: 0 } })).toThrow('CYCLE');
  });
});
