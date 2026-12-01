import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import type { PdfTextLayout, PdfTextRow } from '@ingestion';
import { hasNativeReviewTextCoverage } from '../../../../packages/ingestion/src/pdf-text-layout.js';
import { cropFocusedReviewImage, focusedNativePdfSource } from './direct-original-focused-source.js';
import { verifyNativeDatedPdfRows } from './direct-original-pdf-evidence.js';

const pageId = 'synthetic-original-page';
const row = (baseline: number, ...cells: string[]): PdfTextRow => ({ baseline,
  cells: cells.map((value, index) => ({ text: value, left: index * 115 + 10, right: index * 115 + 10 + value.length * 5 })) });
const source = (localKey: string, quote: string, role: DirectOriginalSourceExcerpt['role'] = 'finding'): DirectOriginalSourceExcerpt =>
  ({ localKey, pageSourceSpanId: pageId, quote, role, clarity: 'clear' });

describe('P03 原页证据范围', () => {
  it('只提供待核原文及其列位置，保留日期、表头和未盘点行', () => {
    const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
      row(10, '检查日期：2026-02-12'), row(25, '项目', '结果', '单位', '参考范围'),
      row(40, '合成已核项', '9', 'U/L', '3~11'), row(55, '合成待核项', '5', 'U/L', '2~8'),
      row(70, '初读漏掉的一行', '6', 'U/L', '3~9')
    ] };
    const pending = source('e_pending', '合成待核项 5 U/L 2~8');
    const focused = focusedNativePdfSource(pageId, layout, new Set([40]), [pending]);
    expect(focused?.nativeText).toContain('检查日期：2026-02-12');
    expect(focused?.nativeText).toContain('项目\t结果\t单位\t参考范围');
    expect(focused?.nativeText).toContain('初读漏掉的一行');
    expect(focused?.nativeText).not.toContain('合成已核项');
    expect(focused?.rowGroups.map(group => group.map(entry => entry[0]))).toEqual([[10, 25], [55, 70]]);
    expect(focused?.locate(pending)).toEqual({ version: 1, top: 55, bottom: 55 });
    expect(focused?.locate(source('e_outside', '合成已核项 9 U/L 3~11'))).toBeUndefined();
    expect(focused?.locate(source('e_cross', '参考范围 合成待核项'))).toBeUndefined();
    expect(focused?.locate({ ...pending, pageSourceSpanId: 'other-page' })).toBeUndefined();
    expect(focusedNativePdfSource(pageId, { rows: layout.rows }, new Set(), [pending])).toBeUndefined();
    expect(focusedNativePdfSource(pageId, layout, new Set(), [{ ...pending, clarity: 'uncertain' }])).toBeUndefined();
    const duplicate = { ...layout, rows: [...layout.rows, row(85, '合成待核项', '5', 'U/L', '2~8')] };
    expect(focusedNativePdfSource(pageId, duplicate, new Set([85]), [pending])).toBeUndefined();
  });

  it('含嵌图、图形曲线或隐藏字形的 PDF 留给原图核对', () => {
    const plain = { fnArray: [OPS.beginText, OPS.showText, OPS.endText], argsArray: [[], [], []] };
    expect(hasNativeReviewTextCoverage(plain)).toBe(true);
    const appended = (operator: number, args: unknown[] = []) => ({
      fnArray: [...plain.fnArray, operator], argsArray: [...plain.argsArray, args]
    });
    expect(hasNativeReviewTextCoverage(appended(OPS.paintImageXObject))).toBe(false);
    expect(hasNativeReviewTextCoverage(appended(OPS.setTextRenderingMode, [3]))).toBe(false);
    expect(hasNativeReviewTextCoverage(appended(OPS.constructPath,
      [OPS.stroke, [new Float32Array([0, 5, 5, 2, 5, 10, 10, 10, 10, 5])], new Float32Array([5, 5, 10, 10])]))).toBe(false);
  });

  it('仅把完整字形覆盖的原页行段和同一页续表表头变为原生文字', () => {
    const layout: PdfTextLayout = { pageHeight: 120, nativeGlyphExclusions: [{ top: 1, bottom: 12 }],
      rows: [row(23, '项目', '单位', '结果', '参考区间'), row(43, '合成已核甲', 'U/L', '7', '3~8'),
        row(57, '合成待核乙', 'U/L', '≤9', '4~10'), row(90, '另一栏结果', 'mg/L', '3', '1~5')].map(item => ({
        ...item, ink: { top: item.baseline - 5, bottom: item.baseline + 2 }
      })) };
    const band = { firstRow: 1, endRow: 3, top: 70, bottom: 150, header: { top: 33, bottom: 55 },
      pageImageHeight: 240, pageImageSha256: 'a'.repeat(64) };
    const pending = source('e_p', '合成待核乙 U/L ≤9 4~10');
    const result = focusedNativePdfSource(pageId, layout, new Set([43]), [pending], band);
    expect(result?.nativeText).toEqual('项目\t单位\t结果\t参考区间\n\n合成待核乙\tU/L\t≤9\t4~10');
    expect(result?.locate(pending)).toEqual({ version: 1, top: 57, bottom: 57 });
    expect(result?.locate(source('header', '项目 单位 结果 参考区间', 'heading'))).toEqual({ version: 1, top: 23, bottom: 23 });
    expect(result?.locate(source('as-finding', '项目 单位 结果 参考区间'))).toBeUndefined();
    expect(result?.locate(source('outside', '另一栏结果 mg/L 3 1~5'))).toBeUndefined();
    expect(result?.locate(source('across', '参考区间 合成待核乙'))).toBeUndefined();

    for (const exclusion of [{ top: 72, bottom: 75 }, { top: 34, bottom: 36 }, { top: 18, bottom: 19 }]) {
      expect(focusedNativePdfSource(pageId, { ...layout, nativeGlyphExclusions: [exclusion] }, new Set(), [pending], band))
        .toBeUndefined();
    }
    const repeated = { ...layout, rows: [...layout.rows, { ...layout.rows[2]!, baseline: 105, ink: { top: 100, bottom: 107 } }] };
    expect(focusedNativePdfSource(pageId, repeated, new Set(), [pending], band)).toBeUndefined();
    expect(focusedNativePdfSource(pageId, layout, new Set(), [pending], { ...band, firstRow: 2 })).toBeUndefined();
  });

  it('扫描件仅裁去空白边缘，浅色像素、表头和原图坐标保全', async () => {
    const root = await mkdtemp(join(tmpdir(), 'family-health-focused-p03-synthetic-'));
    try {
      const canvas = createCanvas(250, 350);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 250, 350);
      ctx.fillStyle = '#111';
      ctx.fillRect(70, 90, 90, 15);
      ctx.fillRect(80, 150, 70, 90);
      ctx.fillStyle = '#fefefe';
      ctx.fillRect(41, 251, 1, 1);
      const file = join(root, 'scan.png');
      const bytes = canvas.toBuffer('image/png');
      await writeFile(file, bytes);
      const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
      const input = { inputKind: 'image' as const, page: 2, sourceSpanId: pageId, width: 250, height: 350,
        path: file, sha256: hash(bytes), mediaType: 'image/png' as const, rowBand: { top: 90, bottom: 440, firstRow: 2, endRow: 20,
          pageImageSha256: 'a'.repeat(64), pageImageHeight: 600 } };
      const crop = await cropFocusedReviewImage(input, root);
      expect(crop?.proof).toMatchObject({ originalImageSha256: 'a'.repeat(64), sourceImageSha256: input.sha256,
        originalWidth: 250, originalHeight: 600, left: 33, top: 172, right: 168, bottom: 350 });
      const croppedBytes = await readFile(crop!.image.path);
      expect(hash(croppedBytes)).toBe(crop?.image.sha256);
      const rendered = await loadImage(croppedBytes);
      const copy = createCanvas(rendered.width, rendered.height);
      copy.getContext('2d').drawImage(rendered, 0, 0);
      const expected = ctx.getImageData(33, 82, 135, 178).data;
      expect(Buffer.from(copy.getContext('2d').getImageData(0, 0, 135, 178).data)).toEqual(Buffer.from(expected));
      await expect(cropFocusedReviewImage({ ...input, sha256: 'b'.repeat(64) }, root)).rejects
        .toThrow('DIRECT_ORIGINAL_P03_IMAGE_HASH_MISMATCH');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

function twoDatedTables() {
  const inputDate = '2026-02-12';
  const timeRef = { sourceSpanId: 'missing_initial_date', quote: null };
  const page: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
    row(10, '合成检查甲'), row(25, '合成明细甲', '检查日期：2026-02-12', '检查医生：合成医师'),
    row(40, '项目', '结果', '单位', '参考范围'), row(55, '合成结果甲', '5', 'U/L', '2~10'),
    row(90, '合成检查乙'), row(105, '合成明细乙', '检查日期：2026-02-12', '检查医生：合成医师'),
    row(120, '项目', '结果', '单位', '参考范围'), row(135, '合成结果乙', '6', 'U/L', '3~9')
  ] };
  const candidates: ObservationCandidate[] = ['甲', '乙'].map((suffix, index) => {
    const finding = { sourceSpanId: `e_${index}`, quote: null };
    return { localKey: `c_${index}`, originalName: `合成结果${suffix}`, standardNameCandidate: null,
      value: { kind: 'numeric', rawText: String(5 + index), decimal: String(5 + index), comparator: 'eq' },
      unitRaw: 'U/L', referenceRangeRaw: index ? '3~9' : '2~10', reportedAbnormalFlag: null, specimen: null,
      method: null, bodySite: null, clinicalDate: inputDate, evidence: [finding, timeRef], issues: [],
      sourceBinding: { headingEvidence: [timeRef], findingEvidence: [finding] } };
  });
  const reading: DirectOriginalReadingResult = { schemaVersion: 1, documentId: 'synthetic-doc',
    sourceExcerpts: [source('e_0', '合成结果甲 5 U/L 2~10'), source('e_1', '合成结果乙 6 U/L 3~9')],
    pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: candidates.map((candidate, i) =>
      ({ candidateKeys: [candidate.localKey], sourceSpanId: `e_${i}` })) }],
    extraction: { schemaVersion: 1, documentId: 'synthetic-doc', subject: { confidence: 'absent', reportedName: null, evidence: [] },
      coveredSourceSpanIds: [pageId], candidates, reportMetadata: { reportKind: null, title: null, organization: null, campus: null,
        department: null, reportNumber: null, examItems: [], primaryClinicalTimeIndex: 0,
        times: [{ role: 'examined', precision: 'day', value: inputDate, evidence: [timeRef] }] } } };
  return { reading, page };
}

describe('P03 多栏检验页的逐行日期与结果核对', () => {
  it('同一天两个同页栏目独立证明日期、表头和结果；局部复核只能使用范围内的结果', () => {
    const { reading, page } = twoDatedTables();
    const layouts = new Map([[pageId, page]]);
    const proof = verifyNativeDatedPdfRows(reading, layouts);
    expect(proof?.candidateKeys).toEqual(['c_0', 'c_1']);
    expect(proof?.reading.extraction.candidates.map(candidate => candidate.value)).toEqual(reading.extraction.candidates.map(candidate => candidate.value));
    expect(proof?.reading.extraction.reportMetadata?.times[0]?.evidence
      .map(ref => proof.locations.get(ref.sourceSpanId)?.top)).toEqual([25, 105]);
    expect(verifyNativeDatedPdfRows(reading, layouts, new Map([[pageId, new Set([135])]]))?.candidateKeys).toEqual(['c_1']);
  });

  it('改日期、错值、参考跨列、重复原行及图文不完备不能取得程序核对', () => {
    const { reading, page } = twoDatedTables();
    const layouts = new Map([[pageId, page]]);
    const changed = (mutate: (candidate: ObservationCandidate) => void) => {
      const input = structuredClone(reading);
      mutate(input.extraction.candidates[0]!);
      return verifyNativeDatedPdfRows(input, layouts)?.candidateKeys;
    };
    expect(changed(candidate => { candidate.clinicalDate = '2026-02-13'; })).toEqual(['c_1']);
    expect(changed(candidate => { candidate.value = { kind: 'numeric', rawText: '2', decimal: '2', comparator: 'eq' }; })).toEqual(['c_1']);
    expect(changed(candidate => { candidate.referenceRangeRaw = '5'; })).toEqual(['c_1']);
    const duplicate = { ...page, rows: [...page.rows.slice(0, 4), row(70, '合成结果甲', '5', 'U/L', '2~10'), ...page.rows.slice(4)] };
    expect(verifyNativeDatedPdfRows(reading, new Map([[pageId, duplicate]]))?.candidateKeys).toEqual(['c_1']);
    expect(verifyNativeDatedPdfRows(reading, new Map([[pageId, { rows: page.rows }]]))).toBeUndefined();
  });
});
