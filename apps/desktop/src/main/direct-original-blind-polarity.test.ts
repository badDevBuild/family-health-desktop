import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult } from '@contracts';
import type { PreparedOriginalModelInput } from '@ingestion';
import { blindPolarityDiagnostics, blindPolarityPageInput, buildBlindPolarityPrompt,
  needsBlindPolarityReview, validateBlindPolarityReview, type BlindPolarityReview } from './direct-original-blind-polarity.js';

function fixture() {
  const reading = { documentId: 'synthetic-doc', sourceExcerpts: [{ localKey: 'e', pageSourceSpanId: 'page',
    quote: '合成抗体甲 8.4(阴性) 参考阴性<2.0' }], extraction: { candidates: [{ localKey: 'c', originalName: '合成抗体甲',
    value: { kind: 'qualitative', rawText: '阴性', category: 'negative' }, evidence: [{ sourceSpanId: 'e', quote: null }] }] }
  } as unknown as DirectOriginalReadingResult;
  const prepared = { originalSha256: 'a'.repeat(64), manifest: { spans: [{ id: 'page', documentId: 'synthetic-doc' }] },
    imageMappings: [{ sourceSpanId: 'page', page: 1, sha256: 'b'.repeat(64), path: '/synthetic-page.png' }] } as unknown as PreparedOriginalModelInput;
  const request = blindPolarityPageInput(prepared, 'page');
  const review: BlindPolarityReview = { version: 1, documentId: 'synthetic-doc', pageSourceSpanId: 'page', inputHash: request.inputHash,
    rows: [{ label: '合成抗体甲', location: '结果表第一行', resultText: '8.4(阳性)', referenceText: '阴性<2.0', readable: true }],
    complete: true, limitation: '' };
  return { reading, prepared, request, review };
}

describe('不含候选答案的原页定性对照', () => {
  it('盲读输入只绑定完整原页，不携带错误候选、摘录、参考阈值或医疗结果', () => {
    const f = fixture();
    expect(needsBlindPolarityReview(f.reading, 'page')).toBe(true);
    expect(needsBlindPolarityReview(f.reading, 'other-page')).toBe(false);
    const prompt = buildBlindPolarityPrompt(f.request);
    expect(prompt).not.toContain('8.4'); expect(prompt).not.toContain('合成抗体甲');
    expect(prompt).not.toContain('sourceExcerpts'); expect(prompt).not.toContain('candidates');
    expect(prompt).toContain('referenceText'); expect(f.request.imagePath).toBe('/synthetic-page.png');
    expect(validateBlindPolarityReview(f.review, f.request)).toEqual(f.review);
    expect(() => validateBlindPolarityReview({ ...f.review, pageSourceSpanId: 'other-page' }, f.request)).toThrow();
  });

  it('候选与quote共同错读，参考列相同也不能把结果列反向定性判为通过', () => {
    const f = fixture(), before = JSON.stringify(f.reading);
    const result = blindPolarityDiagnostics(f.review, f.reading);
    expect(result.failures.map(item => item.candidateKey)).toEqual(['c']);
    expect(result.gap).toBe(true);
    expect(JSON.stringify(result.diagnostics)).not.toContain('8.4');
    expect(JSON.stringify(f.reading)).toBe(before);
    f.reading.extraction.candidates[0]!.value = { kind: 'qualitative', rawText: '阳性', category: 'positive' };
    expect(blindPolarityDiagnostics(f.review, f.reading).failures).toEqual([]);
  });

  it('不根据高低推断阴阳性，字形不清、同标签多行和未见目标均保持争议', () => {
    const f = fixture(); f.review.rows[0]!.resultText = '8.4(阴性)';
    expect(blindPolarityDiagnostics(f.review, f.reading).failures).toEqual([]);
    f.review.rows[0]!.readable = false;
    expect(blindPolarityDiagnostics(f.review, f.reading).failures).toHaveLength(1);
    f.review.rows[0]!.readable = true; f.review.rows.push({ ...f.review.rows[0]!, location: '历史行' });
    expect(blindPolarityDiagnostics(f.review, f.reading).failures).toHaveLength(1);
    f.review.rows = [];
    expect(blindPolarityDiagnostics(f.review, f.reading).failures).toHaveLength(1);
  });
});
