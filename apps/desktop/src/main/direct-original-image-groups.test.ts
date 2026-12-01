import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import { bindReviewedImageLiterals, mergeImageReadingGroups } from './direct-original-image-groups.js';

function singleImageTable(): DirectOriginalReadingResult {
  const ref = { sourceSpanId: 'row', quote: null, sourceRole: 'primary' as const };
  const candidate: ObservationCandidate = {
    localKey: 'candidate', originalName: '合成项目', standardNameCandidate: null,
    value: { kind: 'numeric', rawText: '<0.20', decimal: '0.20', comparator: 'lt' },
    unitRaw: 'U/L', referenceRangeRaw: '(≤1.00)', reportedAbnormalFlag: null,
    bodySite: null, method: null, specimen: null, clinicalDate: null, issues: [], evidence: [ref],
    sourceBinding: { headingEvidence: [ref], findingEvidence: [ref] }
  };
  return {
    schemaVersion: 1, documentId: 'doc', pageReadings: [{ sourceSpanId: 'page', status: 'read',
      resultInventory: [{ sourceSpanId: 'row', candidateKeys: [candidate.localKey] }] }],
    sourceExcerpts: [{ localKey: 'row', pageSourceSpanId: 'page', role: 'finding', clarity: 'clear',
      quote: '检测指标 结果 参考值\n合成项目 <0.20 (U/L) (≤1.00)' }],
    extraction: { schemaVersion: 1, documentId: 'doc', subject: { reportedName: null, confidence: 'absent', evidence: [] },
      coveredSourceSpanIds: ['page'], candidates: [candidate] }
  };
}

function cardInventory(): DirectOriginalReadingResult {
  const reading = singleImageTable();
  const candidate = reading.extraction.candidates[0]!;
  const finding = reading.sourceExcerpts[0]!;
  finding.quote = '结果 <0.20 U/L';
  const heading = { ...finding, localKey: 'heading', role: 'heading' as const, quote: candidate.originalName };
  reading.sourceExcerpts.push(heading);
  candidate.sourceBinding!.headingEvidence = [{ sourceSpanId: heading.localKey, quote: heading.quote, sourceRole: 'primary' }];
  candidate.sourceBinding!.findingEvidence = [{ ...candidate.evidence[0]!, quote: finding.quote }];
  reading.pageReadings[0]!.resultInventory!.unshift({ sourceSpanId: heading.localKey, candidateKeys: [candidate.localKey] });
  return reading;
}

describe('原图中的单行栏目和结果', () => {
  it.each(['原句', '缺少本行复核', '不同栏目', '否定词被截去', '原稿同名两行', '跨行',
    '未做', '遮挡', '同时盘点另一项'])('只在两次原件回执和归属均完整时分开引用（%s）', scenario => {
    const initial = singleImageTable();
    const candidate = initial.extraction.candidates[0]!;
    const row = initial.sourceExcerpts[0]!;
    candidate.originalName = 'Port B';
    candidate.value = { kind: 'qualitative', rawText: '未见充血', category: 'normal' };
    candidate.unitRaw = null;
    candidate.referenceRangeRaw = null;
    if (scenario === '未做') candidate.value.rawText = '未检';
    row.quote = 'Port B ： ' + candidate.value.rawText;
    if (scenario === '原稿同名两行') initial.sourceExcerpts.push({ ...row, localKey: 'second', quote: 'Port B: 已见充血' });
    if (scenario === '跨行') row.quote = 'Port B：\n未见充血';
    if (scenario === '遮挡') row.clarity = 'uncertain';
    if (scenario === '同时盘点另一项') initial.pageReadings[0]!.resultInventory![0]!.candidateKeys.push('second');
    const reviewed = structuredClone(initial);
    if (scenario === '不同栏目') reviewed.extraction.candidates[0]!.originalName = 'Port A';
    if (scenario === '否定词被截去') reviewed.extraction.candidates[0]!.value.rawText = '充血';
    const result = bindReviewedImageLiterals(initial, reviewed,
      new Set(scenario === '缺少本行复核' ? ['candidate'] : ['candidate', 'row']));
    if (scenario !== '原句') {
      expect(result.extraction.candidates[0]).toEqual(reviewed.extraction.candidates[0]);
      return;
    }
    const saved = result.extraction.candidates[0]!;
    expect(saved.sourceBinding?.headingEvidence[0]?.quote).toBe('Port B');
    expect(saved.sourceBinding?.findingEvidence[0]?.quote).toBe('未见充血');
    expect(saved.evidence).toEqual(candidate.evidence);
    expect(saved.value).toEqual(candidate.value);
  });
});

describe('图像复核后的纯标题盘点', () => {
  it.each(['同页唯一', '两处结果', '另一页', '两次读数不一致', '未定位的参考值'] as const)('单项卡片的标题盘点与实际结果对齐（%s）', scenario => {
    const initial = cardInventory();
    const candidate = initial.extraction.candidates[0]!;
    delete candidate.sourceBinding;
    candidate.value.rawText = '<0.20 (U/L)';
    if (scenario !== '未定位的参考值') candidate.referenceRangeRaw = null;
    initial.sourceExcerpts[0]!.quote = candidate.value.rawText;
    initial.pageReadings[0]!.resultInventory!.pop();
    if (scenario === '两处结果') initial.sourceExcerpts.push({ ...initial.sourceExcerpts[0]!, localKey: 'another' });
    if (scenario === '另一页') initial.sourceExcerpts[0]!.pageSourceSpanId = 'previous-page';
    const reviewed = structuredClone(initial);
    if (scenario === '两次读数不一致') reviewed.extraction.candidates[0]!.value.rawText = '0.25 (U/L)';
    const result = bindReviewedImageLiterals(initial, reviewed);
    if (scenario !== '同页唯一') { expect(result).toBe(reviewed); return; }
    expect(result.pageReadings[0]!.resultInventory).toEqual([{ sourceSpanId: 'row', candidateKeys: ['candidate'] }]);
    expect(result.extraction.candidates[0]!.sourceBinding?.headingEvidence[0]?.quote).toBe(candidate.originalName);
    expect(result.extraction.candidates[0]!.value).toEqual(candidate.value);
  });

  it.each(['唯一整行', '重复原句', '引用少一字', '旁行项目', '参考栏含同值', '错单位'] as const)('按原盘点与完整同行引文绑定结果（%s）', scenario => {
    const initial = singleImageTable();
    const candidate = initial.extraction.candidates[0]!;
    const row = initial.sourceExcerpts[0]!;
    row.quote = scenario === '旁行项目' ? '邻行项目 <0.20 (U/L) (≤1.00)' : '合成项目 <0.20 (U/L) (≤1.00)';
    if (scenario === '参考栏含同值') row.quote = '合成项目 0.35 (U/L) (<0.20)';
    if (scenario === '错单位') row.quote = row.quote.replace('U/L', 'IU/L');
    const header = { ...row, localKey: 'header', role: 'heading' as const, quote: '项目 结果 参考值' };
    initial.sourceExcerpts.push(header);
    if (scenario === '重复原句') initial.sourceExcerpts.push({ ...row, localKey: 'other' });
    const wrong = { sourceSpanId: 'header', quote: scenario === '引用少一字' ? row.quote.slice(1) : row.quote };
    candidate.evidence = [wrong];
    candidate.sourceBinding = { headingEvidence: [{ sourceSpanId: 'header', quote: header.quote }], findingEvidence: [wrong] };
    const reviewed = structuredClone(initial);
    const result = bindReviewedImageLiterals(initial, reviewed);
    if (scenario !== '唯一整行') { expect(result).toBe(reviewed); return; }
    expect(result.extraction.candidates[0]!.sourceBinding).toEqual({
      headingEvidence: candidate.sourceBinding.headingEvidence, findingEvidence: [{ sourceSpanId: 'row', quote: row.quote }]
    });
    expect(result.extraction.candidates[0]!.evidence).toEqual([{ sourceSpanId: 'row', quote: row.quote }]);
  });

  it('两次读图中的同页标题和结果一致时只保留结果的盘点项', () => {
    const initial = cardInventory();
    const reviewed = structuredClone(initial);
    const candidate = reviewed.extraction.candidates[0]!;
    candidate.sourceBinding!.headingEvidence[0]!.quote = null;
    candidate.sourceBinding!.findingEvidence[0]!.quote = null;
    const bound = bindReviewedImageLiterals(initial, reviewed);
    expect(bound.pageReadings[0]?.resultInventory).toEqual([{ sourceSpanId: 'row', candidateKeys: ['candidate'] }]);
    expect(bound.sourceExcerpts).toBe(reviewed.sourceExcerpts);
    expect(bound.extraction).toBe(reviewed.extraction);
    expect(initial.pageReadings[0]?.resultInventory).toHaveLength(2);
    expect(reviewed.pageReadings[0]?.resultInventory).toHaveLength(2);
  });

  it.each(['重复数值', '结果指向另一候选', '结果位于另一页', '只有标题', '复核原句变化', '忽略了印刷比较符'] as const)(
    '保留待核盘点 %s', reason => {
      const initial = cardInventory();
      const reviewed = structuredClone(initial);
      const candidate = reviewed.extraction.candidates[0]!;
      const page = reviewed.pageReadings[0]!;
      const finding = reviewed.sourceExcerpts[0]!;
      if (reason === '重复数值') reviewed.extraction.candidates.push({
        ...candidate, localKey: 'other', value: { kind: 'numeric', rawText: '0.2', decimal: '0.2', comparator: 'eq' }
      });
      if (reason === '结果指向另一候选') page.resultInventory![1]!.candidateKeys = ['other'];
      if (reason === '结果位于另一页') finding.pageSourceSpanId = 'other';
      if (reason === '只有标题') page.resultInventory!.pop();
      if (reason === '复核原句变化') {
        finding.quote = '读数 <0.20 U/L';
        candidate.sourceBinding!.findingEvidence[0]!.quote = finding.quote;
      }
      if (reason === '忽略了印刷比较符') for (const reading of [initial, reviewed]) {
        reading.extraction.candidates[0]!.value = { kind: 'numeric', rawText: '0.20', decimal: '0.20', comparator: 'eq' };
      }
      expect(bindReviewedImageLiterals(initial, reviewed)).toBe(reviewed);
    });
});

describe('同一图像摘录的表格项目和结果引用', () => {
  it('关系明确的单行原表分别引用项目与带单位的结果', () => {
    const reading = singleImageTable();
    const result = bindReviewedImageLiterals(reading, structuredClone(reading));
    expect(result.extraction.candidates[0]).toEqual({ ...reading.extraction.candidates[0],
      sourceBinding: {
        headingEvidence: [{ sourceSpanId: 'row', sourceRole: 'primary', quote: '合成项目' }],
        findingEvidence: [{ sourceSpanId: 'row', sourceRole: 'primary', quote: '<0.20 (U/L)' }]
      } });
    expect(result.sourceExcerpts).toEqual(reading.sourceExcerpts);
    expect(result.pageReadings).toEqual(reading.pageReadings);
  });

  it.each(['顺序漂移', '多行原表', '参考限定词冲突', '复核更改日期', '来源不清'] as const)('保留未确认绑定 %s', problem => {
    const reading = singleImageTable();
    const source = reading.sourceExcerpts[0]!;
    if (problem === '顺序漂移') source.quote = source.quote.replace('结果 参考值', '参考值 结果');
    if (problem === '多行原表') source.quote += '\n另一项目 <0.20 (U/L) (≤1.00)';
    if (problem === '参考限定词冲突') source.quote = source.quote.replace('≤', '<');
    if (problem === '来源不清') source.clarity = 'uncertain';
    const reviewed = structuredClone(reading);
    if (problem === '复核更改日期') reviewed.extraction.candidates[0]!.clinicalDate = '2026-01-23';
    expect(bindReviewedImageLiterals(reading, reviewed)).toBe(reviewed);
  });
});

describe('两次复核一致的字面表示', () => {
  it('参考值方向误带入同一个数值时，仅按同页完整原句复原等值', () => {
    const before = singleImageTable();
    const original = before.extraction.candidates[0]!;
    const source = before.sourceExcerpts[0]!;
    source.quote = '合成结果 12.4% (3h2min)';
    original.value = { kind: 'numeric', rawText: '12.4%', decimal: '12.4', comparator: 'eq' };
    original.unitRaw = '%';
    original.referenceRangeRaw = '>10%';
    original.sourceBinding!.findingEvidence[0]!.quote = source.quote;
    const after = structuredClone(before);
    const candidate = after.extraction.candidates[0]!;
    candidate.value = { ...original.value, comparator: 'gte' };
    candidate.sourceBinding!.findingEvidence[0]!.quote = null;
    expect(bindReviewedImageLiterals(before, after).extraction.candidates[0])
      .toEqual({ ...candidate, value: original.value });
    for (const text of ['合成结果 ≥12.4% (3h2min)', '合成结果 约12.4%', '合成结果 12.4%–18%']) {
      before.sourceExcerpts[0]!.quote = after.sourceExcerpts[0]!.quote = text;
      original.sourceBinding!.findingEvidence[0]!.quote = text;
      expect(bindReviewedImageLiterals(before, after)).toBe(after);
    }
  });

  it('只恢复原结论标签后的排版空白，保留正文和现有来源', () => {
    const before = singleImageTable();
    const candidate = before.extraction.candidates[0]!;
    candidate.value = { kind: 'text', rawText: '合成原句 未见乙' };
    before.sourceExcerpts[0]!.quote = '检查结论： 合成原句 未见乙';
    candidate.sourceBinding!.findingEvidence[0]!.quote = '检查结论：合成原句 未见乙';
    const after = structuredClone(before);
    const corrected = bindReviewedImageLiterals(before, after).extraction.candidates[0]!;
    expect(corrected.value).toEqual(candidate.value);
    expect(corrected.evidence[0]!.quote).toBe(before.sourceExcerpts[0]!.quote);
    expect(corrected.sourceBinding!.findingEvidence[0]!.quote).toBe(before.sourceExcerpts[0]!.quote);
    after.sourceExcerpts[0]!.quote = before.sourceExcerpts[0]!.quote = '检查结论： 合成原句 见乙';
    expect(bindReviewedImageLiterals(before, after)).toBe(after);
  });
});

it('行段缺少可用复核时保留候选和原清单，候选只出现在待核集合', () => {
  const reading = singleImageTable();
  reading.pageReadings[0]!.status = 'partial';
  const receipt = { threadId: 'synthetic-thread', turnId: 'synthetic-initial-turn' };
  const merged = mergeImageReadingGroups(reading.documentId, [{ reading, pages: ['page'], receipt,
    excerptReceipts: { row: receipt }, unreviewedCandidateKeys: ['candidate'] }], []);
  const candidateKey = merged.reading.extraction.candidates[0]!.localKey;
  expect(merged.reading.pageReadings[0]).toMatchObject({
    status: 'partial', resultInventory: [{ candidateKeys: [candidateKey] }]
  });
  expect(merged.unreviewedCandidateKeys).toEqual(new Set([candidateKey]));
  expect(merged.nativeVerifiedCandidateKeys.size).toBe(0);
  expect(merged.reviews).toEqual([]);
});
