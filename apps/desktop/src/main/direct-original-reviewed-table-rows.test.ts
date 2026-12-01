import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, ObservationCandidate, SourceManifest } from '@contracts';
import { diagnoseDirectOriginalStructuredSlot, DIRECT_ORIGINAL_RANGE_REVIEW_BLOCK, resolveDirectOriginalSourceBinding } from '@core';
import type { PdfTextLayout } from '@ingestion';
import { applyReviewedTableColumns, applyReviewedTableColumnsWithPendingReference, buildReviewedTableColumnsTurn,
  decodeReviewedTableColumns, decodeVerifiedTableColumnFields, decodeVerifiedTableColumns, needsIndependentColumnReference,
  prepareReviewedTableColumns, stageReviewedFlatLimitColumns } from './direct-original-table-column-review.js';
import { applyDirectOriginalTableRepair, decodeDirectOriginalTableRepair, prepareDirectOriginalTableRepair }
  from './direct-original-table-repair.js';
import { bindReviewedTableRows, captureReviewedTableHeadings, captureReviewedTableRowFallbacks, prepareReviewedBandTableRepair,
  prepareReviewedTableRepair, preserveReviewedTableContext, retainReviewedTableMethods, verifiedBandTableReply,
  type ReviewedTableFindingFallback } from './direct-original-reviewed-table-rows.js';

const pageId = 'synthetic-table-original-page';
const ref = (sourceSpanId: string, quote: string | null) => ({ sourceSpanId, quote });
const header = ['英文简称', '项目', '结果', '提示', '单位', '参考区间', '检测方法'].join('\t');
const rows = [
  ['AA', '合成甲项', '<0.25', '', 'mg/L', '0.0-1.0', '合成检测法'].join('\t'),
  ['AB', '合成乙项', '<0.25', '↑', '', '0.0-1.0', '合成检测法'].join('\t')
];

describe('行段补证回包重复申明原印单位', () => {
  type Reply = Parameters<typeof verifiedBandTableReply>[0];
  type Axes = Reply['bindings'][number]['axes'];

  function tableProof(unit: string | null, axes: Axes, otherRows: string[] = []) {
    const candidate = fixture('').extraction.candidates[0]!;
    delete candidate.sourceBinding!.structuredSlot;
    candidate.unitRaw = unit;
    // 单位列可以在项目和结果之前，仍按印刷列标题核对。
    const columns = ['单位', '项目', '方法', '提示', '结果', '参考区间'];
    const cells = [unit ?? '', candidate.originalName, candidate.method, '', candidate.value.rawText, candidate.referenceRangeRaw];
    const row = cells.join('\t');
    const tableId = 'band_table';
    const reply: Reply = {
      tables: [{ id: tableId, text: [columns.join('\t'), row, ...otherRows].join('\n') }],
      bindings: [{ candidateId: candidate.localKey, tableId, row, rowLabel: candidate.originalName,
        columnLabel: '结果', result: [candidate.value.rawText, unit].filter(Boolean).join(' '), axes }]
    };
    const targets = [{ candidate, findings: [row.replace(/\t+/gu, ' ')], missingSlot: true as const }];
    return { reply, targets, columns, cells };
  }

  it('独立单位列与旧原行均吻合时，兼容回包把同一单位再写为轴', () => {
    const { reply, targets } = tableProof('mg/L', [{ kind: 'unit', label: 'mg/L' }]);
    const withoutEcho = { ...reply, bindings: reply.bindings.map(binding => ({ ...binding, axes: [] })) };
    const accepted = verifiedBandTableReply(reply, pageId, targets);
    expect([...accepted!.keys]).toEqual(['c_0']);
    expect(accepted).toEqual(verifiedBandTableReply(withoutEcho, pageId, targets));
  });

  it.each<[string, Axes]>([
    ['错单位', [{ kind: 'unit', label: 'ng/L' }]],
    ['不明确的单位', [{ kind: 'unit', label: '不清楚' }]],
    ['重复单位轴', [{ kind: 'unit', label: 'mg/L' }, { kind: 'unit', label: 'mg/L' }]],
    ['采样时点', [{ kind: 'unit', label: 'mg/L' }, { kind: 'time', label: '采集后' }]],
    ['侧别', [{ kind: 'laterality', label: '左' }]]
  ])('%s 时保留待核', (_scenario, axes) => {
    const { reply, targets } = tableProof('mg/L', axes);
    expect(verifiedBandTableReply(reply, pageId, targets)?.keys.size).toBe(0);
  });

  it.each(['单位', '备注'])('另一列（%s）重复同一字面时保留待核', heading => {
    const { reply, targets, columns, cells } = tableProof('mg/L', [{ kind: 'unit', label: 'mg/L' }]);
    const row = [...cells, 'mg/L'].join('\t');
    reply.tables[0]!.text = [[...columns, heading].join('\t'), row].join('\n');
    reply.bindings[0]!.row = row;
    targets[0]!.findings = [row];
    expect(verifiedBandTableReply(reply, pageId, targets)?.keys.size).toBe(0);
  });

  it('空白栏不得补猜单位，唯一原行门禁继续检查', () => {
    const { reply, targets } = tableProof(null, []);
    expect(verifiedBandTableReply(reply, pageId, targets)?.keys.size).toBe(1);
    reply.bindings[0]!.axes = [{ kind: 'unit', label: 'mg/L' }];
    expect(verifiedBandTableReply(reply, pageId, targets)?.keys.size).toBe(0);

    const duplicate = tableProof('mg/L', [{ kind: 'unit', label: 'mg/L' }],
      ['mg/L\t合成甲项\t合成检测法\t\t<0.35\t0.0-1.0']);
    expect(verifiedBandTableReply(duplicate.reply, pageId, duplicate.targets)?.keys.size).toBe(0);
  });
});

describe('原表补证中结果和单位的原印列', () => {
  function separateFields() {
    const input = fixture('');
    const candidate = input.extraction.candidates[0]!;
    const finding = ref('value_1', '<0.25');
    const name = candidate.originalName;
    const columns = ['结果', '标记', '参考区间', '单位', '项目'];
    const cells = ['<0.25', '↑', '0.0-1.0', 'mg/L', name];
    candidate.method = null;
    candidate.reportedAbnormalFlag = 'high';
    candidate.evidence = [finding];
    candidate.sourceBinding = { headingEvidence: [], findingEvidence: [finding], structuredSlot: {
      version: 1, kind: 'table_cell', contextEvidence: [finding], rowEvidence: [ref('name_1', name)],
      columnEvidence: [ref('result_column', '结果')], axes: [{ kind: 'unit', evidence: [ref('unit_1', 'mg/L')] }],
      component: { kind: 'quantitative', evidence: [finding] }
    } };
    input.extraction.candidates = [candidate];
    input.sourceExcerpts = [
      { localKey: 'name_1', pageSourceSpanId: pageId, role: 'heading', quote: name, clarity: 'clear' },
      { localKey: 'value_1', pageSourceSpanId: pageId, role: 'finding', quote: '<0.25', clarity: 'clear' },
      { localKey: 'unit_1', pageSourceSpanId: pageId, role: 'context', quote: 'mg/L', clarity: 'clear' },
      { localKey: 'result_column', pageSourceSpanId: pageId, role: 'heading', quote: '结果', clarity: 'clear' }
    ];
    input.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'value_1', candidateKeys: [candidate.localKey] }];
    const repair = (result = '<0.25 mg/L', otherRows: string[] = [], columnLabel = '结果', axisLabel = 'mg/L') => {
      const row = cells.join('\t');
      const response = decodeDirectOriginalTableRepair({
        tables: [{ id: 'table', text: [columns.join('\t'), row, ...otherRows].join('\n') }],
        bindings: [{ candidateId: candidate.localKey, tableId: 'table', row, rowLabel: name, columnLabel, result,
          axes: candidate.sourceBinding!.structuredSlot!.axes.map(axis => ({ kind: axis.kind, label: axisLabel })) }]
      })!;
      return applyDirectOriginalTableRepair(input, prepareDirectOriginalTableRepair(input, pageId, new Set([candidate.localKey])), response);
    };
    return { input, candidate, columns, cells, repair };
  }

  it('将合写还原为结果格和不相邻的单位格，保留值、限定符与出处', () => {
    const { candidate, repair } = separateFields();
    const corrected = repair()!.reading;
    const fact = corrected.extraction.candidates[0]!;
    expect(fact.value).toEqual(candidate.value);
    expect(fact.unitRaw).toBe(candidate.unitRaw);
    expect(fact.sourceBinding?.structuredSlot?.component?.evidence).toEqual(candidate.sourceBinding?.findingEvidence);
    expect(fact.sourceBinding?.structuredSlot?.axes[0]?.evidence[0]?.quote).toBe('mg/L');
    expect(resolveDirectOriginalSourceBinding(fact, originalManifest(corrected)).status).toBe('resolved');
  });

  it.each(['重复值', '重复单位', '错结果列', '错单位列', '错参考区间', '错标志', '重复列标题', '轴引用错字段'] as const)(
    '%s 时不修复合写', problem => {
      const { cells, columns, repair } = separateFields();
      if (problem === '重复值' || problem === '重复单位') {
        columns.push('印刷附加项');
        cells.push(problem === '重复值' ? '<0.25' : 'mg/L');
      }
      if (problem === '错单位列') cells[3] = 'mg/dL';
      if (problem === '错参考区间') cells[2] = '0-8';
      if (problem === '错标志') cells[1] = '↓';
      if (problem === '重复列标题') { columns.push('结果'); cells.push('0.40'); }
      expect(repair(undefined, [], problem === '错结果列' ? '参考区间' : '结果',
        problem === '轴引用错字段' ? '0.0-1.0' : 'mg/L')).toBeNull();
    });

  it('结果格本来印有单位时保留完整原值及其出处', () => {
    const { input, candidate, columns, cells, repair } = separateFields();
    cells[0] = '<0.25 mg/L';
    cells.splice(3, 1);
    columns.splice(3, 1);
    input.sourceExcerpts.find(source => source.localKey === 'value_1')!.quote = cells[0];
    candidate.value.rawText = cells[0];
    candidate.sourceBinding!.findingEvidence[0]!.quote = cells[0];
    candidate.sourceBinding!.structuredSlot!.axes = [];
    const fixed = repair(cells[0])!.reading.extraction.candidates[0]!;
    expect(fixed.value.rawText).toBe('<0.25 mg/L');
    expect(fixed.sourceBinding?.structuredSlot?.component?.evidence[0]?.quote).toBe('<0.25 mg/L');
  });

  it.each(['原行', '错单位', '错参考值', '相邻行', '重名行', '错比较符'] as const)(
    '括号单位与数值同格、参考值独立成列时逐字核对原行（%s）', scenario => {
      const { input, candidate, columns, cells, repair } = separateFields();
      columns.splice(0, columns.length, '指标名称', '结果', '参考区间');
      cells.splice(0, cells.length, candidate.originalName, '<0.25 (mg/L)', '(0.0-1.0)');
      candidate.reportedAbnormalFlag = null;
      const original = input.sourceExcerpts.find(source => source.localKey === 'value_1')!;
      original.quote = cells.join(' ');
      const finding = ref(original.localKey, null);
      candidate.evidence = [finding];
      candidate.sourceBinding!.findingEvidence = [finding];
      candidate.sourceBinding!.structuredSlot!.component = { kind: 'quantitative', evidence: [finding] };
      candidate.sourceBinding!.structuredSlot!.axes = [];
      if (scenario === '错单位') cells[1] = '<0.25 (mg/dL)';
      if (scenario === '错参考值') cells[2] = '(0.0-1.1)';
      if (scenario === '相邻行') original.quote = original.quote.replace(candidate.originalName, '邻行项目');
      if (scenario === '错比较符') cells[1] = '>0.25 (mg/L)';
      const result = repair(cells[1], scenario === '重名行' ? [[cells[0], '2.0 (mg/L)', cells[2]].join('\t')] : []);
      if (scenario !== '原行') { expect(result).toBeNull(); return; }
      const fixed = result!.reading.extraction.candidates[0]!;
      expect(fixed.value).toEqual(candidate.value);
      expect(fixed.unitRaw).toBe('mg/L');
      expect(fixed.referenceRangeRaw).toBe('(0.0-1.0)');
      expect(resolveDirectOriginalSourceBinding(fixed, originalManifest(result!.reading)).status).toBe('resolved');
    });

  it.each(['同名原行', '错名', '跨页表头', '同名候选不唯一'] as const)('%s 时按唯一已复核原行核对辅助项目引用', scenario => {
    const { input, candidate, repair } = separateFields();
    const label = scenario === '错名' ? '合成另项' : candidate.originalName;
    if (scenario === '同名候选不唯一') {
      input.extraction.candidates.push({ ...structuredClone(candidate), localKey: 'c_other' });
    }
    candidate.sourceBinding!.headingEvidence = [ref('name_column', '项目')];
    const date = ref('sampled_date', '采样日期 2040-03-01');
    input.sourceExcerpts.push(
      { localKey: 'name_column', pageSourceSpanId: scenario === '跨页表头' ? 'another-page' : pageId, role: 'heading', quote: '项目', clarity: 'clear' },
      { localKey: 'sampled_date', pageSourceSpanId: pageId, role: 'date', quote: date.quote!, clarity: 'clear' });
    const fields = {
      reportKind: null, title: null, organization: null, campus: null, department: null, reportNumber: null, primaryClinicalTimeIndex: 0,
      times: [{ value: '2040-03-01', precision: 'day' as const, role: 'sampled' as const, evidence: [date] }]
    };
    const supplied = { ...fields, examItems: [{ value: label, evidence: [ref('name_column', label)] }] };
    input.extraction.reportMetadata = supplied;
    const result = repair()!.reading;
    const metadata = result.extraction.reportMetadata!;
    if (scenario === '同名原行') {
      expect(metadata.examItems).toEqual([{ value: label, evidence: [expect.objectContaining({ quote: label })] }]);
      const source = result.sourceExcerpts.find(excerpt => excerpt.localKey === metadata.examItems[0]!.evidence[0]!.sourceSpanId);
      expect(source?.quote).toContain(label);
      expect(source?.pageSourceSpanId).toBe(pageId);
    } else expect(metadata.examItems).toEqual(supplied.examItems);
    expect(metadata).toMatchObject(fields);
  });

  it.each(['完整同页列头', '跨页引用', '原摘录不唯一', '复核重复列头', '混入相邻行'] as const)(
    '只从已证实的独立列头恢复标题出处（%s）', problem => {
      const { input, candidate, columns, cells, repair } = separateFields();
      columns.splice(0, columns.length, '参考区间', '指标名称', '测定结果');
      cells.splice(0, cells.length, '(0.0-1.0)', candidate.originalName, '<0.25 (mg/L)');
      const printedHeader = columns.join(' ');
      const printedRow = cells.join(' ');
      const original = input.sourceExcerpts.find(source => source.localKey === 'value_1')!;
      original.quote = problem === '混入相邻行' ? printedRow + '\n另项 (0.25)' : printedRow;
      const finding = ref(original.localKey, original.quote);
      candidate.reportedAbnormalFlag = null;
      candidate.evidence = [finding];
      const binding = candidate.sourceBinding!;
      binding.findingEvidence = [finding];
      binding.structuredSlot!.component = { kind: 'quantitative', evidence: [ref(original.localKey, '<0.25')] };
      binding.structuredSlot!.axes = [];
      binding.headingEvidence = [ref('mixed-frame', printedHeader)];
      input.sourceExcerpts.push({ localKey: 'mixed-frame', role: 'finding', clarity: 'clear',
        pageSourceSpanId: problem === '跨页引用' ? 'other-page' : pageId,
        quote: '合成说明\n' + printedHeader + (problem === '原摘录不唯一' ? '\n' + printedHeader : '') });

      const result = repair(cells[2], problem === '复核重复列头' ? [columns.join('\t')] : [], columns[2]);
      if (problem === '复核重复列头' || problem === '混入相邻行') {
        expect(result).toBeNull();
        return;
      }
      const fixed = result!.reading.extraction.candidates[0]!;
      const heading = fixed.sourceBinding!.headingEvidence[0]!;
      const resolved = resolveDirectOriginalSourceBinding(fixed, originalManifest(result!.reading));
      if (problem !== '完整同页列头') {
        expect(heading.sourceSpanId).toBe('mixed-frame');
        expect(resolved.status).toBe('unresolved');
        return;
      }
      const source = result!.reading.sourceExcerpts.find(item => item.localKey === heading.sourceSpanId)!;
      expect(source).toMatchObject({ quote: printedHeader, role: 'heading', pageSourceSpanId: pageId });
      expect(resolved.status).toBe('resolved');
      expect(fixed.value).toEqual(candidate.value);
      expect(fixed.referenceRangeRaw).toBe('(0.0-1.0)');
      expect(result!.reading.sourceExcerpts.find(item => item.localKey === 'mixed-frame')?.role).toBe('finding');
    });

  it.each(['同行', '旧范围冲突', '另一行', '旧结果冲突', '共用出处', '重复盘点'] as const)(
    '原清单用表框时只按逐格复核证据更正（%s）', scenario => {
      const { input, candidate, columns, cells, repair } = separateFields();
      const priorCells = [...cells];
      if (scenario === '旧范围冲突') priorCells[2] = '0.0-0.9';
      if (scenario === '另一行') priorCells[4] = '邻行项目';
      if (scenario === '旧结果冲突') priorCells[0] = '<0.26';
      const frame = [columns.join(' '), priorCells.join(' ')].join('\n');
      const source = { localKey:'old_frame', pageSourceSpanId:pageId, quote:frame, role:'finding' as const, clarity:'clear' as const };
      input.sourceExcerpts.push(source);
      candidate.sourceBinding!.structuredSlot!.contextEvidence = [ref(source.localKey, frame)];
      input.pageReadings[0]!.resultInventory![0]!.sourceSpanId = source.localKey;
      if (scenario === '共用出处') input.extraction.candidates.push({
        ...structuredClone(candidate), localKey:'c_other', originalName:'另一项'
      });
      if (scenario === '重复盘点') input.pageReadings[0]!.resultInventory!.push({
        sourceSpanId:'value_1', candidateKeys:[candidate.localKey]
      });
      const result = repair('<0.25')!.reading;
      const proper = scenario === '同行' || scenario === '旧范围冲突';
      expect(result.pageReadings[0]!.resultInventory![0]!.sourceSpanId).toBe(proper ? 'value_1' : source.localKey);
      const excerpt = result.sourceExcerpts.find(item => item.localKey === source.localKey)!;
      expect(excerpt).toMatchObject({ quote:frame, role:proper ? 'context' : 'finding',
        clarity:scenario === '旧范围冲突' ? 'uncertain' : 'clear' });
      expect(result.extraction.candidates[0]!.referenceRangeRaw).toBe(candidate.referenceRangeRaw);
    });

  it.each(['同行明确未测', '旧回执没有原字', '原格为描述性否定'] as const)(
    '首末空列保留，按完整同一行辨别未测（%s）', scenario => {
      const { input, candidate, columns, cells, repair } = separateFields();
      columns.push('附记');
      cells.push('');
      const name = '合成附加项';
      const statusLiteral = scenario === '原格为描述性否定' ? '未见异常' : '未测';
      const priorFrame = (scenario === '旧回执没有原字' ? '' : statusLiteral + ' ') + name;
      const blank: ObservationCandidate = {
        ...candidate, localKey: 'c_blank', originalName: name, unitRaw: null, reportedAbnormalFlag: null, referenceRangeRaw: null,
        value: { kind: 'unknown', rawText: null, reason: 'original_blank' }, evidence: [ref('no_name', name)],
        sourceBinding: { headingEvidence: [], findingEvidence: [ref('no_name', name)], structuredSlot: {
          version: 1, kind: 'table_cell', contextEvidence: [ref('no_frame', priorFrame)], rowEvidence: [ref('no_name', name)],
          columnEvidence: [ref('result_column', '结果')], axes: [], component: null
        } }
      };
      input.extraction.candidates.push(blank);
      input.sourceExcerpts.push({ localKey:'no_frame', pageSourceSpanId:pageId, quote:priorFrame, role:'finding', clarity:'clear' },
        { localKey:'no_name', pageSourceSpanId:pageId, quote:name, role:'finding', clarity:'clear' });
      input.pageReadings[0]!.resultInventory!.push({ sourceSpanId:'no_frame', candidateKeys:[blank.localKey] });
      const corrected = repair('<0.25', [[statusLiteral, '', '', '', name, ''].join('\t')])!.reading.extraction.candidates[1]!;
      if (scenario === '同行明确未测') {
        expect(corrected.value).toEqual({ kind:'unknown', rawText:'未测', reason:'not_performed' });
        expect(corrected.sourceBinding?.findingEvidence).toEqual([ref('no_frame', '未测')]);
      } else expect(corrected.value).toEqual(blank.value);
    });

  it.each(['同原页逐字相符', '空白结果格', '不同物理页', '同名两行', '未做写在邻列'] as const)(
    '%s 时按已获两份证据处理未检原字', scenario => {
      const { input, candidate, repair } = separateFields();
      const blank: ObservationCandidate = {
        ...candidate, localKey: 'c_no_result', originalName: '合成未做项', value: { kind: 'unknown', rawText: null, reason: 'original_blank' },
        unitRaw: null, reportedAbnormalFlag: null, referenceRangeRaw: null, evidence: [ref('no_result', '未开展')],
        sourceBinding: { headingEvidence: [], findingEvidence: [ref('no_result', '未开展')], structuredSlot: {
          version: 1, kind: 'table_cell', contextEvidence: [ref('no_result', null)], rowEvidence: [ref('no_name', '合成未做项')],
          columnEvidence: [ref('result_column', '结果')], axes: [], component: null
        } }
      };
      input.extraction.candidates.push(blank);
      input.pageReadings[0]!.resultInventory!.push({ sourceSpanId: 'no_result', candidateKeys: [blank.localKey] });
      input.sourceExcerpts.push(
        { localKey: 'no_result', pageSourceSpanId: scenario === '不同物理页' ? 'another-page' : pageId, role: 'finding', quote: '未开展', clarity: 'clear' },
        { localKey: 'no_name', pageSourceSpanId: pageId, role: 'heading', quote: '合成未做项', clarity: 'clear' });
      const row = [scenario === '空白结果格' || scenario === '未做写在邻列' ? '' : '未开展',
        scenario === '未做写在邻列' ? '未开展' : '', '', '', blank.originalName].join('\t');
      const otherRows = scenario === '同名两行' ? [row, ['2', '', '', '', blank.originalName].join('\t')] : [row];
      const corrected = repair(undefined, otherRows)!.reading;
      const value = corrected.extraction.candidates[1]!.value;
      expect(value).toEqual(scenario === '同原页逐字相符'
        ? { kind: 'unknown', rawText: '未开展', reason: 'not_performed' } : blank.value);
    });
});

function fixture(tableText: string, heading = header): DirectOriginalReadingResult {
  const candidates: ObservationCandidate[] = rows.map((row, index) => {
    const finding = ref('e_row_' + index, null);
    const [, name, value, flag, unit, range, method] = row.split('\t');
    return { localKey: 'c_' + index, originalName: name!, standardNameCandidate: null,
      value: { kind: 'numeric', rawText: value!, decimal: '0.25', comparator: 'lt' },
      referenceRangeRaw: range!, reportedAbnormalFlag: flag ? 'high' : null, unitRaw: unit || null,
      method: method!, specimen: null, bodySite: null, clinicalDate: null, evidence: [finding], issues: [],
      sourceBinding: { headingEvidence: [], findingEvidence: [finding], structuredSlot: {
        version: 1, kind: 'table_cell', contextEvidence: [finding], rowEvidence: [ref(finding.sourceSpanId, name!)],
        columnEvidence: [ref('e_heading', '结果')], axes: [], component: {
          kind: 'quantitative', evidence: [ref(finding.sourceSpanId, value!)]
        }
      } } };
  });
  return {
    schemaVersion: 1, documentId: 'synthetic-reviewed-table',
    pageReadings: [{ sourceSpanId: pageId, status: 'read', pageRole: 'results',
      resultInventory: candidates.map((candidate, index) => ({ sourceSpanId: 'e_row_' + index, candidateKeys: [candidate.localKey] })) }],
    sourceExcerpts: [
      { localKey: 'e_heading', pageSourceSpanId: pageId, quote: heading, clarity: 'clear', role: 'heading' },
      ...rows.map((quote, index) => ({ localKey: 'e_row_' + index, pageSourceSpanId: pageId, quote,
        clarity: 'clear' as const, role: 'finding' as const })),
      ...(tableText ? [{ localKey: 'e_frame', pageSourceSpanId: pageId, quote: tableText,
        clarity: 'clear' as const, role: 'context' as const }] : [])
    ],
    extraction: { schemaVersion: 1, documentId: 'synthetic-reviewed-table', reportMetadata: null,
      subject: { reportedName: null, confidence: 'absent', evidence: [] },
      coveredSourceSpanIds: [pageId], candidates }
  };
}

function originalManifest(reading: DirectOriginalReadingResult): SourceManifest {
  const sha256 = 'a'.repeat(64);
  return { id: 'synthetic-manifest', sourceObjectId: 'synthetic-source', sha256, mediaType: 'image/png',
    originalDisplayName: '合成项目.png', totalUnits: 1, coveredUnitIndexes: [0], normalizerVersion: 'direct-original-preparation-v1',
    conversionWarnings: [], createdAt: '2026-01-01T00:00:00Z', spans: [
      { id: pageId, documentId: reading.documentId, blockId: 'page:1', spanKind: 'image', page: 1,
        lineStart: null, lineEnd: null, readability: 'unreadable', quote: null },
      ...reading.sourceExcerpts.map(excerpt => ({ id: excerpt.localKey, documentId: reading.documentId,
        blockId: `model-original-excerpt:${pageId}`, spanKind: 'block' as const, page: 1, lineStart: null, lineEnd: null,
        readability: 'clear' as const, quote: excerpt.quote,
        modelEvidence: { version: 1 as const, engine: 'codex-original-reading-v1' as const, modelId: 'synthetic-model',
          threadId: 'source-thread', turnId: 'source-turn', originalSha256: sha256, originalSourceObjectId: 'synthetic-source',
          parentSourceSpanId: pageId, inputKind: 'image' as const, role: excerpt.role, clarity: excerpt.clarity } }))
    ] };
}

const keys = new Set(['c_0', 'c_1']);
const completeTable = [header, ...rows].join('\n');

describe('复核缩短同一结果时保留原表上下文', () => {
  const result = '<0.25';
  const shortened = `【原件标记】${result}`;
  const table = ['项目 结果 单位', `合成甲项 ${shortened} mg/L`, '合成乙项 0.18 mg/L'].join('\n');

  function narrowedReview() {
    const first = fixture('');
    const c = first.extraction.candidates[0]!;
    first.extraction.candidates = [c];
    first.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'e_frame', candidateKeys: [c.localKey] }];
    first.sourceExcerpts = [
      { localKey: 'e_frame', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: table },
      { localKey: 'e_result', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: result },
      { localKey: 'e_row', pageSourceSpanId: pageId, role: 'heading', clarity: 'clear', quote: c.originalName },
      { localKey: 'e_column', pageSourceSpanId: pageId, role: 'heading', clarity: 'clear', quote: '结果' }
    ];
    c.evidence = [ref('e_result', result)];
    c.clinicalContext = null;
    c.referenceRangeRaw = null;
    c.sourceBinding = { headingEvidence: [ref('e_row', c.originalName)], findingEvidence: c.evidence,
      structuredSlot: { version: 1, kind: 'table_cell', contextEvidence: [ref('e_frame', table)], rowEvidence: [ref('e_row', c.originalName)],
        columnEvidence: [ref('e_column', '结果')], axes: [], component: { kind: 'quantitative', evidence: c.evidence } } };
    const reviewed = structuredClone(first);
    const next = reviewed.extraction.candidates[0]!;
    reviewed.sourceExcerpts[0]!.quote = shortened;
    next.evidence = [ref('e_frame', null)];
    delete next.clinicalContext;
    const binding = next.sourceBinding!;
    binding.findingEvidence = next.evidence;
    binding.structuredSlot!.contextEvidence = next.evidence;
    binding.structuredSlot!.component!.evidence = next.evidence;
    return { first, reviewed };
  }

  it('复用同一原表及印刷结果，接纳判断仍使用正常逐行列核对', () => {
    const { first, reviewed } = narrowedReview();
    const originalReview = structuredClone(reviewed);
    const corrected = preserveReviewedTableContext(first, reviewed);
    const candidate = corrected.extraction.candidates[0]!;
    expect(candidate.value).toEqual(originalReview.extraction.candidates[0]?.value);
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected)).status).toBe('resolved');
    expect(corrected.sourceExcerpts).toEqual(first.sourceExcerpts);
    expect(corrected.pageReadings[0]?.resultInventory).toEqual([{ sourceSpanId: 'e_result', candidateKeys: ['c_0'] }]);
    expect(reviewed).toEqual(originalReview);
  });

  it.each(['错行', '同一值多行', '跨页锚点', '换列', '更正原值'] as const)('%s 留给待核', problem => {
    const { first, reviewed } = narrowedReview();
    const c = reviewed.extraction.candidates[0]!;
    if (problem === '错行') {
      first.sourceExcerpts[0]!.quote = table.replace(`合成甲项 ${shortened}`, '合成甲项 0.18')
        .replace('合成乙项 0.18', `合成乙项 ${shortened}`);
      first.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = first.sourceExcerpts[0]!.quote;
    }
    if (problem === '同一值多行') {
      first.sourceExcerpts[0]!.quote = table.replace('合成乙项 0.18', `合成乙项 ${shortened}`);
      first.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = first.sourceExcerpts[0]!.quote;
    }
    if (problem === '跨页锚点') reviewed.sourceExcerpts[2]!.pageSourceSpanId = 'another-page';
    if (problem === '换列') c.sourceBinding!.structuredSlot!.columnEvidence = [ref('e_row', null)];
    if (problem === '更正原值') c.value = { kind: 'numeric', rawText: '<0.26', decimal: '0.26', comparator: 'lt' };
    expect(preserveReviewedTableContext(first, reviewed)).toBe(reviewed);
    expect(resolveDirectOriginalSourceBinding(c, originalManifest(reviewed)).status).toBe('unresolved');
  });

  function detectionLimitReview() {
    const { first, reviewed } = narrowedReview();
    const full = ['项目 结果 单位 检测下限 检测方法', '合成甲项 ' + shortened + ' mg/L 0.25 合成检测法'].join('\n');
    first.sourceExcerpts[0]!.quote = full;
    first.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence = [ref('e_frame', full)];
    first.extraction.candidates[0]!.referenceRangeRaw = reviewed.extraction.candidates[0]!.referenceRangeRaw = '0.25';
    const layoutRow = (baseline: number, fields: string[]) => ({
      baseline, cells: fields.flatMap((text, index) => text ? [{ text, left: (index + 1) * 90, right: (index + 1) * 90 + text.length * 8 }] : [])
    });
    const layout: PdfTextLayout = { pageHeight: 600, reviewTextCoverage: 'native_glyphs', rows: [
      layoutRow(100, ['项目', '结果', '单位', '检测下限', '检测方法']),
      layoutRow(110, ['合成甲项', result, 'mg/L', '0.25', '合成检测法'])
    ] };
    return { first, reviewed, layout, layoutRow };
  }

  it('扁平原框的定位只建立待核目标，需独立复核项目、结果、限值和参考列', () => {
    const { first, reviewed, layout } = detectionLimitReview();
    delete layout.reviewTextCoverage;
    const start = first.extraction.candidates[0]!;
    const end = reviewed.extraction.candidates[0]!;
    const frame = first.sourceExcerpts[0]!;
    frame.quote = '项目 结果 单位 检测下限 检测方法 合成甲项 <0.25 mg/L 0.25 合成检测法';
    start.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = frame.quote;
    reviewed.sourceExcerpts[0]!.quote = '<0.25';
    for (const reading of [first, reviewed]) {
      reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row')!.role = 'finding';
      reading.pageReadings[0]!.resultInventory![0]!.sourceSpanId = 'e_row';
    }
    reviewed.sourceExcerpts.push({ localKey: 'report-title', pageSourceSpanId: pageId, role: 'heading', clarity: 'clear', quote: '合成检查报告' });
    end.sourceBinding!.headingEvidence = end.sourceBinding!.structuredSlot!.rowEvidence = [ref('report-title', null)];
    const layouts = new Map([[pageId, layout]]);
    const staged = stageReviewedFlatLimitColumns(first, reviewed, layouts);
    expect(staged.extraction.candidates[0]!.issues).toEqual([expect.objectContaining({ code: 'blocking_source_unclear' })]);
    expect(prepareReviewedTableColumns(staged, pageId)).toEqual([]);
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    expect(targets).toHaveLength(1);
    const turn = buildReviewedTableColumnsTurn(pageId, 'synthetic-sha', targets);
    expect(turn.prompt).toContain('result_limit_and_reference');
    expect(turn.prompt).not.toContain('合成检测法');
    const columns = [{ heading: '项目', literal: '合成甲项', role: 'item' },
      { heading: '结果', literal: '<0.25', role: 'result' }, { heading: '检测下限', literal: '0.25', role: 'detection_limit' }];
    const reply = (status: string) => decodeReviewedTableColumns({ rows: [{ targetId: start.localKey, referenceRange: status, columns }] })!;
    const corrected = applyReviewedTableColumns(staged, pageId, targets, reply('not_printed'))!;
    const candidate = corrected.reading.extraction.candidates[0]!;
    expect(candidate).toMatchObject({ value: start.value, unitRaw: 'mg/L', method: '合成检测法', referenceRangeRaw: null, issues: [] });
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected.reading)).status).toBe('resolved');
    const full = { rows: [{ targetId: start.localKey, referenceRange: 'not_printed', columns: [columns[0]!, columns[1]!,
      { heading: '单位', literal: 'mg/L', role: 'unit' }, columns[2]!,
      { heading: '检测方法', literal: '合成检测法', role: 'method' }] }] };
    const expanded = applyReviewedTableColumns(staged, pageId, targets, decodeReviewedTableColumns(full)!)!;
    expect(resolveDirectOriginalSourceBinding(expanded.reading.extraction.candidates[0]!, originalManifest(expanded.reading)).status).toBe('resolved');
    full.rows[0]!.columns[2]!.literal = 'U/L';
    expect(applyReviewedTableColumns(staged, pageId, targets, decodeReviewedTableColumns(full)!)).toBeUndefined();
    expect(applyReviewedTableColumns(staged, pageId, targets, reply('unclear'))).toBeUndefined();
    [columns[1]!.literal, columns[2]!.literal] = [columns[2]!.literal, columns[1]!.literal];
    expect(applyReviewedTableColumns(staged, pageId, targets, reply('not_printed'))).toBeUndefined();
    end.sourceBinding!.structuredSlot!.columnEvidence = [ref('report-title', null)];
    expect(stageReviewedFlatLimitColumns(first, reviewed, layouts)).toBe(reviewed);
  });

  function comparedLimitReview() {
    const { first, reviewed, layout, layoutRow } = detectionLimitReview();
    delete layout.reviewTextCoverage;
    const firstCandidate = first.extraction.candidates[0]!;
    const reviewedCandidate = reviewed.extraction.candidates[0]!;
    const firstFrame = first.sourceExcerpts[0]!;
    const reviewedFrame = reviewed.sourceExcerpts[0]!;
    const title = { localKey: 'report-title', pageSourceSpanId: pageId, role: 'heading' as const,
      clarity: 'clear' as const, quote: '合成检查报告' };
    const columns = ['项目', '结果', '单位', '检测下限', '检测方法'];
    const printedResult = '【合成HR】<0.25';
    const cells = ['合成甲项', printedResult, 'mg/L', '0.25', '合成检测法'];
    layout.rows = [layoutRow(100, columns), layoutRow(110, cells)];
    firstFrame.quote = [columns.join(' '), cells.join(' ')].join('\n');
    reviewedFrame.quote = printedResult + ' mg/L';
    firstCandidate.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = firstFrame.quote;
    firstCandidate.referenceRangeRaw = reviewedCandidate.referenceRangeRaw = '<0.25';
    first.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row')!.role = 'finding';
    reviewed.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row')!.role = 'finding';
    reviewed.sourceExcerpts.push(title);
    reviewedCandidate.sourceBinding!.headingEvidence = reviewedCandidate.sourceBinding!.structuredSlot!.rowEvidence = [ref(title.localKey, null)];
    const layouts = new Map([[pageId, layout]]);
    return { first, reviewed, layout, layouts, columns, cells };
  }

  function shortenedLimitContext() {
    const fixture = comparedLimitReview();
    const { first, reviewed, columns, cells } = fixture;
    const raw = '<0.25';
    for (const reading of [first, reviewed]) {
      const candidate = reading.extraction.candidates[0]!;
      const binding = candidate.sourceBinding!;
      const slot = binding.structuredSlot!;
      const reread = reading === reviewed;
      candidate.referenceRangeRaw = null;
      candidate.bodySite = null;
      candidate.evidence = [ref('e_result', reread ? null : `${cells[1]} ${cells[2]}`)];
      binding.findingEvidence = candidate.evidence;
      slot.component!.evidence = candidate.evidence;
      reading.sourceExcerpts.find(source => source.localKey === 'e_result')!.quote = `${cells[1]} ${cells[2]}`;
      reading.sourceExcerpts.find(source => source.localKey === 'e_row')!.role = 'heading';
      const anchor = (id: string, quote: string) => reread
        ? { ...ref(id, null), sourceRole: 'primary' as const, duplicateBasis: 'report_structure' as const } : ref(id, quote);
      binding.headingEvidence = slot.rowEvidence = [anchor('e_row', candidate.originalName)];
      slot.columnEvidence = [anchor('e_column', '结果')];
      reading.sourceExcerpts[0]!.quote = reread ? raw : [columns.join(' '), cells.join(' ')].join('\\n');
      slot.contextEvidence = [ref('e_frame', reread ? null : reading.sourceExcerpts[0]!.quote)];
      reading.sourceExcerpts.push(
        { localKey: 'e_unit', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: cells[2]! },
        { localKey: 'e_method', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: cells[4]! },
        { localKey: 'e_identity', pageSourceSpanId: pageId, role: 'identity', clarity: 'clear', quote: '合成成员' });
      slot.axes = [{ kind: 'unit', evidence: [ref('e_unit', reread ? null : cells[2]!)] },
        { kind: 'method', evidence: [ref('e_method', reread ? null : cells[4]!)] }];
      reading.extraction.subject.evidence = [ref('e_identity', '合成成员')];
      reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'e_identity', candidateKeys: [] },
        { sourceSpanId: 'e_row', candidateKeys: [candidate.localKey] }, { sourceSpanId: 'e_result', candidateKeys: [candidate.localKey] }];
    }
    return fixture;
  }

  it('表框被缩为独立结果时只暂存同项同列的完整原行以供一次核对', () => {
    const { first, reviewed, layout, layouts, columns, cells } = shortenedLimitContext();
    const staged = stageReviewedFlatLimitColumns(first, reviewed, layouts);
    const [candidate] = staged.extraction.candidates;
    expect(candidate).toMatchObject({ value: first.extraction.candidates[0]!.value, unitRaw: 'mg/L',
      referenceRangeRaw: null, issues: [{ code: 'blocking_source_unclear' }] });
    expect(staged.sourceExcerpts[0]!.quote).toBe(first.sourceExcerpts[0]!.quote);
    expect(staged.pageReadings[0]!.resultInventory).toEqual([{ sourceSpanId: 'e_result', candidateKeys: [candidate!.localKey] }]);
    expect(prepareReviewedTableColumns(staged, pageId)).toEqual([]);
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    expect(targets).toHaveLength(1);
    expect(buildReviewedTableColumnsTurn(pageId, 'same-original', targets, 'evidence').prompt)
      .toContain('逐字抄完整表头和本行所有单元格');
    const roles = ['item', 'result', 'unit', 'detection_limit', 'method'];
    const readColumns = columns.map((heading, index) => ({ heading, literal: cells[index], role: roles[index] }));
    const row = { targetId: candidate!.localKey, columns: readColumns, reference: { status: 'unclear' } };
    const reply = decodeVerifiedTableColumnFields({ rows: [row] })!;
    const recovered = applyReviewedTableColumnsWithPendingReference(staged, pageId, targets, reply)!;
    expect(recovered.proofs).toEqual([expect.objectContaining({ detectionLimitRaw: '0.25', referenceRangeStatus: 'pending_review' })]);
    expect(resolveDirectOriginalSourceBinding(recovered.reading.extraction.candidates[0]!, originalManifest(recovered.reading)).status)
      .toBe('resolved');
    const truncated = decodeVerifiedTableColumns({ rows: [{ ...row, columns: [readColumns[0], readColumns[1], readColumns[3]],
      reference: { status: 'not_printed' } }] })!;
    expect(applyReviewedTableColumns(staged, pageId, targets, truncated)).toBeUndefined();
    readColumns[2]!.literal = 'ng/L';
    expect(applyReviewedTableColumnsWithPendingReference(staged, pageId, targets,
      decodeVerifiedTableColumnFields({ rows: [row] })!)).toBeUndefined();
  });

  it.each(['错单位', '错比较符', '他页列头', '他项引用', '同名行', '清单项更正', '身份反向', '缺原格布局'] as const)(
    '表框被缩短且有%s时维持待核', problem => {
      const { first, reviewed, layout, layouts } = shortenedLimitContext();
      const next = reviewed.extraction.candidates[0]!;
      if (problem === '错单位') next.unitRaw = 'ng/L';
      if (problem === '错比较符') next.value = { kind: 'numeric', rawText: '≤0.25', decimal: '0.25', comparator: 'lte' };
      if (problem === '他页列头') reviewed.sourceExcerpts.find(source => source.localKey === 'e_column')!.pageSourceSpanId = 'another-page';
      if (problem === '他项引用') next.sourceBinding!.structuredSlot!.rowEvidence = [ref('report-title', null)];
      if (problem === '同名行') layout.rows.push({ ...layout.rows[1]!, baseline: 120 });
      if (problem === '清单项更正') reviewed.pageReadings[0]!.resultInventory!.pop();
      if (problem === '身份反向') reviewed.extraction.subject.evidence = [];
      if (problem === '缺原格布局') layouts.clear();
      expect(stageReviewedFlatLimitColumns(first, reviewed, layouts)).toBe(reviewed);
    });

  function independentlyConfirmedLimitRow() {
    const { first, reviewed, layout, layouts } = shortenedLimitContext();
    const labels = ['test', 'result', 'unit', '检出限', 'method'];
    const fields = ['合成甲项', '<0.25', 'mg/L', '0.25', '合成检测法'];
    const title = '合成筛检专栏';
    const lines = [[title], labels, fields];
    layout.rows = lines.map((cells, index) => {
      const baseline = [40, 100, 118][index]!;
      return { baseline, ink: { top: baseline - 7, bottom: baseline + 2 },
        cells: cells.map((text, col) => ({ text, left: 20 + col * 100, right: 68 + col * 100 })) };
    });
    const context = [labels.join(' '), fields.join(' ')].join('\\n');
    for (const read of [first, reviewed]) {
      read.sourceExcerpts[0]!.quote = context;
      read.sourceExcerpts.find(e => e.localKey === 'e_result')!.quote = fields[1]!;
      read.sourceExcerpts.find(e => e.localKey === 'e_column')!.quote = labels[1]!;
      read.sourceExcerpts.find(e => e.localKey === 'e_row')!.role = 'finding';
      read.sourceExcerpts.push({ localKey: 'section-title', pageSourceSpanId: pageId, role: 'heading', clarity: 'clear', quote: title });
      const candidate = read.extraction.candidates[0]!;
      const source = candidate.sourceBinding!;
      const slot = source.structuredSlot!;
      const initial = read === first;
      candidate.referenceRangeRaw = fields[3]!;
      candidate.evidence = source.findingEvidence = slot.component!.evidence = [ref('e_result', fields[1]!)];
      source.headingEvidence = slot.rowEvidence = initial ? [ref('e_row', fields[0]!)] : [ref('section-title', title)];
      slot.columnEvidence = [ref('e_column', labels[1]!)];
      slot.contextEvidence = [ref('e_frame', initial ? context : fields[1]!)];
    }
    const explicitCandidates = new Set([first.extraction.candidates[0]!.localKey]);
    const confirmed = new Set(first.sourceExcerpts.map(e => e.localKey));
    const stage = () => stageReviewedFlatLimitColumns(first, reviewed, layouts, explicitCandidates, confirmed);
    return { first, reviewed, layout, labels, fields, confirmed, stage };
  }

  it('两次独立回包保留同一原行时，只请求原行及表头，参考字段保持待核', () => {
    const { first, layout, labels, fields, stage } = independentlyConfirmedLimitRow();
    const staged = stage();
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    expect(targets).toEqual([expect.objectContaining({
      focused: true, crop: { left: 15, right: 473, top: 91, bottom: 122, pageHeight: 600 }
    })]);
    const turn = buildReviewedTableColumnsTurn(pageId, 'same-original', targets, 'evidence');
    expect(turn.prompt).toContain('局部图不能证明整页未印');
    expect(turn.prompt).not.toContain('0.25');
    const roles = ['item', 'result', 'unit', 'detection_limit', 'method'];
    const candidate = first.extraction.candidates[0]!;
    const columns = labels.map((heading, index) => ({ heading, literal: fields[index], role: roles[index] }));
    const check = (reference: { status: string }) => applyReviewedTableColumnsWithPendingReference(staged, pageId, targets,
      decodeVerifiedTableColumnFields({ rows: [{ targetId: candidate.localKey, columns, reference }] })!);
    for (const status of ['unclear', 'not_printed']) {
      const verified = check({ status })!;
      expect(verified.proofs).toEqual([expect.objectContaining({ detectionLimitRaw: '0.25', referenceRangeStatus: 'pending_review' })]);
      const value = verified.reading.extraction.candidates[0]!;
      expect(value.value).toEqual(candidate.value);
      expect(value.unitRaw).toBe('mg/L');
      expect(value.issues[0]?.code).toBe(DIRECT_ORIGINAL_RANGE_REVIEW_BLOCK);
      expect(resolveDirectOriginalSourceBinding(value, originalManifest(verified.reading)).status).toBe('resolved');
    }
    columns[1]!.literal = '0.25';
    expect(check({ status: 'unclear' })).toBeUndefined();
  });

  it.each(['缺整行复核', '另一页标题', '匹配两个标题', '失去比较符', '错单位', '混入另一行', '错误清单'] as const)(
    '%s 时不为列角色生成新的裁图请求', situation => {
      const { reviewed, confirmed, layout, stage } = independentlyConfirmedLimitRow();
      const candidate = reviewed.extraction.candidates[0]!;
      if (situation === '缺整行复核') confirmed.delete('e_frame');
      if (situation === '另一页标题') reviewed.sourceExcerpts.find(e => e.localKey === 'section-title')!.pageSourceSpanId = 'other';
      if (situation === '匹配两个标题') layout.rows.push({ ...layout.rows[0]!, baseline: 60 });
      if (situation === '失去比较符') candidate.value = { kind: 'numeric', rawText: '0.25', decimal: '0.25', comparator: 'eq' };
      if (situation === '错单位') candidate.unitRaw = 'U/L';
      if (situation === '混入另一行') layout.rows.push({ ...layout.rows[2]!, baseline: 126 });
      if (situation === '错误清单') reviewed.pageReadings[0]!.resultInventory!.pop();
      expect(stage()).toBe(reviewed);
    }
  );

  function repeatedLimitWithPrintedMark(mark = '【跨区互认】') {
    const fixture = independentlyConfirmedLimitRow();
    const { first, reviewed, layout, fields, labels } = fixture;
    const raw = fields[1]!;
    const printed = mark + raw;
    fields[1] = printed;
    layout.rows[2]!.cells[1]!.text = printed;
    const context = [labels.join(' '), fields.join(' ')].join('\n');
    for (const reading of [first, reviewed]) {
      reading.sourceExcerpts[0]!.quote = context;
      const [candidate] = reading.extraction.candidates;
      candidate!.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = reading === first ? context : printed;
      const page = reading.pageReadings[0]!;
      page.resultInventory = page.resultInventory!.filter(entry => entry.sourceSpanId !== 'e_result');
    }
    return fixture;
  }

  it('带原印互认标记且漏列独立结果时，仍只发原表一行的列核对', () => {
    const { first, layout, stage } = repeatedLimitWithPrintedMark();
    const staged = stage();
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    const candidate = staged.extraction.candidates[0]!;
    expect(targets).toEqual([expect.objectContaining({ focused: true, crop: expect.any(Object) })]);
    expect(staged.pageReadings[0]!.resultInventory).toEqual([{ sourceSpanId: 'e_result', candidateKeys: [candidate.localKey] }]);
    expect(candidate.value).toEqual(first.extraction.candidates[0]!.value);
    expect(candidate.value.rawText).toBe('<0.25');
    expect(candidate.issues[0]?.code).toBe('blocking_source_unclear');
  });

  it.each(['额外的采集条件', '没有项目锚', '清单关联另一项', '结果引用不独立', '不同标本', '日期有变化', '新增比较符'] as const)(
    '伴随%s时维持待核', change => {
      const { first, reviewed, confirmed, stage } = repeatedLimitWithPrintedMark(change === '额外的采集条件' ? '【空腹】' : undefined);
      if (change === '没有项目锚') for (const reading of [first, reviewed]) {
        reading.pageReadings[0]!.resultInventory = reading.pageReadings[0]!.resultInventory!.filter(entry => entry.sourceSpanId !== 'e_row');
      }
      if (change === '清单关联另一项') for (const reading of [first, reviewed]) {
        reading.pageReadings[0]!.resultInventory!.find(entry => entry.sourceSpanId === 'e_row')!.candidateKeys = ['unrelated-item'];
      }
      if (change === '结果引用不独立') confirmed.delete('e_result');
      const candidate = reviewed.extraction.candidates[0]!;
      if (change === '不同标本') candidate.specimen = '不同原印标本';
      if (change === '日期有变化') candidate.clinicalDate = '2026-02-03';
      if (change === '新增比较符') candidate.value = { kind: 'numeric', rawText: '≤0.25', decimal: '0.25', comparator: 'lte' };
      expect(stage()).toBe(reviewed);
    });

  function shortenedLimitDates() {
    const fixture = shortenedLimitContext();
    const { first, reviewed, layout } = fixture;
    const day = '2026-03-04';
    const sampledText = '采集时间:2026/3/4 08:00';
    const issuedText = '审核时间:2026/3/4 12:00';
    const sampleText = '样本编号:QA-123';
    for (const reading of [first, reviewed]) {
      const candidate = reading.extraction.candidates[0]!;
      candidate.clinicalDate = day;
      reading.sourceExcerpts.push(
        { localKey: 'e_collection', pageSourceSpanId: pageId, role: 'date', clarity: 'clear', quote: sampledText },
        { localKey: 'e_issued', pageSourceSpanId: pageId, role: 'date', clarity: 'clear', quote: issuedText },
        { localKey: 'e_sample', pageSourceSpanId: pageId, role: 'identity', clarity: 'clear', quote: sampleText });
      reading.extraction.reportMetadata = { reportKind: null, title: null, organization: null, campus: null,
        department: null, reportNumber: null, primaryClinicalTimeIndex: 0,
        examItems: [{ value: candidate.originalName, evidence: [ref('e_row', candidate.originalName)] }],
        sampleIdentifiers: [{ value: 'QA-123', evidence: [ref('e_sample', sampleText)] }],
        times: [{ role: 'sampled', precision: 'day', value: day, evidence: [ref('e_collection', sampledText)] },
          { role: 'report_issued', precision: 'day', value: day, evidence: [ref('e_issued', issuedText)] }] };
    }
    layout.rows.unshift(...[sampleText, sampledText, issuedText].map((text, index) =>
      ({ baseline: 30 + index * 15, cells: [{ left: 50, right: 210, text }] })));
    const explicit = new Set([first.extraction.candidates[0]!.localKey, 'e_collection', 'e_sample', 'e_issued']);
    return { ...fixture, explicit, sampledText };
  }

  it.each(['明确采集', '只选签发', '缺候选复读', '缺采集复读', '日期在另一页', '另一个标本', '另一个采集标签', '共同日期角色不明'] as const)(
    '仅明确且属于唯一标本的复核日期可挂结果行（%s）', scenario => {
      const { first, reviewed, layout, layouts, explicit, sampledText } = shortenedLimitDates();
      if (scenario === '只选签发') for (const reading of [first, reviewed]) reading.extraction.reportMetadata!.primaryClinicalTimeIndex = 1;
      if (scenario === '缺候选复读') explicit.delete(first.extraction.candidates[0]!.localKey);
      if (scenario === '缺采集复读') explicit.delete('e_collection');
      if (scenario === '日期在另一页') reviewed.sourceExcerpts.find(source => source.localKey === 'e_collection')!.pageSourceSpanId = 'another-page';
      if (scenario === '另一个标本') layout.rows.unshift({ baseline: 14, cells: [{ left: 50, right: 210, text: '样本编号:QA-456' }] });
      if (scenario === '另一个采集标签') layout.rows.unshift({ baseline: 16, cells: [{ left: 50, right: 210, text: sampledText }] });
      if (scenario === '共同日期角色不明') for (const reading of [first, reviewed]) reading.extraction.reportMetadata!.times[0]!.role = 'unknown';
      const staged = stageReviewedFlatLimitColumns(first, reviewed, layouts, explicit);
      const [candidate] = staged.extraction.candidates;
      expect(candidate!.issues).toMatchObject([{ code: 'blocking_source_unclear' }]);
      expect(candidate!.sourceBinding!.findingEvidence).toEqual([ref('e_result', '<0.25')]);
      expect(candidate!.evidence.filter(item => item.sourceSpanId !== 'e_result')).toEqual(
        scenario === '明确采集' ? [ref('e_collection', sampledText)] : []);
    });

  it('结果串误填入参考字段时，独占原表和带单位的核对可建立一个列核对目标', () => {
    const { first, reviewed, layout, layouts, cells } = comparedLimitReview();
    const staged = stageReviewedFlatLimitColumns(first, reviewed, layouts);
    const preserved = staged.extraction.candidates[0]!;
    expect(preserved.referenceRangeRaw).toBe('<0.25');
    expect(preserved.issues).toHaveLength(1);
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.focused).toBe(true);
    const columns = [{ heading: '项目', literal: cells[0], role: 'item' },
      { heading: '结果', literal: cells[1], role: 'result' },
      { heading: '检测下限', literal: cells[3], role: 'detection_limit' }];
    const reply = (referenceRange = 'not_printed') => decodeReviewedTableColumns({
      rows: [{ targetId: preserved.localKey, referenceRange, columns }] })!;
    expect(applyReviewedTableColumns(staged, pageId, targets, reply('unclear'))).toBeUndefined();
    expect(applyReviewedTableColumns(staged, pageId, targets, reply('printed'))).toBeUndefined();
    const corrected = applyReviewedTableColumns(staged, pageId, targets, reply())!;
    const candidate = corrected.reading.extraction.candidates[0]!;
    expect(candidate).toMatchObject({ value: preserved.value, unitRaw: 'mg/L', referenceRangeRaw: null, issues: [] });
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected.reading)).status).toBe('resolved');
    [columns[1]!.literal, columns[2]!.literal] = [columns[2]!.literal, columns[1]!.literal];
    expect(applyReviewedTableColumns(staged, pageId, targets, reply())).toBeUndefined();
  });

  it.each(['真实空参考列', '其它数字同项限值', '重名行', '另一页的结果', '单位不同', '数值更正',
    '附加采样文字', '清单误指其他项'] as const)('出现%s时保留现有待核结果', problem => {
    const { first, reviewed, layout, layouts, columns, cells } = comparedLimitReview();
    const candidate = reviewed.extraction.candidates[0]!;
    if (problem === '真实空参考列') {
      const heading = layout.rows[0]!;
      heading.cells.push({ text: '参考范围', left: 540, right: 580 });
      columns.push('参考范围');
      const frame = first.sourceExcerpts[0]!;
      frame.quote = columns.join(' ') + '\n' + cells.join(' ');
      first.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = frame.quote;
    }
    if (problem === '其它数字同项限值') layout.rows[1]!.cells[3]!.text = '0.35';
    if (problem === '重名行') layout.rows.push({ ...layout.rows[1]!, baseline: 120 });
    if (problem === '另一页的结果') reviewed.sourceExcerpts[0]!.pageSourceSpanId = 'other-page';
    if (problem === '单位不同') reviewed.sourceExcerpts[0]!.quote = reviewed.sourceExcerpts[0]!.quote.replace('mg/L', 'ng/L');
    if (problem === '数值更正') candidate.value = { kind: 'numeric', rawText: '<0.26', decimal: '0.26', comparator: 'lt' };
    if (problem === '附加采样文字') reviewed.sourceExcerpts[0]!.quote += ' 采样时为空腹';
    if (problem === '清单误指其他项') reviewed.pageReadings[0]!.resultInventory![0]!.sourceSpanId = 'report-title';
    expect(stageReviewedFlatLimitColumns(first, reviewed, layouts)).toBe(reviewed);
  });

  function independentReferenceRequest() {
    const { first, reviewed, layout, layouts, columns, cells } = comparedLimitReview();
    const staged = stageReviewedFlatLimitColumns(first, reviewed, layouts);
    const targets = prepareReviewedTableColumns(staged, pageId, layout);
    const [target] = targets;
    const roles = ['item', 'result', 'unit', 'detection_limit', 'method'];
    const row = { targetId: target!.candidate.localKey, columns: columns.map((heading, index) =>
      ({ heading, literal: cells[index], role: roles[index] })) };
    return { staged, targets, row };
  }

  it('旧回执读齐相同栏位却只声明参考值已印刷时，才允许按同一目标补一次来源', () => {
    const { staged, targets, row } = independentReferenceRequest();
    const decode = (referenceRange = 'printed') => decodeReviewedTableColumns({ rows: [{ ...row, referenceRange }] })!;
    expect(needsIndependentColumnReference(decode(), targets)).toBe(true);
    expect(applyReviewedTableColumns(staged, pageId, targets, decode())).toBeUndefined();
    expect(needsIndependentColumnReference(decode('unclear'), targets)).toBe(false);
    expect(needsIndependentColumnReference(decode('not_printed'), targets)).toBe(false);
    expect(needsIndependentColumnReference(decode(), [...targets, ...targets])).toBe(false);
    row.targetId = 'unrequested';
    expect(needsIndependentColumnReference(decode(), targets)).toBe(false);
    row.targetId = targets[0]!.candidate.localKey;
    row.columns[2]!.literal = 'ng/L';
    expect(needsIndependentColumnReference(decode(), targets)).toBe(false);
  });

  it('按新契约，打印参考值必须附同列原字或原脚注，证据不确定时保留待核', () => {
    const { staged, targets, row } = independentReferenceRequest();
    const decode = (reference: unknown) => decodeVerifiedTableColumns({ rows: [{ ...row, reference }] });
    expect(decode({ status: 'printed' })).toBeUndefined();
    expect(decode({ status: 'printed', evidence: { kind: 'column', heading: '检测下限', literal: '0.25' } })).toBeUndefined();
    expect(decode({ status: 'printed', evidence: { kind: 'column', heading: '参考范围', literal: '0.25' } })).toBeUndefined();
    expect(decode({ status: 'printed', evidence: { kind: 'footnote', marker: '*', quote: '脚注原句' } })).toBeUndefined();
    const footnote = decode({ status: 'printed', evidence: { kind: 'footnote', marker: '*',
      quote: '脚注原句', appliesTo: '合成甲项' } })!;
    expect(applyReviewedTableColumns(staged, pageId, targets, footnote)).toBeUndefined();
    expect(applyReviewedTableColumns(staged, pageId, targets, decode({ status: 'unclear' })!)).toBeUndefined();
    const verified = applyReviewedTableColumns(staged, pageId, targets, decode({ status: 'not_printed' })!)!;
    expect(verified.reading.extraction.candidates[0]!.referenceRangeRaw).toBeNull();
    row.columns.push({ heading: '参考范围', literal: '0.0-1.0', role: 'reference_range' });
    expect(decode({ status: 'not_printed' })).toBeUndefined();
    expect(decode({ status: 'printed', evidence: { kind: 'column', heading: '参考范围', literal: '0.0-1.0' } }))
      .toMatchObject({ rows: [expect.objectContaining({ referenceRange: 'printed' })] });
  });

  it.each(['printed', 'unclear'] as const)('参考判断为 %s 时仍可保留已独立核对的结果及独立限值', status => {
    const { staged, targets, row } = independentReferenceRequest();
    const before = staged.extraction.candidates[0]!;
    const reference = status === 'printed' ? { status, evidence: { kind: 'column', heading: '检测下限', literal: '0.25' } } : { status };
    const reply = decodeVerifiedTableColumnFields({ rows: [{ ...row, reference }] })!;
    const after = applyReviewedTableColumnsWithPendingReference(staged, pageId, targets, reply)!;
    const candidate = after.reading.extraction.candidates[0]!;
    const [proof] = after.proofs;
    expect(candidate).toMatchObject({ value: before.value, unitRaw: before.unitRaw, method: before.method,
      clinicalDate: before.clinicalDate, referenceRangeRaw: before.referenceRangeRaw, reportedAbnormalFlag: null,
      issues: [expect.objectContaining({ code: DIRECT_ORIGINAL_RANGE_REVIEW_BLOCK })] });
    expect(proof).toMatchObject({ candidateKey: candidate.localKey, referenceRangeStatus: 'pending_review', detectionLimitRaw: '0.25',
      pageSourceSpanId: pageId });
    expect(after.reading.sourceExcerpts.find(source => source.localKey === proof!.detectionLimitSourceSpanId))
      .toMatchObject({ quote: '检测下限\t0.25', role: 'context' });
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(after.reading)).status).toBe('resolved');
    expect(after.reading.pageReadings[0]!.resultInventory).toEqual(staged.pageReadings[0]!.resultInventory);
  });

  it.each(['错目标', '错行', '错单位', '比较符', '模糊结果', '缺列', '限值改作参考', '另列冲突', '非空标记'] as const)(
    '列复核有%s时整项继续待核', scenario => {
      const { staged, targets, row } = independentReferenceRequest();
      if (scenario === '错目标') row.targetId = 'another-item';
      if (scenario === '错行') row.columns[0]!.literal = '合成乙项';
      if (scenario === '错单位') row.columns[2]!.literal = 'ng/L';
      if (scenario === '比较符') row.columns[1]!.literal = '【合成HR】≤0.25';
      if (scenario === '模糊结果') row.columns[1]!.literal = '';
      if (scenario === '缺列') row.columns.splice(2, 1);
      if (scenario === '限值改作参考') row.columns[3]!.role = 'reference_range';
      if (scenario === '非空标记') row.columns.push({ heading: '提示', literal: '↑', role: 'other' });
      const reference = { status: 'printed', evidence: { kind: 'column', heading: scenario === '另列冲突' ? '参考值' : '检测下限',
        literal: '0.25' } };
      const reply = decodeVerifiedTableColumnFields({ rows: [{ ...row, reference }] })!;
      expect(applyReviewedTableColumnsWithPendingReference(staged, pageId, targets, reply)).toBeUndefined();
    });

  it('原页可见的检测下限列与结果列独立定位后去掉误填的参考范围', () => {
    const { first, reviewed, layout } = detectionLimitReview();
    const corrected = preserveReviewedTableContext(first, reviewed, new Map([[pageId, layout]]));
    const candidate = corrected.extraction.candidates[0]!;
    expect(candidate.referenceRangeRaw).toBeNull();
    expect(candidate.value).toEqual(reviewed.extraction.candidates[0]!.value);
    expect(candidate.issues).toEqual([]);
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected)).status).toBe('resolved');
  });

  it('逐目标确认也需要核实完整表框中的限值栏归属', () => {
    const { first, layout } = detectionLimitReview();
    const pending = preserveReviewedTableContext(first, structuredClone(first));
    expect(pending.extraction.candidates[0]!.issues).toEqual([expect.objectContaining({ code: 'blocking_source_unclear' })]);
    expect(prepareReviewedTableColumns(pending, pageId)).toHaveLength(1);
    const verified = preserveReviewedTableContext(first, structuredClone(first), new Map([[pageId, layout]]));
    expect(verified.extraction.candidates[0]).toMatchObject({ referenceRangeRaw: null, issues: [] });
  });

  it('保留同行明确印刷的参考区间', () => {
    const { first, reviewed, layout, layoutRow } = detectionLimitReview();
    layout.rows = [
      layoutRow(100, ['项目', '结果', '单位', '检测下限', '参考区间', '检测方法']),
      layoutRow(110, ['合成甲项', result, 'mg/L', '0.25', '0-1', '合成检测法'])
    ];
    first.extraction.candidates[0]!.referenceRangeRaw = reviewed.extraction.candidates[0]!.referenceRangeRaw = '0-1';
    const candidate = preserveReviewedTableContext(first, reviewed, new Map([[pageId, layout]])).extraction.candidates[0]!;
    expect(candidate.referenceRangeRaw).toBe('0-1');
    expect(candidate.issues).toEqual([]);
  });

  it.each(['无独立可见性', '下限空白', '参考栏空白', '其他人群', '参考脚注', '同名异行'] as const)('%s时保留原候选待核', scenario => {
    const { first, reviewed, layout, layoutRow } = detectionLimitReview();
    if (scenario === '无独立可见性') delete layout.reviewTextCoverage;
    if (scenario === '下限空白') layout.rows[1] = layoutRow(110, ['合成甲项', result, 'mg/L', '', '合成检测法']);
    if (scenario === '参考栏空白' || scenario === '其他人群') {
      const rangeLabel = scenario === '参考栏空白' ? '参考区间' : '儿童参考区间';
      layout.rows = [
        layoutRow(100, ['项目', '结果', '单位', '检测下限', rangeLabel, '检测方法']),
        layoutRow(110, ['合成甲项', result, 'mg/L', '0.25', '', '合成检测法'])
      ];
    }
    if (scenario === '参考脚注') layout.rows.push(layoutRow(145, ['参考区间见附页']));
    if (scenario === '同名异行') layout.rows.push(layoutRow(120, ['合成甲项', result, 'mg/L', '0.25', '合成检测法']));
    const candidate = preserveReviewedTableContext(first, reviewed, new Map([[pageId, layout]])).extraction.candidates[0]!;
    expect(candidate.referenceRangeRaw).toBe('0.25');
    expect(candidate.value).toEqual(reviewed.extraction.candidates[0]!.value);
    expect(candidate.issues).toEqual([expect.objectContaining({ code: 'blocking_source_unclear' })]);
  });

  function independentColumnProof() {
    const { first, reviewed } = detectionLimitReview();
    const reading = preserveReviewedTableContext(first, reviewed);
    const targets = prepareReviewedTableColumns(reading, pageId);
    expect(targets).toHaveLength(1);
    const rows = [{ targetId: targets[0]!.candidate.localKey, referenceRange: 'not_printed',
      columns: [
        { heading: '项目', literal: '合成甲项', role: 'item' },
        { heading: '结果', literal: shortened, role: 'result' },
        { heading: '单位', literal: 'mg/L', role: 'unit' },
        { heading: '检测下限', literal: '0.25', role: 'detection_limit' },
        { heading: '检测方法', literal: '合成检测法', role: 'method' }
      ] }];
    return { reading, targets, rows };
  }

  it('独立原图回执确认完整列和原件没有参考范围，保留原行、结果和新出处', () => {
    const { reading, targets, rows } = independentColumnProof();
    const turn = buildReviewedTableColumnsTurn(pageId, 'synthetic-original-digest', targets);
    expect(turn.prompt).toContain('TABLE_COLUMN_REVIEW_REQUEST=');
    expect(turn.prompt).not.toContain('0.25');
    const corrected = applyReviewedTableColumns(reading, pageId, targets, decodeReviewedTableColumns({ rows })!)!;
    const candidate = corrected.reading.extraction.candidates[0]!;
    expect(candidate.value).toEqual(reading.extraction.candidates[0]!.value);
    expect(candidate.referenceRangeRaw).toBeNull();
    expect(candidate.issues).toEqual([]);
    expect(corrected.added).toHaveLength(1);
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected.reading)).status).toBe('resolved');
  });

  it('只把误标结果的项目短摘录重绑到独立完整表的同一行项目名', () => {
    const { reading, targets, rows } = independentColumnProof();
    const rowSource = reading.sourceExcerpts.find(source => source.localKey === 'e_row')!;
    rowSource.role = 'finding';
    const original = reading.extraction.candidates[0]!;
    const reply = decodeReviewedTableColumns({ rows })!;
    const corrected = applyReviewedTableColumns(reading, pageId, targets, reply)!;
    const candidate = corrected.reading.extraction.candidates[0]!;
    expect(candidate.sourceBinding?.headingEvidence).toEqual([ref(corrected.added[0]!, rowSource.quote)]);
    expect(candidate.sourceBinding?.findingEvidence).toEqual(original.sourceBinding?.findingEvidence);
    expect(candidate.value).toBe(original.value);
    expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(corrected.reading)).status).toBe('resolved');

    original.sourceBinding!.headingEvidence = [ref('e_column', '结果')];
    const unmatched = applyReviewedTableColumns(reading, pageId, targets, reply)!.reading.extraction.candidates[0]!;
    expect(unmatched.sourceBinding?.headingEvidence).toEqual(original.sourceBinding!.headingEvidence);
  });

  it.each(['错行', '回包遗漏表头', '错读结果', '没有适用参考范围但栏位语义不明', '重复目标', '范围不清'] as const)(
    '%s 时不接纳补核', problem => {
      const { reading, targets, rows } = independentColumnProof();
      if (problem === '错行') rows[0]!.columns[0]!.literal = '合成乙项';
      if (problem === '回包遗漏表头') rows[0]!.columns.splice(3, 1);
      if (problem === '错读结果') rows[0]!.columns[1]!.literal = '0.25';
      if (problem === '没有适用参考范围但栏位语义不明') rows[0]!.columns[3]!.role = 'other';
      if (problem === '重复目标') rows.push(structuredClone(rows[0]!));
      if (problem === '范围不清') rows[0]!.referenceRange = 'unclear';
      expect(applyReviewedTableColumns(reading, pageId, targets, decodeReviewedTableColumns({ rows })!)).toBeUndefined();
    });
});

describe('复用真实回执的连续表格摘录', () => {
  it('同值的两条有独立项目名和完整原表列，可修正槽位并保留比较符、空单位和标志', () => {
    const input = fixture(completeTable);
    expect(input.extraction.candidates.every(candidate =>
      diagnoseDirectOriginalStructuredSlot(candidate, originalManifest(input)).length)).toBe(true);
    const result = bindReviewedTableRows(input, pageId, keys);
    expect(result?.candidateKeys).toEqual([...keys]);
    expect(new Set(result?.sourceKeys.values())).toEqual(new Set(['e_frame']));
    const checked = originalManifest(result!.reading);
    for (const candidate of result!.reading.extraction.candidates) {
      const { sourceBinding: _old, ...before } = input.extraction.candidates.find(item => item.localKey === candidate.localKey)!;
      const { sourceBinding: _next, ...after } = candidate;
      expect(after).toEqual(before);
      expect(diagnoseDirectOriginalStructuredSlot(candidate, checked)).toEqual([]);
    }
  });

  it('复核改用整行引用时，只在同一条原稿结果列精确证明后收窄数值分量', () => {
    const input = fixture(completeTable);
    const [first, second] = input.extraction.candidates;
    first!.sourceBinding!.structuredSlot!.component!.evidence = [ref('e_row_0', null)];
    second!.sourceBinding!.structuredSlot!.component!.evidence = [ref('e_row_1', second!.originalName)];
    const repaired = bindReviewedTableRows(input, pageId, keys)!;
    const [narrowed, untouched] = repaired.reading.extraction.candidates;
    expect(narrowed!.sourceBinding!.structuredSlot!.component!.evidence).toEqual([ref('e_row_0', '<0.25')]);
    expect(diagnoseDirectOriginalStructuredSlot(narrowed!, originalManifest(repaired.reading))).toEqual([]);
    expect(untouched!.sourceBinding!.structuredSlot!.component!.evidence).toEqual([ref('e_row_1', second!.originalName)]);
    expect(diagnoseDirectOriginalStructuredSlot(untouched!, originalManifest(repaired.reading))).not.toEqual([]);
    expect(bindReviewedTableRows(fixture(''), pageId, keys)).toBeNull();
  });

  it('裁段位置依赖同页初读已给的完整原行和唯一结果列', () => {
    const baseline = fixture(completeTable);
    expect([...(bindReviewedTableRows(baseline, pageId, keys)?.bandFindings.keys() ?? [])])
      .toEqual(['e_row_0', 'e_row_1']);
    const narrow = fixture(completeTable);
    narrow.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!.quote = '<0.25';
    expect(bindReviewedTableRows(narrow, pageId, keys)?.bandFindings.has('e_row_0')).toBe(false);
    const otherPage = fixture(completeTable);
    otherPage.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!.pageSourceSpanId = 'another-page';
    expect(bindReviewedTableRows(otherPage, pageId, keys)?.bandFindings.has('e_row_0')).toBe(false);
    const neighborColumn = fixture(completeTable.replace('<0.25\t\tmg/L\t0.0-1.0', '0.45\t\tmg/L\t<0.25'));
    expect(bindReviewedTableRows(neighborColumn, pageId, keys)?.bandFindings.has('e_row_0')).toBe(false);
    const duplicateLabel = fixture([header, rows[0]!, rows[0]!.replace('<0.25', '<0.30'), rows[1]!].join('\n'));
    expect(bindReviewedTableRows(duplicateLabel, pageId, keys)?.bandFindings.has('e_row_0')).toBe(false);
  });

  it.each(['同页整行', '简称重复', '中文项目冲突', '引文只有数值', '引文来自邻行', '邻列相同数', '跨页引文'] as const)(
    '%s 时核对复核后的原印简称', scenario => {
      const input = fixture(completeTable);
      const candidate = input.extraction.candidates[0]!;
      candidate.standardNameCandidate = scenario === '中文项目冲突' ? '合成非本项' : candidate.originalName;
      candidate.originalName = 'AA';
      candidate.sourceBinding!.structuredSlot!.columnEvidence = [];
      candidate.sourceBinding!.structuredSlot!.component = null;
      const source = input.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!;
      const frame = input.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_frame')!;
      if (scenario === '简称重复') frame.quote += '\n' + rows[0]!.replace('合成甲项', '合成另一项');
      if (scenario === '引文只有数值') source.quote = '<0.25';
      if (scenario === '引文来自邻行') source.quote = rows[1]!;
      if (scenario === '跨页引文') source.pageSourceSpanId = 'different-page';
      if (scenario === '邻列相同数') frame.quote = frame.quote.replace('<0.25\t\tmg/L\t0.0-1.0', '0.45\t\tmg/L\t<0.25');
      const result = bindReviewedTableRows(input, pageId, new Set([candidate.localKey]), [], true);
      if (scenario !== '同页整行') {
        expect(result).toBeNull();
        return;
      }
      const bound = result!.reading.extraction.candidates[0]!;
      expect(bound).toMatchObject({ originalName: 'AA', value: candidate.value, unitRaw: candidate.unitRaw,
        referenceRangeRaw: candidate.referenceRangeRaw, method: candidate.method });
      expect(resolveDirectOriginalSourceBinding(bound, originalManifest(result!.reading)).status).toBe('resolved');
    });

  function reviewedWholeRows(table: string) {
    const initial = fixture('');
    const reviewed = fixture(table);
    const [wrongHeading, clearedMethod] = reviewed.extraction.candidates;
    wrongHeading!.sourceBinding!.findingEvidence = [ref('e_heading', null)];
    wrongHeading!.evidence = [ref('e_heading', null)];
    reviewed.pageReadings[0]!.resultInventory![0]!.sourceSpanId = 'e_heading';
    clearedMethod!.method = null;
    return { initial, reviewed };
  }

  it('已复核完整原表同时修正错指表头的出处和漏传的方法', () => {
    const { initial, reviewed } = reviewedWholeRows(completeTable);
    const fallback = captureReviewedTableRowFallbacks(initial, reviewed, pageId, []);
    expect(fallback.map(item => [item.candidateKey, item.wholeRow])).toEqual([['c_0', true], ['c_1', true]]);
    expect(prepareReviewedTableRepair(reviewed, pageId, keys, true).targets
      .map(({ candidate }) => candidate.localKey)).toEqual(['c_1']);
    const fixed = bindReviewedTableRows(reviewed, pageId, keys, fallback, true)!;
    expect(fixed.candidateKeys).toEqual([...keys]);
    expect(fixed.reading.pageReadings[0]!.resultInventory).toEqual(initial.pageReadings[0]!.resultInventory);
    expect([...fixed.bandFindings.keys()]).toEqual(['e_row_0', 'e_row_1']);
    for (const candidate of fixed.reading.extraction.candidates) {
      const original = initial.extraction.candidates.find(item => item.localKey === candidate.localKey)!;
      expect(candidate).toMatchObject({ value: original.value, unitRaw: original.unitRaw, method: original.method,
        referenceRangeRaw: original.referenceRangeRaw, reportedAbnormalFlag: original.reportedAbnormalFlag,
        clinicalDate: original.clinicalDate, sourceBinding: { findingEvidence: original.sourceBinding!.findingEvidence } });
      expect(resolveDirectOriginalSourceBinding(candidate, originalManifest(fixed.reading)).status).toBe('resolved');
    }
  });

  it('错指表头且删去槽位时只从已复核的同页整行重新取得原列', () => {
    const initial = fixture('');
    const first = initial.extraction.candidates[0]!;
    first.originalName = 'AA 合成甲项';
    const reviewed = structuredClone(initial);
    const checked = reviewed.extraction.candidates[0]!;
    checked.clinicalContext = { version: 1, status: 'complete', conditions: [] };
    checked.sourceBinding!.findingEvidence = [ref('e_heading', null)];
    delete checked.sourceBinding!.structuredSlot;
    const fallback = captureReviewedTableRowFallbacks(initial, reviewed, pageId, []);
    expect(fallback).toEqual([expect.objectContaining({ candidateKey: checked.localKey, needsBandTableProof: true })]);
    const targets = prepareReviewedBandTableRepair(reviewed, pageId, [checked.localKey], fallback);
    expect(targets.map(target => [target.candidate.localKey, target.findings])).toEqual([['c_0', [rows[0]!]]]);
    const alteredEvidence = structuredClone(reviewed);
    alteredEvidence.extraction.candidates[0]!.evidence = [ref('e_heading', null)];
    expect(captureReviewedTableRowFallbacks(initial, alteredEvidence, pageId, [])).toEqual([]);
    alteredEvidence.extraction.candidates[0]!.evidence = checked.evidence;
    alteredEvidence.extraction.candidates[0]!.clinicalContext = { version: 1, status: 'unresolved', conditions: [] };
    expect(captureReviewedTableRowFallbacks(initial, alteredEvidence, pageId, [])).toEqual([]);
    expect(bindReviewedTableRows(reviewed, pageId, keys, fallback, true)).toBeNull();
    const table = { id: 'reply_table', text: [header, rows[0]!].join('\n') };
    const choice = { candidateId: checked.localKey, tableId: table.id, row: rows[0]!, rowLabel: '合成甲项',
      columnLabel: '结果', result: '<0.25', axes: [] };
    const reply = { tables: [table], bindings: [choice] };
    const proof = verifiedBandTableReply(reply, pageId, targets)!;
    expect([...proof.keys]).toEqual(['c_0']);
    expect(verifiedBandTableReply({ ...reply, bindings: [{ ...choice, candidateId: 'c_1' }] }, pageId, targets)).toBeUndefined();
    expect(verifiedBandTableReply({ ...reply, bindings: [{ ...choice, columnLabel: '参考区间' }] }, pageId, targets)?.keys.size).toBe(0);
    const duplicate = { ...table, text: table.text + '\n' + rows[0]!.replace('<0.25', '<0.30') };
    expect(verifiedBandTableReply({ ...reply, tables: [duplicate] }, pageId, targets)?.keys.size).toBe(0);
    const rebound = bindReviewedTableRows({ ...reviewed, sourceExcerpts: [...reviewed.sourceExcerpts, {
      localKey: table.id, quote: table.text, clarity: 'clear', role: 'context', pageSourceSpanId: pageId
    }] }, pageId, proof.keys, fallback, true);
    expect(rebound?.candidateKeys).toEqual(['c_0']);
    const reconstructed = rebound!.reading.extraction.candidates[0]!;
    expect(reconstructed).toMatchObject({ originalName: first.originalName, value: first.value, method: first.method });
    expect(reconstructed.sourceBinding?.findingEvidence).toEqual(first.sourceBinding?.findingEvidence);
    expect(resolveDirectOriginalSourceBinding(reconstructed, originalManifest(rebound!.reading)).status).toBe('resolved');
  });

  it.each(['无补证', '另一页', '原行字段变化', '同名行歧义', '检查日期变化', '复核候选发生变化'] as const)(
    '原完整行备选在证明不足时保持待核 (%s)', scenario => {
      const table = scenario === '无补证' ? '' : scenario === '原行字段变化' ? completeTable.replace('mg/L', 'mmol/L')
        : scenario === '同名行歧义' ? [completeTable, rows[0]!].join('\n') : completeTable;
      const { initial, reviewed } = reviewedWholeRows(table);
      const affected = reviewed.extraction.candidates[0]!;
      if (scenario === '另一页') reviewed.sourceExcerpts.find(source => source.localKey === 'e_frame')!.pageSourceSpanId = 'another-page';
      if (scenario === '检查日期变化') affected.clinicalDate = '2026-04-04';
      const fallback = captureReviewedTableRowFallbacks(initial, reviewed, pageId, []);
      if (scenario === '复核候选发生变化') affected.unitRaw = 'changed';
      expect(bindReviewedTableRows(reviewed, pageId, new Set([affected.localKey]), fallback, true)).toBeNull();
    });

  function wholeRowHeading() {
    const initial = fixture('');
    const first = initial.extraction.candidates[0]!;
    first.sourceBinding!.headingEvidence = [ref('e_row_0', first.originalName)];
    const reviewed = structuredClone(initial);
    const checked = reviewed.extraction.candidates[0]!.sourceBinding!;
    checked.headingEvidence = [ref('e_row_0', null)];
    checked.structuredSlot!.rowEvidence = [ref('e_row_0', null)];
    reviewed.sourceExcerpts.push({ localKey: 'e_frame', pageSourceSpanId: pageId,
      quote: completeTable, clarity: 'clear', role: 'context' });
    return { initial, reviewed };
  }

  it('保留初读的原项目名，直至复核整表同一行列确定后才收窄被扩成整行的标题引用', () => {
    const { initial, reviewed } = wholeRowHeading();
    const headings = captureReviewedTableHeadings(initial, reviewed, pageId);
    expect(headings.map(item => item.candidateKey)).toEqual(['c_0']);
    expect(reviewed.extraction.candidates[0]!.sourceBinding!.headingEvidence).toEqual([ref('e_row_0', null)]);
    const unchanged = bindReviewedTableRows(reviewed, pageId, keys)!;
    expect(resolveDirectOriginalSourceBinding(unchanged.reading.extraction.candidates[0]!, originalManifest(unchanged.reading)).status)
      .toBe('unresolved');
    const fixed = bindReviewedTableRows(reviewed, pageId, keys, [], true, headings)!;
    const repaired = fixed.reading.extraction.candidates[0]!;
    expect(repaired.sourceBinding!.headingEvidence).toEqual(repaired.sourceBinding!.structuredSlot!.rowEvidence);
    expect(repaired.sourceBinding!.headingEvidence[0]!.quote).toBe(initial.extraction.candidates[0]!.originalName);
    expect(repaired.sourceBinding!.findingEvidence).toEqual(reviewed.extraction.candidates[0]!.sourceBinding!.findingEvidence);
    expect(repaired.value).toEqual(reviewed.extraction.candidates[0]!.value);
    expect(resolveDirectOriginalSourceBinding(repaired, originalManifest(fixed.reading)).status).toBe('resolved');
  });

  function repeatedHeadingReferences(resultFirst: boolean) {
    const { initial, reviewed } = wholeRowHeading();
    const candidate = reviewed.extraction.candidates[0]!;
    const binding = candidate.sourceBinding!;
    const slot = binding.structuredSlot!;
    candidate.originalName = 'AA ' + candidate.originalName;
    candidate.clinicalContext = { version: 1, status: 'complete', conditions: [] };
    binding.headingEvidence = [{ ...ref('e_row_0', null), sourceRole: 'primary', duplicateBasis: 'report_structure' }];
    slot.rowEvidence = [ref('e_row_0', null), ref('e_row_0', null), ref('e_row_0', null)];
    if (resultFirst) {
      const moveResultFirst = (line: string) => {
        const cells = line.split('\t');
        return [cells[2], ...cells.slice(0, 2), ...cells.slice(3)].join('\t');
      };
      for (const reading of [initial, reviewed]) {
        reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!.quote = moveResultFirst(rows[0]!);
      }
      reviewed.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_frame')!.quote =
        completeTable.split('\n').map(moveResultFirst).join('\n');
    }
    return { initial, reviewed, candidate };
  }

  it.each([false, true])('原表能独立核对简称和整行时只收窄项目标题，结果列前移=%s', resultFirst => {
    const { initial, reviewed, candidate } = repeatedHeadingReferences(resultFirst);
    const headings = captureReviewedTableHeadings(initial, reviewed, pageId);
    expect(headings.map(proof => [proof.candidateKey, proof.label])).toEqual([['c_0', '合成甲项']]);
    const corrected = bindReviewedTableRows(reviewed, pageId, new Set(['c_0']), [], true, headings)!;
    const result = corrected.reading.extraction.candidates[0]!;
    expect(resolveDirectOriginalSourceBinding(result, originalManifest(corrected.reading)).status).toBe('resolved');
    expect(result).toMatchObject({ originalName: candidate.originalName, value: candidate.value, unitRaw: candidate.unitRaw,
      referenceRangeRaw: candidate.referenceRangeRaw, reportedAbnormalFlag: candidate.reportedAbnormalFlag, method: candidate.method,
      clinicalDate: candidate.clinicalDate, clinicalContext: candidate.clinicalContext });
    expect(result.sourceBinding!.headingEvidence).toEqual(result.sourceBinding!.structuredSlot!.rowEvidence);
    expect(result.sourceBinding!.findingEvidence).toEqual(candidate.sourceBinding!.findingEvidence);
    expect(corrected.reading.extraction.candidates[1]).toEqual(reviewed.extraction.candidates[1]);
  });

  it.each(['未印简称', '复用另一条原行', '有具体条件', '标为重复来源', '另一个参考范围'] as const)(
    '%s 时不能保留窄项目标签', scenario => {
      const { initial, reviewed, candidate } = repeatedHeadingReferences(false);
      switch (scenario) {
        case '未印简称': candidate.originalName = 'ZZ 合成甲项'; break;
        case '复用另一条原行': candidate.sourceBinding!.structuredSlot!.rowEvidence[1] = ref('e_row_1', null); break;
        case '有具体条件': candidate.clinicalContext!.conditions = [{ sourceSpanId: 'e_heading', quote: '合成条件' }]; break;
        case '标为重复来源': candidate.sourceBinding!.headingEvidence[0]!.sourceRole = 'duplicate_source'; break;
        case '另一个参考范围': candidate.referenceRangeRaw = '0.1-1.2'; break;
      }
      expect(captureReviewedTableHeadings(initial, reviewed, pageId)).toEqual([]);
    });

  it.each(['实际不同的章节标题', '初读缺精确标签', '原稿里标签出现两次', '复核引用邻行', '初读与复核的结果冲突',
    '跨页原始摘录'] as const)('%s时不记录待证的标题引用', scenario => {
    const { initial, reviewed } = wholeRowHeading();
    const before = initial.extraction.candidates[0]!;
    const after = reviewed.extraction.candidates[0]!;
    switch (scenario) {
      case '实际不同的章节标题': after.sourceBinding!.headingEvidence = [ref('e_heading', null)]; break;
      case '初读缺精确标签': before.sourceBinding!.headingEvidence = []; break;
      case '原稿里标签出现两次':
        for (const reading of [initial, reviewed]) reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!.quote
          += ' ' + before.originalName;
        break;
      case '复核引用邻行': after.sourceBinding!.structuredSlot!.rowEvidence = [ref('e_row_1', null)]; break;
      case '初读与复核的结果冲突': after.value = { kind: 'numeric', rawText: '<0.30', decimal: '0.30', comparator: 'lt' }; break;
      case '跨页原始摘录':
        for (const reading of [initial, reviewed]) reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!.pageSourceSpanId
          = 'different-page';
        break;
    }
    expect(captureReviewedTableHeadings(initial, reviewed, pageId)).toEqual([]);
  });

  it.each(['整表缺项目名', '整表两条同名项目', '整表引用跨页', '整表真实结果冲突', '把邻列数字当作结果'] as const)(
    '%s时保留整行标题待核', scenario => {
      const { initial, reviewed } = wholeRowHeading();
      const headings = captureReviewedTableHeadings(initial, reviewed, pageId);
      expect(headings).toHaveLength(1);
      const frame = reviewed.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_frame')!;
      switch (scenario) {
        case '整表缺项目名': frame.quote = completeTable.replace('合成甲项', ''); break;
        case '整表两条同名项目': frame.quote += '\n' + rows[0]!.replace('<0.25', '<0.30'); break;
        case '整表引用跨页': frame.pageSourceSpanId = 'different-page'; break;
        case '整表真实结果冲突': frame.quote = completeTable.replace('<0.25', '<0.30'); break;
        case '把邻列数字当作结果': frame.quote = completeTable.replace('<0.25\t\tmg/L\t0.0-1.0', '0.45\t\tmg/L\t<0.25'); break;
      }
      const bound = bindReviewedTableRows(reviewed, pageId, keys, [], true, headings);
      const candidate = (bound?.reading ?? reviewed).extraction.candidates[0]!;
      expect(candidate.sourceBinding!.headingEvidence).toEqual([ref('e_row_0', null)]);
    });

  function withoutSlot(table: string) {
    const reading = fixture(table);
    for (const [index, candidate] of reading.extraction.candidates.entries()) {
      const finding = ref('e_row_' + index, '<0.25');
      const row = ref(finding.sourceSpanId, rows[index]!);
      candidate.evidence = [row];
      candidate.sourceBinding = { headingEvidence: [row],
        findingEvidence: [finding] };
    }
    return reading;
  }

  it('已复核行段的无槽结果可入补证请求，原表行列与空栏吻合后才能生成槽位', () => {
    const input = withoutSlot(completeTable);
    expect(prepareReviewedTableRepair(input, pageId, keys, false).targets).toHaveLength(0);
    const plan = prepareReviewedTableRepair(input, pageId, keys, true);
    expect(plan.targets.map(target => [target.candidate.localKey, target.missingSlot])).toEqual([['c_0', true], ['c_1', true]]);
    expect(resolveDirectOriginalSourceBinding(input.extraction.candidates[0]!, originalManifest(input)).status).toBe('unresolved');
    expect(bindReviewedTableRows(withoutSlot(''), pageId, keys, [], true)).toBeNull();
    const bound = bindReviewedTableRows(input, pageId, keys, [], true)!;
    expect(bound.candidateKeys).toEqual([...keys]);
    const manifest = originalManifest(bound.reading);
    for (const candidate of bound.reading.extraction.candidates) {
      expect(candidate.sourceBinding!.structuredSlot!.component!.evidence[0]!.quote).toBe('<0.25');
      expect(candidate.sourceBinding!.headingEvidence[0]!.quote).toBe(candidate.originalName);
      expect(resolveDirectOriginalSourceBinding(candidate, manifest).status).toBe('resolved');
    }
    expect(input.extraction.candidates.every(candidate => !candidate.sourceBinding?.structuredSlot)).toBe(true);
  });

  it.each([
    ['缺印刷标志列', completeTable.replace('提示', '未核列'), []],
    ['缺方法列', completeTable.replace('检测方法', '未核列'), []],
    ['把空标志填成异常', completeTable.replace('<0.25\t\t', '<0.25\t↑\t'), ['c_1']],
    ['同名异值', [header, rows[0], rows[0]!.replace('<0.25', '<0.30'), rows[1]].join('\n'), ['c_1']],
  ])('没有旧槽位且%s时保留无法绑定的原项', (_test, table, expected) => {
    expect(bindReviewedTableRows(withoutSlot(table), pageId, keys, [], true)?.candidateKeys ?? []).toEqual(expected);
  });

  it('同值的另一项、跨页和含糊的摘录不能发无槽补证目标', () => {
    const input = withoutSlot(completeTable);
    input.extraction.candidates[0]!.sourceBinding!.findingEvidence = [ref('e_row_1', '<0.25')];
    input.extraction.candidates[0]!.evidence = [ref('e_row_1', '<0.25')];
    expect(prepareReviewedTableRepair(input, pageId, keys, true).targets).toHaveLength(0);
    const one = withoutSlot(completeTable);
    const source = one.sourceExcerpts.find(excerpt => excerpt.localKey === 'e_row_0')!;
    source.pageSourceSpanId = 'other-page';
    expect(prepareReviewedTableRepair(one, pageId, keys, true).targets.map(target => target.candidate.localKey)).toEqual(['c_1']);
    source.pageSourceSpanId = pageId;
    source.clarity = 'uncertain';
    expect(prepareReviewedTableRepair(one, pageId, keys, true).targets.map(target => target.candidate.localKey)).toEqual(['c_1']);
  });

  it('已核整表的单位和方法字面轴继续留作上下文，保留另外的实际结果摘录', () => {
    const input = fixture(completeTable);
    input.sourceExcerpts.push(
      { localKey: 'e_unit', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: 'mg/L' },
      { localKey: 'e_method', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: '合成检测法' },
      { localKey: 'e_independent', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: '合成另一个原件结果' });
    input.extraction.candidates[0]!.sourceBinding!.structuredSlot!.axes = [
      { kind: 'unit', evidence: [ref('e_unit', null)] }, { kind: 'method', evidence: [ref('e_method', null)] }
    ];
    input.extraction.candidates[1]!.sourceBinding!.structuredSlot!.axes = [{ kind: 'method', evidence: [ref('e_method', null)] }];
    const result = bindReviewedTableRows(input, pageId, keys);
    expect(result?.candidateKeys).toEqual([...keys]);
    expect(result?.reading.sourceExcerpts.filter(source => ['e_unit', 'e_method', 'e_independent'].includes(source.localKey)))
      .toEqual([expect.objectContaining({ role: 'context', quote: 'mg/L' }),
        expect.objectContaining({ role: 'context', quote: '合成检测法' }),
        expect.objectContaining({ role: 'finding', quote: '合成另一个原件结果' })]);
  });

  it.each([
    ['分散行和表头', '', []],
    ['不唯一的结果列', completeTable.replace('结果\t提示', '结果\t结果'), []],
    ['重复的行', [header, rows[0], rows[0], rows[1]].join('\n'), ['c_1']],
    ['同页同名异值', [header, rows[0], rows[0]!.replace('<0.25', '<0.30'), rows[1]].join('\n'), ['c_1']],
    ['缺少实际结果列名称', completeTable.replace('结果\t提示', '未核列\t提示'), []],
    ['比较符受到改写', completeTable.replace(/<0.25/gu, '0.25'), []],
    ['印刷单位不一致', completeTable.replace('mg/L', 'g/L'), ['c_1']],
    ['印刷异常标志丢失', completeTable.replace('↑', ''), ['c_0']],
    ['参考区间不一致', completeTable.replaceAll('0.0-1.0', '0.0-2.0'), []],
    ['印刷方法不一致', completeTable.replace(/合成检测法/gu, '合成其他法'), []]
  ])('%s时保留范围内无法证明的候选', (_mode, table, expected) => {
    const result = bindReviewedTableRows(fixture(table), pageId, keys);
    expect(result?.candidateKeys ?? []).toEqual(expected);
  });

  it('复核只清空正式方法字段但同一行和方法锚点仍明确时保留原字', () => {
    const initial = fixture(completeTable);
    const reviewed = structuredClone(initial);
    const first = reviewed.extraction.candidates[0]!;
    const second = reviewed.extraction.candidates[1]!;
    first.method = null;
    second.method = null;
    first.sourceBinding!.structuredSlot!.axes = [{ kind: 'method', evidence: [ref('e_row_0', '合成检测法')] }];
    second.sourceBinding!.structuredSlot!.axes = [{ kind: 'method', evidence: [ref('e_row_1', '合成检测法')] }];
    // 同值行的来源被误换时，不能用该值或整页共用方法倒推出原位置。
    second.sourceBinding!.findingEvidence = [ref('e_row_0', null)];
    const result = retainReviewedTableMethods(initial, reviewed);
    expect(result.extraction.candidates.map(item => item.method)).toEqual(['合成检测法', null]);
    expect(result.extraction.candidates[1]?.sourceBinding).toEqual(second.sourceBinding);
    expect(reviewed.extraction.candidates.map(item => item.method)).toEqual([null, null]);
    first.sourceBinding!.structuredSlot!.axes = [{ kind: 'method', evidence: [ref('e_row_0', '合成其他法')] }];
    expect(retainReviewedTableMethods(initial, reviewed)).toBe(reviewed);
  });

  it('复核错指的结果引用只在真实整表唯一原行及全部字段同证时恢复', () => {
    const initial = fixture('');
    const reviewed = structuredClone(initial);
    reviewed.sourceExcerpts.push({ localKey: 'e_other', pageSourceSpanId: pageId, clarity: 'clear', role: 'finding',
      quote: '同页别处合成文字 99.00' });
    const target = reviewed.extraction.candidates[0]!;
    const other = ref('e_other', null);
    target.method = null;
    target.evidence = [other];
    target.sourceBinding!.findingEvidence = [other];
    target.sourceBinding!.structuredSlot!.columnEvidence = [];
    target.sourceBinding!.structuredSlot!.axes = [{ kind: 'method', evidence: [ref('e_row_0', '合成检测法')] }];
    const deferred: ReviewedTableFindingFallback[] = [];
    expect(retainReviewedTableMethods(initial, reviewed, deferred)).toBe(reviewed);
    expect(deferred).toHaveLength(1);
    const onlyWrongPointer = new Set([target.localKey]);
    expect(bindReviewedTableRows(reviewed, pageId, onlyWrongPointer, deferred)).toBeNull();
    const withProof = (quote: string) => ({ ...reviewed, sourceExcerpts: [...reviewed.sourceExcerpts,
      { localKey: 'e_genuine', pageSourceSpanId: pageId, role: 'context' as const, clarity: 'clear' as const, quote }] });
    expect(bindReviewedTableRows(withProof(completeTable.replace('mg/L', 'g/L')),
      pageId, onlyWrongPointer, deferred)).toBeNull();
    const corrected = bindReviewedTableRows(withProof(completeTable), pageId, onlyWrongPointer, deferred);
    const result = corrected!.reading.extraction.candidates[0]!;
    expect(result.method).toBe('合成检测法');
    expect(result.sourceBinding?.findingEvidence).toEqual([ref('e_row_0', null)]);
    expect(diagnoseDirectOriginalStructuredSlot(result, originalManifest(corrected!.reading))).toEqual([]);
    expect(corrected!.reading.sourceExcerpts.find(item => item.localKey === 'e_other')?.role).toBe('finding');
    expect(target.method).toBeNull();
    target.unitRaw = 'g/L';
    expect(bindReviewedTableRows(withProof(completeTable.replace('mg/L', 'g/L')),
      pageId, onlyWrongPointer, deferred)).toBeNull();
  });
});
