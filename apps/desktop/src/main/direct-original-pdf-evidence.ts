import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate, PdfTextLocation, ReportMetadataCandidate } from '@contracts';
import { calendarDateOccurrences, hasUniqueDirectOriginalReference, isDirectOriginalConditionSourceRole, normalizedDirectOriginalAbnormalFlag, numericValueConsistent,
  parseDirectOriginalPrintedNumber, stableHash } from '@core';
import { nativeReviewGlyphsCover, type PdfTextLayout, type PdfTextRow } from '@ingestion';
import { removePdfMonitoringEndpointTimes, restoreCgmMonitoringPeriod } from './direct-original-cgm-context.js';
import { isPdfTableHeader, isPrintedLabRecognitionMark, readPdfTableRows, tableText, type PdfTableRow } from './direct-original-pdf-table.js';
import { bindReviewedPdfTableRows } from './direct-original-reviewed-pdf-table.js';

export type PdfEvidenceCorrection = { reading: DirectOriginalReadingResult; locations: Map<string, PdfTextLocation>; splitLabRows?: true };
type NativePdfVerification = PdfEvidenceCorrection & { candidateKeys: string[]; contextBaselines?: ReadonlySet<number> };
type EvidenceRef = ObservationCandidate['evidence'][number];
type AddPdfExcerpt = (pageId: string, quote: string, role: DirectOriginalSourceExcerpt['role'], top: number, bottom?: number) => string;
type NativeLabFields = { date: EvidenceRef; dateText: string; dateBaseline: number; specimen: string; specimenBaseline: number;
  headingIds: ReadonlySet<string>; useRowHeading: boolean; sources: ReadonlyMap<string, DirectOriginalSourceExcerpt> };

function sameField(actual: string | null | undefined, expected: string | null | undefined): boolean {
  return tableText(actual ?? '') === tableText(expected ?? '');
}

function rowWithTableLabels(row: PdfTableRow): string {
  return `${row.nameLabel} ${row.columnLabel} ${row.text}`;
}

function compactPdfText(value: string): string {
  return tableText(value).replace(/\s/gu, '');
}

/** 模型按原列头复述单行时，只接受与原表逐列重组完全相同的一串字。 */
function exactLabelledTableRow(row: PdfTableRow, quote: string): boolean {
  return Boolean(row.labelledText && compactPdfText(row.labelledText) === compactPdfText(quote));
}

/** 复核已指明的条件只有页号时，把本页唯一对应的原文落成可引用摘录。 */
export function bindNativePdfConditionReferences(reviewed: DirectOriginalReadingResult, pages: ReadonlyMap<string, string>,
  firstReading?: DirectOriginalReadingResult) {
  const restored = firstReading ? restoreCgmMonitoringPeriod(reviewed, firstReading, pages) : undefined;
  const withoutEndpoints = removePdfMonitoringEndpointTimes(restored ?? reviewed, pages);
  const reading = withoutEndpoints ?? restored ?? reviewed;
  // 有些 PDF 用 U+0001 标记已有的排版空格。保留数值、日期与区间符号。
  const spacingMarker = new RegExp(`(?<=\\s)${String.fromCharCode(1)}(?=\\s)`, 'gu');
  const byPage = new Map([...pages].map(([key, value]) => [key, value.replace(spacingMarker, ' ')]));
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const added = new Map<string, DirectOriginalSourceExcerpt>();
  const candidates = reading.extraction.candidates.map(candidate => {
    const context = candidate.clinicalContext;
    if (!context || context.status !== 'complete') return candidate;
    const conditions = context.conditions.map(ref => {
      const page = byPage.get(ref.sourceSpanId);
      const quote = ref.quote;
      if (!page || !hasUniqueDirectOriginalReference(page, quote)) return ref;
      const localKey = `pdf_condition_${stableHash([ref.sourceSpanId, quote]).slice(0, 40)}`;
      if (sources.has(localKey)) return ref;
      added.set(localKey, { localKey, pageSourceSpanId: ref.sourceSpanId, role: 'context', clarity: 'clear', quote });
      return { ...ref, sourceSpanId: localKey };
    });
    return { ...candidate, clinicalContext: { ...context, conditions } };
  });
  if (!added.size && !restored && !withoutEndpoints) return;
  return { added: [...added.keys()], reading: { ...reading, sourceExcerpts: [...reading.sourceExcerpts, ...added.values()],
    extraction: { ...reading.extraction, candidates } } };
}

// U+0001 只在两侧已有空白时按排版空格处理。保留行边界和数值内部的原字。
const pdfSpacingMarker = new RegExp(`(?<=[ \\t])${String.fromCharCode(1)}(?=[ \\t])`, 'gu');
const withoutPdfSpacingMarker = (value: string): string => value.replace(pdfSpacingMarker, ' ');

const tirStates = ['高', '正常', '低'] as const;
type TirState = typeof tirStates[number];
const tirHeading = /^TIR(?: \d{1,2})? 葡萄糖目标范围内时间$/u;
const tirHeadingWords = 'TIR 葡萄糖目标范围内时间';
const pdfLabel = (line: string) => tableText(line).replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');

function readTirValueLine(line: string) {
  const value = /^(高|正常|低)\s*(\d+(?:\.\d+)?%)\s*\(((?:\d+h)?\d+min)\)$/u.exec(tableText(line));
  return value ? { state: value[1] as TirState, value: value[2]!, duration: value[3]! } : undefined;
}

type TirValueLine = NonNullable<ReturnType<typeof readTirValueLine>>;
const sameTirValueLine = (left: TirValueLine | undefined, right: TirValueLine) =>
  left?.state === right.state && left.value === right.value && left.duration === right.duration;

function nativeTirSection(text: string) {
  const lines = withoutPdfSpacingMarker(text).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const headings = lines.flatMap((line, index) => tirHeading.test(pdfLabel(line)) ? [index] : []);
  if (headings.length !== 1) return;
  const headingIndex = headings[0]!;
  const values = lines.map(readTirValueLine);
  const sectionIndexes = values.flatMap((_value, index) =>
    tirStates.every((state, offset) => values[index + offset]?.state === state) ? [index] : []);
  const sectionIndex = sectionIndexes[0];
  if (sectionIndexes.length !== 1 || sectionIndex === undefined || sectionIndex <= headingIndex) return;
  const rows = new Map<TirState, { measurement: TirValueLine; legend: string; range: string }>();
  for (const [offset, state] of tirStates.entries()) {
    const measurement = values[sectionIndex + offset]!;
    const legendIndex = sectionIndex + tirStates.length + 2 * offset;
    const legend = lines[legendIndex];
    const rangeLine = lines[legendIndex + 1];
    if (!legend || !rangeLine || values.filter(value => sameTirValueLine(value, measurement)).length !== 1) return;
    const condition = /^(高|正常|低)\s*\([<>≤≥]?(\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)\s*mmol\/L\)$/u.exec(pdfLabel(legend));
    const range = /^[<>≤≥]?(\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?)?)\s*mmol\/L 参考值\(([<>≤≥]\d+(?:\.\d+)?%)\)$/u.exec(pdfLabel(rangeLine));
    // 两侧图例可以有不同的边界符号。只比较完整阈值，原比较符保留在引用中。
    if (condition?.[1] !== state || !range?.[2] || condition[2] !== range[1]) return;
    rows.set(state, { measurement, legend: `${legend}\n${rangeLine}`, range: range[2] });
  }
  return { heading: lines[headingIndex]!, rows };
}

/** 按 PDF 原文把误引另一行的 TIR 标题指回独立栏目。完整状态行、时长及同名参考值都须唯一对应。 */
export function bindNativePdfIntervalHeadings(reading: DirectOriginalReadingResult, pages: ReadonlyMap<string, string>) {
  const sections = new Map<string, NonNullable<ReturnType<typeof nativeTirSection>>>();
  for (const page of reading.pageReadings) {
    const text = pages.get(page.sourceSpanId);
    const section = page.status === 'read' && text ? nativeTirSection(text) : undefined;
    if (section) sections.set(page.sourceSpanId, section);
  }
  if (!sections.size) return;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const added = new Map<string, DirectOriginalSourceExcerpt>();
  const add = (pageSourceSpanId: string, role: 'heading' | 'context', quote: string): EvidenceRef => {
    const sourceSpanId = `pdf_interval_${stableHash([pageSourceSpanId, role, quote]).slice(0, 40)}`;
    added.set(sourceSpanId, { localKey: sourceSpanId, pageSourceSpanId, role, quote, clarity: 'clear' });
    return { sourceSpanId, quote: null };
  };
  const candidates = reading.extraction.candidates.map(candidate => {
    const binding = candidate.sourceBinding;
    const heading = binding?.headingEvidence[0];
    const finding = binding?.findingEvidence[0];
    if (!binding || binding.structuredSlot || binding.headingEvidence.length !== 1 || binding.findingEvidence.length !== 1
      || !heading || !finding || heading.sourceSpanId === finding.sourceSpanId || !heading.quote
      || [heading, finding].some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null)
      || pdfLabel(heading.quote) !== tirHeadingWords || candidate.value.kind !== 'numeric' || candidate.value.comparator !== 'eq'
      || candidate.unitRaw !== '%' || candidate.reportedAbnormalFlag !== null || candidate.method !== null
      || candidate.bodySite !== null || candidate.specimen !== null) return candidate;
    const source = sources.get(finding.sourceSpanId);
    const headingSource = sources.get(heading.sourceSpanId);
    if (!source || source.role !== 'finding' || source.clarity !== 'clear' || headingSource?.role !== 'finding'
      || headingSource.clarity !== 'clear' || source.pageSourceSpanId !== headingSource.pageSourceSpanId
      || !hasUniqueDirectOriginalReference(headingSource.quote, heading.quote)) return candidate;
    const section = sections.get(source.pageSourceSpanId);
    const measurement = readTirValueLine(source.quote);
    const measured = measurement && section?.rows.get(measurement.state);
    const formerHeadingRow = tableText(headingSource.quote);
    const headingQuote = tableText(heading.quote);
    const otherMeasurement = formerHeadingRow.startsWith(headingQuote + ' ')
      ? readTirValueLine(formerHeadingRow.slice(headingQuote.length)) : undefined;
    const otherMeasured = otherMeasurement && section?.rows.get(otherMeasurement.state);
    if (!section || !measurement || !measured || !otherMeasurement || !otherMeasured || otherMeasurement.state === measurement.state
      || !sameTirValueLine(measurement, measured.measurement) || !sameTirValueLine(otherMeasurement, otherMeasured.measurement)
      || finding.quote !== null && !sameTirValueLine(readTirValueLine(finding.quote), measurement)
      || pdfLabel(candidate.originalName) !== `TIR ${measurement.state}`
      || !sameField(candidate.value.rawText, measurement.value) || !sameField(candidate.referenceRangeRaw, measured.range)) return candidate;

    const headingRef = add(source.pageSourceSpanId, 'heading', section.heading);
    const legendRef = add(source.pageSourceSpanId, 'context', measured.legend);
    return { ...candidate, evidence: [...candidate.evidence, legendRef], sourceBinding: { ...binding,
      headingEvidence: [{ ...heading, ...headingRef }] } };
  });
  if (!added.size) return;
  const addedExcerpts = [...added.values()].filter(excerpt => !sources.has(excerpt.localKey));
  return { added: addedExcerpts.map(excerpt => excerpt.localKey), reading: { ...reading,
    sourceExcerpts: [...reading.sourceExcerpts, ...addedExcerpts], extraction: { ...reading.extraction, candidates } } };
}

function readAdviceBand(layout: PdfTextLayout) {
  const [heading, ...rest] = layout.rows;
  const first = heading?.cells[0];
  if (heading?.cells.length !== 1 || first?.text !== '医生建议') return;
  const headlines: PdfTextRow[] = [];
  const paragraphs: { titles: PdfTextRow[]; lines: PdfTextRow[] }[] = [];
  let titles: PdfTextRow[] = [];
  let lines: PdfTextRow[] = [];
  let last = heading;
  for (const [index, row] of rest.entries()) {
    const cell = row.cells[0];
    if (!cell) return;
    if (index === rest.length - 1 && row.cells.length === 1 && /^\d{1,3}$/u.test(cell.text)
      && cell.left > first.left + 40 && row.baseline - last.baseline > 25) break;
    if (Math.abs(cell.left - first.left) > 2) return;
    if (/^\*[^*]+:$/u.test(compactPdfText(row.cells.map(item => item.text).join(' ')))) {
      if (lines.length) {
        paragraphs.push({ titles, lines });
        titles = [];
        lines = [];
      }
      titles.push(row);
      headlines.push(row);
    } else {
      if (!titles.length || row.cells.length !== 1 || row.baseline - last.baseline > 25) return;
      lines.push(row);
    }
    last = row;
  }
  if (!lines.length) return;
  paragraphs.push({ titles, lines });
  if (paragraphs.some(({ lines }) => !/[。！？]$/u.test(lines.at(-1)!.cells[0]!.text))) return;
  return { heading, headlines, paragraphs };
}

/** 只处理完整可定位的“医生建议”行段。列表标题留作上下文，段落逐字保留为报告医生原话。 */
export function verifyNativePdfAdviceBand(reading: DirectOriginalReadingResult, pageId: string, layout: PdfTextLayout) {
  const band = readAdviceBand(layout);
  const page = reading.pageReadings[0];
  const { candidates, subject, reportMetadata } = reading.extraction;
  if (!band || reading.pageReadings.length !== 1 || page?.sourceSpanId !== pageId || page.status !== 'read'
    || page.resultInventory?.length !== candidates.length || subject.evidence.length || reportMetadata
    || !nativeReviewGlyphsCover(layout, band.heading.baseline, layout.rows.at(-1)!.baseline)) return;
  const section = reading.sourceExcerpts.filter(source => source.role === 'heading' && source.clarity === 'clear'
    && source.pageSourceSpanId === pageId && sameField(source.quote, '医生建议'));
  if (section.length !== 1) return;
  const headingId = section[0]!.localKey;
  const rowText = (row: PdfTextRow) => row.cells.map(cell => cell.text).join(' ');
  const compactRows = (rows: PdfTextRow[]) => compactPdfText(rows.map(rowText).join('\n'));
  const locations = new Map<string, PdfTextLocation>([[headingId, { version: 1, top: band.heading.baseline, bottom: band.heading.baseline }]]);
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const kept: ObservationCandidate[] = [];
  const inventory: NonNullable<typeof page.resultInventory> = [];
  const matchedParagraphs = new Set<number>();
  const used = new Set([headingId]);
  for (const candidate of candidates) {
    const ref = candidate.sourceBinding?.findingEvidence[0];
    const source = ref && sources.get(ref.sourceSpanId);
    const originalRow = page.resultInventory.find(item => item.sourceSpanId === source?.localKey
      && !item.classification && item.candidateKeys.length === 1 && item.candidateKeys[0] === candidate.localKey);
    const refs = [...candidate.evidence, ...(candidate.sourceBinding?.headingEvidence ?? []), ...(candidate.sourceBinding?.findingEvidence ?? [])];
    if (!source || !originalRow || used.has(source.localKey) || source.pageSourceSpanId !== pageId || source.clarity !== 'clear'
      || candidate.sourceBinding?.findingEvidence.length !== 1 || candidate.sourceBinding.structuredSlot
      || candidate.clinicalContext || candidate.clinicalDate || candidate.unitRaw || candidate.referenceRangeRaw || candidate.bodySite
      || candidate.method || candidate.specimen || candidate.issues.some(issue => issue.code.startsWith('blocking_'))
      || refs.some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
        || ref.sourceSpanId !== source.localKey && ref.sourceSpanId !== headingId
        || ref.quote !== null && !hasUniqueDirectOriginalReference(sources.get(ref.sourceSpanId)!.quote, ref.quote))) return;
    used.add(source.localKey);
    const quote = compactPdfText(source.quote);
    const headlines = band.headlines.filter(row => compactRows([row]) === quote);
    if (source.role === 'finding' && headlines.length === 1) {
      const row = headlines[0]!;
      sources.set(source.localKey, { ...source, quote: rowText(row), role: 'heading' });
      locations.set(source.localKey, { version: 1, top: row.baseline, bottom: row.baseline });
      continue;
    }
    const matches = band.paragraphs.flatMap(({ titles, lines }, index) => {
      const body = compactRows(lines);
      return quote === body || titles.some((_, i) => quote === compactRows(titles.slice(i)) + body) ? [index] : [];
    });
    const match = matches[0];
    if (source.role !== 'instruction' || matches.length !== 1 || match === undefined || matchedParagraphs.has(match)) return;
    const { titles, lines } = band.paragraphs[match]!;
    const rawText = lines.map(rowText).join('');
    const topics = titles.map(row => rowText(row).replace(/^\*\s*|\s*[:：]$/gu, ''));
    const finding = { sourceSpanId: source.localKey, quote: rawText };
    sources.set(source.localKey, { ...source, quote: rawText });
    locations.set(source.localKey, { version: 1, top: lines[0]!.baseline, bottom: lines.at(-1)!.baseline });
    matchedParagraphs.add(match);
    inventory.push(originalRow);
    kept.push({ ...candidate, originalName: `医生建议（${topics.join('、')}）`, standardNameCandidate: null, reportedAbnormalFlag: null,
      value: { kind: 'text', rawText }, evidence: [finding],
      sourceBinding: { findingEvidence: [finding], headingEvidence: [{ sourceSpanId: headingId, quote: '医生建议' }] } });
  }
  if (matchedParagraphs.size !== band.paragraphs.length || reading.sourceExcerpts.some(source => !used.has(source.localKey))) return;
  return { locations, candidateKeys: kept.map(candidate => candidate.localKey), reading: { ...reading,
    sourceExcerpts: [...sources.values()], pageReadings: [{ ...page, resultInventory: inventory }],
    extraction: { ...reading.extraction, candidates: kept } } };
}

const printedSummaryLiterals: Readonly<Record<string, readonly string[]>> = {
  normal: ['未见异常', '未见明显异常', '正常'], high: ['偏高', '升高'], low: ['偏低', '降低']
};

/** 原页及对应摘录一致时恢复原词，避免将模型内的分类词存为报告原文。 */
export function bindPdfSummaryLiterals(reading: DirectOriginalReadingResult,
  layouts: ReadonlyMap<string, PdfTextLayout>): DirectOriginalReadingResult {
  const rowsByPage = new Map([...layouts].map(([page, layout]) => [page, layout.rows.map(row => ({
    baseline: row.baseline,
    quote: compactPdfText(row.cells.map(cell => cell.text).join(' ')).replace(/^\*/u, '')
  }))]));
  const excerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  let changed = false;
  const candidates = reading.extraction.candidates.map(candidate => {
    if (candidate.value.kind !== 'qualitative') return candidate;
    const literals = printedSummaryLiterals[candidate.value.rawText.trim().toLowerCase()];
    const findings = candidate.sourceBinding?.findingEvidence;
    const finding = findings?.[0];
    if (!Array.isArray(literals) || findings?.length !== 1 || !finding || finding.sourceRole === 'duplicate_source'
      || finding.duplicateBasis != null) return candidate;
    const excerpt = excerpts.get(finding.sourceSpanId);
    const rows = excerpt && rowsByPage.get(excerpt.pageSourceSpanId);
    if (!excerpt || excerpt.role !== 'finding' || excerpt.clarity !== 'clear' || !rows) return candidate;
    const quote = compactPdfText(excerpt.quote).replace(/^\*/u, '');
    const matches = rows.filter(row => row.quote === quote);
    const baseline = matches[0]?.baseline;
    if (matches.length !== 1 || baseline === undefined
      || !nativeReviewGlyphsCover(layouts.get(excerpt.pageSourceSpanId)!, baseline, baseline)) return candidate;
    const name = compactPdfText(candidate.originalName);
    const literal = literals.find(text => [`${name}:${text}`, `${name}${text}:`].includes(quote));
    if (!literal || finding.quote && !hasUniqueDirectOriginalReference(excerpt.quote, finding.quote)) return candidate;
    changed = true;
    return { ...candidate, value: { ...candidate.value, rawText: literal } };
  });
  return changed ? { ...reading, extraction: { ...reading.extraction, candidates } } : reading;
}

/** 整段引文同时承担栏目和结果时，从原页拆出已明确的两段。只处理有真实表头和紧邻栏目标签的小结。 */
function bindPdfSummaryHeading(candidate: ObservationCandidate, page: PdfTextLayout, rows: readonly PdfTableRow[],
  source: DirectOriginalSourceExcerpt, add: AddPdfExcerpt): ObservationCandidate | undefined {
  const binding = candidate.sourceBinding;
  const name = tableText(candidate.originalName);
  const literal = candidate.value.rawText;
  const heading = binding?.headingEvidence[0];
  const finding = binding?.findingEvidence[0];
  if (!binding || binding.structuredSlot || binding.headingEvidence.length !== 1 || !heading || !finding
    || heading.sourceSpanId !== source.localKey || heading.quote !== null || heading.sourceRole === 'duplicate_source'
    || heading.duplicateBasis != null || name === '小结' || !name.endsWith('小结') || !literal || candidate.value.kind === 'unknown'
    || candidate.unitRaw !== null || candidate.referenceRangeRaw !== null || candidate.method !== null
    || (finding.quote !== null && !sameField(finding.quote, literal))) return;
  const title = name.slice(0, -'小结'.length);
  const titleInSource = source.quote.split(/\r?\n/u).some(line => sameField(line, title));
  if (!title || !titleInSource || !hasUniqueDirectOriginalReference(source.quote, literal)) return;
  const matches = rows.flatMap((row) => {
    const result = row.cells.result;
    if (!result || row.cells.name !== '小结' || !sameField(result, literal)
      || row.cells.unit || row.cells.range || row.cells.annotation || !sameField(row.cells.flag, candidate.reportedAbnormalFlag)
      || !hasUniqueDirectOriginalReference(source.quote, result)) return [];
    const headerIndex = page.rows.findIndex(line => line.baseline === row.tableTop);
    const titleRow = page.rows[headerIndex - 1];
    const headerRow = page.rows[headerIndex];
    if (!titleRow || !headerRow || page.rows[headerIndex + 1]?.baseline !== row.baseline
      || headerRow.baseline - titleRow.baseline > 25 || row.baseline - headerRow.baseline > 25
      || !sameField(titleRow.cells[0]?.text, title)
      || Math.abs(titleRow.cells[0]!.left - headerRow.cells[0]!.left) > 2
      || !titleRow.cells.slice(1).some(cell => /^检查日期\s*[:：]/u.test(cell.text))) return [];
    // 原摘录各行必须按相同顺序出现在实际栏目块内；允许模型省略表头等无关行。
    const prior = page.rows[headerIndex - 2];
    const includesPrior = prior && titleRow.baseline - prior.baseline <= 25;
    if (!nativeReviewGlyphsCover(page, includesPrior ? prior.baseline : titleRow.baseline, row.baseline)) return [];
    const nativeBlock = [...(includesPrior ? [prior] : []),
      titleRow, headerRow, page.rows[headerIndex + 1]!].flatMap(line => line.cells).map(cell => compactPdfText(cell.text)).join('');
    let offset = 0;
    for (const line of source.quote.split(/\r?\n/u).map(compactPdfText).filter(Boolean)) {
      const at = nativeBlock.indexOf(line, offset);
      if (at < 0) return [];
      offset = at + line.length;
    }
    return [{ title: titleRow.cells[0]!.text, titleBaseline: titleRow.baseline, literal: result }];
  });
  if (matches.length !== 1) return;
  const proof = matches[0]!;
  const headingId = add(source.pageSourceSpanId, proof.title, 'heading', proof.titleBaseline);
  // 保留原结果摘录与清单身份。同页同值的多个“小结”继续由各自真实栏目区分。
  return { ...candidate, sourceBinding: { ...binding,
    headingEvidence: [{ ...heading, sourceSpanId: headingId, quote: proof.title }],
    findingEvidence: [{ ...finding, quote: proof.literal }] } };
}

function isPlainPdfTableQualitative(candidate: ObservationCandidate): boolean {
  return candidate.value.kind === 'qualitative' && candidate.value.category === null
    && candidate.bodySite === null && candidate.specimen === null && !candidate.issues.length
    && (!candidate.clinicalContext || candidate.clinicalContext.status === 'complete' && !candidate.clinicalContext.conditions.length)
    && !/^(?:不检|未检|未检查|未检测|未做)$/u.test(tableText(candidate.value.rawText));
}

/** “未及”有明确的结果文字。“未检／不检”只在原表结果列逐字相符时记为未做。 */
function printedTableStatus(candidate: ObservationCandidate, row: PdfTableRow, source: string): ObservationCandidate['value'] | undefined {
  const { result, unit, range, method, flag, annotation } = row.cells;
  if (candidate.value.kind !== 'unknown' || candidate.issues.length || candidate.bodySite || candidate.specimen
    || candidate.clinicalContext?.conditions.length || candidate.clinicalContext?.status === 'unresolved'
    || unit || range || method || flag || annotation || !result || !sameField(row.text, source)) return;
  if (candidate.value.rawText !== null && !sameField(candidate.value.rawText, result)) return;
  if (sameField(result, '未及') && candidate.value.reason === 'original_blank') {
    return { kind: 'qualitative', rawText: result, category: null };
  }
  if (/^(?:未检|不检|未检查|未检测|未做)$/u.test(tableText(result))
    && ['original_blank', 'not_performed', tableText(result)].includes(candidate.value.reason)) {
    return { kind: 'unknown', rawText: result, reason: 'not_performed' };
  }
}

function isCopiedDetectionLimit(candidate: ObservationCandidate, row: PdfTableRow): boolean {
  const { result, range, detectionLimit } = row.cells;
  if (range !== undefined || detectionLimit === undefined || result === undefined || candidate.value.kind !== 'numeric') return false;
  const print = tableText(result);
  const bound = /^(?:<=|≤|<)\s*(.+)$/u.exec(print);
  return Boolean(bound && sameField(bound[1], detectionLimit) && sameField(candidate.referenceRangeRaw, result));
}

/** 行名的左右标记随项目原字保留。只有确证的样本字段能作为标本入库。 */
function reviewedTableAuxiliaryFields(candidate: ObservationCandidate, row: PdfTableRow, layout: PdfTextLayout,
  name: string, lab?: NativeLabFields): Pick<ObservationCandidate, 'specimen' | 'bodySite'> | undefined {
  const { specimen, bodySite } = candidate;
  if ((specimen === null || lab) && bodySite === null) return { specimen, bodySite };
  const side = /\((左(?:侧|眼|耳)?|右(?:侧|眼|耳)?|left|right)\)$/iu.exec(tableText(name))?.[1];
  if (!side || !nativeReviewGlyphsCover(layout, row.tableTop, row.baseline)) return;
  const copiesSide = (value: string | null) => sameField(value?.toLowerCase(), side.toLowerCase());
  const hasPrintedField = (label: RegExp) => layout.rows.some(line => line.cells.some(cell => label.test(tableText(cell.text))));
  if (specimen !== null && !lab && (!copiesSide(specimen) || hasPrintedField(/(?:样本|标本)(?:类型|种类)?\s*:/u))) return;
  if (bodySite !== null && (!copiesSide(bodySite) || hasPrintedField(/(?:(?:检查|采样|取样)?部位)\s*:/u))) return;
  return { specimen: lab ? specimen : null, bodySite: null };
}

function tryTableBinding(candidate: ObservationCandidate, row: PdfTableRow, finding: DirectOriginalSourceExcerpt,
  pageId: string, priorResult: EvidenceRef, headingIds: ReadonlySet<string>, allowMissingSlot: boolean, lab?: NativeLabFields,
  exactResultCell = false) {
  const binding = candidate.sourceBinding;
  const original = priorResult.quote ?? finding.quote;
  const status = allowMissingSlot ? printedTableStatus(candidate, row, original) : undefined;
  const value = status ?? candidate.value;
  const slot = binding?.structuredSlot ?? (lab || allowMissingSlot && (status || isPlainPdfTableQualitative(candidate))
    ? { version: 1 as const, kind: 'table_cell' as const, axes: [], component: null } : null);
  if (!binding || !slot || slot.kind !== 'table_cell' || value.kind === 'unknown' && !status) return;
  const { name, unit, range, method, result, flag } = row.cells;
  const polarity = lab && result ? parseDirectOriginalPrintedNumber(result)?.polarity : undefined;
  const reportedFlag = normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag);
  const copiedLimit = Boolean(lab && isCopiedDetectionLimit(candidate, row));
  const exactFlag = sameField(flag, candidate.reportedAbnormalFlag) || Boolean(lab && (
    flag && normalizedDirectOriginalAbnormalFlag(flag) === reportedFlag || polarity && polarity === reportedFlag));
  if (!name || !result || !sameField(name, candidate.originalName) || !sameField(unit, candidate.unitRaw)
    || (candidate.referenceRangeRaw !== null && !copiedLimit && !sameField(range, candidate.referenceRangeRaw))
    || (candidate.method !== null && !sameField(method, candidate.method))
    || !exactFlag) return;
  const printedValue = unit ? `${result} ${unit}` : result;
  const literal = sameField(result, value.rawText) ? result : printedValue;
  if (!sameField(literal, value.rawText) || !hasUniqueDirectOriginalReference(row.text.replaceAll('\t', ' '), literal)) return;
  // 原摘录必须包含完整结果，项目可以是模型另引的同页标签。列位移或异常提示不能从别格猜测。
  const recognition = isPrintedLabRecognitionMark(row.cells.annotation) ? row.cells.annotation : undefined;
  const markedResult = lab && recognition && sameField(original, recognition + literal);
  if ((!hasUniqueDirectOriginalReference(original, name) && !headingIds.size)
    || !hasUniqueDirectOriginalReference(original, literal) && !markedResult) return;
  // 原摘录若恰是原表的名称列、结果列标题和这一整行，可去掉两个已核列头来重绑结果行。
  const quotedHeaderAndRow = sameField(original, rowWithTableLabels(row)) || Boolean(lab && exactLabelledTableRow(row, original));
  if (!exactResultCell) {
    const oldWords = tableText(quotedHeaderAndRow ? row.text : original).split(' ');
    const words = tableText(row.text).split(' ');
    for (const word of oldWords) {
      const index = words.indexOf(word);
      if (index < 0) return;
      words.splice(index, 1);
    }
  }
  const component = slot.component;
  if (status && (component || slot.axes.length)) return;
  if (component) {
    const ref = component.evidence[0];
    if (component.evidence.length !== 1 || !ref || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || ref.sourceSpanId !== finding.localKey && ref.sourceSpanId !== pageId
      || (ref.quote === null ? ref.sourceSpanId !== finding.localKey
        : !sameField(ref.quote, literal) && !sameField(ref.quote, result)
          && !(sameField(ref.quote, printedValue) && hasUniqueDirectOriginalReference(row.text, printedValue))
          && !(ref.sourceSpanId === finding.localKey && sameField(ref.quote, original)))) return;
  }
  const axisLabels = slot.axes.map(axis => {
    const text = axis.kind === 'method' ? method : axis.kind === 'unit' ? unit : undefined;
    if (axis.evidence.length !== 1) return null;
    const ref = axis.evidence[0]!;
    if (ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null) return null;
    const source = lab?.sources.get(ref.sourceSpanId);
    // 同行标识留在完整原文中。报告的互认标识本身不构成检查频次或左右侧。
    if (lab && recognition && (axis.kind === 'frequency' || axis.kind === 'laterality')
      && (ref.sourceSpanId === pageId || ref.sourceSpanId === finding.localKey) && sameField(ref.quote, recognition)) return false;
    if (!text) return null;
    const citesField = (ref.sourceSpanId === pageId || ref.sourceSpanId === finding.localKey) && sameField(ref.quote, text);
    const citesContainingSource = ref.sourceSpanId === finding.localKey && sameField(ref.quote, original)
      || ref.quote === null && headingIds.has(ref.sourceSpanId);
    const exactColumnExcerpt = source?.pageSourceSpanId === pageId && source.clarity === 'clear'
      && sameField(ref.quote ?? source.quote, text) && sameField(source.quote, text);
    const combinedUnit = lab && axis.kind === 'unit' && source === finding && ref.quote === null && sameField(source.quote, printedValue);
    return citesField || citesContainingSource || exactColumnExcerpt || combinedUnit ? { kind: axis.kind, text } : null;
  });
  if (axisLabels.some(axis => axis === null)) return;
  return { slot, component, axisLabels: axisLabels.filter(axis => axis !== null && axis !== false), literal, name, value,
    referenceRangeRaw: copiedLimit ? null : candidate.referenceRangeRaw,
    headerAndRow: quotedHeaderAndRow ? original : null };
}

/** 可以补未写清的列引用。若回执明确指向原表中的另一列，应留给模型核对。 */
function citesDifferentPdfColumn(slot: NonNullable<ObservationCandidate['sourceBinding']>['structuredSlot'],
  row: PdfTableRow, pageId: string, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>): boolean {
  if (slot?.kind !== 'table_cell') return false;
  const header = row.context.slice(0, row.context.indexOf('\n')).split('\t');
  const citesOther = (label: string | null | undefined) => !sameField(label, row.columnLabel)
    && header.some(column => sameField(label, column));
  return citesOther(slot.columnPosition?.label) || slot.columnEvidence.some(ref => {
    if (ref.sourceSpanId === pageId) return citesOther(ref.quote);
    const source = sources.get(ref.sourceSpanId);
    return source?.pageSourceSpanId === pageId && source.clarity === 'clear'
      && citesOther(ref.quote ?? source.quote) && (ref.quote === null || hasUniqueDirectOriginalReference(source.quote, ref.quote));
  });
}

function metadataPageReferences(reading: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  add: AddPdfExcerpt) {
  const metadata = reading.extraction.reportMetadata;
  if (!metadata) return metadata;
  const entries = Object.entries(metadata).map(([key, item]) => {
    if (key === 'primaryClinicalTimeIndex') return [key, item];
    const bind = (field: unknown) => {
      if (typeof field !== 'object' || !field || !('evidence' in field) || !Array.isArray(field.evidence)) return field;
      const role = key === 'times' ? 'date' : 'context';
      const evidence = (field.evidence as EvidenceRef[]).map(ref => {
        const layout = layouts.get(ref.sourceSpanId);
        const quote = ref.quote;
        if (!layout || !quote || ref.sourceRole === 'duplicate_source') return ref;
        const matching = layout.rows.filter(row => hasUniqueDirectOriginalReference(row.cells.map(cell => cell.text).join(' '), quote));
        if (matching.length === 1) {
          const row = matching[0]!;
          if (!nativeReviewGlyphsCover(layout, row.baseline, row.baseline)) return ref;
          const text = row.cells.map(cell => cell.text).join(' ');
          return { ...ref, sourceSpanId: add(ref.sourceSpanId, text, role, row.baseline) };
        }
        // 报告编号的初读引用有时连了前一行页码；只保留同页唯一、独立印出的完整编号。
        const value = 'value' in field ? field.value : undefined;
        if (key !== 'reportNumber' || matching.length || typeof value !== 'string' || !/^[A-Z0-9-]{6,}$/iu.test(value)
          || !hasUniqueDirectOriginalReference(quote, value)) return ref;
        const exact = layout.rows.flatMap(row => row.cells.filter(cell => cell.text === value).map(cell => ({ cell, row })));
        if (exact.length !== 1) return ref;
        const { cell, row } = exact[0]!;
        if (!nativeReviewGlyphsCover(layout, row.baseline, row.baseline)) return ref;
        return { ...ref, quote: cell.text, sourceSpanId: add(ref.sourceSpanId, cell.text, role, row.baseline) };
      });
      return { ...field, evidence };
    };
    return [key, Array.isArray(item) ? item.map(bind) : bind(item)];
  });
  return Object.fromEntries(entries) as typeof metadata;
}

const textRowNameHeader = /^(?:项目(?:名称)?|(?:检查|检验|检测)项目)$/u;
const textRowResultHeader = /^(?:(?:检查|检验|检测)?结果)$/u;
const textRowSummary = /^(?:小结|汇总|合计|摘要)$/u;
const textRowNotPerformed = /^(?:自愿弃查|未检查|未检测|未检|不检|未做)$/u;

/** 复核过的文字表可以是两列，续页也可保留有印刷占位符的完整多列行。 */
function reviewedPdfTextRows(layout: PdfTextLayout): Set<PdfTextRow> {
  const { rows } = layout;
  const proven = new Set<PdfTextRow>();
  const aligned = (row: PdfTextRow, previous: PdfTextRow, columns: PdfTextRow): boolean =>
    row.baseline > previous.baseline && row.baseline - previous.baseline <= 26
    && row.cells.length === columns.cells.length && row.cells.every((cell, index) =>
      Math.abs(cell.left - columns.cells[index]!.left) <= 2 && (!row.cells[index + 1] || cell.right < row.cells[index + 1]!.left));
  const leading = rows[0];
  const continuation: PdfTextRow[] = [];
  if (leading) {
    for (const row of rows) {
      const previous = continuation.at(-1);
      if (row.cells.length !== 4 || row.cells.slice(2).some(cell => cell.text !== '-')
        || previous && !aligned(row, previous, leading)) break;
      continuation.push(row);
    }
  }
  if (continuation.length >= 3) for (const row of continuation) {
    if (nativeReviewGlyphsCover(layout, continuation[0]!.baseline, row.baseline)) proven.add(row);
  }
  for (const [index, header] of rows.entries()) {
    if (header.cells.length !== 2 || !textRowNameHeader.test(tableText(header.cells[0]!.text))
      || !textRowResultHeader.test(tableText(header.cells[1]!.text))) continue;
    let previous = header;
    for (const row of rows.slice(index + 1)) {
      if (!aligned(row, previous, header) || textRowSummary.test(tableText(row.cells[0]!.text))) break;
      if (!nativeReviewGlyphsCover(layout, header.baseline, row.baseline)) break;
      proven.add(row);
      previous = row;
    }
  }
  return proven;
}

function proveReviewedPdfTextRow(candidate: ObservationCandidate, excerpt: DirectOriginalSourceExcerpt,
  layout: PdfTextLayout, proven: ReadonlySet<PdfTextRow>, allowedBaselines: ReadonlySet<number>) {
  const binding = candidate.sourceBinding;
  const heading = binding?.headingEvidence[0];
  const finding = binding?.findingEvidence[0];
  const { value } = candidate;
  if (!binding || binding.structuredSlot || binding.headingEvidence.length !== 1 || !heading || !finding
    || heading.sourceSpanId !== finding.sourceSpanId || heading.quote !== null || finding.quote !== null
    || heading.sourceRole === 'duplicate_source' || heading.duplicateBasis != null
    || (value.kind !== 'text' && value.kind !== 'qualitative' && !(value.kind === 'unknown' && value.reason === 'not_performed'))
    || !value.rawText || candidate.unitRaw !== null || candidate.referenceRangeRaw !== null || candidate.method !== null
    || candidate.specimen !== null || candidate.bodySite !== null || candidate.reportedAbnormalFlag !== null
    || candidate.clinicalDate !== null || candidate.issues.length || candidate.clinicalContext?.conditions.length
    || candidate.clinicalContext?.status === 'unresolved'
    || !candidate.evidence.some(ref => ref.sourceSpanId === finding.sourceSpanId)) return;
  const matches = layout.rows.flatMap(row => {
    const text = row.cells.map(cell => cell.text).join('\t');
    return sameField(text, excerpt.quote) ? [{ row, text }] : [];
  });
  const proof = matches[0];
  if (matches.length !== 1 || !proof || !proven.has(proof.row) || !allowedBaselines.has(proof.row.baseline)) return;
  const [label, result] = proof.row.cells;
  if (!label || !result || textRowNameHeader.test(tableText(label.text)) || textRowSummary.test(tableText(label.text))
    || !sameField(label.text, candidate.originalName) || !sameField(result.text, value.rawText)
    || !hasUniqueDirectOriginalReference(proof.text, label.text) || !hasUniqueDirectOriginalReference(proof.text, result.text)
    || candidate.evidence.some(ref => ref.sourceSpanId === excerpt.localKey && (ref.sourceRole === 'duplicate_source'
      || ref.duplicateBasis != null || ref.quote !== null && !hasUniqueDirectOriginalReference(proof.text, ref.quote)))) return;
  const notPerformed = textRowNotPerformed.test(tableText(result.text));
  if (value.kind === 'unknown' && !notPerformed) return;
  const uniqueNameResultCells = layout.rows.filter(row => sameField(row.cells[0]?.text, label.text)
    && sameField(row.cells[1]?.text, result.text)).length === 1;
  return { ...proof, label: label.text, result: result.text, uniqueNameResultCells, value: notPerformed
    ? { kind: 'unknown' as const, rawText: value.rawText, reason: 'not_performed' } : value };
}

/** 保留 P03 原回执与原字段，用同一带内的原表消解整行同时作项目和结果的歧义。 */
export function bindReviewedPdfBandEvidence(reading: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  targetKeys: ReadonlySet<string>, rowBaselines: ReadonlyMap<string, ReadonlySet<number>>,
  existingLocations?: ReadonlyMap<string, PdfTextLocation>): PdfEvidenceCorrection | undefined {
  const aligned = bindReviewedPdfTableRows(reading, layouts, targetKeys, rowBaselines);
  const reboundKeys = new Set(aligned?.candidateKeys);
  const remaining = new Set([...targetKeys].filter(key => !reboundKeys.has(key)));
  const legacy = bindPdfTableEvidence(aligned?.reading ?? reading, layouts, remaining, false, rowBaselines, undefined,
    { reviewedTextRows: true, existingLocations });
  if (!aligned || !legacy) return aligned ?? legacy;
  return { ...legacy, locations: new Map([...aligned.locations, ...legacy.locations]) };
}

export function pdfTableExcerptKey(pageId: string, role: DirectOriginalSourceExcerpt['role'], quote: string, location: PdfTextLocation): string {
  return `pdf_text_${stableHash([pageId, role, quote, location]).slice(0, 40)}`;
}

/** 只修复现有候选的出处。实测坐标与原字段逐项相符才换绑，不从 PDF 推断临床日期、单位或缺失结果。 */
export function bindPdfTableEvidence(reading: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  targetKeys: ReadonlySet<string>, bindMetadata = true,
  rowBaselines?: ReadonlyMap<string, ReadonlySet<number>>, labFields?: ReadonlyMap<string, NativeLabFields>,
  { reviewedTextRows = false, splitLabRows = true, reviewedSplitLabPages, existingLocations }: {
    reviewedTextRows?: boolean; splitLabRows?: boolean; reviewedSplitLabPages?: ReadonlySet<string>;
    existingLocations?: ReadonlyMap<string, PdfTextLocation> | undefined
  } = {}): PdfEvidenceCorrection | undefined {
  if (!layouts.size) return;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const reserved = new Set(['subject', 'metadata', ...reading.extraction.coveredSourceSpanIds,
    ...reading.pageReadings.map(page => page.sourceSpanId), ...reading.extraction.candidates.map(candidate => candidate.localKey)]);
  const additions = new Map<string, DirectOriginalSourceExcerpt>();
  const locations = new Map<string, PdfTextLocation>();
  const add = (pageId: string, quote: string, role: DirectOriginalSourceExcerpt['role'], top: number,
    bottom = top, uniqueNameResultCells = false) => {
    const location = { version: 1 as const, top, bottom, ...(uniqueNameResultCells ? { uniqueNameResultCells: true as const } : {}) };
    const base = pdfTableExcerptKey(pageId, role, quote, location);
    for (let suffix = 0; ; suffix++) {
      const localKey = suffix ? `${base}_${suffix}` : base;
      if (reserved.has(localKey)) continue;
      const excerpt = sources.get(localKey) ?? additions.get(localKey);
      if (excerpt) {
        const previous = locations.get(localKey) ?? existingLocations?.get(localKey);
        // 只有同一处原文和相同坐标的已核摘录才可复用旧键及原回执。
        if (excerpt.pageSourceSpanId !== pageId || excerpt.role !== role || excerpt.quote !== quote
          || excerpt.clarity !== 'clear' || !previous || stableHash(previous) !== stableHash(location)) continue;
      } else {
        additions.set(localKey, { localKey, pageSourceSpanId: pageId, role, quote, clarity: 'clear' });
      }
      locations.set(localKey, location);
      return localKey;
    }
  };
  const scopedPages = new Set(reading.pageReadings.filter(page => page.status === 'read').map(page => page.sourceSpanId));
  const readLayouts = new Map([...layouts].filter(([pageId, layout]) => scopedPages.has(pageId)
    && (layout.reviewTextCoverage === 'native_glyphs' || layout.nativeGlyphExclusions?.length)));
  if (!readLayouts.size) return;
  const rows = new Map([...readLayouts].map(([pageId, layout]) => [pageId,
    readPdfTableRows(layout, false, reviewedTextRows || reviewedSplitLabPages?.has(pageId) === true)
    .filter(row => !rowBaselines || rowBaselines.get(pageId)?.has(row.baseline))]));
  const textRows = reviewedTextRows ? new Map([...readLayouts].map(([pageId, layout]) => [pageId, reviewedPdfTextRows(layout)])) : null;
  const refUses = new Map<string, Set<string>>();
  const findReferences = (node: unknown, owner: string) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'sourceSpanId' || key === 'duplicateSourceSpanId') && typeof value === 'string') {
        const set = refUses.get(value) ?? new Set();
        set.add(owner);
        refUses.set(value, set);
      } else findReferences(value, owner);
    }
  };
  for (const candidate of reading.extraction.candidates) findReferences(candidate, candidate.localKey);
  findReferences(reading.extraction.subject, 'subject');
  const { examItems = [], ...otherMetadata } = reading.extraction.reportMetadata ?? {};
  findReferences(otherMetadata, 'metadata');
  findReferences(examItems, 'exam_items');
  for (const page of reading.pageReadings) for (const item of page.resultInventory ?? []) {
    if (item.classification || item.candidateKeys.length !== 1) findReferences(item, 'inventory');
  }
  const rowSources = new Map<string, { sourceSpanId: string; previousSourceId: string; baseline: number;
    splitInventoryId?: string; identityInventoryId?: string }>();
  const examHeadings = new Map<string, { sourceSpanId: string; quote: string }>();
  const candidates = reading.extraction.candidates.map((candidate): ObservationCandidate => {
    const binding = candidate.sourceBinding;
    if (!targetKeys.has(candidate.localKey) || binding?.findingEvidence.length !== 1) return candidate;
    const priorResult = binding.findingEvidence[0]!;
    const finding = sources.get(priorResult.sourceSpanId);
    const owners = refUses.get(priorResult.sourceSpanId);
    const verifiedLab = labFields?.get(candidate.localKey);
    if (priorResult.sourceRole === 'duplicate_source' || priorResult.duplicateBasis != null || finding?.role !== 'finding' || finding.clarity !== 'clear'
      || !owners?.has(candidate.localKey)) return candidate;
    const pageId = finding.pageSourceSpanId;
    const page = reading.pageReadings.find(page => page.sourceSpanId === pageId);
    const placeholders = verifiedLab && owners.size === 2 && owners.has('inventory')
      ? page?.resultInventory?.filter(item => item.sourceSpanId === finding.localKey) : undefined;
    const singlePlaceholder = placeholders?.length === 1 && !placeholders[0]!.classification && !placeholders[0]!.candidateKeys.length;
    const owned = page?.resultInventory?.some(item => !item.classification && item.candidateKeys.length === 1 && item.candidateKeys[0] === candidate.localKey);
    const sameExamItem = verifiedLab?.useRowHeading && owners.size === 2 && owners.has('exam_items')
      && examItems.filter(item => item.evidence.some(ref => ref.sourceSpanId === finding.localKey)).every(item =>
        sameField(item.value, candidate.originalName) && item.evidence.every(ref => ref.sourceSpanId !== finding.localKey
          || ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
            && (ref.quote === null || sameField(ref.quote, candidate.originalName))));
    if (page?.status !== 'read' || !owned || owners.size !== 1 && !singlePlaceholder && !sameExamItem
      || candidate.clinicalContext?.conditions.some(ref => ref.sourceSpanId === finding.localKey)) return candidate;
    const layout = readLayouts.get(pageId);
    if (!layout) return candidate;
    const allowedTextRows = textRows?.get(pageId);
    const allowedBaselines = rowBaselines?.get(pageId);
    const textProof = allowedTextRows && allowedBaselines && owners.size === 1
      && proveReviewedPdfTextRow(candidate, finding, layout, allowedTextRows, allowedBaselines);
    if (textProof) {
      const { baseline } = textProof.row;
      const sourceSpanId = add(pageId, textProof.text, 'finding', baseline, baseline, textProof.uniqueNameResultCells);
      rowSources.set(candidate.localKey, { sourceSpanId, previousSourceId: finding.localKey, baseline: textProof.row.baseline });
      return { ...candidate, value: textProof.value,
        evidence: candidate.evidence.map(ref => ref.sourceSpanId === finding.localKey ? { ...ref, sourceSpanId } : ref),
        sourceBinding: { ...binding,
          headingEvidence: [{ ...binding.headingEvidence[0]!, sourceSpanId, quote: textProof.label }],
          findingEvidence: [{ ...priorResult, sourceSpanId, quote: textProof.result }] } };
    }
    const pageRows = rows.get(pageId) ?? [];
    const sharedHeadings = binding.headingEvidence.filter(ref => ref.sourceSpanId === finding.localKey);
    if (sharedHeadings.length) {
      const summary = bindPdfSummaryHeading(candidate, layout, pageRows, finding, add);
      if (summary) return summary;
      const shared = sharedHeadings[0]!;
      // 行段可用真实名称列把同一原句的栏目引用拆开，仍须通过下方的完整行值核对。
      if (!rowBaselines && !verifiedLab?.useRowHeading || sharedHeadings.length !== 1 || shared.sourceRole === 'duplicate_source' || shared.duplicateBasis != null
        || shared.quote !== null && !sameField(shared.quote, candidate.originalName)) return candidate;
    }
    const matches = pageRows.filter(row => sameField(row.cells.name, candidate.originalName));
    if (matches?.length !== 1) return candidate;
    const row = matches[0]!;
    if (citesDifferentPdfColumn(binding.structuredSlot, row, pageId, sources)) return candidate;
    const split = splitLabRows && !rowBaselines && verifySplitNativeLabRow(reading, candidate, row, layout, finding, sources, verifiedLab,
      reviewedSplitLabPages?.has(pageId) === true && pageRows.length === 1);
    const lab = split ? split.lab : verifiedLab;
    const headingIds = new Set(binding.headingEvidence.flatMap(ref => {
      const source = sources.get(ref.sourceSpanId);
      return ref.sourceRole !== 'duplicate_source' && source?.pageSourceSpanId === pageId && source.role === 'heading'
        && source.clarity === 'clear' && sameField(ref.quote ?? source.quote, row.cells.name) ? [ref.sourceSpanId] : [];
    }));
    for (const id of lab?.headingIds ?? []) headingIds.add(id);
    const proof = tryTableBinding(candidate, row, finding, pageId, priorResult, headingIds, rowBaselines !== undefined, lab, Boolean(split));
    if (!proof || candidate.evidence.some(ref => ref.sourceSpanId === finding.localKey && (ref.sourceRole === 'duplicate_source'
      || ref.duplicateBasis != null || ref.quote !== null && !(proof.headerAndRow && sameField(proof.headerAndRow, ref.quote))
        && !hasUniqueDirectOriginalReference(row.text, ref.quote)))) return candidate;
    const { slot, component, axisLabels, literal, name, headerAndRow, value, referenceRangeRaw } = proof;
    const auxiliaryFields = reviewedTextRows || reviewedSplitLabPages?.has(pageId)
      ? reviewedTableAuxiliaryFields(candidate, row, layout, name, lab) : null;
    if (auxiliaryFields === undefined) return candidate;
    const resultKey = add(pageId, row.text, 'finding', row.baseline);
    const contextKey = add(pageId, row.context, 'context', row.tableTop, row.tableBottom);
    rowSources.set(candidate.localKey, { sourceSpanId: resultKey, previousSourceId: finding.localKey, baseline: row.baseline,
      ...(split ? { splitInventoryId: split.inventoryId,
        ...(split.identityInventoryId ? { identityInventoryId: split.identityInventoryId } : {}) } : {}) });
    const resultRef = { ...priorResult, sourceSpanId: resultKey, quote: literal };
    let evidence = candidate.evidence.map(ref => ref.sourceSpanId !== finding.localKey ? ref : { ...ref, sourceSpanId: resultKey,
      quote: headerAndRow && sameField(headerAndRow, ref.quote) ? row.text : ref.quote });
    let headingEvidence = binding.headingEvidence.map(ref => ref.sourceSpanId !== finding.localKey ? ref
      : { ...ref, sourceSpanId: add(pageId, name, 'heading', row.baseline), quote: name });
    if (lab) {
      const dateKey = add(pageId, lab.dateText, 'date', lab.dateBaseline);
      const specimenKey = add(pageId, lab.specimen, 'context', lab.specimenBaseline);
      evidence = split ? [...evidence, ...split.originalRefs, { sourceSpanId: specimenKey, quote: null }]
        : [...evidence.filter(ref => ref.sourceSpanId !== lab.date.sourceSpanId),
          { ...lab.date, sourceSpanId: dateKey }, { sourceSpanId: specimenKey, quote: null }];
      if (lab.useRowHeading) headingEvidence = [{ sourceSpanId: add(pageId, name, 'heading', row.baseline), quote: name }];
      if (sameExamItem) examHeadings.set(finding.localKey, { sourceSpanId: headingEvidence[0]!.sourceSpanId, quote: name });
    }
    return { ...candidate, ...auxiliaryFields, value, referenceRangeRaw, evidence, sourceBinding: { ...binding, headingEvidence, findingEvidence: [resultRef], structuredSlot: {
      ...slot, contextEvidence: [{ sourceSpanId: contextKey, quote: null }], rowEvidence: [{ sourceSpanId: resultKey, quote: name }],
      columnEvidence: [{ sourceSpanId: contextKey, quote: row.columnLabel }],
      rowPosition: { before: row.context.slice(0, row.rowStart), row: row.text, after: row.context.slice(row.rowStart + row.text.length) },
      columnPosition: { before: row.context.slice(0, row.columnStart), label: row.columnLabel,
        after: row.context.slice(row.columnStart + row.columnLabel.length) },
      axes: axisLabels.map(axis => ({ kind: axis.kind, evidence: [{ sourceSpanId: resultKey, quote: axis.text }] })),
      component: component ? { kind: candidate.value.kind === 'numeric' ? 'quantitative'
        : candidate.value.kind === 'qualitative' ? 'qualitative' : 'narrative', evidence: [resultRef] } : null
    } } };
  });
  const reportMetadata = bindMetadata ? metadataPageReferences(reading, readLayouts, add) : reading.extraction.reportMetadata;
  if (!locations.size) return;
  const reattached = new Set<string>();
  const pageReadings = reading.pageReadings.map(page => {
    if (!page.resultInventory?.length || page.status !== 'read') return page;
    const onPage = reading.extraction.candidates.filter(candidate => candidate.sourceBinding?.findingEvidence
      .some(ref => sources.get(ref.sourceSpanId)?.pageSourceSpanId === page.sourceSpanId));
    const pdfRows = rows.get(page.sourceSpanId) ?? [];
    const proofs = onPage.map(candidate => rowSources.get(candidate.localKey));
    // 清单错位只有在原件表格、独立读出的候选及原有清单逐项覆盖同一批行时才能纠正。
    const tableAccountsForPage = pdfRows.length === onPage.length && onPage.length === page.resultInventory.length
      && new Set(proofs.map(proof => proof?.baseline)).size === onPage.length && proofs.every(proof => proof && !proof.splitInventoryId)
      && new Set(page.resultInventory.map(item => item.sourceSpanId)).size === onPage.length
      && new Set(page.resultInventory.flatMap(item => item.candidateKeys)).size === onPage.length
      && page.resultInventory.every(item => {
        const excerpt = sources.get(item.sourceSpanId);
        return !item.classification && item.candidateKeys.length === 1 && rowSources.has(item.candidateKeys[0]!)
          && excerpt?.pageSourceSpanId === page.sourceSpanId && (excerpt.role === 'heading'
            ? pdfRows.some(row => sameField(row.cells.name, excerpt.quote))
            : excerpt.role === 'finding' && proofs.some(proof => proof?.previousSourceId === excerpt.localKey));
      });
    if (tableAccountsForPage) {
      for (const proof of proofs) reattached.add(proof!.sourceSpanId);
      return { ...page, resultInventory: onPage.map((candidate, index) => ({
        sourceSpanId: proofs[index]!.sourceSpanId, candidateKeys: [candidate.localKey]
      })) };
    }
    const originalInventory = page.resultInventory;
    const uses = new Map<string, number>();
    for (const item of originalInventory) uses.set(item.sourceSpanId, (uses.get(item.sourceSpanId) ?? 0) + 1);
    const replacedEmptyResults = new Set<string>();
    const inventory = originalInventory.map(item => {
      const key = item.candidateKeys.length === 1 ? item.candidateKeys[0]! : undefined;
      const proof = key ? rowSources.get(key) : undefined;
      if (!key || !proof || item.classification || uses.get(item.sourceSpanId) !== 1) return item;
      if (item.sourceSpanId !== proof.previousSourceId && item.sourceSpanId !== proof.splitInventoryId) {
        const label = labFields?.get(key)?.headingIds.has(item.sourceSpanId);
        const separated = originalInventory.find(other => other.sourceSpanId === proof.previousSourceId);
        if (!label || separated && (uses.get(separated.sourceSpanId) !== 1 || separated.classification || separated.candidateKeys.length)) return item;
        // 项目名和结果被分成两个摘录时，合并有坐标证明的这一行，保留其余清单。
        if (separated) replacedEmptyResults.add(separated.sourceSpanId);
      }
      reattached.add(proof.sourceSpanId);
      if (proof.identityInventoryId) replacedEmptyResults.add(proof.identityInventoryId);
      return { ...item, sourceSpanId: proof.sourceSpanId };
    });
    return { ...page, resultInventory: inventory.filter(item => !replacedEmptyResults.has(item.sourceSpanId)) };
  });
  const replaced = new Set([...rowSources.values()].flatMap(proof => reattached.has(proof.sourceSpanId) && !proof.splitInventoryId
    ? [proof.previousSourceId] : []));
  const finalCandidates = candidates.map((candidate, index) => {
    const proof = rowSources.get(candidate.localKey);
    return proof && !reattached.has(proof.sourceSpanId) ? reading.extraction.candidates[index]! : candidate;
  });
  const remappedMetadata = reportMetadata && examHeadings.size ? { ...reportMetadata,
    examItems: reportMetadata.examItems.map(item => ({ ...item, evidence: item.evidence.map(ref => {
      const heading = replaced.has(ref.sourceSpanId) && examHeadings.get(ref.sourceSpanId);
      return heading ? { ...ref, ...heading } : ref;
    }) })) } : reportMetadata;
  const extraction = { ...reading.extraction, candidates: finalCandidates,
    ...(remappedMetadata === undefined ? {} : { reportMetadata: remappedMetadata }) };
  const used = new Set<string>();
  const collectUsed = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'sourceSpanId' && typeof value === 'string' && locations.has(value)) used.add(value);
      else collectUsed(value);
    }
  };
  collectUsed(extraction);
  if (!used.size) return;
  const rebound = [...rowSources.values()].some(proof => proof.splitInventoryId && reattached.has(proof.sourceSpanId));
  return { locations: new Map([...locations].filter(([key]) => used.has(key))), ...(rebound ? { splitLabRows: true as const } : {}),
    reading: { ...reading,
    sourceExcerpts: [...reading.sourceExcerpts.filter(excerpt => !replaced.has(excerpt.localKey) || used.has(excerpt.localKey)),
      ...[...additions.values()].filter(excerpt => used.has(excerpt.localKey))], pageReadings, extraction } };
}

function printedSectionHeader(title: PdfTextRow | undefined, details: PdfTextRow | undefined, header: PdfTextRow | undefined,
  requireRepeatedTitle = true, allowBlankDoctor = false) {
  if (!title || !details || !header || !isPdfTableHeader(header) || title.cells.length !== 1 || details.cells.length !== 3
    || details.baseline - title.baseline > 25 || header.baseline - details.baseline > 25) return;
  const [name, date, doctor] = details.cells;
  if (!name || !date || !doctor || !(allowBlankDoctor ? /^检查医生\s*[:：]/u : /^检查医生\s*[:：]\s*\S/u).test(doctor.text)
    || (requireRepeatedTitle ? !sameField(title.cells[0]?.text, name.text)
      : Math.abs(title.cells[0]!.left - name.left) > 8 || date.left <= name.left || doctor.left <= date.left)) return;
  const day = /^检查日期\s*[:：]\s*(\d{4}-\d{2}-\d{2})$/u.exec(date.text)?.[1];
  if (day) return { day, label: date.text, heading: `${name.text} ${date.text}`, details: details.baseline };
}

/** 跨基线的表尾小结只能作为末行定位的邻接文字。 */
function adjacentPdfTableNote(layout: PdfTextLayout, row: PdfTableRow, baselines: ReadonlySet<number>) {
  const table = layout.rows.find(line => line.baseline === row.tableTop);
  const end = layout.rows.findIndex(line => line.baseline === row.tableBottom);
  const note = layout.rows.slice(end + 1, end + 4);
  const [first, title, second] = note;
  if (!table || end < 0 || !first || !title || !second || second.baseline - row.tableBottom > 42
    || note.some(line => line.cells.length !== 1 || !baselines.has(line.baseline))
    || !nativeReviewGlyphsCover(layout, first.baseline, second.baseline, true)) return;
  const item = title.cells[0]!;
  const values = [first.cells[0]!, second.cells[0]!];
  const column = table.cells.find(cell => sameField(cell.text, row.columnLabel));
  if (!column || Math.abs(item.left - table.cells[0]!.left) > 2 || item.right >= column.left
    || values.some(value => Math.abs(value.left - column.left) > 2)) return;
  return [item.text, ...values.map(cell => cell.text)].join(' ');
}

/** 两次读图均有同项原文，复核错把本行和表框互用时，由可见原表重绑原格。 */
function confirmsUndatedPdfTableRow(candidate: ObservationCandidate, original: ObservationCandidate, row: PdfTableRow,
  panelRows: readonly PdfTableRow[], layout: PdfTextLayout, baselines: ReadonlySet<number>, pageId: string,
  originalSources: ReadonlyMap<string, DirectOriginalSourceExcerpt>, reviewedSources: ReadonlyMap<string, DirectOriginalSourceExcerpt>,
  originalPage: DirectOriginalReadingResult['pageReadings'][number], reviewedPage: DirectOriginalReadingResult['pageReadings'][number]) {
  const before = original.sourceBinding;
  const after = candidate.sourceBinding;
  const old = before?.structuredSlot;
  const next = after?.structuredSlot;
  if (!before || !after || old?.kind !== 'table_cell' || next?.kind !== 'table_cell' || old.component || next.component
    || [before, after].some(binding => binding.findingEvidence.length !== 1 || binding.headingEvidence.length !== 1)
    || [old, next].some(slot => slot.contextEvidence.length !== 1 || slot.rowEvidence.length !== 1)
    || old.columnEvidence.length !== 1 || next.columnEvidence.length || next.columnPosition || !old.columnPosition
    || !old.rowPosition || !next.rowPosition || stableHash(old.rowPosition) !== stableHash(next.rowPosition)) return false;
  const get = (ref: EvidenceRef, sources: typeof originalSources, role?: DirectOriginalSourceExcerpt['role']) => {
    const source = sources.get(ref.sourceSpanId);
    return source?.pageSourceSpanId === pageId && source.clarity === 'clear' && (!role || source.role === role)
      && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null ? source : undefined;
  };
  const finding = before.findingEvidence[0]!;
  const check = after.findingEvidence[0]!;
  const firstRow = get(finding, originalSources, 'finding');
  const checkedRow = get(check, reviewedSources, 'finding');
  const { result, unit } = row.cells;
  const acceptsRowQuote = (quote: string | null) => quote === null || sameField(quote, row.text) || sameField(quote, result);
  if (!firstRow || !checkedRow || firstRow.localKey !== checkedRow.localKey
    || !sameField(firstRow.quote, row.text) || ![row.text, result].some(text => sameField(checkedRow.quote, text))
    || !acceptsRowQuote(finding.quote) || !acceptsRowQuote(check.quote)
    || [original, candidate].some(item => item.evidence.length !== 1 || item.evidence[0]!.sourceSpanId !== finding.sourceSpanId
      || !acceptsRowQuote(item.evidence[0]!.quote) || item.evidence[0]!.sourceRole === 'duplicate_source'
      || item.evidence[0]!.duplicateBasis != null)) return false;
  const tableLines = row.context.split('\n');
  const isPrefix = (quote: string) => {
    const lines = quote.split(/\r?\n/u);
    return lines.length >= 2 && lines.length <= tableLines.length
      && lines.every((line, index) => sameField(line, tableLines[index]));
  };
  const frameRef = old.contextEvidence[0]!;
  const priorFrame = get(frameRef, originalSources, 'finding');
  const currentFrame = get(after.headingEvidence[0]!, reviewedSources, 'finding');
  if (!priorFrame || !currentFrame || priorFrame.localKey !== currentFrame.localKey || priorFrame.localKey === firstRow.localKey
    || !isPrefix(priorFrame.quote) || !isPrefix(currentFrame.quote) || !frameRef.quote || !isPrefix(frameRef.quote)
    || !hasUniqueDirectOriginalReference(currentFrame.quote, row.columnLabel)
    || !frameRef.quote.split(/\r?\n/u).some(line => sameField(line, row.text))
    || get(before.headingEvidence[0]!, originalSources) !== priorFrame || !sameField(before.headingEvidence[0]!.quote, row.nameLabel)
    || after.headingEvidence[0]!.quote !== null
    || get(old.rowEvidence[0]!, originalSources) !== firstRow || !sameField(old.rowEvidence[0]!.quote, row.text)
    || get(next.rowEvidence[0]!, reviewedSources) !== currentFrame || next.rowEvidence[0]!.quote !== null
    || get(next.contextEvidence[0]!, reviewedSources) !== checkedRow || next.contextEvidence[0]!.quote !== null) return false;
  const header = tableLines[0]!.split('\t');
  const resultIndex = header.indexOf(row.columnLabel);
  const column = old.columnEvidence[0]!;
  const columnSource = get(column, originalSources, 'heading');
  if (!columnSource || !sameField(column.quote ?? columnSource.quote, row.columnLabel)
    || !sameField(columnSource.quote, row.columnLabel) || !sameField(old.columnPosition.label, row.columnLabel)
    || !sameField(old.columnPosition.before, header[resultIndex - 1]) || !sameField(old.columnPosition.after, header[resultIndex + 1])) return false;
  const axesMatch = (slot: typeof old, sources: typeof originalSources) => {
    if (!unit) return slot.axes.length === 0;
    const [axis] = slot.axes;
    const ref = axis?.evidence[0];
    return axis?.kind === 'unit' && slot.axes.length === 1 && axis.evidence.length === 1 && ref
      && get(ref, sources, 'finding')?.localKey === finding.sourceSpanId
      && (sameField(ref.quote, unit) || ref.quote === null && sameField(sources.get(finding.sourceSpanId)?.quote, row.text));
  };
  if (!axesMatch(old, originalSources) || !axesMatch(next, reviewedSources)) return false;
  const index = panelRows.indexOf(row);
  const following = panelRows[index + 1];
  const position = old.rowPosition;
  const suffix = following ? [following.text, [following.cells.name, following.cells.result].join(' ')]
    : [adjacentPdfTableNote(layout, row, baselines) ?? ''];
  if (!sameField(position.row, row.text) || !sameField(position.before, panelRows.slice(0, index).map(item => item.text).join('\n'))
    || !suffix.some(text => sameField(text, position.after))) return false;
  return [originalPage, reviewedPage].every(page => {
    const entries = page.resultInventory?.filter(entry => entry.candidateKeys.includes(candidate.localKey) || entry.sourceSpanId === finding.sourceSpanId);
    return entries?.length === 1 && entries[0]!.sourceSpanId === finding.sourceSpanId && !entries[0]!.classification
      && entries[0]!.candidateKeys.length === 1 && entries[0]!.candidateKeys[0] === candidate.localKey;
  });
}

/** 用原页可见的栏目、日期、表头和逐格文字，核回两次一致但拆散引用的结果。 */
export function bindReviewedDatedPdfBandRows(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  pageId: string, layout: PdfTextLayout, baselines: ReadonlySet<number>, targets: ReadonlySet<string>): NativePdfVerification | undefined {
  if (initial.documentId !== reviewed.documentId || !targets.size) return;
  const page = reviewed.pageReadings.find(item => item.sourceSpanId === pageId);
  if (!page?.resultInventory || page.status !== 'read' && page.status !== 'partial') return;
  const rows = readPdfTableRows(layout, false, true);
  const panels = new Map(rows.map(row => row.tableTop).map(top => {
    const index = layout.rows.findIndex(row => row.baseline === top);
    const title = layout.rows[index - 2];
    const details = layout.rows[index - 1];
    const date = printedSectionHeader(title, details, layout.rows[index], false, true);
    const bottom = rows.find(row => row.tableTop === top)?.tableBottom;
    if (!title || !details || !date || bottom === undefined || !baselines.has(title.baseline) || !baselines.has(bottom)
      || !nativeReviewGlyphsCover(layout, title.baseline, bottom, true)) return [top, undefined] as const;
    const lines = layout.rows.filter(row => row.baseline >= title.baseline && row.baseline <= bottom);
    return [top, { title, details, name: details.cells[0]!.text, date, lines }] as const;
  }));
  const originals = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const sources = (reading: DirectOriginalReadingResult) => new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const initialSources = sources(initial);
  const reviewedSources = sources(reviewed);
  const initialPage = initial.pageReadings.find(item => item.sourceSpanId === pageId);
  const substantiveFields = ({ sourceBinding: _binding, evidence: _evidence, clinicalContext: _context, ...rest }: ObservationCandidate) =>
    stableHash(rest);
  const proof = reviewed.extraction.candidates.flatMap(candidate => {
    const old = originals.get(candidate.localKey);
    const literal = candidate.value.rawText;
    const undated = candidate.clinicalDate === null;
    if (!targets.has(candidate.localKey) || !old
      || old.sourceBinding?.structuredSlot?.kind !== 'table_cell' || candidate.sourceBinding?.structuredSlot?.kind !== 'table_cell'
      || substantiveFields(old) !== substantiveFields(candidate)
      || !literal || candidate.value.kind !== 'numeric' && candidate.value.kind !== 'text'
        && !(undated && candidate.value.kind === 'qualitative' && candidate.value.category === null) || !numericValueConsistent(candidate)
      || candidate.specimen !== null || candidate.bodySite !== null || candidate.issues.length
      || [old, candidate].some(item => item.clinicalContext
        && (item.clinicalContext.status !== 'complete' || item.clinicalContext.conditions.length))) return [];
    const matches = rows.flatMap<{ candidate: ObservationCandidate; row: PdfTableRow; panel: ReturnType<typeof panels.get>;
      name: string; result: string }>(row => {
      const panel = panels.get(row.tableTop);
      const { name, result, unit, range, flag, method, annotation, detectionLimit } = row.cells;
      if (!baselines.has(row.baseline) || !name || !result || annotation || detectionLimit
        || !undated && panel?.date.day !== candidate.clinicalDate || !sameField(unit, candidate.unitRaw)
        || !sameField(range, candidate.referenceRangeRaw) || !sameField(flag, candidate.reportedAbnormalFlag)
        || !sameField(method, candidate.method)) return [];
      const summary = candidate.value.kind === 'text' && textRowSummary.test(name)
        && candidate.sourceBinding?.structuredSlot?.rowPosition?.row === name
        && old.sourceBinding?.structuredSlot?.rowPosition?.row === name
        && sameField(result, `${candidate.originalName} ${literal}`);
      if (!summary && (!sameField(candidate.originalName, name) || !sameField(literal, result))) return [];
      const printedLine = layout.rows.find(line => line.baseline === row.baseline);
      if (!printedLine || !hasUniqueDirectOriginalReference(row.text, result)) return [];
      if (undated) {
        const panelRows = rows.filter(item => item.tableTop === row.tableTop);
        if (summary || !initialPage || !baselines.has(row.tableTop) || !baselines.has(row.tableBottom)
          || !nativeReviewGlyphsCover(layout, row.tableTop, row.tableBottom, true)
          || rows.filter(other => sameField(other.cells.name, name)).length !== 1
          || !confirmsUndatedPdfTableRow(candidate, old, row, panelRows, layout, baselines, pageId,
            initialSources, reviewedSources, initialPage, page)) return [];
        return [{ candidate, row, panel: undefined, name, result }];
      }
      if (!panel) return [];
      const resultQuotes = [result, row.text, unit ? `${result} ${unit}` : result, ...(summary ? [literal] : [])];
      // 复核有时只保留实际日期和栏目。空的签名栏省略时仍要求其余原字按整段对上。
      const panelText = panel.lines.flatMap(line => line.cells.flatMap(cell =>
        line === panel.details && /^检查医生\s*[:：]$/u.test(cell.text) ? [] : [cell.text])).join(' ');
      const rowText = row.text;
      const tableHeading = row.context.split('\n')[0]!;
      // 旧表框可能省略空列或后续行。标题须从表头开始，且每一处引用都要按实际行列顺序存在。
      const followsTable = (quote: string) => {
        const sections = quote.split(/\r?\n/u);
        const [header] = sections;
        if (!header || sections.length < 2) return false;
        const columns = header.trim().split(/\s+/u);
        if (columns.length < 2 || !columns.includes(row.columnLabel) || !columns.includes(row.nameLabel)) return false;
        const ordered = (parts: string[], actual: string[]) => {
          let offset = -1;
          return parts.every(part => (offset = actual.findIndex((text, index) => index > offset && sameField(text, part))) >= 0);
        };
        return ordered(columns, tableHeading.split('\t'))
          && ordered(sections.slice(1), row.context.split('\n').slice(1))
          && sections.slice(1).some(line => sameField(line, rowText));
      };
      const matchesAnchor = (quote: string, allowed: readonly string[], wholePanel = false) =>
        allowed.some(item => sameField(quote, item))
        || wholePanel && (followsTable(quote) || sameField(panelText, quote)
          && hasUniqueDirectOriginalReference(quote, panel.name) && hasUniqueDirectOriginalReference(quote, row.columnLabel)
          && hasUniqueDirectOriginalReference(quote, panel.date.label)
          && hasUniqueDirectOriginalReference(quote, rowText.replaceAll('\t', ' ')));
      const read = (item: ObservationCandidate, excerpts: typeof initialSources,
        inventory: NonNullable<DirectOriginalReadingResult['pageReadings'][number]['resultInventory']>, initialPass: boolean) => {
        const binding = item.sourceBinding;
        const slot = binding?.structuredSlot;
        const finding = binding?.findingEvidence[0];
        const agreesWithPosition = (before: string, after: string, prefixes: string[], suffixes: string[]) =>
          (!tableText(before) || prefixes.some(text => tableText(text).endsWith(tableText(before))))
          && (!tableText(after) || suffixes.some(text => tableText(text).startsWith(tableText(after))));
        const priorRows = rows.filter(other => other.tableTop === row.tableTop && other.baseline < row.baseline);
        const followingRows = rows.filter(other => other.tableTop === row.tableTop && other.baseline > row.baseline);
        const rowPosition = slot?.rowPosition;
        const columnPosition = slot?.columnPosition;
        const surroundsRow = rowPosition && agreesWithPosition(rowPosition.before, rowPosition.after,
          [row.context.slice(0, row.rowStart), priorRows.map(other => other.cells.name).join('\n')],
          [row.context.slice(row.rowStart + row.text.length), followingRows.map(other => other.cells.name).join('\n')]);
        const surroundsColumn = columnPosition && agreesWithPosition(columnPosition.before, columnPosition.after,
          [tableHeading.slice(0, row.columnStart)], [tableHeading.slice(row.columnStart + row.columnLabel.length)]);
        if (!binding || binding.findingEvidence.length !== 1 || !finding || binding.headingEvidence.length !== 1
          || slot && (slot.kind !== 'table_cell' || slot.axes.length || slot.component
            || rowPosition && (!surroundsRow || ![name, rowText].some(value => sameField(value, rowPosition.row)))
            || columnPosition && (!surroundsColumn || !sameField(columnPosition.label, row.columnLabel)))) return false;
        const lookup = (ref: EvidenceRef) => {
          const source = excerpts.get(ref.sourceSpanId);
          return source?.pageSourceSpanId === pageId && source.clarity === 'clear'
            && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
            && (ref.quote === null || hasUniqueDirectOriginalReference(source.quote, ref.quote)) ? source : undefined;
        };
        const resultSource = lookup(finding);
        const resultQuote = resultSource && (finding.quote ?? resultSource.quote);
        const labelOnly = !initialPass && resultQuote && sameField(resultQuote, name);
        if (resultSource?.role !== 'finding' || !resultQuote || !labelOnly && !matchesAnchor(resultQuote, resultQuotes)) return false;
        const heading = binding.headingEvidence[0]!;
        const headingSource = lookup(heading);
        if (!headingSource || !['heading', 'context', 'finding'].includes(headingSource.role)
          || !matchesAnchor(heading.quote ?? headingSource.quote,
            [name, panel.name, panel.title.cells[0]!.text, panel.date.heading], true)) return false;
        const cellRefs = (refs: EvidenceRef[], allowed: string[], wholePanel = false) => refs.every(ref => {
          const source = lookup(ref);
          return source && matchesAnchor(ref.quote ?? source.quote, allowed, wholePanel);
        });
        if (slot?.kind === 'table_cell' && (!cellRefs(slot.columnEvidence, [row.columnLabel])
          || !cellRefs(slot.rowEvidence, [name, ...resultQuotes])
          || !cellRefs(slot.contextEvidence, [resultQuote], true))) return false;
        if (labelOnly && !slot?.rowEvidence.some(ref => ref.sourceSpanId === finding.sourceSpanId)) return false;
        const entries = inventory.filter(entry => entry.candidateKeys.includes(candidate.localKey));
        return entries.length === 1 && !entries[0]!.classification && entries[0]!.candidateKeys.length === 1
          && [finding.sourceSpanId, ...slot?.rowEvidence.map(ref => ref.sourceSpanId) ?? []].includes(entries[0]!.sourceSpanId)
          && item.evidence.some(ref => ref.sourceSpanId === finding.sourceSpanId)
          && cellRefs(item.evidence, [resultQuote, panel.date.label, name, ...resultQuotes]);
      };
      if (!read(old, initialSources, initialPage?.resultInventory ?? [], true)
        || !read(candidate, reviewedSources, page.resultInventory!, false)) return [];
      return [{ candidate, row, panel, name, result }];
    });
    return matches.length === 1 ? matches : [];
  });
  const locations = new Map<string, PdfTextLocation>();
  const additions = new Map<string, DirectOriginalSourceExcerpt>();
  const reserved = new Set([...reviewedSources.keys(), 'subject', 'metadata', pageId, ...reviewed.extraction.candidates.map(item => item.localKey)]);
  const source = (quote: string, role: DirectOriginalSourceExcerpt['role'], top: number, bottom = top) => {
    const location = { version: 1 as const, top, bottom };
    const localKey = pdfTableExcerptKey(pageId, role, quote, location);
    additions.set(localKey, { localKey, quote, pageSourceSpanId: pageId, role, clarity: 'clear' });
    locations.set(localKey, location);
    return { sourceSpanId: localKey, quote };
  };
  const fixed = new Map(proof.filter(item => proof.filter(other => other.row.baseline === item.row.baseline).length === 1)
    .map(({ candidate, row, panel, name, result }) => {
      const { tableTop, tableBottom, rowStart, columnStart, columnLabel, text, context } = row;
      const finding = source(text, 'finding', row.baseline);
      const heading = panel ? source(panel.name, 'heading', panel.details.baseline) : { ...finding, quote: name };
      const date = panel ? source(panel.date.label, 'date', panel.date.details) : undefined;
      const frame = source(context, 'context', tableTop, tableBottom);
      const findingRef = { ...finding, quote: result };
      const unit = !date && row.cells.unit ? [{ kind: 'unit' as const, evidence: [{ ...finding, quote: row.cells.unit }] }] : [];
      // 行格及共用表头的原复核摘录仍可追溯，整页清单不重复计原结果。
      const evidence = date ? [findingRef, date] : [findingRef, ...candidate.evidence,
        { ...candidate.sourceBinding!.headingEvidence[0]!, quote: columnLabel }];
      const resultCandidate: ObservationCandidate = { ...candidate, originalName: name,
        value: candidate.value.kind === 'text' ? { ...candidate.value, rawText: result } : candidate.value,
        evidence, sourceBinding: {
          headingEvidence: [heading], findingEvidence: [findingRef],
          structuredSlot: { version: 1, kind: 'table_cell', axes: unit, component: null,
            contextEvidence: [{ ...frame, quote: null }], rowEvidence: [{ ...finding, quote: name }],
            columnEvidence: [{ ...frame, quote: columnLabel }],
            rowPosition: { before: context.slice(0, rowStart), row: text, after: context.slice(rowStart + text.length) },
            columnPosition: { before: context.slice(0, columnStart), label: columnLabel,
              after: context.slice(columnStart + columnLabel.length) } }
        } };
      return [candidate.localKey, resultCandidate] as const;
    }));
  if (!fixed.size || [...additions.keys()].some(key => reserved.has(key))) return;
  return { locations, candidateKeys: [...fixed.keys()], reading: { ...reviewed,
    sourceExcerpts: [...reviewed.sourceExcerpts, ...additions.values()],
    extraction: { ...reviewed.extraction, candidates: reviewed.extraction.candidates.map(candidate => fixed.get(candidate.localKey) ?? candidate) },
    pageReadings: reviewed.pageReadings.map(current => current !== page ? current : { ...page, resultInventory: page.resultInventory!.map(item => {
      const candidate = item.candidateKeys.length === 1 && fixed.get(item.candidateKeys[0]!);
      return candidate ? { ...item, sourceSpanId: candidate.sourceBinding!.findingEvidence[0]!.sourceSpanId } : item;
    }) }) } };
}


/** 将已复核的表格结果定位到原生 PDF 中唯一的行，保留原回执及所有原字段。 */
export function verifiedReviewedPdfBandPositions(reading: DirectOriginalReadingResult, pageId: string,
  layout: PdfTextLayout, baselines: ReadonlySet<number>, located: ReadonlyMap<string, PdfTextLocation>) {
  const page = reading.pageReadings.find(item => item.sourceSpanId === pageId);
  const positions = new Map<string, PdfTextLocation>();
  if (!page?.resultInventory?.length || !['read', 'partial'].includes(page.status)) return positions;
  const candidates = reading.extraction.candidates;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const rows = readPdfTableRows(layout, false, true);
  const excludesImages = Boolean(layout.nativeGlyphExclusions?.length);
  const panels = new Map(rows.map(row => row.tableTop).map(top => {
    const index = layout.rows.findIndex(row => row.baseline === top);
    return [top, { title: layout.rows[index - 1]?.cells[0]?.text,
      date: printedSectionHeader(layout.rows[index - 2], layout.rows[index - 1], layout.rows[index], false, true) }] as const;
  }));
  const owners = new Map<number, string[]>();
  for (const candidate of candidates) {
    const binding = candidate.sourceBinding;
    const findingRef = binding?.findingEvidence[0];
    const headingRef = binding?.headingEvidence[0];
    if (!binding || binding.structuredSlot && !excludesImages || binding.findingEvidence.length !== 1 || binding.headingEvidence.length !== 1
      || !findingRef || !headingRef || located.has(findingRef.sourceSpanId)
      || [findingRef, headingRef].some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null)
      || candidate.value.kind === 'unknown' || !candidate.value.rawText
      || candidate.specimen !== null || candidate.bodySite !== null || candidate.issues.length
      || candidate.clinicalContext && (candidate.clinicalContext.status !== 'complete' || candidate.clinicalContext.conditions.length)) continue;
    const finding = sources.get(findingRef.sourceSpanId);
    const heading = sources.get(headingRef.sourceSpanId);
    if (!finding || finding.pageSourceSpanId !== pageId || finding.role !== 'finding' || finding.clarity !== 'clear'
      || !heading || heading.pageSourceSpanId !== pageId || heading.role !== 'heading' || heading.clarity !== 'clear'
      || headingRef.quote !== null && !sameField(headingRef.quote, heading.quote)
      || !candidate.evidence.length || candidate.evidence.some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
        || !excludesImages && (ref.sourceSpanId !== finding.localKey || ref.quote !== null && !sameField(ref.quote, finding.quote)))
      || candidates.some(other => other.localKey !== candidate.localKey
        && other.sourceBinding?.findingEvidence.some(ref => ref.sourceSpanId === finding.localKey))
      || page.resultInventory.filter(item => item.sourceSpanId === finding.localKey).length !== 1
      || !page.resultInventory.some(item => item.sourceSpanId === finding.localKey && !item.classification
        && item.candidateKeys.length === 1 && item.candidateKeys[0] === candidate.localKey)) continue;
    const matches = rows.filter(row => sameField(row.cells.name, candidate.originalName)
      && (sameField(heading.quote, row.cells.name) || sameField(heading.quote, panels.get(row.tableTop)?.title)
        && panels.get(row.tableTop)?.date));
    const row = matches[0];
    if (matches.length !== 1 || !row || !baselines.has(row.baseline)) continue;
    const panel = panels.get(row.tableTop);
    if (!nativeReviewGlyphsCover(layout, panel?.date?.details ?? row.tableTop, row.baseline, true)) continue;
    const { result, unit, range, method, flag } = row.cells;
    const printedFlag = flag ? normalizedDirectOriginalAbnormalFlag(flag) : null;
    if (!result || !sameField(result, candidate.value.rawText) || !sameField(unit, candidate.unitRaw)
      || !sameField(range, candidate.referenceRangeRaw) || !sameField(method, candidate.method)
      || printedFlag === undefined || printedFlag !== normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag)) continue;
    const originalQuote = findingRef.quote ?? finding.quote;
    if (!sameField(originalQuote, finding.quote) && (!excludesImages || !sameField(finding.quote, row.text))
      || ![result, unit ? result + ' ' + unit : result, row.text]
      .some(text => sameField(originalQuote, text))) continue;
    const slot = binding.structuredSlot;
    if (slot && (slot.kind !== 'table_cell' || !sameField(finding.quote, row.text)
      || slot.columnEvidence.length !== 1 || !slot.columnEvidence.every(ref => {
        const source = sources.get(ref.sourceSpanId);
        return ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
          && source?.pageSourceSpanId === pageId && source.clarity === 'clear'
          && sameField(ref.quote ?? source.quote, row.columnLabel) && hasUniqueDirectOriginalReference(source.quote, row.columnLabel);
      }))) continue;
    let dateRefs: EvidenceRef[] = [];
    if (candidate.clinicalDate !== null) {
      const matchingTimes = reading.extraction.reportMetadata?.times.filter(time => time.role === 'examined'
        && time.precision === 'day' && time.value === candidate.clinicalDate && time.evidence.length === 1
        && time.evidence.every(ref => {
          const source = sources.get(ref.sourceSpanId);
          return ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
            && source?.pageSourceSpanId === pageId && source.role === 'date' && source.clarity === 'clear'
            && (ref.quote === null || hasUniqueDirectOriginalReference(source.quote, ref.quote))
            && calendarDateOccurrences(ref.quote ?? source.quote).map(value => value.date).join() === candidate.clinicalDate;
        }));
      if (!matchingTimes?.length || panel?.date?.day !== candidate.clinicalDate) continue;
      dateRefs = matchingTimes.length === 1 ? matchingTimes[0]!.evidence
        : excludesImages ? matchingTimes.flatMap(time => time.evidence.filter(ref => located.get(ref.sourceSpanId)?.top === panel.date!.details)) : [];
      if (!dateRefs.length) continue;
    }
    if (excludesImages && candidate.evidence.some(ref => ref.sourceSpanId === finding.localKey
      ? ref.quote !== null && ![finding.quote, originalQuote].some(text => sameField(ref.quote, text))
      : !dateRefs.some(date => date.sourceSpanId === ref.sourceSpanId && (ref.quote === null || sameField(ref.quote, date.quote))))) continue;
    owners.set(row.baseline, [...(owners.get(row.baseline) ?? []), finding.localKey]);
  }
  for (const [baseline, keys] of owners) if (keys.length === 1) {
    positions.set(keys[0]!, { version: 1, top: baseline, bottom: baseline });
  }
  return positions;
}

/** 同页多个栏目有同名结果时，只给两次都引对结果原话、且分别对应可见原行的候选定位。 */
export function verifiedRepeatedPdfSectionRows(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  pageId: string, layout: PdfTextLayout, baselines: ReadonlySet<number>, reviewedKeys: ReadonlySet<string>): Map<string, PdfTextLocation> {
  const locations = new Map<string, PdfTextLocation>();
  if (initial.documentId !== reviewed.documentId || initial.pageReadings.length !== 1 || reviewed.pageReadings.length !== 1
    || initial.pageReadings[0]?.sourceSpanId !== pageId || reviewed.pageReadings[0]?.sourceSpanId !== pageId
    || !['read', 'partial'].includes(reviewed.pageReadings[0].status)) return locations;
  const results = readPdfTableRows(layout, false, true);
  const oldCandidates = new Map(initial.extraction.candidates.map(item => [item.localKey, item]));
  const oldSources = new Map(initial.sourceExcerpts.map(item => [item.localKey, item]));
  const currentSources = new Map(reviewed.sourceExcerpts.map(item => [item.localKey, item]));
  const comparableFields = ({ evidence: _evidence, sourceBinding: _binding, clinicalDate: _date, ...other }: ObservationCandidate) =>
    stableHash(other);
  const matches = reviewed.extraction.candidates.flatMap(candidate => {
    const initialCandidate = oldCandidates.get(candidate.localKey);
    const label = candidate.originalName;
    const raw = candidate.value.rawText;
    const sameLabel = results.filter(row => sameField(row.cells.name, label) && baselines.has(row.baseline));
    const bindings = [initialCandidate?.sourceBinding, candidate.sourceBinding];
    const [before, after] = bindings;
    if (!reviewedKeys.has(candidate.localKey) || !initialCandidate || candidate.value.kind !== 'text' || !raw
      || sameLabel.length < 2 || textRowNotPerformed.test(tableText(raw))
      || candidate.unitRaw !== null || candidate.referenceRangeRaw !== null || candidate.method !== null
      || candidate.specimen !== null || candidate.bodySite !== null || candidate.reportedAbnormalFlag !== null
      || candidate.issues.length || candidate.clinicalContext
      || candidate.clinicalDate !== null && candidate.clinicalDate !== initialCandidate.clinicalDate
      || comparableFields(candidate) !== comparableFields(initialCandidate) || !before || !after
      || bindings.some(binding => binding?.structuredSlot || binding?.headingEvidence.length !== 1 || binding?.findingEvidence.length !== 1)) return [];
    const find = (prior: EvidenceRef, current: EvidenceRef, role: DirectOriginalSourceExcerpt['role'], expected: string) => {
      if (prior.sourceSpanId !== current.sourceSpanId || [prior, current].some(ref => ref.sourceRole === 'duplicate_source'
        || ref.duplicateBasis != null || ref.quote !== null && !sameField(ref.quote, expected))) return;
      const original = oldSources.get(prior.sourceSpanId);
      const source = currentSources.get(current.sourceSpanId);
      return source && original && source.pageSourceSpanId === pageId && source.clarity === 'clear' && source.role === role
        && sameField(source.quote, expected) && stableHash(original) === stableHash(source) ? source.localKey : undefined;
    };
    const finding = find(before.findingEvidence[0]!, after.findingEvidence[0]!, 'finding', raw);
    const heading = find(before.headingEvidence[0]!, after.headingEvidence[0]!, 'heading', label);
    if (!finding || !heading || bindingOwnerCount(initial, finding) !== 1 || bindingOwnerCount(reviewed, finding) !== 1
      || ![initialCandidate, candidate].every(item => item.evidence.length === 1 && item.evidence[0]?.sourceSpanId === finding
        && item.evidence[0].sourceRole !== 'duplicate_source' && item.evidence[0].duplicateBasis == null
        && (item.evidence[0].quote === null || sameField(item.evidence[0].quote, raw)))) return [];
    const complete = sameLabel.filter(row => sameField(row.cells.result, raw) && !row.cells.unit && !row.cells.range
      && !row.cells.method && !row.cells.flag && !row.cells.annotation && !row.cells.detectionLimit);
    const [row] = complete;
    if (complete.length !== 1 || !row) return [];
    const header = layout.rows.findIndex(line => line.baseline === row.tableTop);
    const panel = printedSectionHeader(layout.rows[header - 2], layout.rows[header - 1], layout.rows[header], false, true);
    if (!panel || !baselines.has(panel.details) || !baselines.has(row.tableTop)
      || !nativeReviewGlyphsCover(layout, panel.details, row.baseline, true)
      || initialCandidate.clinicalDate !== null && initialCandidate.clinicalDate !== panel.day) return [];
    return [{ candidate, label: tableText(label), finding, heading, row }];
  });
  // 仅在同名候选都能分到各自原栏目时补坐标。同一栏或同一摘录不能证明两个独立结果。
  for (const match of matches) {
    const group = matches.filter(other => other.label === match.label);
    const count = reviewed.extraction.candidates.filter(other => sameField(other.originalName, match.label)).length;
    if (group.length < 2 || group.length !== count
      || new Set(group.map(proof => proof.row.tableTop)).size !== count
      || new Set(group.map(proof => proof.finding)).size !== count
      || new Set(group.map(proof => proof.heading)).size !== count) continue;
    locations.set(match.finding, { version: 1, top: match.row.baseline, bottom: match.row.baseline });
  }
  // 页清单可能把有效行和宣教标签填在同一节点。保留清单缺口，仅为两次一致、原表唯一的结果补物理位置。
  const originalInventory = initial.pageReadings[0].resultInventory;
  const currentPage = reviewed.pageReadings[0];
  const anchorKeys = new Set<string>();
  const resultInventory = currentPage.resultInventory?.map(item => {
    if (item.classification?.disposition !== 'education' || item.candidateKeys.length !== 1
      || item.classification.duplicateSourceSpanId !== null || item.classification.evidence.length !== 1) return item;
    const tagRef = item.classification.evidence[0]!;
    const tag = currentSources.get(tagRef.sourceSpanId);
    if (!tag || tag.role !== 'heading' || tag.pageSourceSpanId !== pageId || tag.clarity !== 'clear'
      || (tagRef.quote !== null && !sameField(tagRef.quote, tag.quote))
      || stableHash(tag) !== stableHash(oldSources.get(tag.localKey))) return item;
    const [key] = item.candidateKeys;
    const candidate = reviewed.extraction.candidates.find(row => row.localKey === key);
    const before = key && oldCandidates.get(key);
    const finding = candidate?.sourceBinding?.findingEvidence[0];
    if (!key || !reviewedKeys.has(key) || !candidate || !before || !finding || finding.sourceSpanId !== item.sourceSpanId
      || candidate.clinicalDate === null || candidate.clinicalDate !== before.clinicalDate
      || ![before, candidate].every(row => row.sourceBinding && !row.sourceBinding.structuredSlot
        && row.sourceBinding.findingEvidence.length === 1 && row.sourceBinding.headingEvidence.length === 1)
      || comparableFields(candidate) !== comparableFields(before)
      || !originalInventory?.some(entry => entry.sourceSpanId === item.sourceSpanId
        && entry.candidateKeys.length === 1 && entry.candidateKeys[0] === key
        && (!entry.classification || stableHash(entry.classification) === stableHash(item.classification)))) return item;
    const oldBinding = before.sourceBinding!;
    const oldHeading = oldBinding.headingEvidence[0]!;
    const newHeading = candidate.sourceBinding!.headingEvidence[0]!;
    const oldFinding = oldBinding.findingEvidence[0]!;
    if (![[oldHeading, newHeading], [oldFinding, finding]].every(([a, b]) => a && b
      && a.sourceSpanId === b.sourceSpanId && a.sourceRole !== 'duplicate_source' && a.duplicateBasis == null
      && stableHash(oldSources.get(a.sourceSpanId)) === stableHash(currentSources.get(b.sourceSpanId)))) return item;
    anchorKeys.add(finding.sourceSpanId);
    const { classification: _classification, ...anchor } = item;
    return anchor;
  });
  if (anchorKeys.size && resultInventory) {
    const projected = { ...reviewed, pageReadings: [{ ...currentPage, resultInventory }] };
    const provisional = verifiedReviewedPdfBandPositions(projected, pageId, layout, baselines, locations);
    for (const [key, location] of provisional) if (anchorKeys.has(key)) locations.set(key, location);
  }
  return locations;
}

function bindingOwnerCount(reading: DirectOriginalReadingResult, source: string): number {
  return reading.extraction.candidates.filter(candidate => candidate.sourceBinding?.findingEvidence.some(ref => ref.sourceSpanId === source)).length;
}


/** 多个检查栏目共处一页时，只锁定原表同名、同行、同日且已有清单对应的结果。 */
export function verifyNativeDatedPdfRows(initial: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  rowBaselines?: ReadonlyMap<string, ReadonlySet<number>>, excluded: ReadonlySet<string> = new Set()): NativePdfVerification | undefined {
  const metadata = initial.extraction.reportMetadata;
  if (!metadata?.times.length) return;
  const sources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const layoutsWithCoverage = new Map([...layouts].filter(([, layout]) => layout.reviewTextCoverage === 'native_glyphs'));
  const tables = new Map([...layoutsWithCoverage].map(([pageId, layout]) => [pageId, readPdfTableRows(layout)]));
  const anchors = new Map<string, { source: DirectOriginalSourceExcerpt; location: PdfTextLocation }>();
  const anchor = (pageId: string, quote: string, role: 'date' | 'heading', baseline: number) => {
    const localKey = `pdf_${role}_${stableHash([pageId, quote, baseline]).slice(0, 36)}`;
    anchors.set(localKey, { source: { localKey, pageSourceSpanId: pageId, quote, role, clarity: 'clear' },
      location: { version: 1, top: baseline, bottom: baseline } });
    return { sourceSpanId: localKey, quote };
  };
  const proof = new Map<string, { date: EvidenceRef; heading: EvidenceRef; timeIndex: number; baseline: number; pageId: string }>();
  const adjusted = initial.extraction.candidates.map(candidate => {
    const { sourceBinding: binding, clinicalDate, value } = candidate;
    if (excluded.has(candidate.localKey) || !clinicalDate || value.kind !== 'numeric' || !binding
      || candidate.specimen !== null || candidate.bodySite !== null || candidate.issues.length
      || candidate.clinicalContext && (candidate.clinicalContext.status !== 'complete' || candidate.clinicalContext.conditions.length)
      || binding.findingEvidence.length !== 1 || binding.headingEvidence.length !== 1) return candidate;
    const finding = binding.findingEvidence[0]!;
    const heading = binding.headingEvidence[0]!;
    const excerpt = sources.get(finding.sourceSpanId);
    if (finding.sourceRole === 'duplicate_source' || finding.duplicateBasis != null || heading.sourceRole === 'duplicate_source'
      || heading.duplicateBasis != null || !excerpt || excerpt.clarity !== 'clear' || excerpt.role !== 'finding') return candidate;
    const pageId = excerpt.pageSourceSpanId;
    const layout = layoutsWithCoverage.get(pageId);
    const matches = tables.get(pageId)?.filter(row => sameField(row.cells.name, candidate.originalName) && sameField(row.text, excerpt.quote));
    if (!layout || matches?.length !== 1) return candidate;
    const row = matches[0]!;
    if (rowBaselines && !rowBaselines.get(pageId)?.has(row.baseline)
      || !sameField(row.cells.range, candidate.referenceRangeRaw) || !sameField(row.cells.method, candidate.method)
      || row.cells.annotation || row.cells.detectionLimit) return candidate;
    const headerIndex = layout.rows.findIndex(line => line.baseline === row.tableTop);
    const titleRow = layout.rows[headerIndex - 2];
    const panel = printedSectionHeader(titleRow, layout.rows[headerIndex - 1], layout.rows[headerIndex], false);
    if (!panel || !titleRow || panel.day !== clinicalDate
      || calendarDateOccurrences(panel.label).map(item => item.date).join() !== clinicalDate) return candidate;
    const title = titleRow.cells[0]!.text;
    const validRef = (ref: EvidenceRef, quotes: string[], roles: string[]) => {
      if (ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
        || ref.quote !== null && !quotes.some(quote => sameField(ref.quote, quote))) return false;
      const source = sources.get(ref.sourceSpanId);
      return !source || source.pageSourceSpanId === pageId && source.clarity === 'clear' && roles.includes(source.role)
        && quotes.some(quote => sameField(quote, source.quote));
    };
    if (!validRef(heading, [title, candidate.originalName, panel.heading], ['heading', 'context'])) return candidate;
    const times = metadata.times.flatMap((time, index) => time.value === clinicalDate && time.role === 'examined'
      && time.precision === 'day' && time.evidence.length > 0 && time.evidence.every(ref =>
        validRef(ref, [panel.label, panel.heading, clinicalDate], ['date', 'heading', 'context'])) ? [index] : []);
    if (times.length !== 1) return candidate;
    const timeIndex = times[0]!;
    const dateRefs = new Set(metadata.times[timeIndex]!.evidence.map(ref => ref.sourceSpanId));
    if (candidate.evidence.some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || ref.sourceSpanId !== finding.sourceSpanId
        && !(ref.sourceSpanId === heading.sourceSpanId && validRef(ref, [title, candidate.originalName, panel.heading], ['heading', 'context']))
        && !(dateRefs.has(ref.sourceSpanId) && validRef(ref, [panel.label, panel.heading, clinicalDate], ['date', 'heading', 'context'])))) return candidate;
    const slot = binding.structuredSlot ?? { version: 1 as const, kind: 'table_cell' as const,
      contextEvidence: [], rowEvidence: [], columnEvidence: [], axes: [], component: null };
    const fixedHeading = anchor(pageId, title, 'heading', titleRow.baseline);
    const fixedDate = anchor(pageId, panel.label, 'date', panel.details);
    proof.set(candidate.localKey, { date: fixedDate, heading: fixedHeading, timeIndex, baseline: row.baseline, pageId });
    return { ...candidate, evidence: candidate.evidence.filter(ref => ref.sourceSpanId === finding.sourceSpanId),
      sourceBinding: { ...binding, headingEvidence: [fixedHeading], structuredSlot: slot } };
  });
  // 两个初读条目命中同一物理行时，保留给独立复核。
  const owners = new Map<string, number>();
  const rowKey = ({ pageId, baseline }: { pageId: string; baseline: number }) => `${pageId}:${baseline}`;
  for (const item of proof.values()) owners.set(rowKey(item), (owners.get(rowKey(item)) ?? 0) + 1);
  const targets = new Set([...proof].filter(([, item]) => owners.get(rowKey(item)) === 1).map(([key]) => key));
  if (!targets.size || [...anchors.keys()].some(key => sources.has(key))) return;
  const prepared: DirectOriginalReadingResult = { ...initial,
    sourceExcerpts: [...initial.sourceExcerpts, ...[...anchors.values()].map(item => item.source)],
    extraction: { ...initial.extraction, candidates: adjusted.map((candidate, index) =>
      targets.has(candidate.localKey) ? candidate : initial.extraction.candidates[index]!) } };
  const correction = bindPdfTableEvidence(prepared, layoutsWithCoverage, targets, false, rowBaselines);
  if (!correction) return;
  const nativeDates = new Map<number, Map<string, EvidenceRef>>();
  const keptAnchors = new Set<string>();
  const candidateKeys: string[] = [];
  const candidates = correction.reading.extraction.candidates.map((candidate, index) => {
    const item = proof.get(candidate.localKey);
    if (!item || !targets.has(candidate.localKey)
      || !candidate.sourceBinding?.findingEvidence.some(ref => correction.locations.has(ref.sourceSpanId))) {
      return initial.extraction.candidates[index]!;
    }
    candidateKeys.push(candidate.localKey);
    keptAnchors.add(item.heading.sourceSpanId);
    keptAnchors.add(item.date.sourceSpanId);
    const refs = nativeDates.get(item.timeIndex) ?? new Map();
    refs.set(item.date.sourceSpanId, item.date);
    nativeDates.set(item.timeIndex, refs);
    return { ...candidate, evidence: [...candidate.evidence, item.date] };
  });
  if (!candidateKeys.length) return;
  for (const key of keptAnchors) correction.locations.set(key, anchors.get(key)!.location);
  const timeEvidence = metadata.times.map((time, index) => {
    const refs = nativeDates.get(index);
    if (!refs) return time;
    const existing = time.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'date');
    return { ...time, evidence: [...existing, ...refs.values()] };
  });
  return { ...correction, candidateKeys, reading: { ...correction.reading,
    sourceExcerpts: correction.reading.sourceExcerpts.filter(source => !anchors.has(source.localKey) || keptAnchors.has(source.localKey)),
    extraction: { ...correction.reading.extraction, candidates, reportMetadata: { ...metadata, times: timeEvidence } } } };
}

/** 用实际表格头、原文和一一对应的结果行消除清单移位。只处理边界明确的单个有日期栏目。 */
function bindNativeDatedTableSection(reading: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  rows: ReadonlyMap<string, readonly PdfTableRow[]>, limits: ReadonlyMap<string, ReadonlySet<number>>) {
  const [page] = reading.pageReadings;
  const metadata = reading.extraction.reportMetadata;
  const time = metadata?.times[0];
  const dateRef = time?.evidence[0];
  if (reading.pageReadings.length !== 1 || !page || page.status !== 'read' || !page.resultInventory
    || !metadata || metadata.times.length !== 1 || time?.role !== 'examined' || time.precision !== 'day'
    || time.evidence.length !== 1 || !dateRef || dateRef.sourceRole === 'duplicate_source' || dateRef.duplicateBasis != null) return;
  const layout = layouts.get(page.sourceSpanId);
  const band = layout?.rows.filter(row => limits.get(page.sourceSpanId)?.has(row.baseline));
  const data = rows.get(page.sourceSpanId);
  const date = printedSectionHeader(band?.[0], band?.[1], band?.[2]);
  const candidates = reading.extraction.candidates;
  if (!layout || !band || !data?.length || !date || date.day !== time.value || data.length !== candidates.length
    || !nativeReviewGlyphsCover(layout, band[0]!.baseline, data.at(-1)!.tableBottom)
    || data.some(row => row.tableTop !== band[2]?.baseline)) return;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const heading = sources.get(dateRef.sourceSpanId);
  if (heading?.role !== 'heading' || heading.clarity !== 'clear' || heading.pageSourceSpanId !== page.sourceSpanId
    || !sameField(heading.quote, date.heading) || dateRef.quote !== null && !sameField(dateRef.quote, date.label)) return;
  const inventory: NonNullable<typeof page.resultInventory> = [];
  const found = new Set<number>();
  for (const candidate of candidates) {
    const binding = candidate.sourceBinding;
    const ref = binding?.findingEvidence[0];
    const source = ref && sources.get(ref.sourceSpanId);
    if (candidate.clinicalDate !== date.day || binding?.findingEvidence.length !== 1 || !ref || ref.sourceRole === 'duplicate_source'
      || ref.duplicateBasis != null || source?.role !== 'finding' || source.clarity !== 'clear' || source.pageSourceSpanId !== page.sourceSpanId
      || binding.headingEvidence.length !== 1 || binding.headingEvidence[0]!.sourceSpanId !== heading.localKey) return;
    const matches = data.filter(row => sameField(row.cells.name, candidate.originalName)
      && (sameField(row.text, source.quote) || sameField(rowWithTableLabels(row), source.quote)));
    const match = matches[0];
    if (matches.length !== 1 || !match || found.has(match.baseline)) return;
    found.add(match.baseline);
    inventory.push({ sourceSpanId: source.localKey, candidateKeys: [candidate.localKey] });
  }
  const expected = new Set(inventory.map(item => item.sourceSpanId));
  const present = new Set(page.resultInventory.map(item => item.sourceSpanId));
  if (expected.size !== data.length || present.size !== page.resultInventory.length || [...expected].some(id => !present.has(id))
    || page.resultInventory.some(item => item.classification || item.candidateKeys.length !== 1
      || !expected.has(item.sourceSpanId) && item.sourceSpanId !== heading.localKey)) return;
  const dateKey = `pdf-date-${stableHash({ page: page.sourceSpanId, date: date.label, row: date.details }).slice(0, 32)}`;
  if (sources.has(dateKey)) return;
  const dateSource: DirectOriginalSourceExcerpt = { localKey: dateKey, pageSourceSpanId: page.sourceSpanId,
    role: 'date', clarity: 'clear', quote: date.label };
  const dateEvidence = { ...dateRef, sourceSpanId: dateKey, quote: date.label };
  const contextBaselines = new Set(band.slice(0, 3).map(row => row.baseline));
  const lastResult = data.at(-1)!.baseline;
  const tail = band.filter(row => row.baseline > lastResult);
  if (printedSectionHeader(tail[0], tail[1], tail[2])) {
    for (const row of tail.slice(0, 3)) contextBaselines.add(row.baseline);
  }
  const footer = tail.at(-1);
  const previous = band.at(-2);
  if (footer?.cells.length === 1 && previous && layout?.pageHeight && footer.baseline > layout.pageHeight * 0.94
    && footer.baseline - previous.baseline > 25 && /^\d{1,3}$/u.test(footer.cells[0]!.text)
    && footer.cells[0]!.left > band[2]!.cells[0]!.left + 40) contextBaselines.add(footer.baseline);
  const next: DirectOriginalReadingResult = { ...reading, sourceExcerpts: [...reading.sourceExcerpts, dateSource],
    pageReadings: [{ ...page, resultInventory: inventory }], extraction: { ...reading.extraction,
      reportMetadata: { ...metadata, times: [{ ...time, evidence: [dateEvidence] }] } } };
  return { reading: next, headingKey: heading.localKey, dateEvidence, contextBaselines,
    dateLocation: { version: 1 as const, top: date.details, bottom: date.details } };
}

/** 只认同页有唯一采样时间和样本类型的检验表。已有日期角色及项目归属不能由字段相似推断。 */
function verifyNativeLabFields(candidate: ObservationCandidate, row: PdfTableRow, layout: PdfTextLayout,
  finding: DirectOriginalSourceExcerpt, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>,
  subject: DirectOriginalReadingResult['extraction']['subject'], metadata: ReportMetadataCandidate | null | undefined,
  verifiedColumnReference?: { columnKey: string; rowKey: string }): NativeLabFields | undefined {
  const { clinicalDate, sourceBinding } = candidate;
  if (!clinicalDate || !candidate.specimen || !sourceBinding || !row.cells.result || candidate.bodySite !== null
    || candidate.issues.length || candidate.clinicalContext && candidate.clinicalContext.status !== 'complete') return;
  const printed = parseDirectOriginalPrintedNumber(row.cells.result);
  if (!printed || candidate.value.kind !== 'numeric' && (candidate.value.kind !== 'qualitative' || !printed.polarity
    || candidate.value.category !== null && normalizedDirectOriginalAbnormalFlag(candidate.value.category) !== printed.polarity)) return;
  if (candidate.clinicalContext?.conditions.length) {
    // 跨行条件没有单独坐标时，只在整页原生字形均可核验时使用。
    if (layout.nativeGlyphExclusions?.length) return;
    const nativeText = compactPdfText(layout.rows.map(line => line.cells.map(cell => cell.text).join(' ')).join('\n'));
    if (candidate.clinicalContext.conditions.some(ref => {
      const source = sources.get(ref.sourceSpanId);
      if (!source || source.pageSourceSpanId !== finding.pageSourceSpanId || source.clarity !== 'clear'
        || !isDirectOriginalConditionSourceRole(source.role)) return true;
      const original = compactPdfText(source.quote);
      const offset = nativeText.indexOf(original);
      return !original || offset < 0 || nativeText.indexOf(original, offset + 1) >= 0
        || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote);
    })) return;
  }

  const cells = layout.rows.flatMap(line => line.cells.map(cell => ({ ...cell, baseline: line.baseline })));
  const names = cells.flatMap(cell => {
    const name = /^姓名\s*[:：]\s*(\S+)$/u.exec(tableText(cell.text))?.[1];
    return name ? [{ name, baseline: cell.baseline }] : [];
  });
  if (subject.confidence !== 'explicit' || names.length !== 1 || !sameField(names[0]!.name, subject.reportedName)) return;
  const specimens = cells.flatMap(cell => {
    const match = /^(?:样本|标本)(?:类型|种类)\s*[:：]\s*(\S+)$/u.exec(tableText(cell.text));
    return match ? [{ ...cell, value: match[1] }] : [];
  });
  const dates = cells.flatMap(cell => {
    const match = /^(?:采样|采集)(?:日期|时间)\s*[:：]\s*(.+)$/u.exec(tableText(cell.text));
    return match ? [{ ...cell, literal: match[1]! }] : [];
  });
  const samples = metadata?.times.filter(time => time.role === 'sampled') ?? [];
  const date = samples[0]?.evidence[0];
  const source = date && sources.get(date.sourceSpanId);
  if (specimens.length !== 1 || !sameField(specimens[0]!.value, candidate.specimen) || dates.length !== 1
    || samples.length !== 1 || samples[0]!.value !== clinicalDate || samples[0]!.precision !== 'day' || samples[0]!.evidence.length !== 1
    || !date || date.sourceRole === 'duplicate_source' || date.duplicateBasis != null
    || source?.role !== 'date' || source.clarity !== 'clear' || source.pageSourceSpanId !== finding.pageSourceSpanId
    || ![dates[0]!.text, dates[0]!.literal].some(text => compactPdfText(source.quote) === compactPdfText(text))
    || date.quote !== null && !hasUniqueDirectOriginalReference(source.quote, date.quote)
    || calendarDateOccurrences(date.quote ?? source.quote).map(item => item.date).join() !== clinicalDate) return;
  if (layout.nativeGlyphExclusions?.length && [names[0]!, specimens[0]!, dates[0]!].some(({ baseline }) =>
    !nativeReviewGlyphsCover(layout, baseline, baseline))) return;
  if (candidate.evidence.some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
    || ref.sourceSpanId !== finding.localKey && (ref.sourceSpanId !== date.sourceSpanId
      || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote)))) return;

  const headingIds = new Set<string>();
  let useRowHeading = false;
  const section = layout.rows.findLast(line => line.baseline > row.tableTop && line.baseline < row.baseline && line.cells.length === 1);
  for (const ref of sourceBinding.headingEvidence) {
    const heading = sources.get(ref.sourceSpanId);
    if (ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null) return;
    if (!heading && ref.quote === null && sourceBinding.headingEvidence.length === 1
      && hasUniqueDirectOriginalReference(finding.quote, candidate.originalName)) {
      useRowHeading = true;
      continue;
    }
    if (!heading || heading.pageSourceSpanId !== finding.pageSourceSpanId || heading.clarity !== 'clear'
      || !sameField(heading.quote, ref.quote ?? heading.quote)) return;
    if (heading === finding && sourceBinding.headingEvidence.length === 1 && exactLabelledTableRow(row, heading.quote)) {
      headingIds.add(ref.sourceSpanId);
      useRowHeading = true;
      continue;
    }
    if (verifiedColumnReference && ref.sourceSpanId === verifiedColumnReference.columnKey && heading.role === 'heading'
      && sameField(heading.quote, row.columnLabel)) {
      headingIds.add(verifiedColumnReference.rowKey);
      useRowHeading = true;
      continue;
    }
    if (['heading', 'finding'].includes(heading.role) && sameField(heading.quote, row.cells.name)) {
      headingIds.add(ref.sourceSpanId);
      useRowHeading ||= heading.role === 'finding' && sourceBinding.headingEvidence.length === 1;
      continue;
    }
    if (heading.role !== 'heading' || !sameField(heading.quote, section?.cells[0]?.text)) return;
  }
  return { date, dateText: dates[0]!.text, dateBaseline: dates[0]!.baseline,
    specimen: specimens[0]!.text, specimenBaseline: specimens[0]!.baseline,
    headingIds, useRowHeading, sources };
}

/** 用同页的实际列坐标核对分别抄出的项目名、结果格和完整表框。 */
function verifySplitNativeLabRow(reading: DirectOriginalReadingResult, candidate: ObservationCandidate, row: PdfTableRow,
  layout: PdfTextLayout, finding: DirectOriginalSourceExcerpt, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>,
  verifiedLab?: NativeLabFields, reviewedSingleRow = false) {
  const pageId = finding.pageSourceSpanId;
  const binding = candidate.sourceBinding!;
  const slot = binding.structuredSlot;
  const result = binding.findingEvidence[0]!;
  const { name, result: value, unit, range, method } = row.cells;
  if (slot?.kind !== 'table_cell' || candidate.value.kind !== 'numeric' || !name || !value || !unit || !method
    || !sameField(finding.quote, value) || !sameField(result.quote ?? finding.quote, value)
    || !sameField(range, candidate.referenceRangeRaw) || !sameField(method, candidate.method)
    || !hasUniqueDirectOriginalReference(row.context.replaceAll('\t', ' '), value)) return;

  const entries = reading.pageReadings.find(page => page.sourceSpanId === pageId)?.resultInventory ?? [];
  const inventory = entries.filter(item => item.candidateKeys.includes(candidate.localKey));
  const item = inventory[0];
  const context = slot.contextEvidence[0];
  const frame = context && sources.get(context.sourceSpanId);
  const rowRef = slot.rowEvidence[0];
  const column = slot.columnEvidence[0];
  if (inventory.length !== 1 || !item || item.classification || item.candidateKeys.length !== 1
    || !frame || frame === finding || slot.contextEvidence.length !== 1
    || item.sourceSpanId !== frame.localKey && !(reviewedSingleRow && item.sourceSpanId === rowRef?.sourceSpanId)
    || entries.some(other => other !== item && (other.sourceSpanId === finding.localKey || other.sourceSpanId === frame.localKey))) return;

  const exactRef = (ref: EvidenceRef | undefined, text: string | undefined, roles: DirectOriginalSourceExcerpt['role'][]) => {
    const source = ref && sources.get(ref.sourceSpanId);
    return text && ref && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
      && source?.pageSourceSpanId === pageId && source.clarity === 'clear' && roles.includes(source.role)
      && sameField(source.quote, text) && sameField(ref.quote ?? source.quote, text);
  };
  const heading = binding.headingEvidence[0];
  const columnHeading = reviewedSingleRow && heading?.sourceSpanId === column?.sourceSpanId
    && exactRef(heading, row.columnLabel, ['heading']);
  const contextOnTable = exactRef(context, row.context, ['context', 'finding']) || reviewedSingleRow
    && context && exactRef({ ...context, quote: null }, row.context, ['context', 'finding'])
    && context.quote !== null && hasUniqueDirectOriginalReference(frame.quote, context.quote);
  if (binding.headingEvidence.length !== 1 || !columnHeading && !exactRef(heading, name, ['heading', 'finding'])
    || slot.rowEvidence.length !== 1 || !exactRef(rowRef, name, ['heading', 'finding'])
    || slot.columnEvidence.length !== 1 || !exactRef(column, row.columnLabel, ['heading', 'context'])
    || !contextOnTable
    || slot.component && (slot.component.kind !== 'quantitative' || slot.component.evidence.length !== 1
      || slot.component.evidence[0]!.sourceSpanId !== result.sourceSpanId)
    || new Set(slot.axes.map(axis => axis.kind)).size !== slot.axes.length
    || slot.axes.some(axis => axis.evidence.length !== 1 || !exactRef(axis.evidence[0],
      axis.kind === 'unit' ? unit : axis.kind === 'method' ? method : undefined, ['finding', 'heading', 'context']))) return;
  const rowPosition = slot.rowPosition;
  const columnPosition = slot.columnPosition;
  // 分散引用已由整表和唯一行列重新定位时，只容许无上下文的序号或列表头占位。
  const rowPlaceholder = reviewedSingleRow && rowPosition && rowPosition.before === '' && rowPosition.after === ''
    && /^\d+$/u.test(rowPosition.row);
  const columnPlaceholder = reviewedSingleRow && columnPosition && columnPosition.before === '' && columnPosition.after === ''
    && sameField(columnPosition.label, row.columnLabel);
  if (rowPosition && !rowPlaceholder && (!sameField(rowPosition.before, row.context.slice(0, row.rowStart))
    || !sameField(rowPosition.row, row.text) || !sameField(rowPosition.after, row.context.slice(row.rowStart + row.text.length)))
    || columnPosition && !columnPlaceholder && (!sameField(columnPosition.before, row.context.slice(0, row.columnStart))
      || !sameField(columnPosition.label, row.columnLabel)
      || !sameField(columnPosition.after, row.context.slice(row.columnStart + row.columnLabel.length)))) return;

  const { subject, reportMetadata } = reading.extraction;
  const primary = reportMetadata?.times[reportMetadata.primaryClinicalTimeIndex ?? -1];
  if (primary?.role !== 'sampled' || primary.value !== candidate.clinicalDate || subject.evidence.length !== 1) return;
  const nameCells = layout.rows.flatMap(line => line.cells.filter(cell => /^姓名\s*[:：]\s*\S+$/u.test(tableText(cell.text))));
  if (nameCells.length !== 1 || !exactRef(subject.evidence[0], nameCells[0]!.text, ['identity'])) return;
  const lab = verifiedLab ?? verifyNativeLabFields(candidate, row, layout, finding, sources, subject, reportMetadata,
    columnHeading && column && rowRef ? { columnKey: column.sourceSpanId, rowKey: rowRef.sourceSpanId } : undefined);
  if (!lab) return;
  // 保留原回执的证据摘录，包括窄结果、独立行列、整表及方法／单位。仅主结果和清单改指坐标核实的行。
  const originalRefs = new Map<string, EvidenceRef>();
  for (const ref of [result, heading!, rowRef!, column!, context!, ...slot.axes.flatMap(axis => axis.evidence)]) {
    if (ref.sourceSpanId === lab.date.sourceSpanId) continue;
    originalRefs.set(ref.sourceSpanId, ref);
  }
  const identityId = subject.evidence[0]!.sourceSpanId;
  const emptyIdentity = reviewedSingleRow && entries.filter(entry => entry.sourceSpanId === identityId);
  const identityInventoryId = emptyIdentity && emptyIdentity.length === 1 && !emptyIdentity[0]!.classification
    && !emptyIdentity[0]!.candidateKeys.length ? identityId : undefined;
  return { lab, inventoryId: item.sourceSpanId, identityInventoryId, originalRefs: [...originalRefs.values()] };
}

/** 只把原表能独立证明的条目从 P03 数据核对中移出。页面清单、身份、时间仍独立复核。 */
export function verifyNativePdfTableCandidates(initial: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  rowBaselines?: ReadonlyMap<string, ReadonlySet<number>>, splitLabRows = true): NativePdfVerification | undefined {
  if (!layouts.size) return;
  const rows = new Map([...layouts].map(([page, layout]) => [page, readPdfTableRows(layout)
    .filter(row => !rowBaselines || rowBaselines.get(page)?.has(row.baseline))]));
  const section = rowBaselines && bindNativeDatedTableSection(initial, layouts, rows, rowBaselines);
  const reading = section?.reading ?? initial;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const labFields = new Map<string, NativeLabFields>();
  const targets = new Set(reading.extraction.candidates.flatMap(candidate => {
    const binding = candidate.sourceBinding;
    const finding = binding?.findingEvidence[0];
    const source = finding && sources.get(finding.sourceSpanId);
    if (!binding || !source) return [];
    const matches = rows.get(source.pageSourceSpanId)?.filter(row => sameField(row.cells.name, candidate.originalName));
    if (matches?.length !== 1) return [];
    const row = matches[0]!;
    const layout = layouts.get(source.pageSourceSpanId)!;
    if (!nativeReviewGlyphsCover(layout, row.tableTop, row.tableBottom)) return [];
    const lab = !rowBaselines && verifyNativeLabFields(candidate, row, layout, source, sources,
      reading.extraction.subject, reading.extraction.reportMetadata);
    if (lab && (sameField(row.cells.range, candidate.referenceRangeRaw) || isCopiedDetectionLimit(candidate, row))
      && sameField(row.cells.method, candidate.method)) {
      labFields.set(candidate.localKey, lab);
      return [candidate.localKey];
    }
    if (candidate.evidence.some(ref => ref.sourceSpanId !== source.localKey)) return [];
    const status = rowBaselines && printedTableStatus(candidate, row, finding.quote ?? source.quote);
    const noResult = status?.kind === 'unknown';
    const scopedQualitative = rowBaselines !== undefined && (status?.kind === 'qualitative' || isPlainPdfTableQualitative(candidate));
    if (!noResult && !scopedQualitative && (binding.structuredSlot?.kind !== 'table_cell' || candidate.value.kind !== 'numeric')
      || !section && !noResult && candidate.clinicalDate !== null || candidate.bodySite !== null || candidate.specimen !== null || candidate.issues.length
      || candidate.clinicalContext && (candidate.clinicalContext.status !== 'complete' || candidate.clinicalContext.conditions.length)) return [];
    if (!sameField(row.cells.range, candidate.referenceRangeRaw) || !sameField(row.cells.method, candidate.method)
      || binding.headingEvidence.some(ref => {
        if ((scopedQualitative || noResult) && ref.sourceSpanId === source.localKey) {
          return ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null || ref.quote !== null && !sameField(ref.quote, row.cells.name);
        }
        const heading = sources.get(ref.sourceSpanId);
        return heading?.pageSourceSpanId !== source.pageSourceSpanId || heading.role !== 'heading' || heading.clarity !== 'clear'
          || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
          || (noResult || section?.headingKey === ref.sourceSpanId ? !hasUniqueDirectOriginalReference(heading.quote, ref.quote ?? heading.quote)
            : !sameField(heading.quote, row.cells.name) || !sameField(ref.quote ?? heading.quote, row.cells.name));
      })) return [];
    return [candidate.localKey];
  }));
  if (!targets.size) return;
  const correction = bindPdfTableEvidence(reading, layouts, targets, false, rowBaselines, labFields, { splitLabRows });
  const candidateKeys = correction?.reading.extraction.candidates.filter(candidate => targets.has(candidate.localKey)
    && candidate.sourceBinding?.findingEvidence.some(ref => correction.locations.has(ref.sourceSpanId))).map(candidate => candidate.localKey);
  if (!correction || !candidateKeys?.length) return;
  if (section) {
    correction.locations.set(section.dateEvidence.sourceSpanId, section.dateLocation);
    const verified = new Set(candidateKeys);
    const candidates = correction.reading.extraction.candidates.map(candidate => verified.has(candidate.localKey)
      ? { ...candidate, evidence: [...candidate.evidence, section.dateEvidence] } : candidate);
    return { ...correction, candidateKeys, contextBaselines: section.contextBaselines,
      reading: { ...correction.reading, extraction: { ...correction.reading.extraction, candidates } } };
  }
  return { ...correction, candidateKeys };
}

/** 只有行段的每一行都是已核的原表结果时，才能同时结清条目和该行段的清单。 */
export function coversNativePdfTableBand(correction: NativePdfVerification,
  layout: PdfTextLayout): boolean {
  if (correction.reading.extraction.candidates.length !== correction.candidateKeys.length) return false;
  const baselines = new Set(correction.reading.extraction.candidates.flatMap(candidate => {
    const id = candidate.sourceBinding?.findingEvidence[0]?.sourceSpanId;
    const location = id && correction.locations.get(id);
    return location && location.top === location.bottom ? [location.top] : [];
  }));
  return baselines.size === correction.candidateKeys.length
    && layout.rows.every(row => baselines.has(row.baseline) || correction.contextBaselines?.has(row.baseline));
}

/** 待核原句都能在缩小后的原生文字层定位时，可以省去原图和已核行。 */
export function pendingPdfBandText(layout: PdfTextLayout, verifiedBaselines: ReadonlySet<number>,
  pending: readonly DirectOriginalSourceExcerpt[]): string | undefined {
  if (layout.reviewTextCoverage !== 'native_glyphs' || !verifiedBaselines.size || !pending.length
    || pending.some(source => source.clarity !== 'clear')) return;
  const text = layout.rows.filter(row => !verifiedBaselines.has(row.baseline)).map(row => row.cells.map(cell => cell.text).join('\t')).join('\n');
  const compact = compactPdfText(text);
  if (!pending.every(source => source.quote.split(/\r?\n/u).map(compactPdfText).every(line => compact.includes(line)))) return;
  return text || undefined;
}
