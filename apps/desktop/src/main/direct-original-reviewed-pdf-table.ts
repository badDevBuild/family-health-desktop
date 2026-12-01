import { isDeepStrictEqual } from 'node:util';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate, PdfTextLocation } from '@contracts';
import { calendarDateOccurrences, hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag,
  numericValueConsistent, stableHash } from '@core';
import { nativeReviewGlyphsCover, type PdfTextLayout } from '@ingestion';
import { isPdfTableFlagLabel, isPdfTableResultLabel, readPdfTableRows, tableText, type PdfTableRow } from './direct-original-pdf-table.js';
import { decodeDirectOriginalRepair, directOriginalStructureFailureReason } from './direct-original-wire.js';

type Ref = ObservationCandidate['evidence'][number];
type Role = DirectOriginalSourceExcerpt['role'];
type RepeatedNumericSource = 'delimited_row' | 'single_row_table';
type Panel = { name: string; date: string; day: string; details: number; text: string };
type RowProof = { row: PdfTableRow; rawResult: string; panel: Panel; pageId: string; timeIndexes: number[];
  repeatedWholeRow: boolean;
  inventoryIndex: number; inventoryRef: Ref };
type BandCandidate = { candidate: ObservationCandidate; pageId: string; location: 'missing' | 'row' | 'other';
  band: { top: number; bottom: number; firstRow: number; endRow: number;
    pageImageSha256: string; pageImageHeight: number; header?: { top: number; bottom: number } } };

function literal(value: string | null | undefined): string {
  return (value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

const sameLiteral = (a: string | null | undefined, b: string | null | undefined) => literal(a) === literal(b);
const flatPdfText = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');
const unchangedFields = ({ evidence: _evidence, sourceBinding: _binding, ...candidate }: ObservationCandidate) =>
  ({ ...candidate, clinicalContext: candidate.clinicalContext ?? null });

function samePrintedNumericClaim(initial: ObservationCandidate, reviewed: ObservationCandidate): boolean {
  if (isDeepStrictEqual(unchangedFields(initial), unchangedFields(reviewed))) return true;
  if (initial.value.kind !== 'numeric' || reviewed.value.kind !== 'numeric'
    || !numericValueConsistent(initial) || numericValueConsistent(reviewed)) return false;
  // 复核可能把比较符枚举附进原字。其余临床字段须相同，随后还须由原行独立核实初读原字。
  const { rawText, comparator } = reviewed.value;
  if (rawText !== initial.value.rawText && rawText !== `${initial.value.rawText} ${comparator}`) return false;
  return isDeepStrictEqual(unchangedFields(initial), unchangedFields({ ...reviewed,
    value: { ...reviewed.value, rawText: initial.value.rawText, comparator: initial.value.comparator } }));
}

/** 只解除原图分段确实分开的对账冲突。同裁段或同名的竞争项一起留待核。 */
export function disjointUnlocatedPdfTableRows(candidates: readonly BandCandidate[], conflicts: ReadonlyMap<string, ReadonlySet<string>>) {
  const overlaps = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
    a.top < b.bottom && b.top < a.bottom;
  const disjoint = (a: BandCandidate['band'], b: BandCandidate['band']) =>
    a.pageImageSha256 === b.pageImageSha256 && a.pageImageHeight === b.pageImageHeight
    && !overlaps(a, b) && (a.endRow <= b.firstRow || b.endRow <= a.firstRow)
    && (!a.header || !overlaps(a.header, b)) && (!b.header || !overlaps(b.header, a));
  const names = (candidate: ObservationCandidate) =>
    [candidate.originalName, candidate.standardNameCandidate ?? ''].map(text => flatPdfText(text).toLowerCase()).filter(Boolean);
  const held = candidates.filter(entry => conflicts.has(entry.candidate.localKey));
  const verified = held.filter(entry => entry.location === 'row');
  const isolated = new Set<string>();
  for (const entry of held) {
    if (entry.location !== 'missing') continue;
    const key = entry.candidate.localKey;
    const peers = verified.filter(proof => proof.pageId === entry.pageId
      && (conflicts.get(key)?.has(proof.candidate.localKey) || conflicts.get(proof.candidate.localKey)?.has(key)));
    const ownNames = names(entry.candidate);
    const uncertain = peers.filter(proof => !disjoint(entry.band, proof.band)
      || names(proof.candidate).some(name => ownNames.includes(name)));
    if (uncertain.length === peers.length) continue;
    isolated.add(key);
    for (const proof of uncertain) isolated.add(proof.candidate.localKey);
  }
  return [...isolated];
}

function panelForRow(layout: PdfTextLayout, row: PdfTableRow): Panel | undefined {
  const index = layout.rows.findIndex(item => item.baseline === row.tableTop);
  const header = layout.rows[index];
  const details = layout.rows[index - 1];
  if (!header || !details || details.cells.length !== 3 || header.baseline - details.baseline > 25) return;
  const [name, date, doctor] = details.cells;
  if (!name || !date || !doctor || Math.abs(name.left - header.cells[0]!.left) > 2
    || Math.abs(date.left - header.cells[1]!.left) > 2 || name.right >= date.left || date.right >= doctor.left
    || !/^检查医生\s*:/u.test(tableText(doctor.text))) return;
  const day = /^检查日期\s*:\s*(\d{4}-\d{2}-\d{2})$/u.exec(tableText(date.text))?.[1];
  if (day && calendarDateOccurrences(date.text).map(item => item.date).join() === day) {
    return { name: name.text, date: date.text, day, details: details.baseline, text: details.cells.map(cell => cell.text).join('\t') };
  }
}

/** 无换行的模型表框仍须逐字覆盖同一原表的完整连续行。 */
function flattenedTableFrame(quote: string, layout: PdfTextLayout, row: PdfTableRow, panel: Panel): boolean {
  const [header, ...lines] = row.context.split('\n');
  const groupHeading = layout.rows[layout.rows.findIndex(line => line.baseline === panel.details) - 1];
  const prefixes = ['', panel.text];
  if (groupHeading?.cells.length === 1 && panel.details - groupHeading.baseline <= 25
    && nativeReviewGlyphsCover(layout, groupHeading.baseline, groupHeading.baseline, true)) {
    prefixes.push(groupHeading.cells[0]!.text + panel.text);
  }
  const normalized = flatPdfText(quote);
  const starts = prefixes.map(prefix => flatPdfText(prefix + header)).filter(prefix => normalized.startsWith(prefix));
  if (starts.length !== 1) return false;
  const contents = normalized.slice(starts[0]!.length);
  const body = lines.map(flatPdfText);
  const own = flatPdfText(row.text);
  let complete = 0;
  let includesOwn = false;
  for (const [start, line] of body.entries()) {
    if (!contents.startsWith(line)) continue;
    let offset = 0;
    let ownMatches = 0;
    for (const part of body.slice(start)) {
      if (!contents.startsWith(part, offset)) break;
      offset += part.length;
      ownMatches += Number(part === own);
      if (offset === contents.length) {
        complete++;
        includesOwn = ownMatches === 1;
        break;
      }
    }
  }
  return complete === 1 && includesOwn;
}

function proveRow(reading: DirectOriginalReadingResult, candidate: ObservationCandidate, pageId: string, layout: PdfTextLayout,
  rows: readonly PdfTableRow[], baselines: ReadonlySet<number>, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>,
  repeatedSource?: RepeatedNumericSource): RowProof | undefined {
  const binding = candidate.sourceBinding;
  const finding = binding?.findingEvidence[0];
  const slot = binding?.structuredSlot;
  if (!finding || binding.findingEvidence.length !== 1 || slot && slot.kind !== 'table_cell'
    || sources.get(finding.sourceSpanId)?.pageSourceSpanId !== pageId
    || (candidate.value.kind !== 'numeric' && candidate.value.kind !== 'text'
      && (candidate.value.kind !== 'qualitative' || candidate.value.category !== null))
    || !numericValueConsistent(candidate) || candidate.issues.length || candidate.bodySite !== null || candidate.specimen !== null
    || candidate.clinicalContext && (candidate.clinicalContext.status !== 'complete' || candidate.clinicalContext.conditions.length)) return;
  const page = reading.pageReadings.find(item => item.sourceSpanId === pageId);
  if (!page?.resultInventory || (page.status !== 'read' && page.status !== 'partial')) return;
  const inventories = page.resultInventory.flatMap((entry, index) => entry.candidateKeys.includes(candidate.localKey) ? [index] : []);
  if (inventories.length !== 1) return;
  const inventoryIndex = inventories[0]!;
  const inventory = page.resultInventory[inventoryIndex]!;
  const sharedInventory = page.resultInventory.filter(item => item.sourceSpanId === inventory.sourceSpanId);
  const grouped = inventory.candidateKeys.length !== 1 || sharedInventory.length !== 1;
  if (sharedInventory.some(item => item.classification || !item.candidateKeys.length)) return;

  // 先用项目列确认位置；裸数值和行段边界均不能在同名的多个原表行中择一。
  const matchingRows = rows.filter(row => sameLiteral(row.cells.name, candidate.originalName));
  const row = matchingRows[0];
  if (matchingRows.length !== 1 || !row || !baselines.has(row.baseline)
    || layout.rows.some(line => line.baseline !== row.baseline && line.cells.length > 1
      && sameLiteral(line.cells[0]?.text, candidate.originalName)
      && !/^检查日期\s*:/u.test(tableText(line.cells[1]!.text)))) return;
  const { name, result, unit, range, flag, method } = row.cells;
  if (!name || !result || row.cells.annotation || row.cells.detectionLimit || !sameLiteral(unit, candidate.unitRaw)
    || !sameLiteral(range, candidate.referenceRangeRaw) || !sameLiteral(method, candidate.method)) return;
  const flagValue = normalizedDirectOriginalAbnormalFlag(flag ?? null);
  if (flagValue === undefined || flagValue !== normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag)) return;
  const printedWithUnit = unit ? result + ' ' + unit : result;
  const rawResult = sameLiteral(result, candidate.value.rawText) ? result : printedWithUnit;
  if (!sameLiteral(rawResult, candidate.value.rawText)) return;
  const panel = panelForRow(layout, row);
  if (!panel || !nativeReviewGlyphsCover(layout, panel.details, row.tableBottom, true)
    || candidate.clinicalDate !== null && candidate.clinicalDate !== panel.day) return;

  const header = row.context.slice(0, row.context.indexOf('\n'));
  const [firstCell, secondCell, ...remainingCells] = row.text.split('\t');
  const rowText = [row.text];
  if (firstCell && secondCell && firstCell + secondCell === name) {
    rowText.push([name, ...remainingCells].join('\t'));
  }
  const isDelimitedRow = (quote: string) => {
    if (repeatedSource !== 'delimited_row' || /[\r\n]/u.test(quote.trim())) return false;
    const excerptedCells = quote.split(/[|｜]/u);
    return excerptedCells.length > 1 && rowText.some(text => {
      const printedCells = text.split('\t');
      return printedCells.length === excerptedCells.length
        && printedCells.every((cell, index) => sameLiteral(cell, excerptedCells[index]));
    });
  };
  const isRow = (quote: string) => isDelimitedRow(quote) || rowText.some(text => flatPdfText(quote) === flatPdfText(text));
  const isResult = (quote: string) => sameLiteral(quote, result) || sameLiteral(quote, printedWithUnit);
  const isName = (quote: string) => sameLiteral(quote, name);
  const isColumn = (quote: string) => sameLiteral(quote, row.columnLabel);
  const isPanel = (quote: string) => sameLiteral(quote, panel.name);
  const isDate = (quote: string) => sameLiteral(quote, panel.date) || sameLiteral(quote, panel.day);
  const isFrame = (quote: string) => {
    if (flattenedTableFrame(quote, layout, row, panel)) return true;
    const lines = quote.split(/\r?\n/u);
    if (sameLiteral(lines[0], panel.text)) lines.shift();
    // 表头与一整行都必须逐字在承载它们的实际原表中对应。邻行可由模型略去。
    if (sameLiteral(lines[0], header)) return lines.slice(1).filter(isRow).length === 1;
    // 若同行的提示格确实为空，单行摘录可省末尾提示列名。值、单位和参考栏仍须逐字保留。
    const headerCells = header.split('\t');
    return !flag && isPdfTableFlagLabel(headerCells.at(-1)!) && lines.length === 2
      && sameLiteral(lines[0], headerCells.slice(0, -1).join('\t')) && isRow(lines[1]!);
  };
  const clearRef = (ref: Ref, roles: readonly Role[]) => {
    const excerpt = sources.get(ref.sourceSpanId);
    if (!excerpt || !roles.includes(excerpt.role) || excerpt.pageSourceSpanId !== pageId || excerpt.clarity !== 'clear'
      || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null) return;
    return excerpt;
  };
  const refMatches = (ref: Ref, roles: readonly Role[], allowed: (text: string) => boolean) => {
    const excerpt = clearRef(ref, roles);
    return excerpt && allowed(ref.quote ?? excerpt.quote)
      && (sameLiteral(ref.quote, excerpt.quote) || ref.quote === null || hasUniqueDirectOriginalReference(excerpt.quote, ref.quote));
  };
  const anchorRoles = ['heading', 'context', 'finding'] as const;
  const sameFrameRef = (ref: Ref) => {
    const excerpt = clearRef(ref, anchorRoles);
    return excerpt && isFrame(excerpt.quote) && refMatches(ref, anchorRoles, text => isFrame(text) || isRow(text));
  };
  const resultRef = clearRef(finding, ['finding']);
  if (!resultRef) return;
  const frameLines = repeatedSource === 'single_row_table' ? resultRef.quote.trim().split(/\r?\n/u) : [];
  const repeatedTableRow = frameLines.length === 2 && sameLiteral(frameLines[0], header) && isRow(frameLines[1]!)
    && hasUniqueDirectOriginalReference(header, row.columnLabel);
  const hasLine = isRow(resultRef.quote) || isFrame(resultRef.quote);
  const frameInSlot = slot?.contextEvidence.some(sameFrameRef);
  const independentResult = candidate.evidence.some(ref => {
    const excerpt = clearRef(ref, ['finding']);
    return excerpt && isResult(excerpt.quote) && refMatches(ref, ['finding'], isResult);
  });
  const nameRefs = [...binding.headingEvidence, ...(slot?.rowEvidence ?? []), ...candidate.evidence];
  const independentName = nameRefs.some(ref => ref.sourceSpanId !== finding.sourceSpanId
    && refMatches(ref, ['heading', 'finding'], isName));
  const separateNameAndResult = (slot || candidate.value.kind === 'numeric') && independentName && isResult(resultRef.quote)
    && refMatches(finding, ['finding'], isResult) && hasUniqueDirectOriginalReference(row.text, rawResult);
  if (!(hasLine && refMatches(finding, ['finding'], text => isRow(text) || isFrame(text) || isResult(text))
    || frameInSlot && independentResult && isName(resultRef.quote) && refMatches(finding, ['finding'], isName)
    || separateNameAndResult)) return;
  const inventoryRef = { sourceSpanId: inventory.sourceSpanId, quote: null };
  if (!refMatches(inventoryRef, ['finding'], text => grouped ? flattenedTableFrame(text, layout, row, panel)
    : isFrame(text) || isRow(text) || isName(text) || isResult(text))) return;

  const fixedAnchor = (ref: Ref, match: (text: string) => boolean) => refMatches(ref, anchorRoles, match)
    && (ref.quote !== null || match(sources.get(ref.sourceSpanId)!.quote));
  const rowAnchor = (ref: Ref) => sameFrameRef(ref) || fixedAnchor(ref, text => isName(text) || isRow(text))
    || ref.quote === null && fixedAnchor(ref, text => isColumn(text) || isResult(text));
  const columnAnchor = (ref: Ref) => {
    if (fixedAnchor(ref, isColumn) || ref.quote === null && fixedAnchor(ref, isName)) return true;
    if (ref.quote === null) return repeatedTableRow && ref.sourceSpanId === finding.sourceSpanId
      || Boolean(slot?.columnPosition && isColumn(slot.columnPosition.label) && sameFrameRef(ref));
    // 整份实际表头是含糊的列锚。只有它和同行同时被核实时，才改指原印结果列。
    const excerpt = clearRef(ref, anchorRoles);
    return excerpt && sameLiteral(ref.quote, header) && isFrame(excerpt.quote)
      && hasUniqueDirectOriginalReference(excerpt.quote, ref.quote);
  };
  const contextAnchor = (ref: Ref) => {
    if (sameFrameRef(ref) || fixedAnchor(ref, text => isRow(text) || isName(text))) return true;
    // 上下文引到同行里的单个字格时，完整摘录本身仍须与原印整行一致。
    const excerpt = clearRef(ref, anchorRoles);
    return excerpt && isRow(excerpt.quote) && fixedAnchor(ref, text => isRow(text) || isResult(text));
  };
  // 无结构定位的数值初读有时把项目、结果和各栏都引为同一个整行。按逐格原字确认后才拆出项目标题。
  const repeatedDelimitedRow = !slot && candidate.value.kind === 'numeric' && Boolean(refMatches(finding, ['finding'], isDelimitedRow));
  const repeatedWholeRow = repeatedTableRow || repeatedDelimitedRow;
  const headingFromNumericRow = (ref: Ref) => repeatedDelimitedRow && ref.sourceSpanId === finding.sourceSpanId
    && refMatches(ref, ['finding'], isDelimitedRow);
  if (binding.headingEvidence.some(ref => !fixedAnchor(ref, text => isName(text) || isPanel(text) || isColumn(text))
    && !sameFrameRef(ref) && !headingFromNumericRow(ref))
    || slot?.contextEvidence.some(ref => !contextAnchor(ref))
    || slot?.rowEvidence.some(ref => !rowAnchor(ref)) || slot?.columnEvidence.some(ref => !columnAnchor(ref))
    || slot && new Set(slot.axes.map(axis => axis.kind)).size !== slot.axes.length
    || slot?.axes.some(axis => {
      const printed = axis.kind === 'method' ? method : axis.kind === 'unit' ? unit : undefined;
      return !printed || axis.evidence.length !== 1
        || !fixedAnchor(axis.evidence[0]!, quote => sameLiteral(quote, printed) || isRow(quote));
    })) return;
  const { columnPosition, rowPosition, component } = slot ?? {};
  const unlocatedResultLabel = columnPosition && !columnPosition.before && !columnPosition.after
    && isPdfTableResultLabel(columnPosition.label) && isPdfTableResultLabel(row.columnLabel);
  if (columnPosition && (!sameLiteral(columnPosition.label, row.columnLabel) && !unlocatedResultLabel
    || (columnPosition.before || columnPosition.after)
      && columnPosition.before + columnPosition.label + columnPosition.after !== row.context
      && !sameLiteral(columnPosition.before + columnPosition.label + columnPosition.after, header))) return;
  if (rowPosition && (!isRow(rowPosition.row) || (rowPosition.before || rowPosition.after)
    && (rowPosition.before + rowPosition.row + rowPosition.after !== row.context
      || rowPosition.before.length !== row.rowStart))) return;
  if (component) {
    const ref = component.evidence[0];
    const expected = candidate.value.kind === 'numeric' ? 'quantitative' : candidate.value.kind === 'text' ? 'narrative' : 'qualitative';
    if (component.kind !== expected || component.evidence.length !== 1 || !ref
      || !(fixedAnchor(ref, text => isResult(text) || isRow(text))
        || ref.sourceSpanId === finding.sourceSpanId && sameFrameRef(ref)
        || hasLine && independentResult && ref.quote === null && fixedAnchor(ref, isName))) return;
  }
  const dateRef = (ref: Ref) => {
    const excerpt = clearRef(ref, ['date']);
    return excerpt && isDate(excerpt.quote) && refMatches(ref, ['date'], isDate);
  };
  if (!candidate.evidence.length || candidate.evidence.some(ref =>
    !refMatches(ref, anchorRoles, text => isRow(text) || isFrame(text) || isResult(text) || isName(text) || isPanel(text) || isColumn(text))
      && !dateRef(ref))) return;
  const timeIndexes = (reading.extraction.reportMetadata?.times ?? []).flatMap((time, index) =>
    time.role === 'examined' && time.precision === 'day' && time.value === panel.day && time.evidence.length > 0
      && time.evidence.every(dateRef) ? [index] : []);
  if (candidate.clinicalDate !== null && !timeIndexes.length
    && (reading.extraction.reportMetadata?.times.length || !candidate.evidence.some(dateRef))) return;
  return { row, rawResult, panel, pageId, timeIndexes, inventoryIndex, inventoryRef, repeatedWholeRow };
}

/** 已读原表中只修正被确证属于同一个行列的出处。原页部分未读、日期角色和原始字段照常保留。 */
export function bindReviewedPdfTableRows(reading: DirectOriginalReadingResult, layouts: ReadonlyMap<string, PdfTextLayout>,
  targets: ReadonlySet<string>, rowBaselines: ReadonlyMap<string, ReadonlySet<number>>,
  repeatedSources?: ReadonlyMap<string, RepeatedNumericSource>) {
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const reserved = new Set(['subject', 'metadata', ...reading.extraction.coveredSourceSpanIds,
    ...reading.pageReadings.map(page => page.sourceSpanId), ...reading.extraction.candidates.map(candidate => candidate.localKey)]);
  const proofs = new Map<string, RowProof>();
  const counts = new Map<string, number>();
  const coordinateKey = ({ pageId, row }: RowProof) => JSON.stringify([pageId, row.baseline]);
  for (const [pageId, layout] of layouts) {
    const baselines = rowBaselines.get(pageId);
    if ((!layout.reviewTextCoverage && !layout.nativeGlyphExclusions?.length) || !baselines?.size) continue;
    const rows = readPdfTableRows(layout, true, true);
    for (const candidate of reading.extraction.candidates) {
      const proof = proveRow(reading, candidate, pageId, layout, rows, baselines, sources, repeatedSources?.get(candidate.localKey));
      if (!proof) continue;
      const key = coordinateKey(proof);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (targets.has(candidate.localKey)) proofs.set(candidate.localKey, proof);
    }
  }
  if (!proofs.size) return;
  const additions = new Map<string, DirectOriginalSourceExcerpt>();
  const locations = new Map<string, PdfTextLocation>();
  const add = (pageId: string, role: Role, quote: string, top: number, bottom = top) => {
    const location: PdfTextLocation = { version: 1, top, bottom };
    const base = 'pdf_reviewed_' + stableHash([pageId, role, quote, location]).slice(0, 36);
    let localKey = base;
    for (let suffix = 1; sources.has(localKey) || reserved.has(localKey); suffix++) localKey = base + '_' + suffix;
    locations.set(localKey, location);
    additions.set(localKey, { localKey, pageSourceSpanId: pageId, quote, role, clarity: 'clear' });
    return localKey;
  };
  const inventory = new Map<string, Map<number, Map<string, string>>>();
  const dates = new Map<number, Map<string, Ref>>();
  const candidates = reading.extraction.candidates.map((candidate): ObservationCandidate => {
    const proof = proofs.get(candidate.localKey);
    if (!proof || counts.get(coordinateKey(proof)) !== 1) return candidate;
    const { pageId, row, rawResult, panel, timeIndexes, inventoryIndex, inventoryRef, repeatedWholeRow } = proof;
    const rowKey = add(pageId, 'finding', row.text, row.baseline);
    const frameKey = add(pageId, 'context', row.context, row.tableTop, row.tableBottom);
    const name = row.cells.name!;
    const nameKey = add(pageId, 'heading', name, row.baseline);
    const headings: Ref[] = [{ sourceSpanId: nameKey, quote: name }];
    if (candidate.sourceBinding!.headingEvidence.some(ref => sameLiteral(ref.quote ?? sources.get(ref.sourceSpanId)?.quote, panel.name))
      && !sameLiteral(panel.name, name)) {
      headings.unshift({ sourceSpanId: add(pageId, 'heading', panel.name, panel.details), quote: panel.name });
    }
    // 整行内重复结果值时保留已核行作为主摘录，用原印表头和坐标定位，不伪造数值出现序号。
    const narrowResult = hasUniqueDirectOriginalReference(row.text, rawResult);
    const result: Ref = { sourceSpanId: rowKey, quote: narrowResult ? rawResult : null };
    const originals = new Map<string, Ref>();
    const oldBinding = candidate.sourceBinding!;
    const oldSlot = oldBinding.structuredSlot;
    // 新行列引用接替原主引用。原回执中已核对的摘录仍由本候选引用。
    for (const ref of [...candidate.evidence, inventoryRef, ...oldBinding.headingEvidence, ...oldBinding.findingEvidence,
      ...(oldSlot?.contextEvidence ?? []), ...(oldSlot?.rowEvidence ?? []), ...(oldSlot?.columnEvidence ?? []),
      ...(oldSlot?.axes.flatMap(axis => axis.evidence) ?? []), ...(oldSlot?.component?.evidence ?? [])]) {
      originals.set(JSON.stringify([ref.sourceSpanId, ref.quote]), ref);
    }
    const evidence = [...originals.values(), result];
    if (candidate.clinicalDate !== null) {
      const id = add(pageId, 'date', panel.date, panel.details);
      const date = { sourceSpanId: id, quote: panel.date };
      evidence.push(date);
      for (const index of timeIndexes) {
        const refs = dates.get(index) ?? new Map<string, Ref>();
        refs.set(id, date);
        dates.set(index, refs);
      }
    }
    const slots = inventory.get(pageId) ?? new Map<number, Map<string, string>>();
    const entries = slots.get(inventoryIndex) ?? new Map<string, string>();
    entries.set(candidate.localKey, rowKey);
    slots.set(inventoryIndex, entries);
    inventory.set(pageId, slots);
    if (repeatedWholeRow) {
      // 两次回包均只定位了整行。主引用保留已核行和坐标，列角色由原表头说明。
      evidence.push({ sourceSpanId: frameKey, quote: row.columnLabel });
      return { ...candidate, evidence, sourceBinding: { headingEvidence: headings, findingEvidence: [result] } };
    }
    const component = narrowResult && oldSlot?.component ? { kind: oldSlot.component.kind, evidence: [result] } : null;
    const axes = (oldSlot?.axes ?? []).map(axis => ({ kind: axis.kind,
      evidence: [{ sourceSpanId: rowKey, quote: axis.kind === 'unit' ? row.cells.unit! : row.cells.method! }] }));
    return { ...candidate, evidence, sourceBinding: { headingEvidence: headings, findingEvidence: [result], structuredSlot: {
      version: 1, kind: 'table_cell', contextEvidence: [{ sourceSpanId: frameKey, quote: null }],
      rowEvidence: [{ sourceSpanId: rowKey, quote: name }], columnEvidence: [{ sourceSpanId: frameKey, quote: row.columnLabel }],
      rowPosition: { before: row.context.slice(0, row.rowStart), row: row.text, after: row.context.slice(row.rowStart + row.text.length) },
      columnPosition: { before: row.context.slice(0, row.columnStart), label: row.columnLabel,
        after: row.context.slice(row.columnStart + row.columnLabel.length) },
      axes, component
    } } };
  });
  if (!locations.size) return;
  const metadata = reading.extraction.reportMetadata;
  const reportMetadata = metadata && dates.size ? { ...metadata, times: metadata.times.map((time, index) => {
    const refs = dates.get(index);
    return refs ? { ...time, evidence: [...time.evidence, ...refs.values()] } : time;
  }) } : metadata;
  return { locations, candidateKeys: candidates.filter((candidate, index) => candidate !== reading.extraction.candidates[index])
    .map(candidate => candidate.localKey), reading: { ...reading, sourceExcerpts: [...reading.sourceExcerpts, ...additions.values()],
    pageReadings: reading.pageReadings.map(page => {
      const rebound = inventory.get(page.sourceSpanId);
      if (!rebound) return page;
      return { ...page, resultInventory: page.resultInventory!.flatMap((entry, index) => {
        const entries = rebound.get(index);
        if (!entries) return [entry];
        const remaining = entry.candidateKeys.filter(key => !entries.has(key));
        const proven = [...entries].map(([key, sourceSpanId]) => ({ sourceSpanId, candidateKeys: [key] }));
        return remaining.length ? [{ ...entry, candidateKeys: remaining }, ...proven] : proven;
      }) };
    }), extraction: { ...reading.extraction, candidates, ...(reportMetadata === undefined ? {} : { reportMetadata }) } } };
}

function repeatsWholeTableRow(initial: ObservationCandidate, reviewed: ObservationCandidate): boolean {
  const binding = initial.sourceBinding;
  const prior = binding?.structuredSlot;
  const followup = reviewed.sourceBinding;
  const next = followup?.structuredSlot;
  const key = binding?.findingEvidence[0]?.sourceSpanId;
  if (!key || prior?.kind !== 'table_cell' || !followup) return false;
  const wholeFrame = (refs: readonly Ref[]) => refs.length === 1 && refs[0]!.sourceSpanId === key && refs[0]!.quote === null
    && refs[0]!.sourceRole !== 'duplicate_source' && refs[0]!.duplicateBasis == null;
  const usesWholeFrame = (slot: typeof prior) => slot.kind === 'table_cell' && !slot.rowPosition && !slot.columnPosition
    && !slot.axes.length && !slot.component && wholeFrame(slot.contextEvidence) && wholeFrame(slot.rowEvidence);
  return usesWholeFrame(prior) && wholeFrame(prior.columnEvidence)
    && [initial.evidence, binding.headingEvidence, binding.findingEvidence,
      reviewed.evidence, followup.headingEvidence, followup.findingEvidence].every(wholeFrame)
    && (!next || usesWholeFrame(next) && (!next.columnEvidence.length || wholeFrame(next.columnEvidence)));
}

/** P03 复述同一原值却错用了标题引用时，只取能通过原表独立证明的初读行。 */
export function bindUnchangedInitialPdfRows(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  layouts: ReadonlyMap<string, PdfTextLayout>, targets: ReadonlySet<string>, rowBaselines: ReadonlyMap<string, ReadonlySet<number>>) {
  const oldCandidates = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const oldSources = new Map(initial.sourceExcerpts.map(excerpt => [excerpt.localKey, stableHash(excerpt)]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey, stableHash(excerpt)]));
  const eligible = new Set<string>();
  const repeatedSources = new Map<string, RepeatedNumericSource>();
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const prior = oldCandidates.get(candidate.localKey);
    if (!targets.has(candidate.localKey) || !prior || !samePrintedNumericClaim(prior, candidate)) return candidate;
    const binding = prior.sourceBinding;
    if (!binding) return candidate;
    const slot = binding.structuredSlot;
    const refs = [...prior.evidence, ...binding.headingEvidence, ...binding.findingEvidence,
      ...(slot?.rowEvidence ?? []), ...(slot?.columnEvidence ?? []), ...(slot?.contextEvidence ?? []),
      ...(slot?.component?.evidence ?? []), ...(slot?.axes.flatMap(axis => axis.evidence) ?? [])];
    if (refs.some(ref => !oldSources.has(ref.sourceSpanId) || oldSources.get(ref.sourceSpanId) !== reviewedSources.get(ref.sourceSpanId))) return candidate;
    eligible.add(candidate.localKey);
    if (prior.value.kind === 'numeric' && !slot && !candidate.sourceBinding?.structuredSlot
      && !numericValueConsistent(candidate)
      && isDeepStrictEqual(binding.findingEvidence, candidate.sourceBinding?.findingEvidence)
      && isDeepStrictEqual(prior.evidence, candidate.evidence)) {
      repeatedSources.set(candidate.localKey, 'delimited_row');
    } else if (prior.value.kind === 'numeric' && repeatsWholeTableRow(prior, candidate)) {
      repeatedSources.set(candidate.localKey, 'single_row_table');
    }
    return prior;
  });
  if (!eligible.size) return;
  const proof = bindReviewedPdfTableRows({ ...reviewed, extraction: { ...reviewed.extraction, candidates } },
    layouts, eligible, rowBaselines, repeatedSources);
  if (!proof) return;
  const proven = new Set(proof.candidateKeys);
  return { ...proof, reading: { ...proof.reading, extraction: { ...proof.reading.extraction,
    candidates: proof.reading.extraction.candidates.map((candidate, index) => proven.has(candidate.localKey)
      ? candidate : reviewed.extraction.candidates[index]!) } } };
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 已通过原页、目标与引用范围核对的局部回包，仍须同时证明初读和复核的完整原行。 */
export function bindRepeatedPartialPdfRows(value: unknown, reading: DirectOriginalReadingResult,
  layouts: ReadonlyMap<string, PdfTextLayout>, discarded: ReadonlySet<string>,
  rowBaselines: ReadonlyMap<string, ReadonlySet<number>>) {
  if (!object(value) || !object(value.payload) || !object(value.payload.byTarget)) return;
  const payload = value.payload;
  const decisions = payload.byTarget;
  if (!object(decisions)) return;
  const attempted = new Set<string>();
  const candidates = reading.extraction.candidates.map(candidate => {
    if (!discarded.has(candidate.localKey)) return candidate;
    const decision = decisions[candidate.localKey];
    const originalSlot = candidate.sourceBinding?.structuredSlot;
    if (!originalSlot || originalSlot.kind !== 'table_cell' || !object(decision) || !object(decision.va)) return candidate;
    const fields = decision.va;
    const binding = fields.sb;
    if (!object(binding)) return candidate;
    const slot = binding.ss;
    if (!object(slot) || slot.ty !== 'table_cell' || !Array.isArray(slot.axs) || !Array.isArray(slot.rwe)
      || (slot.rpos != null || slot.cpos != null)) return candidate;
    // 空轴不是证据。只在初读没有该轴、余下引用能与原字格独立对应时保留复核读数。
    const axes = slot.axs.filter(axis => !object(axis) || !Array.isArray(axis.ev) || axis.ev.length
      || Object.keys(axis).some(key => key !== 'ty' && key !== 'ev')
      || !['time', 'laterality', 'body_site', 'frequency', 'method', 'unit'].includes(String(axis.ty))
      || originalSlot.axes.some(old => old.kind === axis.ty));
    const sharedFinding = Array.isArray(binding.fe) && binding.fe.length === 1 && Array.isArray(slot.ce) && slot.ce.length === 1
      && stableHash(binding.fe) === stableHash(slot.ce);
    const rowEvidence = !slot.rwe.length && sharedFinding ? binding.fe : slot.rwe;
    if (rowEvidence === slot.rwe && axes.length === slot.axs.length) return candidate;
    const replacement = { ...decision, va: { ...fields, sb: { ...binding, ss: { ...slot, axs: axes, rwe: rowEvidence } } } };
    try {
      const result = decodeDirectOriginalRepair({ ...value, payload: { ...payload, byTarget: { [candidate.localKey]: replacement } } },
        true, reading.extraction.reportMetadata).results[0];
      const confirmed = result?.replacement;
      if (result?.action !== 'replace' || confirmed?.nodeType !== 'candidate' || !confirmed.value) return candidate;
      const echo = confirmed.value;
      if (echo.localKey !== candidate.localKey || !isDeepStrictEqual(unchangedFields(echo), unchangedFields(candidate))) return candidate;
      attempted.add(candidate.localKey);
      return echo;
    } catch (error) {
      if (directOriginalStructureFailureReason(error) === 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED') throw error;
      return candidate;
    }
  });
  if (!attempted.size) return;
  const echo = bindReviewedPdfTableRows({ ...reading, extraction: { ...reading.extraction, candidates } },
    layouts, attempted, rowBaselines);
  return echo && bindReviewedPdfTableRows(reading, layouts, new Set(echo.candidateKeys), rowBaselines);
}
