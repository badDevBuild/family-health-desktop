import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import type { DirectOriginalImageMapping } from '@ingestion';
import type { RasterPageReview } from './direct-original-raster-review.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdUnprovenRecoveredRasterSites, mergeConfirmedRasterSummaries, preserveReviewedRasterApproximation,
  reconcileReviewedRasterLiterals } from './direct-original-raster-literals.js';

const pageId = 'synthetic-raster-page';
const documentId = 'synthetic-raster-document';
const day = '2026-07-16';
const opinion = '合成所见第一句。合成所见第二句。';
const directories: string[] = [];
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

function fixture() {
  const ref = (sourceSpanId: string) => ({ sourceSpanId, quote: null });
  const source = (localKey: string, role: DirectOriginalSourceExcerpt['role'], quote: string): DirectOriginalSourceExcerpt =>
    ({ localKey, pageSourceSpanId: pageId, role, quote, clarity: 'clear' });
  const description = (key: string, name: string, result: string, heading: string): ObservationCandidate =>
    ({ localKey: key, originalName: name, standardNameCandidate: null, value: { kind: 'text', rawText: opinion },
      unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null,
      clinicalDate: null, evidence: [ref(result)], sourceBinding: { headingEvidence: [ref(heading)], findingEvidence: [ref(result)] }, issues: [] });
  const approximate = description('c_approx', '合成速度', 'measurements', 'exam');
  approximate.value = { kind: 'numeric', rawText: '8cm/s', decimal: '8', comparator: 'eq' };
  approximate.unitRaw = 'cm/s';
  approximate.clinicalDate = day;
  const exact = description('c_exact', '合成指标', 'measurements', 'exam');
  exact.value = { kind: 'numeric', rawText: '0.7', decimal: '0.7', comparator: 'eq' };
  const clinical = description('c_clinical', '临床诊断', 'intake', 'intake-name');
  const final = description('c_final', '诊断意见', 'opinion', 'opinion-name');
  const recorded = [approximate, exact, clinical, final];
  const date = `检查时间${day} 10:11:12`;
  const issued = `报告时间${day} 10:20:21`;
  const reading: DirectOriginalReadingResult = {
    schemaVersion: 1, documentId, extraction: { schemaVersion: 1, documentId, coveredSourceSpanIds: [pageId],
      subject: { reportedName: null, evidence: [], confidence: 'absent' }, candidates: recorded,
      reportMetadata: { reportKind: null, title: null, organization: null, campus: null, department: null,
        reportNumber: null, examItems: [{ value: '合成项目', evidence: [ref('exam')] }], primaryClinicalTimeIndex: 0,
        times: [{ value: day, precision: 'day', role: 'examined', evidence: [ref('date')] },
          { value: day, precision: 'day', role: 'report_issued', evidence: [ref('issued')] }]
      }
    },
    pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: [
      { sourceSpanId: 'measurements', candidateKeys: ['c_approx', 'c_exact'] },
      { sourceSpanId: 'intake', candidateKeys: ['c_clinical'] }, { sourceSpanId: 'opinion', candidateKeys: ['c_final'] }
    ] }],
    sourceExcerpts: [
      source('exam', 'heading', '合成项目'), source('measurements', 'finding', '合成速度约8cm/s，指标：0.7。'),
      source('intake-name', 'heading', '临床诊断'), source('intake', 'finding', opinion),
      source('opinion-name', 'heading', '诊断意见'), source('opinion', 'finding', opinion),
      source('date', 'date', date), source('issued', 'date', issued)
    ]
  };
  const directory = mkdtempSync(join(tmpdir(), 'family-health-raster-literal-test-'));
  directories.push(directory);
  const path = join(directory, 'source.png');
  const bytes = Buffer.from('synthetic literal evidence fixture');
  writeFileSync(path, bytes);
  const image: DirectOriginalImageMapping = { inputKind: 'image', mediaType: 'image/png', page: 1, path, sourceSpanId: pageId,
    sha256: createHash('sha256').update(bytes).digest('hex'), width: 800, height: 1200 };
  const line = (text: string, top: number, x = 0.05, width = 0.4): RasterPageReview['lines'][number] =>
    ({ text, clarity: 'clear', bounds: [x, 1 - top - 0.02, width, 0.02] });
  const receipt: RasterPageReview = {
    imageSize: { width: 800, height: 1200 }, lines: [
      line(date, 0.08), line(issued, 0.12), line('临床诊断', 0.20, 0.05, 0.20),
      line('合成所见第一句。', 0.201, 0.32), line('合成所见第二句。', 0.227, 0.32),
      line('诊断意见', 0.51), line('合成所见第一句。', 0.54), line('合成所见第二句。', 0.564),
      line('独立的说明', 0.62)
    ] };
  return { reading, image, receipt, approximate, exact, clinical, final, line };
}

describe('截图原件中的近似结果和相同完整意见', () => {
  it('复核省略结构化绑定时，原结果唯一引用仍保留明示近似措辞', () => {
    const { reading, approximate, exact } = fixture();
    delete approximate.sourceBinding;
    const next = preserveReviewedRasterApproximation(reading, pageId);
    expect(next.extraction.candidates[0]!.value).toEqual({ kind: 'text', rawText: '约8cm/s' });
    expect(next.extraction.candidates[0]!.evidence[0]!.quote).toBe('约8cm/s');
    expect(next.extraction.candidates[1]).toBe(exact);
    expect(preserveReviewedRasterApproximation(reading, 'wrong-page')).toBe(reading);
  });

  it('错包装复核恢复后部位保留同页明确原文，缺字或借引其他页的候选待核', () => {
    const { reading, approximate, exact } = fixture();
    reading.sourceExcerpts[1]!.quote = '合成左侧：约8cm/s。另一处合成字样。';
    approximate.bodySite = '合成左侧';
    exact.bodySite = '合成另一部位';
    reading.sourceExcerpts.push({ localKey: 'e_other', pageSourceSpanId: 'different-page', role: 'heading',
      clarity: 'clear', quote: exact.bodySite });
    exact.sourceBinding!.headingEvidence = [{ sourceSpanId: 'e_other', quote: null }];
    const held = holdUnprovenRecoveredRasterSites(reading, pageId);
    expect(held.extraction.candidates[0]).toBe(approximate);
    expect(held.extraction.candidates[1]).toMatchObject({ value: exact.value, bodySite: exact.bodySite,
      clinicalDate: exact.clinicalDate, issues: [{ code: 'blocking_source_unclear' }] });
    expect(held.sourceExcerpts).toBe(reading.sourceExcerpts);
    expect(holdUnprovenRecoveredRasterSites(held, pageId)).toBe(held);
  });

  it('同页两次读取的完整项目和数值一致时保留数值，去掉原行没有的扩写部位', () => {
    const { reading, exact } = fixture();
    reading.sourceExcerpts[1]!.quote = '合成速度约8cm/s，合成指标：0.7。';
    const prior = structuredClone(reading);
    exact.bodySite = '没有在本栏印出的部位';
    const result = holdUnprovenRecoveredRasterSites(reading, pageId, prior).extraction.candidates[1]!;
    expect(result).toEqual({ ...exact, bodySite: null });
    const anotherPage = structuredClone(prior);
    anotherPage.sourceExcerpts[1]!.pageSourceSpanId = 'other-page';
    exact.bodySite = '另一处有证部位';
    reading.sourceExcerpts[1]!.quote += ' 另一处有证部位。';
    exact.sourceBinding!.findingEvidence[0]!.quote = '合成指标：0.7。';
    for (const previous of [undefined, prior, anotherPage]) {
      expect(holdUnprovenRecoveredRasterSites(reading, pageId, previous).extraction.candidates[1]!.issues)
        .toEqual([expect.objectContaining({ code: 'blocking_source_unclear' })]);
    }
  });

  it('两次复核确认同一页两份完整意见，保留双出处及各时间角色', () => {
    const { reading, clinical, final } = fixture();
    const metadata = reading.extraction.reportMetadata!;
    metadata.primaryClinicalTimeIndex = null;
    const initial = structuredClone(reading);
    const merged = mergeConfirmedRasterSummaries(initial, reading, pageId);
    expect(merged.extraction.reportMetadata).toBe(metadata);
    expect(merged.extraction.candidates.map(candidate => candidate.localKey)).not.toContain(clinical.localKey);
    expect(merged.extraction.candidates.find(candidate => candidate.localKey === final.localKey)?.evidence)
      .toContainEqual({ sourceRole: 'duplicate_source', duplicateBasis: 'report_structure', sourceSpanId: 'intake', quote: null });
    expect(merged.pageReadings[0]!.resultInventory).toContainEqual({ sourceSpanId: 'intake', candidateKeys: [],
      classification: expect.objectContaining({ disposition: 'duplicate_summary', duplicateSourceSpanId: 'opinion' }) });
    reading.sourceExcerpts.find(source => source.localKey === 'intake')!.quote += '另有一句。';
    expect(mergeConfirmedRasterSummaries(initial, reading, pageId)).toBe(reading);
    const otherDateRole = structuredClone(initial);
    otherDateRole.extraction.reportMetadata!.times[0]!.role = 'sampled';
    expect(mergeConfirmedRasterSummaries(initial, otherDateRole, pageId)).toBe(otherDateRole);
  });

  it('保留近似原字与单位，后一个数值继续用独立的精确值，意见保留两处出处', async () => {
    const { reading, image, receipt, exact } = fixture();
    const recognize = vi.fn(async () => receipt);
    const { reading: next } = await reconcileReviewedRasterLiterals(reading, image, recognize);
    expect(recognize).toHaveBeenCalledExactlyOnceWith(image, ['c_clinical', 'c_final'], 'literals', {
      sections: ['临床诊断', '诊断意见'], timeRoles: ['检查日期或检查时间', '报告日期或报告时间']
    });
    expect(next.extraction.candidates.map(c => c.localKey)).toEqual(['c_approx', 'c_exact', 'c_final']);
    expect(next.extraction.candidates[0]).toMatchObject({ value: { kind: 'text', rawText: '约8cm/s' },
      unitRaw: 'cm/s', clinicalDate: day, sourceBinding: { findingEvidence: [{ sourceSpanId: 'measurements', quote: '约8cm/s' }] } });
    expect(next.extraction.candidates[1]).toBe(exact);
    expect(next.extraction.candidates[2]!.evidence).toContainEqual({
      sourceSpanId: 'intake', quote: null, sourceRole: 'duplicate_source', duplicateBasis: 'report_structure'
    });
    expect(next.pageReadings[0]!.resultInventory![1]!.classification)
      .toMatchObject({ disposition: 'duplicate_summary', duplicateSourceSpanId: 'opinion' });
    expect(next.sourceExcerpts).toBe(reading.sourceExcerpts);
  });

  it.each(['不同部位', '不同日期', '两个检查时刻', '意见正文不完备', '同名栏目多处', '跨页引文', '识别器不可用'] as const)(
    '保留独立记录或原待核结论 (%s)', async scenario => {
      const { reading, image, receipt, clinical, line } = fixture();
      switch (scenario) {
        case '不同部位': clinical.bodySite = '合成另一部位'; break;
        case '不同日期': clinical.clinicalDate = '2026-07-17'; break;
        case '两个检查时刻': receipt.lines.push(line('检查时间2026-07-14', 0.67)); break;
        case '意见正文不完备': receipt.lines[8] = line('同段还有一句', 0.589); break;
        case '同名栏目多处': receipt.lines.push(line('临床诊断', 0.73)); break;
        case '跨页引文': reading.sourceExcerpts.find(item => item.localKey === 'intake')!.pageSourceSpanId = 'different-page'; break;
      }
      const { reading: next } = await reconcileReviewedRasterLiterals(reading, image, async () => {
        if (scenario === '识别器不可用') return undefined;
        return receipt;
      });
      expect(next.extraction.candidates).toHaveLength(4);
      expect(next.extraction.candidates[0]!.value).toEqual({ kind: 'text', rawText: '约8cm/s' });
      expect(next.pageReadings[0]!.resultInventory?.some(item => item.classification)).toBe(false);
    });

  it('近似表达同样数值有两个位置时保持待核', async () => {
    const { reading, image, receipt } = fixture();
    reading.sourceExcerpts[1]!.quote = '前一项目8cm/s，当前项目约8cm/s，指标：0.7。';
    const { reading: next } = await reconcileReviewedRasterLiterals(reading, image, async () => receipt);
    expect(next.extraction.candidates[0]).toMatchObject({ value: { kind: 'numeric', rawText: '8cm/s' },
      issues: [{ code: 'blocking_source_unclear' }] });
    expect(next.extraction.candidates[1]!.value).toMatchObject({ kind: 'numeric', rawText: '0.7' });
  });

  it.each(['单行证实', '另一行同值', '识别缺单位', '数值不一致', '其他单位'] as const)(
    '从数值原字恢复未分列的单位及近似符号 (%s)', async scenario => {
      const { reading, image, receipt, approximate, line } = fixture();
      approximate.unitRaw = scenario === '其他单位' ? 'm/s' : null;
      if (scenario === '数值不一致') approximate.value = { ...approximate.value, kind: 'numeric',
        rawText: '8cm/s', comparator: 'eq', decimal: '9' };
      receipt.lines.push(line(scenario === '识别缺单位' ? '合成速度约8。' : '合成速度约8cm/s，合成指标：0.7。', 0.39));
      if (scenario === '另一行同值') receipt.lines.push(line('另行约8cm/s。', 0.44));
      const { reading: next } = await reconcileReviewedRasterLiterals(reading, image, async () => receipt);
      const preserved = next.extraction.candidates.find(candidate => candidate.localKey === approximate.localKey);
      if (scenario === '单行证实') expect(preserved).toMatchObject({ unitRaw: 'cm/s',
        value: { kind: 'text', rawText: '约8cm/s' }, clinicalDate: day,
        sourceBinding: { findingEvidence: [{ sourceSpanId: 'measurements', quote: '约8cm/s' }] } });
      else expect(preserved).toBe(approximate);
    }
  );

  it.each(['完整一致', '字框较紧但同栏连续', '另一栏正文不一致', '同名栏目有两处', '日期角色冲突', '截短段落属其他页'] as const)(
    '同一原图的两处独立完整意见补证，错栏文本留待核 (%s)', async scenario => {
      const { reading, image, receipt, clinical, final, line } = fixture();
      reading.extraction.candidates = reading.extraction.candidates.filter(candidate => candidate !== clinical && candidate !== final);
      reading.pageReadings[0]!.resultInventory!.splice(1);
      reading.sourceExcerpts = reading.sourceExcerpts.filter(source => source.localKey !== 'opinion');
      const prefix = reading.sourceExcerpts.find(source => source.localKey === 'intake')!;
      prefix.quote = '合成所见第一句。';
      const wrong: ObservationCandidate = { ...final, originalName: '其他栏描述',
        value: { kind: 'text', rawText: prefix.quote }, evidence: [{ sourceSpanId: 'measurements', quote: null }],
        sourceBinding: { headingEvidence: [{ sourceSpanId: 'exam', quote: null }],
          findingEvidence: [{ sourceSpanId: 'measurements', quote: null }] } };
      reading.extraction.candidates.push(wrong);
      reading.pageReadings[0]!.resultInventory![0]!.candidateKeys.push(wrong.localKey);
      if (scenario === '字框较紧但同栏连续') {
        receipt.lines[4] = line('合成所见第二句。', 0.241, 0.32);
        receipt.lines[6] = line('合成所见第一句。', 0.55);
        receipt.lines[7] = line('合成所见第二句。', 0.59);
        receipt.lines[8] = line('独立的说明', 0.66);
      }
      if (scenario === '另一栏正文不一致') receipt.lines[7] = line('其他不同短句。', 0.564);
      if (scenario === '同名栏目有两处') receipt.lines.push(line('诊断意见', 0.72));
      if (scenario === '日期角色冲突') receipt.lines[1] = line('报告时间2026-07-17 10:20:21', 0.12);
      if (scenario === '截短段落属其他页') prefix.pageSourceSpanId = 'another-page';
      const result = await reconcileReviewedRasterLiterals(reading, image, async () => receipt);
      const recovered = result.reading.extraction.candidates.find(candidate => candidate.originalName === '诊断意见');
      if (scenario === '完整一致' || scenario === '字框较紧但同栏连续') {
        expect(recovered?.value).toEqual({ kind: 'text', rawText: '合成所见第一句。\n合成所见第二句。' });
        expect(recovered?.clinicalDate).toBeNull();
        expect(recovered?.evidence).toContainEqual(expect.objectContaining({ sourceRole: 'duplicate_source' }));
        expect(result.newSourceOrigin?.anchorKey).toBe(prefix.localKey);
        expect(result.reading.sourceExcerpts.find(source => source.localKey === prefix.localKey)).toMatchObject({
          role: 'context', quote: prefix.quote
        });
        expect(result.reading.extraction.reportMetadata?.times.map(time => time.value)).toEqual([day, day]);
        expect(new Set(result.reading.extraction.reportMetadata?.times.flatMap(time => time.evidence.map(ref => ref.sourceSpanId))).size).toBe(2);
      } else {
        expect(recovered).toBeUndefined();
        expect(result.newSourceOrigin).toBeUndefined();
      }
      const held = result.reading.extraction.candidates.find(candidate => candidate.localKey === wrong.localKey);
      expect(held?.issues.some(issue => issue.code === 'blocking_source_unclear')).toBe(scenario !== '截短段落属其他页');
    }
  );
});
