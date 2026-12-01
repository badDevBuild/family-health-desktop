import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import { bindNativePdfIntervalHeadings } from './direct-original-pdf-evidence.js';

const pageId = 'page';
const title = 'TIR 葡萄糖目标范围内时间';
const pdfTitle = 'TIR 4 葡萄糖⽬ 标范围内时间';
const readings = [
  '高 13.6% (2h54min)',
  '正常 82.9% (18h1min)',
  '低 3.5% (45min)'
];
const legends = [
  '高(>8.1mmol/L)', '≥8.1mmol/L 参考值（<28%）',
  '正常(4.4-8.1mmol/L)', '4.4-8.1mmol/L 参考值（>68%）',
  '低(＜4.4mmol/L)', '≤4.4mmol/L 参考值（<4%）'
];
const nativeText = [pdfTitle, ...readings, ...legends].join('\n');

function intervalReport(): DirectOriginalReadingResult {
  const oldHeading = { sourceSpanId: 'high-row', quote: title, sourceRole: 'primary' as const };
  const candidates: ObservationCandidate[] = [
    { key: 'normal-row', state: '正常', percent: '82.9', reference: '>68%' },
    { key: 'low-row', state: '低', percent: '3.5', reference: '<4%' }
  ].map(({ key, state, percent, reference }, index) => {
    const finding = { sourceSpanId: key, quote: readings[index + 1]!, sourceRole: 'primary' as const };
    return { localKey: key + '-candidate', originalName: 'TIR ' + state, standardNameCandidate: null,
      value: { kind: 'numeric', rawText: percent + '%', decimal: percent, comparator: 'eq' }, unitRaw: '%',
      referenceRangeRaw: reference, reportedAbnormalFlag: null, method: null, bodySite: null, specimen: null,
      clinicalDate: '2026-02-13', evidence: [finding],
      clinicalContext: { version: 1, status: 'complete', conditions: [{ sourceSpanId: 'date', quote: '监测起始 2026-02-13' }] },
      sourceBinding: { headingEvidence: [oldHeading], findingEvidence: [finding] }, issues: [] };
  });
  return {
    schemaVersion: 1, documentId: 'test-document', pageReadings: [{ sourceSpanId: pageId, status: 'read',
      resultInventory: candidates.map(candidate => ({ sourceSpanId: candidate.sourceBinding!.findingEvidence[0]!.sourceSpanId,
        candidateKeys: [candidate.localKey] })) }],
    sourceExcerpts: [
      { localKey: 'high-row', pageSourceSpanId: pageId, clarity: 'clear', role: 'finding', quote: title + ' ' + readings[0]! },
      { localKey: 'normal-row', pageSourceSpanId: pageId, clarity: 'clear', role: 'finding', quote: readings[1]! },
      { localKey: 'low-row', pageSourceSpanId: pageId, clarity: 'clear', role: 'finding', quote: readings[2]! },
      { localKey: 'date', pageSourceSpanId: pageId, clarity: 'clear', role: 'date', quote: '监测起始 2026-02-13' }
    ],
    extraction: { schemaVersion: 1, documentId: 'test-document', coveredSourceSpanIds: [pageId],
      subject: { reportedName: null, confidence: 'absent', evidence: [] }, candidates }
  };
}

describe('PDF 同页状态比例的独立栏目', () => {
  it('引用真实栏目与各自参考图例，保留结果、条件及清单', () => {
    const prior = intervalReport();
    const correction = bindNativePdfIntervalHeadings(prior, new Map([[pageId, nativeText]]));
    expect(correction?.reading.pageReadings).toEqual(prior.pageReadings);
    expect(correction?.reading.extraction.subject).toEqual(prior.extraction.subject);
    expect(correction?.added).toHaveLength(3);
    const added = correction!.reading.sourceExcerpts.filter(excerpt => correction!.added.includes(excerpt.localKey));
    const header = added.find(excerpt => excerpt.role === 'heading')!;
    expect(header.quote).toBe(pdfTitle);
    correction!.reading.extraction.candidates.forEach((candidate, index) => {
      const original = prior.extraction.candidates[index]!;
      const legend = added.find(excerpt => excerpt.localKey === candidate.evidence[1]!.sourceSpanId);
      expect(legend).toMatchObject({ role: 'context', quote: legends.slice(2 + index * 2, 4 + index * 2).join('\n') });
      expect(candidate).toEqual({ ...original,
        evidence: [...original.evidence, { sourceSpanId: legend!.localKey, quote: null }],
        sourceBinding: { ...original.sourceBinding, headingEvidence: [{ sourceSpanId: header.localKey, quote: null, sourceRole: 'primary' }] } });
    });
    expect(bindNativePdfIntervalHeadings(correction!.reading, new Map([[pageId, nativeText]]))).toBeUndefined();
  });

  it.each([
    ['重复标题', nativeText + '\n' + pdfTitle],
    ['重复状态行', nativeText + '\n' + readings[1]!],
    ['参考行边界值错位', nativeText.replace('4.4-8.1mmol/L 参考值', '4.4-9.1mmol/L 参考值')],
    ['数字内字形缺失', nativeText.replace('82.9%', '8 ' + String.fromCharCode(1) + ' 2.9%')],
    ['缺少独立参考图例', nativeText.replace(legends[3]!, '')]
  ])('缺少唯一对应时不重绑 %s', (_case, text) => {
    expect(bindNativePdfIntervalHeadings(intervalReport(), new Map([[pageId, text]]))).toBeUndefined();
  });

  it('保留参考限定词冲突和跨页借用的候选', () => {
    const reading = intervalReport();
    reading.extraction.candidates[0]!.referenceRangeRaw = '≥68%';
    reading.sourceExcerpts.find(source => source.localKey === 'low-row')!.pageSourceSpanId = 'another-page';
    expect(bindNativePdfIntervalHeadings(reading, new Map([[pageId, nativeText]]))).toBeUndefined();
  });
});
