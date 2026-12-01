import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import type { PageViewport } from 'pdfjs-dist/types/src/display/display_utils.js';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PdfTextCell {
  text: string;
  left: number;
  right: number;
}

export interface PdfTextRow {
  baseline: number;
  cells: PdfTextCell[];
  ink?: { top: number; bottom: number };
}

export interface PdfTextLayout {
  rows: PdfTextRow[];
  pageHeight?: number;
  reviewTextCoverage?: 'native_glyphs';
  nativeGlyphExclusions?: Array<{ top: number; bottom: number }>;
  orderedGlyphBaselines?: number[];
}

const nativeLayoutOperators = new Set([
  OPS.dependency, OPS.save, OPS.restore, OPS.transform, OPS.setLineWidth, OPS.setLineCap, OPS.setLineJoin,
  OPS.clip, OPS.eoClip, OPS.beginText, OPS.endText, OPS.setCharSpacing, OPS.setWordSpacing, OPS.setHScale,
  OPS.setLeading, OPS.setFont, OPS.setTextRise, OPS.moveText, OPS.setLeadingMoveText, OPS.setTextMatrix,
  OPS.nextLine,
  OPS.setStrokeRGBColor, OPS.setFillRGBColor, OPS.setStrokeGray, OPS.setFillGray,
  OPS.setStrokeCMYKColor, OPS.setFillCMYKColor
]);
const paintingTextOperators = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
const unsupportedTextMoves = new Set([OPS.setLeadingMoveText, OPS.nextLine, OPS.setTextRise]);

type Rectangle = { left: number; right: number; top: number; bottom: number };
export type PdfPageGridRule = { axis: 'horizontal' | 'vertical'; fixed: number; start: number; end: number; visible: boolean };
type Drawing = { bounds: Rectangle; index: number; background?: string };
type TextPaint = { x: number; y: number; fragments: string[]; index: number; clip?: Rectangle;
  color: string | undefined; stroke?: string | undefined; outline: number };

const overlaps = (a: Rectangle, b: Rectangle) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const contains = (outer: Rectangle, inner: Rectangle) =>
  outer.left <= inner.left && outer.right >= inner.right && outer.top <= inner.top && outer.bottom >= inner.bottom;

function isRectangle(points: readonly number[], left: number, top: number, right: number, bottom: number): boolean {
  // PDF.js 的已评估路径必须恰为四条轴对齐边，不能只看外包围框。
  return points.length >= 13 && points.length <= 14 && points[0] === 0 && points.slice(12).every(op => op === 4)
    && [3, 6, 9].every(offset => points[offset] === 1)
    && new Set([1, 4, 7, 10].map(offset => `${points[offset]},${points[offset + 1]}`)).size === 4
    && [1, 4, 7, 10].every(offset => (points[offset] === left || points[offset] === right)
      && (points[offset + 1] === top || points[offset + 1] === bottom))
    && [1, 4, 7, 10].every((offset, corner, corners) => {
      const next = corners[(corner + 1) % corners.length]!;
      return points[offset] === points[next] || points[offset + 1] === points[next + 1];
    });
}

const literalGlyphs = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '');

/** 整页否证只允许整幅规则表线。单独的标记、坐标轴、刻度和轮廓字都可能承载结果。 */
function onlyRuledGrid(rules: readonly PdfPageGridRule[], layout: PdfTextLayout): boolean {
  const visible = rules.filter(rule => rule.visible);
  if (!visible.length) return true;
  const tolerance = 1;
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const horizontal = rules.filter(rule => rule.axis === 'horizontal');
  const vertical = visible.filter(rule => rule.axis === 'vertical');
  const outerLeft = Math.min(...vertical.map(rule => rule.fixed));
  const outerRight = Math.max(...vertical.map(rule => rule.fixed));
  if (!Number.isFinite(outerLeft) || outerRight <= outerLeft + 2 * tolerance
    || !vertical.some(rule => rule.fixed > outerLeft + tolerance && rule.fixed < outerRight - tolerance)) return false;
  const fullWidth = horizontal.filter(rule => near(rule.start, outerLeft) && near(rule.end, outerRight));
  const printedRows = fullWidth.filter(rule => rule.visible);
  const top = Math.min(...fullWidth.map(rule => rule.fixed));
  const bottom = Math.max(...fullWidth.map(rule => rule.fixed));
  const ruledText = layout.rows.filter(row => row.baseline > top && row.baseline < bottom
    && row.cells.some(cell => cell.left >= outerLeft && cell.right <= outerRight));
  return printedRows.length >= 2 && printedRows.some(rule => !near(rule.fixed, printedRows[0]!.fixed))
    && ruledText.length >= 2 && ruledText.some(row => row.cells.some((cell, index) => index > 0
      && cell.left >= outerLeft && cell.right <= outerRight
      && vertical.some(rule => row.baseline > rule.start && row.baseline < rule.end
        && rule.fixed > row.cells[index - 1]!.right && rule.fixed < cell.left)))
    && rules.every(rule => rule.axis === 'vertical' ? rule.visible : fullWidth.includes(rule))
    && vertical.every(rule => fullWidth.some(edge => near(edge.fixed, rule.start))
      && fullWidth.some(edge => near(edge.fixed, rule.end))
      && printedRows.some(edge => edge.fixed >= rule.start - tolerance && edge.fixed <= rule.end + tolerance))
    && printedRows.every(rule => [outerLeft, outerRight].every(edge => vertical.some(side => near(side.fixed, edge)
      && rule.fixed >= side.start - tolerance && rule.fixed <= side.end + tolerance)));
}

/** 核对所有绘制字形都有文字来源，且非文字绘制只可能是白底和规则表框。 */
export function readCompletePdfPageTextOperators(operatorList: { fnArray: number[]; argsArray: unknown[][] },
  viewport: PageViewport, items: readonly TextItem[], layout: PdfTextLayout): readonly PdfPageGridRule[] | undefined {
  if (viewport.rotation !== 0 || operatorList.fnArray.length > 32_000) return;
  const proof = nativeDrawing(operatorList, viewport, true, true);
  if (!proof || !onlyRuledGrid(proof.pageRules, layout)) return;
  const source = literalGlyphs(items.map(item => item.str).join(''));
  if (!source || source !== literalGlyphs(proof.pageGlyphs.join(''))) return;
  const multiset = (value: string) => [...literalGlyphs(value)].sort().join('');
  if (multiset(source) === multiset(layout.rows.flatMap(row => row.cells.map(cell => cell.text)).join(''))) return proof.pageRules;
}

function rgbContrast(first: string, second: string): boolean {
  const luminance = (color: string) => [1, 3, 5].reduce((sum, offset, index) => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 3;
}

function orderedGlyphBaselines(layout: PdfTextLayout, text: readonly TextPaint[], drawings: readonly Drawing[]): number[] {
  if (!text.length) return [];
  const owned = new Set<TextPaint>();
  const rows: number[] = [];
  for (const row of layout.rows) {
    if (!row.ink || !row.cells.length) continue;
    const rowPaints = text.filter(paint => Math.abs(row.baseline - paint.y) <= 1.75);
    const cells = row.cells.map(cell => {
      const paints = rowPaints.filter(paint => paint.x >= cell.left - 0.5 && paint.x < cell.right);
      if (!paints.length || paints.some(paint => owned.has(paint)) || Math.abs(paints[0]!.x - cell.left) > 0.5
        || literalGlyphs(paints.flatMap(paint => paint.fragments).join('')) !== literalGlyphs(cell.text)) return;
      for (const paint of paints) {
        const margin = 0.25 + paint.outline;
        const bounds = { left: cell.left - margin, right: cell.right + margin,
          top: row.ink!.top - margin, bottom: row.ink!.bottom + margin };
        if (paint.clip && !contains(paint.clip, bounds)) return;
        let background: string | undefined = '#ffffff';
        for (const drawn of drawings) {
          if (!overlaps(drawn.bounds, bounds)) continue;
          if (drawn.index > paint.index) return;
          background = drawn.background && contains(drawn.bounds, bounds) ? drawn.background : undefined;
        }
        if (!paint.color || !background || !rgbContrast(paint.color, background)
          || paint.outline && (!paint.stroke || !rgbContrast(paint.stroke, background))) return;
      }
      return paints;
    });
    if (cells.some(cell => !cell) || cells.flat().length !== rowPaints.length) continue;
    for (const paint of rowPaints) owned.add(paint);
    rows.push(row.baseline);
  }
  return rows;
}

/** 纯文字核对只接受可见字形与简单表框。嵌图、图形标注、透明度和隐藏文字均留给原图。 */
export function hasNativeReviewTextCoverage(operatorList: { fnArray: number[]; argsArray: unknown[][] }): boolean {
  return readNativeReviewGlyphExclusions(operatorList) !== undefined;
}

function pathBounds(points: readonly number[]): [number, number, number, number] | undefined {
  if (!points.length || points[0] !== 0) return;
  const coordinatesPerOp = [2, 2, 6, 4, 0];
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let offset = 0; offset < points.length;) {
    const count = coordinatesPerOp[points[offset++]!];
    if (count === undefined || offset + count > points.length) return;
    for (let index = 0; index < count; index += 2) {
      const x = points[offset + index]!;
      const y = points[offset + index + 1]!;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
    offset += count;
  }
  // 曲线路径被控制点的外框包含。用较大的外框，保留图形边缘的安全距离。
  if (left < right && top < bottom) return [left, top, right, bottom];
}

/** 复核原图后可定位嵌图及有界路径范围以外的字形，其他指令仍按整页字形规则处理。 */
export function readNativeReviewGlyphExclusions(operatorList: { fnArray: number[]; argsArray: unknown[][] },
  viewport?: Pick<PageViewport, 'height' | 'convertToViewportPoint'>): PdfTextLayout['nativeGlyphExclusions'] {
  return nativeDrawing(operatorList, viewport)?.bands;
}

/** 排版背景与同一字格的绘制顺序可独立证明时，供已复核行的出处定位使用。 */
export function attachNativeGlyphCoverage(layout: PdfTextLayout, operatorList: { fnArray: number[]; argsArray: unknown[][] },
  viewport: Pick<PageViewport, 'height' | 'convertToViewportPoint'>): void {
  const proof = nativeDrawing(operatorList, viewport, true);
  if (!proof) return;
  if (!proof.bands.length && !proof.requireOrder) {
    layout.reviewTextCoverage = 'native_glyphs';
    return;
  }
  if (proof.bands.length) layout.nativeGlyphExclusions = proof.bands;
  const baselines = proof.canOrderText ? orderedGlyphBaselines(layout, proof.text, proof.drawings) : undefined;
  if (!proof.bands.length && baselines?.length === layout.rows.length) {
    layout.reviewTextCoverage = 'native_glyphs';
    return;
  }
  if (baselines || proof.requireOrder) layout.orderedGlyphBaselines = baselines ?? [];
}

function nativeDrawing(operatorList: { fnArray: number[]; argsArray: unknown[][] },
  viewport?: Pick<PageViewport, 'height' | 'convertToViewportPoint'>, trackOrder = false, completePage = false) {
  let transform = { xScale: 1, yScale: 1, x: 0, y: 0, ruleScale: 1, lineWidth: 1, textMode: 0,
    fill: '#000000' as string | undefined, stroke: '#000000' as string | undefined, clip: undefined as Rectangle | undefined };
  const transforms: typeof transform[] = [];
  const bands: NonNullable<PdfTextLayout['nativeGlyphExclusions']> = [];
  const drawings: Drawing[] = [];
  const text: TextPaint[] = [];
  const pageRules: PdfPageGridRule[] = [];
  const pageGlyphs: string[] = [];
  let pageRuleColor: string | undefined;
  let disabledSoftMask = false;
  let paintedText = false;
  let canOrderText = trackOrder;
  let requireOrder = false;
  let pendingClip = false;
  let textOrigin: { x: number; y: number } | undefined;
  let textScale = { x: 1, y: 1 };
  let textLine: { x: number; y: number } | undefined;
  let textPaint: TextPaint | undefined;
  const point = (dx: number, dy: number) => viewport!.convertToViewportPoint(transform.x + transform.xScale * dx,
    transform.y + transform.yScale * dy);
  const setTextLine = (x: number, y: number) => {
    textLine = { x, y };
    const [viewX, viewY] = point(x, y);
    textOrigin = { x: viewX!, y: viewY! };
    textPaint = undefined;
  };
  const rectangleBounds = (left: number, top: number, right: number, bottom: number, outset = 0): Rectangle => {
    const corners = [point(left - outset, top - outset), point(left - outset, bottom + outset),
      point(right + outset, top - outset), point(right + outset, bottom + outset)];
    const xs = corners.map(corner => corner[0]!);
    const ys = corners.map(corner => corner[1]!);
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  };
  const addExclusion = (left: number, top: number, right: number, bottom: number, outset = 0) => {
    if (!viewport) return false;
    const { top: low, bottom: high } = rectangleBounds(left, top, right, bottom, outset);
    if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high <= low || high > viewport.height) return false;
    bands.push({ top: low, bottom: high });
    return true;
  };
  for (const [index, operator] of operatorList.fnArray.entries()) {
    const args = operatorList.argsArray[index];
    if (operator === OPS.save) transforms.push(transform);
    else if (operator === OPS.restore) {
      const prior = transforms.pop();
      if (prior === undefined) return;
      if (textOrigin && transform !== prior) canOrderText = false;
      transform = prior;
    } else if (operator === OPS.transform) {
      const [a, b, c, d, x, y] = (args ?? []) as number[];
      if (![a, b, c, d, x, y].every(Number.isFinite) || b !== 0 || c !== 0 || !a || !d) return;
      if (textOrigin && (a !== 1 || d !== 1 || x || y)) canOrderText = false;
      transform = { ...transform, xScale: transform.xScale * a!, yScale: transform.yScale * d!,
        x: transform.x + transform.xScale * x!, y: transform.y + transform.yScale * y!,
        ruleScale: transform.ruleScale * Math.min(Math.abs(a!), Math.abs(d!)) };
      if (![transform.xScale, transform.yScale, transform.x, transform.y, transform.ruleScale].every(Number.isFinite)) return;
    } else if (operator === OPS.setLineWidth && viewport) {
      const lineWidth = args?.[0];
      if (typeof lineWidth !== 'number' || !Number.isFinite(lineWidth) || lineWidth < 0) return;
      transform = { ...transform, lineWidth };
    } else if (operator === OPS.setGState && viewport && Array.isArray(args?.[0]) && args[0].length === 1
      && Array.isArray(args[0][0]) && args[0][0].length === 2 && args[0][0][0] === 'SMask' && args[0][0][1] === false) {
      if (completePage) return;
      disabledSoftMask = true;
    } else if (operator === OPS.paintImageXObject && viewport) {
      if (completePage) return;
      const [id, width, height] = args ?? [];
      if (typeof id !== 'string' || typeof width !== 'number' || !Number.isFinite(width) || width <= 0
        || typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || !addExclusion(0, 0, 1, 1)) return;
      if (canOrderText) drawings.push({ bounds: rectangleBounds(0, 0, 1, 1), index });
    } else if (operator === OPS.setTextRenderingMode) {
      if (args?.[0] !== 0 && args?.[0] !== 2) return;
      transform = { ...transform, textMode: args[0] };
    } else if (canOrderText && operator === OPS.beginText) {
      textScale = { x: 1, y: 1 };
      setTextLine(0, 0);
    } else if (canOrderText && operator === OPS.endText) {
      textOrigin = undefined;
      textLine = undefined;
      textPaint = undefined;
    } else if (canOrderText && operator === OPS.setTextMatrix) {
      const matrix = args?.[0];
      if (!(matrix instanceof Float32Array || Array.isArray(matrix)) || matrix.length !== 6
        || ![...matrix].every(Number.isFinite) || matrix[1] !== 0 || matrix[2] !== 0 || !matrix[0] || !matrix[3]) canOrderText = false;
      else {
        textScale = { x: matrix[0], y: matrix[3] };
        setTextLine(matrix[4]!, matrix[5]!);
      }
    } else if (canOrderText && operator === OPS.moveText) {
      const [x, y] = args ?? [];
      if (!textLine || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) canOrderText = false;
      else setTextLine(textLine.x + textScale.x * x, textLine.y + textScale.y * y);
    } else if (canOrderText && unsupportedTextMoves.has(operator)) {
      if (operator !== OPS.setTextRise || args?.[0] !== 0) canOrderText = false;
    } else if (trackOrder && (operator === OPS.clip || operator === OPS.eoClip)) {
      requireOrder = true;
      if (canOrderText || completePage) pendingClip = true;
    } else if (trackOrder && (operator === OPS.setFillRGBColor || operator === OPS.setFillGray || operator === OPS.setFillCMYKColor
      || operator === OPS.setStrokeRGBColor || operator === OPS.setStrokeGray || operator === OPS.setStrokeCMYKColor)) {
      const color = args?.[0];
      const key = operator === OPS.setFillRGBColor || operator === OPS.setFillGray || operator === OPS.setFillCMYKColor ? 'fill' : 'stroke';
      transform = { ...transform, [key]: typeof color === 'string' && /^#[\da-f]{6}$/iu.test(color) ? color : undefined };
    } else if (paintingTextOperators.has(operator)) {
      paintedText = true;
      const mixedInk = transform.textMode === 2;
      const outline = mixedInk ? Math.max(0.2, transform.lineWidth * Math.max(Math.abs(transform.xScale), Math.abs(transform.yScale)) / 2) : 0;
      if (!transform.fill || !rgbContrast(transform.fill, '#ffffff')
        || mixedInk && (!transform.stroke || !rgbContrast(transform.stroke, '#ffffff'))) requireOrder = true;
      if (completePage) {
        const glyphs = args?.[0];
        if (operator !== OPS.showText || !Array.isArray(glyphs) || glyphs.some(glyph => typeof glyph !== 'number'
          && (!glyph || glyph.operatorListId != null || glyph.accent != null || typeof glyph.unicode !== 'string'
            || !glyph.unicode || /[\p{Cc}\p{Co}\ufffd]/u.test(glyph.unicode)
            || !glyph.isInFont && !(glyph.isSpace && glyph.originalCharCode === 32
              && glyph.unicode === ' ' && glyph.fontChar === ' ')))) return;
        pageGlyphs.push(glyphs.map(glyph => typeof glyph === 'number' ? '' : glyph.unicode).join(''));
      }
      if (canOrderText) {
        const glyphs = args?.[0];
        if (operator !== OPS.showText || !textOrigin || !Array.isArray(glyphs)
          || glyphs.some(glyph => typeof glyph !== 'number' && (!glyph || typeof glyph.unicode !== 'string'))) canOrderText = false;
        else {
          const value = glyphs.map(glyph => typeof glyph === 'number' ? '' : glyph.unicode).join('');
          if (!textPaint) {
            textPaint = { ...textOrigin, fragments: [], index, color: transform.fill, outline,
              ...(mixedInk ? { stroke: transform.stroke } : {}),
              ...(transform.clip ? { clip: transform.clip } : {}) };
            text.push(textPaint);
          } else if (textPaint.color !== transform.fill || textPaint.clip !== transform.clip
            || textPaint.outline !== outline || textPaint.stroke !== (mixedInk ? transform.stroke : undefined)) canOrderText = false;
          textPaint.fragments.push(value);
        }
      }
    } else if (operator === OPS.constructPath) {
      const [paint, raw, box] = args ?? [];
      const points = Array.isArray(raw) && raw[0] instanceof Float32Array ? [...raw[0]] : [];
      if (paint === OPS.endPath && !pendingClip) continue;
      if (!(box instanceof Float32Array) || box.length !== 4 || points[0] !== 0) return;
      const [left, top, right, bottom] = box as unknown as [number, number, number, number];
      const width = (right - left) * transform.ruleScale;
      const height = (bottom - top) * transform.ruleScale;
      const line = points.length === 6 && points[3] === 1 && (width === 0 || height === 0);
      const rectangle = isRectangle(points, left, top, right, bottom);
      if (pendingClip) {
        pendingClip = false;
        if (!rectangle || paint !== OPS.endPath) {
          if (completePage) return;
          canOrderText = false;
        } else {
          const box = rectangleBounds(left, top, right, bottom);
          const clip = transform.clip;
          transform = { ...transform, clip: clip ? { left: Math.max(box.left, clip.left), right: Math.min(box.right, clip.right),
            top: Math.max(box.top, clip.top), bottom: Math.min(box.bottom, clip.bottom) } : box };
        }
      }
      if (paint === OPS.endPath) continue;
      const stroked = paint === OPS.stroke || paint === OPS.closeStroke;
      const tableRule = (line || rectangle) && stroked
        && Math.max(width, height) >= 12;
      const solidFill = paint === OPS.fill || paint === OPS.eoFill;
      if (completePage) {
        if (stroked && tableRule && transform.stroke && transform.lineWidth * Math.max(
          Math.abs(transform.xScale), Math.abs(transform.yScale)) <= 1) {
          if (transform.clip) return;
          const bounds = rectangleBounds(left, top, right, bottom);
          const color = transform.stroke.toLowerCase();
          const visible = color !== '#ffffff';
          if (visible && (!/^#([0-9a-f]{2})\1\1$/u.test(color) || pageRuleColor && pageRuleColor !== color)) return;
          if (visible) pageRuleColor = color;
          if (rectangle || bounds.top === bounds.bottom) {
            pageRules.push({ axis: 'horizontal', fixed: bounds.top, start: bounds.left, end: bounds.right, visible });
            if (rectangle) pageRules.push({ axis: 'horizontal', fixed: bounds.bottom, start: bounds.left, end: bounds.right, visible });
          }
          if (rectangle || bounds.left === bounds.right) {
            pageRules.push({ axis: 'vertical', fixed: bounds.left, start: bounds.top, end: bounds.bottom, visible });
            if (rectangle) pageRules.push({ axis: 'vertical', fixed: bounds.right, start: bounds.top, end: bounds.bottom, visible });
          }
        } else if (!solidFill || !rectangle || transform.fill?.toLowerCase() !== '#ffffff'
          || pageRules.some(rule => rule.visible)) return;
      }
      if (solidFill || tableRule && paintedText) requireOrder = true;
      // 文字之后的填充可能是遮罩。同一形状只有在先于文字绘制时才能当作背景。
      const background = !paintedText && rectangle && solidFill
        && (width >= 30 && height >= 6 || Math.min(width, height) < 0.1);
      if (canOrderText) {
        if (tableRule && viewport) {
          const edges = line ? [[left, top, right, bottom]] : [
            [left, top, right, top], [left, bottom, right, bottom], [left, top, left, bottom], [right, top, right, bottom]
          ];
          for (const [x1, y1, x2, y2] of edges) drawings.push({
            bounds: rectangleBounds(x1!, y1!, x2!, y2!, Math.max(0.2, transform.lineWidth)), index });
        } else if (solidFill || stroked) {
          const bounds = rectangleBounds(left, top, right, bottom, stroked ? 10 * transform.lineWidth : 0);
          const color = rectangle && solidFill && transform.fill && (!transform.clip || contains(transform.clip, bounds))
            ? transform.fill : undefined;
          drawings.push({ bounds, index, ...(color ? { background: color } : {}) });
        }
      }
      if (tableRule || background) continue;
      const bounds = viewport && (solidFill || stroked) ? pathBounds(points) : undefined;
      // 未知描边的保守边界包含 PDF 默认斜接上限。更改斜接上限的指令不在允许集合。
      if (!bounds || !addExclusion(...bounds, stroked ? 10 * transform.lineWidth : 0)) return;
    } else if (!nativeLayoutOperators.has(operator)) return;
  }
  if (!transforms.length && (!disabledSoftMask || bands.length) && (!completePage || !pendingClip)) {
    return { bands, text, drawings, requireOrder, canOrderText: canOrderText && !pendingClip, pageRules, pageGlyphs };
  }
}

/** 逐行定位须避开可能遮挡字形的绘制区域及边缘采样余量。 */
export function nativeReviewGlyphsCover(layout: PdfTextLayout, firstBaseline: number, lastBaseline: number,
  allowVerifiedDrawOrder = false): boolean {
  if (layout.reviewTextCoverage === 'native_glyphs') return true;
  const rows = layout.rows.filter(row => row.baseline >= firstBaseline && row.baseline <= lastBaseline);
  if (!rows.length || rows[0]!.baseline !== firstBaseline || rows.at(-1)!.baseline !== lastBaseline || rows.some(row => !row.ink)) return false;
  if (layout.orderedGlyphBaselines) {
    const visible = new Set(layout.orderedGlyphBaselines);
    if (rows.some(row => !visible.has(row.baseline))) return false;
    if (allowVerifiedDrawOrder) return true;
  }
  const exclusions = layout.nativeGlyphExclusions;
  if (!exclusions?.length) return false;
  const top = Math.min(...rows.map(row => row.ink!.top)) - 2;
  const bottom = Math.max(...rows.map(row => row.ink!.bottom)) + 2;
  return exclusions.every(band => bottom < band.top || top > band.bottom);
}

/** 用渲染原页的坐标系归并文字，保留行间距和文字间的实际空白。 */
export function buildPdfTextLayout(items: ReadonlyArray<TextItem>, viewport: PageViewport): PdfTextLayout | undefined {
  const positioned = items.filter(item => item.str.trim()).map(item => {
    const [a, b, , , tx, ty] = item.transform;
    const [x, y] = viewport.convertToViewportPoint(tx!, ty!);
    const [dx, dy] = viewport.convertToViewportPoint(tx! + a!, ty! + b!);
    return { text: item.str.trim(), x: x!, y: y!, width: item.width, height: item.height,
      horizontal: item.dir === 'ltr' && dx! > x! && Math.abs(dy! - y!) <= (dx! - x!) * 0.03 };
  });
  if (!positioned.length || positioned.length > 8_000 || positioned.some(item => !item.horizontal
    || ![item.x, item.y, item.width, item.height].every(Number.isFinite) || item.width <= 0 || item.height <= 0
    || /[\p{Cc}\ufffd]/u.test(item.text) || item.x < 0 || item.x + item.width > viewport.width + 1
    || item.y < 0 || item.y > viewport.height)) return undefined;

  const rows: Array<{ baseline: number; height: number; items: typeof positioned }> = [];
  for (const item of positioned.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const previous = rows.at(-1);
    if (previous && item.y - previous.baseline <= Math.min(previous.height, item.height) * 0.23) {
      previous.items.push(item);
    } else rows.push({ baseline: item.y, height: item.height, items: [item] });
  }
  return { pageHeight: viewport.height, rows: rows.map(({ baseline, items }) => {
    const cells: PdfTextCell[] = [];
    for (const item of items.sort((a, b) => a.x - b.x)) {
      const previous = cells.at(-1);
      const gap = previous ? item.x - previous.right : Infinity;
      // 字体排版可能把一个短词拆成多个 TextItem，只合并实际相邻的字形。
      if (previous && gap >= -0.5 && gap <= Math.min(item.height * 0.28, 3)) {
        previous.text += (gap > item.height * 0.13 ? ' ' : '') + item.text;
        previous.right = item.x + item.width;
      } else cells.push({ text: item.text, left: item.x, right: item.x + item.width });
    }
    return { baseline, cells, ink: {
      top: Math.min(...items.map(item => item.y - item.height)),
      bottom: Math.max(...items.map(item => item.y + item.height * 0.24))
    } };
  }) };
}
