import { z } from 'zod';
import { evidenceRefSchema, type DirectOriginalReadingResult, type DirectOriginalSourceExcerpt, type ObservationCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag, parseDirectOriginalPrintedNumber, stableHash } from '@core';
import { nativeReviewGlyphsCover, type PdfTextLayout } from '@ingestion';
import { readPdfTableRows } from './direct-original-pdf-table.js';
import { referenceColumnLabel, unresolvedTableReference } from './direct-original-table-column-review.js';
import { applyDirectOriginalTableRepair, prepareDirectOriginalTableRepair,
  type decodeDirectOriginalTableRepair } from './direct-original-table-repair.js';

type Reply = NonNullable<ReturnType<typeof decodeDirectOriginalTableRepair>>;
type EvidenceRef = ObservationCandidate['evidence'][number];
type Binding = Reply['bindings'][number];
type Column = 'abbreviation' | 'name' | 'value' | 'unit' | 'range' | 'flag' | 'method';

export const reviewedTableFindingFallbackSchema = z.object({
  candidateKey: z.string().min(1),
  candidateHash: z.string().regex(/^[a-f0-9]{64}$/u),
  finding: evidenceRefSchema,
  method: z.string().min(1),
  wholeRow: z.literal(true).optional(),
  needsBandTableProof: z.literal(true).optional()
}).strict();
export type ReviewedTableFindingFallback = z.infer<typeof reviewedTableFindingFallbackSchema>;

export const reviewedTableHeadingFallbackSchema = z.object({
  candidateKey: z.string().min(1),
  candidateHash: z.string().regex(/^[a-f0-9]{64}$/u),
  findingKey: z.string().min(1),
  label: z.string().min(1)
}).strict();
export type ReviewedTableHeadingFallback = z.infer<typeof reviewedTableHeadingFallbackSchema>;

const labels: Record<Column, RegExp> = {
  abbreviation: /^(?:英文简称|项目简称|英文缩写|检验简称|简称|缩写|code|abbreviation)$/iu,
  name: /^(?:(?:检测|检查|检验)?项目(?:名称)?|名称|test|item|name)$/iu,
  value: /^(?:(?:检测|检查|检验)?结果(?:值)?|result(?: value)?)$/iu,
  unit: /^(?:单位|unit)$/iu,
  range: /^(?:参考(?:范围|区间|值)|reference(?: range| interval)?)$/iu,
  flag: /^(?:提示|异常(?:提示|标志)?|标志|flag)$/iu,
  method: /^(?:(?:检测|检验)?方法|method)(?:\s*\([^()]*\))?$/iu
};
const canonical = (value: string | null | undefined) => (value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
const compactName = (value: string) => canonical(value).replace(/\s+/gu, '').toUpperCase();
const printedLimitColumn = /检测下限|检出限|定量下限|定量限|报告限|判定限|判断限|(?:detection|quantitation|quantification|reporting|decision) limit/iu;

type Table = { excerpt: DirectOriginalSourceExcerpt; header: string[];
  columns: ReadonlyMap<Column, number>; rows: string[] };
type RestoredFinding = { candidate: ObservationCandidate; previousFinding: string; finding: string };

function readTable(excerpt: DirectOriginalSourceExcerpt): Table | undefined {
  const lines = excerpt.quote.split(/\r?\n/u);
  const headers = lines.flatMap((line, index) => {
    if (!line.includes('\t')) return [];
    const header = line.split('\t');
    const columns = new Map<Column, number>();
    for (const [key, label] of Object.entries(labels) as Array<[Column, RegExp]>) {
      const matches = header.flatMap((cell, column) => label.test(canonical(cell)) ? [column] : []);
      if (matches.length > 1) return [];
      if (matches.length) columns.set(key, matches[0]!);
    }
    return columns.has('name') && columns.has('value') ? [{ index, columns, header }] : [];
  });
  if (headers.length !== 1) return;
  const { index, header, columns } = headers[0]!;
  const rows = lines.slice(index + 1).filter(line => line.split('\t').length === header.length);
  return rows.length ? { excerpt, header, columns, rows } : undefined;
}

function sameFlag(value: string, candidate: string | null): boolean {
  const flag = normalizedDirectOriginalAbnormalFlag(candidate);
  if (!value) return flag === null || flag === 'unknown';
  const printed = normalizedDirectOriginalAbnormalFlag(value);
  return printed !== undefined && printed === flag;
}

function matchesName(candidate: ObservationCandidate, table: Table, row: string, abbreviationOnly = false): boolean {
  const cells = row.split('\t').map(canonical);
  const name = cells[table.columns.get('name')!] ?? '';
  const abbreviation = cells[table.columns.get('abbreviation') ?? -1] ?? '';
  if (abbreviationOnly) return Boolean(name && abbreviation) && abbreviation === canonical(candidate.originalName);
  return Boolean(name) && [name, name + '(' + abbreviation + ')', abbreviation + name]
    .map(compactName).includes(compactName(candidate.originalName));
}

function sourceReferences(value: unknown, id: string): boolean {
  if (Array.isArray(value)) return value.some(item => sourceReferences(item, id));
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([field, item]) =>
    (field === 'sourceSpanId' || field === 'duplicateSourceSpanId') && item === id || sourceReferences(item, id));
}

/** 复核缩短过整表时，已填参考范围还需有唯一的原列出处。 */
function resolveReviewedReferenceRange(candidate: ObservationCandidate, header: string, rowText: string,
  resultColumn: string, layout?: PdfTextLayout) {
  if (candidate.value.kind !== 'numeric' || candidate.referenceRangeRaw === null) return candidate;
  const headers = header.split('\t');
  const rowCells = rowText.split('\t');
  const rangeColumns = headers.flatMap((label, index) => labels.range.test(canonical(label)) ? [index] : []);
  if (headers.length === rowCells.length && rangeColumns.length === 1
    && canonical(rowCells[rangeColumns[0]!]) === canonical(candidate.referenceRangeRaw)) return candidate;
  if (layout) {
    const rows = readPdfTableRows(layout, false, true).filter(row => canonical(row.cells.name) === canonical(candidate.originalName));
    const [row] = rows;
    if (rows.length === 1 && row && canonical(row.columnLabel) === canonical(resultColumn)
      && nativeReviewGlyphsCover(layout, row.tableTop, row.baseline, true)) {
      const { result, unit, method, flag, range, detectionLimit } = row.cells;
      const raw = canonical(candidate.value.rawText);
      const reference = canonical(candidate.referenceRangeRaw);
      if (result && [canonical(result), canonical([result, unit].filter(Boolean).join(' '))].includes(raw)
        && canonical(unit) === canonical(candidate.unitRaw) && canonical(method) === canonical(candidate.method)
        && sameFlag(canonical(flag), candidate.reportedAbnormalFlag)) {
        if (range && canonical(range) === reference) return candidate;
        const limit = detectionLimit && parseDirectOriginalPrintedNumber(detectionLimit);
        const mentionsReference = referenceColumnLabel.test(header)
          || layout.rows.some(line => line.cells.some(cell => referenceColumnLabel.test(canonical(cell.text))));
        if (limit && !limit.comparator && !limit.polarity && canonical(detectionLimit) === reference
          && !range && !mentionsReference) return { ...candidate, referenceRangeRaw: null };
      }
    }
  }
  return { ...candidate, issues: [...candidate.issues, {
    code: 'blocking_source_unclear' as const, message: unresolvedTableReference
  }] };
}

/** 完整表框在复核后原样保留时，也要核对疑似从限值栏抄来的参考值。 */
function verifyRetainedLimitColumns(reading: DirectOriginalReadingResult,
  layouts?: ReadonlyMap<string, PdfTextLayout>): DirectOriginalReadingResult {
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const candidates = reading.extraction.candidates.map(candidate => {
    const binding = candidate.sourceBinding;
    const table = binding?.structuredSlot;
    const range = canonical(candidate.referenceRangeRaw);
    const limit = range && parseDirectOriginalPrintedNumber(range);
    if (candidate.value.kind !== 'numeric' || !limit || limit.comparator || limit.polarity
      || candidate.issues.length || table?.kind !== 'table_cell' || binding?.findingEvidence.length !== 1
      || table.contextEvidence.length !== 1 || table.rowEvidence.length !== 1 || table.columnEvidence.length !== 1) return candidate;
    const frame = sources.get(table.contextEvidence[0]!.sourceSpanId);
    if (!frame || !reading.pageReadings.some(page => page.sourceSpanId === frame.pageSourceSpanId && page.status === 'read')) return candidate;
    const text = (ref: EvidenceRef) => {
      const excerpt = sources.get(ref.sourceSpanId);
      if (excerpt?.clarity !== 'clear' || excerpt.pageSourceSpanId !== frame.pageSourceSpanId
        || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null) return;
      const value = ref.quote ?? excerpt.quote;
      return hasUniqueDirectOriginalReference(excerpt.quote, value) ? value : undefined;
    };
    const context = text(table.contextEvidence[0]!);
    const label = text(table.rowEvidence[0]!);
    const column = text(table.columnEvidence[0]!);
    const finding = text(binding.findingEvidence[0]!);
    if (!context || !label || canonical(label) !== canonical(candidate.originalName) || !column || !labels.value.test(canonical(column))
      || !finding || !hasUniqueDirectOriginalReference(finding, candidate.value.rawText)) return candidate;
    const [header, ...lines] = context.split(/\r?\n/u);
    if (!header || !printedLimitColumn.test(header) || !hasUniqueDirectOriginalReference(header, column)) return candidate;
    const rows = lines.filter(row => hasUniqueDirectOriginalReference(row, label) && hasUniqueDirectOriginalReference(row, finding));
    if (rows.length !== 1 || !canonical(rows[0]!).split(' ').includes(range)) return candidate;
    return resolveReviewedReferenceRange(candidate, header, rows[0]!, column, layouts?.get(frame.pageSourceSpanId));
  });
  return candidates.every((candidate, index) => candidate === reading.extraction.candidates[index]) ? reading
    : { ...reading, extraction: { ...reading.extraction, candidates } };
}

/** 独立复核只确认了同一结果短句时，保留初读已明确提供的完整表格和该行的窄出处。 */
export function preserveReviewedTableContext(initial: DirectOriginalReadingResult,
  reviewed: DirectOriginalReadingResult, layouts?: ReadonlyMap<string, PdfTextLayout>): DirectOriginalReadingResult {
  if (initial.documentId !== reviewed.documentId) return reviewed;
  const originals = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const beforeSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const afterSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const restoredFrames = new Map<string, DirectOriginalSourceExcerpt>();
  const replacements = new Map<string, string>();
  const evidenceText = (sources: typeof beforeSources, ref: EvidenceRef | undefined, page: string) => {
    const source = ref && sources.get(ref.sourceSpanId);
    if (!ref || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || source?.clarity !== 'clear' || source.pageSourceSpanId !== page) return;
    const text = ref.quote ?? source.quote;
    return hasUniqueDirectOriginalReference(source.quote, text) ? text : undefined;
  };
  const clinicalFields = ({ evidence: _evidence, sourceBinding: _binding, clinicalContext, ...rest }: ObservationCandidate) =>
    stableHash({ ...rest, clinicalContext: clinicalContext ?? null });
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const original = originals.get(candidate.localKey);
    const before = original?.sourceBinding;
    const after = candidate.sourceBinding;
    const earlierSlot = before?.structuredSlot;
    const currentSlot = after?.structuredSlot;
    if (!original || candidate.value.kind !== 'numeric' || candidate.issues.length
      || clinicalFields(candidate) !== clinicalFields(original) || !before || !after
      || earlierSlot?.kind !== 'table_cell' || currentSlot?.kind !== 'table_cell'
      || earlierSlot.contextEvidence.length !== 1 || currentSlot.contextEvidence.length !== 1
      || before.findingEvidence.length !== 1 || after.findingEvidence.length !== 1
      || earlierSlot.component?.kind !== 'quantitative' || currentSlot.component?.kind !== 'quantitative'
      || earlierSlot.component.evidence.length !== 1 || currentSlot.component.evidence.length !== 1) return candidate;
    const frameRef = earlierSlot.contextEvidence[0]!;
    const frame = beforeSources.get(frameRef.sourceSpanId);
    const shortened = afterSources.get(frameRef.sourceSpanId);
    const beforeFinding = before.findingEvidence[0]!;
    const finding = beforeSources.get(beforeFinding.sourceSpanId);
    const currentFinding = after.findingEvidence[0]!;
    if (!frame || !shortened || !finding || frame.role !== shortened.role || shortened.role !== 'finding'
      || finding.role !== 'finding' || finding.localKey === frame.localKey || restoredFrames.has(frame.localKey)
      || stableHash(finding) !== stableHash(afterSources.get(finding.localKey))
      || currentSlot.contextEvidence[0]!.sourceSpanId !== frame.localKey || currentFinding.sourceSpanId !== frame.localKey
      || currentSlot.component.evidence[0]!.sourceSpanId !== frame.localKey
      || earlierSlot.component.evidence[0]!.sourceSpanId !== finding.localKey) return candidate;
    const page = frame.pageSourceSpanId;
    const fullText = evidenceText(beforeSources, frameRef, page);
    const narrowText = evidenceText(beforeSources, beforeFinding, page);
    const checkText = evidenceText(afterSources, currentFinding, page);
    if (!fullText || !narrowText || !checkText || fullText !== frame.quote || checkText !== shortened.quote
      || !/\r?\n/u.test(fullText) || /[\r\n]/u.test(checkText) || checkText === fullText
      || evidenceText(afterSources, currentSlot.contextEvidence[0], page) !== checkText
      || evidenceText(afterSources, currentSlot.component.evidence[0], page) !== checkText
      || evidenceText(beforeSources, earlierSlot.component.evidence[0], page) !== narrowText
      || !hasUniqueDirectOriginalReference(fullText, checkText) || !hasUniqueDirectOriginalReference(fullText, narrowText)
      || !hasUniqueDirectOriginalReference(checkText, narrowText)
      || !hasUniqueDirectOriginalReference(narrowText, candidate.value.rawText)) return candidate;
    const matchingReferences = (earlier: EvidenceRef[], current: EvidenceRef[]) => earlier.length === current.length
      && earlier.every((ref, index) => {
        const later = current[index]!;
        const text = evidenceText(beforeSources, ref, page);
        return ref.sourceSpanId === later.sourceSpanId && text !== undefined && text === evidenceText(afterSources, later, page);
      });
    const sameAxes = earlierSlot.axes.length === currentSlot.axes.length && earlierSlot.axes.every((axis, index) => {
      const next = currentSlot.axes[index]!;
      return axis.kind === next.kind && matchingReferences(axis.evidence, next.evidence);
    });
    if (!sameAxes || earlierSlot.rowEvidence.length !== 1 || earlierSlot.columnEvidence.length !== 1
      || !matchingReferences(earlierSlot.rowEvidence, currentSlot.rowEvidence)
      || !matchingReferences(earlierSlot.columnEvidence, currentSlot.columnEvidence)
      || stableHash(earlierSlot.rowPosition ?? null) !== stableHash(currentSlot.rowPosition ?? null)
      || stableHash(earlierSlot.columnPosition ?? null) !== stableHash(currentSlot.columnPosition ?? null)) return candidate;
    const rowLabel = evidenceText(beforeSources, earlierSlot.rowEvidence[0], page)!;
    const columnLabel = evidenceText(beforeSources, earlierSlot.columnEvidence[0], page)!;
    const lines = fullText.split(/\r?\n/u);
    const row = lines.findIndex(line => hasUniqueDirectOriginalReference(line, checkText));
    if (row <= 0 || canonical(rowLabel) !== canonical(candidate.originalName)
      || !hasUniqueDirectOriginalReference(fullText, rowLabel)
      || !hasUniqueDirectOriginalReference(lines[row]!, rowLabel)
      || !hasUniqueDirectOriginalReference(lines.slice(0, row).join('\n'), columnLabel)
      || !earlierSlot.axes.every(axis => axis.evidence.every(ref => {
        const label = evidenceText(beforeSources, ref, page);
        return Boolean(label && hasUniqueDirectOriginalReference(lines[row]!, label));
      }))) return candidate;
    const beforePage = initial.pageReadings.find(item => item.sourceSpanId === page);
    const afterPage = reviewed.pageReadings.find(item => item.sourceSpanId === page);
    if (beforePage?.status !== 'read' || afterPage?.status !== 'read') return candidate;
    const scoped = (key: string) => key === frame.localKey || key === finding.localKey;
    const inventory = afterPage.resultInventory?.filter(item => scoped(item.sourceSpanId));
    const soleResult = (entries: typeof inventory) => entries?.length === 1 && !entries[0]?.classification
      && entries[0]?.candidateKeys.length === 1 && entries[0].candidateKeys[0] === candidate.localKey;
    if (!soleResult(beforePage.resultInventory?.filter(item => scoped(item.sourceSpanId))) || !soleResult(inventory)
      || inventory?.[0]?.sourceSpanId !== frame.localKey
      || candidate.evidence.filter(ref => scoped(ref.sourceSpanId)).length !== 1
      || candidate.evidence.find(ref => scoped(ref.sourceSpanId))?.sourceSpanId !== frame.localKey
      || !original.evidence.some(ref => ref.sourceSpanId === finding.localKey && evidenceText(beforeSources, ref, page) === narrowText)) return candidate;
    for (const reading of [initial, reviewed]) for (const key of [frame.localKey, finding.localKey]) {
      if (sourceReferences([reading.extraction.subject, reading.extraction.reportMetadata,
        reading.extraction.candidates.filter(other => other.localKey !== candidate.localKey),
        reading.pageReadings.filter(other => other.sourceSpanId !== page)], key)) return candidate;
    }
    restoredFrames.set(frame.localKey, frame);
    replacements.set(frame.localKey, finding.localKey);
    const reconciled = resolveReviewedReferenceRange(candidate, lines[0]!, lines[row]!, columnLabel, layouts?.get(page));
    return { ...reconciled, evidence: candidate.evidence.map(ref => ref.sourceSpanId === frame.localKey ? beforeFinding : ref),
      sourceBinding: { ...after, findingEvidence: before.findingEvidence, structuredSlot: earlierSlot } };
  });
  if (!restoredFrames.size) return verifyRetainedLimitColumns(reviewed, layouts);
  return verifyRetainedLimitColumns({ ...reviewed, extraction: { ...reviewed.extraction, candidates },
    sourceExcerpts: reviewed.sourceExcerpts.map(source => restoredFrames.get(source.localKey) ?? source),
    pageReadings: reviewed.pageReadings.map(page => page.resultInventory?.some(item => replacements.has(item.sourceSpanId))
      ? { ...page, resultInventory: page.resultInventory.map(item => ({ ...item,
        sourceSpanId: replacements.get(item.sourceSpanId) ?? item.sourceSpanId })) } : page) }, layouts);
}

function contextualTableAnchors(original: DirectOriginalReadingResult, corrected: DirectOriginalReadingResult,
  bindings: ReadonlyMap<string, Binding>, tables: ReadonlyMap<string, Table>,
  restored: ReadonlyMap<string, RestoredFinding>): DirectOriginalSourceExcerpt[] {
  const possible = new Set(original.extraction.candidates.flatMap(candidate => [
    ...(candidate.sourceBinding?.structuredSlot?.axes.flatMap(axis => axis.evidence.map(ref => ref.sourceSpanId)) ?? []),
    ...(restored.has(candidate.localKey) ? [restored.get(candidate.localKey)!.previousFinding] : [])
  ]));
  return corrected.sourceExcerpts.map(excerpt => {
    const key = excerpt.localKey;
    if (!possible.has(key) || excerpt.role !== 'finding' || excerpt.clarity !== 'clear'
      || sourceReferences(corrected.extraction, key) || sourceReferences(corrected.pageReadings, key)) return excerpt;
    let hasProvenUse = false;
    const otherUse = original.extraction.candidates.some(candidate => {
      const { sourceBinding, evidence, clinicalContext } = candidate;
      const slot = sourceBinding?.structuredSlot;
      const proof = bindings.get(candidate.localKey);
      if (!proof || !slot) return sourceReferences(candidate, key);
      const table = tables.get(proof.tableId)!;
      const oldAxes = slot.axes.flatMap(axis => axis.evidence.filter(ref => ref.sourceSpanId === key).map(ref => ({ axis, ref })));
      const axesProven = oldAxes.every(({ axis, ref }) => ref.sourceRole !== 'duplicate_source'
        && canonical(ref.quote ?? excerpt.quote) === canonical(excerpt.quote)
        && proof.axes.some(next => next.kind === axis.kind && canonical(next.label) === canonical(excerpt.quote)));
      if (!axesProven) return true;
      const cells = proof.row.split('\t').map(canonical);
      const abbreviation = cells[table.columns.get('abbreviation') ?? -1];
      const label = canonical(excerpt.quote);
      const rowLabel = canonical(proof.rowLabel);
      const renamedFinding = restored.get(candidate.localKey)?.previousFinding === key
        && (label === rowLabel || abbreviation && label === canonical(abbreviation + ' ' + rowLabel));
      if (sourceReferences([clinicalContext, sourceBinding.headingEvidence, slot.columnEvidence, slot.component], key)
        || !renamedFinding && sourceReferences([evidence, sourceBinding.findingEvidence, slot.contextEvidence, slot.rowEvidence], key)) return true;
      hasProvenUse ||= oldAxes.length > 0 || Boolean(renamedFinding);
      return false;
    });
    // 证实是该行项目名、单位或方法的旧摘录仍保留原文和真实回执。
    return hasProvenUse && !otherUse ? { ...excerpt, role: 'context' } : excerpt;
  });
}

function bindRow(candidate: ObservationCandidate, table: Table, row: string): Binding | undefined {
  const slot = candidate.sourceBinding?.structuredSlot;
  if (candidate.value.kind !== 'numeric' || slot && slot.kind !== 'table_cell') return;
  // 补建槽位时也要确认空字段所对应的真实列，不能把模型没有给出的列当作原件空栏。
  const printedColumns: Column[] = ['value', 'unit', 'range', 'method', 'flag'];
  if (!slot && printedColumns.some(column => !table.columns.has(column))) return;
  const rawCells = row.split('\t');
  const cells = rawCells.map(canonical);
  const field = (column: Column) => cells[table.columns.get(column) ?? -1] ?? '';
  if (field('value') !== canonical(candidate.value.rawText) || !field('value')
    || field('unit') !== canonical(candidate.unitRaw)
    || field('range') !== canonical(candidate.referenceRangeRaw)
    || field('method') !== canonical(candidate.method)
    || !sameFlag(field('flag'), candidate.reportedAbnormalFlag)) return;
  const existingAxes = slot?.axes ?? [];
  const axes = existingAxes.flatMap(axis => {
    if (axis.kind !== 'unit' && axis.kind !== 'method') return [];
    const label = rawCells[table.columns.get(axis.kind) ?? -1]?.trim();
    return label && hasUniqueDirectOriginalReference(row, label) ? [{ kind: axis.kind, label }] : [];
  });
  const rowLabel = rawCells[table.columns.get('name')!]!.trim();
  const columnLabel = table.header[table.columns.get('value')!]!.trim();
  const result = rawCells[table.columns.get('value')!]!.trim();
  return axes.length === existingAxes.length && rowLabel && columnLabel && result
    ? { candidateId: candidate.localKey, tableId: table.excerpt.localKey, row, rowLabel, columnLabel, result, axes }
    : undefined;
}

/** 只有已复核行段中的独立明示结果引用才可进入缺槽补证。 */
export function prepareReviewedTableRepair(reading: DirectOriginalReadingResult, pageId: string,
  candidateKeys: ReadonlySet<string>, includeMissingSlots: boolean): ReturnType<typeof prepareDirectOriginalTableRepair> {
  if (!includeMissingSlots) return prepareDirectOriginalTableRepair(reading, pageId, candidateKeys);
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const findingUses = new Map<string, number>();
  for (const candidate of reading.extraction.candidates) for (const ref of candidate.sourceBinding?.findingEvidence ?? []) {
    if (ref.sourceRole !== 'duplicate_source') findingUses.set(ref.sourceSpanId, (findingUses.get(ref.sourceSpanId) ?? 0) + 1);
  }
  const missingSlotKeys = new Set(reading.extraction.candidates.flatMap(candidate => {
    const binding = candidate.sourceBinding;
    if (!candidateKeys.has(candidate.localKey) || candidate.value.kind !== 'numeric' || !binding
      || binding.structuredSlot || binding.findingEvidence.length !== 1) return [];
    const ref = binding.findingEvidence[0]!;
    const source = sources.get(ref.sourceSpanId);
    if (ref.sourceRole === 'duplicate_source' || findingUses.get(ref.sourceSpanId) !== 1
      || !source || source.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'finding'
      || /[\r\n]/u.test(source.quote)
      || !candidate.evidence.some(item => item.sourceSpanId === ref.sourceSpanId && item.sourceRole !== 'duplicate_source')
      || !hasUniqueDirectOriginalReference(source.quote, candidate.originalName)
      || !hasUniqueDirectOriginalReference(source.quote, candidate.value.rawText)
      || !hasUniqueDirectOriginalReference(ref.quote ?? source.quote, candidate.value.rawText)
      || candidate.unitRaw !== null && !hasUniqueDirectOriginalReference(source.quote, candidate.unitRaw)) return [];
    return [candidate.localKey];
  }));
  return prepareDirectOriginalTableRepair(reading, pageId, candidateKeys, missingSlotKeys);
}

/** 复核保留了相同完整原行和方法锚点时，补回候选中被清空的同一方法字段。 */
export function retainReviewedTableMethods(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  deferredFindings: ReviewedTableFindingFallback[] = []): DirectOriginalReadingResult {
  const firstByKey = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const firstSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  let changed = false;
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const first = firstByKey.get(candidate.localKey);
    const old = first?.sourceBinding;
    const binding = candidate.sourceBinding;
    const method = first?.method;
    if (!first || !method || candidate.method !== null || !old || !binding || first.originalName !== candidate.originalName
      || old.structuredSlot?.kind !== 'table_cell' || binding.structuredSlot?.kind !== 'table_cell'
      || first.value.kind !== 'numeric' || candidate.value.kind !== 'numeric' || first.value.rawText !== candidate.value.rawText
      || first.value.decimal !== candidate.value.decimal || first.value.comparator !== candidate.value.comparator
      || first.unitRaw !== candidate.unitRaw || first.referenceRangeRaw !== candidate.referenceRangeRaw
      || first.reportedAbnormalFlag !== candidate.reportedAbnormalFlag
      || old.findingEvidence.length !== 1 || binding.findingEvidence.length !== 1
      || old.findingEvidence[0]!.sourceRole === 'duplicate_source' || binding.findingEvidence[0]!.sourceRole === 'duplicate_source') return candidate;
    const source = firstSources.get(old.findingEvidence[0]!.sourceSpanId);
    const checked = reviewedSources.get(binding.findingEvidence[0]!.sourceSpanId);
    if (!source || !checked || source.role !== 'finding' || checked.role !== 'finding'
      || source.clarity !== 'clear' || checked.clarity !== 'clear' || source.pageSourceSpanId !== checked.pageSourceSpanId
      || !hasUniqueDirectOriginalReference(source.quote, method)
      || !hasUniqueDirectOriginalReference(source.quote, candidate.value.rawText)) return candidate;
    const citedMethod = binding.structuredSlot.axes.filter(axis => axis.kind === 'method').flatMap(axis => axis.evidence);
    if (citedMethod.length !== 1) return candidate;
    const ref = citedMethod[0]!;
    const methodSource = reviewedSources.get(ref.sourceSpanId);
    const literal = ref.quote ?? methodSource?.quote;
    if (!methodSource || methodSource.pageSourceSpanId !== checked.pageSourceSpanId || methodSource.clarity !== 'clear'
      || !['finding', 'context', 'heading'].includes(methodSource.role)
      || ref.sourceRole === 'duplicate_source' || canonical(literal) !== canonical(method)
      || !hasUniqueDirectOriginalReference(methodSource.quote, method)) return candidate;
    if (canonical(source.quote) === canonical(checked.quote)) {
      changed = true;
      return { ...candidate, method };
    }
    const firstFinding = old.findingEvidence[0]!;
    const preserved = reviewedSources.get(firstFinding.sourceSpanId);
    const rowRef = binding.structuredSlot.rowEvidence;
    // 复核仍指出原项目，却把结果引用指到了不含该数值的摘录。这里只留备选给下一次真实整表复核。
    if (binding.structuredSlot.columnEvidence.length || rowRef.length !== 1
      || hasUniqueDirectOriginalReference(checked.quote, candidate.value.rawText)
      || !preserved || stableHash(preserved) !== stableHash(source)) return candidate;
    const rowSource = reviewedSources.get(rowRef[0]!.sourceSpanId);
    const label = rowRef[0]!.quote ?? rowSource?.quote;
    if (!rowSource || rowSource.pageSourceSpanId !== source.pageSourceSpanId || rowSource.clarity !== 'clear'
      || !label || rowRef[0]!.sourceRole === 'duplicate_source' || !hasUniqueDirectOriginalReference(rowSource.quote, label)
      || !hasUniqueDirectOriginalReference(source.quote, label)) return candidate;
    deferredFindings.push({ candidateKey: candidate.localKey, candidateHash: stableHash(candidate), finding: firstFinding, method });
    return candidate;
  });
  return changed ? { ...reviewed, extraction: { ...reviewed.extraction, candidates } } : reviewed;
}

/** 原完整行仍在时保留复核误指的结果出处或漏传方法，只在下一份原表证明逐列吻合后采用。 */
export function captureReviewedTableRowFallbacks(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  pageId: string, existing: readonly ReviewedTableFindingFallback[]): ReviewedTableFindingFallback[] {
  const previous = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const originalSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const sources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const deferred = new Set(existing.map(item => item.candidateKey));
  const fields = (candidate: ObservationCandidate, allowEmptyConditionList: boolean) => stableHash([candidate.originalName, candidate.value, candidate.unitRaw,
    candidate.referenceRangeRaw, candidate.reportedAbnormalFlag, candidate.clinicalDate, candidate.specimen, candidate.bodySite,
    allowEmptyConditionList && candidate.clinicalContext?.status === 'complete' && !candidate.clinicalContext.conditions.length
      ? null : candidate.clinicalContext ?? null]);
  const originalUses = new Map<string, number>();
  for (const candidate of initial.extraction.candidates) for (const ref of candidate.sourceBinding?.findingEvidence ?? []) {
    if (ref.sourceRole !== 'duplicate_source') originalUses.set(ref.sourceSpanId, (originalUses.get(ref.sourceSpanId) ?? 0) + 1);
  }
  return reviewed.extraction.candidates.flatMap(candidate => {
    const first = previous.get(candidate.localKey);
    const before = first?.sourceBinding;
    const after = candidate.sourceBinding;
    const method = first?.method;
    if (deferred.has(candidate.localKey) || !first || !method || candidate.value.kind !== 'numeric' || !after
      || before?.structuredSlot?.kind !== 'table_cell'
      || after.structuredSlot && after.structuredSlot.kind !== 'table_cell'
      || before.findingEvidence.length !== 1 || after.findingEvidence.length !== 1
      || fields(first, !after.structuredSlot) !== fields(candidate, !after.structuredSlot)) return [];
    const prior = before.findingEvidence[0]!;
    const current = after.findingEvidence[0]!;
    if ([prior, current].some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null)
      || originalUses.get(prior.sourceSpanId) !== 1) return [];
    const original = originalSources.get(prior.sourceSpanId);
    const preserved = sources.get(prior.sourceSpanId);
    const checked = sources.get(current.sourceSpanId);
    if (original?.role !== 'finding' || original.clarity !== 'clear' || original.pageSourceSpanId !== pageId
      || !preserved || stableHash(preserved) !== stableHash(original)
      || checked?.pageSourceSpanId !== pageId || checked.clarity !== 'clear'
      || /[\r\n]/u.test(original.quote) || canonical(prior.quote ?? original.quote) !== canonical(original.quote)
      || !hasUniqueDirectOriginalReference(original.quote, candidate.value.rawText)
      || !hasUniqueDirectOriginalReference(original.quote, method)) return [];
    const headingInsteadOfFinding = checked.role === 'heading' && candidate.method === method
      && (current.quote === null || hasUniqueDirectOriginalReference(checked.quote, current.quote))
      && !hasUniqueDirectOriginalReference(checked.quote, candidate.value.rawText);
    const methodWasCleared = current.sourceSpanId === prior.sourceSpanId && candidate.method === null
      && canonical(current.quote ?? checked.quote) === canonical(original.quote);
    if (!after.structuredSlot) {
      const column = before.structuredSlot.columnEvidence;
      const component = before.structuredSlot.component;
      // 两轮仍各自明确使用同页整行及相同结果，而复核把结果出处误指回原表头。
      const originalRow = candidate.evidence.filter(ref => ref.sourceSpanId === prior.sourceSpanId
        && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
        && canonical(ref.quote ?? original.quote) === canonical(original.quote));
      if (!headingInsteadOfFinding || originalRow.length !== 1 || column.length !== 1
        || column[0]!.sourceSpanId !== current.sourceSpanId || column[0]!.sourceRole === 'duplicate_source'
        || column[0]!.duplicateBasis != null || !column[0]!.quote || !labels.value.test(canonical(column[0]!.quote))
        || !hasUniqueDirectOriginalReference(checked.quote, column[0]!.quote)
        || component?.kind !== 'quantitative' || component.evidence.length !== 1
        || component.evidence[0]!.sourceSpanId !== prior.sourceSpanId || component.evidence[0]!.sourceRole === 'duplicate_source'
        || component.evidence[0]!.duplicateBasis != null || !component.evidence[0]!.quote
        || canonical(component.evidence[0]!.quote) !== canonical(candidate.value.rawText)
        || !hasUniqueDirectOriginalReference(original.quote, candidate.originalName)) return [];
      return [{ candidateKey: candidate.localKey, candidateHash: stableHash(candidate), finding: prior, method,
        wholeRow: true as const, needsBandTableProof: true as const }];
    }
    return headingInsteadOfFinding || methodWasCleared
      ? [{ candidateKey: candidate.localKey, candidateHash: stableHash(candidate), finding: prior, method, wholeRow: true as const }] : [];
  });
}

/** 复核把项目名引用扩成整行时，仅保留稍后核对真实原表所需的原项目标签。 */
export function captureReviewedTableHeadings(initial: DirectOriginalReadingResult,
  reviewed: DirectOriginalReadingResult, pageId: string): ReviewedTableHeadingFallback[] {
  const before = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const originalSources = new Map(initial.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const fields = (candidate: ObservationCandidate) => stableHash([candidate.standardNameCandidate, candidate.value, candidate.unitRaw,
    candidate.referenceRangeRaw, candidate.reportedAbnormalFlag, candidate.method, candidate.clinicalDate,
    candidate.specimen, candidate.bodySite, candidate.issues,
    candidate.clinicalContext?.status === 'complete' && !candidate.clinicalContext.conditions.length
      ? null : candidate.clinicalContext ?? null]);
  return reviewed.extraction.candidates.flatMap(candidate => {
    const first = before.get(candidate.localKey);
    const old = first?.sourceBinding;
    const binding = candidate.sourceBinding;
    const slot = binding?.structuredSlot;
    if (!first || candidate.value.kind !== 'numeric' || old?.structuredSlot?.kind !== 'table_cell'
      || slot?.kind !== 'table_cell' || !binding || fields(first) !== fields(candidate)
      || old.headingEvidence.length !== 1 || binding.headingEvidence.length !== 1
      || old.findingEvidence.length !== 1 || binding.findingEvidence.length !== 1 || !slot.rowEvidence.length) return [];
    const heading = old.headingEvidence[0]!;
    const widened = binding.headingEvidence[0]!;
    const originalFinding = old.findingEvidence[0]!;
    const finding = binding.findingEvidence[0]!;
    const row = slot.rowEvidence[0]!;
    const { quote: label } = heading;
    const reviewedName = canonical(candidate.originalName);
    const originalName = canonical(first.originalName);
    const prefix = reviewedName.endsWith(` ${originalName}`) ? reviewedName.slice(0, -originalName.length - 1) : '';
    // 初读的项目名要出现在复核同行。若复核也抄出了简称，整表仍要单独证实该简称和项目列。
    if (reviewedName !== originalName && !/^[a-z][a-z0-9._/-]*$/iu.test(prefix)) return [];
    if (!label || label !== first.originalName || widened.quote !== null || finding.quote !== null
      || row.quote !== null && row.quote !== label
      || slot.rowEvidence.some(ref => stableHash(ref) !== stableHash(row))
      || [heading, widened, originalFinding, row].some(ref => ref.sourceSpanId !== finding.sourceSpanId)
      || [heading, originalFinding, finding, row].some(ref => ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null)
      || widened.sourceRole === 'duplicate_source'
      || widened.duplicateBasis != null && !(widened.sourceRole === 'primary' && widened.duplicateBasis === 'report_structure')) return [];
    const source = originalSources.get(finding.sourceSpanId);
    const checked = reviewedSources.get(finding.sourceSpanId);
    if (source?.pageSourceSpanId !== pageId || source.role !== 'finding' || source.clarity !== 'clear'
      || !checked || stableHash(source) !== stableHash(checked) || /[\r\n]/u.test(source.quote)
      || !hasUniqueDirectOriginalReference(source.quote, label)
      || reviewedName !== originalName && !hasUniqueDirectOriginalReference(source.quote, reviewedName)
      || !hasUniqueDirectOriginalReference(source.quote, originalFinding.quote ?? source.quote)
      || !hasUniqueDirectOriginalReference(originalFinding.quote ?? source.quote, candidate.value.rawText)) return [];
    return [{ candidateKey: candidate.localKey, candidateHash: stableHash(candidate), findingKey: finding.sourceSpanId, label }];
  });
}

/** 单个行段补证只使用仍待核、且保有独立原行的候选。 */
export function prepareReviewedBandTableRepair(reading: DirectOriginalReadingResult, pageId: string,
  candidateKeys: readonly string[], fallbacks: readonly ReviewedTableFindingFallback[]) {
  const keys = new Set(candidateKeys);
  const originals = new Map(fallbacks.filter(fallback => fallback.needsBandTableProof)
    .map(fallback => [fallback.candidateKey, fallback]));
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  return reading.extraction.candidates.flatMap(candidate => {
    const proof = originals.get(candidate.localKey);
    const source = proof && sources.get(proof.finding.sourceSpanId);
    if (!keys.has(candidate.localKey) || !proof || proof.candidateHash !== stableHash(candidate)
      || source?.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'finding') return [];
    return [{ candidate, findings: [source.quote], missingSlot: true as const }];
  });
}

/** 有效回包可以省略看不清的行，给过的绑定必须和实际返回的列及早先独立原行逐项一致。 */
export function verifiedBandTableReply(reply: Reply, pageId: string, targets: ReturnType<typeof prepareReviewedBandTableRepair>) {
  const tables = new Map(reply.tables.map(({ id, text }) => [id, readTable({
    localKey: id, pageSourceSpanId: pageId, role: 'context', clarity: 'clear', quote: text
  })]));
  const requested = new Map(targets.map(target => [target.candidate.localKey, target]));
  const matched = new Set<string>();
  const frames = new Set<string>();
  if (tables.size !== reply.tables.length || new Set(reply.bindings.map(binding => binding.candidateId)).size !== reply.bindings.length
    || reply.bindings.some(binding => !requested.has(binding.candidateId) || !tables.has(binding.tableId))) return;
  for (const choice of reply.bindings) {
    const { candidate, findings } = requested.get(choice.candidateId)!;
    const table = tables.get(choice.tableId);
    if (!table) continue;
    const named = table.rows.filter(row => matchesName(candidate, table, row));
    const [row] = named;
    if (named.length !== 1 || !row || row !== choice.row || canonical(row) !== canonical(findings[0])) continue;
    const bound = bindRow(candidate, table, row);
    if (!bound || bound.rowLabel !== choice.rowLabel || bound.columnLabel !== choice.columnLabel
      || ![bound.result, canonical(bound.result + ' ' + (candidate.unitRaw ?? ''))].includes(canonical(choice.result))) continue;
    if (choice.axes.length) {
      const [axis] = choice.axes;
      const unit = row.split('\t')[table.columns.get('unit') ?? -1]?.trim();
      // 原行已经验证过单位字段。只允许回包重复申明单位列里的同一原字。
      if (choice.axes.length !== 1 || axis?.kind !== 'unit' || bound.axes.length
        || !unit || axis.label !== unit || !hasUniqueDirectOriginalReference(row, unit)) continue;
    }
    matched.add(candidate.localKey);
    frames.add(table.excerpt.quote);
  }
  return { keys: matched, frames: [...frames] };
}

/** 只从已返回的同一原页连续表格摘录绑定。分开的行、表头及截图区域不拼接。 */
export function bindReviewedTableRows(reading: DirectOriginalReadingResult, pageId: string,
  candidateKeys: ReadonlySet<string>, deferredFindings: readonly ReviewedTableFindingFallback[] = [],
  includeMissingSlots = false, deferredHeadings: readonly ReviewedTableHeadingFallback[] = []) {
  const request = prepareReviewedTableRepair(reading, pageId, candidateKeys, includeMissingSlots);
  const fallbacks = new Map(deferredFindings.map(item => [item.candidateKey, item]));
  const selected = new Set(request.targets.map(({ candidate }) => candidate.localKey));
  // 误指表头的原行只参加本机逐列证明。仍须以重新验证的 finding 进入正式绑定。
  const candidates = reading.extraction.candidates.filter(candidate => selected.has(candidate.localKey)
    || candidateKeys.has(candidate.localKey) && fallbacks.get(candidate.localKey)?.wholeRow);
  if (!candidates.length) return null;
  const tables = reading.sourceExcerpts.flatMap(excerpt => {
    if (excerpt.pageSourceSpanId !== pageId || excerpt.clarity !== 'clear'
      || (excerpt.role !== 'context' && excerpt.role !== 'finding')) return [];
    const table = readTable(excerpt);
    return table ? [table] : [];
  });
  const originalSources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const restored = new Map<string, RestoredFinding>();
  const bindings = candidates.flatMap(candidate => {
    // 先用原件标签唯一定位，再检查数值和其他列。同名异值不能用数字倒推位置。
    const matchingRows = (abbreviationOnly = false) => tables.flatMap(table => table.rows.flatMap(row =>
      matchesName(candidate, table, row, abbreviationOnly) ? [{ table, row }] : []));
    const fullNames = matchingRows();
    const named = fullNames.length ? fullNames : matchingRows(true);
    if (named.length !== 1) return [];
    const { table, row } = named[0]!;
    const prior = fallbacks.get(candidate.localKey);
    const sourceBinding = candidate.sourceBinding;
    const finding = sourceBinding?.findingEvidence[0];
    const current = finding && originalSources.get(finding.sourceSpanId);
    // 简称仅在早一回执已经独立给出同原页逐字整行时参与重绑。
    const printedName = row.split('\t')[table.columns.get('name')!];
    if (!fullNames.length && (sourceBinding?.findingEvidence.length !== 1 || !finding
      || finding.sourceRole === 'duplicate_source' || finding.duplicateBasis != null
      || current?.pageSourceSpanId !== pageId || current.role !== 'finding' || current.clarity !== 'clear'
      || /[\r\n]/u.test(current.quote) || canonical(current.quote) !== canonical(row)
      || canonical(finding.quote ?? current.quote) !== canonical(row)
      || candidate.standardNameCandidate !== null && canonical(candidate.standardNameCandidate) !== canonical(printedName))) return [];
    const binding = bindRow(candidate, table, row);
    if (binding && (!prior?.wholeRow || current?.role === 'finding')) return [binding];
    if (!prior || prior.candidateHash !== stableHash(candidate) || !sourceBinding || sourceBinding.findingEvidence.length !== 1) return [];
    const previous = sourceBinding.findingEvidence[0]!;
    const source = originalSources.get(prior.finding.sourceSpanId);
    if (!source || source.pageSourceSpanId !== pageId || source.role !== 'finding' || source.clarity !== 'clear'
      || !hasUniqueDirectOriginalReference(row, prior.finding.quote ?? source.quote)
      || prior.wholeRow && canonical(row) !== canonical(source.quote)) return [];
    const replace = (ref: ObservationCandidate['evidence'][number]) => ref.sourceSpanId === previous.sourceSpanId
      && ref.quote === previous.quote && ref.sourceRole !== 'duplicate_source' ? prior.finding : ref;
    const evidence = candidate.evidence.map(replace);
    if (!evidence.some(ref => ref.sourceSpanId === prior.finding.sourceSpanId && ref.quote === prior.finding.quote)) {
      evidence.push(prior.finding);
    }
    const verified = { ...candidate, method: prior.method, evidence,
      sourceBinding: { ...sourceBinding, findingEvidence: [prior.finding] } };
    const recovery = bindRow(verified, table, row);
    if (!recovery) return [];
    restored.set(candidate.localKey, { candidate: verified, previousFinding: previous.sourceSpanId, finding: prior.finding.sourceSpanId });
    return [recovery];
  });
  if (!bindings.length) return null;
  const projected = restored.size ? { ...reading, extraction: { ...reading.extraction,
    candidates: reading.extraction.candidates.map(candidate => restored.get(candidate.localKey)?.candidate ?? candidate) } } : reading;
  const projectedRequest = restored.size ? prepareReviewedTableRepair(projected, pageId, candidateKeys, includeMissingSlots) : request;
  const repair = applyDirectOriginalTableRepair(projected, projectedRequest, {
    tables: tables.map(({ excerpt }) => ({ id: excerpt.localKey, text: excerpt.quote })), bindings
  });
  if (!repair) return null;
  if (restored.size) {
    const changed = new Set(repair.candidateKeys);
    const original = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
    repair.reading.extraction.candidates = repair.reading.extraction.candidates.map(candidate =>
      restored.has(candidate.localKey) && !changed.has(candidate.localKey) ? original.get(candidate.localKey)! : candidate);
    repair.reading.pageReadings = repair.reading.pageReadings.map(page => page.sourceSpanId === pageId && page.resultInventory
      ? { ...page, resultInventory: page.resultInventory.map(item => {
        const key = item.candidateKeys[0];
        const prior = key && changed.has(key) ? restored.get(key) : undefined;
        return prior && item.candidateKeys.length === 1 && !item.classification && item.sourceSpanId === prior.previousFinding
          ? { ...item, sourceSpanId: prior.finding } : item;
      }) } : page);
    const wholeRows = [...restored.entries()].filter(([key, proof]) =>
      changed.has(key) && fallbacks.get(key)?.wholeRow && proof.previousFinding !== proof.finding);
    for (const page of repair.reading.pageReadings) if (page.sourceSpanId === pageId && page.resultInventory && wholeRows.length) {
      const results = new Map(wholeRows.map(([key, proof]) => [key, proof.finding]));
      page.resultInventory = page.resultInventory.flatMap(item => {
        if (item.classification) return [item];
        const keys = item.candidateKeys.filter(key => !results.has(key) || results.get(key) === item.sourceSpanId);
        return keys.length || !item.candidateKeys.length ? [{ ...item, candidateKeys: keys }] : [];
      });
      for (const [candidateKey, sourceSpanId] of results) {
        if (!page.resultInventory.some(item => item.sourceSpanId === sourceSpanId && item.candidateKeys.includes(candidateKey))) {
          page.resultInventory.push({ sourceSpanId, candidateKeys: [candidateKey] });
        }
      }
    }
  }
  const changedKeys = new Set(repair.candidateKeys);
  const bound = new Map(bindings.filter(binding => changedKeys.has(binding.candidateId))
    .map(binding => [binding.candidateId, binding]));
  repair.reading.sourceExcerpts = contextualTableAnchors(reading, repair.reading, bound,
    new Map(tables.map(table => [table.excerpt.localKey, table])), restored);
  const originalKeys = new Set(reading.sourceExcerpts.map(excerpt => excerpt.localKey));
  const sourceKeys = new Map<string, string>();
  for (const excerpt of repair.reading.sourceExcerpts) {
    if (originalKeys.has(excerpt.localKey)) continue;
    const parents = tables.filter(table => hasUniqueDirectOriginalReference(table.excerpt.quote, excerpt.quote));
    if (parents.length !== 1) return null;
    sourceKeys.set(excerpt.localKey, parents[0]!.excerpt.localKey);
  }
  const bandFindings = new Map<string, string>();
  const headings = new Map(deferredHeadings.map(proof => [proof.candidateKey, proof]));
  const previousCandidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  for (const candidate of repair.reading.extraction.candidates) {
    const placement = bound.get(candidate.localKey);
    const previous = previousCandidates.get(candidate.localKey);
    const before = previous?.sourceBinding?.findingEvidence;
    const after = candidate.sourceBinding?.findingEvidence;
    const proven = restored.get(candidate.localKey);
    const id = fallbacks.get(candidate.localKey)?.wholeRow && proven ? proven.finding : before?.[0]?.sourceSpanId;
    const original = id ? originalSources.get(id) : undefined;
    if (!placement || !id || before?.length !== 1 || after?.length !== 1 || after[0]!.sourceSpanId !== id
      || before[0]!.sourceRole === 'duplicate_source' || before[0]!.duplicateBasis != null
      || original?.role !== 'finding' || original.clarity !== 'clear' || original.pageSourceSpanId !== pageId
      || /[\r\n]/u.test(original.quote) || canonical(original.quote) !== canonical(placement.row)) continue;
    // 完整原行必须已出现在同一行段的真实结果摘录中，不能只靠表格回包或值相似确定裁段。
    bandFindings.set(id, stableHash(compactName(placement.rowLabel)));
    const proof = headings.get(candidate.localKey);
    const row = candidate.sourceBinding?.structuredSlot?.rowEvidence;
    if (proof && proof.findingKey === id && proof.label === placement.rowLabel && previous
      && proof.candidateHash === stableHash(previous) && row?.length === 1 && row[0]!.quote === proof.label) {
      candidate.sourceBinding!.headingEvidence = [row[0]!];
    }
  }
  return { ...repair, sourceKeys, bandFindings };
}
