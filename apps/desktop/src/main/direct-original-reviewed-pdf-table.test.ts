import { describe, expect, it } from 'vitest';
import { directOriginalReadingResultSchema, type DirectOriginalReadingResult, type DirectOriginalSourceExcerpt,
  type ObservationCandidate, type PdfTextLocation, type SourceManifest, type SourceSpan } from '@contracts';
import { directOriginalPdfFindingRowsProvenDistinct, evaluateDirectOriginalObservationCandidate, resolveDirectOriginalSourceBinding } from '@core';
import type { PdfTextLayout } from '@ingestion';
import { bindReviewedPdfBandEvidence } from './direct-original-pdf-evidence.js';
import { bindRepeatedPartialPdfRows, bindReviewedPdfTableRows, bindUnchangedInitialPdfRows,
  disjointUnlocatedPdfTableRows } from './direct-original-reviewed-pdf-table.js';
import { decodeDirectOriginalRepair, encodeDirectOriginalRepair } from './direct-original-wire.js';

const pageId = 'synthetic-page';
const day = '2026-04-03';
const date = '检查日期：' + day;
const cell = (text: string, left: number, right: number) => ({ text, left, right });
const ref = (sourceSpanId: string, quote: string | null = null) => ({ sourceSpanId, quote });

function fixture() {
  const name = '合成检测项目甲';
  const unit = 'x10^12/L';
  const panel = '合成栏目';
  const header = '项目名称\t检查结果\t单位\t参考值\t提示';
  const raw = '<5.00';
  const range = '<5.00';
  const row = name + '\t' + raw + '\t' + unit + '\t' + range + '\t偏低';
  const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
    { baseline: 15, cells: [cell('合成组', 20, 80)] },
    { baseline: 34, cells: [cell(panel, 20, 55), cell(date, 130, 220), cell('检查医生：', 240, 280)] },
    { baseline: 52, cells: [cell('项目名称', 20, 55), cell('检查结果', 130, 165), cell('单位', 240, 252),
      cell('参考值', 300, 319), cell('提示', 365, 383)] },
    // 项目名和单位超过相邻表头中线，字形仍完全在各自真实原列内。结果和参考值恰好原字相同。
    { baseline: 69, cells: [cell(name, 20, 112), cell(raw, 130, 152), cell(unit, 240, 289),
      cell(range, 300, 323), cell('偏低', 365, 389)] },
    { baseline: 86, cells: [cell('合成检测项目乙', 20, 109), cell(raw, 130, 152), cell(unit, 240, 289),
      cell('<8.00', 300, 323), cell('偏低', 365, 389)] }
  ] };
  const excerpt = (localKey: string, role: DirectOriginalSourceExcerpt['role'], quote: string): DirectOriginalSourceExcerpt =>
    ({ localKey, role, quote, pageSourceSpanId: pageId, clarity: 'clear' });
  const reading: DirectOriginalReadingResult = { schemaVersion: 1, documentId: 'synthetic-document',
    pageReadings: [{ sourceSpanId: pageId, status: 'partial', resultInventory: [{ sourceSpanId: 'printed-name', candidateKeys: ['item'] }] }],
    sourceExcerpts: [excerpt('printed-name', 'finding', name), excerpt('printed-result', 'finding', raw),
      excerpt('printed-frame', 'finding', header + '\n' + row), excerpt('printed-column', 'heading', '检查结果'),
      excerpt('printed-date', 'date', date), excerpt('other-column', 'heading', '参考值')],
    extraction: { schemaVersion: 1, documentId: 'synthetic-document', coveredSourceSpanIds: [pageId],
      subject: { confidence: 'absent', reportedName: null, evidence: [] },
      reportMetadata: { reportKind: null, title: null, organization: null, campus: null, department: null, reportNumber: null,
        examItems: [], primaryClinicalTimeIndex: 0, times: [{ value: day, role: 'examined', precision: 'day', evidence: [ref('printed-date')] }] },
      candidates: [{ localKey: 'item', originalName: name, standardNameCandidate: null, unitRaw: unit,
        value: { kind: 'numeric', rawText: raw, decimal: '5.00', comparator: 'lt' }, referenceRangeRaw: range,
        reportedAbnormalFlag: 'low', specimen: null, method: null, bodySite: null, clinicalDate: day, issues: [],
        evidence: [ref('printed-name'), ref('printed-result')], sourceBinding: {
          headingEvidence: [ref('printed-column')], findingEvidence: [ref('printed-name')],
          structuredSlot: { version: 1, kind: 'table_cell', contextEvidence: [ref('printed-frame')],
            rowEvidence: [ref('printed-name'), ref('printed-result')], columnEvidence: [], axes: [],
            component: { kind: 'quantitative', evidence: [ref('printed-result')] } }
        } }] }
  };
  const targets = new Set(['item']);
  const layouts = new Map([[pageId, layout]]);
  const baselines = new Set([69, 86]);
  const limits = new Map([[pageId, baselines]]);
  return { reading, layout, layouts, limits, targets, baselines, header, row, candidate: reading.extraction.candidates[0]!,
    proof: () => bindReviewedPdfTableRows(reading, layouts, targets, limits) };
}

type Comparator = Extract<ObservationCandidate['value'], { kind: 'numeric' }>['comparator'];

function delimitedFixture(raw = '28.60', comparator: Comparator = 'eq') {
  const sample = fixture();
  const { reading, layout, candidate, layouts, limits, targets } = sample;
  const row = '合成酶项目｜↑｜7–14｜kU/L｜' + raw;
  candidate.originalName = '合成酶项目';
  candidate.value = { kind: 'numeric', rawText: raw, decimal: '28.60', comparator };
  candidate.unitRaw = 'kU/L';
  candidate.referenceRangeRaw = '7–14';
  candidate.reportedAbnormalFlag = 'high';
  candidate.clinicalDate = null;
  candidate.evidence = [ref('printed-row')];
  candidate.sourceBinding = { headingEvidence: [ref('printed-row')], findingEvidence: [ref('printed-row')] };
  reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'printed-row', candidateKeys: ['item'] }];
  reading.sourceExcerpts.push({ localKey: 'printed-row', role: 'finding', quote: row, pageSourceSpanId: pageId, clarity: 'clear' });
  layout.rows[2]!.cells = [cell('Item', 20, 50), cell('Flag', 130, 153), cell('Reference Range', 240, 295),
    cell('Unit', 340, 355), cell('Result', 430, 459)];
  layout.rows[3]!.cells = [cell(candidate.originalName, 20, 76), cell('↑', 130, 143), cell('7–14', 240, 268),
    cell('kU/L', 340, 368), cell(raw, 430, 464)];
  layout.rows[4]!.cells = [cell('合成酶对照项', 20, 85), cell('↑', 130, 143), cell('8–16', 240, 268),
    cell('kU/L', 340, 368), cell(raw, 430, 464)];
  const reviewed = structuredClone(reading);
  const after = reviewed.extraction.candidates[0]!;
  if (after.value.kind !== 'numeric') throw new Error('缺少数值候选');
  after.value.comparator = comparator === 'gt' ? 'eq' : 'gt';
  return { ...sample, reviewed, after, recover: () => bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits) };
}

function sharedFrameFixture() {
  const { reading, layout, candidate, layouts, targets, limits } = delimitedFixture();
  const excerpt = reading.sourceExcerpts.find(source => source.localKey === 'printed-row')!;
  excerpt.quote = layout.rows.slice(2, 4).map(row => row.cells.map(({ text }) => text).join(' ')).join('\n');
  const frame = [ref(excerpt.localKey)];
  const slot = { version: 1 as const, kind: 'table_cell' as const, contextEvidence: frame,
    rowEvidence: frame, columnEvidence: frame, axes: [], component: null };
  candidate.sourceBinding!.structuredSlot = slot;
  const reviewed = structuredClone(reading);
  const after = reviewed.extraction.candidates[0]!;
  if (after.value.kind !== 'numeric') throw new Error('缺少数值候选');
  after.value.comparator = 'gt';
  after.sourceBinding!.structuredSlot!.columnEvidence = [];
  return { layout, candidate, reading, reviewed, after, recover: () => bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits) };
}

function manifestOf(reading: DirectOriginalReadingResult, locations: ReadonlyMap<string, PdfTextLocation>): SourceManifest {
  const sha256 = 'd'.repeat(64);
  const page: SourceSpan = { id: pageId, documentId: reading.documentId, spanKind: 'page', page: 1,
    blockId: 'direct-original-page:1', lineStart: null, lineEnd: null, quote: null, readability: 'clear' };
  const excerpts = reading.sourceExcerpts.map(source => ({
    ...page, id: source.localKey, spanKind: 'block' as const, quote: source.quote, blockId: 'model-original-excerpt:' + pageId,
    modelEvidence: { version: 1 as const, engine: 'codex-original-reading-v1' as const, modelId: 'synthetic-model',
      threadId: 'synthetic-thread', turnId: 'synthetic-turn', originalSha256: sha256,
      originalSourceObjectId: 'object', parentSourceSpanId: pageId, inputKind: 'image' as const, role: source.role, clarity: source.clarity,
      ...(locations.has(source.localKey) ? { pdfTextLocation: locations.get(source.localKey)! } : {}) }
  }));
  return { id: 'manifest', sourceObjectId: 'object', sha256, mediaType: 'application/pdf', originalDisplayName: 'test.pdf',
    totalUnits: 1, coveredUnitIndexes: [0], spans: [page, ...excerpts], normalizerVersion: 'direct-original-v1',
    conversionWarnings: [], createdAt: '2026-04-03T00:00:00Z' };
}

describe('已复核 PDF 原表列与结果行', () => {
  it('仅隔离与可见原行同页冲突但处于不同实裁区间的无位置候选', () => {
    const { candidate } = fixture();
    const top = { candidate, pageId, location: 'missing' as const, band: {
      top: 0, bottom: 350, firstRow: 0, endRow: 12, pageImageSha256: 'b'.repeat(64), pageImageHeight: 850 } };
    const lower = { candidate: { ...candidate, localKey: 'lower', originalName: '下方合成项目' }, pageId,
      location: 'row' as const, band: { ...top.band, top: 355, bottom: 610, firstRow: 12, endRow: 25 } };
    const held = new Map([['item', new Set(['lower'])], ['lower', new Set(['item'])]]);
    expect(disjointUnlocatedPdfTableRows([top, lower], held)).toEqual(['item']);
    expect(disjointUnlocatedPdfTableRows([top, lower], new Map([['lower', new Set(['item'])]]))).toEqual([]);
    expect(disjointUnlocatedPdfTableRows([top, { ...lower, band: { ...lower.band, top: 345 } }], held)).toEqual([]);
    expect(disjointUnlocatedPdfTableRows([top, { ...lower, band: { ...lower.band,
      header: { top: 250, bottom: 280 } } }], held)).toEqual([]);
    expect(disjointUnlocatedPdfTableRows([top, { ...lower, band: { ...lower.band, pageImageSha256: 'c'.repeat(64) } }], held)).toEqual([]);
    expect(disjointUnlocatedPdfTableRows([top, { ...lower,
      candidate: { ...lower.candidate, originalName: candidate.originalName } }], held)).toEqual([]);
    const upperProof = { ...lower, band: top.band, candidate: { ...lower.candidate, localKey: 'upper' } };
    held.get('item')!.add('upper');
    held.set('upper', new Set(['item']));
    expect(disjointUnlocatedPdfTableRows([top, upperProof, lower], held)).toEqual(['item', 'upper']);
    expect(disjointUnlocatedPdfTableRows([top, upperProof, { ...lower, location: 'other' }], held)).toEqual([]);
  });

  it('原格可见时保留初读比较符，回包中的比较枚举必须与原字相合', () => {
    const { reading, layouts, limits, targets } = fixture();
    const reviewed = structuredClone(reading);
    const candidate = reviewed.extraction.candidates[0]!;
    if (candidate.value.kind !== 'numeric') throw new Error('缺少数值测试候选');
    candidate.clinicalContext = null;
    candidate.value.comparator = 'gt';
    const proven = bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits);
    expect(proven?.candidateKeys).toEqual(['item']);
    expect(proven?.reading.extraction.candidates[0]?.value).toEqual(reading.extraction.candidates[0]?.value);

    candidate.value.rawText = '<5.00 gt';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)?.reading.extraction.candidates[0]?.value)
      .toEqual(reading.extraction.candidates[0]?.value);
    candidate.value.decimal = '8.00';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
    candidate.value.decimal = '5.00';
    candidate.value.rawText = '<5.00 lte';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
    candidate.value.rawText = '>5.00';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
    candidate.value.rawText = '<5.00';
    candidate.referenceRangeRaw = '<8.00';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
  });

  it.each([
    { raw: '28.60', comparator: 'eq' }, { raw: '>28.60', comparator: 'gt' },
    { raw: '<28.60', comparator: 'lt' }, { raw: '≤28.60', comparator: 'lte' },
  ] as const)('独立结果列保留原印 $raw，提示列中的上箭头仍只支持异常标志', ({ raw, comparator }) => {
    const { recover } = delimitedFixture(raw, comparator);
    const proof = recover();
    if (!proof) throw new Error('缺少已证实的原行');
    expect(proof.candidateKeys).toEqual(['item']);
    const candidate = proof.reading.extraction.candidates[0]!;
    expect(candidate).toMatchObject({ value: { kind: 'numeric', rawText: raw, comparator }, reportedAbnormalFlag: 'high',
      unitRaw: 'kU/L', referenceRangeRaw: '7–14', clinicalDate: null });
    const result = candidate.sourceBinding!.findingEvidence[0]!;
    expect(result.quote).toBe(raw);
    expect(proof.locations.get(result.sourceSpanId)).toEqual({ version: 1, top: 69, bottom: 69 });
    const context = proof.reading.sourceExcerpts.find(excerpt => excerpt.role === 'context');
    expect(context?.quote.split('\n')[0]).toBe('Item\tFlag\tReference Range\tUnit\tResult');
    expect(candidate.evidence).toContainEqual({ sourceSpanId: context?.localKey, quote: 'Result' });
    expect(candidate.sourceBinding?.structuredSlot).toBeUndefined();
  });

  it('复核指向另一行、复述了原件没有的限定字或原结果有未复述的限定字时保留待核', () => {
    const wrongRow = delimitedFixture();
    const neighbor = { sourceSpanId: 'neighbor', quote: null };
    wrongRow.reviewed.sourceExcerpts.push({ localKey: neighbor.sourceSpanId, pageSourceSpanId: pageId, role: 'finding',
      quote: '合成酶对照项｜↑｜8–16｜kU/L｜28.60', clarity: 'clear' });
    wrongRow.after.sourceBinding!.findingEvidence = [neighbor];
    expect(wrongRow.recover()).toBeUndefined();
    wrongRow.after.sourceBinding!.findingEvidence = [ref('printed-row')];
    wrongRow.after.evidence = [neighbor];
    expect(wrongRow.recover()).toBeUndefined();
    const writtenComparator = delimitedFixture();
    writtenComparator.after.value.rawText = '>28.60';
    expect(writtenComparator.recover()).toBeUndefined();
    const missingComparator = delimitedFixture();
    missingComparator.layout.rows[3]!.cells[4]!.text = '≤28.60';
    expect(missingComparator.recover()).toBeUndefined();
  });

  it('同行摘录互换实际结果和参考、重名或遮挡时不建立原行绑定', () => {
    const switched = delimitedFixture();
    for (const reading of [switched.reading, switched.reviewed]) {
      reading.sourceExcerpts.find(source => source.localKey === 'printed-row')!.quote = '合成酶项目｜↑｜28.60｜kU/L｜7–14';
    }
    expect(switched.recover()).toBeUndefined();
    const repeated = delimitedFixture();
    repeated.layout.rows[4]!.cells[0]!.text = repeated.candidate.originalName;
    expect(repeated.recover()).toBeUndefined();
    const obscured = delimitedFixture();
    delete obscured.layout.reviewTextCoverage;
    obscured.layout.nativeGlyphExclusions = [{ top: 65, bottom: 72 }];
    expect(obscured.recover()).toBeUndefined();
  });

  it('两次保留同一完整表头和单行时，整表列引用可由原印唯一结果列核对', () => {
    const { after, recover } = sharedFrameFixture();
    for (const retainSlot of [true, false]) {
      if (!retainSlot) delete after.sourceBinding!.structuredSlot;
      const proof = recover();
      if (!proof) throw new Error('缺少已核实的同行');
      expect(proof.candidateKeys).toEqual(['item']);
      const candidate = proof.reading.extraction.candidates[0]!;
      expect(candidate).toMatchObject({ value: { rawText: '28.60', comparator: 'eq' },
        unitRaw: 'kU/L', referenceRangeRaw: '7–14', reportedAbnormalFlag: 'high', clinicalDate: null });
      const result = candidate.sourceBinding!.findingEvidence[0]!;
      expect(proof.locations.get(result.sourceSpanId)).toEqual({ version: 1, top: 69, bottom: 69 });
      const context = proof.reading.sourceExcerpts.find(excerpt => excerpt.role === 'context');
      expect(candidate.evidence).toContainEqual({ sourceSpanId: context?.localKey, quote: 'Result' });
    }
  });

  it('双结果列、重名异单位和遮挡的原表不提供唯一列锚', () => {
    const twoColumns = sharedFrameFixture();
    twoColumns.layout.rows[2]!.cells.push(cell('结果', 512, 540));
    expect(twoColumns.recover()).toBeUndefined();
    const sameName = sharedFrameFixture();
    sameName.layout.rows[4]!.cells[0]!.text = sameName.candidate.originalName;
    sameName.layout.rows[4]!.cells[3]!.text = 'mU/L';
    expect(sameName.recover()).toBeUndefined();
    const masked = sharedFrameFixture();
    delete masked.layout.reviewTextCoverage;
    masked.layout.nativeGlyphExclusions = [{ top: 51, bottom: 53 }];
    expect(masked.recover()).toBeUndefined();
  });

  it('明确错列、错页、带比较符的原格和变化后的医疗字段均保留待核', () => {
    const wrongColumn = sharedFrameFixture();
    wrongColumn.after.sourceBinding!.structuredSlot!.columnEvidence = [ref('printed-row', 'Reference Range')];
    expect(wrongColumn.recover()).toBeUndefined();
    const wrongPage = sharedFrameFixture();
    for (const reading of [wrongPage.reading, wrongPage.reviewed]) {
      reading.sourceExcerpts.find(source => source.localKey === 'printed-row')!.pageSourceSpanId = 'another-page';
    }
    expect(wrongPage.recover()).toBeUndefined();
    const actualLimit = sharedFrameFixture();
    actualLimit.layout.rows[3]!.cells[4]!.text = '>28.60';
    expect(actualLimit.recover()).toBeUndefined();
    const changedUnit = sharedFrameFixture();
    changedUnit.after.unitRaw = 'mU/L';
    expect(changedUnit.recover()).toBeUndefined();
  });

  it('同页原字完整时可解析完整表头的列引用，并保留参考与检查日期', () => {
    const { reading, layout, candidate, header, row, proof } = fixture();
    const frame = reading.sourceExcerpts.find(source => source.localKey === 'printed-frame')!;
    const binding = candidate.sourceBinding!;
    const slot = binding.structuredSlot!;
    binding.findingEvidence = [ref(frame.localKey)];
    slot.rowEvidence = [ref(frame.localKey)];
    slot.columnEvidence = [ref(frame.localKey, header)];
    slot.component = { kind: 'quantitative', evidence: [ref(frame.localKey)] };
    const first = proof();
    expect(first?.candidateKeys).toEqual(['item']);
    expect(first?.reading.extraction.candidates[0]?.sourceBinding?.structuredSlot?.columnPosition?.label).toBe('检查结果');

    const shortHeader = header.slice(0, header.lastIndexOf('\t'));
    const shortRow = row.slice(0, row.lastIndexOf('\t'));
    slot.columnEvidence = [];
    frame.quote = shortHeader + '\n' + shortRow;
    expect(proof()).toBeUndefined();
    layout.rows[3]!.cells.pop();
    candidate.reportedAbnormalFlag = null;
    const rebound = proof()?.reading.extraction.candidates[0];
    expect(rebound).toMatchObject({ clinicalDate: day, referenceRangeRaw: candidate.referenceRangeRaw, value: candidate.value });
    slot.columnEvidence = [ref('other-column')];
    expect(proof()).toBeUndefined();
    slot.columnEvidence = [];
    const time = reading.extraction.reportMetadata!.times[0]!;
    time.role = 'report_issued';
    expect(proof()).toBeUndefined();
  });

  it('完整同行摘录允许不同间距，换成参考列或遮住结果行时保持待核', () => {
    const { reading, layout, layouts, limits, targets, row } = fixture();
    const candidate = reading.extraction.candidates[0]!;
    const slot = candidate.sourceBinding!.structuredSlot!;
    const context = reading.sourceExcerpts.find(source => source.localKey === 'printed-frame')!;
    context.quote = row.replaceAll('\t', '');
    candidate.sourceBinding!.findingEvidence = [ref('printed-frame')];
    slot.columnEvidence = [ref('printed-column')];
    expect(bindReviewedPdfTableRows(reading, layouts, targets, limits)?.candidateKeys).toEqual(['item']);
    slot.columnEvidence = [ref('other-column')];
    expect(bindReviewedPdfTableRows(reading, layouts, targets, limits)).toBeUndefined();
    slot.columnEvidence = [ref('printed-column')];
    delete layout.reviewTextCoverage;
    layout.nativeGlyphExclusions = [{ top: 66, bottom: 70 }];
    expect(bindReviewedPdfTableRows(reading, layouts, targets, limits)).toBeUndefined();
  });

  it('参考、单位印在结果前方时仍由表头和真实字格确定角色', () => {
    const { reading, layout, proof, candidate } = fixture();
    for (const { cells } of layout.rows.slice(2)) {
      const result = cells[1]!;
      const range = cells[3]!;
      cells[1] = cell(range.text, result.left, result.left + range.right - range.left);
      cells[3] = cell(result.text, range.left, range.left + result.right - result.left);
    }
    const frame = reading.sourceExcerpts.find(source => source.localKey === 'printed-frame')!;
    const printedRows = layout.rows.slice(2).map(row => row.cells.map(column => column.text).join('\t'));
    frame.quote = printedRows.slice(0, 2).join('\n');
    const slot = proof()?.reading.extraction.candidates[0]?.sourceBinding?.structuredSlot;
    expect(slot?.columnPosition).toEqual({ before: '项目名称\t参考值\t单位\t', label: '检查结果',
      after: ['\t提示', ...printedRows.slice(1)].join('\n') });
    candidate.sourceBinding!.structuredSlot!.columnEvidence = [ref('other-column')];
    expect(proof()).toBeUndefined();
  });

  it('对齐实际列宽和整行，结果与参考值相同时仍可唯一定位', () => {
    const { reading, candidate, layouts, limits, targets, row, header } = fixture();
    const baseline = structuredClone(reading);
    const corrected = bindReviewedPdfBandEvidence(reading, layouts, targets, limits)!;
    expect(reading).toEqual(baseline);
    const output = directOriginalReadingResultSchema.parse(corrected.reading);
    const manifest = manifestOf(output, corrected.locations);
    const rebound = output.extraction.candidates[0]!;
    expect(rebound.value).toEqual(candidate.value);
    expect(rebound).toMatchObject({ clinicalDate: day, unitRaw: candidate.unitRaw,
      referenceRangeRaw: candidate.referenceRangeRaw, reportedAbnormalFlag: 'low' });
    const finding = rebound.sourceBinding!.findingEvidence[0]!;
    const slot = rebound.sourceBinding!.structuredSlot!;
    expect(finding.quote).toBeNull();
    expect(manifest.spans.find(span => span.id === finding.sourceSpanId)?.quote).toBe(row);
    expect(slot.rowPosition?.row).toBe(row);
    expect(slot.columnPosition?.before + slot.columnPosition!.label + slot.columnPosition!.after).toMatch(header);
    expect(slot.columnPosition?.label).toBe('检查结果');
    expect(corrected.locations.get(finding.sourceSpanId)).toEqual({ version: 1, top: 69, bottom: 69 });
    expect(output.pageReadings[0]).toMatchObject({ status: 'partial',
      resultInventory: [{ sourceSpanId: finding.sourceSpanId, candidateKeys: ['item'] }] });
    const dated = rebound.evidence.find(evidence => evidence.quote === date)!;
    expect(corrected.locations.get(dated.sourceSpanId)).toEqual({ version: 1, top: 34, bottom: 34 });
    expect(evaluateDirectOriginalObservationCandidate(rebound, manifest, {
      personConsistent: true, overwritesUserLockedValue: false, reportMetadata: output.extraction.reportMetadata!, semanticPolicy: 'legacy'
    }).decision).toBe('accept');
    expect(resolveDirectOriginalSourceBinding(rebound, manifest).status).toBe('resolved');
  });

  it('相同结果属于两个不同项目时，使用两处实测坐标而非结果字符串分配来源', () => {
    const { reading, candidate, layout, proof, header, targets } = fixture();
    const other = structuredClone(candidate);
    const cells = layout.rows[4]!.cells;
    const row = cells.map(cell => cell.text).join('\t');
    targets.add('other');
    other.localKey = 'other';
    other.originalName = cells[0]!.text;
    other.referenceRangeRaw = cells[3]!.text;
    const frame = reading.sourceExcerpts[2]!;
    reading.sourceExcerpts.push({ ...frame, localKey: 'other-row', quote: row },
      { ...frame, localKey: 'other-frame', quote: header + '\n' + row });
    other.evidence = [ref('other-row')];
    const binding = other.sourceBinding!;
    binding.headingEvidence = [];
    binding.findingEvidence = [ref('other-row')];
    const slot = binding.structuredSlot!;
    slot.contextEvidence = [ref('other-frame')];
    slot.rowEvidence = [ref('other-frame', other.originalName)];
    reading.extraction.candidates.push(other);
    reading.pageReadings[0]!.resultInventory!.push({ sourceSpanId: 'other-row', candidateKeys: ['other'] });
    const corrected = proof()!;
    expect(corrected.candidateKeys).toEqual(['item', 'other']);
    const manifest = manifestOf(corrected.reading, corrected.locations);
    const bindings = corrected.reading.extraction.candidates.map(c => resolveDirectOriginalSourceBinding(c, manifest));
    expect(bindings.map(binding => binding.status)).toEqual(['resolved', 'resolved']);
    const [left, right] = bindings;
    expect(left?.status === 'resolved' && right?.status === 'resolved'
      && directOriginalPdfFindingRowsProvenDistinct(left.binding, right.binding)).toBe(true);
  });

  it('栏目、表头和整行同在一段时，校验完整栏目并仍引用核对过的初读摘录', () => {
    const { reading, candidate, layout, proof, header, row } = fixture();
    const result = { ...reading.sourceExcerpts[0]!, localKey: 'entire-row', quote: row };
    const frame = reading.sourceExcerpts[2]!;
    frame.quote = [layout.rows[1]!.cells.map(cell => cell.text).join('\t'), header, row].join('\n');
    reading.sourceExcerpts.push(result);
    const binding = candidate.sourceBinding!;
    binding.headingEvidence = [ref(frame.localKey)];
    binding.findingEvidence = [ref(result.localKey)];
    binding.structuredSlot!.rowEvidence = [ref('printed-name')];
    binding.structuredSlot!.columnEvidence = [ref('printed-column')];
    candidate.evidence = [ref(result.localKey), ref('printed-date')];
    reading.pageReadings[0]!.resultInventory![0]!.sourceSpanId = result.localKey;
    const fixed = proof()!;
    expect(fixed.candidateKeys).toEqual(['item']);
    expect(fixed.reading.extraction.candidates[0]!.evidence).toEqual(expect.arrayContaining([
      ref(frame.localKey), ref('printed-column'), ref('printed-name'), ref(result.localKey)
    ]));
    frame.quote = frame.quote.replace('合成栏目', '其他栏目');
    expect(proof()).toBeUndefined();
  });

  it('已复核整行引用允许把原有单位和结果列重新绑到实际字格', () => {
    const { reading, candidate, proof, row } = fixture();
    reading.sourceExcerpts.push({ ...reading.sourceExcerpts[0]!, localKey: 'entire-row', quote: row });
    const binding = candidate.sourceBinding!;
    binding.headingEvidence = [];
    binding.findingEvidence = [ref('entire-row')];
    const slot = binding.structuredSlot!;
    slot.contextEvidence = [ref('entire-row')];
    slot.rowEvidence = [ref('entire-row')];
    slot.axes = [{ kind: 'unit', evidence: [ref('entire-row')] }];
    slot.component = { kind: 'quantitative', evidence: [ref('entire-row')] };
    slot.columnPosition = { before: '', label: '结果', after: '' };
    candidate.evidence = [ref('entire-row'), ref('printed-date')];
    expect(proof()?.candidateKeys).toEqual(['item']);
    slot.columnPosition.label = '参考值';
    expect(proof()).toBeUndefined();
    slot.columnPosition.label = '结果';
    slot.axes[0]!.evidence = [ref('entire-row', '偏低')];
    expect(proof()).toBeUndefined();
  });

  it('复核错引标题时只恢复原字段和原引用一致且能由字格独立证实的初读行', () => {
    const { reading, layouts, limits, targets } = fixture();
    const reviewed = structuredClone(reading);
    reviewed.extraction.candidates[0]!.sourceBinding!.findingEvidence = [ref('printed-column')];
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)?.candidateKeys).toEqual(['item']);
    reviewed.sourceExcerpts[1]!.quote = '9';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
    reviewed.sourceExcerpts[1]!.quote = reading.sourceExcerpts[1]!.quote;
    reviewed.extraction.candidates[0]!.clinicalDate = '2026-04-04';
    expect(bindUnchangedInitialPdfRows(reading, reviewed, layouts, targets, limits)).toBeUndefined();
  });

  it('共用表框的清单只拆实际连续行中已经确证的候选', () => {
    const { reading, layout, layouts, limits, targets, candidate, row, header } = fixture();
    const peerRow = layout.rows[4]!.cells.map(cell => cell.text).join('\t');
    const frame = reading.sourceExcerpts.find(excerpt => excerpt.localKey === 'printed-frame')!;
    frame.quote = [layout.rows[0]!.cells[0]!.text, layout.rows[1]!.cells.map(cell => cell.text).join('\t'),
      header, row, peerRow].join(' ');
    const binding = candidate.sourceBinding!;
    binding.findingEvidence = [ref('entire-row')];
    binding.structuredSlot!.contextEvidence = [ref('entire-row')];
    binding.structuredSlot!.rowEvidence = [ref('entire-row')];
    candidate.evidence = [ref('entire-row'), ref('printed-date')];
    reading.sourceExcerpts.push({ ...frame, localKey: 'entire-row', quote: row });
    const peer = structuredClone(candidate);
    peer.localKey = 'peer';
    peer.originalName = layout.rows[4]!.cells[0]!.text;
    peer.referenceRangeRaw = '不同范围';
    reading.extraction.candidates.push(peer);
    reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: frame.localKey, candidateKeys: ['item', 'peer'] }];
    const fixed = bindReviewedPdfTableRows(reading, layouts, targets, limits);
    expect(fixed?.candidateKeys).toEqual(['item']);
    expect(fixed?.reading.pageReadings[0]!.resultInventory?.[0]).toEqual({ sourceSpanId: frame.localKey, candidateKeys: ['peer'] });
    expect(fixed?.reading.pageReadings[0]!.resultInventory?.[1]?.candidateKeys).toEqual(['item']);
    frame.quote = frame.quote.replace('合成组 ', '其他组 ');
    expect(bindReviewedPdfTableRows(reading, layouts, targets, limits)).toBeUndefined();
  });

  it('局部回包有未填写的可选轴时，两遍同一原值及其列证仍可独立核实', () => {
    const { reading: seeded, layouts, limits, targets } = fixture();
    const reading = directOriginalReadingResultSchema.parse(seeded);
    const echo = structuredClone(reading.extraction.candidates[0]!);
    const originalReadingHash = 'f'.repeat(64);
    const encoded = encodeDirectOriginalRepair({ schemaVersion: 1, documentId: reading.documentId, originalReadingHash,
      results: [{ targetId: 'item', action: 'replace', replacement: { nodeType: 'candidate', value: echo } }] });
    const body = (encoded.payload.rs as Array<{ rp: { va: { sb: { ss: { axs: unknown[]; cpos?: unknown } };
      dt: string | null } } }>)[0]!.rp.va;
    const response = { ...encoded, payload: { sv: 1, d: reading.documentId, oh: originalReadingHash,
      byTarget: { item: { nt: 'candidate', va: body } } } };
    expect(decodeDirectOriginalRepair(response, true).results[0]?.replacement).toEqual({ nodeType: 'candidate', value: echo });
    body.sb.ss.axs.push({ ty: 'time', ev: [] });
    expect(bindRepeatedPartialPdfRows(response, reading, layouts, targets, limits)?.candidateKeys).toEqual(['item']);
    body.dt = '2026-04-04';
    expect(bindRepeatedPartialPdfRows(response, reading, layouts, targets, limits)).toBeUndefined();
    body.dt = day;
    body.sb.ss.cpos = { bef: '', lbl: '参考值', aft: '' };
    expect(bindRepeatedPartialPdfRows(response, reading, layouts, targets, limits)).toBeUndefined();
  });

  it.each(['列头错位', '另一表同名', '另一表同名单元格未对齐', '不同日期', '日期角色', '样本', '单位', '参考值', '限定符',
    '候选错栏', '缺少原表头', '行段越界', '未证字形', '来源跨页', '无完整结果摘录', '清单共用', '重复候选'] as const)(
    '%s 时保持待核', issue => {
      const { reading, layout, candidate, baselines, proof, header, row } = fixture();
      const slot = candidate.sourceBinding!.structuredSlot!;
      switch (issue) {
        case '列头错位':
          slot.columnEvidence = [ref('other-column')];
          break;
        case '另一表同名':
        case '另一表同名单元格未对齐': {
          const duplicate = structuredClone(layout.rows).map(line => ({ ...line, baseline: line.baseline + 120 }));
          if (issue === '另一表同名单元格未对齐') duplicate[3]!.cells[1]!.left += 10;
          layout.rows.push(...duplicate);
          break;
        }
        case '不同日期':
          layout.rows[1]!.cells[1]!.text = '检查日期：2026-04-04';
          break;
        case '日期角色':
          reading.extraction.reportMetadata!.times[0]!.role = 'report_issued';
          break;
        case '样本':
          candidate.specimen = '另一标本';
          break;
        case '单位':
          candidate.unitRaw = 'x10^9/L';
          break;
        case '参考值':
          candidate.referenceRangeRaw = '<5';
          break;
        case '限定符':
          candidate.value = { kind: 'numeric', rawText: '5.00', decimal: '5.00', comparator: 'eq' };
          break;
        case '候选错栏':
          layout.rows[3]!.cells[1]!.text = '<8.00';
          break;
        case '缺少原表头':
          layout.rows.splice(2, 1);
          break;
        case '行段越界':
          baselines.delete(69);
          break;
        case '未证字形':
          delete layout.reviewTextCoverage;
          break;
        case '来源跨页':
          reading.sourceExcerpts[2]!.pageSourceSpanId = '另一原页';
          break;
        case '无完整结果摘录':
          reading.sourceExcerpts[2]!.quote = header + '\n' + row.replace('<5.00', '<5');
          break;
        case '清单共用':
          reading.pageReadings[0]!.resultInventory![0]!.candidateKeys.push('other');
          break;
        case '重复候选': {
          const other = structuredClone(candidate);
          other.localKey = 'other';
          const printed = reading.sourceExcerpts[0]!;
          reading.sourceExcerpts.push({ ...printed, localKey: 'name-copy' });
          reading.extraction.candidates.push(other);
          other.sourceBinding!.findingEvidence = [ref('name-copy')];
          reading.pageReadings[0]!.resultInventory!.push({ sourceSpanId: 'name-copy', candidateKeys: ['other'] });
          break;
        }
      }
      expect(proof()).toBeUndefined();
    });
});
