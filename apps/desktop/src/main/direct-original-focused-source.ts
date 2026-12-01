import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DirectOriginalSourceExcerpt, PdfTextLocation } from '@contracts';
import { hasUniqueDirectOriginalReference } from '@core';
import type { DirectOriginalImageMapping, PdfTextLayout, PdfTextRow } from '@ingestion';
import { DIRECT_ORIGINAL_INPUT_KEY_MAP, DIRECT_ORIGINAL_INPUT_V6_VERSION } from './direct-original-input.js';
import { DIRECT_ORIGINAL_WIRE_KEY_MAP } from './direct-original-wire.js';

const rowText = (row: PdfTextRow) => row.cells.map(cell => cell.text).join('\t');

const focusedInputAliases = Object.fromEntries(Object.entries(DIRECT_ORIGINAL_INPUT_KEY_MAP)
  .filter(([key]) => !Object.hasOwn(DIRECT_ORIGINAL_WIRE_KEY_MAP, key)));
export const focusedP03InputGuide = [
  `四块输入为 {inputVersion:"${DIRECT_ORIGINAL_INPUT_V6_VERSION}",section,payload}。沿用上文输出短键，另加 ${JSON.stringify(focusedInputAliases)}。`,
  '输入目录只在本块使用。["v",N] 等于 valueTable[N]；["r",N,...values] 按 objectShapes[N] 的列头把 values 还原为对象；["a",...items] 还原为原数组 items。N 从 0 起。valueTable 内不会出现 v 引用。保留 null、原句、顺序和缺省字段。REPAIR_REQUEST 的 constraintRef 取本块 validationConstraints 中对应完整约束。回包不用输入封装或目录标记。',
  'TARGET_ITEMS 只给本轮授权目标。READ_ONLY_PAGE_CONTEXT 中 immutable_non_target 只能引用，不能改写或用新增项替换。新增键避开 reservedLocalKeys。reference 只指向本次真实出示的原页和摘录。'
].join('\n');

/** 只定位原文中的连续片段。不能跨过没发的行，也不能从多个同字位置认领唯一来源。 */
function locateQuote(groups: readonly PdfTextRow[][], quote: string): PdfTextLocation | undefined {
  const matches = groups.filter(group => hasUniqueDirectOriginalReference(group.map(rowText).join('\n'), quote));
  if (matches.length !== 1) return;
  const rows = matches[0]!;
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (hasUniqueDirectOriginalReference(rows.slice(0, mid + 1).map(rowText).join('\n'), quote)) high = mid;
    else low = mid + 1;
  }
  const end = low;
  low = 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (hasUniqueDirectOriginalReference(rows.slice(mid, end + 1).map(rowText).join('\n'), quote)) low = mid;
    else high = mid - 1;
  }
  return { version: 1, top: rows[low]!.baseline, bottom: rows[end]!.baseline };
}

/** 保留未核的全部实印行，含不在初读清单中的项目、日期、表头和脚注。 */
export function focusedNativePdfSource(pageId: string, layout: PdfTextLayout, hiddenRows: ReadonlySet<number>,
  pending: readonly DirectOriginalSourceExcerpt[], band?: DirectOriginalImageMapping['rowBand']) {
  if (!layout.rows.length) return;
  const ranges = band ? nativeBandRanges(layout, band) : undefined;
  if (band ? !ranges : layout.reviewTextCoverage !== 'native_glyphs') return;
  const groups: PdfTextRow[][] = [];
  for (const rows of ranges ?? [layout.rows]) {
    let group: PdfTextRow[] = [];
    for (const row of rows) {
      if (hiddenRows.has(row.baseline)) {
        group = [];
      } else {
        if (!group.length) groups.push(group);
        group.push(row);
      }
    }
  }
  // 同一引文在隐藏行或断口也成立时，本轮不能仅靠余下的文字声称定位成功。
  const whole = layout.rows.map(rowText).join('\n');
  const header = band?.header && ranges?.[0];
  const headerBaselines = new Set(header ? header.map(row => row.baseline) : []);
  const locate = (excerpt: DirectOriginalSourceExcerpt) => {
    if (excerpt.pageSourceSpanId !== pageId || !hasUniqueDirectOriginalReference(whole, excerpt.quote)) return;
    const location = locateQuote(groups, excerpt.quote);
    if (location && (!headerBaselines.has(location.top) || ['context', 'heading'].includes(excerpt.role))) return location;
  };
  if (!groups.length || pending.some(excerpt => excerpt.clarity !== 'clear' || !locate(excerpt))) return;
  return {
    nativeText: groups.map(rows => rows.map(rowText).join('\n')).join('\n\n'),
    rowGroups: groups.map(rows => rows.map(row => [row.baseline, ...row.cells.map(cell => cell.left)])),
    locate
  };
}

export type FocusedNativePdfSource = NonNullable<ReturnType<typeof focusedNativePdfSource>>;

/** 仅当实际裁切范围以及复用的页内表头都拥有完整字形证据时，用文本代替这两个像素区域。 */
function nativeBandRanges(layout: PdfTextLayout, band: NonNullable<DirectOriginalImageMapping['rowBand']>) {
  const { pageHeight, reviewTextCoverage, nativeGlyphExclusions } = layout;
  if (!pageHeight || !Number.isInteger(band.firstRow) || !Number.isInteger(band.endRow)
    || band.firstRow < 0 || band.endRow > layout.rows.length || band.firstRow >= band.endRow
    || band.pageImageHeight <= 0 || band.bottom > band.pageImageHeight
    || reviewTextCoverage !== 'native_glyphs' && !nativeGlyphExclusions?.length) return;
  const pixels = band.pageImageHeight / pageHeight;
  const covered = (start: number, end: number) => Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
    && (reviewTextCoverage === 'native_glyphs' || nativeGlyphExclusions!.every(exclusion =>
      end + 1 < exclusion.top * pixels || start - 1 > exclusion.bottom * pixels));
  if (!covered(band.top, band.bottom)) return;
  const rows = layout.rows.slice(band.firstRow, band.endRow);
  const contained = (row: PdfTextRow, start: number, end: number) => row.ink
    && row.ink.top * pixels >= start - 1 && row.ink.bottom * pixels <= end + 1;
  const intersecting = (row: PdfTextRow, start: number, end: number) => row.ink
    && row.ink.top * pixels < end && row.ink.bottom * pixels > start;
  if (rows.some(row => !contained(row, band.top, band.bottom))
    || layout.rows.some(row => intersecting(row, band.top, band.bottom) && !rows.includes(row))) return;
  const header = band.header;
  if (!header) return [rows];
  if (header.bottom > band.top || !covered(header.top, header.bottom)) return;
  const headers = layout.rows.slice(0, band.firstRow).filter(row => intersecting(row, header.top, header.bottom));
  if (!headers.length || headers.some(row => !contained(row, header.top, header.bottom))) return;
  return [headers, rows];
}

/** 裁掉可以逐像素证明为空白的外缘，保留全部可见内容。扫描日期、表头、手写标记也在原位。 */
export async function cropFocusedReviewImage(image: DirectOriginalImageMapping, directory: string) {
  const original = await readFile(image.path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!original) return;
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  if (digest(original) !== image.sha256) throw new Error('DIRECT_ORIGINAL_P03_IMAGE_HASH_MISMATCH');
  const source = await loadImage(original);
  if (source.width !== image.width || source.height !== image.height) throw new Error('DIRECT_ORIGINAL_P03_IMAGE_SIZE_MISMATCH');
  const canvas = createCanvas(source.width, source.height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, source.width, source.height);
  context.drawImage(source, 0, 0);
  const { data } = context.getImageData(0, 0, source.width, source.height);
  let left = source.width;
  let top = source.height;
  let right = 0;
  let bottom = 0;
  for (let y = 0, offset = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++, offset += 4) {
      if (data[offset] === 255 && data[offset + 1] === 255 && data[offset + 2] === 255) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = y + 1;
    }
  }
  if (left >= right || top >= bottom) return;
  const margin = 8;
  left = Math.max(0, left - margin);
  top = Math.max(0, top - margin);
  right = Math.min(source.width, right + margin);
  bottom = Math.min(source.height, bottom + margin);
  const width = right - left;
  const height = bottom - top;
  if (width * height > source.width * source.height * 0.875) return;
  const cropped = createCanvas(width, height);
  cropped.getContext('2d').drawImage(canvas, left, top, width, height, 0, 0, width, height);
  const bytes = cropped.toBuffer('image/png');
  if (bytes.length >= original.length) return;
  const sha256 = digest(bytes);
  const parentView = image.rowBand ? `page-${image.page}-rows-${image.rowBand.firstRow}-${image.rowBand.endRow}` : `page-${image.page}`;
  const path = join(directory, `p03-content-${sha256}-${parentView}.png`);
  await writeFile(path, bytes, { mode: 0o600 });
  return {
    image: { ...image, path, sha256, width, height, mediaType: 'image/png' as const },
    proof: { originalImageSha256: image.rowBand?.pageImageSha256 ?? image.sha256,
      sourceImageSha256: image.sha256, originalWidth: image.width, originalHeight: image.rowBand?.pageImageHeight ?? image.height,
      left, right, top: top + (image.rowBand?.top ?? 0), bottom: bottom + (image.rowBand?.top ?? 0), method: 'visible_pixels_v1' }
  };
}
