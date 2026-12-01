import type { DirectOriginalReadingRepair, DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import { describe, expect, it } from 'vitest';
import { removeReviewedRowConditionEchoes } from './direct-original-reviewed-row-echo.js';

function fixture(name = '合成甲项', candidateKey = 'candidate', result = '0.25', rowKey = 'row') {
  const header = '项目 结果 单位 参考区间 检测方法';
  const tail = result + ' mg/L 0.12-0.35 合成检测法';
  const row = name + ' ' + tail;
  const finding = { sourceSpanId: rowKey, quote: row };
  const candidate: ObservationCandidate = {
    localKey: candidateKey, originalName: name, standardNameCandidate: null,
    value: { kind: 'numeric', rawText: result, decimal: result, comparator: 'eq' }, unitRaw: 'mg/L',
    referenceRangeRaw: '0.12-0.35', reportedAbnormalFlag: null, specimen: null, bodySite: null, method: '合成检测法',
    issues: [], clinicalDate: null, clinicalContext: null, evidence: [finding],
    sourceBinding: { headingEvidence: [{ sourceSpanId: 'header', quote: header }], findingEvidence: [finding],
      structuredSlot: { version: 1, kind: 'table_cell', rowEvidence: [finding],
        contextEvidence: [{ sourceSpanId: 'header', quote: header + ' ' + row }],
        columnEvidence: [{ sourceSpanId: 'header', quote: '结果' }], axes: [], component: null } }
  };
  const before: DirectOriginalReadingResult = { documentId: 'document', schemaVersion: 1,
    pageReadings: [{ sourceSpanId: 'page', status: 'read' }], sourceExcerpts: [
      { pageSourceSpanId: 'page', localKey: 'header', role: 'heading', clarity: 'clear', quote: header },
      { pageSourceSpanId: 'page', localKey: rowKey, role: 'finding', clarity: 'clear', quote: row }],
    extraction: { documentId: 'document', schemaVersion: 1, coveredSourceSpanIds: ['page'], candidates: [candidate],
      subject: { confidence: 'absent', reportedName: null, evidence: [] } } };
  const whole = { ...finding, quote: null };
  const replaced: ObservationCandidate = { ...structuredClone(candidate), evidence: [whole],
    sourceBinding: { headingEvidence: [], findingEvidence: [whole] },
    clinicalContext: { version: 1, status: 'complete', conditions: [{ sourceSpanId: name, quote: tail }] } };
  const repair: DirectOriginalReadingRepair = { documentId: before.documentId, schemaVersion: 1, originalReadingHash: 'a'.repeat(64),
    results: [{ targetId: candidate.localKey, action: 'replace', replacement: { nodeType: 'candidate', value: replaced } }] };
  return { before, repair, replaced };
}

function sharedTable() {
  const first = fixture();
  const second = fixture('合成乙项', 'candidate_b', '0.29', 'row_b');
  const source = second.before.sourceExcerpts[1]!;
  const firstCandidate = first.before.extraction.candidates[0]!;
  const secondCandidate = second.before.extraction.candidates[0]!;
  const tablePrefix = secondCandidate.sourceBinding!.structuredSlot!.contextEvidence[0]!;
  tablePrefix.quote = [first.before.sourceExcerpts[0]!.quote, first.before.sourceExcerpts[1]!.quote, source.quote].join('\n');
  first.before.sourceExcerpts.push(source);
  first.before.extraction.candidates.push(secondCandidate);
  for (const reading of [first, second]) {
    const value = reading.replaced.value.rawText;
    if (!value) throw new Error('SYNTHETIC_REVIEW_FIXTURE_INVALID');
    reading.replaced.clinicalContext!.conditions[0]!.quote = value;
  }
  first.repair.results.push(second.repair.results[0]!);
  return { ...first, firstCandidate, secondCandidate, next: second.replaced };
}

describe('已独立复核的数值行误放入临床条件', () => {
  it('去掉被拆成字段名和原行余字的无效条件回显，保留结果与原引文', () => {
    const { before, repair, replaced } = fixture();
    const next = removeReviewedRowConditionEchoes(before, repair, ['page']);
    expect(next.results[0]!.replacement).toEqual({ nodeType: 'candidate', value: { ...replaced,
      clinicalContext: { version: 1, status: 'complete', conditions: [] } } });
    expect(replaced.clinicalContext?.conditions).toHaveLength(1);
  });

  it('仅在初读表框中兼容行首简称的大小写，实际项目原句与复核须一致', () => {
    const { before, repair, replaced } = fixture();
    const prior = before.extraction.candidates[0]!;
    const row = before.sourceExcerpts[1]!;
    const slot = prior.sourceBinding!.structuredSlot!;
    prior.originalName = 'ABC ' + prior.originalName;
    replaced.originalName = prior.originalName;
    replaced.clinicalContext!.conditions[0]!.sourceSpanId = prior.originalName;
    row.quote = 'ABC ' + row.quote;
    slot.rowEvidence[0]!.quote = row.quote;
    slot.contextEvidence[0]!.quote = before.sourceExcerpts[0]!.quote + ' ' + row.quote.replace('ABC ', 'Abc ');
    expect(removeReviewedRowConditionEchoes(before, repair, ['page'])).not.toBe(repair);
    slot.contextEvidence[0]!.quote = slot.contextEvidence[0]!.quote!.replace('mg/L', 'MG/L');
    expect(removeReviewedRowConditionEchoes(before, repair, ['page'])).toBe(repair);
  });

  it.each([false, true])('连续原表逐行保留表头与前缀，首行先出现在摘录列表=%s', firstBeforeHeader => {
    const { before, repair } = sharedTable();
    if (firstBeforeHeader) [before.sourceExcerpts[0], before.sourceExcerpts[1]] =
      [before.sourceExcerpts[1]!, before.sourceExcerpts[0]!];
    const original = structuredClone(repair);
    const next = removeReviewedRowConditionEchoes(before, repair, ['page']);
    expect(next.results).toEqual(original.results.map(result => {
      const replacement = result.replacement!;
      if (replacement.nodeType !== 'candidate') throw new Error('SYNTHETIC_REVIEW_FIXTURE_INVALID');
      return { ...result, replacement: { ...replacement, value: { ...replacement.value,
        clinicalContext: { version: 1, status: 'complete', conditions: [] } } } };
    }));
    expect(repair).toEqual(original);
  });

  it.each(['另一表头', '中间行待核', '无独立见证行', '更换见证行结果', '上下文无当前行', '重复结果数字', '真实条件'] as const)(
    '共用表框遇到%s时保持该行待核', problem => {
      const { before, repair, replaced, secondCandidate, next } = sharedTable();
      const secondRow = before.sourceExcerpts[2]!;
      if (problem === '另一表头') before.sourceExcerpts.push({ ...before.sourceExcerpts[0]!, localKey: 'other_header' });
      if (problem === '中间行待核') before.sourceExcerpts.splice(2, 0,
        { ...secondRow, localKey: 'unresolved_row', quote: '合成待核项目 8 mg/L' });
      if (problem === '无独立见证行') repair.results.shift();
      if (problem === '更换见证行结果') replaced.value = { kind: 'numeric', rawText: '0.31', decimal: '0.31', comparator: 'eq' };
      if (problem === '上下文无当前行') secondCandidate.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote =
        [before.sourceExcerpts[0]!.quote, before.sourceExcerpts[1]!.quote].join('\n');
      if (problem === '重复结果数字') {
        next.referenceRangeRaw = secondCandidate.referenceRangeRaw = '0.29-0.35';
        secondRow.quote = secondRow.quote.replace('0.12-0.35', '0.29-0.35');
        secondCandidate.sourceBinding!.findingEvidence[0]!.quote = secondRow.quote;
        secondCandidate.sourceBinding!.structuredSlot!.rowEvidence[0]!.quote = secondRow.quote;
        secondCandidate.evidence[0]!.quote = secondRow.quote;
      }
      if (problem === '真实条件') next.clinicalContext!.conditions[0]!.quote = '空腹';
      const checked = removeReviewedRowConditionEchoes(before, repair, ['page']);
      expect(checked.results.find(result => result.targetId === next.localKey)?.replacement).toEqual({
        nodeType: 'candidate', value: next
      });
    });

  it.each(['空腹','立位','采样08:00','换数值','换单位','错页','复核更换原句','重名行','重名候选','原先有条件',
    '签发日期代替检查','真实条件 ID','限值错列','结果之前另有检测下限','结果列重复','新增原页记录','上下文来自别行'] as const)(
    '%s 仍按原证据规则核对', problem => {
      const { before, repair, replaced } = fixture();
      const row = before.sourceExcerpts[1]!;
      const header = before.sourceExcerpts[0]!;
      const prior = before.extraction.candidates[0]!;
      const slot = prior.sourceBinding!.structuredSlot!;
      const condition = replaced.clinicalContext!.conditions[0]!;
      if (['空腹','立位','采样08:00'].includes(problem)) {
        condition.quote += `（${problem}）`;
        row.quote += `（${problem}）`;
        slot.contextEvidence[0]!.quote = header.quote + ' ' + row.quote;
        slot.rowEvidence[0]!.quote = row.quote;
      }
      if (problem === '换数值') replaced.value = { kind: 'numeric', rawText: '0.29', decimal: '0.29', comparator: 'eq' };
      if (problem === '换单位') replaced.unitRaw = 'ng/L';
      if (problem === '错页') row.pageSourceSpanId = 'other-page';
      if (problem === '复核更换原句') repair.results.push({ targetId: row.localKey, action: 'replace',
        replacement: { nodeType: 'excerpt', value: { ...row, quote: row.quote + '（非空腹）' } } });
      if (problem === '重名行') before.sourceExcerpts.push({ ...row, localKey: 'another-result', quote: row.quote + ' ' + row.quote });
      if (problem === '重名候选') before.extraction.candidates.push({ ...prior, localKey: 'another-candidate' });
      if (problem === '原先有条件') prior.clinicalContext = structuredClone(replaced.clinicalContext);
      if (problem === '签发日期代替检查') replaced.clinicalDate = '2026-03-02';
      if (problem === '真实条件 ID') before.sourceExcerpts.push({ ...row, localKey: condition.sourceSpanId, role: 'context' });
      if (problem === '限值错列') slot.columnEvidence[0]!.quote = '参考区间';
      if (problem === '结果之前另有检测下限' || problem === '结果列重复') {
        const extraColumn = problem === '结果列重复' ? ' 检验结果 ' : ' 检测下限 ';
        header.quote = header.quote.replace('项目 ', '项目' + extraColumn);
        slot.contextEvidence[0]!.quote = header.quote + ' ' + row.quote;
        prior.sourceBinding!.headingEvidence[0]!.quote = header.quote;
      }
      if (problem === '新增原页记录') repair.results.push({ targetId: 'page', action: 'replace',
        replacement: { nodeType: 'page', value: { sourceSpanId: 'page', status: 'read',
          newExcerpts: [{ ...row, localKey: 'new' }] } } });
      if (problem === '上下文来自别行') slot.contextEvidence[0]!.quote = header.quote + ' 另一个项目 0.25 mg/L';
      expect(removeReviewedRowConditionEchoes(before, repair, ['page'])).toBe(repair);
    });
});
