import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import type { DirectOriginalImageMapping } from '@ingestion';
import type { RasterPageReview } from './direct-original-raster-review.js';
import { holdOccludedRasterReadings } from './direct-original-raster-occlusion.js';

const page = 'synthetic-raster-page';
const documentId = 'synthetic-raster-document';
const widths = { width: 800, height: 600 };
const chapters = ['检查所见', '检查提示'];
const body = ['合成图像上一段文字完整可见', '合成图像下一段只用于界面遮挡验证'];
const area = (left: number, top: number, width: number, height: number): RasterPageReview['lines'][number]['bounds'] =>
  [left / widths.width, 1 - (top + height) / widths.height, width / widths.width, height / widths.height];
const localReading: RasterPageReview = { imageSize: widths, lines: [
  { text: chapters[0]!, clarity: 'clear', bounds: area(50, 82, 105, 27) },
  { text: body[0]!, clarity: 'clear', bounds: area(54, 128, 597, 27) },
  { text: chapters[1]!, clarity: 'clear', bounds: area(50, 270, 105, 27) },
  { text: body[1]!, clarity: 'clear', bounds: area(54, 319, 597, 27) },
  { text: '另一个没有被任何候选引用的栏目注释', clarity: 'clear', bounds: area(54, 495, 597, 27) }
] };

function reading(): DirectOriginalReadingResult {
  const sourceExcerpts = chapters.flatMap((heading, index) => [
    { localKey: `label${index}`, pageSourceSpanId: page, role: 'heading' as const, clarity: 'clear' as const, quote: heading },
    { localKey: `source${index}`, pageSourceSpanId: page, role: 'finding' as const, clarity: 'clear' as const, quote: body[index]! }
  ]);
  const candidates: ObservationCandidate[] = chapters.map((heading, index) => ({
    localKey: `c${index}`, originalName: `合成资料${heading}`, standardNameCandidate: null,
    value: { kind: 'text', rawText: body[index]! }, unitRaw: null, referenceRangeRaw: null,
    reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null, clinicalDate: null, issues: [],
    evidence: [{ sourceSpanId: `source${index}`, quote: null }],
    sourceBinding: { headingEvidence: [{ sourceSpanId: `label${index}`, quote: null }],
      findingEvidence: [{ sourceSpanId: `source${index}`, quote: null }] }
  }));
  return { schemaVersion: 1, documentId, sourceExcerpts,
    pageReadings: [{ sourceSpanId: page, status: 'read', resultInventory: candidates.map((candidate, index) =>
      ({ sourceSpanId: `source${index}`, candidateKeys: [candidate.localKey] })) }],
    extraction: { schemaVersion: 1, documentId, subject: { confidence: 'absent', reportedName: null, evidence: [] },
      coveredSourceSpanIds: [page], candidates } };
}

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));
async function raster(control: readonly [number, number] | null): Promise<DirectOriginalImageMapping> {
  const root = await mkdtemp(join(tmpdir(), 'p03-raster-occlusion-fixture-'));
  roots.push(root);
  const canvas = createCanvas(widths.width, widths.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, widths.width, widths.height);
  ctx.font = '29px sans-serif';
  ctx.fillStyle = '#444';
  ctx.fillText('Section one', 51, 104, 101);
  ctx.fillText('Section two', 51, 292, 101);
  ctx.fillText('Synthetic visible paragraph', 54, 152);
  ctx.fillText('Synthetic paragraph for a control crossing text', 54, 343);
  ctx.fillText('Synthetic control on another line', 54, 519);
  if (control) {
    const [x, y] = control;
    ctx.fillStyle = '#2974da';
    ctx.beginPath();
    ctx.arc(x, y, 39, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(x - 20, y);
    ctx.lineTo(x + 4, y - 19);
    ctx.lineTo(x + 4, y - 8);
    ctx.lineTo(x + 19, y - 8);
    ctx.lineTo(x + 19, y + 8);
    ctx.lineTo(x + 4, y + 8);
    ctx.lineTo(x + 4, y + 19);
    ctx.closePath();
    ctx.fill();
  }
  const bytes = canvas.toBuffer('image/png');
  const path = join(root, 'synthetic.png');
  await writeFile(path, bytes);
  return { ...widths, path, inputKind: 'image', page: 1, sourceSpanId: page, mediaType: 'image/png',
    sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('P03 遮挡与栏目证据', () => {
  it('实际控件遮住对应正文行时保留该候选待核，另一栏文字可继续接纳', async () => {
    const input = reading();
    const result = await holdOccludedRasterReadings(input, [await raster([615, 331])], async () => localReading);
    expect(result.pageReadings[0]?.status).toBe('partial');
    expect(result.extraction.candidates[0]).toBe(input.extraction.candidates[0]);
    expect(result.extraction.candidates[1]?.issues.map(issue => issue.code)).toEqual(['blocking_original_raster_occlusion']);
    expect(result.extraction.candidates[1]?.value).toEqual(input.extraction.candidates[1]?.value);
  });

  it.each([
    ['空白区', [600, 219] as const],
    ['同高度栏外', [749, 331] as const],
    ['另一行', [600, 510] as const],
    ['无遮挡的检查提示', null]
  ])('%s 的报告保留可见的两栏', async (_label, control) => {
    const input = reading();
    const recognize = vi.fn(async () => localReading);
    const result = await holdOccludedRasterReadings(input, [await raster(control)], recognize);
    expect(result).toBe(input);
    if (!control) expect(recognize).not.toHaveBeenCalled();
  });

  it('同一报告的所见不得用提示栏作栏目依据', async () => {
    const input = reading();
    input.extraction.candidates[0]!.sourceBinding!.headingEvidence = [{ sourceSpanId: 'label1', quote: null }];
    const result = await holdOccludedRasterReadings(input, [], async () => localReading);
    expect(result.extraction.candidates[0]?.issues.map(issue => issue.code)).toEqual(['blocking_original_narrative_section_mismatch']);
    expect(result.extraction.candidates[1]?.issues).toEqual([]);
  });

  it('模型无可用回包时只对可能遮挡正文的页面保留待核', async () => {
    const input = reading();
    const unavailable = async () => undefined;
    expect(await holdOccludedRasterReadings(input, [await raster([600, 219])], unavailable)).toBe(input);
    const result = await holdOccludedRasterReadings(input, [await raster([300, 331])], unavailable);
    expect(result.pageReadings[0]?.status).toBe('partial');
    expect(result.extraction.candidates.every(candidate =>
      candidate.issues.some(issue => issue.code === 'blocking_original_raster_occlusion'))).toBe(true);
  });

  it('只给出第一段的可靠原文时，独立保留可见段并将另一栏目留待核', async () => {
    const input = reading();
    const source = await raster([300, 331]);
    const run = vi.fn(async () => ({ ...localReading, lines: localReading.lines.slice(0, 2) }));
    const result = await holdOccludedRasterReadings(input, [source], run);
    expect(run).toHaveBeenCalledExactlyOnceWith(source, ['c0', 'c1'], 'occlusion',
      { controls: [expect.objectContaining({ top: expect.any(Number), bottom: expect.any(Number) })] });
    expect(result.extraction.candidates[0]).toBe(input.extraction.candidates[0]);
    expect(result.extraction.candidates[1]?.issues).toMatchObject([{ code: 'blocking_original_raster_occlusion' }]);
  });
});
