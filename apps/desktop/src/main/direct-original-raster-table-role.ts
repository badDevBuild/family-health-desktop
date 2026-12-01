import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DirectOriginalReadingResult } from '@contracts';
import type { DirectOriginalImageMapping, PdfTextCell, PdfTextLayout, PdfTextRow } from '@ingestion';
import type { PdfRowRoleTarget } from './direct-original-pdf-row-role.js';
import { planBlindRasterTableRow, planRasterPageReview, rasterLineInk, rasterLineRectangle,
  type RasterPageReview } from './direct-original-raster-review.js';

const literal = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
type Box = { left: number; top: number; right: number; bottom: number };
type LocatedCell = { text: string; ink: Box };
type RasterTableRoleAssessment = { confirmed: ReadonlySet<string>; unlocatedTarget?: string };

function locateReviewedCells(lines: RasterPageReview['lines'], cells: readonly LocatedCell[], hasInk: (bounds: Box) => boolean) {
  return lines.map(line => {
    const bounds = rasterLineRectangle(line);
    // 回包框可能延伸到空白。按框内实际落入的字格消歧，其他行列即使不在目标中也参与检查。
    const occupied = cells.filter(({ ink }) => {
      const overlap = { left: Math.max(bounds.left, ink.left), top: Math.max(bounds.top, ink.top),
        right: Math.min(bounds.right, ink.right), bottom: Math.min(bounds.bottom, ink.bottom) };
      return overlap.left < overlap.right && overlap.top < overlap.bottom && hasInk(overlap);
    });
    return { line, occupied, bounds };
  });
}

function confirmsReviewedCell(proof: ReturnType<typeof locateReviewedCells>, cell: LocatedCell) {
  const matches = proof.filter(({ occupied }) => occupied.includes(cell));
  const match = matches[0];
  return matches.length === 1 && match?.occupied.length === 1
    && match.line.clarity === 'clear' && literal(match.line.text) === literal(cell.text);
}

export function assessRasterTableRoleCells(lines: RasterPageReview['lines'], headers: readonly LocatedCell[],
  rows: ReadonlyMap<string, readonly LocatedCell[]>, hasInk: (bounds: Box) => boolean,
  surroundingCells: readonly LocatedCell[] = []): RasterTableRoleAssessment {
  const cells = [...headers, ...[...rows.values()].flat(), ...surroundingCells];
  const proof = locateReviewedCells(lines, cells, hasInk);
  const confirms = (cell: LocatedCell) => confirmsReviewedCell(proof, cell);
  const confirmed = new Set<string>();
  if (headers.length !== 2 || !headers.every(confirms)) return { confirmed };
  for (const [key, cells] of rows) if (cells.length === 2 && cells.every(confirms)) confirmed.add(key);
  const pending = [...rows].filter(([key]) => !confirmed.has(key));
  const [target] = pending;
  if (pending.length !== 1 || target?.[1].length !== 2) return { confirmed };
  const [label, result] = target[1] as readonly [LocatedCell, LocatedCell];
  if ([label, result].some(cell => !confirms(cell) && proof.some(entry => entry.occupied.includes(cell)))) return { confirmed };
  const acceptedCells = new Set([...headers, ...[...confirmed].flatMap(key => rows.get(key) ?? [])]);
  const matching = (cell: LocatedCell) => proof.filter(entry => entry.line.clarity === 'clear'
    && literal(entry.line.text) === literal(cell.text) && entry.occupied.every(other => !acceptedCells.has(other)));
  // 只补两格原字已齐、同一行的旧框未落到实际字带的剩余目标。
  const pairs = matching(label).flatMap(left => matching(result).filter(right => left.bounds.right <= right.bounds.left
    && left.bounds.top < right.bounds.bottom && right.bounds.top < left.bounds.bottom));
  return pairs.length === 1 ? { confirmed, unlocatedTarget: target[0] } : { confirmed };
}

/** 只保留同一物理行已定位两格内的像素。其他格和行不得穿过裁剪范围。 */
export async function planIsolatedRasterTableRowReview(reading: DirectOriginalReadingResult, image: DirectOriginalImageMapping,
  layout: PdfTextLayout, target: PdfRowRoleTarget, originalSha256: string, directory: string) {
  const { row, label, result } = target;
  const candidate = reading.extraction.candidates.find(item => item.localKey === target.key);
  const pageHeight = layout.pageHeight;
  const rowIndex = layout.rows.indexOf(row);
  const labelIndex = row.cells.indexOf(label);
  if (!candidate || !pageHeight || rowIndex < 0 || labelIndex < 0 || row.cells[labelIndex + 1] !== result
    || !row.ink || row.baseline <= target.header.row.baseline || label.right >= result.left
    || literal(label.text) !== literal(candidate.originalName) || literal(result.text) !== literal(candidate.value.rawText ?? '')) return;
  const scale = image.height / pageHeight;
  const top = Math.floor(row.ink.top * scale);
  const bottom = Math.ceil(row.ink.bottom * scale);
  const regions = [label, result].map(cell => ({ top, bottom, left: Math.floor(cell.left * scale), right: Math.ceil(cell.right * scale) }));
  const [labelRegion, resultRegion] = regions as [Box, Box];
  if (top < 0 || bottom > image.height || labelRegion.left < 0 || resultRegion.right > image.width
    || labelRegion.right >= resultRegion.left || bottom <= top) return;
  const sharesPixels = layout.rows.some(item => item.ink && item.ink.top * scale < bottom && item.ink.bottom * scale > top
    && item.cells.some(cell => cell !== label && cell !== result && regions.some(region =>
      cell.left * scale < region.right && cell.right * scale > region.left)));
  if (sharesPixels) return;
  const bytes = await readFile(image.path);
  const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  if (digest(bytes) !== image.sha256) return;
  const original = await loadImage(bytes);
  if (original.width !== image.width || original.height !== image.height) return;
  const left = labelRegion.left;
  const right = resultRegion.right;
  const width = right - left;
  const height = bottom - top;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  for (const region of regions) {
    const cellWidth = region.right - region.left;
    context.drawImage(original, region.left, top, cellWidth, height, region.left - left, 0, cellWidth, height);
  }
  const png = canvas.toBuffer('image/png');
  const sha256 = digest(png);
  const crop = { ...image, width, height, sha256, path: join(directory, `table-row-${sha256}.png`), mediaType: 'image/png' as const };
  const fields = regions.map(region => ({ left: (region.left - left) / width, top: 0, right: (region.right - left) / width, bottom: 1 }));
  const cells = [label, result].map((cell, index) => ({ text: cell.text, ink: fields[index]! }));
  const hasInk = await rasterLineInk(png, crop, true);
  if (!hasInk || !fields.every(hasInk)) return;
  const plan = planBlindRasterTableRow(crop, reading.documentId, originalSha256, target.key, fields);
  if (!plan) return;
  await writeFile(crop.path, png, { mode: 0o600 });
  const proof = { pageSourceSpanId: image.sourceSpanId, originalImageSha256: image.sha256,
    originalWidth: image.width, originalHeight: image.height, left, top, right, bottom, regions };
  return { ...plan, crop, prompt: plan.prompt + '\nP03_TABLE_ROW_PROOF=' + JSON.stringify(proof),
    verify: (output: unknown) => {
      const response = plan.decode(output);
      if (!response.complete || response.lines.length !== 2) return false;
      const located = locateReviewedCells(response.lines, cells, hasInk);
      return cells.every(cell => confirmsReviewedCell(located, cell));
    } };
}

export function verifyRasterTableRoleCells(lines: RasterPageReview['lines'], headers: readonly LocatedCell[],
  rows: ReadonlyMap<string, readonly LocatedCell[]>, hasInk: (bounds: Box) => boolean,
  surroundingCells: readonly LocatedCell[] = []): ReadonlySet<string> {
  return assessRasterTableRoleCells(lines, headers, rows, hasInk, surroundingCells).confirmed;
}

/** 只为可见的现有项目格、结果格补一次表头证明。裁图并不生成新值。 */
export async function planRasterTableRoleReview(reading: DirectOriginalReadingResult, image: DirectOriginalImageMapping,
  layout: PdfTextLayout, targets: readonly PdfRowRoleTarget[], originalSha256: string, directory: string) {
  const focus = targets[0];
  const pageHeight = layout.pageHeight;
  if (!focus || !pageHeight || targets.length > 8 || targets.some(target => target.header.row !== focus.header.row
    || target.header.label !== focus.header.label || target.header.result !== focus.header.result)) return;
  const rows = [...new Set([focus.header.row, ...targets.map(target => target.row)])];
  if (rows.length !== targets.length + 1 || rows.some(row => !row.ink)) return;
  const inspect = [{ row: focus.header.row, label: focus.header.label, result: focus.header.result }, ...targets];
  const scale = image.height / pageHeight;
  const left = Math.max(0, Math.floor(Math.min(...inspect.map(item => item.label.left)) * scale) - 12);
  const right = Math.min(image.width, Math.ceil(Math.max(...inspect.map(item => item.result.right)) * scale) + 12);
  const top = Math.max(0, Math.floor(Math.min(...rows.map(row => row.ink!.top)) * scale) - 10);
  const bottom = Math.min(image.height, Math.ceil(Math.max(...rows.map(row => row.ink!.bottom)) * scale) + 10);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0 || height > image.height / 2) return;
  const bytes = await readFile(image.path);
  const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  if (digest(bytes) !== image.sha256) return;
  const original = await loadImage(bytes);
  if (original.width !== image.width || original.height !== image.height) return;
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(original, left, top, width, height, 0, 0, width, height);
  const png = canvas.toBuffer('image/png');
  const sha256 = digest(png);
  const path = join(directory, `table-role-${sha256}.png`);
  await writeFile(path, png, { mode: 0o600 });
  const crop = { ...image, width, height, sha256, path, mediaType: 'image/png' as const };
  const plan = planRasterPageReview(reading, crop, targets.map(target => target.key), 'table_roles', originalSha256);
  if (!plan) return;
  const toPosition = (row: PdfTextRow, cell: PdfTextCell): LocatedCell => {
    const x = (value: number) => Math.max(0, Math.min(1, (value * scale - left) / width));
    const y = (value: number) => Math.max(0, Math.min(1, (value * scale - top) / height));
    const ink = { left: x(cell.left), right: x(cell.right), top: y(row.ink!.top), bottom: y(row.ink!.bottom) };
    return { text: cell.text, ink };
  };
  const positions = (item: (typeof inspect)[number]) =>
    [toPosition(item.row, item.label), toPosition(item.row, item.result)];
  const header = positions(inspect[0]!);
  const expectedRows = new Map(targets.map(target => [target.key, positions(target)]));
  const requested = new Set(inspect.flatMap(item => [item.label, item.result]));
  const surrounding = layout.rows.flatMap(row => row.ink && row.ink.top * scale < bottom && row.ink.bottom * scale > top
    ? row.cells.filter(cell => !requested.has(cell) && cell.left * scale < right && cell.right * scale > left)
      .map(cell => toPosition(row, cell))
    : []);
  const imageProof = { pageSourceSpanId: image.sourceSpanId, originalImageSha256: image.sha256,
    originalWidth: image.width, originalHeight: image.height, left, top, right, bottom };
  return { ...plan, crop, prompt: plan.prompt + '\nP03_TABLE_ROLE_PROOF=' + JSON.stringify(imageProof),
    verify: async (output: unknown) => {
      const proof = plan.decode(output);
      const hasInk = proof.complete ? await rasterLineInk(png, crop, true) : undefined;
      return hasInk ? assessRasterTableRoleCells(proof.lines, header, expectedRows, hasInk, surrounding)
        : { confirmed: new Set<string>() };
    } };
}
