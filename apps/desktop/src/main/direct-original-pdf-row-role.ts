import type { PdfRenderPixels, PdfTextCell, PdfTextLayout, PdfTextRow } from '@ingestion';
import { isPdfTableFlagLabel, isPdfTableResultLabel, tableText } from './direct-original-pdf-table.js';

export type PdfResultColumnHeader = { row: PdfTextRow; label: PdfTextCell; result: PdfTextCell };
export type PdfRowRoleTarget = { key: string; row: PdfTextRow; label: PdfTextCell; result: PdfTextCell; header: PdfResultColumnHeader };

function columnRole(text: string): 'name' | 'result' | 'other' | undefined {
  if (/^(?:项目|项目名称|检验项目|检查项目|检测项目|item|test)$/iu.test(text)) return 'name';
  if (isPdfTableResultLabel(text)) return 'result';
  if (isPdfTableFlagLabel(text)
    || /^(?:单位|参考(?:范围|区间|值)|检测下限|检出限|(?:检查|检验|检测)?方法|unit|reference(?: range| interval)?|method)$/iu.test(text)) return 'other';
}

function printedRole(text: string) {
  const label = /^([^:=]{1,32})\s*[:=]/u.exec(tableText(text))?.[1];
  return label && columnRole(label.trim());
}

function hasOnlyResultPair(row: PdfTextRow) {
  return row.cells.length >= 2 && !['other', 'name'].includes(printedRole(row.cells[1]!.text) || '')
    && row.cells.slice(2).every(cell => /^[-‐‑‒–—−]+$/u.test(tableText(cell.text)));
}

/** 可见分隔线优先于对齐的文字。无表头时须有上下两条原表行线及同列相邻项目。 */
export function provePdfResultColumn(pixels: PdfRenderPixels, layout: PdfTextLayout, index: number,
  label: PdfTextCell, result: PdfTextCell, visible: (row: PdfTextRow, cell: PdfTextCell) => boolean,
  onUnverifiedHeader?: (header: PdfResultColumnHeader) => void) {
  const row = layout.rows[index];
  const ink = row?.ink;
  if (!row || !ink || !layout.pageHeight || ['other', 'name'].includes(printedRole(result.text) || '')) return false;
  const { data, width, height } = pixels;
  const scale = height / layout.pageHeight;
  const sample = Math.max(2, Math.ceil(scale * 1.5));
  const shade = (x: number, y: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return 255;
    const at = (y * width + x) * 4;
    return Math.min(data[at]!, data[at + 1]!, data[at + 2]!);
  };
  const top = Math.ceil(ink.top * scale);
  const bottom = Math.floor(ink.bottom * scale);
  for (let x = Math.ceil(label.right * scale); x < Math.floor(result.left * scale); x++) {
    let stroke = 0;
    for (let y = top; y < bottom; y++) {
      if (shade(x, y) + 8 < Math.min(shade(x - sample, y), shade(x + sample, y))) stroke++;
    }
    if (stroke >= (bottom - top) * 0.65) return false;
  }

  const aligned = (first: PdfTextCell, second: PdfTextCell) => Math.abs(first.left - second.left) <= 2;
  for (let previous = index - 1; previous >= 0; previous--) {
    const header = layout.rows[previous]!;
    if (row.baseline - header.baseline > 100) break;
    const roles = header.cells.flatMap((cell, column) => {
      const role = columnRole(tableText(cell.text));
      const next = header.cells[column + 1];
      return role ? [{ cell, role, right: next?.left }] : [];
    });
    const owns = (field: PdfTextCell, column: typeof roles[number]) => field.left >= column.cell.left - 2
      && (column.right !== undefined ? field.right < column.right
        : field.left - column.cell.left <= Math.max(8, column.cell.right - column.cell.left));
    const leftRole = roles.find(role => owns(label, role));
    const rightRole = roles.find(role => owns(result, role));
    if (!leftRole && !rightRole) continue;
    if (leftRole?.role !== 'name' || rightRole?.role !== 'result' || roles[0]?.role !== 'name'
      || roles.indexOf(rightRole) !== roles.indexOf(leftRole) + 1) return false;
    if (visible(header, leftRole.cell) && visible(header, rightRole.cell)) return true;
    onUnverifiedHeader?.({ row: header, label: leftRole.cell, result: rightRole.cell });
    return false;
  }

  const neighbor = (item: PdfTextRow | undefined) => item && hasOnlyResultPair(item)
    && aligned(item.cells[0]!, label) && aligned(item.cells[1]!, result) && item.cells[0]!.text !== label.text
    && visible(item, item.cells[0]!) && visible(item, item.cells[1]!);
  const previous = layout.rows[index - 1];
  const next = layout.rows[index + 1];
  if (row.cells[0] !== label || !hasOnlyResultPair(row) || !neighbor(previous) && !neighbor(next)) return false;
  const left = Math.ceil(label.left * scale);
  const right = Math.floor(result.right * scale);
  const maximumGap = Math.ceil(scale * 8);
  const hasRule = (from: number, until: number) => {
    for (let y = from; y < until; y++) {
      let covered = 0;
      let gap = 0;
      let longestGap = 0;
      for (let x = left; x < right; x++) {
        if (shade(x, y) + 4 < Math.min(shade(x, y - sample), shade(x, y + sample))) {
          covered++;
          gap = 0;
        } else {
          gap++;
          longestGap = Math.max(longestGap, gap);
        }
      }
      if (covered >= (right - left) * 0.45 && longestGap <= maximumGap) return true;
    }
    return false;
  };
  const rowHeight = bottom - top;
  return hasRule(Math.max(top - rowHeight, Math.ceil((previous?.ink?.bottom ?? 0) * scale)), top)
    && hasRule(bottom, Math.min(bottom + rowHeight, Math.floor((next?.ink?.top ?? layout.pageHeight) * scale)));
}
