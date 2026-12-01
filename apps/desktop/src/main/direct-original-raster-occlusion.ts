import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import type { DirectOriginalImageMapping } from '@ingestion';
import { rasterLineInk, rasterLineRectangle, type RasterRectangle, type ReadRasterPageReview } from './direct-original-raster-review.js';

const blocked = 'blocking_original_raster_occlusion';
const wrongSection = 'blocking_original_narrative_section_mismatch';
type OpaqueControl = RasterRectangle & { mayCoverInk: boolean };

/** 找出带白色控件图标的实心圆形前景。只凭颜色或屏幕位置不能确认遮挡。 */
async function opaqueControls(image: DirectOriginalImageMapping, bytes: Buffer): Promise<OpaqueControl[]> {
  const decoded = await loadImage(bytes);
  if (decoded.width !== image.width || decoded.height !== image.height) return [];
  const scale = Math.min(1, 520 / image.width, 1600 / image.height);
  const canvas = createCanvas(Math.ceil(image.width * scale), Math.ceil(image.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(decoded, 0, 0, canvas.width, canvas.height);
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const cells = new Uint8Array(width * height);
  for (let pixel = 0; pixel < cells.length; pixel++) {
    const offset = pixel * 4;
    const [r, g, b] = [data[offset]!, data[offset + 1]!, data[offset + 2]!];
    if (data[offset + 3]! >= 245 && Math.max(r, g, b) - Math.min(r, g, b) >= 95) cells[pixel] = 1;
  }
  const controls: OpaqueControl[] = [];
  const queue = new Int32Array(cells.length);
  for (let seed = 0; seed < cells.length; seed++) {
    if (!cells[seed]) continue;
    let size = 1;
    queue[0] = seed;
    cells[seed] = 0;
    let [left, top, right, bottom] = [width, height, 0, 0];
    for (let index = 0; index < size; index++) {
      const pixel = queue[index]!;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (const nearby of [x > 0 ? pixel - 1 : -1, x + 1 < width ? pixel + 1 : -1, pixel - width, pixel + width]) {
        if (!cells[nearby]) continue;
        cells[nearby] = 0;
        queue[size++] = nearby;
      }
    }
    const w = right - left + 1;
    const h = bottom - top + 1;
    const fill = size / (w * h);
    if (w < width * 0.035 || w > width * 0.38 || w / h < 0.8 || w / h > 1.25 || fill < 0.49 || fill > 0.81) continue;
    const centerX = (left + right) / 2;
    const centerY = (top + bottom) / 2;
    let white = 0;
    let inside = 0;
    const radius = Math.min(w, h) * 0.33;
    for (let y = Math.ceil(centerY - radius); y <= centerY + radius; y++) {
      for (let x = Math.ceil(centerX - radius); x <= centerX + radius; x++) {
        if ((x - centerX) ** 2 + (y - centerY) ** 2 > radius ** 2) continue;
        inside++;
        const offset = (y * width + x) * 4;
        if (Math.min(data[offset]!, data[offset + 1]!, data[offset + 2]!) >= 220) white++;
      }
    }
    if (white >= inside * 0.08 && white <= inside * 0.7) {
      let inkRows = 0;
      for (let y = Math.ceil(top + h * 0.15); y < bottom; y++) {
        const dy = (y - centerY) / (h / 2);
        const reach = w / 2 * Math.sqrt(1 - dy ** 2);
        const darkInk = (x: number) => {
          const offset = (y * width + x) * 4;
          const channels = [data[offset]!, data[offset + 1]!, data[offset + 2]!];
          return Math.max(...channels) < 156 && Math.max(...channels) - Math.min(...channels) < 20;
        };
        for (const boundary of [{ start: Math.floor(centerX - reach), direction: -1 }, { start: Math.ceil(centerX + reach), direction: 1 }]) {
          let touches = false;
          let ink = 0;
          for (let distance = 1; distance < w * 0.35; distance++) {
            const x = boundary.start + boundary.direction * distance;
            if (x < 0 || x >= width || !darkInk(x)) continue;
            ink++;
            if (distance <= Math.max(2, w * 0.12)) touches = true;
          }
          if (touches && ink >= w * 0.055) { inkRows++; break; }
        }
      }
      controls.push({ left: left / width, right: (right + 1) / width, top: top / height, bottom: (bottom + 1) / height,
        mayCoverInk: inkRows >= Math.max(4, h * 0.085) });
    }
  }
  return controls;
}

const compact = (value: string) => value.normalize('NFKC').replace(/\s/gu, '');
const headingText = (value: string) => compact(value).replace(/:$/u, '');
const sectionRole = (text: string) => /(?:所见|描述)$/u.test(text) ? 'finding'
  : /(?:提示|印象)$/u.test(text) ? 'impression' : null;

function touchesLine(control: RasterRectangle, line: RasterRectangle): boolean {
  // 只碰到行框边缘或旁边空白不算盖住字的主体。
  const padding = Math.min(line.right - line.left, line.bottom - line.top) * 0.15;
  const cx = (control.left + control.right) / 2;
  const cy = (control.top + control.bottom) / 2;
  const closestX = Math.max(line.left + padding, Math.min(line.right - padding, cx));
  const closestY = Math.max(line.top + padding, Math.min(line.bottom - padding, cy));
  return ((closestX - cx) / ((control.right - control.left) * 0.47)) ** 2
    + ((closestY - cy) / ((control.bottom - control.top) * 0.47)) ** 2 < 1;
}

function locateCompleteQuote<T extends RasterRectangle & { text: string }>(lines: T[], quote: string) {
  const matches: T[][] = [];
  for (let start = 0; start < lines.length; start++) {
    const found: T[] = [];
    let remaining = quote;
    for (const line of lines.slice(start)) {
      if (!line.text || !remaining.startsWith(line.text)
        || found.length && line.top < found.at(-1)!.bottom - 0.002) break;
      found.push(line);
      remaining = remaining.slice(line.text.length);
      if (!remaining) { matches.push(found); break; }
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** 独立定位正文和覆盖它的像素。输出只可使该字段留待核。 */
export async function holdOccludedRasterReadings(reading: DirectOriginalReadingResult,
  images: readonly DirectOriginalImageMapping[], reviewPage: ReadRasterPageReview
): Promise<DirectOriginalReadingResult> {
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const held = new Map<string, { code: string; message: string; page: string }>();
  const textClaims = reading.extraction.candidates.flatMap(candidate => {
    const findingRefs = candidate.sourceBinding?.findingEvidence;
    if (candidate.value.kind !== 'text' || findingRefs?.length !== 1 || findingRefs[0]?.sourceRole === 'duplicate_source') return [];
    const finding = sources.get(findingRefs[0]!.sourceSpanId);
    if (!finding || finding.clarity !== 'clear' || !['finding', 'instruction'].includes(finding.role)) return [];
    const headings = candidate.sourceBinding?.headingEvidence.flatMap(ref => {
      const source = sources.get(ref.sourceSpanId);
      if (source?.role !== 'heading' || source.clarity !== 'clear' || source.pageSourceSpanId !== finding.pageSourceSpanId) return [];
      return [headingText(ref.quote ?? source.quote)];
    }) ?? [];
    const label = sectionRole(headingText(candidate.originalName));
    if (label && headings.some(heading => sectionRole(heading) && sectionRole(heading) !== label)) {
      held.set(candidate.localKey, { page: finding.pageSourceSpanId, code: wrongSection, message: '结果名称与同页出处的栏目不匹配。' });
    }
    return [{ candidate, page: finding.pageSourceSpanId, headings, quote: compact(candidate.value.rawText) }];
  });
  await Promise.all(images.map(async image => {
    const claims = textClaims.filter(claim => claim.page === image.sourceSpanId);
    if (!claims.length) return;
    const bytes = await readFile(image.path).catch(() => undefined);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== image.sha256) return;
    const controls = await opaqueControls(image, bytes).catch(() => []);
    if (!controls.length) return;
    const uncertainInk = controls.some(control => control.mayCoverInk);
    const receipt = await reviewPage(image, claims.map(claim => claim.candidate.localKey), 'occlusion', {
      controls: controls.map(({ left, top, right, bottom }) => ({ left, top, right, bottom }))
    });
    const headings = new Set(claims.flatMap(claim => claim.headings));
    const lines = (receipt?.imageSize.width === image.width && receipt.imageSize.height === image.height ? receipt.lines : [])
      .map(line => ({ text: compact(line.text), clarity: line.clarity, ...rasterLineRectangle(line) }))
      .sort((left, right) => left.top - right.top || left.left - right.left);
    const hasInk = lines.length ? await rasterLineInk(bytes, image).catch(() => undefined) : undefined;
    for (const { candidate, quote, headings: claimHeadings } of claims) {
      if (held.has(candidate.localKey)) continue;
      const labels = lines.filter(line => claimHeadings.includes(headingText(line.text)));
      const label = claimHeadings.length === 1 && labels.length === 1 ? labels[0] : undefined;
      const next = label && lines.find(line => line.top > label.bottom && headings.has(headingText(line.text)));
      const region = label ? lines.filter(line => line.top > label.bottom && (!next || line.bottom < next.top)) : lines;
      const body = !claimHeadings.length || label ? locateCompleteQuote(region, quote) : undefined;
      const proof = body && (label ? [label, ...body] : body);
      const located = proof && hasInk && proof.every(line => hasInk(line));
      const covered = located && proof.some(line =>
        line.clarity === 'uncertain' || controls.some(control => touchesLine(control, line)));
      if (covered || uncertainInk && !located) {
        held.set(candidate.localKey, { page: image.sourceSpanId, code: blocked,
          message: covered ? '原图控件覆盖了本字段的文字。' : '原图控件可能挡住文字，尚缺本字段完整原文的位置。' });
      }
    }
  }));
  if (!held.size) return reading;
  const heldPages = new Set([...held.values()].map(issue => issue.page));
  const keepPending = (candidate: ObservationCandidate): ObservationCandidate => {
    const problem = held.get(candidate.localKey);
    return problem && !candidate.issues.some(issue => issue.code === problem.code)
      ? { ...candidate, issues: [...candidate.issues, { code: problem.code, message: problem.message }] } : candidate;
  };
  const candidates = reading.extraction.candidates.map(keepPending);
  const pageReadings = reading.pageReadings.map(page => page.status === 'read' && heldPages.has(page.sourceSpanId)
    ? { ...page, status: 'partial' as const } : page);
  return candidates.every((candidate, index) => candidate === reading.extraction.candidates[index])
    && pageReadings.every((page, index) => page === reading.pageReadings[index]) ? reading
    : { ...reading, pageReadings, extraction: { ...reading.extraction, candidates } };
}
