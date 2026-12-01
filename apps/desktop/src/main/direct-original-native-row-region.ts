import { directOriginalReadingResultSchema, type DirectOriginalReadingRepair, type DirectOriginalReadingResult,
  type DirectOriginalSourceExcerpt, type ObservationCandidate, type PdfTextLocation } from '@contracts';
import { hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag, numericValueConsistent,
  parseDirectOriginalPrintedNumber, stableHash } from '@core';
import type { PdfPageTextProof, PdfTextRow } from '@ingestion';
import { printedNonperformance } from './direct-original-no-result.js';
import { isPdfTableItemLabel, isPdfTableResultLabel, tableText } from './direct-original-pdf-table.js';

export type NativePdfRowBounds = { left: number; top: number; right: number; bottom: number };
type RowCell = { text: string; bounds: NativePdfRowBounds };
export type NativePdfRegionRow = { baseline: number; item: RowCell; result: RowCell };
export type NativePdfRowRegion = {
  originalSha256: string;
  page: number;
  bounds: NativePdfRowBounds;
  rows: readonly NativePdfRegionRow[];
  resultHeader?: string;
};

const compact = (text: string) => tableText(text).replace(/\s+/gu, '');
const observedConclusion = /^(?:未见(?:明显)?异常|no (?:apparent )?abnormalit(?:y|ies)(?: detected)?|unremarkable)[。.]?$/iu;
const absent = /^(?:无|no)$/iu;
const present = /^(?:有|yes)$/iu;
const notDetected = /^(?:未检出|未检测到|not detected|non[ -]?reactive)$/iu;
const detected = /^(?:已?检出|弱阳性|detected|reactive)$/iu;
const nonResultItem = /既往|(?:病|用药|家族|过敏)史|(?:目前|当前)用药|药物清单|\b(?:history|medications?|checklist)\b/iu;
const printedOptions = /[□☐☑✓√✔]|阴性\s*[/、]\s*阳性|阳性\s*[/、]\s*阴性|\byes\s*\/\s*no\b/iu;

function explicitResultMeaning(text: string): 'normal' | 'positive' | 'negative' | undefined {
  const raw = tableText(text);
  const meaning = normalizedDirectOriginalAbnormalFlag(raw);
  if (meaning === 'normal' || meaning === 'positive' || meaning === 'negative') return meaning;
  if (observedConclusion.test(raw)) return 'normal';
  if (notDetected.test(raw)) return 'negative';
  if (detected.test(raw)) return 'positive';
}

// “无”和“有”必须由同表的明确结果字面或列头确定角色。
const isResult = (text: string) => Boolean(explicitResultMeaning(text) || absent.test(tableText(text)) || present.test(tableText(text)));
const lineTolerance = 1;
const near = (left: number, right: number) => Math.abs(left - right) <= lineTolerance;

/** 只在本机已核整页的同一规则表框内定位前两个相邻的有字格。允许结果格向空列合并。 */
export function planNativePdfRowRegion(proof: PdfPageTextProof | undefined): NativePdfRowRegion | undefined {
  if (!proof || proof.layout.reviewTextCoverage !== 'native_glyphs') return;
  const { layout, pageWidth: width, ruledGrid } = proof;
  const height = layout.pageHeight;
  if (!width || !height || !ruledGrid?.length || !Number.isFinite(width) || !Number.isFinite(height)) return;
  const vertical = ruledGrid.filter(rule => rule.axis === 'vertical' && rule.visible);
  const left = Math.min(...vertical.map(rule => rule.fixed));
  const right = Math.max(...vertical.map(rule => rule.fixed));
  const levels = [...new Set(ruledGrid.filter(rule => rule.axis === 'horizontal' && near(rule.start, left) && near(rule.end, right)
    && [left, right].every(edge => vertical.some(side => near(side.fixed, edge)
      && side.start <= rule.fixed + lineTolerance && side.end >= rule.fixed - lineTolerance))).map(rule => rule.fixed))]
    .sort((first, second) => first - second);
  if (levels.length < 3 || levels.length > 9 || levels.some((level, index) =>
    index > 0 && level - levels[index - 1]! <= 2 * lineTolerance)) return;
  const top = levels[0]!, bottom = levels.at(-1)!;
  const rows = layout.rows.filter(row => row.baseline > top && row.baseline < bottom);
  if (rows.length !== levels.length - 1) return;
  const first = rows[0];
  const header = first?.cells.length === 2 && isPdfTableItemLabel(first.cells[0]!.text)
    && isPdfTableResultLabel(first.cells[1]!.text) ? first : undefined;
  const dataRows = header ? rows.slice(1) : rows;
  if (!dataRows.length || !header && !dataRows.some(row => explicitResultMeaning(row.cells[1]?.text ?? ''))) return;
  const normalize = (box: NativePdfRowBounds): NativePdfRowBounds =>
    ({ left: box.left / width, top: box.top / height, right: box.right / width, bottom: box.bottom / height });
  const geometry = rows.map((row, index) => {
    const [item, result] = row.cells;
    const rowTop = levels[index]!, rowBottom = levels[index + 1]!;
    if (row.cells.length !== 2 || !item || !result || !row.ink || row.ink.top <= rowTop || row.ink.bottom >= rowBottom
      || item.left <= left || item.right >= result.left || result.right >= right || row.baseline <= rowTop || row.baseline >= rowBottom
      || !/\p{L}/u.test(item.text) || nonResultItem.test(tableText(item.text)) || printedOptions.test(tableText(result.text))
      || !header && !isResult(result.text)) return;
    const dividers = vertical.filter(rule => rule.fixed > left + lineTolerance && rule.start <= rowTop + lineTolerance
      && rule.end >= rowBottom - lineTolerance).map(rule => rule.fixed).sort((first, second) => first - second);
    const [divider, following] = dividers;
    if (divider === undefined || following === undefined || item.right >= divider || result.left <= divider
      || result.right >= following) return;
    return { row, divider, projected: {
      baseline: row.baseline,
      item: { text: item.text, bounds: normalize({ left: item.left, right: item.right, ...row.ink }) },
      result: { text: result.text, bounds: normalize({ left: result.left, right: result.right, ...row.ink }) }
    } satisfies NativePdfRegionRow };
  });
  const complete = geometry.filter(entry => entry !== undefined);
  if (complete.length !== rows.length) return;
  const found = complete.filter(entry => entry.row !== header);
  const anchor = found[0]!;
  if (complete.some(entry => !near(entry.divider, anchor.divider))
    || found.some(entry => !near(entry.row.cells[0]!.left, anchor.row.cells[0]!.left)
    || !near(entry.row.cells[1]!.left, anchor.row.cells[1]!.left))) return;
  const names = found.map(({ projected }) => compact(projected.item.text));
  if (new Set(names).size !== names.length || names.some(name => layout.rows.flatMap(row => row.cells)
    .filter(cell => compact(cell.text) === name).length !== 1)) return;
  const box = { left: Math.max(0, left - 3), top: Math.max(0, top - 3),
    right: Math.min(width, Math.max(...rows.map(row => row.cells[1]!.right)) + 5), bottom: Math.min(height, bottom + 3) };
  const inCrop = (row: PdfTextRow) => row.ink && row.ink.top < box.bottom && row.ink.bottom > box.top
    && row.cells.some(cell => cell.left < box.right && cell.right > box.left);
  if (layout.rows.some(row => !rows.includes(row) && inCrop(row))) return;
  return { originalSha256: proof.originalSha256, page: proof.page, bounds: normalize(box),
    rows: found.map(({ projected }) => projected), ...(header ? { resultHeader: header.cells[1]!.text } : {}) };
}

function sameRowQuote(quote: string, row: NativePdfRegionRow, requireSeparator = false): boolean {
  if (/[\r\n]/u.test(quote)) return false;
  const item = compact(row.item.text), value = compact(row.result.text);
  const fields = quote.normalize('NFKC').split(/[:|\t]/u);
  if (fields.length === 2 && compact(fields[0]!) === item && compact(fields[1]!) === value) return true;
  return !requireSeparator && compact(quote) === item + value;
}

function rowPositionMatches(position: { before: string; row: string; after: string }, row: NativePdfRegionRow,
  lines: readonly string[], index: number): boolean {
  if (!sameRowQuote(position.row, row)) return false;
  const previous = lines.slice(0, index);
  const following = lines.slice(index + 1);
  const before = position.before.replace(/\r\n/gu, '\n');
  const after = position.after.replace(/\r\n/gu, '\n');
  return (!before || previous.some((_line, offset) => before === previous.slice(offset).join('\n') + '\n'))
    && (!after || following.some((_line, offset) => after === '\n' + following.slice(0, offset + 1).join('\n')));
}

function plainCandidate(candidate: ObservationCandidate, row: NativePdfRegionRow, resultHeader?: string): boolean {
  const { value } = candidate;
  if (value.kind === 'unknown' || printedNonperformance(value) || compact(value.rawText) !== compact(row.result.text)
    || [candidate.unitRaw, candidate.referenceRangeRaw, candidate.reportedAbnormalFlag, candidate.specimen,
      candidate.method, candidate.bodySite, candidate.clinicalDate].some(field => field !== null)
    || candidate.issues.length || candidate.clinicalContext
    && (candidate.clinicalContext.status !== 'complete' || candidate.clinicalContext.conditions.length)) return false;
  if (value.kind === 'numeric') return Boolean(resultHeader && parseDirectOriginalPrintedNumber(row.result.text) && numericValueConsistent(candidate));
  if (value.kind === 'text' || value.category === null || compact(value.category) === compact(value.rawText)) return true;
  const meaning = normalizedDirectOriginalAbnormalFlag(value.category);
  if (!meaning) return false;
  const raw = tableText(row.result.text);
  return meaning === explicitResultMeaning(raw) || (meaning === 'positive' && present.test(raw)) || (meaning === 'negative' && absent.test(raw));
}

/** 裁图读回自己给出项目、结果和整行原引后，才用同一原格补绑定。未通过的候选由调用端保留待核。 */
export function bindNativePdfRowRegion(reading: DirectOriginalReadingResult, pageId: string, region: NativePdfRowRegion):
  { reading: DirectOriginalReadingResult; candidateKeys: string[]; locations: Map<string, PdfTextLocation> } | undefined {
  const [page] = reading.pageReadings;
  if (reading.documentId !== reading.extraction.documentId
    || reading.pageReadings.length !== 1 || page?.sourceSpanId !== pageId || page.status !== 'read'
    || !page.resultInventory?.length || reading.extraction.coveredSourceSpanIds.length !== 1
    || reading.extraction.coveredSourceSpanIds[0] !== pageId || reading.sourceExcerpts.some(source => source.pageSourceSpanId !== pageId)) return;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const additions: DirectOriginalReadingResult['sourceExcerpts'] = [];
  const replacements = new Map<string, string>();
  const corrected = new Map<string, ObservationCandidate>();
  const locations = new Map<string, PdfTextLocation>();
  const verifiedContexts = new Set<string>();
  for (const [index, row] of region.rows.entries()) {
    const candidates = reading.extraction.candidates.filter(candidate => compact(candidate.originalName) === compact(row.item.text));
    const candidate = candidates[0];
    if (candidates.length !== 1 || !candidate || !plainCandidate(candidate, row, region.resultHeader)) continue;
    const binding = candidate.sourceBinding;
    const finding = binding?.findingEvidence ?? candidate.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'finding');
    const slot = binding?.structuredSlot;
    const componentKind = candidate.value.kind === 'numeric' ? 'quantitative' : candidate.value.kind === 'text' ? 'narrative' : 'qualitative';
    if (finding.length !== 1 || slot && (slot.kind !== 'table_cell' || slot.axes.length || slot.columnEvidence.length > 1
      || slot.component && slot.component.kind !== componentKind)) continue;
    const source = sources.get(finding[0]!.sourceSpanId);
    if (!source || source.role !== 'finding' || source.clarity !== 'clear') continue;
    const lines = source.quote.trim().split(/\r?\n/u);
    const shared = lines.length > 1;
    // 多行回执必须准确覆盖这组已核原格。顺序、行数与每行分隔同时符合才可拆分。
    if (shared ? lines.length !== region.rows.length || lines.some((line, offset) => !sameRowQuote(line, region.rows[offset]!, true))
      : !sameRowQuote(source.quote, row)) continue;
    const lineIndex = shared ? index : 0;
    const line = lines[lineIndex]!;
    const entries = page.resultInventory.filter(entry => entry.candidateKeys.includes(candidate.localKey));
    if (entries.length !== 1 || entries[0]!.sourceSpanId !== source.localKey || entries[0]!.classification
      || entries[0]!.candidateKeys.length !== 1) continue;
    const uses = page.resultInventory.filter(entry => entry.sourceSpanId === source.localKey);
    if (shared ? uses.length !== region.rows.length || uses.some(entry => entry.classification || entry.candidateKeys.length !== 1)
      || new Set(uses.flatMap(entry => entry.candidateKeys)).size !== uses.length : uses.length !== 1) continue;
    const rowLiteral = (text: string) => sameRowQuote(text, row);
    const labelLiteral = (text: string) => compact(text) === compact(row.item.text);
    const valueLiteral = (text: string) => compact(text) === compact(row.result.text);
    const columnLiteral = (text: string) => Boolean(region.resultHeader && compact(text) === compact(region.resultHeader));
    const refMatches = (ref: ObservationCandidate['evidence'][number], allowed: (text: string) => boolean) => {
      const excerpt = sources.get(ref.sourceSpanId);
      if (shared && excerpt === source) return ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
        && ref.quote !== null && hasUniqueDirectOriginalReference(line, ref.quote) && allowed(ref.quote);
      return excerpt?.clarity === 'clear' && ['finding', 'heading', 'context'].includes(excerpt.role)
        && (rowLiteral(excerpt.quote) || labelLiteral(excerpt.quote) || columnLiteral(excerpt.quote))
        && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
        && (ref.quote === null || hasUniqueDirectOriginalReference(excerpt.quote, ref.quote))
        && allowed(ref.quote ?? excerpt.quote);
    };
    const valueOrRow = (text: string) => valueLiteral(text) || rowLiteral(text);
    const coversSharedSource = (ref: ObservationCandidate['evidence'][number]) => ref.sourceSpanId === source.localKey
      && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null && (ref.quote === null || ref.quote === source.quote);
    if (shared && (!slot || slot.rowEvidence.length !== 1 || slot.rowEvidence[0]!.sourceSpanId !== source.localKey
      || slot.contextEvidence.length !== 1 || !coversSharedSource(slot.contextEvidence[0]!)
      || !candidate.evidence.some(ref => ref.sourceSpanId === source.localKey && refMatches(ref, rowLiteral)))) continue;
    // 有些回包把已印结果格再次写入列证据。仅在这一格通过同行首尾逐字定位时清除重复角色。
    const column = slot?.columnPosition;
    const copiedResultCell = column && slot.columnEvidence.length === 1 && slot.columnEvidence[0]!.sourceSpanId === source.localKey
      && refMatches(slot.columnEvidence[0]!, valueLiteral) && valueLiteral(column.label)
      && column.before + column.label + column.after === line && hasUniqueDirectOriginalReference(line, column.label);
    if (!refMatches(finding[0]!, valueOrRow)
      || candidate.evidence.some(ref => !refMatches(ref, text => valueOrRow(text) || labelLiteral(text) || columnLiteral(text)))
      || binding?.headingEvidence.some(ref => !refMatches(ref, labelLiteral))
      || slot?.rowEvidence.some(ref => !refMatches(ref, labelLiteral))
      || !shared && slot?.contextEvidence.some(ref => !refMatches(ref, rowLiteral))
      || (column ? !copiedResultCell : slot?.columnEvidence.some(ref => !refMatches(ref, columnLiteral)))
      || slot?.component?.evidence.some(ref => !refMatches(ref, valueLiteral))
      || slot?.rowPosition && !rowPositionMatches(slot.rowPosition, row, lines, lineIndex)) continue;
    // 每个原格有独立的主出处。旧回包短编号及原摘录继续原样保留。
    const suffix = stableHash([region.originalSha256, region.page, pageId, row.baseline, row.item.text, row.result.text]).slice(0, 32);
    const findingId = `pdf_region_result_${suffix}`;
    const headingId = `pdf_region_item_${suffix}`;
    if (sources.has(findingId) || sources.has(headingId)) continue;
    additions.push({ localKey: findingId, pageSourceSpanId: pageId, role: 'finding', clarity: 'clear',
      quote: `${row.item.text}\t${row.result.text}` }, { localKey: headingId, pageSourceSpanId: pageId, role: 'heading',
      clarity: 'clear', quote: row.item.text });
    const location = { version: 1 as const, top: row.baseline, bottom: row.baseline };
    locations.set(findingId, { ...location, uniqueNameResultCells: true });
    locations.set(headingId, location);
    if (shared) {
      verifiedContexts.add(source.localKey);
      locations.set(source.localKey, { version: 1, top: region.rows[0]!.baseline, bottom: region.rows.at(-1)!.baseline });
    }
    replacements.set(candidate.localKey, findingId);
    corrected.set(candidate.localKey, { ...candidate, evidence: [...(shared ? [] : candidate.evidence), { sourceSpanId: findingId, quote: null }],
      sourceBinding: { headingEvidence: [{ sourceSpanId: headingId, quote: null }],
        findingEvidence: [{ sourceSpanId: findingId, quote: null }] } });
  }
  if (!corrected.size) return;
  return { candidateKeys: [...corrected.keys()], locations, reading: { ...reading,
    pageReadings: [{ ...page, resultInventory: page.resultInventory.map(entry => {
      const sourceSpanId = entry.candidateKeys.length === 1 && replacements.get(entry.candidateKeys[0]!);
      return sourceSpanId ? { ...entry, sourceSpanId } : entry;
    }) }],
    sourceExcerpts: [...reading.sourceExcerpts.map(source => verifiedContexts.has(source.localKey)
      ? { ...source, role: 'context' } as const : source), ...additions],
    extraction: { ...reading.extraction, candidates: reading.extraction.candidates.map(candidate => corrected.get(candidate.localKey) ?? candidate) }
  } };
}

/** 只认已执行的单页复核替换。未被回包点名的初读及未列入清单的摘录不能补成候选。 */
export function reviewedNativeRowFindings(reading: DirectOriginalReadingResult, repair: DirectOriginalReadingRepair,
  pageId: string): DirectOriginalSourceExcerpt[] | undefined {
  const [page] = reading.pageReadings;
  const replacedPage = repair.results.find(entry => entry.targetId === pageId);
  if (repair.documentId !== reading.documentId || reading.extraction.candidates.length
    || reading.pageReadings.length !== 1 || page?.sourceSpanId !== pageId || page.status !== 'read' || page.pageRole !== 'results'
    || reading.extraction.coveredSourceSpanIds.length !== 1 || reading.extraction.coveredSourceSpanIds[0] !== pageId
    || replacedPage?.action !== 'replace' || replacedPage.replacement?.nodeType !== 'page'
    || replacedPage.replacement.value.sourceSpanId !== pageId || replacedPage.replacement.value.status !== 'read'
    || replacedPage.replacement.value.pageRole !== 'results' || replacedPage.replacement.value.newCandidates?.length
    || replacedPage.replacement.value.newExcerpts?.length) return;
  const inventory = page.resultInventory;
  const literalInventory = replacedPage.replacement.value.resultInventory;
  if (!inventory?.length || !literalInventory || stableHash(inventory) !== stableHash(literalInventory)
    || inventory.some(item => item.candidateKeys.length || item.classification)) return;
  const excerpts = reading.sourceExcerpts.filter(excerpt => excerpt.role === 'finding' || excerpt.role === 'instruction');
  if (excerpts.length !== inventory.length || new Set(inventory.map(item => item.sourceSpanId)).size !== excerpts.length) return;
  const findings: DirectOriginalSourceExcerpt[] = [];
  for (const entry of inventory) {
    const excerpt = excerpts.find(item => item.localKey === entry.sourceSpanId);
    const result = repair.results.find(item => item.targetId === entry.sourceSpanId);
    if (excerpt?.pageSourceSpanId !== pageId || excerpt.role !== 'finding' || excerpt.clarity !== 'clear'
      || result?.action !== 'replace' || result.replacement?.nodeType !== 'excerpt'
      || stableHash(excerpt) !== stableHash(result.replacement.value)) return;
    findings.push(excerpt);
  }
  return findings;
}

/** 只拆分这轮明确抄出的行。原件的规则线和可见字格用于核对名称、结果与位置。 */
export function bindReviewedNativePdfRows(reading: DirectOriginalReadingResult, pageId: string, region: NativePdfRowRegion,
  findings: readonly DirectOriginalSourceExcerpt[]) {
  const paragraphs = new Set(findings.map(finding => finding.localKey));
  const sourceExcerpts = reading.sourceExcerpts.map(source => paragraphs.has(source.localKey)
    ? { ...source, role: 'context' as const } : source);
  const lines = findings.flatMap(finding => finding.quote.split(/\r?\n/u).map(line => ({ line: line.trim(), finding })));
  if (lines.length !== region.rows.length) return;
  const locations = new Map<string, PdfTextLocation>();
  const candidates: ObservationCandidate[] = [];
  const inventory: NonNullable<DirectOriginalReadingResult['pageReadings'][number]['resultInventory']> = [];
  for (const [index, { line, finding }] of lines.entries()) {
    const row = region.rows[index]!;
    const name = line.slice(0, row.item.text.length);
    const tail = line.slice(name.length);
    const rawText = tail.trim();
    if (name !== row.item.text || !/^[ \t\u3000]+/u.test(tail) || rawText !== row.result.text || !isResult(rawText)) return;
    const token = stableHash([region.originalSha256, pageId, row.baseline, finding.localKey]).slice(0, 32);
    const resultId = 'reviewed_pdf_result_' + token;
    const itemId = 'reviewed_pdf_item_' + token;
    const candidateId = 'reviewed_pdf_candidate_' + token;
    sourceExcerpts.push({ localKey: resultId, pageSourceSpanId: pageId, role: 'finding', clarity: 'clear', quote: line },
      { localKey: itemId, pageSourceSpanId: pageId, role: 'heading', clarity: 'clear', quote: name });
    const rowLocation = { version: 1 as const, top: row.baseline, bottom: row.baseline };
    locations.set(resultId, { ...rowLocation, uniqueNameResultCells: true });
    locations.set(itemId, rowLocation);
    const prior = locations.get(finding.localKey);
    locations.set(finding.localKey, prior ? { ...prior, bottom: row.baseline } : rowLocation);
    const primary = { sourceSpanId: resultId, quote: null };
    candidates.push({
      localKey: candidateId, originalName: name, standardNameCandidate: null,
      value: { kind: 'qualitative', rawText, category: null }, unitRaw: null, referenceRangeRaw: null,
      reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null, clinicalDate: null,
      evidence: [primary], sourceBinding: { findingEvidence: [primary], headingEvidence: [{ sourceSpanId: itemId, quote: null }] },
      issues: []
    });
    inventory.push({ sourceSpanId: resultId, candidateKeys: [candidateId] });
  }
  const parsed = directOriginalReadingResultSchema.safeParse({ ...reading, sourceExcerpts,
    pageReadings: [{ ...reading.pageReadings[0], resultInventory: inventory }],
    extraction: { ...reading.extraction, candidates } });
  if (parsed.success) return { reading: parsed.data, locations };
}
