import { nativeReviewGlyphsCover, type PdfTextCell, type PdfTextLayout, type PdfTextRow } from '@ingestion';
import { parseDirectOriginalPrintedNumber } from '@core';

export const tableText = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const labRecognitionMark = /^【(?:\p{Script=Han}{1,16}HR|[\p{L}\p{N}·-]{0,24}互认(?:标识)?)】/u;
export const isPrintedLabRecognitionMark = (value: string | undefined): value is string =>
  Boolean(value && labRecognitionMark.exec(value)?.[0] === value);

const headerPatterns = {
  name: /^(?:项目|项目名称|检验项目|检查项目|检测项目|item|test)$/iu,
  result: /^(?:(?:检查|检验|检测|测定)?结果|result)$/iu,
  unit: /^(?:单位|unit)$/iu,
  range: /^(?:参考范围|参考区间|参考值|reference range)$/iu,
  detectionLimit: /^(?:检测下限|检出限)$/u,
  flag: /^(?:提示|异常标志|flag)$/iu,
  method: /^(?:(?:检测|检验|测试)?方法|method)(?:\s*\([^()]*\))?$/iu
};
type Column = keyof typeof headerPatterns | 'annotation';
type Header = { columns: Array<PdfTextCell & { role: Exclude<Column, 'annotation'> }>; combinedResultUnit: boolean; conventionalOrder: boolean };
export type PdfTableRow = { baseline: number; tableTop: number; tableBottom: number; cells: Partial<Record<Column, string>>; context: string; text: string;
  rowStart: number; columnStart: number; columnLabel: string; nameLabel: string; labelledText?: string };

const combinedResultUnitHeader = /^(?:(?:检查|检验|检测|测定)?结果|result) (?:单位|unit)$/iu;
export const isPdfTableFlagLabel = (value: string): boolean => headerPatterns.flag.test(tableText(value));
export const isPdfTableResultLabel = (value: string): boolean => headerPatterns.result.test(tableText(value));
export const isPdfTableItemLabel = (value: string): boolean => headerPatterns.name.test(tableText(value));

function tableHeader(row: PdfTextRow): Header | undefined {
  const combinedResultUnit = row.cells.some(cell => combinedResultUnitHeader.test(tableText(cell.text)));
  const columns = row.cells.map(cell => {
    const text = tableText(cell.text);
    const role = combinedResultUnitHeader.test(text) ? 'result'
      : (Object.entries(headerPatterns) as Array<[Exclude<Column, 'annotation'>, RegExp]>)
        .find(([, pattern]) => pattern.test(text))?.[0];
    return role ? { ...cell, role } : null;
  });
  if (columns.some(column => column === null)) return undefined;
  const header = columns.filter(column => column !== null);
  const roles = header.map(column => column.role);
  const result = roles.indexOf('result');
  const unit = roles.indexOf('unit');
  if (!roles.includes('name') || result < 0 || new Set(roles).size !== roles.length
    || !roles.some(role => role === 'range' || role === 'detectionLimit') || combinedResultUnit !== (unit < 0)
    || header.some((column, index) => index > 0 && column.left < header[index - 1]!.right)) return undefined;
  return { columns: header, combinedResultUnit, conventionalOrder: roles[0] === 'name' && (combinedResultUnit || unit === result + 1) };
}

export const isPdfTableHeader = (row: PdfTextRow): boolean => tableHeader(row) !== undefined;

/** 字形与表头左侧严格对齐时，列的右界是下一真实列，不能用相邻标题的中点截断长字。 */
function captureLeftAlignedRow(row: PdfTextRow, header: Header): Partial<Record<Column, string>> | undefined {
  if (header.combinedResultUnit || header.columns.some(column => column.role === 'detectionLimit')) return;
  const nameIndex = header.columns.findIndex(column => column.role === 'name');
  const nameLeft = header.columns[nameIndex]!.left;
  const nameRight = header.columns[nameIndex + 1]?.left ?? Infinity;
  const cells: Partial<Record<Column, string>> = {};
  for (const [index, cell] of row.cells.entries()) {
    const columnIndex = header.columns.findIndex(column => Math.abs(column.left - cell.left) <= 2);
    const column = header.columns[columnIndex];
    const previous = row.cells[index - 1];
    const previousEnd = previous?.right ?? 0;
    if (!column) {
      // PDF 字体可能把名称末尾的括号单独排在项目列中。只接续这一格的完整括号字。
      if (!previous || Math.abs(previous.left - nameLeft) > 2 || !cells.name || cell.left < previousEnd - 1.5
        || cell.right >= nameRight - 2 || !/^[（(][^（）()]+[）)]$/u.test(cell.text)) return;
      cells.name += cell.text;
      continue;
    }
    if (cell.left < previousEnd - 0.5 || cells[column.role] !== undefined
      || cell.right >= (header.columns[columnIndex + 1]?.left ?? Infinity) - 2) return;
    cells[column.role] = cell.text;
  }
  if (cells.name && cells.result) return cells;
}

function captureRow(row: PdfTextRow, header: Header): Partial<Record<Column, string>> | undefined {
  const { columns } = header;
  const starts = columns.map((column, index) => {
    const previous = columns[index - 1];
    // 实际数据可略早于左对齐的表头。相邻列的中线用于分类，跨边界的整段原值+单位必须特殊验证。
    return previous ? column.role === 'flag' ? column.left - 8 : (previous.right + column.left) / 2 : column.left - 8;
  });
  if (row.cells.some((cell, index) => cell.left < starts[0]! || index > 0 && cell.left < row.cells[index - 1]!.right - 0.5)) return undefined;
  const flagColumn = columns.findIndex(column => column.role === 'flag');
  const resultColumn = columns.findIndex(column => column.role === 'result');
  const unitColumn = resultColumn + 1;
  const unitStart = columns[unitColumn]?.left ?? Infinity;
  const out: Partial<Record<Column, string>> = {};
  for (const cell of row.cells) {
    if (out.name !== undefined && flagColumn > 0 && columns[flagColumn - 1]?.role === 'name' && columns[flagColumn + 1]
      && cell.left < columns[flagColumn]!.left && cell.right < columns[flagColumn + 1]!.left
      && /^【[^【】]+】$/u.test(cell.text)) {
      if (out.annotation !== undefined) return undefined;
      out.annotation = cell.text;
      continue;
    }
    let index = starts.findLastIndex(start => cell.left >= start);
    // 某些报告把互认标识和结果印成连续文字块。只在实际结果列内识别这个原字标识。
    const recognition = index === resultColumn && cell.right <= unitStart ? labRecognitionMark.exec(cell.text)?.[0] : undefined;
    if (recognition) {
      const raw = cell.text.slice(recognition.length).trim();
      if (out.annotation !== undefined || out.result !== undefined || !parseDirectOriginalPrintedNumber(raw)) return undefined;
      out.annotation = recognition;
      out.result = raw;
      continue;
    }
    // 数值在结果列右对齐时，字形起点可处于结果与单位表头的中间。
    const current = columns[index];
    const prior = columns[index - 1];
    const separated = /^(.+?)\s+(\S+)$/u.exec(cell.text);
    const numericAndUnit = separated && /[\p{L}%‰°]/u.test(separated[2]!)
      && parseDirectOriginalPrintedNumber(separated[1]!) ? separated : null;
    // PDF 若将「结果 单位」和该行的数值单位分别写成单个文字块，只拆有明确空格的数值与单位。
    const combined = header.combinedResultUnit && index === resultColumn;
    if (combined && (!numericAndUnit || cell.right > (starts[unitColumn] ?? Infinity))) return undefined;
    if (numericAndUnit && (combined || !header.combinedResultUnit && cell.left >= starts[resultColumn]! - 8 && index <= unitColumn && cell.left < unitStart
      && cell.right > unitStart && cell.right <= (columns[unitColumn + 1]?.left ?? Infinity))) {
      if (out.result !== undefined || out.unit !== undefined) return undefined;
      out.result = numericAndUnit[1]!;
      out.unit = numericAndUnit[2]!;
      continue;
    }
    if (current?.role === 'unit' && prior?.role === 'result' && cell.left < current.left && cell.right < current.left
      && /^[<>≤≥=+−–-]?\s*\d+(?:\.\d+)?$/u.test(cell.text)) index -= 1;
    const column = columns[index];
    if (!column) return undefined;
    const rightEdge = column.role === 'result' ? unitStart : starts[index + 1] ?? Infinity;
    if (out[column.role] !== undefined || cell.right > rightEdge + 1) return undefined;
    out[column.role] = cell.text;
  }
  return out.name && out.result ? out : undefined;
}

export function readPdfTableRows(layout: PdfTextLayout, useLeftAlignedColumns = false,
  allowVerifiedDrawOrder = false): PdfTableRow[] {
  const tables: PdfTableRow[] = [];
  for (const [index, row] of layout.rows.entries()) {
    const header = tableHeader(row);
    if (!header) continue;
    const headers = header.columns.map(column => column.text);
    const nameLabel = header.columns.find(column => column.role === 'name')!.text;
    const columnIndex = header.columns.findIndex(column => column.role === 'result');
    const headerText = headers.join('\t');
    const columnStart = columnIndex ? headers.slice(0, columnIndex).join('\t').length + 1 : 0;
    // 重排列只接受逐格左对齐。不能借用相邻的结果和单位拆分规则。
    const strictlyAligned = useLeftAlignedColumns || !header.conventionalOrder;
    const following: Array<{ baseline: number; cells?: Partial<Record<Column, string>>; text: string }> = [];
    let previous = row;
    for (let offset = index + 1; offset < layout.rows.length; offset++) {
      let line = layout.rows[offset]!;
      if (line.baseline - previous.baseline > 25 || tableHeader(line)) break;
      // 后面的字格若只能交原图核对，原表框保留到最后一个连贯且可见的字格。
      if (allowVerifiedDrawOrder && layout.orderedGlyphBaselines
        && !nativeReviewGlyphsCover(layout, line.baseline, line.baseline, true)) break;
      let cells = strictlyAligned ? captureLeftAlignedRow(line, header) : captureRow(line, header);
      const next = layout.rows[offset + 1];
      // 单独的项目名与下一文字基线只差少量排版坐标、名称列为空时，按同一检测行核对。
      if (!strictlyAligned && !cells && header.columns.some(column => column.role === 'detectionLimit') && line.cells.length === 1 && next
        && next.baseline - line.baseline <= 4 && Math.abs(line.cells[0]!.left - header.columns[0]!.left) <= 2
        && next.cells[0]!.left >= (header.columns[0]!.right + header.columns[1]!.left) / 2
        && labRecognitionMark.test(next.cells[0]!.text)) {
        const assigned = { ...next, cells: [...line.cells, ...next.cells] };
        const parsed = captureRow(assigned, header);
        if (parsed?.detectionLimit && parseDirectOriginalPrintedNumber(parsed.detectionLimit)) {
          cells = parsed;
          line = assigned;
          offset++;
        }
      }
      // 栏目小标题可原样保留。跨列段落与下一章节让当前表格结束。
      if (!cells && (!header.conventionalOrder || line.cells.length !== 1 || line.cells[0]!.right >= header.columns[1]!.left)) break;
      const text = cells ? line.cells.map(cell => cell.text).join('\t') : line.cells[0]!.text;
      following.push({ baseline: line.baseline, ...(cells ? { cells } : {}), text });
      previous = line;
    }
    const last = following.at(-1);
    if (!last || (!header.conventionalOrder || layout.nativeGlyphExclusions?.length)
      && !nativeReviewGlyphsCover(layout, row.baseline, last.baseline, allowVerifiedDrawOrder)) continue;
    const context = [headerText, ...following.map(line => line.text)].join('\n');
    if (context.length > 16_384) continue;
    let rowStart = headerText.length + 1;
    for (const line of following) {
      if (line.cells) {
        const cells = line.cells;
        const labelledText = header.columns.flatMap(column => {
          const value = cells[column.role];
          if (!value) return [];
          const annotation = column.role === 'result' ? cells.annotation : undefined;
          return [column.text, ...(annotation ? [annotation] : []), value];
        }).join(' ');
        tables.push({ baseline: line.baseline, tableTop: row.baseline, tableBottom: last.baseline, cells, context,
          text: line.text, rowStart, columnStart, columnLabel: headers[columnIndex]!, nameLabel, labelledText });
      }
      rowStart += line.text.length + 1;
    }
  }
  return tables;
}
