import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import type { PdfTextCell, PdfTextLayout } from '@ingestion';
import { describe, expect, it } from 'vitest';
import { bindReviewedPdfMergedResults } from './direct-original-pdf-merged-result.js';

const name = 'Field note';
const key = 'candidate';
const pageId = 'page';
const textA = 'Outer edge is regular.';
const textB = 'Surface detail is visible.';
const textC = 'The view is unbroken.';
const cell = (text: string, left: number, right: number): PdfTextCell => ({ text, left, right });

function scene(threeLines = false) {
  const literal = [textA, textB, ...(threeLines ? [textC] : [])].join(' ');
  const quote = name + ' ' + literal;
  const ref = (quote: string | null) => ({ sourceSpanId: 'finding-note', quote, sourceRole: 'primary' as const });
  const candidate: ObservationCandidate = { localKey: key, originalName: name, standardNameCandidate: null,
    value: { kind: 'text', rawText: literal }, unitRaw: null, referenceRangeRaw: null, method: null,
    specimen: null, reportedAbnormalFlag: null, bodySite: null, clinicalDate: null, clinicalContext: null,
    issues: [], evidence: [ref(quote)], sourceBinding: { headingEvidence: [ref(name)], findingEvidence: [ref(quote)] } };
  const initial: DirectOriginalReadingResult = { schemaVersion: 1, documentId: 'doc',
    sourceExcerpts: [{ localKey: 'finding-note', pageSourceSpanId: pageId, quote, role: 'finding', clarity: 'clear' }],
    pageReadings: [{ sourceSpanId: pageId, status: 'read',
      resultInventory: [{ sourceSpanId: 'finding-note', candidateKeys: [key] }] }],
    extraction: { schemaVersion: 1, documentId: 'doc', coveredSourceSpanIds: [pageId],
      subject: { reportedName: null, confidence: 'absent', evidence: [] }, candidates: [candidate] } };
  const reviewed = structuredClone(initial);
  const after = reviewed.extraction.candidates[0]!;
  after.evidence = [ref(null)];
  after.sourceBinding = { headingEvidence: [{ ...ref(null), duplicateBasis: 'report_structure' }], findingEvidence: [ref(null)] };
  const rows = [
    [cell('Item', 30, 50), cell('Result', 180, 212), cell('Unit', 360, 382), cell('Reference Range', 420, 497)],
    [cell('Lateral reach', 30, 102), cell('5', 180, 187), cell('mm', 360, 374), cell('4-8', 420, 435)],
    [cell('Shallow profile', 30, 110), cell('6', 180, 187), cell('mm', 360, 374), cell('4-8', 420, 435)],
    [cell(textA, 180, 298)],
    threeLines ? [cell(name, 30, 68), cell(textB, 180, 318)] : [cell(name, 30, 68)],
    [cell(threeLines ? textC : textB, 180, 319)],
    [cell('page footer', 297, 336)],
  ];
  const y = threeLines ? [22, 40, 58, 76, 94, 112, 165] : [22, 40, 58, 76, 85, 94, 165];
  const layout: PdfTextLayout = { pageHeight: 182, rows: rows.map((cells, i) => ({
    baseline: y[i]!, cells, ink: { top: y[i]! - 9, bottom: y[i]! + 2 },
  })), orderedGlyphBaselines: y };
  return { initial, reviewed, layout, literal, quote };
}

function bind(f: ReturnType<typeof scene>, rows = f.layout.rows.map(row => row.baseline), reviewed = [key]) {
  return bindReviewedPdfMergedResults(f.initial, f.reviewed, pageId, f.layout, new Set(rows), new Set(reviewed));
}

describe('合并项目栏与多行结果栏', () => {
  it.each([false, true])('两次图读一致时，保留完整原文并记录两格出处，标题同一基线 %s', three => {
    const f = scene(three);
    const result = bind(f)!;
    expect(result).toBeDefined();
    const candidate = result.reading.extraction.candidates[0]!;
    expect(candidate.value).toEqual(f.initial.extraction.candidates[0]!.value);
    expect(candidate.sourceBinding).toEqual({
      headingEvidence: [{ sourceSpanId: 'finding-note', quote: name, sourceRole: 'primary' }],
      findingEvidence: [{ sourceSpanId: 'finding-note', quote: f.literal, sourceRole: 'primary' }],
    });
    expect(result.reading.sourceExcerpts).toBe(f.reviewed.sourceExcerpts);
    expect(result.reading.pageReadings).toBe(f.reviewed.pageReadings);
    expect(result.locations.get('finding-note')).toEqual({ version: 1, top: 76, bottom: three ? 112 : 94 });
  });

  it.each([
    '嵌套标题', '行内附列', '多标题', '段落不居中', '结果落参考栏', '字跨到单位栏', '第二行遮挡',
    '列头遮挡', '重复整段', '不是同一原页', '标题行超出范围', '列头超出范围', '明确未做', '两次原字不同',
    '模型带附字段', '使用同一出处作另一项结果', '重复来源角色', '未同意替换',
  ] as const)('%s 时保留待核', problem => {
    const f = scene();
    const c = f.reviewed.extraction.candidates[0]!;
    const y = f.layout.rows.map(row => row.baseline);
    if (problem === '嵌套标题') f.layout.rows[3]!.cells = [cell(textA, 198, 319)];
    if (problem === '行内附列') f.layout.rows[3]!.cells.push(cell('other field', 360, 397));
    if (problem === '多标题') f.layout.rows.splice(5, 0, { baseline: 89, ink: { top: 81, bottom: 91 }, cells: [cell('Nested item', 30, 101)] });
    if (problem === '段落不居中') f.layout.rows[4]!.baseline = 78;
    if (problem === '结果落参考栏') f.layout.rows[3]!.cells = [cell(textA, 420, 548)];
    if (problem === '字跨到单位栏') f.layout.rows[3]!.cells[0]!.right = 362;
    if (problem === '第二行遮挡' || problem === '列头遮挡') {
      f.layout.orderedGlyphBaselines = y.filter(baseline => baseline !== (problem === '第二行遮挡' ? 94 : 22));
    }
    if (problem === '重复整段') {
      const di = 190;
      const duplicate = f.layout.rows.slice(0, 6).map(row => ({ baseline: row.baseline + di,
        ink: { top: row.ink!.top + di, bottom: row.ink!.bottom + di }, cells: row.cells }));
      f.layout.rows.push(...duplicate);
      f.layout.orderedGlyphBaselines = f.layout.rows.map(row => row.baseline);
      f.layout.pageHeight = 360;
    }
    if (problem === '不是同一原页') f.reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'another-page';
    if (problem === '标题行超出范围') y.splice(y.indexOf(85), 1);
    if (problem === '列头超出范围') y.splice(y.indexOf(22), 1);
    if (problem === '明确未做') {
      c.value = { kind: 'text', rawText: 'Not performed' };
      f.initial.extraction.candidates[0]!.value = c.value;
    }
    if (problem === '两次原字不同') f.reviewed.sourceExcerpts[0]!.quote += ' additional note';
    if (problem === '模型带附字段') c.unitRaw = f.initial.extraction.candidates[0]!.unitRaw = 'mm';
    if (problem === '使用同一出处作另一项结果') f.reviewed.extraction.candidates.push({ ...c, localKey: 'independent' });
    if (problem === '重复来源角色') c.sourceBinding!.headingEvidence[0]!.sourceRole = 'duplicate_source';
    expect(bind(f, problem === '重复整段' ? f.layout.rows.map(row => row.baseline) : y,
      problem === '未同意替换' ? [] : [key])).toBeUndefined();
  });
});
