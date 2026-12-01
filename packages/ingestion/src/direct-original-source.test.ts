import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import iconv from 'iconv-lite';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourceManifestSchema } from '@contracts';
import * as ingestion from './index.js';
import {
  computeTallImageSlices,
  DIRECT_ORIGINAL_NORMALIZER_VERSION,
  planOriginalPageRead,
  planPdfRowBands,
  planRasterRowBands,
  prepareDirectOriginalReport,
  prepareOriginalModelInput,
  prepareOriginalSource,
  renderDirectOriginalPdfRowBands,
  type DirectOriginalSourceInput
} from './direct-original-source.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function base(bytes: Uint8Array, displayName: string): DirectOriginalSourceInput {
  return { bytes, displayName, sha256: digest(bytes), documentId: 'synthetic-document',
    sourceObjectId: 'synthetic-source', createdAt: '2026-01-01T00:00:00Z' };
}
function outputRoot() {
  const path = mkdtempSync(join(tmpdir(), 'family-health-direct-test-'));
  roots.push(path);
  return path;
}

/** 纯合成 PDF：可包含文字、空白页和不同页面图形，不调用任何识别引擎。 */
function pdfFixture(pageCount: number, nativeText = false): Uint8Array {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pageCount} >>`];
  for (let page = 0; page < pageCount; page += 1) {
    const content = nativeText ? `BT /F1 12 Tf 10 130 Td (Synthetic original page ${page + 1}) Tj ET`
      : page % 2 === 0 ? `q 0 0 0 rg 10 ${20 + page} 30 12 re f Q` : '';
    const font = nativeText ? `/Resources << /Font << /F1 ${3 + pageCount * 2} 0 R >> >>` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${nativeText ? 220 : 120} 160] ${font} /Contents ${4 + page * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  if (nativeText) objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}
async function docxFixture() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>合成全文</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>合成表格</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('原件完整模型输入的纯技术准备', () => {
  it('截断后的扫描页只在连续空白行裁切，并完整保留原始像素范围', async () => {
    const canvas = createCanvas(320, 600);
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 320, 600);
    context.fillStyle = 'black';
    context.fillRect(20, 20, 280, 267);
    context.fillRect(20, 303, 280, 277);
    const bytes = canvas.toBuffer('image/png');
    const path = join(outputRoot(), 'scan.png');
    writeFileSync(path, bytes);
    const mapping = { inputKind: 'image' as const, mediaType: 'image/png' as const, path, sha256: digest(bytes),
      width: 320, height: 600, page: 1, sourceSpanId: 'synthetic-page' };
    expect(await planRasterRowBands(mapping)).toEqual([
      { top: 0, bottom: 295, firstRow: 0, endRow: 295 },
      { top: 295, bottom: 600, firstRow: 295, endRow: 600 }
    ]);
  });

  it('在连续印出的结果跨行时保持同一个行段', () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ baseline: 20 + index * 19,
      ink: { top: 10 + index * 19, bottom: 22 + index * 19 },
      cells: [{ text: '合成项目', left: 20, right: 45 }, { text: '8', left: 50, right: 55 }] }));
    rows[20]!.cells = [{ text: '续行结果 <0.25', left: 20, right: 60 }];
    const bands = planPdfRowBands({ pageHeight: 800, rows }, 800);
    expect(bands).toHaveLength(2);
    expect(bands.some(band => band.firstRow <= 19 && band.endRow > 20)).toBe(true);
    expect(bands[0]!.top).toBe(0);
    expect(bands[1]!.top).toBe(bands[0]!.bottom);
    expect(bands[1]!.bottom).toBe(800);
  });

  it('首次读取按输出预算和结果列的数量裁切，保留续行、原表头和物理坐标', async () => {
    const width = 490;
    const height = 930;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    const rows = Array.from({ length: 34 }, (_, index) => ({
      baseline: 28 + index * 25,
      ink: { top: 17 + index * 25, bottom: 30 + index * 25 },
      cells: [10, 125, 235, 335].map((left, column) => ({
        left, right: left + 35,
        text: index === 0 ? ['项目', '本次', '上次', '单位'][column]! : ['合成结果', '42.8', '48.5', 'mmol/L'][column]!
      }))
    }));
    rows[17]!.cells = [{ text: '同一个项目的续行说明', left: 125, right: 250 }];
    ctx.fillStyle = '#000';
    for (const row of rows) for (const cell of row.cells) {
      ctx.fillRect(cell.left, row.ink.top, cell.right - cell.left, row.ink.bottom - row.ink.top);
    }
    const bytes = canvas.toBuffer('image/png');
    const path = join(outputRoot(), 'synthetic-table.png');
    writeFileSync(path, bytes);
    const image = { inputKind: 'image' as const, mediaType: 'image/png' as const, path, sha256: digest(bytes), width, height,
      page: 7, sourceSpanId: 'synthetic-table-original-page' };
    const plan = await planOriginalPageRead(image, 24_576, { pageHeight: height, rows });
    expect(plan.bands).toHaveLength(2);
    expect(plan.bands[0]).toMatchObject({ firstRow: 0, top: 0 });
    expect(plan.bands[1]).toMatchObject({ firstRow: plan.bands[0]!.endRow, endRow: rows.length, top: plan.bands[0]!.bottom,
      bottom: height, header: rows[0]!.ink });
    expect(plan.bands[1]!.firstRow).not.toBe(17);
    expect((await planOriginalPageRead(image, 90_000, { pageHeight: height, rows })).bands).toEqual([]);
    const rendered = await renderDirectOriginalPdfRowBands(image, plan.bands, outputRoot());
    expect(rendered.every(view => view.page === 7 && view.sourceSpanId === image.sourceSpanId
      && view.rowBand?.pageImageSha256 === image.sha256)).toBe(true);
    const second = rendered[1]!;
    const actual = createCanvas(width, second.height).getContext('2d');
    actual.drawImage(await loadImage(second.path), 0, 0);
    const band = second.rowBand!;
    const primaryHeight = band.bottom - band.top;
    const actualPixels = Buffer.from(actual.getImageData(0, second.height - primaryHeight, width, primaryHeight).data);
    const originalPixels = Buffer.from(ctx.getImageData(0, band.top, width, primaryHeight).data);
    expect(actualPixels.equals(originalPixels)).toBe(true);
  });

  it('扫描密集表只在分开的可见区块间裁切，连续表格与图块保持完整', async () => {
    const width = 420;
    const height = 1_120;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000';
    ctx.fillRect(40, 45, 320, 3);
    const drawRows = (offset: number) => {
      for (let row = 0; row < 38; row++) for (const left of [45, 130, 230, 320]) {
        ctx.fillRect(left, 61 + row * 24 + (row >= 19 ? offset : 0), 28, 12);
      }
    };
    const makeMapping = (name: string) => {
      const bytes = canvas.toBuffer('image/png');
      const path = join(outputRoot(), name);
      writeFileSync(path, bytes);
      return { inputKind: 'image' as const, mediaType: 'image/png' as const, path, sha256: digest(bytes),
        width, height, page: 3, sourceSpanId: 'synthetic-scan-page' };
    };
    drawRows(0);
    expect((await planOriginalPageRead(makeMapping('single-table.png'), 24_576)).bands).toEqual([]);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 60, width, height - 60);
    ctx.fillStyle = '#000';
    drawRows(100);
    const plan = await planOriginalPageRead(makeMapping('separate-tables.png'), 24_576);
    expect(plan.bands).toHaveLength(2);
    const [first, second] = plan.bands;
    expect(second).toEqual({ top: first!.bottom, firstRow: first!.endRow, bottom: height, endRow: height });
    expect(ctx.getImageData(0, second!.top - 1, width, 3).data.every(color => color === 255)).toBe(true);
    expect((await planOriginalPageRead(makeMapping('vector-chart.png'), 24_576, undefined, '图例  甲\n竖排单位 乙\n甲 58.0')).bands)
      .toEqual([]);
    ctx.fillRect(92, 40, 210, 950);
    expect((await planOriginalPageRead(makeMapping('continuous.png'), 24_576)).bands).toEqual([]);
  });

  it('只生成未识别的逐页骨架，ID稳定且技术覆盖不代表文字已读', async () => {
    const input = base(pdfFixture(3), '合成.pdf');
    const first = await prepareOriginalSource(input);
    const second = await prepareOriginalSource({ ...input, createdAt: '2026-01-02T00:00:00Z' });
    expect(first.manifest.normalizerVersion).toBe(DIRECT_ORIGINAL_NORMALIZER_VERSION);
    expect(first.manifest.coveredUnitIndexes).toEqual([0, 1, 2]);
    expect(first.manifest.spans.map((span) => span.id)).toEqual(second.manifest.spans.map((span) => span.id));
    expect(first.manifest.spans.every((span, index) => span.quote === null && span.readability === 'unreadable'
      && span.spanKind === 'image' && span.page === index + 1 && span.blockId === `direct-original-page:${index + 1}`
      && span.visualEvidence === undefined && span.modelEvidence === undefined)).toBe(true);
    expect(first.manifest.sha256).toBe(input.sha256);
    expect(sourceManifestSchema.parse(first.manifest)).toEqual(first.manifest);
  });

  it('超过旧8图限制的PDF也完整渲染所有10页，不跳过空白页', async () => {
    const outputDirectory = outputRoot();
    const prepared = await prepareDirectOriginalReport({ ...base(pdfFixture(10), '全部十页.pdf'), outputDirectory });
    expect(prepared.imagePaths).toHaveLength(10);
    expect(prepared.imageMappings.every(image => image.width === 480 && image.height === 640)).toBe(true);
    expect(prepared.unitMappings.map((unit) => unit.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(prepared.imageMappings.every((image, index) => image.sourceSpanId === prepared.manifest.spans[index]!.id
      && existsSync(image.path) && digest(readFileSync(image.path)) === image.sha256)).toBe(true);
    expect(prepared.nativeText).toBeUndefined();
    expect(prepared.pdfPageTexts).toBeUndefined();
    expect(statSync(prepared.tempRoot).mode & 0o777).toBe(0o700);
    expect(statSync(prepared.imagePaths[0]!).mode & 0o777).toBe(0o600);
    await prepared.cleanup();
    expect(existsSync(prepared.tempRoot)).toBe(false);
    expect(existsSync(outputDirectory)).toBe(true);
  });

  it('文字型PDF传完整原页图像和对应页的内嵌辅助文字', async () => {
    const prepared = await prepareDirectOriginalReport({ ...base(pdfFixture(2, true), '文字型原件.pdf'), outputDirectory: outputRoot() });
    expect(prepared.imagePaths).toHaveLength(2);
    expect(prepared.nativeText).toBeUndefined();
    expect(prepared.pdfPageTexts).toEqual([1, 2].map(page => ({ page, nativeText: `Synthetic original page ${page}`,
      layout: { pageHeight: 160, reviewTextCoverage: 'native_glyphs', rows: [{ baseline: 30, ink: { top: 18, bottom: 30 + 12 * 0.24 },
        cells: [{ text: `Synthetic original page ${page}`, left: 10, right: expect.any(Number) }] }] } })));
    expect(prepared.manifest.spans.every((span) => span.quote === null && span.readability === 'unreadable')).toBe(true);
    expect(prepared.unitMappings.every((unit) => unit.inputKind === 'image')).toBe(true);
    await prepared.cleanup();
  });

  it('HEIC安全转换全部原始图像，没有本机识别文字', async () => {
    const bytes = Buffer.from('AAAAGGZ0eXBoZWljAAAAAGhlaWNtaWYxAAABr21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAQ9pcHJwAAAA7WlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAABAAAAAQAAAAoY2xhcAAAAAQAAAABAAAAAwAAAAEAAAAAAAAAAf/AAAAAgAAAAAAACWlyb3QAAAAAEHBpeGkAAAAAAwgICAAAAHFodmNDAQNwAAAAsAAAAAAAHvAA/P34+AAACwOgAAEAF0ABDAH//wNwAAADALAAAAMAAAMAHnAkoQABACNCAQEDcAAAAwCwAAADAAADAB6gFCBBwJ8P4h7kWVTcCAgYAqIAAQAJRAHAYXLIRFNkAAAAGmlwbWEAAAAAAAAAAQABB4ECAwaHhIUAAAAeaWxvYwAAAABEAAABAAEAAAABAAAB1wAAAEUAAAABbWRhdAAAAAAAAABVAAAAQSgBr6NVGtO03irNKNGr+RnwN9dC8Tv/23M/eNx5+nP2EVvRH8i/PMqtZeesZ8bcpCYLQv/4eT5HcriCgCkb9vjb', 'base64');
    const prepared = await prepareDirectOriginalReport({ ...base(bytes, '合成颜色.heic'), outputDirectory: outputRoot() });
    expect(prepared.totalUnits).toBe(1);
    expect(prepared.imageMappings).toHaveLength(1);
    expect(prepared.imageMappings[0]).toMatchObject({ page: 1, mediaType: 'image/png', width: 4, height: 3 });
    expect(prepared.imageMappings[0]?.sha256).not.toBe(prepared.originalSha256);
    expect(prepared.manifest.spans[0]?.visualEvidence).toBeUndefined();
    await prepared.cleanup();
  });

  it.each(['png', 'jpeg'] as const)('%s保留原始像素文件字节，不做图像编辑或OCR', async (kind) => {
    const canvas = createCanvas(32, 48);
    const bytes = kind === 'png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg');
    const prepared = await prepareDirectOriginalReport({ ...base(bytes, kind === 'png' ? '原件.png' : '原件.jpg'), outputDirectory: outputRoot() });
    expect(readFileSync(prepared.imagePaths[0]!)).toEqual(bytes);
    expect(prepared.imageMappings[0]).toMatchObject({ width: 32, height: 48, sha256: digest(bytes), page: 1 });
    expect(prepared.manifest.spans[0]?.quote).toBeNull();
    await prepared.cleanup();
  });

  it('TXT完整保留空白行、比较符和全文，不切段也不把本机解码当识别事实', async () => {
    const text = '\r\n合成原文 <2.00E＋02\r\n\r\n' + '任意技术文字\n'.repeat(500) + '最后一行\r\n';
    const prepared = await prepareDirectOriginalReport({ ...base(Buffer.from(text), '完整.txt'), outputDirectory: outputRoot() });
    expect(prepared.nativeText).toBe(text);
    expect(prepared.totalUnits).toBe(1);
    expect(prepared.imagePaths).toEqual([]);
    expect(prepared.unitMappings).toEqual([{ page: 1, sourceSpanId: prepared.manifest.spans[0]!.id, inputKind: 'native_text' }]);
    expect(prepared.manifest.spans[0]?.quote).toBeNull();
    await prepared.cleanup();
  });

  it('不把本机解码乱码静默交给模型', async () => {
    await expect(prepareOriginalSource(base(Uint8Array.from([0x81, 0x81, 0x81]), '乱码.txt'))).rejects.toThrow();
  });

  it('无外部 LibreOffice 时 DOCX 与旧版 DOC 自动走内置跨平台分页光栅化（并支持可选 htmlToPdfConverter 注入）', async () => {
    const docxBytes = await docxFixture();
    const preparedDocx = await prepareDirectOriginalReport({ ...base(docxBytes, '原件.docx'), outputDirectory: outputRoot() });
    expect(preparedDocx.totalUnits).toBeGreaterThanOrEqual(1);
    expect(preparedDocx.imagePaths).toHaveLength(preparedDocx.totalUnits);
    expect(preparedDocx.originalSha256).toBe(digest(docxBytes));
    expect(preparedDocx.convertedViewSha256).toBeDefined();
    expect(preparedDocx.convertedViewSha256).not.toBe(preparedDocx.originalSha256);
    expect(preparedDocx.nativeText).toBeUndefined();
    expect(preparedDocx.officePageTexts?.[0]?.nativeText).toContain('合成全文');
    expect(preparedDocx.officePageTexts?.[0]?.nativeText).toContain('合成表格');
    expect(preparedDocx.manifest.spans.every((span) => span.quote === null && span.readability === 'unreadable')).toBe(true);
    expect(preparedDocx.manifest.conversionWarnings).toContain('builtin_office_canvas_view');
    expect(preparedDocx.manifest.conversionWarnings).toContain('word_layout_may_differ_from_original');
    await preparedDocx.cleanup();

    // 旧版 Word 97-2003 二进制 .doc（含“合成检验报告”与“谷丙转氨酶 28 U/L”）
    const legacyDocGzBase64 =
      'H4sIAAAAAAACE+2cTUwTQRTH/7v9oEU+FkQs4EdFok00iiKRgzE0IioaQKnxTAUsSQsGQeXGxcQDiRIPJsbEQORkYmIkXkXvKhcOcMKjxsRKYgwmdn0zO5XSgrTEyNf7NW9ndqYzb/pmZmdns68THwpmhl+UfkQSJ2FDzHTDmZCmkeyJnxjAXpUWM01TJHlJTGZd8WX0jerQaOFrq5cLqFM10fE+kjy0EViCYvEFtNy2pAh/xzTzl43HCcvjiDobwfKI7xQhfV6R5JC8VWGcrySfsXpM0ZTy6vPn0yTbwKx13ieNI4ZZ+7gCRnA8NPhoNNgQyMXxwZLG8D1f+OaQF0dRQyv6ZRzGBeSyoTYqYo1Xa/2PKJtjo5HT1GDDRZJTDR4gf/6sEtUuDXpi//9MLPidbbexcNDt8dMo/BVWzK9RzOp/n5Ots0nR2ASbm0LkI5uGQSeFOmzycwyo/WbqIqTLQyO60YMIWuWeXJe7bLGYiKWkWS0nkbNue2rdJ+CvnTWHKRRPCurQjg6qpY/q6aU7y2aK95Bck8frCFFaPenqotxkitRzAvGcSR7VVcuu7mBE3JEQFxc03VhQ2HqSJQqccd5Pa9gHyCgRavQNalgjhbcovEQNFKboovxqqkdPo54W9FOZIJUUBqxKU7ufzNKpjF6VcYvFwzg7Kl13PYhOUCNDsvz0+fA+IakzX5PndtgMLSU1nuK1IWrwjFkho87xrDGMYQCFlf++djEOy+enIPWTi03OMAzDMAzDMMxCYrSjtmen7i5FysydJ7NzTSHj2ZALB/a/nBL7Fo/KE2KojcenX2xHhmEYhmEYhmEYhlmv+3998t3k40NlxoOHtP8/OPec9/8MwzAMwzAMwzAMsz7R1B7eBuvlePEWvXhTPgvW/zq4Kcwm2QLLu1l4guaR5Kv8AggfAmArrBfthad6Mcl2lV9CYSlJGckOkp0ku0h2q3wh5QnxGP8lw39FODR0S3+M09Lzogf9GY2fYji0eF1iDDndlkvEuJVdv1iZCpIBFT+CAFoRRBjtKxq/eTR6E39POmXkq/HKk+GK9G5pQx2FV9En3ScW80BZilLomphDmehHgn4HWqTWiPSG6cc50t7xx+OmF53SI2ZpfKRfV3M3Xf3GAv3Jvzyz9tSQ/kzt70nQzzAMw6wOvwGKOlG5AEwAAA==';
    const legacyDocBytes = gunzipSync(Buffer.from(legacyDocGzBase64, 'base64'));
    const preparedDoc = await prepareDirectOriginalReport({
      ...base(legacyDocBytes, '旧版检验单.doc'),
      legacyDocConverter: {
        convert: async () => { throw new Error('LEGACY_DOC_CONVERTER_MISSING'); }
      },
      outputDirectory: outputRoot()
    });
    expect(preparedDoc.totalUnits).toBe(1);
    expect(preparedDoc.imageMappings[0]).toMatchObject({ page: 1, mediaType: 'image/png', width: 1240, height: 1754 });
    expect(preparedDoc.officePageTexts?.[0]?.nativeText).toContain('合成检验报告');
    expect(preparedDoc.officePageTexts?.[0]?.nativeText).toContain('谷丙转氨酶');
    await preparedDoc.cleanup();

    // 验证可选注入 htmlToPdfConverter 回调路径
    const htmlToPdfConverter = vi.fn(async (html: string, kind: 'doc' | 'docx') => {
      expect(kind).toBe('docx');
      expect(html).toContain('<table>');
      return pdfFixture(2);
    });
    const viaHtmlPdf = await prepareDirectOriginalReport({
      ...base(docxBytes, '打印转换.docx'),
      htmlToPdfConverter,
      outputDirectory: outputRoot()
    });
    expect(htmlToPdfConverter).toHaveBeenCalledOnce();
    expect(viaHtmlPdf.totalUnits).toBe(2);
    expect(viaHtmlPdf.manifest.conversionWarnings).toContain('converted_view:builtin-html-pdf:1.0');
    await viaHtmlPdf.cleanup();
  });

  it('手机微信超长截图自动按 15% 纵向重叠切分为清晰虚拟页，不压成马赛克也不切断文字', async () => {
    const slices = computeTallImageSlices(800, 3_600);
    // sliceHeight = 1280, overlap = 192, stride = 1088 => y = 0..1280, 1088..2368, 2176..3456, 3264..3600
    expect(slices).toEqual([
      { page: 1, y: 0, height: 1_280 },
      { page: 2, y: 1_088, height: 1_280 },
      { page: 3, y: 2_176, height: 1_280 },
      { page: 4, y: 3_264, height: 336 }
    ]);

    const tallCanvas = createCanvas(800, 3_600);
    const ctx = tallCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 3_600);
    // 在第 1 片与第 2 片的重叠区（y = 1150..1210）绘制纯蓝标记带，验证相邻分片均完整包含该带
    ctx.fillStyle = '#0055ff';
    ctx.fillRect(100, 1_150, 600, 60);
    const tallPng = tallCanvas.toBuffer('image/png');

    const prepared = await prepareDirectOriginalReport({ ...base(tallPng, '微信长截图.png'), outputDirectory: outputRoot() });
    expect(prepared.totalUnits).toBe(4);
    expect(prepared.manifest.conversionWarnings).toContain('tall_image_sliced_with_overlap');
    expect(prepared.imageMappings.map((item) => ({ page: item.page, width: item.width, height: item.height }))).toEqual([
      { page: 1, width: 800, height: 1_280 },
      { page: 2, width: 800, height: 1_280 },
      { page: 3, width: 800, height: 1_280 },
      { page: 4, width: 800, height: 336 }
    ]);

    // 校验第 1 片（y=1180 => 本地 y=1180）与第 2 片（y=1180 => 本地 y=1180-1088=92）均保留该蓝色标记行
    const slice1Img = await loadImage(prepared.imagePaths[0]!);
    const slice2Img = await loadImage(prepared.imagePaths[1]!);
    const probe = createCanvas(1, 1);
    const probeCtx = probe.getContext('2d');
    probeCtx.drawImage(slice1Img, 200, 1_180, 1, 1, 0, 0, 1, 1);
    const px1 = Array.from(probeCtx.getImageData(0, 0, 1, 1).data);
    probeCtx.drawImage(slice2Img, 200, 92, 1, 1, 0, 0, 1, 1);
    const px2 = Array.from(probeCtx.getImageData(0, 0, 1, 1).data);
    expect(px1.slice(0, 3)).toEqual([0, 85, 255]);
    expect(px2.slice(0, 3)).toEqual([0, 85, 255]);
    await prepared.cleanup();
  });

  it('全链路支持微信改后缀 WebP/PNG 图片、GB18030 文本解码以及加密 PDF 明确报错', async () => {
    const canvas = createCanvas(48, 64);
    const webpAsJpg = canvas.toBuffer('image/webp');
    const preparedWebp = await prepareDirectOriginalReport({ ...base(webpAsJpg, '微信图片.jpg'), outputDirectory: outputRoot() });
    expect(preparedWebp.totalUnits).toBe(1);
    expect(preparedWebp.imageMappings[0]).toMatchObject({ page: 1, mediaType: 'image/png', width: 48, height: 64 });
    expect(preparedWebp.manifest.conversionWarnings).toContain('raster_webp_transcoded_to_png');
    await preparedWebp.cleanup();

    const gbkText = '患者姓名：测试成员\n空腹血糖：5.2 mmol/L';
    const gbkBytes = iconv.encode(gbkText, 'gb18030');
    const preparedGbk = await prepareDirectOriginalReport({ ...base(gbkBytes, '导出检验单.txt'), outputDirectory: outputRoot() });
    expect(preparedGbk.nativeText).toBe(gbkText);
    expect(preparedGbk.manifest.conversionWarnings).toContain('encoding_auto_detected_gb18030');
    await preparedGbk.cleanup();

    const encObjects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 160] >>',
      '<< /Filter /Standard /V 1 /R 2 /O (00000000000000000000000000000000) /U (00000000000000000000000000000000) /P -4 >>'
    ];
    let encBody = '%PDF-1.4\n';
    const offsets = [0];
    encObjects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(encBody));
      encBody += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xrefOffset = Buffer.byteLength(encBody);
    encBody += `xref\n0 ${encObjects.length + 1}\n0000000000 65535 f \n`;
    encBody += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    encBody += `trailer\n<< /Size ${encObjects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [(0123456789abcdef) (0123456789abcdef)] >>\nstartxref\n${xrefOffset}\n%%EOF`;
    const encBytes = Buffer.from(encBody, 'latin1');
    await expect(prepareOriginalSource(base(encBytes, '密码保护.pdf'))).rejects.toThrow('PDF_PASSWORD_REQUIRED');
  });

  it('DOCX用显式格式受控转换PDF并保留两个不同哈希、所有页', async () => {
    const original = await docxFixture();
    const pdf = pdfFixture(2);
    const convert = vi.fn(async () => ({ bytes: pdf, sha256: digest(pdf), mediaType: 'application/pdf' as const,
      converterId: 'libreoffice-headless' as const, converterVersion: 'synthetic-1', executableSha256: 'a'.repeat(64) }));
    const prepared = await prepareDirectOriginalReport({ ...base(original, '原件.docx'), legacyDocConverter: { convert }, outputDirectory: outputRoot() });
    expect(convert).toHaveBeenCalledExactlyOnceWith(original, 'docx');
    expect(prepared.originalSha256).toBe(digest(original));
    expect(prepared.convertedViewSha256).toBe(digest(pdf));
    expect(prepared.originalSha256).not.toBe(prepared.convertedViewSha256);
    expect(prepared.manifest.sha256).toBe(digest(original));
    expect(prepared.manifest.mediaType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(prepared.imagePaths).toHaveLength(2);
    expect(prepared.manifest.conversionWarnings).toContain('word_layout_may_differ_from_original');
    await prepared.cleanup();
  });

  it('转换视图哈希不一致不能冒充原件成功', async () => {
    await expect(prepareOriginalSource({ ...base(await docxFixture(), '原件.docx'), convertedPdf: {
      bytes: pdfFixture(1), sha256: '0'.repeat(64), mediaType: 'application/pdf', converterId: 'libreoffice-headless',
      converterVersion: 'synthetic-1', executableSha256: 'a'.repeat(64)
    } })).rejects.toThrow('CONVERTED_VIEW_HASH_MISMATCH');
  });

  it('不能给别的原件字节套用同一哈希', async () => {
    const input = base(pdfFixture(1), '原件.pdf');
    await expect(prepareOriginalSource({ ...input, sha256: '0'.repeat(64) })).rejects.toThrow('SOURCE_HASH_MISMATCH');
  });

  it('渲染返回缺页时显式失败并清理本次临时视图，不用已有页冒充完整报告', async () => {
    const { bundle } = await prepareOriginalSource(base(pdfFixture(2), '两页.pdf'));
    const outputDirectory = outputRoot();
    const render = vi.spyOn(ingestion, 'renderPdfPagesToPngs').mockResolvedValueOnce([]);
    try {
      await expect(prepareOriginalModelInput({ bundle, outputDirectory })).rejects.toThrow('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      expect(readdirSync(outputDirectory)).toEqual([]);
    } finally { render.mockRestore(); }
  });

  it('已写部分原页后磁盘写满仍清理本次目录，保留调用者其他文件并原样抛出错误', async () => {
    const { bundle } = await prepareOriginalSource(base(pdfFixture(2), '合成写入失败.pdf'));
    const outputDirectory = outputRoot();
    const existing = join(outputDirectory, 'retain.txt');
    writeFileSync(existing, 'synthetic-retained');
    const full = Object.assign(new Error('synthetic write failure'), { code: 'ENOSPC' });
    const render = vi.spyOn(ingestion, 'renderPdfPagesToPngs').mockImplementationOnce(async (input) => {
      writeFileSync(join(input.outputDirectory, 'page-001.png'), 'synthetic-partial-page');
      throw full;
    });
    try {
      await expect(prepareOriginalModelInput({ bundle, outputDirectory })).rejects.toBe(full);
      expect(readdirSync(outputDirectory)).toEqual(['retain.txt']);
      expect(readFileSync(existing, 'utf8')).toBe('synthetic-retained');
    } finally { render.mockRestore(); }
  });

  it('准备目录不覆盖或清理用户已有文件', async () => {
    const outputDirectory = outputRoot();
    const existing = join(outputDirectory, 'page-001.png');
    writeFileSync(existing, 'retain');
    const prepared = await prepareDirectOriginalReport({ ...base(pdfFixture(1), '一页.pdf'), outputDirectory });
    await prepared.cleanup();
    expect(readFileSync(existing, 'utf8')).toBe('retain');
    expect(readdirSync(outputDirectory)).toEqual(['page-001.png']);
  });

  it('缺页、重复单元或附有旧OCR转写的骨架不能进入模型', async () => {
    const { bundle } = await prepareOriginalSource(base(pdfFixture(2), '两页.pdf'));
    const outputDirectory = outputRoot();
    await expect(prepareOriginalModelInput({ bundle: { ...bundle, manifest: { ...bundle.manifest,
      spans: bundle.manifest.spans.slice(0, 1) } }, outputDirectory })).rejects.toThrow('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
    await expect(prepareOriginalModelInput({ bundle: { ...bundle, manifest: { ...bundle.manifest,
      spans: [bundle.manifest.spans[0]!, bundle.manifest.spans[0]!] } }, outputDirectory })).rejects.toThrow('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
    await expect(prepareOriginalModelInput({ bundle: { ...bundle, manifest: { ...bundle.manifest,
      spans: bundle.manifest.spans.map((span) => ({ ...span, quote: '旧本机转写' })) } }, outputDirectory })).rejects.toThrow('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
    expect(readdirSync(outputDirectory)).toEqual([]);
  });

  it('不能替换bundle中的PDF页或原生文字后仍使用原哈希', async () => {
    const pdf = await prepareOriginalSource(base(pdfFixture(1), '一页.pdf'));
    await expect(prepareOriginalModelInput({ bundle: { ...pdf.bundle, pdfBytes: pdfFixture(2) } })).rejects.toThrow('DIRECT_ORIGINAL_BUNDLE_INVALID');
    const text = await prepareOriginalSource(base(Buffer.from('完整原生文字'), '原件.txt'));
    await expect(prepareOriginalModelInput({ bundle: { ...text.bundle, nativeText: '被替换文字' } })).rejects.toThrow('DIRECT_ORIGINAL_BUNDLE_INVALID');
  });
});
