import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { SourceManifest } from '@contracts';
import {
  assertImagePixelLimit,
  assertSafeDocxArchive,
  buildHeicManifest,
  decodeText,
  detectInput,
  hasPngSignature,
  hasWebpSignature,
  INGESTION_LIMITS,
  isTallScrollImageDimensions,
  openPdfDocument,
  renderHeicImagesToPngs,
  renderPdfPagesToPngs,
  type SupportedKind
} from './index.js';
import { renderOfficeDocumentBuiltin, type BuiltinRenderedOfficeDocument } from './builtin-office-renderer.js';
import type { PdfTextLayout } from './pdf-text-layout.js';
import { directOriginalPdfRenderOptions } from './pdf-visible-text.js';
import type { LegacyDocConversionResult, LegacyDocConverter } from './legacy-doc-converter.js';

export { originalReadOutputTarget, planOriginalPageRead, type OriginalPageReadPlan } from './direct-original-row-planning.js';

export const DIRECT_ORIGINAL_NORMALIZER_VERSION = 'direct-original-preparation-v1';

export interface TallImageSlice {
  page: number;
  y: number;
  height: number;
}

export interface DirectOriginalSourceInput {
  documentId: string;
  sourceObjectId: string;
  sha256: string;
  displayName: string;
  bytes: Uint8Array;
  createdAt: string;
  legacyDocConverter?: LegacyDocConverter | null;
  convertedPdf?: LegacyDocConversionResult;
  htmlToPdfConverter?: ((html: string, kind: 'doc' | 'docx') => Promise<Uint8Array>) | null;
}

/** 这里只说明技术视图与原件的关系，不保存本机识别文字或临床字段。 */
export interface DirectOriginalSourceBundle {
  manifest: SourceManifest;
  kind: SupportedKind;
  originalBytes: Uint8Array;
  pdfBytes?: Uint8Array;
  nativeText?: string;
  convertedView?: LegacyDocConversionResult;
  builtinOfficeDocument?: BuiltinRenderedOfficeDocument;
}

export interface DirectOriginalUnitMapping {
  page: number;
  sourceSpanId: string;
  inputKind: 'image' | 'native_text';
}

export interface DirectOriginalImageMapping extends DirectOriginalUnitMapping {
  inputKind: 'image';
  path: string;
  mediaType: 'image/png' | 'image/jpeg';
  /** 图像视图的实际哈希；不能拿它替换原文件哈希。 */
  sha256: string;
  width: number;
  height: number;
  rowBand?: PdfRowBand & { pageImageSha256: string; pageImageHeight: number };
}

export interface PdfRowBand {
  // 原渲染图上的半开像素范围。无文字层时也用像素行号记录行段范围。
  top: number;
  bottom: number;
  firstRow: number;
  endRow: number;
  /** 同一视觉表中前置的列头，独立显示，只用于解释当前行段的列与单位。 */
  header?: { top: number; bottom: number };
}

export interface PreparedOriginalModelInput {
  manifest: SourceManifest;
  imagePaths: string[];
  imageMappings: DirectOriginalImageMapping[];
  unitMappings: DirectOriginalUnitMapping[];
  nativeText?: string;
  pdfPageTexts?: Array<{ page: number; nativeText: string; layout?: PdfTextLayout }>;
  officePageTexts?: Array<{ page: number; nativeText: string }>;
  originalSha256: string;
  convertedViewSha256?: string;
  totalUnits: number;
  tempRoot: string;
  /** 只清理本次新建私有目录；调用方应在模型处理的 finally 中调用。 */
  cleanup(): Promise<void>;
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 只在能留出字形间隙时裁切，连续覆盖整页，保留表格已有的物理坐标。 */
export function planPdfRowBands(layout: PdfTextLayout, height: number, parent?: PdfRowBand, afterTruncation = false): PdfRowBand[] {
  const { pageHeight } = layout;
  const rowOffset = parent?.firstRow ?? 0;
  const rows = parent ? layout.rows.slice(rowOffset, parent.endRow) : layout.rows;
  const minRows = afterTruncation ? 4 : parent ? 8 : 10;
  if (rows.length < (afterTruncation ? minRows * 2 : parent ? 16 : 34) || !pageHeight || rows.some(row => !row.ink)) return [];
  const scale = height / pageHeight;
  const cuts = rows.slice(1).flatMap((next, offset) => {
    const index = offset + 1;
    const before = rows[index - 1]!.ink!.bottom;
    const after = next.ink!.top;
    if (after - before < 4 / scale) return [];
    const sectionStart = next.cells.length === 1 && /^[\p{L}\s]{2,20}$/u.test(next.cells[0]!.text)
      && (rows[index + 1]?.cells.length ?? 0) > 1 && rows[index - 1]!.cells.length > 1;
    // 单列长句、数值或带标点的文字可能是上行续写。只在明确的新行前切分。
    if (next.cells.length === 1 && !sectionStart) return [];
    return [{ index, pixel: Math.round((before + after) * scale / 2), sectionStart }];
  });
  const partitions = parent || afterTruncation ? 2 : Math.min(8, Math.ceil(rows.length / 22));
  const bands: PdfRowBand[] = [];
  let firstRow = 0;
  let top = parent?.top ?? 0;
  const bottom = parent?.bottom ?? height;
  for (let part = 1; part < partitions; part++) {
    const target = rows.length * part / partitions;
    const score = (cut: typeof cuts[number]) => Math.abs(cut.index - target) - (cut.sectionStart ? 3 : 0);
    const cut = cuts.filter(cut => Math.abs(cut.index - target) <= 6 && cut.index - firstRow >= minRows
      && rows.length - cut.index >= minRows && cut.pixel > top && cut.pixel < bottom).sort((a, b) => score(a) - score(b))[0];
    if (!cut) continue;
    bands.push({ top, bottom: cut.pixel, firstRow, endRow: cut.index });
    firstRow = cut.index;
    top = cut.pixel;
  }
  if (!bands.length) return [];
  return [...bands, { top, bottom, firstRow, endRow: rows.length }].map(band =>
    ({ ...band, firstRow: band.firstRow + rowOffset, endRow: band.endRow + rowOffset }));
}

/** 扫描件截断后，只在连续空白像素行之间裁切，保留整页每个像素及原页归属。 */
export async function planRasterRowBands(original: DirectOriginalImageMapping, parent?: PdfRowBand): Promise<PdfRowBand[]> {
  const top = parent?.top ?? 0;
  const bottom = parent?.bottom ?? original.height;
  const minHeight = Math.max(100, Math.ceil(original.height / 8));
  if (bottom - top < minHeight * 2) return [];
  const bytes = await readFile(original.path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!bytes) return [];
  const source = await loadImage(bytes);
  if (source.width !== original.width || source.height !== original.height) throw new Error('ROW_BAND_IMAGE_INVALID');
  const canvas = createCanvas(original.width, bottom - top);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, -top);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const stride = canvas.width * 4;
  const midpoint = (top + bottom) / 2;
  let blankStart = top;
  let cut: number | undefined;
  for (let y = top; y < bottom; y++) {
    const offset = (y - top) * stride;
    let blank = true;
    for (let x = offset; x < offset + stride; x += 4) {
      if (data[x]! < 248 || data[x + 1]! < 248 || data[x + 2]! < 248) {
        blank = false;
        break;
      }
    }
    if (blank) continue;
    const middleOfGap = Math.floor((blankStart + y) / 2);
    if (y - blankStart >= 3 && middleOfGap >= top + minHeight && middleOfGap <= bottom - minHeight
      && (cut === undefined || Math.abs(midpoint - middleOfGap) < Math.abs(midpoint - cut))) {
      cut = middleOfGap;
    }
    blankStart = y + 1;
  }
  return cut === undefined ? [] : [
    { top, bottom: cut, firstRow: top, endRow: cut },
    { top: cut, bottom, firstRow: cut, endRow: bottom }
  ];
}

export async function renderDirectOriginalPdfRowBands(image: DirectOriginalImageMapping, bands: readonly PdfRowBand[],
  directory: string): Promise<DirectOriginalImageMapping[]> {
  const source = await loadImage(image.path);
  if (source.width !== image.width || source.height !== image.height) throw new Error('PDF_ROW_BAND_IMAGE_INVALID');
  const rendered: DirectOriginalImageMapping[] = [];
  for (const band of bands) {
    const height = band.bottom - band.top;
    const headerHeight = band.header ? band.header.bottom - band.header.top : 0;
    const offset = band.header ? headerHeight + 12 : 0;
    const canvas = createCanvas(image.width, height + offset);
    const ctx = canvas.getContext('2d');
    if (band.header) {
      if (band.header.top < 0 || headerHeight <= 0 || band.header.bottom > band.top) throw new Error('ROW_BAND_HEADER_INVALID');
      ctx.drawImage(source, 0, band.header.top, image.width, headerHeight, 0, 0, image.width, headerHeight);
      ctx.fillStyle = '#ededed';
      ctx.fillRect(0, headerHeight, image.width, offset - headerHeight);
    }
    ctx.drawImage(source, 0, band.top, image.width, height, 0, offset, image.width, height);
    const pixels = canvas.toBuffer('image/png');
    const path = join(directory, `page-${image.page}-rows-${band.firstRow}-${band.endRow}.png`);
    await writeFile(path, pixels, { mode: 0o600 });
    rendered.push({ ...image, path, sha256: hash(pixels), height: canvas.height,
      rowBand: { ...band, pageImageSha256: image.sha256, pageImageHeight: image.height } });
  }
  return rendered;
}

function stableId(input: DirectOriginalSourceInput, suffix: string): string {
  return `direct-original-${createHash('sha256').update(JSON.stringify([
    DIRECT_ORIGINAL_NORMALIZER_VERSION, input.documentId, input.sourceObjectId, input.sha256, suffix
  ])).digest('hex').slice(0, 40)}`;
}

/**
 * 手机微信超长截图自动纵向重叠切片规划：
 * 当 height / width > 2.4 && height > 2800 时，按 sliceHeight ≈ width * 1.6 切分，
 * 相邻分片保留 15% 纵向重叠（overlap），防止单行文字或表格行被腰斩。
 */
export function computeTallImageSlices(width: number, height: number): TallImageSlice[] {
  if (!isTallScrollImageDimensions({ width, height })) {
    return [{ page: 1, y: 0, height }];
  }
  const sliceHeight = Math.max(1_200, Math.round(width * 1.6));
  if (height <= sliceHeight) {
    return [{ page: 1, y: 0, height }];
  }
  const overlap = Math.max(1, Math.round(sliceHeight * 0.15));
  const stride = Math.max(1, sliceHeight - overlap);
  const slices: TallImageSlice[] = [];
  let y = 0;
  while (y < height) {
    const currentHeight = Math.min(sliceHeight, height - y);
    slices.push({ page: slices.length + 1, y, height: currentHeight });
    if (y + currentHeight >= height) break;
    y += stride;
    if (slices.length >= INGESTION_LIMITS.maxPdfPages) {
      throw new Error('PDF_PAGE_COUNT_LIMIT_EXCEEDED');
    }
  }
  return slices;
}

async function pdfPageCount(bytes: Uint8Array): Promise<number> {
  // 不调用 getTextContent，也不根据文字/图片数量跳过页面。
  const { pdf, loadingTask } = await openPdfDocument(bytes);
  try {
    if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1) throw new Error('PDF_HAS_NO_PAGES');
    if (pdf.numPages > INGESTION_LIMITS.maxPdfPages) throw new Error('PDF_PAGE_COUNT_LIMIT_EXCEEDED');
    return pdf.numPages;
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

function isConverterUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === 'LEGACY_DOC_CONVERTER_MISSING' || error.message === 'LEGACY_DOC_CONVERTER_START_FAILED';
}

/** 完整原件准备：只验格式、哈希、页数和资源界限，绝不调用 OCR。 */
export async function prepareOriginalSource(input: DirectOriginalSourceInput): Promise<{
  manifest: SourceManifest;
  bundle: DirectOriginalSourceBundle;
}> {
  const detected = await detectInput(input.displayName, input.bytes);
  if (detected.sha256 !== input.sha256) throw new Error('SOURCE_HASH_MISMATCH');
  let totalUnits = 1;
  let pdfBytes: Uint8Array | undefined;
  let nativeText: string | undefined;
  let convertedView: LegacyDocConversionResult | undefined;
  let builtinOfficeDocument: BuiltinRenderedOfficeDocument | undefined;
  const warnings: string[] = ['direct_original_prepared_not_medically_read'];
  if (detected.kind === 'pdf') {
    pdfBytes = input.bytes;
    totalUnits = await pdfPageCount(pdfBytes);
  } else if (detected.kind === 'jpeg' || detected.kind === 'png') {
    const dimensions = assertImagePixelLimit(detected.kind, input.bytes);
    const slices = computeTallImageSlices(dimensions.width, dimensions.height);
    totalUnits = slices.length;
    if (slices.length > 1) warnings.push('tall_image_sliced_with_overlap');
    if (hasWebpSignature(input.bytes)) warnings.push('raster_webp_transcoded_to_png');
  } else if (detected.kind === 'heic') {
    // 解码只验证容器和全部图像尺寸，不读任何图上的文字。
    totalUnits = (await buildHeicManifest({ ...input, mediaType: detected.mediaType })).totalUnits;
    warnings.push('heic_full_image_conversion_view');
  } else if (detected.kind === 'txt') {
    const decoded = decodeText(input.bytes);
    nativeText = decoded.text;
    if (Buffer.byteLength(nativeText, 'utf8') > INGESTION_LIMITS.maxNormalizedTextBytes) {
      throw new Error('DIRECT_ORIGINAL_TEXT_LIMIT_EXCEEDED');
    }
    if (decoded.warning) warnings.push(decoded.warning);
  } else if (detected.kind === 'doc' || detected.kind === 'docx') {
    if (detected.kind === 'docx') await assertSafeDocxArchive(input.bytes);
    if (input.convertedPdf) {
      convertedView = input.convertedPdf;
    } else if (input.legacyDocConverter) {
      try {
        convertedView = await input.legacyDocConverter.convert(input.bytes, detected.kind);
      } catch (error) {
        if (!isConverterUnavailableError(error)) throw error;
      }
    }

    if (convertedView) {
      if (convertedView.mediaType !== 'application/pdf'
        || !Buffer.from(convertedView.bytes).subarray(0, 5).equals(Buffer.from('%PDF-')))
        throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
      if (hash(convertedView.bytes) !== convertedView.sha256) throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
      pdfBytes = convertedView.bytes;
      totalUnits = await pdfPageCount(pdfBytes);
      warnings.push(`converted_view:${convertedView.converterId}:${convertedView.converterVersion}`,
        'word_layout_may_differ_from_original');
    } else {
      const builtin = await renderOfficeDocumentBuiltin(input.bytes, detected.kind);
      if (input.htmlToPdfConverter) {
        const htmlPdfBytes = await input.htmlToPdfConverter(builtin.html, detected.kind);
        if (!Buffer.from(htmlPdfBytes).subarray(0, 5).equals(Buffer.from('%PDF-'))) {
          throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
        }
        const pdfSha256 = hash(htmlPdfBytes);
        convertedView = {
          bytes: htmlPdfBytes,
          mediaType: 'application/pdf',
          sha256: pdfSha256,
          converterId: 'builtin-html-pdf',
          converterVersion: '1.0',
          executableSha256: pdfSha256
        };
        pdfBytes = htmlPdfBytes;
        totalUnits = await pdfPageCount(pdfBytes);
        warnings.push('converted_view:builtin-html-pdf:1.0', 'word_layout_may_differ_from_original');
      } else {
        builtinOfficeDocument = builtin;
        totalUnits = builtin.pages.length;
        warnings.push(...builtin.warnings, 'word_layout_may_differ_from_original');
      }
    }
  }
  const manifest: SourceManifest = {
    id: stableId(input, 'manifest'), sourceObjectId: input.sourceObjectId, sha256: input.sha256,
    mediaType: detected.mediaType, originalDisplayName: basename(input.displayName), totalUnits,
    coveredUnitIndexes: Array.from({ length: totalUnits }, (_, index) => index),
    spans: Array.from({ length: totalUnits }, (_, index) => ({
      id: stableId(input, `page:${index + 1}`), documentId: input.documentId, spanKind: 'image' as const,
      page: index + 1, blockId: `direct-original-page:${index + 1}`, lineStart: null, lineEnd: null,
      quote: null, readability: 'unreadable' as const
    })),
    normalizerVersion: DIRECT_ORIGINAL_NORMALIZER_VERSION, conversionWarnings: [...new Set(warnings)], createdAt: input.createdAt
  };
  return {
    manifest,
    bundle: {
      manifest,
      kind: detected.kind,
      originalBytes: input.bytes,
      ...(pdfBytes ? { pdfBytes } : {}),
      ...(nativeText !== undefined ? { nativeText } : {}),
      ...(convertedView ? { convertedView } : {}),
      ...(builtinOfficeDocument ? { builtinOfficeDocument } : {})
    }
  };
}

/** 整份报告一次提供所有原页；准备失败显式报错，不删页或按 8 张图片拆分。 */
export async function prepareOriginalModelInput(input: {
  bundle: DirectOriginalSourceBundle;
  outputDirectory?: string;
}): Promise<PreparedOriginalModelInput> {
  const { bundle } = input;
  const manifest = bundle.manifest;
  if (manifest.normalizerVersion !== DIRECT_ORIGINAL_NORMALIZER_VERSION
    || hash(bundle.originalBytes) !== manifest.sha256) throw new Error('DIRECT_ORIGINAL_BUNDLE_INVALID');
  const detected = await detectInput(manifest.originalDisplayName, bundle.originalBytes);
  if (detected.kind !== bundle.kind || detected.mediaType !== manifest.mediaType
    || (bundle.kind === 'pdf' && (!bundle.pdfBytes || hash(bundle.pdfBytes) !== manifest.sha256))
    || (bundle.kind === 'txt' && bundle.nativeText !== decodeText(bundle.originalBytes).text)) {
    throw new Error('DIRECT_ORIGINAL_BUNDLE_INVALID');
  }
  if (manifest.spans.length !== manifest.totalUnits
    || new Set(manifest.spans.map((span) => span.id)).size !== manifest.totalUnits
    || manifest.spans.some((span, index) => span.page !== index + 1
      || span.quote !== null || span.readability !== 'unreadable'
      || span.visualEvidence !== undefined || span.modelEvidence !== undefined
      || span.blockId !== `direct-original-page:${index + 1}`)
    || manifest.coveredUnitIndexes.length !== manifest.totalUnits
    || manifest.coveredUnitIndexes.some((unit, index) => unit !== index)) throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
  const parent = input.outputDirectory ?? tmpdir();
  if (input.outputDirectory) await mkdir(parent, { recursive: true, mode: 0o700 });
  // 即使调用方提供目录，也只使用其中新建的独立子目录，避免覆盖或删除其他文件。
  const tempRoot = await mkdtemp(join(parent, 'family-health-direct-original-'));
  const cleanup = async () => { await rm(tempRoot, { recursive: true, force: true }); };
  try {
    await chmod(tempRoot, 0o700);
    const imageMappings: DirectOriginalImageMapping[] = [];
    let pdfPageTexts: PreparedOriginalModelInput['pdfPageTexts'];
    let officePageTexts: Array<{ page: number; nativeText: string }> | undefined;

    if (bundle.pdfBytes) {
      if (bundle.convertedView && hash(bundle.pdfBytes) !== bundle.convertedView.sha256) throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
      const count = await pdfPageCount(bundle.pdfBytes);
      if (count !== manifest.totalUnits) throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      const rendered = await renderPdfPagesToPngs({ bytes: bundle.pdfBytes, outputDirectory: tempRoot,
        pageNumbers: Array.from({ length: count }, (_, index) => index + 1), ...directOriginalPdfRenderOptions,
        includeNativeText: bundle.kind === 'pdf' });
      if (rendered.length !== count || rendered.some((page, index) => page.page !== index + 1)) {
        throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      }
      for (const page of rendered) imageMappings.push({ inputKind: 'image', page: page.page,
        sourceSpanId: manifest.spans[page.page - 1]!.id, path: page.path, mediaType: 'image/png',
        sha256: hash(await readFile(page.path)), width: page.width, height: page.height });
      pdfPageTexts = rendered.flatMap(({ page, nativeText, textLayout }) => nativeText
        ? [{ page, nativeText, ...(textLayout ? { layout: textLayout } : {}) }] : []);
    } else if (bundle.builtinOfficeDocument) {
      if (bundle.kind !== 'doc' && bundle.kind !== 'docx') throw new Error('DIRECT_ORIGINAL_BUNDLE_INVALID');
      const pages = bundle.builtinOfficeDocument.pages;
      if (pages.length !== manifest.totalUnits || pages.some((page, index) => page.page !== index + 1)) {
        throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      }
      const combinedHash = createHash('sha256');
      for (const page of pages) {
        if (hash(page.pngBytes) !== page.sha256) throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
        combinedHash.update(page.pngBytes);
      }
      if (combinedHash.digest('hex') !== bundle.builtinOfficeDocument.renderedViewSha256) {
        throw new Error('CONVERTED_VIEW_HASH_MISMATCH');
      }
      for (const page of pages) {
        const path = join(tempRoot, `page-${String(page.page).padStart(3, '0')}.png`);
        await writeFile(path, page.pngBytes, { mode: 0o600, flag: 'wx' });
        imageMappings.push({
          inputKind: 'image',
          page: page.page,
          sourceSpanId: manifest.spans[page.page - 1]!.id,
          path,
          mediaType: 'image/png',
          sha256: page.sha256,
          width: page.width,
          height: page.height
        });
      }
      officePageTexts = pages.map((page) => ({ page: page.page, nativeText: page.nativeText }));
    } else if (bundle.kind === 'heic') {
      const images = await renderHeicImagesToPngs({ bytes: bundle.originalBytes, outputDirectory: tempRoot });
      if (images.length !== manifest.totalUnits || images.some((page, index) => page.imageIndex !== index + 1)) {
        throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      }
      for (const page of images) imageMappings.push({ inputKind: 'image', page: page.imageIndex,
        sourceSpanId: manifest.spans[page.imageIndex - 1]!.id, path: page.path, mediaType: 'image/png',
        sha256: hash(await readFile(page.path)), width: page.width, height: page.height });
    } else if (bundle.kind === 'jpeg' || bundle.kind === 'png') {
      const dimensions = assertImagePixelLimit(bundle.kind, bundle.originalBytes);
      const slices = computeTallImageSlices(dimensions.width, dimensions.height);
      if (slices.length !== manifest.totalUnits) throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
      if (slices.length > 1 || hasWebpSignature(bundle.originalBytes)) {
        const loaded = await loadImage(Buffer.from(bundle.originalBytes));
        for (const slice of slices) {
          const canvas = createCanvas(dimensions.width, slice.height);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, dimensions.width, slice.height);
          ctx.drawImage(
            loaded,
            0,
            slice.y,
            dimensions.width,
            slice.height,
            0,
            0,
            dimensions.width,
            slice.height
          );
          const pngBytes = canvas.toBuffer('image/png');
          const path = join(tempRoot, `page-${String(slice.page).padStart(3, '0')}.png`);
          await writeFile(path, pngBytes, { mode: 0o600, flag: 'wx' });
          imageMappings.push({
            inputKind: 'image',
            page: slice.page,
            sourceSpanId: manifest.spans[slice.page - 1]!.id,
            path,
            mediaType: 'image/png',
            sha256: hash(pngBytes),
            width: dimensions.width,
            height: slice.height
          });
        }
      } else {
        const isActualPng = hasPngSignature(bundle.originalBytes) || bundle.kind === 'png';
        const path = join(tempRoot, isActualPng ? 'original.png' : 'original.jpg');
        await writeFile(path, bundle.originalBytes, { mode: 0o600, flag: 'wx' });
        imageMappings.push({
          inputKind: 'image',
          page: 1,
          sourceSpanId: manifest.spans[0]!.id,
          path,
          mediaType: isActualPng ? 'image/png' : 'image/jpeg',
          sha256: manifest.sha256,
          ...dimensions
        });
      }
    } else if (bundle.kind !== 'txt' || bundle.nativeText === undefined || manifest.totalUnits !== 1) {
      throw new Error('DIRECT_ORIGINAL_MODEL_INPUT_UNAVAILABLE');
    }
    const unitMappings: DirectOriginalUnitMapping[] = bundle.kind === 'txt'
      ? [{ page: 1, sourceSpanId: manifest.spans[0]!.id, inputKind: 'native_text' }]
      : imageMappings.map(({ page, sourceSpanId }) => ({ page, sourceSpanId, inputKind: 'image' }));
    if (unitMappings.length !== manifest.totalUnits) throw new Error('DIRECT_ORIGINAL_PREPARATION_COVERAGE_INVALID');
    const convertedViewSha256 = bundle.convertedView?.sha256 ?? bundle.builtinOfficeDocument?.renderedViewSha256;
    return {
      manifest,
      imageMappings,
      unitMappings,
      imagePaths: imageMappings.map((image) => image.path),
      ...(bundle.nativeText !== undefined ? { nativeText: bundle.nativeText } : {}),
      ...(pdfPageTexts?.length ? { pdfPageTexts } : {}),
      ...(officePageTexts ? { officePageTexts } : {}),
      originalSha256: manifest.sha256,
      ...(convertedViewSha256 ? { convertedViewSha256 } : {}),
      totalUnits: manifest.totalUnits,
      tempRoot,
      cleanup
    };
  } catch (error) { await cleanup(); throw error; }
}

export async function prepareDirectOriginalReport(input: DirectOriginalSourceInput & {
  outputDirectory?: string;
}): Promise<PreparedOriginalModelInput> {
  const { bundle } = await prepareOriginalSource(input);
  return prepareOriginalModelInput({ bundle, ...(input.outputDirectory ? { outputDirectory: input.outputDirectory } : {}) });
}
