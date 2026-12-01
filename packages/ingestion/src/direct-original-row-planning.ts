import { readFile } from 'node:fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DirectOriginalImageMapping, PdfRowBand } from './direct-original-source.js';
import type { PdfTextLayout, PdfTextRow } from './pdf-text-layout.js';

export interface OriginalPageReadPlan {
  estimatedOutputTokens: number;
  bands: PdfRowBand[];
}

const pageOutputOverhead = 900;
const minimumRows = 4;

export function originalReadOutputTarget(maxOutputTokens: number): number {
  // 给原文长句、历史列、引用和模型额外排版保留余量。这个估算不限制实际结果数。
  return Math.floor(maxOutputTokens * 0.58);
}

type SafeCut = { row: number; pixel: number; boundary?: boolean };

/** 只在已证明的间隙切分。各子段始终覆盖像素与行号的原始域。 */
function partitionRows(costs: readonly number[], cuts: readonly SafeCut[], height: number,
  target: number, requireWithinBudget = false): PdfRowBand[] {
  const sum = [0];
  for (const cost of costs) sum.push(sum.at(-1)! + cost);
  const bands: PdfRowBand[] = [];
  function append(firstRow: number, endRow: number, top: number, bottom: number) {
    const cost = sum[endRow]! - sum[firstRow]!;
    let best: SafeCut | undefined;
    let bestScore = Infinity;
    if (pageOutputOverhead + cost > target) {
      for (const cut of cuts) {
        if (cut.row < firstRow + minimumRows || cut.row > endRow - minimumRows
          || cut.pixel <= top || cut.pixel >= bottom) continue;
        const balance = Math.abs(2 * (sum[cut.row]! - sum[firstRow]!) - cost);
        const score = balance - (cut.boundary ? Math.min(3_000, cost / 4) : 0);
        if (score < bestScore) { best = cut; bestScore = score; }
      }
    }
    if (!best) {
      bands.push({ firstRow, endRow, top, bottom });
      return;
    }
    append(firstRow, best.row, top, best.pixel);
    append(best.row, endRow, best.pixel, bottom);
  }
  append(0, costs.length, 0, height);
  return bands.length > 1 && (!requireWithinBudget || bands.every(band =>
    pageOutputOverhead + sum[band.endRow]! - sum[band.firstRow]! <= target)) ? bands : [];
}

function pdfColumnHeading(row: PdfTextRow): boolean {
  const labels = row.cells.map(cell => cell.text.normalize('NFKC').replace(/\s+/gu, ''));
  return labels.some(text => /^(?:检查|检验|测量|检测)?(?:项目(?:名称)?|指标|名称)$/u.test(text))
    && labels.some(text => /^(?:检查|检验|测量|检测)?(?:结果|数值|本次(?:结果)?|单位|参考(?:范围|值|区间))$/u.test(text));
}

function planNativeRows(layout: PdfTextLayout, height: number, target: number): OriginalPageReadPlan {
  const rows = layout.rows;
  const headers = new Set(rows.flatMap((row, index) => pdfColumnHeading(row) ? [index] : []));
  const costs = rows.map(({ cells }, index) => {
    const characters = cells.reduce((total, cell) => total + cell.text.length, 0);
    if (headers.has(index)) return 100 + characters;
    const columns = cells.length;
    return (columns > 1 ? 530 + Math.max(0, columns - 2) * 85 : 200) + characters * 2;
  });
  const estimatedOutputTokens = pageOutputOverhead + costs.reduce((sum, cost) => sum + cost, 0);
  if (estimatedOutputTokens <= target || !layout.pageHeight || rows.some(row => !row.ink)) {
    return { estimatedOutputTokens, bands: [] };
  }
  const scale = height / layout.pageHeight;
  const cuts = rows.slice(1).flatMap((next, offset) => {
    const index = offset + 1;
    const before = rows[index - 1]!;
    const previousBottom = before.ink!.bottom;
    const nextTop = next.ink!.top;
    if ((nextTop - previousBottom) * scale < 4) return [];
    // 段标题和下一行表头一起保留。独立右列或缩进的单行可能是原行的续写。
    const section = next.cells.length === 1 && headers.has(index + 1)
      && next.cells[0]!.left <= rows[index + 1]!.cells[0]!.left;
    if (headers.has(index - 1) || !section && next.cells.length <= 1) return [];
    if (!section && (next.cells[0]?.left ?? 0) > (before.cells[0]?.left ?? 0) + 10) return [];
    return [{ row: index, pixel: Math.round((previousBottom + nextTop) * scale / 2), boundary: section }];
  });
  const bands = partitionRows(costs, cuts, height, target).map(band => {
    const first = rows[band.firstRow]!;
    if (first.cells.length < 2 || headers.has(band.firstRow) || headers.has(band.firstRow + 1)) return band;
    const headerIndex = [...headers].findLast(index => index < band.firstRow);
    if (headerIndex === undefined) return band;
    const header = rows[headerIndex]!;
    if (!header.ink || !header.cells.every(cell => first.cells.some(other => Math.abs(cell.left - other.left) <= 10))) return band;
    // 只有当前行确实延续同样的列时复用表头，防止跨表套用单位。
    if (rows.slice(headerIndex + 1, band.firstRow).some(row =>
      row.cells[0]!.left < header.cells[0]!.left - 8)) return band;
    const top = Math.floor(header.ink.top * scale);
    const bottom = Math.ceil(header.ink.bottom * scale);
    return top >= 0 && bottom <= band.top ? { ...band, header: { top, bottom } } : band;
  });
  return { estimatedOutputTokens, bands };
}

type RasterLine = { top: number; bottom: number; left: number; right: number; width: number };

/** 只统计光栅的行距和墨迹宽度，不读取文字、不根据图像猜测临床字段。 */
async function planScannedRows(image: DirectOriginalImageMapping, target: number): Promise<OriginalPageReadPlan> {
  const bytes = await readFile(image.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!bytes || image.width < 240 || image.height < 360) return { estimatedOutputTokens: 2_400, bands: [] };
  const original = await loadImage(bytes);
  if (original.width !== image.width || original.height !== image.height) throw new Error('ROW_BAND_IMAGE_INVALID');
  const scale = Math.min(1, 900 / image.width, 1_600 / image.height);
  const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(original, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  const lines: RasterLine[] = [];
  const minimumInk = Math.max(3, Math.round(width * 0.009));
  for (let y = 0; y < height; y++) {
    let ink = 0;
    let left = width;
    let right = 0;
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      if (Math.max(data[p]!, data[p + 1]!, data[p + 2]!) >= 185) continue;
      ink++;
      left = Math.min(left, x);
      right = x;
    }
    if (ink < minimumInk) continue;
    const last = lines.at(-1);
    if (last && y - last.bottom <= 1) {
      last.bottom = y + 1;
      last.left = Math.min(last.left, left);
      last.right = Math.max(last.right, right);
      last.width = Math.max(last.width, ink);
    } else lines.push({ top: y, bottom: y + 1, left, right, width: ink });
  }
  const rules = lines.filter(line => line.bottom - line.top <= 5 && line.width > width * 0.68);
  const rows = lines.filter(line => line.bottom - line.top >= 3 && !rules.includes(line));
  const costs = rows.map(row => row.right - row.left > width * 0.32 ? 560 : 370);
  const estimatedOutputTokens = Math.max(2_400, pageOutputOverhead + costs.reduce((sum, cost) => sum + cost, 0));
  if (estimatedOutputTokens <= target || rows.length < minimumRows * 2) return { estimatedOutputTokens, bands: [] };

  // 先找规律行距和位置，再在原始像素上逐一确认连续白行。
  const pitch = rows.slice(1).map((row, index) => row.top - rows[index]!.top).sort((a, b) => a - b);
  const typicalPitch = pitch[Math.floor(pitch.length / 2)]!;
  const probe = createCanvas(image.width, 3).getContext('2d');
  const toOriginalY = (y: number) => Math.round(y * image.height / height);
  const cuts = rows.slice(1).flatMap((next, offset) => {
    const previous = rows[offset]!;
    const gap = next.top - previous.bottom;
    const newSection = gap >= typicalPitch * 1.4;
    // 扫描页的横线无法证明哪一行是表头。只在分隔独立区块的空白处切分。
    if (gap < 3 || !newSection
      || rules.some(rule => rule.top >= previous.bottom && rule.bottom <= next.top)) return [];
    const pixel = toOriginalY((next.top + previous.bottom) / 2);
    probe.fillStyle = '#fff';
    probe.fillRect(0, 0, image.width, 3);
    probe.drawImage(original, 0, pixel - 1, image.width, 3, 0, 0, image.width, 3);
    const pixels = probe.getImageData(0, 0, image.width, 3).data;
    if (pixels.some((color, index) => index % 4 !== 3 && color < 248)) return [];
    return [{ row: offset + 1, pixel }];
  });
  const bands = partitionRows(costs, cuts, image.height, target, true).map(band =>
    ({ top: band.top, bottom: band.bottom, firstRow: band.top, endRow: band.bottom }));
  return { estimatedOutputTokens, bands };
}

export function planOriginalPageRead(image: DirectOriginalImageMapping, maxOutputTokens: number,
  layout?: PdfTextLayout, nativeText?: string): Promise<OriginalPageReadPlan> {
  const target = originalReadOutputTarget(maxOutputTokens);
  if (layout) return Promise.resolve(planNativeRows(layout, image.height, target));
  // 图上的轴线、竖排字和数据标签可能使文字排布无法用于裁切。优先保留完整图表与栏目。
  if (nativeText?.trim()) return Promise.resolve({
    estimatedOutputTokens: 2_400 + 3 * nativeText.length, bands: []
  });
  return planScannedRows(image, target);
}
