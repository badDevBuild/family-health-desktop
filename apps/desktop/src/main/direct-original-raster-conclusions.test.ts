import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate, SourceManifest } from '@contracts';
import { stableHash } from '@core';
import type { DirectOriginalImageMapping } from '@ingestion';
import { planRasterPageReview, rasterLineRectangle, type RasterPageReview } from './direct-original-raster-review.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindRepeatedRasterConclusions, holdAliasedRasterConclusionDates,
  holdPreviouslyVerifiedRasterConclusions } from './direct-original-raster-conclusions.js';

const pageId = 'synthetic-cards-one-page';
const day = '2026-10-13';
const title = '合成检查甲';
const first = '合成所见甲乙';
const second = '合成所见丙丁';
const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });

function fixture(splitLines = false, layout: { heading?: string; findingCaption?: string; issuedCaption?: string;
  values?: readonly [string, string]; joinedQuote?: boolean } = {}) {
  const { heading = title, findingCaption = '检查结论：', issuedCaption = '报告时间：',
    values = [first, second], joinedQuote = false } = layout;
  const [upper, lower] = values;
  const ref = (sourceSpanId: string) => ({ sourceSpanId, quote: null });
  const timestamp = (seconds: string) => `${day} 10:20:${seconds}`;
  const card = (index: number, rawText: string): ObservationCandidate => ({
    localKey: `c_${index}`, originalName: '合成观察', standardNameCandidate: null,
    value: { kind: 'text', rawText }, unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null,
    specimen: null, method: null, bodySite: null, clinicalDate: day, evidence: [ref(`finding${index}`)], issues: [],
    sourceBinding: { headingEvidence: [ref(`title${index}`)], findingEvidence: [ref(`finding${index}`)] }
  });
  const excerpt = (localKey: string, role: DirectOriginalSourceExcerpt['role'], quote: string): DirectOriginalSourceExcerpt =>
    ({ localKey, pageSourceSpanId: pageId, clarity: 'clear', role, quote });
  const reading: DirectOriginalReadingResult = {
    schemaVersion: 1, documentId: 'synthetic-card-document',
    extraction: { schemaVersion: 1, documentId: 'synthetic-card-document',
      candidates: [card(1, upper), card(2, lower)],
      subject: { reportedName: null, confidence: 'absent', evidence: [] }, coveredSourceSpanIds: [pageId],
      reportMetadata: { reportKind: null, title: null, organization: null, campus: null, department: null,
        reportNumber: null, examItems: [], primaryClinicalTimeIndex: 0,
        times: [{ value: day, precision: 'day', role: 'examined', evidence: [ref('time1')] },
          { value: day, precision: 'day', role: 'report_issued', evidence: [ref('time2')] }] } },
    pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: [
      { sourceSpanId: 'finding1', candidateKeys: ['c_1'] }, { sourceSpanId: 'finding2', candidateKeys: ['c_2'] }
    ] }],
    sourceExcerpts: [excerpt('title1', 'heading', heading), excerpt('title2', 'heading', heading),
      excerpt('finding1', 'finding', joinedQuote ? findingCaption + upper : upper),
      excerpt('finding2', 'finding', joinedQuote ? findingCaption + lower : lower),
      excerpt('time1', 'date', timestamp('11')), excerpt('time2', 'date', timestamp('12'))]
  };
  reading.extraction.candidates[0]!.evidence.push(ref('time1'));
  reading.extraction.candidates[1]!.sourceBinding!.findingEvidence[0] = {
    ...ref('finding2'), sourceRole: 'primary', duplicateBasis: 'report_structure'
  };
  const folder = mkdtempSync(join(tmpdir(), 'family-health-raster-proof-'));
  temps.push(folder);
  const imagePath = join(folder, 'proof.png');
  const line = (text: string, y: number, x = 0.05): RasterPageReview['lines'][number] =>
    ({ text, clarity: 'clear', bounds: [x, y, 0.4, 0.02] });
  const receipt: RasterPageReview = {
    imageSize: { width: 600, height: 1200 }, lines: [
      line(heading, 0.82), line(findingCaption + upper, 0.76), line(issuedCaption + timestamp('11'), 0.72),
      line(heading, 0.55), line(findingCaption + lower, 0.49),
      line('展开', 0.48, 0.58), line(issuedCaption + timestamp('12'), 0.45)
    ] };
  if (splitLines) receipt.lines = receipt.lines.flatMap((entry): RasterPageReview['lines'] => {
    const label = [findingCaption, issuedCaption].find(caption => entry.text.startsWith(caption));
    if (!label) return [entry];
    const [left, y, , height] = entry.bounds;
    return [{ ...entry, text: label, bounds: [left, y, 0.17, height] },
      { ...entry, text: entry.text.slice(label.length), bounds: [0.245, y, 0.64, height] }];
  });
  const { width, height } = receipt.imageSize;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#333';
  ctx.font = '20px sans-serif';
  for (const line of receipt.lines) {
    const box = rasterLineRectangle(line);
    ctx.fillText(line.text, box.left * width + 2, box.bottom * height - 6, (box.right - box.left) * width - 4);
  }
  const bytes = canvas.toBuffer('image/png');
  writeFileSync(imagePath, bytes);
  const image: DirectOriginalImageMapping = { path: imagePath, sourceSpanId: pageId, page: 1, inputKind: 'image', mediaType: 'image/png',
    width, height, sha256: createHash('sha256').update(bytes).digest('hex') };
  return { reading, image, receipt, targets: new Set(['c_1', 'c_2']) };
}

function inventoryWithHeadingsAndTimes(reading: DirectOriginalReadingResult) {
  const page = reading.pageReadings[0]!;
  const [first, second] = page.resultInventory!;
  page.resultInventory = [
    { sourceSpanId: 'title2', candidateKeys: ['c_2'] }, second!, { sourceSpanId: 'time2', candidateKeys: [] },
    { sourceSpanId: 'title1', candidateKeys: ['c_1'] }, first!, { sourceSpanId: 'time1', candidateKeys: [] }
  ];
  return page.resultInventory;
}

describe('同页同名截图结论的独立原图位置核验', () => {
  const splitLayout = { heading: '显微复检登记', findingCaption: '检验结论：', issuedCaption: '出具时间：',
    values: ['未观察到云纹样改变', '仍可辨识环状边缘'], joinedQuote: true } as const;

  it('两轮分别用同一印刷行的连写原句与左右分框，保留否定和各卡签发时间', async () => {
    const { reading, image, receipt, targets } = fixture(true, splitLayout);
    const result = await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt);
    expect(result?.added).toHaveLength(3);
    const checked = result!.reading;
    expect(checked.extraction.candidates.map(candidate => candidate.value.rawText)).toEqual(splitLayout.values);
    expect(checked.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    const transcript = checked.sourceExcerpts.find(source => source.localKey === result!.added[0]);
    expect(transcript?.quote.split('\n').filter(line => line.startsWith(splitLayout.findingCaption)))
      .toEqual(splitLayout.values.map(value => splitLayout.findingCaption + value));
    expect(checked.extraction.reportMetadata?.times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    const dates = checked.extraction.reportMetadata!.times.map(time => time.evidence[0]!);
    for (const [index, candidate] of checked.extraction.candidates.entries()) {
      expect(candidate.evidence).toContainEqual(dates[index]);
      expect(candidate.evidence).not.toContainEqual(dates[1 - index]);
    }
  });

  it.each(['跨卡拿值', '跨列拿值', '同高有另一邻格', '同页重复结果', '改写否定', '交换卡片时刻'] as const)(
    '分框原句遇到%s仍待核', async variant => {
      const { reading, image, receipt, targets } = fixture(true, splitLayout);
      const upper = receipt.lines.find(line => line.text === splitLayout.values[0])!;
      const lower = receipt.lines.find(line => line.text === splitLayout.values[1])!;
      if (variant === '跨卡拿值') upper.bounds[1] = lower.bounds[1];
      if (variant === '跨列拿值') upper.bounds = [0.75, upper.bounds[1], 0.15, upper.bounds[3]];
      if (variant === '同高有另一邻格') receipt.lines.push({ ...upper, text: '干扰字格' });
      if (variant === '同页重复结果') receipt.lines.push({ ...upper, bounds: [0.245, 0.19, 0.64, 0.02] });
      if (variant === '改写否定') upper.text = upper.text.slice(1);
      if (variant === '交换卡片时刻') reading.extraction.candidates[0]!.evidence[1]!.sourceSpanId = 'time2';
      await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).resolves.toBeUndefined();
    }
  );

  it('两轮在同一行框读出不同冒号空格时，各卡仍保留原字和独立签发时间', async () => {
    const { reading, image, receipt, targets } = fixture(false, splitLayout);
    const upper = receipt.lines.find(line => line.text === splitLayout.findingCaption + splitLayout.values[0])!;
    upper.text = upper.text.replace('：', ' ： ');
    const lower = reading.sourceExcerpts.find(source => source.localKey === 'finding2')!;
    lower.quote = lower.quote.replace('：', '： ');

    const result = await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt);
    expect(result?.added).toHaveLength(3);
    const checked = result!.reading;
    expect(checked.extraction.candidates.map(candidate => candidate.value.rawText)).toEqual(splitLayout.values);
    expect(checked.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    const times = checked.extraction.reportMetadata!.times;
    expect(times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    for (const [index, candidate] of checked.extraction.candidates.entries()) {
      expect(candidate.evidence).toContainEqual(times[index]!.evidence[0]);
      expect(candidate.evidence).not.toContainEqual(times[1 - index]!.evidence[0]);
    }
  });

  it.each(['跨卡', '跨栏', '改写否定', '同框多项', '重复结果', '改写标点'] as const)(
    '同一行框的冒号空格处理遇到%s时保持待核', async variant => {
      const { reading, image, receipt, targets } = fixture(false, splitLayout);
      const upper = receipt.lines.find(line => line.text === splitLayout.findingCaption + splitLayout.values[0])!;
      const lower = receipt.lines.find(line => line.text === splitLayout.findingCaption + splitLayout.values[1])!;
      upper.text = upper.text.replace('：', ' ： ');
      if (variant === '跨卡') upper.bounds[1] = lower.bounds[1];
      if (variant === '跨栏') upper.bounds[0] = 0.52;
      if (variant === '改写否定') upper.text = upper.text.replace('未', '');
      if (variant === '同框多项') {
        const combined = splitLayout.values[0] + ' 额外项目：第二段结果';
        upper.text = upper.text.replace(splitLayout.values[0], combined);
        reading.extraction.candidates[0]!.value = { kind: 'text', rawText: combined };
        reading.sourceExcerpts.find(source => source.localKey === 'finding1')!.quote = splitLayout.findingCaption + combined;
      }
      if (variant === '重复结果') receipt.lines.push({ ...upper, bounds: [0.52, 0.23, 0.4, 0.02] });
      if (variant === '改写标点') upper.text = upper.text.replace('：', ':');
      await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).resolves.toBeUndefined();
    }
  );

  it('检查日不明的说明允许逐卡核对，其他来源问题保持待核', async () => {
    const { reading, image, receipt, targets } = fixture();
    for (const candidate of reading.extraction.candidates) {
      candidate.clinicalDate = null;
      candidate.issues = [{ code: 'clinical_date_not_assignable', message: '原件没有明示检查日。' }];
    }
    const inspect = vi.fn(async () => receipt);
    const corrected = await bindRepeatedRasterConclusions(reading, image, targets, inspect);
    expect(corrected?.reading.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    expect(inspect).toHaveBeenCalledExactlyOnceWith(image, [...targets], 'cards');
    reading.extraction.candidates[0]!.issues.push({ code: 'blocking_source_unclear', message: '原件引用不清晰。' });
    inspect.mockClear();
    expect(await bindRepeatedRasterConclusions(reading, image, targets, inspect)).toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
  });

  it('边缘略重叠的文字框须在各自独占的原图字带内定位', async () => {
    const { reading, image, receipt, targets } = fixture();
    const finding = receipt.lines[1]!;
    const start = rasterLineRectangle(finding).top;
    const next = rasterLineRectangle(receipt.lines[2]!).top;
    const box = (overlap: number): typeof finding.bounds =>
      [finding.bounds[0], 1 - next - overlap, finding.bounds[2], next + overlap - start];
    finding.bounds = box(0.002);
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeDefined();
    finding.bounds = box(0.006);
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeDefined();
    finding.bounds = box(0.011);
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
    finding.bounds = box(0.02);
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
  });

  it('同一带标签时刻容许冒号空格，改写标签或时刻时保持待核', async () => {
    const { reading, image, receipt, targets } = fixture();
    const source = reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'time2')!;
    const timestamp = source.quote;
    source.quote = `报告时间 ： ${timestamp}`;
    const proof = await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt);
    expect(proof?.reading.extraction.reportMetadata?.times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);

    source.quote = `检查时间：${timestamp}`;
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
    source.quote = `签发时间：${timestamp}`;
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
    source.quote = `报告时间：${timestamp.slice(0, -2)}13`;
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
  });

  it('同日两条不同裸时刻只按卡片回执归属，另有明确检查标签时保留检查字段', async () => {
    const { reading, image, receipt } = fixture();
    const guard = holdAliasedRasterConclusionDates(reading, pageId)!;
    expect(guard.reading.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    expect(guard.reading.extraction.reportMetadata!.times.map(time => time.role)).toEqual(['report_issued']);
    const result = await bindRepeatedRasterConclusions(reading, image, guard.targets, async () => receipt);
    expect(result?.reading.extraction.reportMetadata!.times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    const examined = reading.sourceExcerpts.find(source => source.localKey === 'time1')!;
    examined.quote = '检查时间：' + examined.quote;
    expect(holdAliasedRasterConclusionDates(reading, pageId)).toBeUndefined();
  });

  it('保留两条逐字结论和各自报告时刻，临床日未知', async () => {
    const { reading, image, receipt, targets } = fixture();
    const recognize = vi.fn(async () => receipt);
    const bound = await bindRepeatedRasterConclusions(reading, image, targets, recognize);
    expect(recognize).toHaveBeenCalledExactlyOnceWith(image, expect.any(Array), 'cards');
    expect(bound?.added).toHaveLength(3);
    const next = bound!.reading;
    expect(next.pageReadings).toEqual(reading.pageReadings);
    expect(next.sourceExcerpts.slice(0, reading.sourceExcerpts.length)).toEqual(reading.sourceExcerpts);
    expect(next.extraction.candidates.map(c => [c.value.rawText, c.clinicalDate])).toEqual([[first, null], [second, null]]);
    expect(next.extraction.candidates.map(candidate => candidate.sourceBinding)).toEqual(
      reading.extraction.candidates.map(candidate => candidate.sourceBinding));
    const metadata = next.extraction.reportMetadata!;
    expect(metadata.primaryClinicalTimeIndex).toBeNull();
    expect(metadata.times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    for (const [index, time] of metadata.times.entries()) {
      const ref = time.evidence[0]!;
      expect(next.extraction.candidates[index]!.evidence).toContainEqual(ref);
      expect(next.extraction.candidates[1 - index]!.evidence).not.toContainEqual(ref);
    }
    expect(await bindRepeatedRasterConclusions(next, image, targets, recognize)).toBeUndefined();
  });

  it('旧回包改用左上原点时，只在卡片结构和六个原图字带都吻合时接纳', async () => {
    const { reading, image, receipt, targets } = fixture();
    const flip = (line: RasterPageReview['lines'][number]) => {
      const [x, y, width, height] = line.bounds;
      return { ...line, bounds: [x, 1 - y - height, width, height] as typeof line.bounds };
    };
    const reversed = { ...receipt, lines: receipt.lines.map(flip) };
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => reversed))
      .resolves.toMatchObject({ added: expect.arrayContaining([expect.any(String)]) });
    const addedToBlankSpace = { ...reversed, lines: reversed.lines.map(line => ({
      ...line, bounds: [line.bounds[0], line.bounds[1] + 0.02, line.bounds[2], line.bounds[3]] as typeof line.bounds
    })) };
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => addedToBlankSpace)).resolves.toBeUndefined();
  });

  it('整组坐标误用四边端点时，只有输入签名与逐行字形验证通过才能接纳', async () => {
    const { reading, image, receipt, targets } = fixture();
    const plan = planRasterPageReview(reading, image, [...targets], 'cards', image.sha256)!;
    const request = JSON.parse(plan.prompt.split('\n').at(-1)!.slice('RASTER_REVIEW_REQUEST='.length));
    const echo = { inputHash: request.inputHash, complete: true, lines: receipt.lines.map(line => {
      const { left, top, right, bottom } = rasterLineRectangle(line);
      return { ...line, bounds: [left, top, right, bottom] };
    }) };
    const decoded = plan.decode(echo);
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () =>
      ({ ...decoded, imageSize: plan.imageSize }))).resolves.toMatchObject({ added: expect.arrayContaining([expect.any(String)]) });
    expect(() => plan.decode({ ...echo, inputHash: 'wrong-scope' })).toThrow();
    const mixed = structuredClone(echo);
    mixed.lines[0]!.bounds = [0.2, 0.4, 0.1, 0.41];
    expect(() => plan.decode(mixed)).toThrow();
    const doublyDecodable = structuredClone(echo);
    doublyDecodable.lines = doublyDecodable.lines.map(line => ({ ...line, bounds: [0.05, 0.2, 0.45, 0.22] }));
    expect(plan.decode(doublyDecodable).alternativeLines).toHaveLength(doublyDecodable.lines.length);
  });

  it('两个位置解释都能通过原图字带与行序时保留待核', async () => {
    const { reading, image, receipt, targets } = fixture();
    const shifted = receipt.lines.map((line): RasterPageReview['lines'][number] => {
      const [x, y, width, height] = line.bounds;
      return { ...line, bounds: [x + 0.003, y, width, height] };
    });
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () =>
      ({ ...receipt, lines: shifted }))).resolves.toBeDefined();
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () =>
      ({ ...receipt, alternativeLines: shifted }))).resolves.toBeUndefined();
  });

  it('各卡共用一个裸时刻时，分框回包只在独立标签和相邻字带唯一时恢复各自的报告时间', async () => {
    const { reading, image, receipt, targets } = fixture(true);
    const [a, b] = reading.extraction.candidates;
    b!.evidence.push(structuredClone(a!.evidence[1]!));
    const plan = planRasterPageReview(reading, image, [...targets], 'cards', image.sha256)!;
    const { inputHash } = JSON.parse(plan.prompt.split('\n').at(-1)!.slice('RASTER_REVIEW_REQUEST='.length));
    const echo = { inputHash, complete: true, lines: receipt.lines.map(line => {
      const { left, top, right } = rasterLineRectangle(line);
      return { ...line, bounds: [left, top, right, line.bounds[3]] };
    }) };
    const proof = { ...plan.decode(echo), imageSize: plan.imageSize };
    const result = (await bindRepeatedRasterConclusions(reading, image, targets, async () => proof))!.reading;
    const times = result.extraction.reportMetadata!.times;
    expect(times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    expect(result.extraction.candidates.map(candidate => ({ day: candidate.clinicalDate,
      dates: candidate.evidence.filter(ref => times.some(time => time.evidence[0]?.sourceSpanId === ref.sourceSpanId)) })))
      .toEqual(times.map(time => ({ day: null, dates: time.evidence })));
    const alternative = structuredClone(proof);
    const oneValue = alternative.lines.find(line => line.text === first)!;
    alternative.lines.push({ ...oneValue, text: '同高的另一个候选', bounds: [0.27, oneValue.bounds[1], 0.25, oneValue.bounds[3]] });
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => alternative)).resolves.toBeUndefined();
    a!.evidence[1]!.sourceSpanId = 'time2';
    await expect(bindRepeatedRasterConclusions(reading, image, targets, async () => proof)).resolves.toBeUndefined();
  });

  it('模型名称不同且两种日期角色引用同一时刻，仍按实际卡片给结论绑定各自报告时间', async () => {
    const { reading, image, receipt } = fixture();
    const metadata = reading.extraction.reportMetadata!;
    const issued = metadata.times[1]!;
    metadata.times.push({ ...issued, role: 'examined' }, { ...metadata.times[0]!, role: 'report_issued' });
    reading.extraction.candidates[1]!.originalName = '合成观察名称乙';
    const guard = holdAliasedRasterConclusionDates(reading, image.sourceSpanId)!;
    expect([...guard.targets]).toEqual(['c_1', 'c_2']);
    const result = await bindRepeatedRasterConclusions(reading, image, guard.targets, async () => receipt);
    const times = result!.reading.extraction.reportMetadata!.times;
    expect(times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
    const candidates = result!.reading.extraction.candidates;
    expect(candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    expect(candidates.map(candidate => candidate.value)).toEqual(reading.extraction.candidates.map(candidate => candidate.value));
    for (const [index, candidate] of candidates.entries()) {
      expect(candidate.evidence).toContainEqual(times[index]!.evidence[0]);
      expect(candidate.evidence).not.toContainEqual(times[1 - index]!.evidence[0]);
      expect(candidate.evidence.some(ref => ref.sourceSpanId === 'time1' || ref.sourceSpanId === 'time2')).toBe(false);
    }
    expect(await bindRepeatedRasterConclusions(reading, image, guard.targets, async () => undefined)).toBeUndefined();
    expect(guard.reading.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([null, null]);
    expect(guard.reading.extraction.reportMetadata!.times.map(time => time.role)).toEqual(['report_issued', 'report_issued']);
  });

  it('按原印位置保留倒序回包的两条结论，同时移出误列为结果的卡片标题和报告时刻', async () => {
    const { reading, image, receipt, targets } = fixture();
    const originalFindings = [...reading.pageReadings[0]!.resultInventory!].reverse();
    inventoryWithHeadingsAndTimes(reading);
    reading.extraction.candidates.reverse();
    reading.extraction.candidates[0]!.evidence.push({ sourceSpanId: 'time2', quote: null });
    reading.extraction.reportMetadata!.times.push({ ...reading.extraction.reportMetadata!.times[1]!, role: 'examined' });
    const before = structuredClone(reading);
    const result = (await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt))?.reading;
    expect(result?.pageReadings[0]!.resultInventory).toEqual(originalFindings);
    expect(result?.sourceExcerpts.slice(0, before.sourceExcerpts.length)).toEqual(before.sourceExcerpts);
    expect(result?.extraction.reportMetadata?.primaryClinicalTimeIndex).toBeNull();
    const [firstTime, secondTime] = result!.extraction.reportMetadata!.times;
    expect([firstTime?.role, secondTime?.role]).toEqual(['report_issued', 'report_issued']);
    const [secondCard, firstCard] = result!.extraction.candidates;
    expect([secondCard?.value.rawText, firstCard?.value.rawText]).toEqual([second, first]);
    expect([secondCard?.clinicalDate, firstCard?.clinicalDate]).toEqual([null, null]);
    expect(secondCard?.evidence).toContainEqual(secondTime!.evidence[0]);
    expect(secondCard?.evidence).not.toContainEqual(firstTime!.evidence[0]);
    expect(firstCard?.evidence).toContainEqual(firstTime!.evidence[0]);
    expect(firstCard?.evidence).not.toContainEqual(secondTime!.evidence[0]);
    expect(reading).toEqual(before);
  });

  it.each(['错卡标题', '未知标题', '标题含额外信息', '跨卡时刻', '日期带候选', '日期未在原图证实', '独立发现未绑定',
    '同卡时刻重复列入清单', '页外清单引用', '缺少模型回包'] as const)('%s 保留原清单和待核', async issue => {
    const { reading, image, receipt, targets } = fixture();
    const entries = inventoryWithHeadingsAndTimes(reading);
    const titleSource = reading.sourceExcerpts.find(source => source.localKey === 'title2')!;
    const timeSource = reading.sourceExcerpts.find(source => source.localKey === 'time2')!;
    switch (issue) {
      case '错卡标题': entries[0]!.candidateKeys = ['c_1']; break;
      case '未知标题': {
        reading.sourceExcerpts.push({ ...titleSource, localKey: 'another_title' });
        entries[0]!.sourceSpanId = 'another_title';
        break;
      }
      case '标题含额外信息':
        titleSource.quote += ' 另有记录';
        reading.extraction.candidates[1]!.sourceBinding!.headingEvidence[0]!.quote = title;
        break;
      case '跨卡时刻': reading.extraction.candidates[0]!.evidence[1]!.sourceSpanId = 'time2'; break;
      case '日期带候选': entries[2]!.candidateKeys = ['c_2']; break;
      case '日期未在原图证实': timeSource.quote = timeSource.quote.replace(':12', ':13'); break;
      case '独立发现未绑定':
        reading.sourceExcerpts.push({ ...titleSource, localKey: 'more_results', role: 'finding', quote: '超过既有读数的第三项' });
        entries.push({ sourceSpanId: 'more_results', candidateKeys: [] });
        break;
      case '同卡时刻重复列入清单':
        reading.sourceExcerpts.push({ ...timeSource, localKey: 'same_time_again' });
        entries.push({ sourceSpanId: 'same_time_again', candidateKeys: [] });
        reading.extraction.reportMetadata!.times.push({ value: day, precision: 'day', role: 'examined',
          evidence: [{ sourceSpanId: 'same_time_again', quote: null }] });
        break;
      case '页外清单引用': titleSource.pageSourceSpanId = 'different-page'; break;
    }
    const before = structuredClone(reading);
    const recognize = async () => issue === '缺少模型回包' ? undefined : receipt;
    expect(await bindRepeatedRasterConclusions(reading, image, targets, recognize)).toBeUndefined();
    expect(reading).toEqual(before);
  });

  it('存在独立原印检查时刻时，即使恰与签发同秒也保留临床日期', () => {
    const { reading, image } = fixture();
    const time = reading.sourceExcerpts.find(source => source.localKey === 'time1')!;
    const quote = time.quote;
    time.quote = '检查时间：' + quote;
    const issued = { ...time, localKey: 'printed_issue_time', quote: '报告时间：' + quote };
    reading.sourceExcerpts.push(issued);
    const metadata = reading.extraction.reportMetadata!;
    metadata.times.push({ ...metadata.times[0]!, role: 'report_issued', evidence: [{ sourceSpanId: issued.localKey, quote: null }] });
    expect(holdAliasedRasterConclusionDates(reading, image.sourceSpanId)).toBeUndefined();
    expect(reading.extraction.candidates.map(candidate => candidate.clinicalDate)).toEqual([day, day]);
  });

  it.each(['同卡重复', '换错字', '跨卡日期', '真正的检查时间', '报告时刻未证实', '中间有其它栏目', '已用不同原图',
    '模糊行', '同字另见', '页外引用', '重复来源', '只有一项已核'] as const)('%s 留待独立核对', async issue => {
    const { reading, image, receipt, targets } = fixture();
    const [a, b] = reading.extraction.candidates;
    switch (issue) {
      case '同卡重复': b!.value = a!.value; break;
      case '换错字': receipt.lines[1]!.text = '检查结论：合成所见甲午'; break;
      case '跨卡日期': a!.evidence[1]!.sourceSpanId = 'time2'; break;
      case '真正的检查时间': receipt.lines[2]!.text = receipt.lines[2]!.text.replace('报告时间', '检查时间'); break;
      case '报告时刻未证实': receipt.lines[2]!.text = receipt.lines[2]!.text.replace(':11', ':09'); break;
      case '中间有其它栏目': receipt.lines.push({ text: '中间还有一条同列说明', clarity: 'clear', bounds: [0.05, 0.63, 0.4, 0.02] }); break;
      case '已用不同原图': image.sha256 = '0'.repeat(64); break;
      case '模糊行': receipt.lines[4]!.clarity = 'uncertain'; break;
      case '同字另见': receipt.lines.push({ text: first, clarity: 'clear', bounds: [0.05, 0.95, 0.4, 0.02] }); break;
      case '页外引用': reading.sourceExcerpts[2]!.pageSourceSpanId = 'synthetic-other-page'; break;
      case '重复来源': b!.sourceBinding!.findingEvidence[0]!.sourceRole = 'duplicate_source'; break;
      case '只有一项已核': targets.delete('c_2'); break;
    }
    expect(await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt)).toBeUndefined();
  });
});


describe('已发布的两个卡片不会因旧式短结论增生', () => {
  it.each(['同卡短结论', '不同报告时刻', '其它页短结论', '缺失程序证据'] as const)('%s 的重读判断', async scenario => {
    const { reading, image, receipt, targets } = fixture();
    const proof = (await bindRepeatedRasterConclusions(reading, image, targets, async () => receipt))!;
    expect(proof).toBeDefined();
    const documentId = reading.documentId;
    const receiptIds = { threadId: 'synthetic-review-thread', turnId: 'synthetic-review-turn' };
    const manifest: SourceManifest = { id: 'synthetic-raster-manifest', sourceObjectId: 'synthetic-object',
      normalizerVersion: 'direct-original-synthetic', sha256: image.sha256, mediaType: 'image/png', originalDisplayName: '合成截图.png',
      totalUnits: 1, coveredUnitIndexes: [0], conversionWarnings: [], createdAt: '2026-10-13T00:00:00Z',
      spans: [{ id: pageId, documentId, spanKind: 'image', page: 1, blockId: null, lineStart: null, lineEnd: null,
        quote: null, readability: 'clear' }] };
    const ids = new Map<string, string>();
    for (const excerpt of proof.reading.sourceExcerpts.filter(item => proof.added.includes(item.localKey))) {
      const { role, quote, localKey } = excerpt;
      const hash = stableHash({ documentId, originalSha256: manifest.sha256, parentId: pageId, localKey, receipt: receiptIds, quote, role });
      const id = `model-original-${hash.slice(0, 40)}`;
      ids.set(localKey, id);
      manifest.spans.push({ id, documentId, spanKind: 'block', page: 1, blockId: `model-original-excerpt:${pageId}`, quote,
        lineStart: null, lineEnd: null, readability: 'clear',
        modelEvidence: { version: 1, engine: 'codex-original-reading-v1', modelId: 'synthetic-model', ...receiptIds,
          originalSha256: manifest.sha256, originalSourceObjectId: manifest.sourceObjectId, parentSourceSpanId: pageId,
          role, inputKind: 'image', clarity: 'clear' } });
    }
    const saved = proof.reading.extraction.candidates.map(item => ({ valueKind: item.value.kind, rawText: item.value.rawText!,
      evidence: item.evidence.flatMap(ref => ids.has(ref.sourceSpanId) ? [{ sourceSpanId: ids.get(ref.sourceSpanId)! }] : []) }));
    const legacy = structuredClone(reading);
    legacy.extraction.candidates.forEach((candidate, index) => {
      const result = index === 0 ? '甲乙' : second;
      candidate.value = { kind: 'qualitative', rawText: result, category: null };
      delete candidate.sourceBinding;
      candidate.clinicalDate = null;
      candidate.evidence = [{ sourceSpanId: `finding${index + 1}`, quote: null }];
      const excerpt = legacy.sourceExcerpts.find(item => item.localKey === candidate.evidence[0]!.sourceSpanId)!;
      const seconds = scenario === '不同报告时刻' && index === 0 ? '05' : String(11 + index);
      excerpt.quote = `合成报告 检查结论：${result}\n报告时间：${day} 10:20:${seconds}`;
      if (scenario === '其它页短结论' && index === 0) excerpt.pageSourceSpanId = 'other-page';
    });
    if (scenario === '缺失程序证据') manifest.spans.at(-1)!.id = 'model-generated-context-without-local-proof';
    const guarded = holdPreviouslyVerifiedRasterConclusions(legacy, manifest, pageId, saved);
    const held = guarded.extraction.candidates.filter(item => item.issues.some(issue => issue.code === 'blocking_source_binding_ambiguous'));
    expect(held.map(item => item.localKey)).toEqual(scenario === '缺失程序证据' ? [] : scenario === '同卡短结论' ? ['c_1', 'c_2'] : ['c_2']);
    expect(guarded.extraction.candidates.map(item => item.value)).toEqual(legacy.extraction.candidates.map(item => item.value));
  });
});
