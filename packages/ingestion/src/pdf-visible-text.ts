import { createCanvas } from '@napi-rs/canvas';
import type { PDFPageProxy, RenderParameters } from 'pdfjs-dist/types/src/display/api.js';
import type { PageViewport } from 'pdfjs-dist/types/src/display/display_utils.js';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfTextCell, PdfTextLayout } from './pdf-text-layout.js';

const textPaint = new Set<number>([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
const textGeometry = new Set<number>([
  ...textPaint, OPS.dependency, OPS.save, OPS.restore, OPS.transform, OPS.beginText, OPS.endText,
  OPS.setCharSpacing, OPS.setWordSpacing, OPS.setHScale, OPS.setLeading, OPS.setFont, OPS.setTextRise,
  OPS.moveText, OPS.setLeadingMoveText, OPS.setTextMatrix, OPS.nextLine
]);

export type PdfRenderPixels = { width: number; height: number; data: Uint8ClampedArray };

export const directOriginalPdfRenderOptions = { maxScale: 4, maxPixels: 6_000_000 };

/** 同页比较完整像素、去掉文字绘制的像素与无遮挡字形。只证明原生字格的可见性。 */
export async function proveRenderedPdfTextCells(page: PDFPageProxy, viewport: PageViewport,
  layout: PdfTextLayout, printed: PdfRenderPixels): Promise<ReadonlySet<PdfTextCell>> {
  const visible = new Set<PdfTextCell>();
  const { width, height, data } = printed;
  if (width !== Math.floor(viewport.width) || height !== Math.floor(viewport.height) || data.length !== width * height * 4
    || !layout.pageHeight || !layout.rows.length) return visible;
  const { fnArray } = await page.getOperatorList();
  if (!fnArray.length || fnArray.some((op) => op === OPS.paintFormXObjectBegin || op === OPS.beginGroup
    || op === OPS.beginAnnotation)) return visible;
  const render = async (keep: (op: number) => boolean) => {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    await page.render({ canvasContext: context, canvas, viewport,
      operationsFilter: (index: number) => fnArray[index] !== undefined && keep(fnArray[index]!)
    } as unknown as RenderParameters).promise;
    return context.getImageData(0, 0, width, height).data;
  };
  const withoutText = await render(op => !textPaint.has(op));
  const onlyText = await render(op => textGeometry.has(op));
  const level = (pixels: Uint8ClampedArray, at: number) =>
    Math.min(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!);
  const scale = viewport.height / layout.pageHeight;
  for (const row of layout.rows) {
    const ink = row.ink;
    if (!ink) continue;
    const top = Math.max(0, Math.floor(ink.top * scale));
    const bottom = Math.min(height, Math.ceil(ink.bottom * scale));
    for (const cell of row.cells) {
      const left = Math.max(0, Math.floor(cell.left * scale));
      const right = Math.min(width, Math.ceil(cell.right * scale));
      let confirmed = 0;
      let missing = 0;
      // 只比较字形内部像素。边缘的抗锯齿、全白背景和线条本身不构成字形证明。
      for (let x = left; x < right && missing === 0; x++) {
        for (let y = top; y < bottom; y++) {
          const offset = (y * width + x) * 4;
          if (level(onlyText, offset) >= 105) continue;
          const original = level(data, offset);
          if (original < 188 && level(withoutText, offset) - original >= 35) confirmed++;
          else missing++;
        }
      }
      if (missing === 0 && confirmed >= 12) visible.add(cell);
    }
  }
  return visible;
}
