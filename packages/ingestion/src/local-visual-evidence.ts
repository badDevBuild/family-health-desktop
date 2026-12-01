import type { SourceSpan, SourceVisualEvidence } from '@contracts';

type LocalVisualBounds = SourceVisualEvidence['rows'][number]['bounds'];

/** 历史识别回执的类型。用于核对旧证据和合成回放。 */
export interface LocalVisualReceipt {
  version: 1;
  engine: SourceVisualEvidence['engine'];
  lines: Array<{ text: string; confidence: number; bounds: LocalVisualBounds }>;
  imageSize?: SourceVisualEvidence['imageSize'];
  recognitionRevision?: number;
  fallbackUsed?: boolean;
}

/** 只从历史来源已有的真实行框读取原图范围。 */
export function selectLocalVisualRegion(span: SourceSpan, lineStart: number, lineEnd: number): LocalVisualBounds | null {
  const evidence = span.visualEvidence;
  if (!evidence || evidence.reading.mode !== 'full_image' || !Number.isInteger(lineStart) || !Number.isInteger(lineEnd)
    || lineStart < 1 || lineEnd < lineStart || lineEnd - lineStart > 7) return null;
  const rows = evidence.rows.filter((row) => row.line >= lineStart && row.line <= lineEnd);
  if (rows.length !== lineEnd - lineStart + 1) return null;
  const selected = rows.flatMap((row) => row.boxes);
  // 疑点行旁边的低评分文字可能是“未见”、左右侧或比较符，不裁掉它们。
  // 这里只按同一水平带扩大原图读取范围，并不据此认定文字归属哪个项目。
  const omittedInBand = evidence.omittedBoxes.filter((omitted) => selected.some((box) => (
    omitted.bounds[1] < box.bounds[1] + box.bounds[3]
    && omitted.bounds[1] + omitted.bounds[3] > box.bounds[1]
  )));
  const boxes = [...selected, ...omittedInBand];
  if (boxes.length === 0) return null;
  const left = Math.max(0, Math.min(...boxes.map((box) => box.bounds[0])) - 0.015);
  const bottom = Math.max(0, Math.min(...boxes.map((box) => box.bounds[1])) - 0.015);
  const right = Math.min(1, Math.max(...boxes.map((box) => box.bounds[0] + box.bounds[2])) + 0.015);
  const top = Math.min(1, Math.max(...boxes.map((box) => box.bounds[1] + box.bounds[3])) + 0.015);
  // 区域过大应走显式整页来源升级，不能把重读整页伪装成局部重读。
  if ((right - left) * (top - bottom) > 0.5) return null;
  return [left, bottom, right - left, top - bottom];
}
