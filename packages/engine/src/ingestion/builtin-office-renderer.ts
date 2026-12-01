import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createCanvas, loadImage, type Canvas, type SKRSContext2D } from '@napi-rs/canvas';
import mammoth from 'mammoth';
import { assertImagePixelLimit, assertSafeDocxArchive, INGESTION_LIMITS } from './media-codecs.js';

const require = createRequire(import.meta.url);

// 150 DPI A4 画布（2,174,960 像素，远低于单页 6,000,000 像素上限，兼顾表格清晰度与体积）
const A4_WIDTH = 1240;
const A4_HEIGHT = 1754;
const MARGIN_X = 72;
const MARGIN_Y = 76;
const CONTENT_WIDTH = A4_WIDTH - MARGIN_X * 2;
const CONTENT_BOTTOM = A4_HEIGHT - MARGIN_Y;

const CJK_FONT_STACK = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "SimHei", "Noto Sans CJK SC", sans-serif';

interface OfficeEmbeddedImage {
  imageIndex: number;
  bytes: Buffer;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
}

type OfficeBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'image'; imageIndex: number };

export interface BuiltinRenderedOfficePage {
  page: number;
  pngBytes: Buffer;
  sha256: string;
  width: number;
  height: number;
  nativeText: string;
}

export interface BuiltinRenderedOfficeDocument {
  pages: BuiltinRenderedOfficePage[];
  nativeText: string;
  html: string;
  renderedViewSha256: string;
  warnings: string[];
}

interface LegacyWordDocument {
  getBody(): string;
  getHeaders(options?: { includeFooters?: boolean }): string;
  getFooters(): string;
  getFootnotes(): string;
  getEndnotes(): string;
  getAnnotations(): string;
  getTextboxes(options?: { includeHeadersAndFooters?: boolean; includeBody?: boolean }): string;
}

interface LegacyWordExtractor {
  extract(source: Buffer): Promise<LegacyWordDocument>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gi, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (entity, name: string) => named[name.toLowerCase()] ?? entity)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractImageMarkers(fragment: string): number[] {
  const indices: number[] = [];
  for (const match of fragment.matchAll(/<img\b[^>]*\bsrc=["']builtin-embedded-image-(\d+)["'][^>]*>/gi)) {
    const idx = Number.parseInt(match[1]!, 10);
    if (Number.isInteger(idx) && idx > 0) indices.push(idx);
  }
  return indices;
}

function parseOrderedHtmlBlocks(html: string): OfficeBlock[] {
  const blocks: OfficeBlock[] = [];
  const tokenPattern = /<(table|h[1-6]|p|ul|ol)\b[^>]*>([\s\S]*?)<\/\1>|<img\b[^>]*\bsrc=["']builtin-embedded-image-(\d+)["'][^>]*\/?>/gi;

  for (const match of html.matchAll(tokenPattern)) {
    if (match[3]) {
      const idx = Number.parseInt(match[3], 10);
      if (Number.isInteger(idx) && idx > 0) blocks.push({ kind: 'image', imageIndex: idx });
      continue;
    }
    const tag = match[1]!.toLowerCase();
    const inner = match[2] ?? '';

    if (tag === 'table') {
      const rows: string[][] = [];
      for (const rowMatch of inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells: string[] = [];
        const embeddedImages: number[] = [];
        for (const cellMatch of rowMatch[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
          embeddedImages.push(...extractImageMarkers(cellMatch[1]!));
          cells.push(decodeHtmlEntities(cellMatch[1]!));
        }
        if (cells.some((cell) => cell.length > 0)) rows.push(cells);
        for (const imageIndex of embeddedImages) blocks.push({ kind: 'image', imageIndex });
      }
      if (rows.length > 0) blocks.push({ kind: 'table', rows });
      continue;
    }

    if (tag === 'ul' || tag === 'ol') {
      let itemNumber = 0;
      for (const liMatch of inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
        itemNumber += 1;
        const text = decodeHtmlEntities(liMatch[1]!);
        if (text) {
          const prefix = tag === 'ol' ? `${itemNumber}. ` : '• ';
          blocks.push({ kind: 'paragraph', text: `${prefix}${text}` });
        }
        for (const imageIndex of extractImageMarkers(liMatch[1]!)) {
          blocks.push({ kind: 'image', imageIndex });
        }
      }
      continue;
    }

    const text = decodeHtmlEntities(inner);
    if (text) {
      if (tag.startsWith('h')) {
        blocks.push({ kind: 'heading', level: Number.parseInt(tag.slice(1), 10) || 2, text });
      } else {
        blocks.push({ kind: 'paragraph', text });
      }
    }
    for (const imageIndex of extractImageMarkers(inner)) {
      blocks.push({ kind: 'image', imageIndex });
    }
  }

  if (blocks.length === 0) {
    const fallback = decodeHtmlEntities(html);
    if (fallback) blocks.push({ kind: 'paragraph', text: fallback });
  }
  return blocks;
}

async function extractDocxStructuredDocument(bytes: Uint8Array): Promise<{
  blocks: OfficeBlock[];
  images: OfficeEmbeddedImage[];
  warnings: string[];
}> {
  await assertSafeDocxArchive(bytes);
  const images: OfficeEmbeddedImage[] = [];
  const warnings: string[] = [];
  let seenImages = 0;

  const converted = await mammoth.convertToHtml(
    { buffer: Buffer.from(bytes) },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        seenImages += 1;
        if (seenImages > INGESTION_LIMITS.maxDocxImages) throw new Error('DOCX_IMAGE_COUNT_LIMIT_EXCEEDED');
        const imageBytes = await image.readAsBuffer();
        if (imageBytes.byteLength > INGESTION_LIMITS.maxDocxImageBytes) throw new Error('DOCX_IMAGE_SIZE_LIMIT_EXCEEDED');
        const rawMime = image.contentType.toLowerCase();
        const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
        if (normalizedMime === 'image/png') {
          assertImagePixelLimit('png', imageBytes);
        } else if (normalizedMime === 'image/jpeg') {
          assertImagePixelLimit('jpeg', imageBytes);
        } else if (normalizedMime !== 'image/webp') {
          warnings.push(`docx_embedded_image_unsupported:${normalizedMime}`);
          return { src: 'unsupported-embedded-image' };
        }
        const imageIndex = images.length + 1;
        images.push({
          imageIndex,
          bytes: imageBytes,
          mediaType: normalizedMime as OfficeEmbeddedImage['mediaType']
        });
        return { src: `builtin-embedded-image-${imageIndex}` };
      })
    }
  );

  for (const message of converted.messages) {
    warnings.push(`${message.type}:${message.message}`);
  }
  const blocks = parseOrderedHtmlBlocks(converted.value);
  assertBlocksTextBudget(blocks);
  return { blocks, images, warnings: [...new Set(warnings)] };
}

async function extractLegacyDocStructuredDocument(bytes: Uint8Array): Promise<{
  blocks: OfficeBlock[];
  images: OfficeEmbeddedImage[];
  warnings: string[];
}> {
  const WordExtractor = require('word-extractor') as new () => LegacyWordExtractor;
  let extracted: LegacyWordDocument;
  try {
    extracted = await new WordExtractor().extract(Buffer.from(bytes));
  } catch {
    throw new Error('LEGACY_DOC_TEXT_UNREADABLE');
  }

  const orderedSections = [
    extracted.getHeaders({ includeFooters: false }),
    extracted.getBody(),
    extracted.getTextboxes({ includeHeadersAndFooters: false, includeBody: false }),
    extracted.getFootnotes(),
    extracted.getEndnotes(),
    extracted.getAnnotations(),
    extracted.getFooters()
  ];

  const blocks: OfficeBlock[] = [];
  for (const sectionText of orderedSections) {
    if (!sectionText || !sectionText.trim()) continue;
    const rawLines = sectionText.split(/\r?\n/);
    let pendingTableRows: string[][] = [];
    const flushTable = () => {
      if (pendingTableRows.length > 0) {
        blocks.push({ kind: 'table', rows: pendingTableRows });
        pendingTableRows = [];
      }
    };
    const sanitizeLegacyDocLine = (line: string): string => {
      let out = '';
      for (let i = 0; i < line.length; i += 1) {
        const code = line.charCodeAt(i);
        if (code === 0x07) {
          out += '\t';
          continue;
        }
        if ((code >= 0x00 && code <= 0x08) || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f)) {
          continue;
        }
        out += line[i];
      }
      return out;
    };
    for (const rawLine of rawLines) {
      const cleaned = sanitizeLegacyDocLine(rawLine);
      if (!cleaned.trim()) {
        flushTable();
        continue;
      }
      if (cleaned.includes('\t')) {
        const cells = cleaned.split('\t').map((cell) => cell.trim());
        while (cells.length > 1 && cells.at(-1) === '') cells.pop();
        if (cells.some((cell) => cell.length > 0)) {
          pendingTableRows.push(cells);
          continue;
        }
      }
      flushTable();
      blocks.push({ kind: 'paragraph', text: cleaned.trim() });
    }
    flushTable();
  }

  if (blocks.length === 0) throw new Error('LEGACY_DOC_TEXT_UNREADABLE');
  assertBlocksTextBudget(blocks);
  return {
    blocks,
    images: [],
    warnings: ['legacy_doc_builtin_rendered_view', 'embedded_images_not_extracted']
  };
}

function blockPlainText(block: OfficeBlock): string {
  if (block.kind === 'heading' || block.kind === 'paragraph') return block.text;
  if (block.kind === 'table') return block.rows.map((row) => row.join('\t')).join('\n');
  return '';
}

function assertBlocksTextBudget(blocks: OfficeBlock[]): void {
  let totalBytes = 0;
  for (const block of blocks) {
    const text = blockPlainText(block);
    totalBytes += Buffer.byteLength(text, 'utf8');
    if (totalBytes > INGESTION_LIMITS.maxNormalizedTextBytes) {
      throw new Error('DIRECT_ORIGINAL_TEXT_LIMIT_EXCEEDED');
    }
  }
}

export function buildStandaloneOfficeHtml(blocks: readonly OfficeBlock[], images: readonly OfficeEmbeddedImage[]): string {
  const imageByIndex = new Map(images.map((item) => [item.imageIndex, item]));
  const bodyParts = blocks.map((block) => {
    if (block.kind === 'heading') {
      const level = Math.min(Math.max(block.level, 1), 6);
      return `<h${level}>${escapeHtml(block.text)}</h${level}>`;
    }
    if (block.kind === 'paragraph') {
      return `<p>${escapeHtml(block.text).replaceAll('\n', '<br/>')}</p>`;
    }
    if (block.kind === 'table') {
      const maxCols = Math.max(...block.rows.map((r) => r.length), 1);
      const trs = block.rows.map((row, rowIndex) => {
        const tag = rowIndex === 0 && block.rows.length > 1 ? 'th' : 'td';
        const padded = Array.from({ length: maxCols }, (_, i) => row[i] ?? '');
        return `<tr>${padded.map((cell) => `<${tag}>${escapeHtml(cell).replaceAll('\n', '<br/>')}</${tag}>`).join('')}</tr>`;
      }).join('');
      return `<table><tbody>${trs}</tbody></table>`;
    }
    const image = imageByIndex.get(block.imageIndex);
    if (!image) return '';
    return `<div class="img-wrap"><img src="data:${image.mediaType};base64,${image.bytes.toString('base64')}" alt=""/></div>`;
  }).filter(Boolean).join('\n');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    @page { size: A4 portrait; margin: 14mm 14mm; }
    body { font-family: ${CJK_FONT_STACK}; font-size: 13px; line-height: 1.55; color: #111827; background: #ffffff; margin: 0; padding: 0; }
    h1, h2, h3, h4, h5, h6 { margin: 10px 0 6px; color: #0f172a; line-height: 1.35; }
    p { margin: 5px 0; white-space: pre-wrap; word-break: break-word; }
    table { width: 100%; border-collapse: collapse; margin: 8px 0; table-layout: auto; }
    th, td { border: 1px solid #cbd5e1; padding: 5px 8px; text-align: left; vertical-align: top; word-break: break-word; }
    th { background: #f8fafc; font-weight: 600; }
    .img-wrap { margin: 8px 0; }
    img { max-width: 100%; height: auto; display: block; }
  </style></head><body>${bodyParts}</body></html>`;
}

function wrapTextLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const safeMax = Math.max(maxWidth, 24);
  const paragraphs = text.split(/\r?\n/);
  const lines: string[] = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const ch of para) {
      const candidate = current + ch;
      if (current.length > 0 && ctx.measureText(candidate).width > safeMax) {
        lines.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) lines.push(current);
  }
  return lines.length > 0 ? lines : [''];
}

function computeColumnWidths(rows: readonly string[][], totalWidth: number): number[] {
  const colCount = Math.max(...rows.map((row) => row.length), 1);
  if (colCount === 1) return [totalWidth];
  const minColWidth = Math.max(64, Math.floor(totalWidth / (colCount * 2.4)));
  const weights = Array.from({ length: colCount }, (_, colIdx) => {
    let maxLen = 4;
    for (const row of rows) {
      const cell = row[colIdx] ?? '';
      const longestLine = Math.max(...cell.split(/\r?\n/).map((line) => line.length), 1);
      maxLen = Math.max(maxLen, Math.min(longestLine, 36));
    }
    return Math.sqrt(maxLen);
  });
  const weightSum = weights.reduce((sum, w) => sum + w, 0) || 1;
  const rawWidths = weights.map((w) => Math.max(minColWidth, Math.floor((w / weightSum) * totalWidth)));
  const rawSum = rawWidths.reduce((sum, w) => sum + w, 0) || 1;
  const scaled = rawWidths.map((w) => Math.max(48, Math.floor((w / rawSum) * totalWidth)));
  const diff = totalWidth - scaled.reduce((sum, w) => sum + w, 0);
  scaled[0] = Math.max(48, (scaled[0] ?? totalWidth) + diff);
  return scaled;
}

export async function renderOfficeDocumentBuiltin(
  bytes: Uint8Array,
  kind: 'doc' | 'docx'
): Promise<BuiltinRenderedOfficeDocument> {
  const extracted = kind === 'docx'
    ? await extractDocxStructuredDocument(bytes)
    : await extractLegacyDocStructuredDocument(bytes);
  const html = buildStandaloneOfficeHtml(extracted.blocks, extracted.images);
  const imageByIndex = new Map(extracted.images.map((item) => [item.imageIndex, item]));

  interface PageBufferState {
    canvas: Canvas;
    ctx: SKRSContext2D;
    textLines: string[];
  }

  const pageStates: PageBufferState[] = [];
  let cursorY = MARGIN_Y;

  const startNewPage = (): PageBufferState => {
    if (pageStates.length >= INGESTION_LIMITS.maxPdfPages) {
      throw new Error('PDF_PAGE_COUNT_LIMIT_EXCEEDED');
    }
    const canvas = createCanvas(A4_WIDTH, A4_HEIGHT);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, A4_WIDTH, A4_HEIGHT);
    ctx.textBaseline = 'top';
    cursorY = MARGIN_Y;
    const state: PageBufferState = { canvas, ctx, textLines: [] };
    pageStates.push(state);
    return state;
  };

  let activePage = startNewPage();

  const ensureVerticalSpace = (neededHeight: number) => {
    if (cursorY + neededHeight > CONTENT_BOTTOM && cursorY > MARGIN_Y) {
      activePage = startNewPage();
    }
  };

  for (const block of extracted.blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph') {
      const isHeading = block.kind === 'heading';
      const fontSize = isHeading ? Math.max(22, 30 - block.level * 2) : 20;
      const lineHeight = Math.round(fontSize * 1.52);
      const fontWeight = isHeading ? '600' : '400';
      activePage.ctx.font = `${fontWeight} ${fontSize}px ${CJK_FONT_STACK}`;
      const lines = wrapTextLines(activePage.ctx, block.text, CONTENT_WIDTH);
      if (isHeading) cursorY += 8;
      for (const line of lines) {
        ensureVerticalSpace(lineHeight);
        activePage.ctx.font = `${fontWeight} ${fontSize}px ${CJK_FONT_STACK}`;
        activePage.ctx.fillStyle = '#111827';
        if (line) activePage.ctx.fillText(line, MARGIN_X, cursorY);
        activePage.textLines.push(line);
        cursorY += lineHeight;
      }
      cursorY += isHeading ? 10 : 8;
      continue;
    }

    if (block.kind === 'table') {
      const colWidths = computeColumnWidths(block.rows, CONTENT_WIDTH);
      const colCount = colWidths.length;
      const fontSize = colCount >= 6 ? 16 : 18;
      const lineHeight = Math.round(fontSize * 1.42);
      const cellPadX = 10;
      const cellPadY = 8;
      cursorY += 6;

      for (const [rowIndex, row] of block.rows.entries()) {
        const isHeaderRow = rowIndex === 0 && block.rows.length > 1;
        const fontSpec = `${isHeaderRow ? '600' : '400'} ${fontSize}px ${CJK_FONT_STACK}`;
        activePage.ctx.font = fontSpec;
        const wrappedCells = colWidths.map((colWidth, colIdx) =>
          wrapTextLines(activePage.ctx, row[colIdx] ?? '', colWidth - cellPadX * 2)
        );
        const maxCellLines = Math.max(...wrappedCells.map((lines) => lines.length), 1);
        const maxSinglePageLines = Math.max(1, Math.floor((CONTENT_BOTTOM - MARGIN_Y - cellPadY * 2) / lineHeight));

        // 绝大多数表格行都能放在单页内；超长单元格按行切片分页，防止溢出或死循环
        for (let lineOffset = 0; lineOffset < maxCellLines; lineOffset += maxSinglePageLines) {
          const sliceLineCount = Math.min(maxSinglePageLines, maxCellLines - lineOffset);
          const rowHeight = sliceLineCount * lineHeight + cellPadY * 2;
          ensureVerticalSpace(rowHeight);
          activePage.ctx.font = fontSpec;

          let cellX = MARGIN_X;
          const recordedCells: string[] = [];
          for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
            const colWidth = colWidths[colIdx]!;
            const cellLines = wrappedCells[colIdx]!.slice(lineOffset, lineOffset + sliceLineCount);
            if (isHeaderRow) {
              activePage.ctx.fillStyle = '#f8fafc';
              activePage.ctx.fillRect(cellX, cursorY, colWidth, rowHeight);
            }
            activePage.ctx.strokeStyle = '#cbd5e1';
            activePage.ctx.lineWidth = 1;
            activePage.ctx.strokeRect(cellX, cursorY, colWidth, rowHeight);
            activePage.ctx.fillStyle = '#111827';
            cellLines.forEach((line, idx) => {
              if (line) activePage.ctx.fillText(line, cellX + cellPadX, cursorY + cellPadY + idx * lineHeight);
            });
            recordedCells.push(cellLines.join(''));
            cellX += colWidth;
          }
          activePage.textLines.push(recordedCells.join('\t'));
          cursorY += rowHeight;
        }
      }
      cursorY += 10;
      continue;
    }

    if (block.kind === 'image') {
      const embedded = imageByIndex.get(block.imageIndex);
      if (!embedded) continue;
      try {
        const img = await loadImage(embedded.bytes);
        if (img.width > 0 && img.height > 0) {
          const maxImgHeight = CONTENT_BOTTOM - MARGIN_Y - 16;
          const scale = Math.min(1, CONTENT_WIDTH / img.width, maxImgHeight / img.height);
          const drawWidth = Math.max(1, Math.round(img.width * scale));
          const drawHeight = Math.max(1, Math.round(img.height * scale));
          ensureVerticalSpace(drawHeight + 12);
          activePage.ctx.drawImage(img, MARGIN_X, cursorY, drawWidth, drawHeight);
          cursorY += drawHeight + 12;
        }
      } catch {
        extracted.warnings.push(`docx_embedded_image_render_skipped:${block.imageIndex}`);
      }
    }
  }

  const pages: BuiltinRenderedOfficePage[] = pageStates.map((state, index) => {
    const pngBytes = state.canvas.toBuffer('image/png');
    return {
      page: index + 1,
      pngBytes,
      sha256: sha256Hex(pngBytes),
      width: A4_WIDTH,
      height: A4_HEIGHT,
      nativeText: state.textLines.join('\n').trim()
    };
  });

  const combinedHash = createHash('sha256');
  for (const page of pages) combinedHash.update(page.pngBytes);

  return {
    pages,
    nativeText: pages.map((page) => page.nativeText).filter(Boolean).join('\n\n'),
    html,
    renderedViewSha256: combinedHash.digest('hex'),
    warnings: [...new Set(['builtin_office_canvas_view', ...extracted.warnings])]
  };
}
