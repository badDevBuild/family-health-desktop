import { describe, expect, it } from 'vitest';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openPdfDocument } from './index.js';
import { attachNativeGlyphCoverage, buildPdfTextLayout, hasNativeReviewTextCoverage,
  nativeReviewGlyphsCover, readNativeReviewGlyphExclusions } from './pdf-text-layout.js';

const viewport = { height: 600, convertToViewportPoint: (x: number, y: number) => [x, 600 - y] };
const image = {
  fnArray: [OPS.save, OPS.transform, OPS.setGState, OPS.paintImageXObject, OPS.restore],
  argsArray: [[], [120, 0, 0, 75, 20, 455], [[['SMask', false]]], ['synthetic-image', 96, 96], []]
};
const row = (baseline: number) => ({ baseline, cells: [], ink: { top: baseline - 12, bottom: baseline + 3 } });

function drawingPdf(operators: string) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 240] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${operators.length} >>\nstream\n${operators}\nendstream`];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = document.length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  document += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  document += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(document);
}

describe('复核后的 PDF 字形定位范围', () => {
  it('原页中的嵌图只提供可证实的排除范围', () => {
    const exclusions = readNativeReviewGlyphExclusions(image, viewport);
    expect(exclusions).toEqual([{ top: 70, bottom: 145 }]);
    expect(hasNativeReviewTextCoverage(image)).toBe(false);
    const layout = { nativeGlyphExclusions: exclusions!, rows: [row(144), row(165), row(185), row(208)] };
    expect(nativeReviewGlyphsCover(layout, 165, 208)).toBe(true);
    expect(nativeReviewGlyphsCover(layout, 144, 208)).toBe(false);
    expect(nativeReviewGlyphsCover(layout, 145, 208)).toBe(false);
    expect(nativeReviewGlyphsCover({ ...layout, nativeGlyphExclusions: [{ top: 174, bottom: 176 }] }, 165, 208)).toBe(false);
  });

  it('使用完整曲线路径和描边扩展范围保护正文', () => {
    const graphic = {
      fnArray: [OPS.transform, OPS.setLineWidth, OPS.constructPath],
      argsArray: [[1, 0, 0, 1, 100, 430], [0.5], [OPS.closeStroke, [new Float32Array([
        0, 0, 0, 2, 5, 40, 45, 40, 50, 0, 4])], new Float32Array([0, 0, 50, 30])]]
    };
    expect(hasNativeReviewTextCoverage(graphic)).toBe(false);
    expect(readNativeReviewGlyphExclusions(graphic, viewport)).toEqual([{ top: 125, bottom: 175 }]);
  });

  it('文字之后的矩形填充在图形状态恢复后仍属可能遮挡带', () => {
    const path = [OPS.fill, [new Float32Array([0, 20, 420, 1, 480, 420, 1, 480, 450, 1, 20, 450, 4])],
      new Float32Array([20, 420, 480, 450])];
    const initialBackground = { fnArray: [OPS.constructPath, OPS.showText], argsArray: [path, []] };
    const lateBackground = { fnArray: [OPS.save, OPS.showText, OPS.restore, OPS.constructPath], argsArray: [[], [], [], path] };
    expect(readNativeReviewGlyphExclusions(initialBackground, viewport)).toEqual([]);
    expect(hasNativeReviewTextCoverage(initialBackground)).toBe(true);
    expect(hasNativeReviewTextCoverage(lateBackground)).toBe(false);
    const exclusions = readNativeReviewGlyphExclusions(lateBackground, viewport);
    expect(exclusions).toEqual([{ top: 150, bottom: 180 }]);
    const layout = { rows: [row(169), row(200)], nativeGlyphExclusions: exclusions! };
    expect(nativeReviewGlyphsCover(layout, 169, 169)).toBe(false);
    expect(nativeReviewGlyphsCover(layout, 200, 200)).toBe(true);
  });

  it.each([
    [OPS.paintImageMaskXObject, []],
    [OPS.shadingFill, []],
    [OPS.setGState, [[['ca', 0.2]]]],
    [OPS.setGState, [[['SMask', true]]]],
    [OPS.setTextRenderingMode, [3]],
    [OPS.setMiterLimit, [99]],
    [OPS.transform, [0, 1, -1, 0, 500, 0]]
  ])('包含未核实的 PDF 操作 %s 时不提供局部位置', (operator, args) => {
    expect(readNativeReviewGlyphExclusions({ fnArray: [...image.fnArray, Number(operator)],
      argsArray: [...image.argsArray, args as unknown[]] }, viewport)).toBeUndefined();
  });

  const text = 'BT /F1 12 Tf 1 0 0 1 25 100 Tm (Word42) Tj ET';

  it.each([
    ['同格先画背景', `0.8 g 17 90 70 25 re f 0 g ${text}`, true],
    ['同一横带内另一列后画背景', `${text} 1 g 165 90 70 25 re f`, true],
    ['后画同格白遮罩', `${text} 1 g 17 90 70 25 re f`, false],
    ['白字留在白底', `1 g ${text}`, false],
    ['白字和同色原印背景', `1 g 17 90 70 25 re f ${text}`, false],
    ['裁切字格', `q 20 92 15 22 re W n ${text} Q`, false],
    ['后画粗线盖住字形', `${text} 1 G 20 w 15 104 m 285 104 l S`, false],
    ['隐藏渲染模式保留文字层', text.replace('BT ', 'BT 3 Tr '), false]
  ] as const)('在实际 PDF 中判断 %s', async (_title, content, visible) => {
    const { pdf, loadingTask } = await openPdfDocument(drawingPdf(content));
    try {
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: 1 });
      const items = (await page.getTextContent()).items.filter(item => 'str' in item);
      const layout = buildPdfTextLayout(items, viewport)!;
      expect(layout.rows.flatMap(row => row.cells).map(cell => cell.text)).toContain('Word42');
      attachNativeGlyphCoverage(layout, await page.getOperatorList(), viewport);
      const baseline = layout.rows[0]!.baseline;
      expect(nativeReviewGlyphsCover(layout, baseline, baseline, true)).toBe(visible);
      if (!visible) {
        expect(layout.reviewTextCoverage).toBeUndefined();
        expect(nativeReviewGlyphsCover(layout, baseline, baseline)).toBe(false);
      }
    } finally {
      await loadingTask.destroy();
    }
  });
});
