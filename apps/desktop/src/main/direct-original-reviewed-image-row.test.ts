import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import type { DirectOriginalImageMapping, PdfTextLayout } from '@ingestion';
import { bindRepeatedImageTableRows, bindReviewedImageRowQuotes, locateRepeatedResultsInPdfImageBand,
  planReviewedImageRowQuotes, restoreRepeatedImageExcerptPage } from './direct-original-reviewed-image-row.js';
import { isDirectOriginalExplicitNoResult } from './direct-original-no-result.js';

const rowId = 'synthetic-row';
const pageId = 'synthetic-page';
const key = 'synthetic-candidate';
const ref = (quote: string | null) => ({ sourceSpanId: rowId, quote, sourceRole: 'primary' as const });

function fixture(label = '合成查体项目', result = '未见明确异常') {
  const candidate: ObservationCandidate = { localKey: key, originalName: label, standardNameCandidate: null,
    value: { kind: 'qualitative', rawText: result, category: 'normal' }, referenceRangeRaw: null, unitRaw: null,
    specimen: null, method: null, bodySite: null, clinicalDate: null, clinicalContext: null, reportedAbnormalFlag: null,
    evidence: [ref(null)], sourceBinding: { headingEvidence: [ref(label)], findingEvidence: [ref(null)] }, issues: [] };
  const original: DirectOriginalReadingResult = { schemaVersion: 1, documentId: 'synthetic-document',
    sourceExcerpts: [{ localKey: rowId, pageSourceSpanId: pageId, quote: `${label}\t${result}`, role: 'finding', clarity: 'clear' }],
    pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: [{ sourceSpanId: rowId, candidateKeys: [key] }] }],
    extraction: { schemaVersion: 1, documentId: 'synthetic-document', subject: { reportedName: null, confidence: 'absent', evidence: [] },
      reportMetadata: null, coveredSourceSpanIds: [pageId], candidates: [candidate] } };
  const reviewed = structuredClone(original);
  const replacement = reviewed.extraction.candidates[0]!;
  replacement.sourceBinding!.headingEvidence = [ref(null)];
  replacement.clinicalContext = { version: 1, status: 'complete', conditions: [] };
  replacement.value = { kind: 'qualitative', rawText: result, category: null };
  return { original, reviewed, replacement, label, result };
}

describe('复用两次原图确认的同行原句', () => {
  it('保留完整原行及原显示字段，恢复不重叠的窄栏目和结果引用', () => {
    const { original, reviewed, replacement, label, result } = fixture();
    const corrected = bindReviewedImageRowQuotes(original, reviewed, new Set([key]));
    expect(corrected.extraction.candidates[0]).toEqual({ ...replacement, sourceBinding: {
      ...replacement.sourceBinding, headingEvidence: [ref(label)], findingEvidence: [ref(result)]
    } });
    expect(corrected.sourceExcerpts).toBe(reviewed.sourceExcerpts);
    expect(corrected.pageReadings).toBe(reviewed.pageReadings);
  });

  it.each(['标题否定', '标题更正', '值更正', '日期更正', '同名多行', '重复结果', '遮挡', '页未读全',
    '分类不清', '跨页', '未复核'] as const)('%s 无法恢复引用', (mode) => {
      const { original, reviewed, replacement, label } = fixture();
      if (mode === '标题否定') replacement.sourceBinding!.headingEvidence = [];
      if (mode === '标题更正') replacement.sourceBinding!.headingEvidence = [ref('另一项')];
      if (mode === '值更正') replacement.value.rawText = '未排除异常';
      if (mode === '日期更正') replacement.clinicalDate = '2026-01-01';
      if (mode === '同名多行') reviewed.sourceExcerpts.push({ ...reviewed.sourceExcerpts[0]!,
        localKey: 'second-row', quote: `${label}\t另一结果` });
      if (mode === '重复结果') reviewed.extraction.candidates.push({ ...replacement, localKey: 'second-candidate', originalName: '另一项目' });
      if (mode === '遮挡') reviewed.sourceExcerpts[0]!.clarity = 'uncertain';
      if (mode === '页未读全') reviewed.pageReadings[0]!.status = 'partial';
      if (mode === '分类不清') reviewed.pageReadings[0]!.resultInventory![0]!.candidateKeys.push('another-candidate');
      if (mode === '跨页') reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'another-page';
      expect(bindReviewedImageRowQuotes(original, reviewed, new Set(mode === '未复核' ? [] : [key]))).toBe(reviewed);
    });

  it.each(['自愿弃查', '未检查', 'not performed', '无数据'])('原文 %s 保留作未完成记录', result => {
    const { original, reviewed } = fixture('合成项目', result);
    expect(bindReviewedImageRowQuotes(original, reviewed, new Set([key]))).toBe(reviewed);
  });

  it('初读已明确引用完整同行和结果原字时，保留左列名称与右列结果', () => {
    const { original, reviewed, result, label } = fixture();
    const candidate = original.extraction.candidates[0]!;
    candidate.evidence = [ref(original.sourceExcerpts[0]!.quote)];
    candidate.sourceBinding!.findingEvidence = [ref(result)];
    const fixed = bindReviewedImageRowQuotes(original,reviewed,new Set([key]));
    expect(fixed.extraction.candidates[0]!.sourceBinding).toEqual({ headingEvidence:[ref(label)], findingEvidence:[ref(result)] });
  });

  it.each(['只引名称','截取原值','换行失配','相近另一行'])('%s 仍缺独立同行证明', shape => {
    const { original, reviewed, result, label } = fixture();
    const candidate = original.extraction.candidates[0]!;
    candidate.evidence = [ref(original.sourceExcerpts[0]!.quote)];
    candidate.sourceBinding!.findingEvidence = [ref(result)];
    if (shape === '只引名称') candidate.evidence = [ref(label)];
    if (shape === '截取原值') candidate.sourceBinding!.findingEvidence = [ref(result.slice(0,-1))];
    if (shape === '换行失配') original.sourceExcerpts[0]!.quote = `${label}\n${result}`;
    if (shape === '相近另一行') reviewed.extraction.candidates[0]!.sourceBinding!.findingEvidence = [{ ...ref(null), sourceSpanId:'other' }];
    expect(bindReviewedImageRowQuotes(original,reviewed,new Set([key]))).toBe(reviewed);
  });
});

describe('PDF 同页重复结果的项目行归属', () => {
  function readings(result = '清晰可辨') {
    const { original, reviewed } = fixture('图层标记', result);
    const extraId = 'subdivision-row';
    const extraKey = 'subdivision-result';
    const extraName = '轮廓记录';
    for (const reading of [original, reviewed]) {
      const first = reading.extraction.candidates[0]!;
      const rekey = (entry: ReturnType<typeof ref>) => ({ ...entry, sourceSpanId: extraId });
      reading.extraction.candidates.push({ ...first, localKey: extraKey, originalName: extraName, evidence: [rekey(ref(null))],
        sourceBinding: { headingEvidence: [rekey(ref(reading === original ? extraName : null))],
          findingEvidence: [rekey(ref(reading === original ? result : null))] } });
      reading.pageReadings[0]!.resultInventory!.push({ sourceSpanId: extraId, candidateKeys: [extraKey] });
      reading.sourceExcerpts.push({ ...reading.sourceExcerpts[0]!, localKey: extraId, quote: `${extraName}\t${result}` });
    }
    return { original, reviewed, keys: new Set([key, extraKey]) };
  }

  async function originalPage(
    mode: 'intact' | 'missing_ink' | 'duplicate_row' | 'different_row' | 'outside_band' | 'reference_column' | 'adjacent_panel',
    check: (layout: PdfTextLayout, band: DirectOriginalImageMapping, full: DirectOriginalImageMapping) => Promise<void>,
    result = '清晰可辨'
  ) {
    const folder = await mkdtemp(join(tmpdir(), 'family-health-pdf-row-test-'));
    try {
      const canvas = createCanvas(500, 240);
      const pixels = canvas.getContext('2d');
      pixels.fillStyle = '#fff';
      pixels.fillRect(0, 0, 500, 240);
      const makeRow = (name: string, baseline: number) => ({
        baseline, ink: { top: baseline - 14, bottom: baseline + 2 },
        cells: [{ text: '区域甲', left: 25, right: 78 }, { text: name, left: 105, right: 155 },
          { text: result, left: 200, right: 260 }, { text: '附记', left: 320, right: 350 }]
      });
      const header = makeRow('项目', 32);
      header.cells[2]!.text = mode === 'reference_column' ? '参考范围' : '结果';
      const first = makeRow('图层标记', 62);
      const second = makeRow('轮廓记录', 104);
      const layout: PdfTextLayout = { pageHeight: 240, reviewTextCoverage: 'native_glyphs', rows: [header, first, second] };
      if (mode === 'duplicate_row') layout.rows.push(makeRow('图层标记', 184));
      if (mode === 'different_row') first.cells[2]!.text = '另一格';
      pixels.fillStyle = '#171717';
      for (const row of layout.rows) {
        for (const cell of row.cells) {
          if (mode !== 'missing_ink' || row !== first || cell !== row.cells[2]) {
            for (let x = cell.left + 2; x < cell.right - 3; x += 7) pixels.fillRect(x, row.baseline - 11, 3, 9);
          }
        }
      }
      if (mode === 'adjacent_panel') pixels.fillRect(185, first.ink.top, 1, first.ink.bottom - first.ink.top);
      const body = canvas.toBuffer('image/png');
      const path = join(folder, 'original.png');
      await writeFile(path, body);
      const full: DirectOriginalImageMapping = { inputKind: 'image', page: 1, path, width: 500, height: 240,
        sourceSpanId: pageId, mediaType: 'image/png', sha256: createHash('sha256').update(body).digest('hex') };
      const band = { ...full, rowBand: { pageImageSha256: full.sha256, pageImageHeight: 240, top: mode === 'outside_band' ? 79 : 45,
        bottom: 115, firstRow: mode === 'outside_band' ? 2 : 1, endRow: 3 } };
      await check(layout, band, full);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  it('从带前置区域列的陌生版式恢复两个相同结果的独立引用', async () => {
    const { original, reviewed, keys } = readings();
    await originalPage('intact', async (layout, band, full) => {
      expect(bindReviewedImageRowQuotes(original, reviewed, keys)).toBe(reviewed);
      const located = await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full);
      expect(located).toEqual(keys);
      const fixed = bindReviewedImageRowQuotes(original, reviewed, keys, located);
      expect(fixed.extraction.candidates.map(candidate => candidate.sourceBinding?.headingEvidence[0]?.quote))
        .toEqual(['图层标记', '轮廓记录']);
      expect(fixed.extraction.candidates.map(candidate => candidate.sourceBinding?.findingEvidence[0]?.quote))
        .toEqual(['清晰可辨', '清晰可辨']);
    });
  });

  it.each(['missing_ink', 'duplicate_row', 'different_row', 'outside_band', 'adjacent_panel'] as const)('%s 仍不认领该行', async mode => {
    const { original, reviewed, keys } = readings();
    await originalPage(mode, async (layout, band, full) => {
      const located = await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full);
      expect(located).toEqual(new Set(['subdivision-result']));
      const fixed = bindReviewedImageRowQuotes(original, reviewed, keys, located);
      expect(fixed.extraction.candidates[0]).toBe(reviewed.extraction.candidates[0]);
    });
  });

  it('参考栏与原结果分开', async () => {
    const { original, keys } = readings();
    await originalPage('reference_column', async (layout, band, full) => {
      expect(await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full)).toEqual(new Set());
    });
  });

  it('原印未做继续按原清单记录', async () => {
    const { original, reviewed, keys } = readings('未做');
    await originalPage('intact', async (layout, band, full) => {
      const located = await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full);
      expect(located.size).toBe(0);
      expect(bindReviewedImageRowQuotes(original, reviewed, keys, located)).toBe(reviewed);
    }, '未做');
  });

  it.each(['intact', 'missing_ink', 'duplicate_row', 'different_row', 'outside_band', 'reference_column', 'adjacent_panel'] as const)(
    '两次只引整行，%s 按 PDF 项目与结果格证明决定是否收窄', async mode => {
      const { original, reviewed, label, result } = fixture('图层标记', '清晰可辨');
      original.extraction.candidates[0]!.sourceBinding!.headingEvidence = [ref(null)];
      const keys = new Set([key]);
      const plan = planReviewedImageRowQuotes(original, reviewed, keys);
      expect(plan.wholeRowTargets).toEqual(keys);
      expect(plan.bind()).toBe(reviewed);
      await originalPage(mode, async (layout, band, full) => {
        expect(await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full)).toEqual(new Set());
        const located = await locateRepeatedResultsInPdfImageBand(original, keys, layout, band, full, undefined, undefined,
          plan.wholeRowTargets);
        if (mode !== 'intact') {
          expect(located.size).toBe(0);
          expect(plan.bind(located)).toBe(reviewed);
          return;
        }
        expect(located).toEqual(keys);
        const fixed = plan.bind(located);
        expect(fixed.extraction.candidates[0]!.sourceBinding).toEqual({
          headingEvidence: [ref(label)], findingEvidence: [ref(result)]
        });
        expect(fixed.sourceExcerpts).toBe(reviewed.sourceExcerpts);
        expect(fixed.pageReadings).toBe(reviewed.pageReadings);
      });
    });

  it.each(['列外日期', '整行差异', '另一印刷行', '否定状态'] as const)('仅有定位时，%s 依然保留待核或原状态', mode => {
    const { original, reviewed, replacement } = fixture('图层标记', mode === '否定状态' ? '未测' : '清晰可辨');
    const first = original.extraction.candidates[0]!;
    first.sourceBinding!.headingEvidence = [ref(null)];
    if (mode === '列外日期') first.clinicalDate = replacement.clinicalDate = '2026-01-01';
    if (mode === '整行差异') reviewed.sourceExcerpts[0]!.quote += '。';
    if (mode === '另一印刷行') replacement.sourceBinding!.findingEvidence[0]!.sourceSpanId = 'other-row';
    const located = new Set([key]);
    const plan = planReviewedImageRowQuotes(original, reviewed, located);
    expect(plan.wholeRowTargets.size).toBe(0);
    expect(plan.bind(located)).toBe(reviewed);
    if (mode === '否定状态') expect(isDirectOriginalExplicitNoResult(replacement, reviewed)).toBe(true);
  });
});

describe('同一图段的共同表格摘录', () => {
  function table() {
    const { original } = fixture('合成项目一', '未及');
    const first = original.extraction.candidates[0]!;
    first.sourceBinding!.headingEvidence = [ref(null)];
    const second: ObservationCandidate = { ...structuredClone(first), localKey: 'second', originalName: '合成项目二',
      value: { kind: 'text', rawText: '自愿弃查' } };
    const third: ObservationCandidate = { ...structuredClone(second), localKey: 'third', originalName: '合成项目三' };
    original.extraction.candidates.push(second, third);
    original.pageReadings[0]!.resultInventory!.push(...[second, third].map(candidate => ({
      sourceSpanId: rowId, candidateKeys: [candidate.localKey]
    })));
    original.sourceExcerpts[0]!.quote = '项目 结果\n合成项目一 未及\n合成项目二 自愿弃查\n合成项目三 自愿弃查';
    const reviewed = structuredClone(original);
    for (const candidate of reviewed.extraction.candidates) delete candidate.sourceBinding;
    return { original, reviewed, targets: new Set([key, 'second', 'third']) };
  }

  it('恢复原行并保留三个独立清单项，两个未做仍有各自原据', () => {
    const { original, reviewed, targets } = table();
    const fixed = bindRepeatedImageTableRows(original, reviewed, targets);
    const rows = fixed.pageReadings[0]!.resultInventory!;
    expect(new Set(rows.map(item => item.sourceSpanId)).size).toBe(3);
    expect(fixed.extraction.candidates.map(item => isDirectOriginalExplicitNoResult(item, fixed))).toEqual([false, true, true]);
    expect(fixed.sourceExcerpts.find(item => item.localKey === rows[0]!.sourceSpanId)?.quote).toBe('合成项目一 未及');
    expect(fixed.sourceExcerpts[0]).toEqual(original.sourceExcerpts[0]);
  });

  it.each(['同名行', '重复结果', '原字冲突', '错页', '清单重属', '不完整图段'] as const)('%s 无法拆出原行', mode => {
    const { original, reviewed } = table();
    if (mode === '同名行') for (const item of [original, reviewed])
      item.sourceExcerpts[0]!.quote += '\n合成项目一 另一结果';
    if (mode === '重复结果') for (const item of [original, reviewed])
      item.sourceExcerpts[0]!.quote += '\n合成项目四 未及';
    if (mode === '原字冲突') reviewed.sourceExcerpts[0]!.quote = reviewed.sourceExcerpts[0]!.quote.replace('未及', '触及');
    if (mode === '错页') reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'another-page';
    if (mode === '清单重属') reviewed.pageReadings[0]!.resultInventory!.push({ sourceSpanId: rowId, candidateKeys: [key] });
    if (mode === '不完整图段') reviewed.pageReadings[0]!.status = 'partial';
    expect(bindRepeatedImageTableRows(original, reviewed, new Set([key]))).toBe(reviewed);
  });

  it('只解析唯一输入图同一旧摘录的页占位符', () => {
    const { original } = table();
    const va = { k: rowId, ps: ['v', 0], q: original.sourceExcerpts[0]!.quote, ro: 'finding', cl: 'clear' };
    const wire = { contract: 'repair', payload: { byTarget: { [rowId]: { nt: 'excerpt', va } } } };
    expect(restoreRepeatedImageExcerptPage(wire, original, pageId)).toMatchObject({
      payload: { byTarget: { [rowId]: { va: { ps: pageId } } } }
    });
    expect(va.ps).toEqual(['v', 0]);
    for (const overrides of [{ ps: ['v', 1] }, { ps: 'another-page' }, { q: '改过的引文' }, { k: 'new' },
      { ro: 'heading' }, { cl: 'uncertain' }]) {
      expect(restoreRepeatedImageExcerptPage({
        contract: 'repair', payload: { byTarget: { [rowId]: { nt: 'excerpt', va: { ...va, ...overrides } } } }
      }, original, pageId)).toBeUndefined();
    }
  });
});
