import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import type { PdfTextLayout, PdfTextRow } from '@ingestion';
import { isDirectOriginalExplicitNoResult } from './direct-original-no-result.js';
import { bindReviewedPdfBandEvidence } from './direct-original-pdf-evidence.js';

const row = (baseline: number, cells: string[]): PdfTextRow => ({
  baseline, cells: cells.map((text, index) => ({ text, left: 12 + index * 112, right: 12 + index * 112 + text.length * 7 }))
});
const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
  row(30, ['项目甲', '合成结果甲', '-', '-']),
  row(50, ['项目乙', '合成结果乙', '-', '-']),
  row(70, ['其他', '合成同值', '-', '-']),
  row(87, ['小结', '合成小结']),
  row(110, ['【合成科室】']),
  row(126, ['项目', '结果']),
  row(146, ['其他', '合成同值']),
  row(166, ['项目丙', '自愿弃查']),
  row(186, ['项目丁', '未触及明显异常'])
] };
const page = 'synthetic-page';
function fixture(): DirectOriginalReadingResult {
  const candidates: ObservationCandidate[] = [];
  const sourceExcerpts: DirectOriginalReadingResult['sourceExcerpts'] = [];
  for (const [index, row] of layout.rows.entries()) {
    if ([4, 5].includes(index)) continue;
    const sourceSpanId = 'row-' + index;
    const ref = { sourceSpanId, quote: null };
    sourceExcerpts.push({ localKey: sourceSpanId, pageSourceSpanId: page, role: 'finding', clarity: 'clear',
      quote: row.cells.map(cell => cell.text).join(index % 2 === 0 ? ' ' : '\t') });
    candidates.push({
      localKey: 'candidate-' + index, originalName: row.cells[0]!.text, standardNameCandidate: null,
      value: { kind: 'text', rawText: row.cells[1]!.text },
      unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null, clinicalDate: null,
      bodySite: null, specimen: null, method: null, issues: [], evidence: [ref],
      sourceBinding: { headingEvidence: [ref], findingEvidence: [ref] }
    });
  }
  return {
    schemaVersion: 1, documentId: 'synthetic-document', sourceExcerpts,
    pageReadings: [{ sourceSpanId: page, status: 'read', resultInventory: candidates.map(c => ({
      sourceSpanId: c.evidence[0]!.sourceSpanId, candidateKeys: [c.localKey]
    })) }],
    extraction: { schemaVersion: 1, documentId: 'synthetic-document', coveredSourceSpanIds: [page],
      subject: { confidence: 'absent', reportedName: null, evidence: [] }, candidates }
  };
}
const bind = (reading: DirectOriginalReadingResult, physical = layout, baselines = new Set(physical.rows.map(row => row.baseline))) =>
  bindReviewedPdfBandEvidence(reading, new Map([[page, physical]]), new Set(reading.extraction.candidates.map(c => c.localKey)),
    new Map([[page, baselines]]));

describe('复核后从文字表重新绑定项目与结果', () => {
  it('保留续表双占位符、同名两行的实际位置和三种独立去向', () => {
    const original = fixture();
    const result = bind(original)!;
    const byKey = (key: number) => result.reading.extraction.candidates.find(c => c.localKey === 'candidate-' + key)!;
    const location = (key: number) => result.locations.get(byKey(key).evidence[0]!.sourceSpanId);
    expect(location(0)).toEqual({ version: 1, top: 30, bottom: 30, uniqueNameResultCells: true });
    expect(location(2)).toEqual({ version: 1, top: 70, bottom: 70 });
    expect(location(6)).toEqual({ version: 1, top: 146, bottom: 146 });
    expect(byKey(2).sourceBinding!.headingEvidence[0]!.quote).toBe('其他');
    expect(byKey(6).sourceBinding!.findingEvidence[0]!.quote).toBe('合成同值');
    expect(byKey(2).value).toEqual(byKey(6).value);
    expect(byKey(3)).toEqual(original.extraction.candidates[3]);
    expect(byKey(7).value).toEqual({ kind: 'unknown', rawText: '自愿弃查', reason: 'not_performed' });
    expect(isDirectOriginalExplicitNoResult(byKey(7), result.reading)).toBe(true);
    expect(result.reading.pageReadings[0]!.resultInventory?.find(x => x.candidateKeys[0] === 'candidate-7')?.sourceSpanId)
      .toBe(byKey(7).sourceBinding!.findingEvidence[0]!.sourceSpanId);
  });
  it('原值、日期、回执页带或完整原行存在歧义时保留候选', () => {
    const raw = fixture();
    const c = raw.extraction.candidates[0]!;
    c.clinicalDate = '2026-01-12';
    expect(bind(raw)!.reading.extraction.candidates[0]).toEqual(c);
    c.clinicalDate = null;
    c.value.rawText = '合成结果不同';
    expect(bind(raw)!.reading.extraction.candidates[0]).toEqual(c);
    c.value.rawText = '合成结果甲';
    expect(bind(raw, layout, new Set([146, 166, 186]))!.reading.extraction.candidates[0]).toEqual(c);
    const repeated = { ...layout, rows: [...layout.rows, row(220, ['项目甲', '合成结果甲', '-', '-'])] };
    expect(bind(raw, repeated)!.reading.extraction.candidates[0]).toEqual(c);
    expect(bind(raw, { rows: layout.rows })).toBeUndefined();
  });
});
