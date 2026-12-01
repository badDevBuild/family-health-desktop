import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult } from '@contracts';
import type { DirectOriginalImageMapping, PdfTextLayout } from '@ingestion';
import { assessRasterTableRoleCells, planIsolatedRasterTableRowReview, verifyRasterTableRoleCells } from './direct-original-raster-table-role.js';
import { rasterLineInk, type RasterPageReview } from './direct-original-raster-review.js';

const cell = (text: string, column: number, row: number) => {
  const left = column * 0.5;
  const top = row * 0.25;
  return { text, range: { left, top, right: left + 0.5, bottom: top + 0.25 },
    ink: { left: left + 0.05, top: top + 0.05, right: left + 0.35, bottom: top + 0.18 } };
};
const headers = [cell('项目', 0, 0), cell('检查结果', 1, 0)];
const rows = new Map([['alpha', [cell('轮廓', 0, 1), cell('清晰', 1, 1)]],
  ['beta', [cell('界线', 0, 2), cell('清晰', 1, 2)]]]);
const line = ({ text, ink }: ReturnType<typeof cell>): RasterPageReview['lines'][number] => ({
  text, clarity: 'clear', bounds: [ink.left, 1 - ink.bottom, ink.right - ink.left, ink.bottom - ink.top]
});
const lines = () => [...headers, ...[...rows.values()].flat()].map(line);

describe('原图表头和目标格证明', () => {
  it('仅在指定表格字带检查中确认浅色底上的深色彩字', async () => {
    const canvas = createCanvas(180, 120);
    const context = canvas.getContext('2d');
    context.fillStyle = '#e6ecf5';
    context.fillRect(0, 0, 180, 120);
    context.fillStyle = '#003686';
    for (let x = 29; x < 65; x += 6) context.fillRect(x, 35, 3, 14);
    const png = canvas.toBuffer('image/png');
    const size = { width: 180, height: 120 };
    const cell = { left: 0.1, top: 0.2, right: 0.4, bottom: 0.6 };
    expect((await rasterLineInk(png, size))?.(cell)).toBe(false);
    expect((await rasterLineInk(png, size, true))?.(cell)).toBe(true);
    expect((await rasterLineInk(png, size, true))?.({ ...cell, top: 0.65, bottom: 0.9 })).toBe(false);
  });

  it('分别确认同一个表头下的两个同值结果格', () => {
    expect(verifyRasterTableRoleCells(lines(), headers, rows, () => true)).toEqual(new Set(['alpha', 'beta']));
  });

  it('宽框可以覆盖表格空白，不能碰到邻列实际字格', () => {
    const proof = lines();
    const [left, bottom, width, height] = proof[3]!.bounds;
    proof[3]!.bounds = [left - 0.1, bottom, width + 0.1, height];
    expect(verifyRasterTableRoleCells(proof, headers, rows, () => true)).toEqual(new Set(['alpha', 'beta']));
    const neighboring = { text: '参考', ink: { left: 0.47, right: 0.49, top: 0.32, bottom: 0.4 } };
    expect(verifyRasterTableRoleCells(proof, headers, rows, () => true, [neighboring])).toEqual(new Set(['beta']));
  });

  it('同时覆盖两条同值行的结果框无法确认任一行', () => {
    const proof = lines();
    const first = proof[3]!.bounds;
    const second = proof[5]!.bounds;
    proof[3]!.bounds = [first[0], second[1], first[2], first[1] + first[3] - second[1]];
    expect(verifyRasterTableRoleCells(proof, headers, rows, () => true)).toEqual(new Set());
  });

  it.each(['参考格', '模糊表头', '来源无字带'])('%s 保留待核', mutation => {
    const proof = lines();
    if (mutation === '参考格') proof[1]!.text = '参考值';
    if (mutation === '模糊表头') proof[0]!.clarity = 'uncertain';
    expect(verifyRasterTableRoleCells(proof, headers, rows, () => mutation !== '来源无字带')).toEqual(new Set());
  });

  it.each(['错行', '冲突同格', '结果改变'])('%s 只保留可独立定位的另一行', mutation => {
    const proof = lines();
    if (mutation === '错行') proof[3]!.bounds = proof[5]!.bounds;
    if (mutation === '冲突同格') proof.push({ ...proof[3]!, text: '模糊' });
    if (mutation === '结果改变') proof[3]!.text = '模糊';
    const expected = mutation === '错行' ? new Set() : new Set(['beta']);
    expect(verifyRasterTableRoleCells(proof, headers, rows, () => true)).toEqual(expected);
  });
});

describe('只对一个坐标未落在原字的行请求盲读', () => {
  const missedRow = () => {
    const proof = lines();
    for (const at of [2, 3]) {
      const [left, , width] = proof[at]!.bounds;
      proof[at]!.bounds = [left, 0.72, width, 0.03];
    }
    return proof;
  };

  it('保留已证实行，定位补读仅包含未决行', () => {
    expect(assessRasterTableRoleCells(missedRow(), headers, rows, () => true))
      .toEqual({ confirmed: new Set(['beta']), unlocatedTarget: 'alpha' });
  });

  it.each(['两个未决', '表头未证实', '错原字', '把格框画到另一列'])('%s 时不进入单行补读', mode => {
    const proof = missedRow();
    if (mode === '两个未决') proof.pop();
    if (mode === '表头未证实') proof[0]!.clarity = 'uncertain';
    if (mode === '错原字') proof[3]!.text = '另一个值';
    if (mode === '把格框画到另一列') proof[3]!.bounds = [0.06, 0.72, 0.31, 0.03];
    expect(assessRasterTableRoleCells(proof, headers, rows, () => true).unlocatedTarget).toBeUndefined();
  });

  it('隔离同一行两格原位像素，提示及契约不含期望原字', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'family-health-isolated-row-'));
    try {
      const name = 'Outline marking';
      const raw = 'Clearly printed';
      const canvas = createCanvas(300, 200);
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 300, 200);
      const makeRow = (baseline: number, left: string, right: string) => ({
        baseline, ink: { top: baseline - 12, bottom: baseline + 6 },
        cells: [{ text: left, left: 20, right: 83 }, { text: right, left: 132, right: 196 }]
      });
      const header = makeRow(35, 'Item', 'Result');
      const row = makeRow(92, name, raw);
      const neighbor = makeRow(144, 'Other label', 'Other result');
      const layout: PdfTextLayout = { pageHeight: 200, rows: [header, row, neighbor] };
      for (const source of layout.rows) for (const part of source.cells) {
        context.fillStyle = '#111';
        for (let x = part.left + 4; x < part.right - 4; x += 8) context.fillRect(x, source.baseline - 6, 3, 10);
      }
      context.fillStyle = '#c14';
      context.fillRect(100, 86, 8, 9);
      const png = canvas.toBuffer('image/png');
      const path = join(folder, 'page.png');
      await writeFile(path, png);
      const image: DirectOriginalImageMapping = { inputKind: 'image', page: 1, sourceSpanId: 'isolated-page', path,
        mediaType: 'image/png', width: 300, height: 200, sha256: createHash('sha256').update(png).digest('hex') };
      const reading: DirectOriginalReadingResult = { documentId: 'isolated-example', schemaVersion: 1, sourceExcerpts: [],
        pageReadings: [], extraction: { documentId: 'isolated-example', schemaVersion: 1,
          subject: { confidence: 'absent', reportedName: null, evidence: [] }, reportMetadata: null, coveredSourceSpanIds: ['isolated-page'],
          candidates: [{ localKey: 'only-target', originalName: name, standardNameCandidate: null,
            value: { kind: 'text', rawText: raw }, reportedAbnormalFlag: null, unitRaw: null, referenceRangeRaw: null,
            specimen: null, method: null, bodySite: null, clinicalDate: null, evidence: [], issues: [] }] } };
      const target = { row, key: 'only-target', label: row.cells[0]!, result: row.cells[1]!,
        header: { row: header, label: header.cells[0]!, result: header.cells[1]! } };
      const plan = await planIsolatedRasterTableRowReview(reading, image, layout, target, 'a'.repeat(64), folder);
      expect(plan).toBeDefined();
      if (!plan) return;
      const contract = JSON.parse(plan.prompt.split('RASTER_REVIEW_REQUEST=')[1]!.split('\n')[0]!);
      expect(contract).toMatchObject({ kind: 'table_row', targetKey: 'only-target',
        fields: [{ role: 'item' }, { role: 'result' }] });
      for (const text of [name, raw, neighbor.cells[0]!.text, neighbor.cells[1]!.text]) {
        expect(plan.prompt + JSON.stringify(plan.outputSchema)).not.toContain(text);
      }
      expect(plan.crop.height).toBe(18);
      const imageCrop = await loadImage(plan.crop.path);
      const actual = createCanvas(imageCrop.width, imageCrop.height);
      const pixels = actual.getContext('2d');
      pixels.drawImage(imageCrop, 0, 0);
      expect(Array.from(pixels.getImageData(81, 8, 1, 1).data)).toEqual([255, 255, 255, 255]);
      const reply = { inputHash: contract.inputHash, complete: true, lines: [
        { text: name, clarity: 'clear', bounds: contract.fields[0].bounds },
        { text: raw, clarity: 'clear', bounds: contract.fields[1].bounds }
      ] };
      expect(plan.verify(reply)).toBe(true);
      expect(plan.verify({ ...reply, lines: [reply.lines[0], { ...reply.lines[1], text: 'Different result' }] })).toBe(false);
      expect(plan.verify({ ...reply, lines: [reply.lines[0], { ...reply.lines[1], bounds: reply.lines[0]!.bounds }] })).toBe(false);
      const contested: PdfTextLayout = { ...layout, rows: [header, row, { ...neighbor, ink: row.ink }] };
      expect(await planIsolatedRasterTableRowReview(reading, image, contested, target, 'a'.repeat(64), folder)).toBeUndefined();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
