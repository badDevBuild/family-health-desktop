import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import {
  computeTallImageSlices,
  decodeText,
  detectInput,
  INGESTION_LIMITS,
  openPdfDocument,
  renderHeicImagesToPngs,
  type SupportedKind
} from './media-codecs.js';
import { renderOfficeDocumentBuiltin } from './builtin-office-renderer.js';

export interface PreparedPage {
  pageNumber: number;         // 发送给模型的页序编号（长图切片为虚拟页号）
  sourcePageNumber: number;   // 原始文档物理页码
  sliceIndex?: number;        // 若该物理页被切片，标记片序号（1-based）
  imagePath: string;
  mediaType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  byteSize: number;
  isOverlapSlice: boolean;
  nativeText?: string;
}

export interface PageBatch {
  batchIndex: number;
  startPage: number;
  endPage: number;
  pages: PreparedPage[];
  nativeTextOnly?: string;
}

export interface PreparedDocument {
  documentId: string;
  displayName: string;
  kind: SupportedKind;
  sha256: string;
  pageCount: number;
  pages: PreparedPage[];
  batches: PageBatch[];
  warnings: string[];
}

export class DocumentPreparationError extends Error {
  readonly code: string;
  readonly safeMessage: string;

  constructor(code: string, safeMessage: string, cause?: unknown) {
    super(safeMessage, { cause });
    this.name = 'DocumentPreparationError';
    this.code = code;
    this.safeMessage = safeMessage;
  }
}

const MAX_LONG_EDGE_PX = 2_560;
const TALL_READABLE_WIDTH_PX = 1_500;
const JPEG_QUALITY = 92;
const DEFAULT_MAX_PAGES_PER_BATCH = 6;
const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_TXT_BATCH_CHARS = 24_000;

function sanitizePathSegment(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'doc';
}

function mapIngestionErrorMessage(raw: string): string {
  if (raw.includes('PASSWORD') || raw.includes('ENCRYPT') || raw.includes('PasswordException')) {
    return '文件受密码保护或已加密，请解密后重新导入';
  }
  if (raw.includes('UNSUPPORTED_FORMAT') || raw.includes('FILE_TYPE')) {
    return '暂不支持该文件格式或文件头已损坏';
  }
  if (raw.includes('FILE_EMPTY')) {
    return '文件内容为空，无法读取';
  }
  if (raw.includes('LIMIT_EXCEEDED')) {
    return '文件页数或像素体积超出安全处理上限';
  }
  if (raw.includes('EMPTY_RENDERED_PAGES')) {
    return '文档未渲染出任何有效页面，无法继续读取';
  }
  return '文件无法打开或已损坏，请检查原件后重试';
}

/** 将已解码图像或切片区域等比缩放至长边不超过 MAX_LONG_EDGE_PX 并存为 JPEG */
async function writeImageSliceToJpeg(
  img: Image,
  outputPath: string,
  crop?: { y: number; height: number }
): Promise<{ width: number; height: number; byteSize: number }> {
  const srcWidth = img.width;
  const srcHeight = crop ? crop.height : img.height;
  const srcY = crop ? crop.y : 0;
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new DocumentPreparationError('IMAGE_DIMENSIONS_INVALID', '图片尺寸无效，无法读取');
  }
  const longEdge = Math.max(srcWidth, srcHeight);
  const scale = longEdge > MAX_LONG_EDGE_PX ? MAX_LONG_EDGE_PX / longEdge : 1;
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  const canvas = createCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, srcY, srcWidth, srcHeight, 0, 0, targetWidth, targetHeight);

  const jpegBuffer = canvas.toBuffer('image/jpeg', JPEG_QUALITY);
  await writeFile(outputPath, jpegBuffer, { mode: 0o600 });
  return { width: targetWidth, height: targetHeight, byteSize: jpegBuffer.byteLength };
}

/** 统一图像切片输出（复用同一解码实例，避免 N+1 次重复解码） */
async function sliceImageSourceToPages(params: {
  source: Image | Uint8Array;
  sourcePageNumber: number;
  startVirtualPage: number;
  pageOutputDir: string;
  nativeText?: string;
}): Promise<PreparedPage[]> {
  const img = params.source instanceof Uint8Array
    ? await loadImage(Buffer.from(params.source)).catch((error) => {
      throw new DocumentPreparationError('IMAGE_DECODE_FAILED', '图片已损坏或无法解码', error);
    })
    : params.source;

  const slices = computeTallImageSlices(img.width, img.height);
  const isSliced = slices.length > 1;
  const pages: PreparedPage[] = [];

  for (const slice of slices) {
    const pageNumber = params.startVirtualPage + pages.length;
    const outPath = join(params.pageOutputDir, `page-${String(pageNumber).padStart(3, '0')}.jpg`);
    const sized = await writeImageSliceToJpeg(
      img,
      outPath,
      isSliced ? { y: slice.y, height: slice.height } : undefined
    );
    pages.push({
      pageNumber,
      sourcePageNumber: params.sourcePageNumber,
      ...(isSliced ? { sliceIndex: slice.page } : {}),
      imagePath: outPath,
      mediaType: 'image/jpeg',
      width: sized.width,
      height: sized.height,
      byteSize: sized.byteSize,
      isOverlapSlice: isSliced,
      ...(params.nativeText ? { nativeText: params.nativeText } : {})
    });
  }
  return pages;
}

/** 从 PDF 的单页中直接提取纯文本（仅作辅助参考，失败不阻断） */
async function extractPdfPagePlainText(page: { getTextContent(): Promise<{ items: unknown[] }> }): Promise<string | undefined> {
  try {
    const { items } = await page.getTextContent();
    const parts: string[] = [];
    for (const item of items) {
      if (item && typeof item === 'object' && 'str' in item && typeof item.str === 'string') {
        const hasEol = 'hasEOL' in item && Boolean(item.hasEOL);
        parts.push(item.str + (hasEol ? '\n' : ' '));
      }
    }
    const text = parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text || text.includes('\uFFFD')) return undefined;
    return text.slice(0, 12_000);
  } catch {
    return undefined;
  }
}

/** 按自然段落切分超长纯文本，避免静默截断尾部 */
function splitLongPlainText(text: string): string[] {
  if (text.length <= MAX_TXT_BATCH_CHARS) return [text];
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';

  for (const para of paragraphs) {
    if (para.length > MAX_TXT_BATCH_CHARS) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < para.length; i += MAX_TXT_BATCH_CHARS) {
        chunks.push(para.slice(i, i + MAX_TXT_BATCH_CHARS));
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length > MAX_TXT_BATCH_CHARS) {
      chunks.push(current);
      current = para;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 将预处理页面自然分批：每批最多 6 页（1~6 页报告 1 次完成）且单批总图不超过 4MB */
export function planPageBatches(
  pages: readonly PreparedPage[],
  options?: { maxPagesPerBatch?: number; maxBatchBytes?: number }
): PageBatch[] {
  const maxPages = Math.max(1, options?.maxPagesPerBatch ?? DEFAULT_MAX_PAGES_PER_BATCH);
  const maxBytes = Math.max(512 * 1024, options?.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES);
  const batches: PageBatch[] = [];

  let current: PreparedPage[] = [];
  let currentBytes = 0;

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    batches.push({
      batchIndex: batches.length,
      startPage: first.pageNumber,
      endPage: last.pageNumber,
      pages: current
    });
    current = [];
    currentBytes = 0;
  };

  for (const page of pages) {
    if (current.length > 0 && (current.length >= maxPages || currentBytes + page.byteSize > maxBytes)) {
      flush();
    }
    current.push(page);
    currentBytes += page.byteSize;
  }
  flush();
  return batches;
}

/** 统一准备单份健康资料：魔数识别 -> 渲染/长图切片/Office转换 -> 自然分页 */
export async function prepareDocument(input: {
  documentId: string;
  filePath?: string;
  displayName?: string;
  bytes?: Uint8Array;
  workDir: string;
  maxPagesPerBatch?: number;
}): Promise<PreparedDocument> {
  const displayName = input.displayName ?? (input.filePath ? basename(input.filePath) : `${input.documentId}.bin`);
  let rawBytes: Uint8Array;
  try {
    rawBytes = input.bytes ?? (input.filePath ? await readFile(input.filePath) : new Uint8Array());
  } catch (error) {
    throw new DocumentPreparationError('FILE_READ_FAILED', '无法读取本地文件，请确认文件存在且有读取权限', error);
  }

  let detected;
  try {
    detected = await detectInput(displayName, rawBytes);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'INGESTION_ERROR';
    throw new DocumentPreparationError(code, mapIngestionErrorMessage(code), error);
  }

  const rootWorkDir = resolve(input.workDir);
  const safeFolder = `${sanitizePathSegment(input.documentId)}-${randomUUID().slice(0, 8)}`;
  const pageOutputDir = resolve(rootWorkDir, safeFolder);
  if (!pageOutputDir.startsWith(rootWorkDir)) {
    throw new DocumentPreparationError('INVALID_WORK_DIR', '工作目录路径非法');
  }
  await mkdir(pageOutputDir, { recursive: true, mode: 0o700 });
  const warnings: string[] = [];

  try {
    if (detected.kind === 'txt') {
      const decoded = decodeText(detected.bytes);
      if (decoded.warning) warnings.push(decoded.warning);
      const trimmed = decoded.text.trim();
      if (!trimmed) {
        throw new DocumentPreparationError('TEXT_EMPTY', '纯文本文件为空，无可用内容');
      }
      const textChunks = splitLongPlainText(trimmed);
      return {
        documentId: input.documentId,
        displayName,
        kind: 'txt',
        sha256: detected.sha256,
        pageCount: textChunks.length,
        pages: [],
        batches: textChunks.map((chunkText, idx) => ({
          batchIndex: idx,
          startPage: idx + 1,
          endPage: idx + 1,
          pages: [],
          nativeTextOnly: chunkText
        })),
        warnings
      };
    }

    if (detected.kind === 'pdf') {
      let opened: Awaited<ReturnType<typeof openPdfDocument>>;
      try {
        opened = await openPdfDocument(detected.bytes);
      } catch (error) {
        const msg = error instanceof Error ? `${error.name}:${error.message}` : 'PDF_OPEN_FAILED';
        throw new DocumentPreparationError(msg, mapIngestionErrorMessage(msg), error);
      }

      const { pdf, loadingTask } = opened;
      try {
        if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1) {
          throw new DocumentPreparationError('PDF_HAS_NO_PAGES', 'PDF 文件不包含有效页面');
        }
        if (pdf.numPages > INGESTION_LIMITS.maxPdfPages) {
          throw new DocumentPreparationError('PDF_PAGE_LIMIT_EXCEEDED', `PDF 页数超出单份上限（最多 ${INGESTION_LIMITS.maxPdfPages} 页）`);
        }

        const pages: PreparedPage[] = [];
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
          const page = await pdf.getPage(pageNumber);
          const baseViewport = page.getViewport({ scale: 1 });
          if (baseViewport.width <= 0 || baseViewport.height <= 0) {
            throw new DocumentPreparationError('PDF_PAGE_DIMENSIONS_INVALID', `PDF 第 ${pageNumber} 页尺寸异常`);
          }
          const isTallPdfPage = baseViewport.height / baseViewport.width > 2.4 && baseViewport.height > 1_500;
          const maxPixels = INGESTION_LIMITS.maxRenderedPdfPagePixels;
          const desiredScale = isTallPdfPage
            ? Math.min(2.6, TALL_READABLE_WIDTH_PX / baseViewport.width)
            : Math.min(2.4, MAX_LONG_EDGE_PX / Math.max(baseViewport.width, baseViewport.height));
          const pixelCapScale = Math.sqrt(maxPixels / (baseViewport.width * baseViewport.height));
          const scale = Math.min(desiredScale, pixelCapScale);

          const viewport = page.getViewport({ scale });
          const width = Math.max(1, Math.round(viewport.width));
          const height = Math.max(1, Math.round(viewport.height));

          const canvas = createCanvas(width, height);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          await page.render({ canvasContext: ctx, viewport, canvas } as never).promise;

          const nativeText = await extractPdfPagePlainText(page);
          if (isTallPdfPage && height / width > 2.4 && height > 2_800) {
            const pngBytes = canvas.toBuffer('image/png');
            const sliced = await sliceImageSourceToPages({
              source: pngBytes,
              sourcePageNumber: pageNumber,
              startVirtualPage: pages.length + 1,
              pageOutputDir,
              ...(nativeText ? { nativeText } : {})
            });
            pages.push(...sliced);
          } else {
            const vPage = pages.length + 1;
            const outPath = join(pageOutputDir, `page-${String(vPage).padStart(3, '0')}.jpg`);
            const jpegBuf = canvas.toBuffer('image/jpeg', JPEG_QUALITY);
            await writeFile(outPath, jpegBuf, { mode: 0o600 });
            pages.push({
              pageNumber: vPage,
              sourcePageNumber: pageNumber,
              imagePath: outPath,
              mediaType: 'image/jpeg',
              width,
              height,
              byteSize: jpegBuf.byteLength,
              isOverlapSlice: false,
              ...(nativeText ? { nativeText } : {})
            });
          }
          page.cleanup();
        }

        return {
          documentId: input.documentId,
          displayName,
          kind: 'pdf',
          sha256: detected.sha256,
          pageCount: pages.length,
          pages,
          batches: planPageBatches(
            pages,
            input.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: input.maxPagesPerBatch } : undefined
          ),
          warnings
        };
      } finally {
        await loadingTask.destroy();
      }
    }

    if (detected.kind === 'heic') {
      const heicDir = join(pageOutputDir, 'heic-raw');
      try {
        const decodedPages = await renderHeicImagesToPngs({ bytes: detected.bytes, outputDirectory: heicDir });
        if (decodedPages.length === 0) {
          throw new DocumentPreparationError('EMPTY_RENDERED_PAGES', 'HEIC 图片未包含任何可读取帧');
        }
        const pages: PreparedPage[] = [];
        for (const [idx, item] of decodedPages.entries()) {
          const rawPng = await readFile(item.path);
          const sliced = await sliceImageSourceToPages({
            source: rawPng,
            sourcePageNumber: idx + 1,
            startVirtualPage: pages.length + 1,
            pageOutputDir
          });
          pages.push(...sliced);
        }
        return {
          documentId: input.documentId,
          displayName,
          kind: 'heic',
          sha256: detected.sha256,
          pageCount: pages.length,
          pages,
          batches: planPageBatches(
            pages,
            input.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: input.maxPagesPerBatch } : undefined
          ),
          warnings
        };
      } catch (error) {
        if (error instanceof DocumentPreparationError) throw error;
        const msg = error instanceof Error ? error.message : 'HEIC_DECODE_FAILED';
        throw new DocumentPreparationError(msg, mapIngestionErrorMessage(msg), error);
      } finally {
        await rm(heicDir, { recursive: true, force: true });
      }
    }

    if (detected.kind === 'docx' || detected.kind === 'doc') {
      let rendered;
      try {
        rendered = await renderOfficeDocumentBuiltin(detected.bytes, detected.kind);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'OFFICE_RENDER_FAILED';
        throw new DocumentPreparationError(msg, mapIngestionErrorMessage(msg), error);
      }
      if (rendered.pages.length === 0) {
        throw new DocumentPreparationError('EMPTY_RENDERED_PAGES', 'Office 文档未渲染出有效页面');
      }
      warnings.push(...rendered.warnings);
      const pages: PreparedPage[] = [];
      for (const officePage of rendered.pages) {
        const img = await loadImage(officePage.pngBytes);
        const outPath = join(pageOutputDir, `page-${String(officePage.page).padStart(3, '0')}.jpg`);
        const sized = await writeImageSliceToJpeg(img, outPath);
        pages.push({
          pageNumber: officePage.page,
          sourcePageNumber: officePage.page,
          imagePath: outPath,
          mediaType: 'image/jpeg',
          width: sized.width,
          height: sized.height,
          byteSize: sized.byteSize,
          isOverlapSlice: false,
          ...(officePage.nativeText ? { nativeText: officePage.nativeText } : {})
        });
      }
      return {
        documentId: input.documentId,
        displayName,
        kind: detected.kind,
        sha256: detected.sha256,
        pageCount: pages.length,
        pages,
        batches: planPageBatches(
          pages,
          input.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: input.maxPagesPerBatch } : undefined
        ),
        warnings
      };
    }

    // jpeg / png / webp 照片与长截图
    const pages = await sliceImageSourceToPages({
      source: detected.bytes,
      sourcePageNumber: 1,
      startVirtualPage: 1,
      pageOutputDir
    });
    if (pages.length === 0) {
      throw new DocumentPreparationError('EMPTY_RENDERED_PAGES', '图片未能生成有效页面');
    }
    return {
      documentId: input.documentId,
      displayName,
      kind: detected.kind,
      sha256: detected.sha256,
      pageCount: pages.length,
      pages,
      batches: planPageBatches(
        pages,
        input.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: input.maxPagesPerBatch } : undefined
      ),
      warnings
    };
  } catch (error) {
    await rm(pageOutputDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
