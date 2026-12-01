import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import { preserveReportMonitoringWindow, removePdfMonitoringEndpointTimes, restoreCgmMonitoringPeriod,
  restoreReviewedMonitoringPeriod } from './direct-original-cgm-context.js';

const documentId = 'synthetic-cgm-document';
const page = 'synthetic-page';
const dateKey = 'date-header';
const title = '动态葡萄糖评估报告';
const interval = '监测时间：2040/05/01 - 2040/05/07';
const issued = '报告生成时间：2040/05/08';

function readings() {
  const rows: [string, string, string, string][] = [
    ['预估糖化血红蛋白 eHbA1c', '预估糖化血红蛋白 4.20%', '4.20', '%'],
    ['平均葡萄糖值 MG', '平均葡萄糖值 5.70 mmol/L', '5.70', 'mmol/L'],
    ['葡萄糖标准差 SD', '葡萄糖标准差 1.60 mmol/L', '1.60', 'mmol/L'],
    ['葡萄糖目标范围内时间(TIR) - 高', '高8.0% (1h55min)', '8.0', '%'],
    ['葡萄糖目标范围内时间(TIR) - 正常', '正常90.0% (21h36min)', '90.0', '%'],
    ['葡萄糖目标范围内时间(TIR) - 低', '低2.0% (29min)', '2.0', '%']
  ];
  const sourceExcerpts: DirectOriginalSourceExcerpt[] = [{
    localKey: dateKey, pageSourceSpanId: page, clarity: 'clear', role: 'date', quote: interval + ' ' + issued
  }];
  const candidates: ObservationCandidate[] = rows.map(([name, quote, decimal, unit], index) => {
    const sourceSpanId = 'finding-' + index;
    sourceExcerpts.push({ localKey: sourceSpanId, pageSourceSpanId: page, clarity: 'clear', role: 'finding', quote });
    const evidence = [{ sourceSpanId, quote: null }];
    return {
      localKey: 'candidate-' + index, originalName: name, standardNameCandidate: null,
      value: { kind: 'numeric', rawText: decimal + (unit === '%' ? '%' : ' ' + unit), decimal, comparator: 'eq' },
      unitRaw: unit, referenceRangeRaw: null, reportedAbnormalFlag: null, method: null,
      specimen: null, bodySite: null, clinicalDate: null, issues: [], evidence,
      clinicalContext: { version: 1, status: 'complete', conditions: [{ sourceSpanId: dateKey, quote: interval }] },
      sourceBinding: { headingEvidence: [], findingEvidence: evidence }
    };
  });
  const first: DirectOriginalReadingResult = {
    documentId, schemaVersion: 1, sourceExcerpts,
    pageReadings: [{ sourceSpanId: page, status: 'read', pageRole: 'results',
      resultInventory: candidates.map(candidate => ({ sourceSpanId: candidate.evidence[0]!.sourceSpanId,
        candidateKeys: [candidate.localKey] })) }],
    extraction: { documentId, schemaVersion: 1, coveredSourceSpanIds: [page],
      subject: { reportedName: null, confidence: 'absent', evidence: [] }, candidates,
      reportMetadata: { reportKind: null, title: null, organization: null, campus: null,
        department: null, reportNumber: null, examItems: [], primaryClinicalTimeIndex: null,
        times: [
          { value: '2040/05/01', role: 'sampled', precision: 'day', evidence: [{ sourceSpanId: dateKey, quote: interval }] },
          { value: '2040/05/08', role: 'report_issued', precision: 'day', evidence: [{ sourceSpanId: dateKey, quote: issued }] }
        ] }
    }
  };
  const reviewed = structuredClone(first);
  for (const candidate of reviewed.extraction.candidates) {
    candidate.clinicalContext = null;
    delete candidate.sourceBinding;
  }
  const native = [title, interval.replace(' - ', ' \u0001 - \u0001 ') + ' ' + issued.replace('生', ' ⽣ '),
    ...rows.map(row => row[1].replace('血红蛋白', '⾎ 红蛋 ⽩'))].join('\n');
  return { first, reviewed, native, pages: new Map([[page, native]]) };
}

describe('完整复核保留原印时段并识别独立的真实日期', () => {
  function retainedWindow() {
    const { first } = readings();
    first.sourceExcerpts[0]!.quote = interval;
    first.sourceExcerpts.push({ localKey: 'issued-date', pageSourceSpanId: page, quote: issued, role: 'date', clarity: 'clear' },
      { localKey: 'note', pageSourceSpanId: page, quote: '合成备注', role: 'context', clarity: 'clear' });
    const metadata = first.extraction.reportMetadata!;
    metadata.primaryClinicalTimeIndex = 0;
    metadata.times[1]!.evidence = [{ sourceSpanId: 'issued-date', quote: issued }];
    for (const candidate of first.extraction.candidates) {
      candidate.clinicalContext = { version: 1, status: 'complete', conditions: [{ sourceSpanId: 'note', quote: '合成备注' }] };
    }
    return { first, reviewed: structuredClone(first) };
  }

  it('从同一完整区间撤掉错误采样点，向每个独立结果保留原区间及已有条件', () => {
    const { first, reviewed } = retainedWindow();
    const result = preserveReportMonitoringWindow(reviewed, first);
    expect(result.extraction.reportMetadata).toMatchObject({ primaryClinicalTimeIndex: null,
      times: [expect.objectContaining({ role: 'report_issued' })] });
    for (const [index, candidate] of result.extraction.candidates.entries()) {
      expect(candidate.clinicalContext?.conditions.map(ref => ref.sourceSpanId)).toEqual(['note', dateKey]);
      expect(candidate.value).toEqual(first.extraction.candidates[index]!.value);
      expect(candidate.clinicalDate).toBeNull();
    }
  });

  it('保留与时段首日相同、但原印另有采样标签的点日期', () => {
    const { first, reviewed } = retainedWindow();
    const printed = '采样日期：2040/05/01';
    for (const reading of [first, reviewed]) {
      reading.sourceExcerpts.push({ localKey: 'real-day', pageSourceSpanId: page, quote: printed, role: 'date', clarity: 'clear' });
      reading.extraction.reportMetadata!.times.push({ value: '2040/05/01', precision: 'day', role: 'sampled',
        evidence: [{ sourceSpanId: 'real-day', quote: printed }] });
    }
    const result = preserveReportMonitoringWindow(reviewed, first);
    expect(result.extraction.reportMetadata!.times.map(time => time.evidence[0]?.sourceSpanId)).toEqual(['issued-date', 'real-day']);
    expect(result.extraction.candidates).toEqual(reviewed.extraction.candidates);
  });

  it('完整摘录和同页说明均一致时，兼容逐字引用与整段引用的等价形状', () => {
    const { first, reviewed } = retainedWindow();
    const note = { localKey: 'report-note', role: 'context' as const, clarity: 'clear' as const,
      pageSourceSpanId: page, quote: '原表说明：读数以印刷值为准。' };
    for (const reading of [first, reviewed]) {
      reading.sourceExcerpts.push(note);
      for (const candidate of reading.extraction.candidates) {
        candidate.clinicalContext = { version: 1, status: 'complete', conditions: [{ sourceSpanId: note.localKey, quote: note.quote }] };
      }
    }
    for (const candidate of first.extraction.candidates) {
      const ref = candidate.sourceBinding!.findingEvidence[0]!;
      ref.quote = first.sourceExcerpts.find(source => source.localKey === ref.sourceSpanId)!.quote;
    }
    const result = preserveReportMonitoringWindow(reviewed, first);
    expect(result.extraction.candidates.every(candidate => candidate.clinicalContext?.conditions.length === 2)).toBe(true);
    const changed = structuredClone(reviewed);
    changed.sourceExcerpts.find(source => source.localKey === note.localKey)!.quote = '另一栏的说明。';
    expect(preserveReportMonitoringWindow(changed, first).extraction.candidates).toBe(changed.extraction.candidates);
  });

  it.each(['时段冲突', '结果冲突', '出处跨页'] as const)('%s时不向结果补填区间', scenario => {
    const { first, reviewed } = retainedWindow();
    if (scenario === '时段冲突') first.sourceExcerpts[0]!.quote = interval.replace('05/07', '05/06');
    if (scenario === '结果冲突') reviewed.extraction.candidates[0]!.originalName = '其他项目';
    if (scenario === '出处跨页') reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'other-page';
    expect(preserveReportMonitoringWindow(reviewed, first).extraction.candidates).toEqual(reviewed.extraction.candidates);
  });
});

describe('两份一致回执的监测区间和单独采样日', () => {
  it('不同项目和数量可恢复印刷区间，保留独立标签指向同一端点的真实采样日期', () => {
    const { first, reviewed } = readings();
    const printedPoint = '采集日期：2040/05/07';
    for (const reading of [first, reviewed]) {
      const [a, b] = reading.extraction.candidates;
      reading.extraction.candidates = [a!, b!];
      reading.pageReadings[0]!.resultInventory = reading.pageReadings[0]!.resultInventory!.slice(0, 2);
      reading.sourceExcerpts = reading.sourceExcerpts.slice(0, 3);
      [a!.originalName, b!.originalName] = ['合成监测项目甲', '合成监测项目乙'];
      reading.sourceExcerpts[1]!.quote = `合成监测项目甲 ${a!.value.rawText}`;
      reading.sourceExcerpts[2]!.quote = `合成监测项目乙 ${b!.value.rawText}`;
      reading.sourceExcerpts.push({ localKey: 'separate-point', pageSourceSpanId: page, clarity: 'clear', role: 'date', quote: printedPoint });
      const actualPoint = { sourceSpanId: 'separate-point', quote: printedPoint };
      const metadata = reading.extraction.reportMetadata!;
      metadata.times.push({ value: '2040-05-07', role: 'sampled', precision: 'day', evidence: [actualPoint] });
      metadata.primaryClinicalTimeIndex = 2;
      a!.clinicalDate = '2040-05-07';
      a!.evidence = [...a!.evidence, actualPoint];
    }
    const restored = restoreReviewedMonitoringPeriod(reviewed, first);
    expect(restored.extraction.candidates.map(c => c.clinicalDate)).toEqual(['2040-05-07', null]);
    expect(restored.extraction.candidates.map(c => c.clinicalContext?.conditions[0]?.quote)).toEqual([interval, interval]);
    expect(restored.extraction.reportMetadata?.times.map(time => time.role)).toEqual(['report_issued', 'sampled']);
    expect(restored.extraction.reportMetadata?.primaryClinicalTimeIndex).toBe(1);
    expect(restored.sourceExcerpts).toEqual(reviewed.sourceExcerpts);
  });

  it.each(['端点冒充采样日', '签发日冒充采样日', '错改签发日', '改换区间'] as const)('%s 保留原候选并标待核', problem => {
    const { first, reviewed } = readings();
    const candidate = reviewed.extraction.candidates[0]!;
    if (problem === '端点冒充采样日') candidate.clinicalDate = '2040-05-07';
    if (problem === '签发日冒充采样日') candidate.clinicalDate = '2040-05-08';
    if (problem === '错改签发日') reviewed.extraction.reportMetadata!.times[1]!.value = '2040-05-09';
    if (problem === '改换区间') candidate.clinicalContext = { version: 1, status: 'complete',
      conditions: [{ sourceSpanId: dateKey, quote: '监测时间：2040/05/01 - 2040/05/08' }] };
    const restored = restoreReviewedMonitoringPeriod(reviewed, first);
    const after = restored.extraction.candidates[0];
    expect(after).toMatchObject({ value: candidate.value, clinicalDate: candidate.clinicalDate,
      issues: [{ code: 'blocking_source_unclear' }] });
    expect(restored.extraction.reportMetadata).toBe(reviewed.extraction.reportMetadata);
  });

  it('不同来源或不同值不构成两次同源复核', () => {
    const wrongPage = readings();
    wrongPage.reviewed.sourceExcerpts[1]!.pageSourceSpanId = 'different-page';
    expect(restoreReviewedMonitoringPeriod(wrongPage.reviewed, wrongPage.first)).toBe(wrongPage.reviewed);
    const changed = readings();
    changed.reviewed.extraction.candidates[0]!.value = { kind: 'numeric', rawText: '4.30%', decimal: '4.30', comparator: 'eq' };
    expect(restoreReviewedMonitoringPeriod(changed.reviewed, changed.first)).toBe(changed.reviewed);
  });
});

describe('restoreCgmMonitoringPeriod', () => {
  it('复用同页六项的唯一监测区间，保留报告出具角色及全部原结果', () => {
    const { first, reviewed, pages } = readings();
    const restored = restoreCgmMonitoringPeriod(reviewed, first, pages);
    expect(restored?.extraction.candidates).toEqual(reviewed.extraction.candidates.map(candidate => ({
      ...candidate, clinicalContext: first.extraction.candidates[0]!.clinicalContext
    })));
    expect(restored?.extraction.reportMetadata?.times).toEqual([first.extraction.reportMetadata!.times[1]]);
    expect(restored?.extraction.reportMetadata?.primaryClinicalTimeIndex).toBeNull();
    expect(restored?.sourceExcerpts).toEqual(reviewed.sourceExcerpts);
    expect(restoreCgmMonitoringPeriod(restored!, first, pages)).toBeUndefined();
  });

  it('有括号简称且初读把原印区间起点选为主临床日时，根据完整区间恢复六条条件', () => {
    const { first, reviewed, pages } = readings();
    for (const reading of [first, reviewed]) {
      const { candidates, reportMetadata } = reading.extraction;
      candidates[0]!.originalName = '预估糖化血红蛋白（eHbA1c）';
      candidates[1]!.originalName = '平均葡萄糖值 (MG)';
      candidates[2]!.originalName = '葡萄糖标准差 (SD)';
      reading.sourceExcerpts[0]!.quote = interval;
      reading.sourceExcerpts.push({ localKey: 'issued-only', pageSourceSpanId: page, role: 'date', clarity: 'clear', quote: issued });
      const [start, publication] = reportMetadata!.times;
      reportMetadata!.times = [{ ...publication!, evidence: [{ sourceSpanId: 'issued-only', quote: issued }] }, start!];
      reportMetadata!.primaryClinicalTimeIndex = 1;
    }
    const unmodified = structuredClone(reviewed);
    const restored = restoreCgmMonitoringPeriod(reviewed, first, pages);
    expect(restored?.extraction.candidates).toEqual(reviewed.extraction.candidates.map(candidate => ({
      ...candidate, clinicalContext: first.extraction.candidates[0]!.clinicalContext
    })));
    expect(restored?.extraction.reportMetadata?.times).toEqual([reviewed.extraction.reportMetadata!.times[0]]);
    expect(restored?.extraction.reportMetadata?.primaryClinicalTimeIndex).toBeNull();
    expect(restored?.sourceExcerpts).toEqual(reviewed.sourceExcerpts);
    expect(reviewed).toEqual(unmodified);
  });

  it.each(['不同简称', '不同单位', '独立出具日被选为主日期', '跨页区间'] as const)('%s 时不补区间', issue => {
    const { first, reviewed, pages } = readings();
    first.extraction.reportMetadata!.primaryClinicalTimeIndex = 0;
    reviewed.extraction.reportMetadata!.primaryClinicalTimeIndex = 0;
    switch (issue) {
      case '不同简称':
        first.extraction.candidates[0]!.originalName = reviewed.extraction.candidates[0]!.originalName = '预估糖化血红蛋白（MG）';
        break;
      case '不同单位':
        first.extraction.candidates[1]!.unitRaw = reviewed.extraction.candidates[1]!.unitRaw = 'mg/dL';
        break;
      case '独立出具日被选为主日期': reviewed.extraction.reportMetadata!.primaryClinicalTimeIndex = 1; break;
      case '跨页区间':
        first.sourceExcerpts[0]!.pageSourceSpanId = reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'different-patient-page';
        break;
    }
    expect(restoreCgmMonitoringPeriod(reviewed, first, pages)).toBeUndefined();
  });

  it('不同报告、原页或同页另一事件的候选不共享区间', () => {
    const anotherReport = readings();
    anotherReport.reviewed.documentId = 'other-report';
    anotherReport.reviewed.extraction.documentId = 'other-report';
    expect(restoreCgmMonitoringPeriod(anotherReport.reviewed, anotherReport.first, anotherReport.pages)).toBeUndefined();
    const anotherPage = readings();
    anotherPage.reviewed.sourceExcerpts[2]!.pageSourceSpanId = 'other-page';
    expect(restoreCgmMonitoringPeriod(anotherPage.reviewed, anotherPage.first, anotherPage.pages)).toBeUndefined();
    const extraCandidate = readings();
    extraCandidate.reviewed.extraction.candidates.push({ ...extraCandidate.reviewed.extraction.candidates[0]!, localKey: 'other-event' });
    expect(restoreCgmMonitoringPeriod(extraCandidate.reviewed, extraCandidate.first, extraCandidate.pages)).toBeUndefined();
  });

  it('发现两个区间、范围改写或候选值改动时不补条件', () => {
    const { first, reviewed, native, pages } = readings();
    const alternatePeriod = '监测时间：2040/05/09 - 2040/05/16';
    expect(restoreCgmMonitoringPeriod(reviewed, first, new Map([[page, native + '\n' + alternatePeriod]]))).toBeUndefined();
    reviewed.extraction.candidates[4]!.clinicalContext = {
      version: 1, status: 'complete', conditions: [{ sourceSpanId: dateKey, quote: alternatePeriod }]
    };
    expect(restoreCgmMonitoringPeriod(reviewed, first, pages)).toBeUndefined();
    reviewed.extraction.candidates[4]!.clinicalContext = null;
    const exact = reviewed.extraction.candidates[4]!.value;
    if (exact.kind === 'numeric') exact.decimal = '91.0';
    expect(restoreCgmMonitoringPeriod(reviewed, first, pages)).toBeUndefined();
  });

  it('保守保留与区间不一致的日期、真实采样点及不匹配的签发日期', () => {
    const caseDate = readings();
    caseDate.reviewed.extraction.candidates[0]!.clinicalDate = '2040-05-08';
    expect(restoreCgmMonitoringPeriod(caseDate.reviewed, caseDate.first, caseDate.pages)).toBeUndefined();

    const separateSample = readings();
    const sample = separateSample.reviewed.extraction.reportMetadata!.times[0]!;
    sample.evidence = [{ sourceSpanId: 'distinct-point', quote: '采样时间：2040/05/01' }];
    separateSample.reviewed.sourceExcerpts.push({
      localKey: 'distinct-point', pageSourceSpanId: page, quote: '采样时间：2040/05/01', clarity: 'clear', role: 'date'
    });
    expect(restoreCgmMonitoringPeriod(separateSample.reviewed, separateSample.first, separateSample.pages)).toBeUndefined();

    const badIssueDate = readings();
    badIssueDate.reviewed.extraction.reportMetadata!.times[1]!.value = '2040-05-09';
    expect(restoreCgmMonitoringPeriod(badIssueDate.reviewed, badIssueDate.first, badIssueDate.pages)).toBeUndefined();
  });
});

describe('removePdfMonitoringEndpointTimes', () => {
  it('移除只引用印刷区间的单日角色，保留监测条件、原结果和签发日', () => {
    const { first, pages } = readings();
    const metadata = first.extraction.reportMetadata!;
    metadata.times[0]!.evidence[0]!.quote = interval;
    metadata.primaryClinicalTimeIndex = 0;
    const corrected = removePdfMonitoringEndpointTimes(first, pages);
    expect(corrected?.extraction.candidates).toEqual(first.extraction.candidates);
    expect(corrected?.extraction.reportMetadata?.times).toEqual([metadata.times[1]]);
    expect(corrected?.extraction.reportMetadata?.primaryClinicalTimeIndex).toBeNull();
    expect(corrected?.sourceExcerpts).toEqual(first.sourceExcerpts);
  });

  it('保留与区间端点同日但另有日期标签的实际检查，更新主日期索引', () => {
    const { first, native } = readings();
    const metadata = first.extraction.reportMetadata!;
    metadata.times[0] = { ...metadata.times[0]!, role: 'examined', value: '2040-05-07' };
    const point = '采样时间：2040/05/07';
    first.sourceExcerpts.push({ localKey: 'point', pageSourceSpanId: page, clarity: 'clear', quote: point, role: 'date' });
    const observed = { ...metadata.times[0]!, role: 'sampled' as const, evidence: [{ sourceSpanId: 'point', quote: point }] };
    metadata.times.push(observed);
    metadata.primaryClinicalTimeIndex = 2;
    const corrected = removePdfMonitoringEndpointTimes(first, new Map([[page, native + '\n' + point]]));
    expect(corrected?.extraction.reportMetadata?.times).toEqual([metadata.times[1], observed]);
    expect(corrected?.extraction.reportMetadata?.primaryClinicalTimeIndex).toBe(1);
  });

  it('遇到跨页锚点、双区间或带独立日期证据的角色继续交给原核验', () => {
    const { first, pages, native } = readings();
    expect(removePdfMonitoringEndpointTimes(first,
      new Map([[page, native + '\n监测时间：2040/05/09 - 2040/05/16']]))).toBeUndefined();
    const anchor = first.sourceExcerpts[0]!;
    anchor.pageSourceSpanId = 'another-page';
    expect(removePdfMonitoringEndpointTimes(first, pages)).toBeUndefined();
    anchor.pageSourceSpanId = page;
    const time = first.extraction.reportMetadata!.times[0]!;
    time.evidence.push({ sourceSpanId: 'independent', quote: '采样时间：2040/05/01' });
    expect(removePdfMonitoringEndpointTimes(first, pages)).toBeUndefined();
  });
});
