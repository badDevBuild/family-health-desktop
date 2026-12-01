import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it, vi } from 'vitest';
import { directOriginalReadingResultSchema, type DirectOriginalReadingResult, type DirectOriginalRepairTarget, type ObservationCandidate } from '@contracts';
import { prepareDirectOriginalReport, prepareOriginalSource, renderPdfPagesToPngs, type PdfTextLayout } from '@ingestion';
import { WorkspaceStore } from '@storage';
import { DirectOriginalExtractionPipeline } from './direct-original-extraction.js';
import { decodeDirectOriginalInput } from './direct-original-input.js';
import { encodeDirectOriginalReading, encodeDirectOriginalRepair } from './direct-original-wire.js';
import { bindNativePdfConditionReferences, bindPdfSummaryLiterals, bindPdfTableEvidence, bindReviewedDatedPdfBandRows, bindReviewedPdfBandEvidence, coversNativePdfTableBand, pendingPdfBandText,
  verifiedReviewedPdfBandPositions, verifiedRepeatedPdfSectionRows, verifyNativePdfAdviceBand, verifyNativePdfTableCandidates } from './direct-original-pdf-evidence.js';
import { isDirectOriginalExplicitNoResult } from './direct-original-no-result.js';
import { readPdfTableRows } from './direct-original-pdf-table.js';
import { inspectDirectOriginalCoverage } from './direct-original-coverage.js';

const pageId = 'synthetic-pdf-page';
const cell = (text: string, left: number, right: number) => ({ text, left, right });

describe('同页独立栏目复用同名行', () => {
  function repeatedSection() {
    const names = ['观察甲栏','观察乙栏'];
    const dates = ['2025-02-05','2025-02-06'];
    const values = ['可自行完成','需要协助完成'];
    const header = [cell('项目', 20, 40), cell('参考值', 85, 120), cell('检查结果', 160, 198), cell('单位', 252, 278)];
    const rows = names.flatMap((section,index) => {
      const top = 20 + index * 100;
      return [
        [cell('工作记录', 20, 63)],
        [cell(section, 20, 73), cell(`检查日期：${dates[index]}`, 85, 200), cell('检查医生：', 252, 289)],
        header.map(column=>({...column})),
        [cell('核对记事', 20, 60), cell(values[index]!, 160, 225)]
      ].map((cells,i) => ({ baseline:top+i*16, cells, ink: { top:top+i*16-8,bottom:top+i*16+2 } }));
    });
    const candidate = (index: number): ObservationCandidate => {
      const finding = { sourceSpanId:`finding-${index}`,quote:values[index]! };
      const heading = { sourceSpanId:`heading-${index}`,quote:'核对记事' };
      return { ...report().extraction.candidates[0]!, localKey:`result-${index}`, originalName:'核对记事',
        value:{ kind:'text',rawText:values[index]! }, unitRaw:null, referenceRangeRaw:null, method:null,
        specimen:null, clinicalDate:dates[index]!, evidence:[finding],
        sourceBinding:{headingEvidence:[heading],findingEvidence:[finding]} };
    };
    const original = report();
    original.extraction.reportMetadata = null;
    original.extraction.candidates = names.map((_,index)=>candidate(index));
    original.sourceExcerpts = names.flatMap((_,index) => [
      { localKey:`heading-${index}`,pageSourceSpanId:pageId,role:'heading',clarity:'clear',quote:'核对记事' },
      { localKey:`finding-${index}`,pageSourceSpanId:pageId,role:'finding',clarity:'clear',quote:values[index]! }
    ]);
    const reviewed = structuredClone(original);
    reviewed.extraction.candidates[1]!.clinicalDate = null;
    const layout: PdfTextLayout = { rows, orderedGlyphBaselines:rows.map(row=>row.baseline) };
    return { original,reviewed,layout, baselines:new Set(rows.map(row=>row.baseline)),keys:new Set(['result-0','result-1']) };
  }

  it('只记录各自原栏目与结果的位置，保留复核日期空缺', () => {
    const {original,reviewed,layout,baselines,keys} = repeatedSection();
    expect(readPdfTableRows(layout,false,true)).toHaveLength(2);
    const proof = verifiedRepeatedPdfSectionRows(original,reviewed,pageId,layout,baselines,keys);
    expect([...proof].map(([key,loc])=>[key,loc.top,loc.bottom])).toEqual([['finding-0',68,68],['finding-1',168,168]]);
    expect(reviewed.extraction.candidates[1]!.clinicalDate).toBeNull();
  });

  it.each(['同文不同栏','互换原摘录','同一结果引用','跨行段','遮挡','日期冲突','未复核'] as const)('%s 时不赋予位置', mode => {
    const {original,reviewed,layout,baselines,keys} = repeatedSection();
    if (mode === '同文不同栏') layout.rows[7]!.cells[1]!.text = layout.rows[3]!.cells[1]!.text;
    if (mode === '互换原摘录') reviewed.sourceExcerpts[3]!.quote = original.sourceExcerpts[1]!.quote;
    if (mode === '同一结果引用') reviewed.extraction.candidates[1]!.sourceBinding!.findingEvidence = reviewed.extraction.candidates[0]!.sourceBinding!.findingEvidence;
    if (mode === '跨行段') baselines.delete(168);
    if (mode === '遮挡') layout.orderedGlyphBaselines = layout.orderedGlyphBaselines!.filter(x=>x!==152);
    if (mode === '日期冲突') reviewed.extraction.candidates[1]!.clinicalDate='2025-02-07';
    if (mode === '未复核') keys.delete('result-1');
    expect(verifiedRepeatedPdfSectionRows(original,reviewed,pageId,layout,baselines,keys).size).toBe(0);
  });
});

describe('有日期栏目内拆分的原表引用', () => {
  function fixture() {
    const columns = [cell('项目', 20, 39), cell('参考值', 100, 135), cell('结果', 190, 210), cell('单位', 240, 260)];
    const date = '检查日期：2025-01-14';
    const row = [cell('甲项目', 20, 55), cell('3–8', 100, 120), cell('<2.8', 190, 220), cell('U/L', 240, 258)];
    const rows = [
      [cell('检查甲类', 20, 52)],
      [cell('单一栏目', 20, 59), cell(date, 100, 185), cell('检查医生：', 250, 294)],
      columns, row
    ].map((cells, index) => ({ cells, baseline: 20 + 17 * index, ink: { top: 12 + 17 * index, bottom: 22 + 17 * index } }));
    const layout: PdfTextLayout = { rows, orderedGlyphBaselines: rows.map(item => item.baseline) };
    const view = new Set(rows.map(line => line.baseline));
    const ref = (sourceSpanId: string) => ({ sourceSpanId, quote: null });
    const initial: DirectOriginalReadingResult = {
      schemaVersion: 1, documentId: 'synthetic-proof',
      sourceExcerpts: [
        { localKey: 'finding', quote: '<2.8', role: 'finding' },
        { localKey: 'heading', quote: '单一栏目', role: 'heading' },
        { localKey: 'name', quote: '甲项目', role: 'finding' },
        { localKey: 'column', quote: '结果', role: 'heading' },
        { localKey: 'context', quote: '项目\t参考值\t结果\t单位\n甲项目\t3–8\t<2.8\tU/L', role: 'context' }
      ].map(item => ({ ...item, pageSourceSpanId: pageId, clarity: 'clear' })) as DirectOriginalReadingResult['sourceExcerpts'],
      pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: [{ sourceSpanId: 'name', candidateKeys: ['c_a'] }] }],
      extraction: { schemaVersion: 1, documentId: 'synthetic-proof', coveredSourceSpanIds: [pageId],
        subject: { reportedName: null, confidence: 'absent', evidence: [] }, reportMetadata: null, candidates: [{
          localKey: 'c_a', originalName: '甲项目', standardNameCandidate: null,
          value: { kind: 'numeric', rawText: '<2.8', decimal: '2.8', comparator: 'lt' }, unitRaw: 'U/L', referenceRangeRaw: '3–8',
          reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null, clinicalDate: '2025-01-14',
          issues: [], evidence: [ref('finding')], sourceBinding: {
            headingEvidence: [ref('heading')], findingEvidence: [ref('finding')],
            structuredSlot: { version: 1, kind: 'table_cell', axes: [], component: null, contextEvidence: [ref('context')],
              rowEvidence: [ref('name')], columnEvidence: [ref('column')], rowPosition: { before: '', row: '甲项目', after: '' },
              columnPosition: { before: '参考值', label: '结果', after: '单位' } }
          }
        }] }
    };
    const reviewed = structuredClone(initial);
    const candidate = reviewed.extraction.candidates[0]!;
    candidate.evidence = [ref('name')];
    candidate.sourceBinding!.findingEvidence = [ref('name')];
    candidate.sourceBinding!.structuredSlot!.contextEvidence = [ref('name')];
    return { initial, reviewed, candidate, layout, view };
  }

  it('在重排的原表中保留比较符、参考列、日期和实际行来源', () => {
    const { initial, reviewed, layout, view } = fixture();
    const result = bindReviewedDatedPdfBandRows(initial, reviewed, pageId, layout, view, new Set(['c_a']));
    expect(result?.candidateKeys).toEqual(['c_a']);
    expect(result?.reading.extraction.candidates[0]?.value).toEqual(initial.extraction.candidates[0]?.value);
    expect(result?.reading.extraction.candidates[0]?.referenceRangeRaw).toBe('3–8');
    const finding = result?.reading.extraction.candidates[0]?.sourceBinding?.findingEvidence[0];
    expect(result?.locations.get(finding!.sourceSpanId)).toEqual({ version: 1, top: 71, bottom: 71 });
    expect(result?.reading.sourceExcerpts.find(item => item.localKey === finding?.sourceSpanId)?.quote).toBe('甲项目\t3–8\t<2.8\tU/L');
    expect(result?.reading.sourceExcerpts.some(item => item.role === 'date' && item.quote === '检查日期：2025-01-14')).toBe(true);
  });

  it.each(['相邻列', '重复原行', '遮挡', '另一日期', '另一页', '比较符改变', '错邻行'] as const)('%s 保留待核', mode => {
    const { initial, reviewed, candidate, layout, view } = fixture();
    const slot = candidate.sourceBinding!.structuredSlot!;
    if (mode === '相邻列') slot.columnPosition!.label = '参考值';
    if (mode === '错邻行') slot.rowPosition!.after = '不相邻的项目';
    if (mode === '重复原行') {
      const extra = { ...layout.rows[3]!, baseline: 88, ink: { top: 80, bottom: 90 } };
      layout.rows.push(extra); layout.orderedGlyphBaselines!.push(88); view.add(88);
    }
    if (mode === '遮挡') layout.orderedGlyphBaselines = [20, 37, 54];
    if (mode === '另一日期') layout.rows[1]!.cells[1]!.text = '检查日期：2025-01-15';
    if (mode === '另一页') reviewed.sourceExcerpts[2]!.pageSourceSpanId = 'other-page';
    if (mode === '比较符改变') candidate.value = { kind: 'numeric', rawText: '2.8', decimal: '2.8', comparator: 'eq' };
    expect(bindReviewedDatedPdfBandRows(initial, reviewed, pageId, layout, view, new Set(['c_a']))).toBeUndefined();
  });
});

describe('未指明候选日期的原表行', () => {
  function repeatedValueRows(reordered: boolean) {
    const names = ['合成间隔', '合成响应'];
    const value = '符合';
    const headings = reordered ? ['检验项目', '单位', '参考区间', '检测结果', '异常标志']
      : ['项目名称', '检查结果', '单位', '参考值', '提示'];
    const resultColumn = reordered ? 3 : 1;
    const units = ['秒', null];
    const printed = names.map((name, index) => reordered ? [name, units[index] ?? null, null, value, null]
      : [name, value, units[index] ?? null, null, null]);
    const positions = [20, 105, 185, 265, 345];
    const rowCells = (parts: Array<string | null>) => parts.flatMap((text, index) => text
      ? [cell(text, positions[index]!, positions[index]! + 32)] : []);
    const rows = [[cell('活动测量', 20, 59)],
      [cell('功能栏目', 20, 64), cell('检查日期：2025-03-04', 105, 220), cell('检查医生：', 265, 320)],
      rowCells(headings), ...printed.map(rowCells)].map((cells, index) => ({ cells, baseline: 20 + 16 * index,
      ink: { top: 13 + 16 * index, bottom: 22 + 16 * index } }));
    const layout: PdfTextLayout = { rows, orderedGlyphBaselines: rows.map(item => item.baseline) };
    const baselines = new Set(rows.slice(2).map(item => item.baseline));
    const rowText = printed.map(parts => parts.filter(Boolean).join(' '));
    const frameText = [headings.join(' '), ...rowText].join('\n');
    const ref = (sourceSpanId: string, quote: string | null = null) => ({ sourceSpanId, quote });
    const original = report();
    original.extraction.reportMetadata = null;
    original.sourceExcerpts = [{ localKey: 'frame', quote: [headings.join(' '), rowText[0]!].join('\n'), role: 'finding' },
      { localKey: 'result-column', quote: headings[resultColumn]!, role: 'heading' },
      ...rowText.map((quote, index) => ({ localKey: `row-${index}`, quote, role: 'finding' }))]
      .map(source => ({ ...source, pageSourceSpanId: pageId, clarity: 'clear' })) as DirectOriginalReadingResult['sourceExcerpts'];
    original.extraction.candidates = names.map((name, index): ObservationCandidate => ({
      localKey: `c_${index}`, originalName: name, standardNameCandidate: null,
      value: { kind: 'qualitative', rawText: value, category: null }, unitRaw: units[index]!, referenceRangeRaw: null,
      reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null, clinicalDate: null,
      issues: [], evidence: [ref(`row-${index}`, rowText[index]!)], sourceBinding: {
        headingEvidence: [ref('frame', headings[0]!)], findingEvidence: [ref(`row-${index}`, value)], structuredSlot: {
          version: 1, kind: 'table_cell', contextEvidence: [ref('frame', [headings.join(' '), ...rowText.slice(0, index + 1)].join('\n'))],
          rowEvidence: [ref(`row-${index}`, rowText[index]!)], columnEvidence: [ref('result-column', headings[resultColumn]!)],
          rowPosition: { before: rowText.slice(0, index).join('\n'), row: rowText[index]!, after: rowText[index + 1] ?? '' },
          columnPosition: { before: headings[resultColumn - 1]!, label: headings[resultColumn]!, after: headings[resultColumn + 1]! },
          axes: units[index] ? [{ kind: 'unit', evidence: [ref(`row-${index}`, units[index]!)] }] : [], component: null
        }
      }
    }));
    original.pageReadings = [{ sourceSpanId: pageId, status: 'read', resultInventory: names.map((_, index) =>
      ({ sourceSpanId: `row-${index}`, candidateKeys: [`c_${index}`] })) }];
    const reviewed = structuredClone(original);
    reviewed.sourceExcerpts[0]!.quote = frameText;
    for (const [index, candidate] of reviewed.extraction.candidates.entries()) {
      const binding = candidate.sourceBinding!;
      const slot = binding.structuredSlot!;
      binding.headingEvidence = [ref('frame')];
      binding.findingEvidence = candidate.evidence = [ref(`row-${index}`)];
      slot.contextEvidence = [ref(`row-${index}`)];
      slot.rowEvidence = [ref('frame')];
      slot.columnEvidence = [];
      delete slot.columnPosition;
      if (slot.axes.length) slot.axes[0]!.evidence = [ref(`row-${index}`)];
    }
    return { original, reviewed, layout, baselines, targets: new Set(['c_0', 'c_1']), resultColumn, positions };
  }

  it.each([false, true])('逐原格恢复重复的定性字面、保留不同栏序与未知日期（重排列为 %s）', reordered => {
    const { original, reviewed, baselines, layout, targets } = repeatedValueRows(reordered);
    const proof = bindReviewedDatedPdfBandRows(original, reviewed, pageId, layout, baselines, targets)!;
    expect(proof.candidateKeys).toEqual(['c_0', 'c_1']);
    const [a, b] = proof.reading.extraction.candidates;
    expect(a?.value).toEqual({ kind: 'qualitative', rawText: '符合', category: null });
    expect(b?.value).toEqual(a?.value);
    expect([a?.unitRaw, b?.unitRaw, a?.clinicalDate, b?.clinicalDate]).toEqual(['秒', null, null, null]);
    expect(proof.reading.sourceExcerpts.some(source => source.role === 'date')).toBe(false);
    expect([a, b].map(candidate => proof.locations.get(candidate!.sourceBinding!.findingEvidence[0]!.sourceSpanId)?.top))
      .toEqual([68, 84]);
  });

  it.each(['错引用行', '本格空白', '错列', '同名行', '原影遮挡', '栏目尾文字', '跨页帧'] as const)('%s 时同值也维持待核', problem => {
    const { original, reviewed, baselines, layout, resultColumn, positions } = repeatedValueRows(true);
    const old = original.extraction.candidates[0]!.sourceBinding!.structuredSlot!;
    const slot = reviewed.extraction.candidates[0]!.sourceBinding!.structuredSlot!;
    if (problem === '错引用行') reviewed.sourceExcerpts[2]!.quote = reviewed.sourceExcerpts[3]!.quote;
    if (problem === '本格空白') layout.rows[3]!.cells = layout.rows[3]!.cells.filter(cell => cell.left !== positions[resultColumn]);
    if (problem === '错列') old.columnPosition!.label = '参考区间';
    if (problem === '同名行') layout.rows[4]!.cells[0]!.text = layout.rows[3]!.cells[0]!.text;
    if (problem === '原影遮挡') layout.orderedGlyphBaselines = layout.orderedGlyphBaselines!.filter(n => n !== 68);
    if (problem === '栏目尾文字') old.rowPosition!.after = slot.rowPosition!.after = '他栏小结 符合';
    if (problem === '跨页帧') reviewed.sourceExcerpts[0]!.pageSourceSpanId = '另一原页';
    expect(bindReviewedDatedPdfBandRows(original, reviewed, pageId, layout, baselines, new Set(['c_0']))).toBeUndefined();
  });
});

const header = [cell('项目', 20, 40), cell('提示', 160, 180), cell('结果', 210, 230),
  cell('单位', 240, 260), cell('参考范围', 310, 350), cell('检测方法', 380, 420)];
const measurement = (name: string, result: string, annotation?: string) => [cell(name, 23, 65),
  ...(annotation ? [cell(annotation, 114, 165)] : []), cell(result, 220, 268), cell('5~9', 314, 335), cell('合成方法', 380, 420)];
const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [{ baseline: 30, cells: header },
  { baseline: 43, cells: measurement('合成项目甲', '7 U/L', '【标志】') },
  { baseline: 55, cells: measurement('合成项目乙', '8 U/L') }] };

function report(): DirectOriginalReadingResult {
  const finding = { sourceSpanId: 'finding', quote: null };
  const candidate: ObservationCandidate = { localKey: 'c_a', originalName: '合成项目乙', standardNameCandidate: null,
    value: { kind: 'numeric', rawText: '8 U/L', decimal: '8', comparator: 'eq' }, unitRaw: 'U/L',
    referenceRangeRaw: '5~9', reportedAbnormalFlag: null, specimen: '合成样本', method: '合成方法',
    bodySite: null, clinicalDate: '2026-01-23', evidence: [finding], issues: [],
    sourceBinding: { headingEvidence: [], findingEvidence: [finding], structuredSlot: {
      version: 1, kind: 'table_cell', contextEvidence: [{ sourceSpanId: pageId, quote: '整页' }],
      rowEvidence: [finding], columnEvidence: [], axes: [], component: { kind: 'narrative', evidence: [finding] }
    } }
  };
  return { schemaVersion: 1, documentId: 'd_a', pageReadings: [{ sourceSpanId: pageId, status: 'read',
    resultInventory: [{ sourceSpanId: finding.sourceSpanId, candidateKeys: ['c_a'] }] }],
  sourceExcerpts: [{ localKey: finding.sourceSpanId, pageSourceSpanId: pageId, clarity: 'clear', role: 'finding', quote: '合成项目乙 8 U/L 5~9' }],
  extraction: { schemaVersion: 1, documentId: 'd_a', subject: { confidence: 'absent', reportedName: null, evidence: [] },
    candidates: [candidate], coveredSourceSpanIds: [pageId] } };
}

describe('未用于修补的原表版式', () => {
  const columns = ['Result', 'Reference Range', 'Test', 'Method', 'Unit'];
  const printed = [
    ['<2.75', '0-14', 'Aldolase', 'Photometry', 'U/L'],
    ['<2.75', '0-11', 'Isocitrate', 'Enzymatic', 'U/L']
  ];
  const positions = [28, 115, 231, 342, 451];
  const cells = (fields: string[]) => fields.map((field, i) => cell(field, positions[i]!, positions[i]! + field.length * 5));
  const tableRows = [columns, ...printed].map((fields, i) => ({ baseline: 40 + 18 * i, cells: cells(fields) }));
  const rowFill = 'q 1 1 1 rg 18 88 492 16 re f Q';

  function unreviewedTable(fields = printed, sourcePageId = pageId): DirectOriginalReadingResult {
    const reading = report();
    reading.sourceExcerpts = [];
    reading.pageReadings = [{ sourceSpanId: sourcePageId, status: 'read', resultInventory: [] }];
    reading.extraction.coveredSourceSpanIds = [sourcePageId];
    reading.extraction.candidates = fields.map((row, i) => {
      const localKey = 'finding_' + i;
      const candidateKey = 'c_' + i;
      reading.sourceExcerpts.push({ localKey, role: 'finding', clarity: 'clear', pageSourceSpanId: sourcePageId, quote: row.join('\t') });
      reading.pageReadings[0]!.resultInventory!.push({ sourceSpanId: localKey, candidateKeys: [candidateKey] });
      const refs = [{ sourceSpanId: localKey, quote: null }];
      return { ...report().extraction.candidates[0]!, localKey: candidateKey, originalName: row[2]!, unitRaw: row[4]!,
        value: { kind: 'numeric', rawText: row[0]!, decimal: '2.75', comparator: 'lt' },
        referenceRangeRaw: row[1]!, method: row[3]!, clinicalDate: null, specimen: null, evidence: refs,
        sourceBinding: { headingEvidence: [], findingEvidence: refs,
          structuredSlot: { version: 1, kind: 'table_cell', contextEvidence: refs, rowEvidence: refs,
            columnEvidence: [], axes: [], component: null } } };
    });
    return reading;
  }

  function originalPdf(textRenderingMode = 0, paintRows: (rows: string[]) => string[] = rows => rows) {
    const rowCommands = tableRows.map(row => row.cells.map(({ text, left }) =>
      `BT /F1 9 Tf ${textRenderingMode} Tr ${left} ${150 - row.baseline} Td (${text}) Tj ET`).join('\n'));
    const commands = paintRows(rowCommands).join('\n');
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 520 150] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      return offset;
    });
    const xref = pdf.length;
    pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
      + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(pdf, 'ascii');
  }

  async function preparePdfJob(store: WorkspaceStore, bytes: Buffer) {
    const accountFingerprint = 'synthetic-holdout';
    const displayName = 'independent-holdout.pdf';
    const createdAt = '2026-01-29T00:00:00Z';
    const person = store.createPerson({ displayName: '合成成员' });
    const source = store.putSourceObject({ bytes, displayName, mediaType: 'application/pdf' });
    const { documentId } = store.registerImportedDocument({ sourceObjectId: source.id, personId: person.id, assignmentBasis: 'user_selected' });
    const { manifest } = await prepareOriginalSource({ bytes, sha256: source.sha256, sourceObjectId: source.id, displayName, createdAt, documentId });
    store.saveSourceManifest(manifest);
    const consentId = store.createManualProcessingConsent({ version: 1, accountFingerprint, personIds: [person.id], documentIds: [documentId] });
    store.createWaitingAuthBatch({ cutoff: createdAt, initialStatus: 'queued', consentId,
      groups: [{ personId: person.id, documentIds: [documentId], inputSignature: 'synthetic-pdf-holdout-job' }] });
    const job = store.claimNextQueuedJob('synthetic-holdout-runner', accountFingerprint)!;
    const modelId = 'gpt-6.1-sol';
    const attemptId = store.startJobAttempt(job.id, 'synthetic-runtime', modelId, 'medium');
    return { person, documentId, originalPageId: manifest.spans[0]!.id, modelId,
      guard: { jobId: job.id, attemptId, consentId, accountFingerprint } };
  }

  it('真实合成 PDF 中按原列头核实首列结果及同值不同项目，逐行保留限定符、单位和方法', async () => {
    const outputDirectory = mkdtempSync(join(tmpdir(), 'family-health-pdf-holdout-'));
    try {
      const [rendered] = await renderPdfPagesToPngs({ bytes: originalPdf(), pageNumbers: [1], outputDirectory,
        includeNativeText: true });
      expect(rendered?.textLayout?.reviewTextCoverage).toBe('native_glyphs');
      const layout = rendered!.textLayout!;
      expect(layout.rows.map(row => row.cells.map(cell => cell.text))).toEqual([columns, ...printed]);
      const reading = unreviewedTable();
      const layouts = new Map([[pageId, layout]]);
      const proof = verifyNativePdfTableCandidates(reading, layouts);
      expect(proof?.candidateKeys).toEqual(['c_0', 'c_1']);
      for (const [index, candidate] of proof!.reading.extraction.candidates.entries()) {
        const before = reading.extraction.candidates[index]!;
        const slot = candidate.sourceBinding!.structuredSlot!;
        const finding = candidate.sourceBinding!.findingEvidence[0]!;
        expect(candidate).toMatchObject({ originalName: before.originalName, value: before.value,
          unitRaw: before.unitRaw, referenceRangeRaw: before.referenceRangeRaw, method: before.method });
        expect(finding.quote).toBe('<2.75');
        expect(proof!.locations.get(finding.sourceSpanId)).toMatchObject({ top: tableRows[index + 1]!.baseline });
        expect(slot.columnPosition).toMatchObject({ label: 'Result', before: '' });
        expect(slot.rowPosition?.row).toBe(printed[index]!.join('\t'));
      }
      const rebound = bindReviewedPdfBandEvidence(reading, layouts, new Set(['c_1']),
        new Map([[pageId, new Set([40, 58, 76])]]));
      expect(rebound?.reading.extraction.candidates[0]!.value).toEqual(reading.extraction.candidates[0]!.value);
      expect(rebound?.reading.extraction.candidates[1]!.sourceBinding?.findingEvidence[0]!.quote).toBe('<2.75');
    } finally { rmSync(outputDirectory, { recursive: true, force: true }); }
  });

  it.each([
    { name: '先画背景', paint: (rows: string[], fill: string) => [fill, ...rows], hasInk: true, verified: true },
    { name: '后画遮罩', paint: (rows: string[], fill: string) => [...rows, fill], hasInk: false, verified: false },
    { name: '后画行外图形', paint: (rows: string[]) => [...rows, 'q 1 1 1 rg 18 10 492 16 re f Q'], hasInk: true, verified: true },
    { name: '表头和数据行间绘制', paint: ([header, ...data]: string[], fill: string) => [header!, fill, ...data],
      hasInk: true, verified: false }
  ])('真实 PDF 保留绘制顺序 ($name)', async ({ paint, hasInk, verified }) => {
    const outputDirectory = mkdtempSync(join(tmpdir(), 'family-health-pdf-visibility-'));
    try {
      const [rendered] = await renderPdfPagesToPngs({ bytes: originalPdf(0, rows => paint(rows, rowFill)),
        pageNumbers: [1], outputDirectory, includeNativeText: true });
      const layout = rendered!.textLayout!;
      expect(layout.rows.map(row => row.cells.map(cell => cell.text))).toEqual([columns, ...printed]);
      const image = await loadImage(readFileSync(rendered!.path));
      const pixels = createCanvas(image.width, image.height).getContext('2d');
      pixels.drawImage(image, 0, 0);
      const rowInk = pixels.getImageData(38, 94, 966, 28).data;
      expect(rowInk.some((value, index) => index % 4 === 0 && value < 245)).toBe(hasInk);
      const proof = verifyNativePdfTableCandidates(unreviewedTable(), new Map([[pageId, layout]]));
      expect(proof?.candidateKeys ?? []).toEqual(verified ? ['c_0', 'c_1'] : []);
    } finally { rmSync(outputDirectory, { recursive: true, force: true }); }
  });

  it.each(['可见', '后画遮罩', '不可见渲染文字'] as const)('普通处理路径把无法独立证实的行交回 P03 (%s)', async mode => {
    const rootDirectory = mkdtempSync(join(tmpdir(), 'family-health-holdout-pipeline-'));
    const store = new WorkspaceStore({ rootDirectory });
    try {
      const visible = mode === '可见';
      const bytes = originalPdf(mode === '不可见渲染文字' ? 3 : 0, rows => mode === '后画遮罩' ? [...rows, rowFill] : rows);
      const { person, documentId, originalPageId, modelId, guard } = await preparePdfJob(store, bytes);
      const original = unreviewedTable(printed, originalPageId);
      original.documentId = original.extraction.documentId = documentId;
      original.sourceExcerpts.push({ localKey: 'range_column', pageSourceSpanId: originalPageId,
        role: 'heading', clarity: 'clear', quote: 'Reference Range' });
      original.extraction.candidates[1]!.sourceBinding!.structuredSlot!.columnEvidence = [{ sourceSpanId: 'range_column', quote: null }];
      const candidateTargets: string[][] = [];
      const runtime = { runStructuredTurn: vi.fn(async (input: { prompt: string; imagePaths?: string[] }) => {
        if (input.prompt.startsWith('# DIRECT_ORIGINAL_P01')) {
          expect(input.imagePaths).toHaveLength(1);
          return { threadId: 'synthetic-holdout-1', turnId: 'synthetic-holdout-1', output: encodeDirectOriginalReading(original) };
        }
        expect(input.prompt).toMatch(/^# DIRECT_ORIGINAL_P03/u);
        if (input.prompt.includes('TABLE_REPAIR_REQUEST=')) {
          expect(input.imagePaths).toHaveLength(1);
          return { threadId: 'synthetic-holdout-table', turnId: 'synthetic-holdout-table', output: { tables: [], bindings: [] } };
        }
        const requestLine = input.prompt.split('\n').find(line => line.startsWith('REPAIR_REQUEST='))!;
        const request = decodeDirectOriginalInput('REPAIR_REQUEST', JSON.parse(requestLine.slice('REPAIR_REQUEST='.length))) as {
          originalReadingHash: string; targets: DirectOriginalRepairTarget[] };
        candidateTargets.push(request.targets.filter(target => target.nodeType === 'candidate').map(target => target.targetId));
        if (!visible) {
          expect(input.imagePaths).toHaveLength(1);
          expect(readFileSync(input.imagePaths![0]!).subarray(1, 4).toString('ascii')).toBe('PNG');
        }
        return { threadId: 'synthetic-holdout-2', turnId: 'synthetic-holdout-2',
          output: encodeDirectOriginalRepair({ schemaVersion: 1, documentId, originalReadingHash: request.originalReadingHash,
            results: request.targets.map(({ targetId }) => ({ targetId, action: 'unchanged', replacement: null })) }) };
      }) };
      const result = await new DirectOriginalExtractionPipeline(store, runtime, guard,
        { modelId, semanticReviewPolicy: 'model', repartitionTimedOutApiGroups: true, verifyOriginalPages: false }).process(documentId);
      expect(candidateTargets[0]).toEqual(visible ? ['c_1'] : ['c_0', 'c_1']);
      for (const targets of candidateTargets) expect(targets).toEqual(candidateTargets[0]);
      if (visible) {
        expect(result).toMatchObject({ status: 'partial', candidateCount: 1 });
        expect(store.listAcceptedObservations(person.id)[0]).toMatchObject({ originalName: 'Aldolase', rawText: '<2.75' });
      }
    } finally { store.close(); rmSync(rootDirectory, { recursive: true, force: true }); }
  });

  it.each([true, false])('普通任务只用可见 PDF 字形解决未证明的条件引用 (%s)', async visible => {
    const rootDirectory = mkdtempSync(join(tmpdir(), 'family-health-pdf-condition-'));
    const store = new WorkspaceStore({ rootDirectory });
    try {
      const finding = 'Aldolase <2.75 U/L';
      const quote = 'Procedure condition: synthetic control';
      const bytes = originalPdf(0, () => [
        `BT /F1 9 Tf 0 Tr 28 110 Td (${finding}) Tj ET`,
        `BT /F1 9 Tf ${visible ? 0 : 3} Tr 28 92 Td (${quote}) Tj ET`
      ]);
      const { person, documentId, originalPageId, modelId, guard } = await preparePdfJob(store, bytes);
      const original = unreviewedTable([printed[0]!], originalPageId);
      original.documentId = original.extraction.documentId = documentId;
      original.sourceExcerpts[0]!.quote = finding;
      const candidate = original.extraction.candidates[0]!;
      delete candidate.sourceBinding!.structuredSlot;
      candidate.method = candidate.referenceRangeRaw = null;
      candidate.clinicalContext = { version: 1, status: 'complete', conditions: [{ sourceSpanId: originalPageId, quote }] };
      const prepareOriginal = vi.fn(prepareDirectOriginalReport);
      let repairCount = 0;
      const runtime = { runStructuredTurn: vi.fn(async (input: { prompt: string; imagePaths?: string[] }) => {
        expect(input.imagePaths).toHaveLength(1);
        if (input.prompt.startsWith('# DIRECT_ORIGINAL_P01')) {
          expect(input.prompt.includes(quote)).toBe(visible);
          return { threadId: 'synthetic-condition-initial', turnId: 'synthetic-condition-initial', output: encodeDirectOriginalReading(original) };
        }
        expect(input.prompt).toMatch(/^# DIRECT_ORIGINAL_P03/u);
        const requestLine = input.prompt.split('\n').find(line => line.startsWith('REPAIR_REQUEST='))!;
        const request = decodeDirectOriginalInput('REPAIR_REQUEST', JSON.parse(requestLine.slice('REPAIR_REQUEST='.length))) as {
          originalReadingHash: string; targets: DirectOriginalRepairTarget[] };
        expect(request.targets.some(target => target.nodeType === 'candidate' && target.targetId === candidate.localKey)).toBe(true);
        const receipt = 'synthetic-condition-review-' + ++repairCount;
        return { threadId: receipt, turnId: receipt,
          output: encodeDirectOriginalRepair({ schemaVersion: 1, documentId, originalReadingHash: request.originalReadingHash,
            results: request.targets.map(({ targetId }) => ({ targetId, action: 'unchanged', replacement: null })) }) };
      }) };
      const result = await new DirectOriginalExtractionPipeline(store, runtime, guard,
        { modelId, prepareOriginal, semanticReviewPolicy: 'model', repartitionTimedOutApiGroups: true, verifyOriginalPages: false }).process(documentId);
      const prepared = await prepareOriginal.mock.results[0]!.value;
      expect(prepared.pdfPageTexts?.[0]?.nativeText).toContain(quote);
      expect(prepared.pdfPageTexts?.[0]?.layout?.reviewTextCoverage === 'native_glyphs').toBe(visible);
      expect(repairCount).toBeGreaterThan(0);
      const observations = store.listAcceptedObservations(person.id);
      if (visible) {
        expect(result).toMatchObject({ status: 'published', candidateCount: 1 });
        expect(observations[0]?.clinicalContext?.conditions[0]?.quote).toBe(quote);
      } else {
        expect(observations).toHaveLength(0);
        expect(result.status).not.toBe('published');
      }
    } finally { store.close(); rmSync(rootDirectory, { recursive: true, force: true }); }
  });

  it.each(['另一栏原字', '另一栏坐标'])('候选明确指向%s时保留原回执供复核', conflict => {
    const initial = report();
    const candidate = initial.extraction.candidates[0]!;
    candidate.clinicalDate = candidate.specimen = null;
    const slot = candidate.sourceBinding!.structuredSlot!;
    const layouts = new Map([[pageId, layout]]);
    expect(verifyNativePdfTableCandidates(initial, layouts)?.candidateKeys).toEqual([candidate.localKey]);
    const parsed = readPdfTableRows(layout)[0]!;
    if (conflict === '另一栏原字') {
      initial.sourceExcerpts.push({ localKey: 'original_range_label', clarity: 'clear', pageSourceSpanId: pageId,
        role: 'heading', quote: '参考范围' });
      slot.columnEvidence = [{ sourceSpanId: 'original_range_label', quote: null }];
    } else {
      const start = parsed.context.indexOf('参考范围');
      slot.columnPosition = { before: parsed.context.slice(0, start), label: '参考范围', after: parsed.context.slice(start + 4) };
    }
    expect(verifyNativePdfTableCandidates(initial, layouts)).toBeUndefined();
  });

  it.each(['同名同值的另一表', '叙述页', '字形越过下一列', '结果格与参考格同值'] as const)(
    '%s时仍交视觉复核', ambiguity => {
      const rows = structuredClone(tableRows);
      const first = [...printed[0]!];
      switch (ambiguity) {
        case '同名同值的另一表':
          rows.push(...tableRows.map(row => ({ ...row, baseline: row.baseline + 100 })));
          break;
        case '叙述页':
          rows[0]!.cells = [cell('This is a narrative about Aldolase.', 28, 235)];
          break;
        case '字形越过下一列':
          rows[1]!.cells[0]!.right = rows[0]!.cells[1]!.left + 1;
          break;
        case '结果格与参考格同值':
          first[1] = first[0]!;
          rows[1]!.cells = cells(first);
          break;
      }
      const layouts = new Map<string, PdfTextLayout>([[pageId, { rows, reviewTextCoverage: 'native_glyphs' }]]);
      const initial = unreviewedTable([first, printed[1]!]);
      const proof = verifyNativePdfTableCandidates(initial, layouts);
      expect(proof?.candidateKeys ?? []).not.toContain('c_0');
    });
});

describe('已复核的原生表格行位置', () => {
  function locatedFixture() {
    const reading = report();
    const candidate = reading.extraction.candidates[0]!;
    const ref = (sourceSpanId: string) => ({ sourceSpanId, quote: null });
    const department = '合成栏目甲';
    const date = '检查日期：2026-01-23';
    const columns = [cell('项目名称', 20, 64), cell('检查结果', 210, 250), cell('单位', 265, 285),
      cell('参考值', 315, 347), cell('提示', 370, 390), cell('检测方法', 420, 460)];
    const firstRow = [cell(candidate.originalName, 20, 80), cell('<0.25', 210, 235), cell('U/L', 265, 280),
      cell('0~1', 315, 336), cell('↑', 370, 379), cell('合成方法', 420, 463)];
    const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
      { baseline: 10, cells: [cell('合成上方标题甲', 20, 130)] },
      { baseline: 24, cells: [cell(department, 20, 90), cell(date, 180, 320), cell('检查医生：', 440, 510)] },
      { baseline: 38, cells: columns },
      { baseline: 52, cells: firstRow },
      { baseline: 95, cells: [cell('合成上方标题乙', 20, 130)] },
      { baseline: 109, cells: [cell('合成栏目乙', 20, 90), cell(date, 180, 320), cell('检查医生：', 440, 510)] },
      { baseline: 123, cells: columns },
      { baseline: 137, cells: firstRow.map((item, index) => index === 1 ? { ...item, text: '<0.15' } : item) }
    ] };
    candidate.value = { kind: 'numeric', rawText: '<0.25', decimal: '0.25', comparator: 'lt' };
    candidate.specimen = null;
    candidate.referenceRangeRaw = '0~1';
    candidate.reportedAbnormalFlag = 'high';
    candidate.sourceBinding = { headingEvidence: [ref('heading')], findingEvidence: [ref('finding')] };
    reading.sourceExcerpts[0]!.quote = '<0.25 U/L';
    reading.sourceExcerpts.push(
      { ...reading.sourceExcerpts[0]!, localKey: 'heading', role: 'heading', quote: department },
      { ...reading.sourceExcerpts[0]!, localKey: 'date', role: 'date', quote: date }
    );
    reading.pageReadings[0]!.status = 'partial';
    reading.extraction.reportMetadata = { reportKind: null, title: null, organization: null, campus: null, department: null,
      reportNumber: null, examItems: [], primaryClinicalTimeIndex: 0,
      times: [{ value: '2026-01-23', role: 'examined', precision: 'day', evidence: [ref('date')] }] };
    return { reading, layout, candidate };
  }

  it('用明确栏目、同行字段及日期确认部分已读页中的原位置', () => {
    const { reading, layout } = locatedFixture();
    const before = structuredClone(reading);
    expect(verifiedReviewedPdfBandPositions(reading, pageId, layout, new Set([52]), new Map()))
      .toEqual(new Map([['finding', { version: 1, top: 52, bottom: 52 }]]));
    expect(reading).toEqual(before);
  });

  it('嵌图和装饰位于表格区域外时才定位部分页的已复核行', () => {
    const { reading, layout } = locatedFixture();
    delete layout.reviewTextCoverage;
    layout.rows = layout.rows.map(row => ({ ...row, ink: { top: row.baseline - 10, bottom: row.baseline + 2 } }));
    layout.nativeGlyphExclusions = [{ top: 0, bottom: 11 }];
    const locate = () => verifiedReviewedPdfBandPositions(reading, pageId, layout, new Set([52]), new Map());
    expect(locate().get('finding')).toEqual({ version: 1, top: 52, bottom: 52 });
    delete layout.nativeGlyphExclusions;
    expect(locate().size).toBe(0);
    layout.nativeGlyphExclusions = [{ top: 30, bottom: 32 }];
    expect(locate().size).toBe(0);
    layout.nativeGlyphExclusions = [{ top: 51, bottom: 53 }];
    expect(locate().size).toBe(0);
  });

  it('同一候选的重复宣教标签仍是清单缺口，已复核的同一原行可独立定位', () => {
    const { reading, layout, candidate } = locatedFixture();
    const item = reading.pageReadings[0]!.resultInventory![0]!;
    const heading = reading.sourceExcerpts.find(source => source.localKey === 'heading')!;
    item.classification = { disposition: 'education', evidence: [{ sourceSpanId: heading.localKey, quote: heading.quote }],
      duplicateSourceSpanId: null };
    const reviewed = structuredClone(reading);
    const group = new Set([candidate.localKey]);
    const baselines = new Set([52]);
    const locate = () => verifiedRepeatedPdfSectionRows(reading, reviewed, pageId, layout, baselines, group);
    expect(locate().get('finding')).toEqual({ version: 1, top: 52, bottom: 52 });
    expect(reviewed.pageReadings).toEqual(reading.pageReadings);
    expect(inspectDirectOriginalCoverage(reviewed, 'model').issues).toContain('direct_original_inventory_classification_unproven');
    reviewed.extraction.candidates[0]!.unitRaw = 'mg/L';
    expect(locate().size).toBe(0);
    reviewed.extraction.candidates[0]!.unitRaw = candidate.unitRaw;
    reviewed.sourceExcerpts.find(source => source.localKey === 'heading')!.pageSourceSpanId = 'different-page';
    expect(locate().size).toBe(0);
  });

  it.each(['旁栏日期', '相邻分段', '不匹配单位', '缺印刷方法', '忽略标志', '改结果限定符', '同栏目同名', '遮挡摘录'] as const)(
    '%s 不能提供精确行位置', failure => {
      const { reading, layout, candidate } = locatedFixture();
      const baselines = new Set([52]);
      switch (failure) {
        case '旁栏日期': layout.rows[1]!.cells[1]!.text = '检查日期：2026-01-24'; break;
        case '相邻分段': baselines.delete(52); baselines.add(137); break;
        case '不匹配单位': candidate.unitRaw = 'mg/L'; break;
        case '缺印刷方法': candidate.method = null; break;
        case '忽略标志': candidate.reportedAbnormalFlag = null; break;
        case '改结果限定符': candidate.value.rawText = '0.25'; break;
        case '同栏目同名': layout.rows.splice(4, 0, { baseline: 66, cells: layout.rows[7]!.cells }); break;
        case '遮挡摘录': reading.sourceExcerpts[0]!.clarity = 'uncertain'; break;
      }
      expect(verifiedReviewedPdfBandPositions(reading, pageId, layout, baselines, new Map()).size).toBe(0);
    }
  );
});

function splitLabReport(recognition = '【深圳HR】') {
  const reading = report();
  const candidate = reading.extraction.candidates[0]!;
  const binding = candidate.sourceBinding!;
  const slot = binding.structuredSlot!;
  const ref = (sourceSpanId: string) => ({ sourceSpanId, quote: null });
  const quotedResult = '<=3.75E＋01';
  const unit = 'U/L';
  const method = '合成方法';
  const date = '采集时间：2026-01-23 08:05:00';
  const identity = '姓名：合成成员';
  const sampled = '2026-01-23';
  const layout: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
    { baseline: 7, cells: [cell(identity, 20, 94), cell('样本类型：合成样本', 175, 247)] },
    { baseline: 17, cells: [cell(date, 20, 175), cell('报告日期：2026-01-24', 245, 330)] },
    { baseline: 30, cells: [cell('检验项目', 49, 89), cell('结果', 256, 276), cell('单位', 330, 350),
      cell('检测下限', 389, 429), cell('检测方法', 485, 525)] },
    { baseline: 43, cells: [cell(candidate.originalName, 49, 85)] },
    { baseline: 46, cells: [cell(`${recognition}${quotedResult}`, 174, 274), cell(unit, 330, 356),
      cell('3.75E＋01', 391, 437), cell(method, 474, 539)] }
  ] };
  const table = readPdfTableRows(layout)[0]!;
  const excerpt = (localKey: string, role: DirectOriginalReadingResult['sourceExcerpts'][number]['role'], quote: string) =>
    ({ localKey, pageSourceSpanId: pageId, clarity: 'clear' as const, role, quote });
  reading.sourceExcerpts = [
    excerpt('finding', 'finding', quotedResult), excerpt('frame', 'finding', table.context.replace(/\s+/gu, ' ')),
    excerpt('name', 'finding', candidate.originalName), excerpt('column', 'heading', table.columnLabel),
    excerpt('unit', 'finding', unit), excerpt('method', 'finding', method), excerpt('identity', 'identity', identity),
    excerpt('sampled', 'date', date), excerpt('date-issued', 'date', '报告日期：2026-01-24')
  ];
  reading.extraction.subject = { confidence: 'explicit', reportedName: '合成成员', evidence: [ref('identity')] };
  reading.extraction.reportMetadata = { reportKind: null, title: null, organization: null, campus: null, department: null,
    reportNumber: null, examItems: [{ value: candidate.originalName, evidence: [ref('name')] }], primaryClinicalTimeIndex: 0,
    times: [{ value: sampled, role: 'sampled', precision: 'day', evidence: [ref('sampled')] },
      { value: '2026-01-24', role: 'report_issued', precision: 'day', evidence: [ref('date-issued')] }] };
  reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'frame', candidateKeys: [candidate.localKey] }];
  candidate.value = { kind: 'numeric', rawText: quotedResult, decimal: '37.5', comparator: 'lte' };
  candidate.referenceRangeRaw = null;
  candidate.evidence.push(ref('sampled'));
  binding.headingEvidence = [ref('name')];
  slot.rowEvidence = [ref('name')];
  slot.columnEvidence = [ref('column')];
  slot.contextEvidence = [ref('frame')];
  slot.axes = [{ kind: 'method', evidence: [ref('method')] }, { kind: 'unit', evidence: [ref('unit')] }];
  slot.component = { kind: 'quantitative', evidence: [ref('finding')] };
  return { reading, candidate, slot, layout, table };
}

describe('报告印刷的结果标记', () => {
  it.each(['【北港HR】', '【检验中心互认】'])('原字标记 %s 不依赖固定机构或地区', mark => {
    const { candidate, layout, reading } = splitLabReport(mark);
    const verified = verifyNativePdfTableCandidates(reading, new Map([[pageId, layout]]));
    expect(verified?.candidateKeys).toEqual([candidate.localKey]);
    const output = verified?.reading.extraction.candidates[0];
    expect(output?.value).toEqual(candidate.value);
    expect(output?.clinicalDate).toBe(candidate.clinicalDate);
    const findingId = output?.sourceBinding?.findingEvidence[0]?.sourceSpanId;
    expect(verified?.reading.sourceExcerpts.find(item => item.localKey === findingId)?.quote).toContain(mark);
  });

  it('相同坐标的普通括号限定词不可当成互认标记拆除', () => {
    const { candidate, reading, layout } = splitLabReport();
    const prefix = '【空腹】';
    layout.rows.at(-1)!.cells[0]!.text = prefix + candidate.value.rawText;
    expect(readPdfTableRows(layout).some(row => row.cells.annotation === prefix)).toBe(false);
    expect(verifyNativePdfTableCandidates(reading, new Map([[pageId, layout]]))).toBeUndefined();
  });
});

describe('复核后的单结果原生检验表', () => {
  function reviewedSingleResult() {
    const fixture = splitLabReport();
    const { reading, candidate, slot, table } = fixture;
    candidate.sourceBinding!.headingEvidence = [{ sourceSpanId: 'column', quote: table.columnLabel }];
    slot.contextEvidence = [{ sourceSpanId: 'frame', quote: '检测下限' }];
    slot.rowPosition = { before: '', row: '1', after: '' };
    slot.columnPosition = { before: '', label: table.columnLabel, after: '' };
    reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'identity', candidateKeys: [] },
      { sourceSpanId: 'name', candidateKeys: [candidate.localKey] }];
    return fixture;
  }

  it('按唯一原表行恢复项目和结果列，身份仍用于报告身份，采样日期与检测下限各守原用途', () => {
    const { reading, candidate, layout, table } = reviewedSingleResult();
    const result = bindPdfTableEvidence(reading, new Map([[pageId, layout]]), new Set([candidate.localKey]),
      true, undefined, undefined, { reviewedSplitLabPages: new Set([pageId]) })!;
    const corrected = directOriginalReadingResultSchema.parse(result.reading);
    expect(corrected.sourceExcerpts).toEqual(expect.arrayContaining(reading.sourceExcerpts));
    expect(corrected.extraction.subject).toEqual(reading.extraction.subject);
    const actual = corrected.extraction.candidates[0]!;
    expect(actual.value).toEqual(candidate.value);
    expect(actual.clinicalDate).toBe(candidate.clinicalDate);
    expect(actual.referenceRangeRaw).toBeNull();
    const heading = actual.sourceBinding!.headingEvidence[0]!;
    expect(heading.quote).toBe(candidate.originalName);
    const finding = actual.sourceBinding!.findingEvidence[0]!;
    expect(result.locations.get(finding.sourceSpanId)).toMatchObject({ top: table.baseline, bottom: table.baseline });
    expect(corrected.pageReadings[0]!.resultInventory).toEqual([{ sourceSpanId: finding.sourceSpanId, candidateKeys: [candidate.localKey] }]);
    expect(inspectDirectOriginalCoverage(corrected, 'model').issues).toEqual([]);
  });

  it.each(['缺实际复核', '相邻页的列头', '错误列头', '原表有并列同行', '采样日期冲突', '把检测下限当参考范围',
    '已有具体异行位置', '表框没有引文', '把相邻列的数字作为结果'] as const)('%s 时保留待核', scenario => {
    const { reading, candidate, layout, slot, table } = reviewedSingleResult();
    const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
    const reviewed = new Set([pageId]);
    switch (scenario) {
      case '缺实际复核': reviewed.clear(); break;
      case '相邻页的列头': sources.get('column')!.pageSourceSpanId = 'other-page'; break;
      case '错误列头':
        sources.get('column')!.quote = '单位';
        candidate.sourceBinding!.headingEvidence[0]!.quote = '单位';
        slot.columnEvidence[0]!.quote = '单位';
        break;
      case '原表有并列同行':
        layout.rows.push({ baseline: 60, cells: [cell(candidate.originalName, 49, 85), ...layout.rows.at(-1)!.cells] });
        break;
      case '采样日期冲突': candidate.clinicalDate = '2026-01-25'; break;
      case '把检测下限当参考范围': candidate.referenceRangeRaw = table.cells.detectionLimit!; break;
      case '已有具体异行位置': slot.rowPosition!.row = '另一合成项目'; break;
      case '表框没有引文': slot.contextEvidence[0]!.quote = '合成不存在的原句'; break;
      case '把相邻列的数字作为结果':
        sources.get('finding')!.quote = table.cells.detectionLimit!;
        candidate.value = { kind: 'numeric', rawText: table.cells.detectionLimit!, decimal: '37.5', comparator: 'eq' };
        break;
    }
    expect(bindPdfTableEvidence(reading, new Map([[pageId, layout]]), new Set([candidate.localKey]),
      true, undefined, undefined, { reviewedSplitLabPages: reviewed })).toBeUndefined();
  });
});

describe('原生 PDF 的分开摘录绑定到同一原表行', () => {
  it('保留原始摘录、采样日期和限值表达，使清单与实际结果行一致', () => {
    const { reading, candidate, layout, table } = splitLabReport();
    const layouts = new Map([[pageId, layout]]);
    const targets = new Set([candidate.localKey]);
    const checked = bindPdfTableEvidence(reading, layouts, targets);
    expect(checked).toBeDefined();
    const actual = checked!.reading.extraction.candidates[0]!;
    expect(actual.value).toEqual(candidate.value);
    expect(actual.clinicalDate).toBe(candidate.clinicalDate);
    expect(actual.referenceRangeRaw).toBeNull();
    expect(actual.unitRaw).toBe(candidate.unitRaw);
    expect(actual.method).toBe(candidate.method);
    expect(checked!.reading.extraction.subject).toEqual(reading.extraction.subject);
    expect(checked!.reading.extraction.reportMetadata).toEqual(reading.extraction.reportMetadata);
    expect(checked!.reading.sourceExcerpts).toEqual(expect.arrayContaining(reading.sourceExcerpts));
    const finding = actual.sourceBinding!.findingEvidence[0]!;
    expect(finding.quote).toBe(candidate.value.rawText);
    expect(checked!.locations.get(finding.sourceSpanId)).toMatchObject({ top: table.baseline, bottom: table.baseline });
    expect(checked!.reading.pageReadings[0]!.resultInventory)
      .toEqual([{ sourceSpanId: finding.sourceSpanId, candidateKeys: [candidate.localKey] }]);
    expect(verifyNativePdfTableCandidates(reading, layouts)?.reading).toEqual(checked!.reading);
    expect(bindPdfTableEvidence(reading, layouts, new Set())).toBeUndefined();
  });

  it.each(['已核同一原位', '同键不同原文', '同文缺原位', '同键已有候选'] as const)(
    '%s 时分配或复用可唯一引用的表格摘录', scenario => {
      const { reading, candidate, layout } = splitLabReport();
      const layouts = new Map([[pageId, layout]]);
      const initial = bindPdfTableEvidence(reading, layouts, new Set([candidate.localKey]))!;
      const contextKey = initial.reading.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!.sourceSpanId;
      const context = initial.reading.sourceExcerpts.find(source => source.localKey === contextKey)!;
      let existingLocations = initial.locations;
      if (scenario === '同键已有候选') {
        candidate.localKey = contextKey;
        reading.pageReadings[0]!.resultInventory![0]!.candidateKeys = [contextKey];
      } else {
        reading.sourceExcerpts.push({ ...context, quote: scenario === '同键不同原文' ? '合成其他原文' : context.quote });
        if (scenario === '同文缺原位') existingLocations = new Map();
      }
      const fixed = bindPdfTableEvidence(reading, layouts, new Set([candidate.localKey]), true, undefined, undefined,
        { existingLocations })!;
      const result = directOriginalReadingResultSchema.parse(fixed.reading);
      expect(result.sourceExcerpts).toEqual(expect.arrayContaining(reading.sourceExcerpts));
      const ref = result.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!;
      expect(ref.sourceSpanId === contextKey).toBe(scenario === '已核同一原位');
      expect(result.sourceExcerpts.find(source => source.localKey === ref.sourceSpanId)?.quote).toBe(context.quote);
      expect(fixed.locations.get(ref.sourceSpanId)).toEqual(initial.locations.get(contextKey));
    });

  it.each(['同名多行', '邻行结果格', '单位轴借相邻结果', '其它页表框', '其它页项目', '本页身份不符',
    '采样日期冲突', '错把签发日期作为主要时间', '候选省略单位', '原表缺单位', '抹去结果限定符',
    '检测下限误作参考范围', '摘录表框缺列', '清单重复', '上下文不清'] as const)('%s 时保留待核', failure => {
    const { reading, candidate, slot, layout, table } = splitLabReport();
    const source = (key: string) => reading.sourceExcerpts.find(item => item.localKey === key)!;
    const addNeighbor = (name: string, result: string) => {
      layout.rows.push({ baseline: 62, cells: [cell(name, 49, 125), cell(result, 256, 300), cell('U/L', 330, 357),
        cell('3.75E＋01', 391, 437), cell('另一方法', 474, 539)] });
      source('frame').quote = readPdfTableRows(layout)[0]!.context;
    };
    switch (failure) {
      case '同名多行': addNeighbor(candidate.originalName, '<=9'); break;
      case '邻行结果格':
        addNeighbor('合成项目丙', '<=9');
        source('finding').quote = '<=9';
        candidate.value = { kind: 'numeric', rawText: '<=9', decimal: '9', comparator: 'lte' };
        break;
      case '单位轴借相邻结果': slot.axes[1]!.evidence = [{ sourceSpanId: 'finding', quote: null }]; break;
      case '其它页表框': source('frame').pageSourceSpanId = 'next-page'; break;
      case '其它页项目': source('name').pageSourceSpanId = 'previous-page'; break;
      case '本页身份不符': layout.rows[0]!.cells[0]!.text = '姓名：另一合成成员'; break;
      case '采样日期冲突': layout.rows[1]!.cells[0]!.text = '采集时间：2026-01-24 08:05:00'; break;
      case '错把签发日期作为主要时间': reading.extraction.reportMetadata!.primaryClinicalTimeIndex = 1; break;
      case '候选省略单位': candidate.unitRaw = null; break;
      case '原表缺单位':
        layout.rows.at(-1)!.cells = layout.rows.at(-1)!.cells.filter(item => item.left !== 330);
        source('frame').quote = readPdfTableRows(layout)[0]!.context;
        break;
      case '抹去结果限定符':
        source('finding').quote = '3.75E＋01';
        candidate.value = { kind: 'numeric', rawText: '3.75E＋01', decimal: '37.5', comparator: 'eq' };
        break;
      case '检测下限误作参考范围': candidate.referenceRangeRaw = table.cells.detectionLimit!; break;
      case '摘录表框缺列': source('frame').quote = source('frame').quote.replace('检测下限 ', ''); break;
      case '清单重复': reading.pageReadings[0]!.resultInventory!.push({ sourceSpanId: 'frame', candidateKeys: [candidate.localKey] }); break;
      case '上下文不清': source('frame').clarity = 'uncertain'; break;
    }
    const layouts = new Map([[pageId, layout], ['previous-page', layout], ['next-page', layout]]);
    expect(bindPdfTableEvidence(reading, layouts, new Set([candidate.localKey]))).toBeUndefined();
    expect(verifyNativePdfTableCandidates(reading, layouts)).toBeUndefined();
  });
});

describe('PDF 内嵌文字的同页行列核对', () => {
  it('条件引用只绑定同一页唯一原句，忽略排版空格标记并保留区间', () => {
    const initial = report();
    const quote = '监测时间：2026/01/23 - 2026/01/26';
    initial.extraction.candidates[0]!.clinicalContext = { version: 1, status: 'complete', conditions: [{ sourceSpanId: pageId, quote }] };
    const native = '监测时间：2026/01/23 \u0001 - \u0001 2026/01/26 报告日期：2026/01/27';
    const result = bindNativePdfConditionReferences(initial, new Map([[pageId, native]]));
    expect(result?.reading.extraction.candidates[0]!.clinicalContext?.conditions)
      .toEqual([{ sourceSpanId: result?.added[0], quote }]);
    expect(result?.reading.sourceExcerpts.at(-1)).toMatchObject({ role: 'context', quote, pageSourceSpanId: pageId });
    expect(bindNativePdfConditionReferences(initial, new Map([['另一页', native]]))).toBeUndefined();
    expect(bindNativePdfConditionReferences(initial, new Map([[pageId, `${native}\n${native}`]]))).toBeUndefined();
    expect(bindNativePdfConditionReferences(initial, new Map([[pageId, native.replace('01/26', '01/28')]]))).toBeUndefined();
  });
  it('采样时间、样本和身份均有同页原字时，独立核对带阴阳性的检验行', () => {
    const initial = report();
    const candidate = initial.extraction.candidates[0]!;
    const identity = { sourceSpanId: 'identity', quote: null };
    const date = { sourceSpanId: 'date', quote: null };
    const specimen = '合成样本';
    const timestamp = '2026-01-23 08:05:00';
    candidate.specimen = specimen;
    candidate.value = { kind: 'numeric', rawText: '8(阴性)', decimal: '8', comparator: 'eq' };
    candidate.reportedAbnormalFlag = 'negative';
    delete candidate.sourceBinding!.structuredSlot;
    candidate.sourceBinding!.headingEvidence = [{ sourceSpanId: 'label', quote: null }];
    initial.extraction.subject = { reportedName: '合成成员', confidence: 'explicit', evidence: [identity] };
    initial.extraction.reportMetadata = { reportKind: null, title: null, organization: null, campus: null, department: null,
      reportNumber: null, examItems: [], primaryClinicalTimeIndex: 0,
      times: [{ value: '2026-01-23', role: 'sampled', precision: 'day', evidence: [date] }] };
    const source = initial.sourceExcerpts[0]!;
    source.quote = '8(阴性) U/L';
    initial.sourceExcerpts.push({ ...source, localKey: 'identity', role: 'identity', quote: '姓名：合成成员' },
      { ...source, localKey: 'date', role: 'date', quote: timestamp },
      { ...source, localKey: 'label', role: 'finding', quote: '合成项目乙' });
    initial.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'label', candidateKeys: [candidate.localKey] },
      { sourceSpanId: 'finding', candidateKeys: [] }];
    const rows = [{ baseline: 7, cells: [cell('姓名：合成成员', 20, 92), cell(`样本类型：${specimen}`, 175, 244)] },
      { baseline: 17, cells: [cell(`采集时间：${timestamp}`, 20, 175)] }, layout.rows[0]!,
      { baseline: 43, cells: [cell('合成项目乙', 23, 65), cell('8(阴性) U/L', 220, 268),
        cell('5~9', 314, 335), cell('合成方法', 380, 420)] }];
    const layouts = new Map<string, PdfTextLayout>([[pageId, { rows, reviewTextCoverage: 'native_glyphs' }]]);
    const verified = verifyNativePdfTableCandidates(initial, layouts);
    expect(verified?.candidateKeys).toEqual([candidate.localKey]);
    const output = verified?.reading.extraction.candidates[0];
    expect(output?.value).toEqual(candidate.value);
    expect(output?.clinicalDate).toBe(candidate.clinicalDate);
    expect(output?.specimen).toBe(specimen);
    expect(verified?.reading.pageReadings[0]?.resultInventory?.map(r => r.candidateKeys)).toEqual([[candidate.localKey]]);
    expect(verified?.reading.sourceExcerpts).toContainEqual(expect.objectContaining({ role: 'date', quote: `采集时间：${timestamp}` }));
    const bad = structuredClone(initial);
    bad.extraction.reportMetadata!.times[0]!.role = 'report_issued';
    expect(verifyNativePdfTableCandidates(bad, layouts)).toBeUndefined();
    bad.extraction.reportMetadata!.times[0]!.role = 'sampled';
    bad.extraction.subject.reportedName = '另一位合成成员';
    expect(verifyNativePdfTableCandidates(bad, layouts)).toBeUndefined();
    const duplicate = new Map<string, PdfTextLayout>([[pageId,
      { rows: [rows[0]!, rows[1]!, { ...rows[1]!, baseline: 23 }, ...rows.slice(2)], reviewTextCoverage: 'native_glyphs' }]]);
    expect(verifyNativePdfTableCandidates(initial, duplicate)).toBeUndefined();
  });

  it('检测下限独占一列，结果下方的排版基线可与唯一项目标签核对', () => {
    const rows = [{ baseline: 30, cells: [cell('检验项目', 49, 89), cell('结果', 256, 276), cell('单位', 330, 350),
      cell('检测下限', 389, 429), cell('检测方法', 485, 525)] },
    { baseline: 42, cells: [cell('合成项目', 49, 85)] },
    { baseline: 45, cells: [cell('【深圳HR】<5.00E＋02', 174, 274), cell('IU/mL', 330, 356),
      cell('5.00E＋02', 391, 437), cell('合成方法', 474, 539)] }];
    const parsed = readPdfTableRows({ rows });
    expect(parsed).toMatchObject([{ cells: { name: '合成项目', result: '<5.00E＋02', unit: 'IU/mL',
      annotation: '【深圳HR】', detectionLimit: '5.00E＋02', method: '合成方法' } }]);
    expect(parsed[0]!.cells).not.toHaveProperty('range');
    rows[2]!.baseline += 8;
    expect(readPdfTableRows({ rows })).toEqual([]);
  });

  it('PDF 合并了结果单位表头时按实际同格原文拆分数值和单位', () => {
    const rows = [{ baseline: 30, cells: [cell('检验项目', 30, 74), cell('结果 单位', 242, 288),
      cell('参考范围', 355, 399), cell('测试方法', 477, 521)] },
    { baseline: 47, cells: [cell('合成项目', 30, 151), cell('<2.50 U/L', 242, 290),
      cell('<5.0', 384, 402), cell('合成方法', 476, 530)] }];
    expect(readPdfTableRows({ rows })).toMatchObject([{ columnLabel: '结果 单位',
      cells: { name: '合成项目', result: '<2.50', unit: 'U/L', range: '<5.0', method: '合成方法' } }]);
    rows[1]!.cells[1] = cell('2.50 5.0', 242, 290);
    expect(readPdfTableRows({ rows })).toEqual([]);
    rows[1]!.cells[1] = cell('<2.50 U/L', 242, 355);
    expect(readPdfTableRows({ rows })).toEqual([]);
  });

  it('候选数值只有数字而分量引用带单位时，用同一原格核对并保留原数值', () => {
    const initial = report();
    const candidate = initial.extraction.candidates[0]!;
    candidate.value = { kind: 'numeric', rawText: '8', decimal: '8', comparator: 'eq' };
    const slot = candidate.sourceBinding!.structuredSlot!;
    slot.component = { kind: 'quantitative', evidence: [{ sourceSpanId: pageId, quote: '8 U/L' }] };
    const layouts = new Map([[pageId, layout]]);
    const corrected = bindPdfTableEvidence(initial, layouts, new Set([candidate.localKey]));
    expect(corrected?.reading.extraction.candidates[0]?.value).toEqual(candidate.value);
    expect(corrected?.reading.extraction.candidates[0]?.sourceBinding?.structuredSlot?.component?.evidence[0]?.quote).toBe('8');
    slot.component.evidence[0]!.quote = '8 IU/L';
    expect(bindPdfTableEvidence(initial, layouts, new Set([candidate.localKey]))).toBeUndefined();
  });

  it.each(['未及', '未检', '不检'] as const)('按原表结果格保留原字并区分观察和未做 (%s)', literal => {
    const before = report();
    const candidate = before.extraction.candidates[0]!;
    candidate.value = { kind: 'unknown', rawText: null, reason: 'original_blank' };
    candidate.unitRaw = candidate.referenceRangeRaw = candidate.specimen = candidate.method = candidate.clinicalDate = null;
    candidate.sourceBinding = { headingEvidence: candidate.evidence, findingEvidence: candidate.evidence };
    before.sourceExcerpts[0]!.quote = `${candidate.originalName} ${literal}`;
    const original: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [layout.rows[0]!, { baseline: 43,
      cells: [cell(candidate.originalName, 23, 65), cell(literal, 218, 232)] }] };
    const baselines = new Map([[pageId, new Set([43])]]);
    const fixed = verifyNativePdfTableCandidates(before, new Map([[pageId, original]]), baselines)!;
    expect(fixed.candidateKeys).toEqual([candidate.localKey]);
    const checked = fixed.reading.extraction.candidates[0]!;
    expect(checked.value).toEqual(literal === '未及' ? { kind: 'qualitative', rawText: literal, category: null }
      : { kind: 'unknown', rawText: literal, reason: 'not_performed' });
    expect(isDirectOriginalExplicitNoResult(checked, fixed.reading)).toBe(literal !== '未及');
    expect(coversNativePdfTableBand(fixed, { rows: original.rows.slice(1) })).toBe(true);
    expect(coversNativePdfTableBand(fixed, original)).toBe(false);
    original.rows[1]!.cells[1] = cell(literal, 315, 330);
    expect(verifyNativePdfTableCandidates(before, new Map([[pageId, original]]), baselines)).toBeUndefined();
  });

  it('有日期栏目可按真实表行修正标题挤进清单后的整体移位', () => {
    const before = report();
    const candidate = before.extraction.candidates[0]!;
    const dates = [{ value: '2026-01-23', role: 'examined' as const, precision: 'day' as const,
      evidence: [{ sourceSpanId: 'section', quote: null }] }];
    before.extraction.reportMetadata = { reportKind: null, title: null, organization: null, campus: null, department: null,
      reportNumber: null, encounterIdentifier: null, sampleIdentifiers: [], examItems: [], times: dates, primaryClinicalTimeIndex: 0 };
    candidate.value = { kind: 'qualitative', rawText: '未及', category: null };
    candidate.unitRaw = candidate.referenceRangeRaw = candidate.specimen = candidate.method = null;
    candidate.sourceBinding = { headingEvidence: dates[0]!.evidence, findingEvidence: candidate.evidence };
    before.sourceExcerpts[0]!.quote = '项目 结果\n合成项目乙 未及';
    before.sourceExcerpts.push({ ...before.sourceExcerpts[0]!, localKey: 'section', role: 'heading', quote: '合成栏目\n检查日期：2026-01-23' });
    before.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'section', candidateKeys: ['c_a'] },
      { sourceSpanId: 'finding', candidateKeys: ['phantom'] }];
    const rows = [{ baseline: 10, cells: [cell('合成栏目', 20, 60)] },
      { baseline: 20, cells: [cell('合成栏目', 20, 60), cell('检查日期：2026-01-23', 90, 160), cell('检查医生：合成', 180, 215)] },
      layout.rows[0]!, { baseline: 43, cells: [cell('合成项目乙', 23, 65), cell('未及', 218, 232)] }];
    const layouts = new Map<string, PdfTextLayout>([[pageId, { rows, reviewTextCoverage: 'native_glyphs' }]]);
    const baselines = new Map([[pageId, new Set(rows.map(row => row.baseline))]]);
    const fix = verifyNativePdfTableCandidates(before, layouts, baselines)!;
    const time = fix.reading.extraction.reportMetadata?.times[0];
    expect(time?.value).toBe(dates[0]!.value);
    expect(time?.evidence[0]?.quote).toBe('检查日期：2026-01-23');
    expect(fix.locations.get(time!.evidence[0]!.sourceSpanId)?.top).toBe(20);
    expect(fix.reading.pageReadings[0]?.resultInventory?.map(item => item.candidateKeys)).toEqual([['c_a']]);
    expect(coversNativePdfTableBand(fix, { rows })).toBe(true);
    rows[1]!.cells[1]!.text = '报告日期：2026-01-23';
    expect(verifyNativePdfTableCandidates(before, layouts, baselines)).toBeUndefined();
  });

  it('只从原有医生建议栏目保留完整原段，单列小标题不生成新检查结果', () => {
    const before = report();
    const candidate = before.extraction.candidates[0]!;
    candidate.value = { kind: 'qualitative', rawText: '合成标题', category: null };
    candidate.unitRaw = candidate.referenceRangeRaw = candidate.specimen = candidate.method = candidate.clinicalDate = null;
    candidate.sourceBinding = { headingEvidence: candidate.evidence, findingEvidence: candidate.evidence };
    before.sourceExcerpts[0]!.quote = '* 合成标题：\n请核对合成记录。';
    before.sourceExcerpts[0]!.role = 'instruction';
    before.sourceExcerpts.push({ ...before.sourceExcerpts[0]!, localKey: 'h', role: 'heading', quote: '医生建议' });
    const rows = [{ baseline: 10, cells: [cell('医生建议', 20, 60)], ink: { top: 4, bottom: 11 } },
      { baseline: 20, cells: [cell('*', 20, 25), cell('合成标题：', 30, 60)], ink: { top: 14, bottom: 21 } },
      { baseline: 30, cells: [cell('请核对合成记录。', 20, 90)], ink: { top: 24, bottom: 31 } }];
    const visible: PdfTextLayout = { rows, reviewTextCoverage: 'native_glyphs' };
    const fixed = verifyNativePdfAdviceBand(before, pageId, visible);
    expect(fixed?.reading.extraction.candidates[0]?.value).toEqual({ kind: 'text', rawText: '请核对合成记录。' });
    expect(fixed?.reading.sourceExcerpts[0]?.role).toBe('instruction');
    expect(fixed?.locations.get('finding')).toEqual({ version: 1, top: 30, bottom: 30 });
    expect(verifyNativePdfAdviceBand(before, pageId, { ...visible, rows: rows.slice(0, 2) })).toBeUndefined();
    expect(verifyNativePdfAdviceBand(before, pageId, { rows })).toBeUndefined();
    expect(verifyNativePdfAdviceBand(before, pageId, { rows, nativeGlyphExclusions: [{ top: 24, bottom: 29 }] })).toBeUndefined();
    expect(verifyNativePdfAdviceBand(before, pageId, { rows, nativeGlyphExclusions: [{ top: 45, bottom: 55 }] })?.candidateKeys).toEqual(['c_a']);
    rows[2]!.cells[0]!.text = '请继续核对其他记录。';
    expect(verifyNativePdfAdviceBand(before, pageId, visible)).toBeUndefined();
  });

  it('文字复核包只保留待核原行，找不到原句时保留原图路线', () => {
    const source = { localKey: 'e', pageSourceSpanId: pageId, role: 'finding' as const, clarity: 'clear' as const,
      quote: '合成项目乙 8 U/L' };
    const baselines = new Set([43]);
    const text = pendingPdfBandText(layout, baselines, [source]);
    expect(text).toContain('合成项目乙');
    expect(text).not.toContain('合成项目甲');
    expect(pendingPdfBandText(layout, baselines, [{ ...source, quote: '合成项目甲 7 U/L' }])).toBeUndefined();
    expect(pendingPdfBandText({ rows: layout.rows }, baselines, [source])).toBeUndefined();
  });
  it('原页和摘录唯一吻合才把模型的 normal 恢复成原报告用词', () => {
    const reading = report();
    const candidate = reading.extraction.candidates[0]!;
    candidate.value = { kind: 'qualitative', rawText: 'normal', category: 'normal' };
    reading.sourceExcerpts[0]!.quote = '合成项目乙 : 未见异常';
    const rows = [{ baseline: 30, cells: [cell('*', 10, 15), cell('合成项目乙:', 20, 60), cell('未见异常', 70, 100)],
      ink: { top: 20, bottom: 31 } }];
    const visible: PdfTextLayout = { rows, reviewTextCoverage: 'native_glyphs' };
    const pages = new Map([[pageId, visible]]);
    const fixed = bindPdfSummaryLiterals(reading, pages);
    expect(fixed.extraction.candidates[0]!.value).toEqual({ kind: 'qualitative', rawText: '未见异常', category: 'normal' });
    expect(fixed.sourceExcerpts).toBe(reading.sourceExcerpts);
    expect(bindPdfSummaryLiterals(reading, new Map([[pageId, { ...visible, rows: [...rows, ...rows] }]]))).toBe(reading);
    expect(bindPdfSummaryLiterals(reading, new Map([[pageId, { rows }]]))).toBe(reading);
    expect(bindPdfSummaryLiterals(reading, new Map([[pageId, { rows, nativeGlyphExclusions: [{ top: 24, bottom: 30 }] }]]))).toBe(reading);
    expect(bindPdfSummaryLiterals(reading, new Map([[pageId, { rows, nativeGlyphExclusions: [{ top: 48, bottom: 52 }] }]])))
      .toEqual(fixed);
    reading.sourceExcerpts[0]!.quote = '合成项目甲 : 未见异常';
    expect(bindPdfSummaryLiterals(reading, pages)).toBe(reading);
  });

  it('仅用同页完整原格代替纯数值字段的模型核对，日期和缺失列保留原有流程', () => {
    const reading = report();
    const candidate = reading.extraction.candidates[0]!;
    const pages = new Map([[pageId, layout]]);
    expect(verifyNativePdfTableCandidates(reading, pages)).toBeUndefined();
    candidate.specimen = candidate.clinicalDate = null;
    const checked = verifyNativePdfTableCandidates(reading, pages);
    expect(checked?.candidateKeys).toEqual(['c_a']);
    expect(checked?.locations.size).toBe(2);
    candidate.referenceRangeRaw = null;
    expect(verifyNativePdfTableCandidates(reading, pages)).toBeUndefined();
  });
  it('只补缺引用的候选，保持相邻行实际标记、空栏和医疗字段', () => {
    const before = report();
    const copy = structuredClone(before);
    const rows = readPdfTableRows(layout);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.cells.annotation).toBe('【标志】');
    expect(rows[1]?.cells.annotation).toBeUndefined();
    const fix = bindPdfTableEvidence(before, new Map([[pageId, layout]]), new Set(['c_a']))!;
    const result = fix.reading.extraction.candidates[0]!;
    const binding = result.sourceBinding!;
    expect(binding.structuredSlot?.component?.kind).toBe('quantitative');
    const location = fix.locations.get(binding.findingEvidence[0]!.sourceSpanId);
    expect(location).toEqual({ version: 1, top: 55, bottom: 55 });
    expect(result).toEqual({ ...copy.extraction.candidates[0], evidence: result.evidence, sourceBinding: binding });
    expect(fix.reading.pageReadings[0]?.resultInventory?.[0]?.sourceSpanId).toBe(binding.findingEvidence[0]?.sourceSpanId);
    expect(before).toEqual(copy);
  });

  it.each([['左', null], [null, '左'], ['左', '左']] as const)(
    '行名侧别仅保留在原文行名中 (%s / %s)', (specimen, bodySite) => {
      const reading = report();
      const candidate = reading.extraction.candidates[0]!;
      candidate.originalName = '合成项目(左)';
      candidate.specimen = specimen;
      candidate.bodySite = bodySite;
      const source = reading.sourceExcerpts[0]!;
      source.quote = '合成项目(左) 8 U/L 5~9';
      const leftAligned: PdfTextLayout = { reviewTextCoverage: 'native_glyphs', rows: [
        layout.rows[0]!,
        { baseline: 43, cells: measurement('合成项目(左)', '8 U/L') }
      ] };
      const bind = () => bindReviewedPdfBandEvidence(reading, new Map([[pageId, leftAligned]]), new Set([candidate.localKey]),
        new Map([[pageId, new Set([43])]]));
      const fixed = bind()!;
      const bound = fixed.reading.extraction.candidates[0]!;
      expect(bound).toMatchObject({ originalName: candidate.originalName, value: candidate.value, specimen: null, bodySite: null });
      expect(bound.sourceBinding?.structuredSlot?.rowEvidence[0]?.quote).toBe(candidate.originalName);
      expect(candidate).toMatchObject({ specimen, bodySite });
      if (specimen) {
        candidate.specimen = '右';
        expect(bind()).toBeUndefined();
        candidate.specimen = '合成采样类型';
        expect(bind()).toBeUndefined();
        candidate.specimen = specimen;
        leftAligned.rows.unshift({ baseline: 15, cells: [cell('标本类型：合成样本', 20, 165)] });
        expect(bind()).toBeUndefined();
      }
      delete leftAligned.reviewTextCoverage;
      expect(bind()).toBeUndefined();
    });

  it('原摘录连同两个真实列头一起引用时，能按实际行列恢复该条结果的出处', () => {
    const before = report();
    const literal = '项目 结果\n合成项目乙 8 U/L 5~9 合成方法';
    before.sourceExcerpts[0]!.quote = literal;
    before.extraction.candidates[0]!.evidence[0]!.quote = literal;
    const pages = new Map([[pageId, layout]]);
    const corrected = bindPdfTableEvidence(before, pages, new Set(['c_a']));
    const after = corrected?.reading.extraction.candidates[0];
    expect(corrected?.locations.get(after!.evidence[0]!.sourceSpanId)).toEqual({ version: 1, top: 55, bottom: 55 });
    expect(after?.value).toEqual(before.extraction.candidates[0]?.value);
    expect(after?.evidence[0]?.quote).toBe('合成项目乙\t8 U/L\t5~9\t合成方法');
    before.sourceExcerpts[0]!.quote = '项目 提示\n合成项目乙 8 U/L 5~9 合成方法';
    before.extraction.candidates[0]!.evidence[0]!.quote = before.sourceExcerpts[0]!.quote;
    expect(bindPdfTableEvidence(before, pages, new Set(['c_a']))).toBeUndefined();
  });

  it('延续表格的行段可共用原表表头，明确的原词只在本行段内恢复缺少的行列依据', () => {
    const before = report();
    const item = before.extraction.candidates[0]!;
    item.value = { kind: 'qualitative', rawText: '未见异常', category: null };
    item.unitRaw = item.referenceRangeRaw = item.specimen = item.method = item.clinicalDate = null;
    item.sourceBinding = { findingEvidence: item.evidence, headingEvidence: [{ ...item.evidence[0]!, quote: item.originalName }] };
    before.sourceExcerpts[0]!.quote = '合成项目乙 未见异常';
    const original: PdfTextLayout = { reviewTextCoverage: 'native_glyphs',
      rows: [layout.rows[0]!, { baseline: 43, cells: [cell('合成项目乙', 23, 65), cell('未见异常', 218, 232)] }] };
    const layouts = new Map([[pageId, original]]);
    expect(bindPdfTableEvidence(before, layouts, new Set(['c_a']), false, new Map([[pageId, new Set([30])]]))).toBeUndefined();
    const result = bindPdfTableEvidence(before, layouts, new Set(['c_a']), false, new Map([[pageId, new Set([43])]]));
    const source = result?.reading.extraction.candidates[0]!.sourceBinding;
    expect(source?.structuredSlot?.kind).toBe('table_cell');
    expect(result?.locations.get(source!.findingEvidence[0]!.sourceSpanId)).toEqual({ version: 1, top: 43, bottom: 43 });
    expect(source?.headingEvidence[0]?.sourceSpanId).not.toBe(source?.findingEvidence[0]?.sourceSpanId);
    expect(verifyNativePdfTableCandidates(before, layouts, new Map([[pageId, new Set([43])]]))?.candidateKeys).toEqual(['c_a']);
  });

  it.each(['wrong_page', 'wrong_unit', 'wrong_value', 'duplicate_label', 'shared_excerpt'] as const)(
    '保留无法在同页唯一核对的结果 (%s)', kind => {
      const before = report();
      const pages = structuredClone(layout);
      if (kind === 'wrong_unit') pages.rows[2]!.cells[1]!.text = '8 mg/dL';
      if (kind === 'wrong_value') pages.rows[2]!.cells[1]!.text = '18 U/L';
      if (kind === 'duplicate_label') pages.rows.push({ baseline: 68, cells: measurement('合成项目乙', '6 U/L') });
      if (kind === 'shared_excerpt') before.extraction.candidates.push({ ...before.extraction.candidates[0]!, localKey: 'c_b' });
      expect(bindPdfTableEvidence(before, new Map([[kind === 'wrong_page' ? 'other' : pageId, pages]]), new Set(['c_a']))).toBeUndefined();
    });

  it('完整同页表格可以纠正逐项编号错位，缺行时保留原清单', () => {
    const before = report();
    const first = structuredClone(before.extraction.candidates[0]!);
    first.localKey = 'c_b';
    first.originalName = '合成项目甲';
    first.value = { kind: 'numeric', rawText: '7 U/L', decimal: '7', comparator: 'eq' };
    const firstRef = { sourceSpanId: 'first-finding', quote: null };
    first.evidence = [firstRef];
    first.sourceBinding!.findingEvidence = [firstRef];
    first.sourceBinding!.structuredSlot!.rowEvidence = [firstRef];
    first.sourceBinding!.structuredSlot!.component = { kind: 'quantitative', evidence: [firstRef] };
    before.sourceExcerpts.push({ localKey: 'first-finding', pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: '合成项目甲 7 U/L 5~9' });
    before.extraction.candidates.push(first);
    before.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'finding', candidateKeys: ['c_b'] },
      { sourceSpanId: firstRef.sourceSpanId, candidateKeys: ['c_a'] }];
    const fixed = bindPdfTableEvidence(before, new Map([[pageId, layout]]), new Set(['c_a', 'c_b']))!;
    expect(fixed.reading.pageReadings[0]!.resultInventory).toEqual(fixed.reading.extraction.candidates.map(candidate => ({
      sourceSpanId: candidate.sourceBinding!.findingEvidence[0]!.sourceSpanId, candidateKeys: [candidate.localKey]
    })));
    expect(bindPdfTableEvidence(before, new Map([[pageId, { rows: layout.rows.slice(0, 2) }]]), new Set(['c_a', 'c_b']))).toBeUndefined();
  });

  it('同页相同小结按真实栏目定位，原断言及清单不动', () => {
    const before = report();
    const candidate = before.extraction.candidates[0]!;
    const binding = candidate.sourceBinding!;
    const finding = before.sourceExcerpts[0]!;
    candidate.originalName = '合成项目乙小结';
    candidate.value = { kind: 'text', rawText: '合成结果' };
    candidate.unitRaw = candidate.referenceRangeRaw = candidate.method = null;
    candidate.sourceBinding = { findingEvidence: binding.findingEvidence, headingEvidence: binding.findingEvidence };
    finding.quote = '合成项目乙\n小结\n合成结果';
    const headings = [cell('项目名称', 23, 60), cell('检查结果', 210, 250),
      cell('单位', 310, 330), cell('参考值', 380, 410), cell('提示', 450, 470)];
    const block = (title: string, y: number) => [
      { baseline: y, cells: [cell(title, 23, 70), cell('检查日期：2026-01-23', 210, 275)] },
      { baseline: y + 16, cells: headings },
      { baseline: y + 32, cells: [cell('小结', 23, 43), cell('合成结果', 210, 255)] }
    ];
    const rows = [...block('合成项目甲', 30), ...block('合成项目乙', 110)];
    const visible: PdfTextLayout = { rows, reviewTextCoverage: 'native_glyphs' };
    const fix = bindPdfTableEvidence(before, new Map([[pageId, visible]]), new Set([candidate.localKey]))!;
    const after = fix.reading.extraction.candidates[0]!;
    const heading = after.sourceBinding!.headingEvidence[0]!;
    expect(fix.locations.get(heading.sourceSpanId)).toEqual({ version: 1, top: 110, bottom: 110 });
    expect(fix.reading.sourceExcerpts.find(item => item.localKey === heading.sourceSpanId)?.quote).toBe('合成项目乙');
    expect(after.sourceBinding?.findingEvidence).toEqual([{ sourceSpanId: finding.localKey, quote: '合成结果' }]);
    expect(after.value).toEqual(candidate.value);
    expect(fix.reading.pageReadings).toEqual(before.pageReadings);
    expect(bindPdfTableEvidence(before, new Map([[pageId, { ...visible, rows: [...rows, ...block('合成项目乙', 190)] }]]),
      new Set([candidate.localKey]))).toBeUndefined();
    expect(bindPdfTableEvidence(before, new Map([[pageId, { ...visible, rows: rows.slice(0, 3) }]]),
      new Set([candidate.localKey]))).toBeUndefined();
    expect(bindPdfTableEvidence(before, new Map([[pageId, { rows }]]), new Set([candidate.localKey]))).toBeUndefined();
  });
});
