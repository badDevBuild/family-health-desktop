import { z } from 'zod';
import { directOriginalReadingResultSchema, observationSourceBindingSchema, observationStructuredSlotEvidence,
  type DirectOriginalReadingResult, type DirectOriginalSourceExcerpt, type ObservationCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag, numericValueConsistent,
  parseDirectOriginalPrintedNumber, stableHash } from '@core';

type Slot = NonNullable<NonNullable<ObservationCandidate['sourceBinding']>['structuredSlot']>;
const axisKind = observationSourceBindingSchema.shape.structuredSlot.unwrap().shape.axes.element.shape.kind;
const key = z.string().min(1).max(120);
const literal = z.string().trim().min(1).max(1024);
// 制表符也表示空列，首末格必须保留。
const tableReplySchema = z.object({
  tables: z.array(z.object({ id: key, text: z.string().min(1).max(16_384) }).strict()).max(24),
  bindings: z.array(z.object({ candidateId: key, tableId: key, row: z.string().min(1).max(1024),
    rowLabel: literal, columnLabel: literal, result: literal,
    axes: z.array(z.object({ kind: axisKind, label: literal }).strict()).max(6)
  }).strict()).max(256)
}).strict();
type TableReply = z.infer<typeof tableReplySchema>;

export function decodeDirectOriginalTableRepair(output: unknown): TableReply | undefined {
  const decoded = tableReplySchema.safeParse(output);
  if (!decoded.success || decoded.data.tables.some(table => !table.text.trim())
    || decoded.data.bindings.some(binding => !binding.row.trim())) return;
  return decoded.data;
}

type RepairRequest = {
  pageId: string;
  targets: Array<{ candidate: ObservationCandidate; findings: string[]; missingSlot?: true }>;
};

export function prepareDirectOriginalTableRepair(reading: DirectOriginalReadingResult,
  pageId: string, candidateKeys: ReadonlySet<string>, missingSlotKeys?: ReadonlySet<string>): RepairRequest {
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const targets = reading.extraction.candidates.flatMap(candidate => {
    const binding = candidate.sourceBinding;
    const missingSlot = !binding?.structuredSlot && missingSlotKeys?.has(candidate.localKey);
    if (!candidateKeys.has(candidate.localKey) || !binding || binding.structuredSlot?.kind !== 'table_cell' && !missingSlot
      || candidate.value.kind === 'unknown') return [];
    const refs = binding.findingEvidence.filter(ref => ref.sourceRole !== 'duplicate_source');
    if (!refs.length) return [];
    const findings = refs.map(ref => {
      const source = sources.get(ref.sourceSpanId);
      if (source?.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'finding') return null;
      const quote = ref.quote ?? source.quote;
      return canonical(quote) && canonical(source.quote).includes(canonical(quote)) ? quote : null;
    });
    return findings.every((finding): finding is string => finding !== null)
      ? [{ candidate, findings, ...(missingSlot ? { missingSlot: true as const } : {}) }] : [];
  });
  return { pageId, targets };
}

export function buildDirectOriginalTableRepairTurn(request: RepairRequest, originalSha256: string) {
  const targets = request.targets.map(({ candidate, findings }) => ({
    id: candidate.localKey, name: candidate.originalName, value: candidate.value.rawText, unit: candidate.unitRaw, findings,
    axes: candidate.sourceBinding?.structuredSlot?.axes.map(axis => axis.kind) ?? []
  }));
  return {
    prompt: `# DIRECT_ORIGINAL_P03

只补这一页的表格出处。先读原图，再把每个待核编号对应到真实的一行一列。
tables 每项给 id 和 text。同一张表共用一项 text。逐字抄录列标题、完整结果行及两者之间的文字，保留换行和原顺序。列间用制表符，空栏保留空格位，不添加原图没有的列名或文字。
bindings 每项给 candidateId、tableId、row（表内完整的一行）、rowLabel（本行的实际项目标签）、columnLabel（该结果所在列的真实标题）、result（该单元格及必要单位的原文）和 axes。findings是已记录的原词。如果它的列顺序不同，仍按原图顺序逐字抄录。每个原有轴给 kind 和实际行内标签 label，无轴返回空数组。只认出同字的数值、看不清真实列标题或拿不准位置时省略该 candidateId。
只输出 tables 和 bindings。只补引用，不重写结果、单位、日期、报告清单或其他项目。

TABLE_REPAIR_REQUEST=${JSON.stringify({ originalSha256, pageId: request.pageId, targets })}`,
    outputSchema: z.toJSONSchema(tableReplySchema, { target: 'draft-7' })
  };
}

function canonical(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

function uniqueLocation(source: string, quote: string): number {
  const index = quote ? source.indexOf(quote) : -1;
  return index >= 0 && source.indexOf(quote, index + 1) < 0 ? index : -1;
}

function uniqueLiteral(source: string, quote: string): boolean {
  return uniqueLocation(source, quote) >= 0 && hasUniqueDirectOriginalReference(source, quote);
}

const nameColumn = /^(?:(?:检测|检查|检验)?(?:项目|指标)(?:名称)?|名称|test|item|name)$/iu;
const resultColumn = /^(?:(?:检测|检查|检验|测定)?结果(?:值)?|result(?: value)?)$/iu;
const unitColumn = /^(?:单位|unit)$/iu;
const referenceColumn = /^(?:参考范围|参考区间|参考值|reference range)$/iu;
const methodColumn = /^(?:(?:检测|检验)?方法|method)(?:\s*\([^()]*\))?$/iu;
const flagColumn = /^(?:提示|异常标志|标志|标记|flag)$/iu;

/** 核对完整表头、同行各字段及独立的数值与单位。 */
function verifiedNumericTableCells(candidate: ObservationCandidate, table: string, rowStart: number, row: string,
  { rowLabel, columnLabel, result, axes }: TableReply['bindings'][number], findingQuotes: readonly string[]) {
  const { value, unitRaw } = candidate;
  if (value.kind !== 'numeric' || !unitRaw || !parseDirectOriginalPrintedNumber(value.rawText) || !numericValueConsistent(candidate)
    || !resultColumn.test(canonical(columnLabel))) return;
  const valueText = canonical(value.rawText);
  const unit = canonical(unitRaw);
  const supplied = canonical(result);
  const headers = table.slice(0, rowStart).split(/\r?\n/u).map(line => line.split('\t').map(canonical))
    .filter(line => line.includes(canonical(columnLabel)));
  const [header] = headers;
  const cells = row.split('\t').map(cell => cell.trim());
  if (headers.length !== 1 || !header || header.length !== cells.length
    || !header.every(Boolean) || new Set(header).size !== header.length) return;
  const indices = (pattern: RegExp) => header.flatMap((label, index) => pattern.test(label) ? [index] : []);
  const names = indices(nameColumn);
  const units = indices(unitColumn);
  const ranges = indices(referenceColumn);
  const methods = indices(methodColumn);
  const flags = indices(flagColumn);
  const resultIndex = header.indexOf(canonical(columnLabel));
  const literal = cells[resultIndex]!;
  // 同格印刷单位时，需要另一份同页摘录逐字覆盖整行，包括独立的参考栏。
  const inlineUnit = units.length === 0 && [`${valueText} (${unit})`, `${valueText}(${unit})`].includes(supplied)
    && canonical(literal) === supplied && findingQuotes.length === 1 && canonical(findingQuotes[0]!) === canonical(row)
    && numericValueConsistent({ ...candidate, value: { ...value, rawText: literal } });
  if (!inlineUnit && ![valueText, valueText + ' ' + unit, valueText + unit].includes(supplied)) return;
  const sameField = (columns: number[], expected: string | null) => columns.length <= 1
    && canonical(cells[columns[0] ?? -1] ?? '') === canonical(expected ?? '');
  const printedFlag = canonical(cells[flags[0] ?? -1] ?? '');
  const flag = normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag);
  const sameFlag = flags.length <= 1 && (printedFlag
    ? normalizedDirectOriginalAbnormalFlag(printedFlag) === flag && flag != null
    : flag === null || flag === 'unknown');
  const printedRange = ranges.length === 1 ? cells[ranges[0]!] : undefined;
  const wrappedRange = inlineUnit && candidate.referenceRangeRaw && printedRange
    && canonical(printedRange) === `(${canonical(candidate.referenceRangeRaw)})` ? printedRange : undefined;
  const resultAndUnit = inlineUnit ? uniqueLiteral(literal, value.rawText) && uniqueLiteral(literal, unitRaw)
    : units.length === 1 && sameField(units, unitRaw) && canonical(literal) === valueText && uniqueLiteral(row, cells[units[0]!]!);
  if (names.length !== 1 || indices(resultColumn).length !== 1 || !resultAndUnit
    || canonical(cells[names[0]!]!) !== canonical(rowLabel) || canonical(rowLabel) !== canonical(candidate.originalName)
    || (!wrappedRange && !sameField(ranges, candidate.referenceRangeRaw)) || !sameField(methods, candidate.method) || !sameFlag
    || !uniqueLiteral(row, literal)
    || axes.some(axis => axis.kind === 'unit' && canonical(axis.label) !== unit
      || axis.kind === 'method' && canonical(axis.label) !== canonical(candidate.method ?? ''))) return;
  const sameNameRows = table.split(/\r?\n/u).filter(line => {
    const values = line.split('\t');
    return values.length === header.length && canonical(values[names[0]!]!) === canonical(rowLabel);
  });
  if (sameNameRows.length !== 1) return;
  return { literal: inlineUnit ? value.rawText : literal, columns: header, cells, rangeColumn: ranges[0], wrappedRange };
}

function tabularResult(row: string, table: string, start: number, rowLabel: string, columnLabel: string,
  result: string, candidate: ObservationCandidate): boolean {
  const header = table.slice(0, start).split(/\r?\n/u).find(line => line.split('\t').some(cell => cell.trim() === columnLabel));
  const columns = header?.split('\t');
  if (!columns || columns.length < 2) return false;
  const cells = row.split('\t').map(canonical);
  const index = columns.findIndex(cell => cell.trim() === columnLabel);
  const nameColumns = columns.flatMap((cell, column) => nameColumn.test(canonical(cell)) ? [column] : []);
  const unit = columns.findIndex(cell => unitColumn.test(canonical(cell)));
  const range = columns.findIndex(cell => referenceColumn.test(canonical(cell)));
  const method = columns.findIndex(cell => methodColumn.test(canonical(cell)));
  const matches = (cells: string[]) => {
    const sameField = (index: number, expected: string | null) => expected === null || index >= 0 && cells[index] === canonical(expected);
    return (cells[0] === canonical(rowLabel) || nameColumns.length === 1 && cells[nameColumns[0]!] === canonical(rowLabel))
      && sameField(range, candidate.referenceRangeRaw) && sameField(method, candidate.method)
      && (unit < 0 || sameField(unit, candidate.unitRaw))
      && (cells[index] === canonical(result) || unit > 0 && unit === index + 1
        && cells[unit] === canonical(candidate.unitRaw ?? '')
        && canonical(result) === canonical(cells[index] + ' ' + cells[unit]));
  };
  if (cells.length === columns.length) return matches(cells);
  // 文本模型有时压掉空的提示列。仅在无异常标志，且数值、单位、范围、方法独立校对时还原这一处空列。
  const flag = columns.findIndex(cell => ['提示', '异常标志', 'flag'].includes(canonical(cell).toLowerCase()));
  return cells.length + 1 === columns.length && flag > 0 && flag < index && candidate.reportedAbnormalFlag === null
    && index > 0 && unit === index + 1
    && cells[unit - 1] === canonical(candidate.unitRaw ?? '') && candidate.unitRaw !== null
    && candidate.referenceRangeRaw !== null && candidate.method !== null
    && matches([...cells.slice(0, flag), '', ...cells.slice(flag)]);
}

type FindingRebind = { previous: string; rowKey: string; result: string };
type TableAnchor = { slot: Slot; rowText: string; headings: ObservationCandidate['evidence']; rebind?: FindingRebind;
  retainPriorEvidence: boolean; verifiedCells?: NonNullable<ReturnType<typeof verifiedNumericTableCells>> };

function exactReorderedRow(candidate: ObservationCandidate, source: DirectOriginalSourceExcerpt | undefined, row: string,
  rowLabel: string, pageId: string, findings: readonly string[], nativePageText: string | undefined): source is DirectOriginalSourceExcerpt {
  const component = candidate.sourceBinding?.structuredSlot?.component;
  const componentRef = component?.evidence[0];
  if (!source || candidate.sourceBinding?.findingEvidence.length !== 1 || findings.length !== 1
    || candidate.sourceBinding.findingEvidence[0]!.quote !== null || findings[0] !== source.quote
    || !hasUniqueDirectOriginalReference(rowLabel, candidate.originalName)
    || component && (component.evidence.length !== 1 || !componentRef || componentRef.sourceRole === 'duplicate_source'
      || !((componentRef.sourceSpanId === source.localKey && componentRef.quote === null)
        || (componentRef.sourceSpanId === pageId && componentRef.quote === candidate.value.rawText)))) return false;
  const words = (text: string) => canonical(text).split(' ').sort();
  const old = words(source.quote);
  const next = words(row);
  // 只有名称、结果列及全部原词（包括限定词、参考范围和方法）都吻合，才修复列顺序。
  if (old.length === next.length && old.every((word, index) => word === next[index])) return true;
  // 初读也可能只摘录项目和结果。补齐整行时，所有新增文字及较窄摘录都必须有同一唯一原生文字行的证明。
  const remaining = [...next];
  for (const word of old) {
    const index = remaining.indexOf(word);
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  const nativeRows = nativePageText?.split(/\r?\n/u).filter(line => hasUniqueDirectOriginalReference(line, rowLabel));
  return nativeRows?.length === 1 && words(nativeRows[0]!).join(' ') === next.join(' ');
}

function tableSlot(input: { candidate: ObservationCandidate; slot: Slot | undefined; table: string; pageId: string; findingQuotes: readonly string[];
  choice: TableReply['bindings'][number]; replaceableFinding?: DirectOriginalSourceExcerpt; primarySource?: DirectOriginalSourceExcerpt;
  nativePageText?: string; sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>;
  addExcerpt: (text: string, role: 'context' | 'finding' | 'heading') => string }): TableAnchor | null {
  const { candidate, slot, table, pageId, findingQuotes, choice, replaceableFinding, primarySource, nativePageText, sources, addExcerpt } = input;
  const { row, rowLabel, columnLabel, axes } = choice;
  // 要求模型逐字指出完整行。原件的缩进只用于定位，不写进字段值。
  const lines = [...table.matchAll(/[^\r\n]+/gu)];
  const matches = lines.filter(line => canonical(line[0]) === canonical(row));
  if (matches.length !== 1 || !uniqueLiteral(table, columnLabel)) return null;
  const line = matches[0]!;
  const entireRow = line[0];
  const start = line.index!;
  const before = table.slice(0, start);
  const verifiedCells = verifiedNumericTableCells(candidate, table, start, entireRow, choice, findingQuotes);
  const result = verifiedCells?.literal ?? choice.result;
  const resultText = canonical(result);
  const valueText = canonical(candidate.value.rawText ?? '');
  const valueWithUnit = [canonical(`${valueText} ${candidate.unitRaw ?? ''}`), canonical(`${valueText}${candidate.unitRaw ?? ''}`)];
  const rowLabelEnd = entireRow.indexOf(rowLabel) + rowLabel.length;
  const hasColumns = entireRow.includes('\t');
  const cellProven = hasColumns && (Boolean(verifiedCells) || tabularResult(entireRow, table, start, rowLabel, columnLabel, result, candidate));
  const resultStart = uniqueLocation(entireRow, result);
  const sameFinding = findingQuotes.every(quote => hasUniqueDirectOriginalReference(entireRow, quote)
    && (hasUniqueDirectOriginalReference(quote, result) || hasUniqueDirectOriginalReference(result, quote)));
  const reordered = !sameFinding && cellProven && exactReorderedRow(candidate, replaceableFinding, entireRow, rowLabel,
    pageId, findingQuotes, nativePageText);
  if (uniqueLocation(before, columnLabel) < 0 || !uniqueLiteral(entireRow, rowLabel)
    || !hasUniqueDirectOriginalReference(entireRow, result) || !valueText || (resultText !== valueText && !valueWithUnit.includes(resultText))
    || (hasColumns ? !cellProven : resultStart < rowLabelEnd)
    || !cellProven && candidate.value.kind === 'numeric' && /^\d/u.test(resultText)
      && /[<>≤≥=≠±]\s*$/u.test(entireRow.slice(rowLabelEnd, resultStart).normalize('NFKC'))
    || !sameFinding && !reordered) return null;
  const binding = candidate.sourceBinding!;
  const [primaryFinding, ...otherFindings] = binding.findingEvidence.filter(ref => ref.sourceRole !== 'duplicate_source');
  const wholeComponent = slot?.component?.kind === 'quantitative' && slot.component.evidence.length === 1
    && slot.component.evidence[0]!.sourceSpanId === primaryFinding?.sourceSpanId
    && slot.component.evidence[0]!.quote === null && slot.component.evidence[0]!.sourceRole !== 'duplicate_source'
    && primaryFinding?.quote === null && canonical(findingQuotes[0] ?? '') === canonical(entireRow);
  // 只有结果列已证明、原结果在同一条主引文中唯一存在时才收窄整行或建立新分量。
  const exactComponent = cellProven && candidate.value.kind === 'numeric' && primaryFinding && !otherFindings.length
    && hasUniqueDirectOriginalReference(findingQuotes[0] ?? '', candidate.value.rawText)
    && (!slot || wholeComponent) ? { ...primaryFinding, quote: candidate.value.rawText } : undefined;
  if (!slot && (!exactComponent || !sameFinding || !primarySource
    || !hasUniqueDirectOriginalReference(primarySource.quote, rowLabel))) return null;
  const originalAxes = slot?.axes ?? [];
  const oldAxes = new Set(originalAxes.map(axis => axis.kind));
  if (oldAxes.size !== originalAxes.length || axes.length !== oldAxes.size || new Set(axes.map(axis => axis.kind)).size !== axes.length
    || axes.some(axis => !oldAxes.has(axis.kind) || !uniqueLiteral(entireRow, axis.label))) return null;
  const frame = table.trim();
  const removedPrefix = table.length - table.trimStart().length;
  const frameStart = Math.max(0, start - removedPrefix);
  const frameEnd = Math.min(frame.length, start + entireRow.length - removedPrefix);
  const frameKey = addExcerpt(frame, 'context');
  const rowKey = addExcerpt(entireRow.trim(), reordered ? 'finding' : 'context');
  const rebind = reordered ? { previous: replaceableFinding!.localKey, rowKey, result } : undefined;
  const component = exactComponent ? { kind: 'quantitative' as const, evidence: [exactComponent] }
    : !slot?.component ? null : { ...slot.component, evidence: rebind ? [{ sourceSpanId: rowKey, quote: result }]
    : slot.component.evidence.map(ref => {
      if (ref.sourceSpanId !== pageId || ref.sourceRole === 'duplicate_source' || !ref.quote
        || !hasUniqueDirectOriginalReference(entireRow, ref.quote)) return ref;
      const binding = candidate.sourceBinding!.findingEvidence.filter(finding => finding.sourceRole !== 'duplicate_source');
      const matches = findingQuotes.flatMap((quote, index) => hasUniqueDirectOriginalReference(quote, ref.quote!) ? [binding[index]!] : []);
      return matches.length === 1 ? { ...ref, sourceSpanId: matches[0]!.sourceSpanId } : ref;
    }) };
  const rowEvidence = { sourceSpanId: rowKey, quote: rowLabel };
  const headings = binding.headingEvidence.map(ref => {
    if (ref.sourceRole === 'duplicate_source') return ref;
    if (!slot && primarySource?.localKey === ref.sourceSpanId
      && canonical(ref.quote ?? primarySource.quote) === canonical(primarySource.quote)) {
      // 原引用覆盖整行时，用同一已核原行的项目标签作标题。
      return { ...ref, ...rowEvidence };
    }
    const source = sources.get(ref.sourceSpanId);
    const quote = ref.quote ?? source?.quote;
    if (verifiedCells && source?.role === 'finding' && source.pageSourceSpanId === pageId && source.clarity === 'clear'
      && ref.duplicateBasis == null && quote && canonical(quote) === canonical(verifiedCells.columns.join(' '))
      && uniqueLiteral(source.quote, quote)) {
      // 两轮都印证整行列头时，独立保存表头出处，避免把原来含表头的摘录整体当成标题。
      return { ...ref, sourceSpanId: addExcerpt(quote, 'heading') };
    }
    return ref.sourceSpanId === pageId && ref.quote && uniqueLiteral(table, ref.quote)
      && uniqueLiteral(before, ref.quote) ? { ...ref, sourceSpanId: addExcerpt(ref.quote, 'heading') } : ref;
  });
  return { rowText: entireRow, headings, ...(rebind ? { rebind } : {}), ...(verifiedCells ? { verifiedCells } : {}),
    retainPriorEvidence: verifiedCells !== undefined && canonical(result) !== canonical(choice.result)
      || candidate.value.kind === 'unknown' && candidate.value.reason === 'not_performed', slot: {
    version: 1, kind: 'table_cell', component,
    contextEvidence: [{ sourceSpanId: frameKey, quote: null }],
    rowEvidence: [rowEvidence],
    columnEvidence: [{ sourceSpanId: frameKey, quote: columnLabel }],
    rowPosition: { before: frame.slice(0, frameStart), row: frame.slice(frameStart, frameEnd), after: frame.slice(frameEnd) },
    axes: axes.map(axis => ({ kind: axis.kind, evidence: [{ sourceSpanId: rowKey, quote: axis.label }] }))
  } };
}

type InventoryRow = NonNullable<DirectOriginalReadingResult['pageReadings'][number]['resultInventory']>[number];
type RepairedRow = { anchor: TableAnchor; candidate: ObservationCandidate };
type InventoryCorrection = { findingId: string; oldFrameClarity: DirectOriginalSourceExcerpt['clarity'] };

function replaceableFinding(reading: DirectOriginalReadingResult, pageId: string,
  candidate: ObservationCandidate, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>): DirectOriginalSourceExcerpt | undefined {
  const id = candidate.sourceBinding?.findingEvidence[0]?.sourceSpanId;
  const excerpt = id ? sources.get(id) : undefined;
  if (!id || excerpt?.pageSourceSpanId !== pageId || excerpt.role !== 'finding' || excerpt.clarity !== 'clear') return undefined;
  const refs = reading.pageReadings.flatMap(page => (page.resultInventory ?? []).filter(item =>
    item.sourceSpanId === id || item.classification?.duplicateSourceSpanId === id
    || item.classification?.evidence.some(ref => ref.sourceSpanId === id)));
  if (refs.length !== 1 || refs[0]!.classification || refs[0]!.candidateKeys.length !== 1
    || refs[0]!.candidateKeys[0] !== candidate.localKey) return undefined;
  const hasRef = (items: ReadonlyArray<{ sourceSpanId: string }>) => items.some(ref => ref.sourceSpanId === id);
  const reportRefs = [reading.extraction.subject.evidence, ...Object.values(reading.extraction.reportMetadata ?? {}).flatMap(field =>
    (Array.isArray(field) ? field : [field]).flatMap(item => item && typeof item === 'object' && 'evidence' in item ? [item.evidence] : []))];
  if (reportRefs.some(hasRef) || reading.extraction.candidates.some(other => {
    const protectedRefs = [...(other.sourceBinding?.headingEvidence ?? []), ...(other.clinicalContext?.conditions ?? [])];
    return hasRef(other.localKey === candidate.localKey ? protectedRefs : [...protectedRefs, ...other.evidence,
      ...(other.sourceBinding?.findingEvidence ?? []), ...observationStructuredSlotEvidence(other)]);
  }) || candidate.evidence.some(ref => ref.sourceSpanId === id && (ref.quote !== null || ref.sourceRole === 'duplicate_source'))) return undefined;
  return excerpt;
}

function inventoryWithVerifiedRows(inventory: InventoryRow[], pageId: string,
  sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>,
  repairs: ReadonlyMap<string, RepairedRow>, corrections: ReadonlyMap<string, InventoryCorrection>): InventoryRow[] {
  const inventoryByCandidate = new Map<string, Set<string>>();
  for (const { sourceSpanId, classification, candidateKeys } of inventory) {
    const candidate = candidateKeys[0];
    if (!candidate || classification || candidateKeys.length !== 1) continue;
    const keys = inventoryByCandidate.get(candidate) ?? new Set<string>();
    keys.add(sourceSpanId);
    inventoryByCandidate.set(candidate, keys);
  }
  return inventory.flatMap(item => {
    const key = item.candidateKeys[0];
    const repair = key && repairs.get(key);
    if (item.classification || item.candidateKeys.length !== 1 || !repair) return [item];
    const { anchor, candidate } = repair;
    const source = sources.get(item.sourceSpanId);
    const binding = candidate.sourceBinding!;
    const correction = corrections.get(item.sourceSpanId);
    if (correction) return [{ ...item, sourceSpanId: correction.findingId }];
    const isHeading = binding.headingEvidence.some(ref => ref.sourceSpanId === item.sourceSpanId && ref.sourceRole !== 'duplicate_source');
    if (anchor.rebind?.previous === item.sourceSpanId) return [{ ...item, sourceSpanId: anchor.rebind.rowKey }];
    if (source?.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'heading' || !isHeading
      || !hasUniqueDirectOriginalReference(anchor.rowText, source.quote)) return [item];
    // 原结果已在盘点清单中，且与栏目标题逐字对应到同一行时，才移除误列为结果的标题项。
    return binding.findingEvidence.some(ref => {
      const finding = sources.get(ref.sourceSpanId);
      return ref.sourceRole !== 'duplicate_source' && inventoryByCandidate.get(candidate.localKey)?.has(ref.sourceSpanId)
        && finding?.pageSourceSpanId === pageId && finding.role === 'finding' && finding.clarity === 'clear'
        && (anchor.rebind?.previous === ref.sourceSpanId || hasUniqueDirectOriginalReference(anchor.rowText, ref.quote ?? finding.quote));
    }) ? [] : [item];
  });
}

/** 清单曾用同行表框时，逐格核对后再指向已有的准确结果。 */
function inventoryFrames(reading: DirectOriginalReadingResult, pageId: string, inventory: InventoryRow[],
  sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>, repairs: ReadonlyMap<string, RepairedRow>) {
  const corrections = new Map<string, InventoryCorrection>();
  const metadata = reading.extraction.reportMetadata;
  const reportFields = [metadata?.reportKind, metadata?.title, metadata?.organization, metadata?.campus, metadata?.department,
    metadata?.reportNumber, metadata?.encounterIdentifier, ...(metadata?.sampleIdentifiers ?? []),
    ...(metadata?.examItems ?? []), ...(metadata?.times ?? [])];
  const externalRefs = [...reading.extraction.subject.evidence, ...reportFields.flatMap(field => field?.evidence ?? [])];
  for (const { candidate, anchor } of repairs.values()) {
    const { verifiedCells } = anchor;
    const oldSlot = candidate.sourceBinding?.structuredSlot;
    const frame = oldSlot?.contextEvidence[0];
    const findingRefs = candidate.sourceBinding?.findingEvidence ?? [];
    const finding = findingRefs[0];
    if (!verifiedCells || anchor.rebind || oldSlot?.contextEvidence.length !== 1 || !frame || findingRefs.length !== 1
      || !finding || finding.sourceSpanId === frame.sourceSpanId || finding.sourceRole === 'duplicate_source'
      || finding.duplicateBasis != null || frame.sourceRole === 'duplicate_source' || frame.duplicateBasis != null) continue;
    const old = sources.get(frame.sourceSpanId);
    const target = sources.get(finding.sourceSpanId);
    if (old?.role !== 'finding' || target?.role !== 'finding' || old.pageSourceSpanId !== pageId || target.pageSourceSpanId !== pageId
      || old.clarity !== 'clear' || target.clarity !== 'clear'
      || canonical(finding.quote ?? target.quote) !== canonical(verifiedCells.literal)
      || !uniqueLiteral(target.quote, finding.quote ?? target.quote)) continue;
    const entries = inventory.filter(item => item.candidateKeys.includes(candidate.localKey)
      || item.sourceSpanId === old.localKey || item.sourceSpanId === target.localKey);
    if (entries.length !== 1 || entries[0]!.sourceSpanId !== old.localKey || entries[0]!.classification
      || entries[0]!.candidateKeys.length !== 1 || entries[0]!.candidateKeys[0] !== candidate.localKey
      || externalRefs.some(ref => ref.sourceSpanId === old.localKey)) continue;
    const usedElsewhere = reading.extraction.candidates.some(other => [
      ...other.evidence, ...(other.sourceBinding?.headingEvidence ?? []), ...(other.sourceBinding?.findingEvidence ?? []),
      ...(other.clinicalContext?.conditions ?? []),
      ...observationStructuredSlotEvidence(other).filter(ref => other.localKey !== candidate.localKey || ref !== frame)
    ].some(ref => ref.sourceSpanId === old.localKey));
    if (usedElsewhere) continue;
    const quote = frame.quote ?? old.quote;
    if (canonical(quote) !== canonical(old.quote) || !uniqueLiteral(old.quote, quote)) continue;
    const lines = quote.split(/\r?\n/u).map(canonical);
    if (lines.length > 2 || lines.length === 2 && lines[0] !== canonical(verifiedCells.columns.join(' '))) continue;
    const printedRow = lines.at(-1)!;
    if (printedRow === canonical(anchor.rowText)) {
      corrections.set(old.localKey, { findingId: target.localKey, oldFrameClarity: 'clear' });
      continue;
    }
    if (verifiedCells.rangeColumn === undefined || candidate.referenceRangeRaw == null) continue;
    const left = canonical(verifiedCells.cells.slice(0, verifiedCells.rangeColumn).join(' '));
    const right = canonical(verifiedCells.cells.slice(verifiedCells.rangeColumn + 1).join(' '));
    const prefix = left ? left + ' ' : '';
    const suffix = right ? ' ' + right : '';
    if (!printedRow.startsWith(prefix) || !printedRow.endsWith(suffix)) continue;
    const oldRange = printedRow.slice(prefix.length, printedRow.length - suffix.length);
    // 复核逐列确认的范围与冻结字段一致。旧表框的范围冲突只保留为不确定的上下文。
    if (/^[+-]?\d+(?:\.\d+)?\s*[-–—~至]\s*[+-]?\d+(?:\.\d+)?$/u.test(oldRange)) {
      corrections.set(old.localKey, { findingId: target.localKey, oldFrameClarity: 'uncertain' });
    }
  }
  return corrections;
}

const notPerformed = /^(?:未检|不检|未检查|未检测|未检验|未测|未做|未开展|未执行|not performed|not tested)$/iu;

/** 从已经复核成功的同一张表，确认原候选引用的未检原字及它所在的结果格。 */
function printedNoResult(candidate: ObservationCandidate, reviewedTables: ReadonlyMap<string, string>,
  sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>, pageId: string) {
  const slot = candidate.sourceBinding?.structuredSlot;
  const findings = candidate.sourceBinding?.findingEvidence;
  if (candidate.value.kind !== 'unknown' || candidate.value.reason !== 'original_blank' || candidate.value.rawText !== null
    || candidate.issues.length || slot?.kind !== 'table_cell' || slot.component || slot.axes.length
    || findings?.length !== 1 || slot.rowEvidence.length !== 1 || slot.columnEvidence.length !== 1) return;
  const refText = (ref: ObservationCandidate['evidence'][number], roles?: DirectOriginalSourceExcerpt['role'][]) => {
    const source = sources.get(ref.sourceSpanId);
    if (ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null || source?.pageSourceSpanId !== pageId
      || source.clarity !== 'clear' || roles && !roles.includes(source.role)) return;
    const text = ref.quote ?? source.quote;
    return hasUniqueDirectOriginalReference(source.quote, text) ? text : undefined;
  };
  const finding = refText(findings[0]!, ['finding', 'instruction']);
  const rowLabel = refText(slot.rowEvidence[0]!);
  const columnLabel = refText(slot.columnEvidence[0]!);
  if (!finding || !rowLabel || canonical(rowLabel) !== canonical(candidate.originalName)
    || !columnLabel || !resultColumn.test(canonical(columnLabel))) return;
  const matches = [...reviewedTables].flatMap(([tableId, text]) => {
    const [first, ...rows] = text.split(/\r?\n/u);
    const headers = first?.split('\t') ?? [];
    const names = headers.flatMap((h, index) => nameColumn.test(canonical(h)) ? [index] : []);
    const results = headers.flatMap((h, index) => resultColumn.test(canonical(h)) ? [index] : []);
    if (names.length !== 1 || results.length !== 1 || canonical(headers[results[0]!]!) !== canonical(columnLabel)) return [];
    return rows.flatMap(row => {
      const cells = row.split('\t');
      if (cells.length !== headers.length || canonical(cells[names[0]!]!) !== canonical(rowLabel)) return [];
      const result = cells[results[0]!]!.trim();
      return [{ tableId, row, result, rowLabel, columnLabel, candidateId: candidate.localKey, axes: [] }];
    });
  });
  const [choice] = matches;
  if (matches.length !== 1 || !choice || !notPerformed.test(canonical(choice.result)) || !uniqueLiteral(choice.row, choice.result)) return;
  const value = { kind: 'unknown' as const, rawText: choice.result, reason: 'not_performed' };
  if (canonical(choice.result) === canonical(finding)) return { candidate: { ...candidate, value }, choice, finding };
  // 初读也可能把项目名当空栏出处。旧同一行和新结果格都明确写未做时，改用其真实原句。
  const context = slot.contextEvidence[0];
  const originalRow = context && refText(context, ['finding', 'instruction']);
  if (canonical(finding) !== canonical(rowLabel) || slot.contextEvidence.length !== 1 || !originalRow
    || canonical(originalRow) !== canonical(choice.row) || !uniqueLiteral(originalRow, choice.result)) return;
  const resultRef = { ...context, quote: choice.result };
  return { candidate: { ...candidate, value, evidence: [...candidate.evidence, resultRef],
    sourceBinding: { ...candidate.sourceBinding!, findingEvidence: [resultRef] } }, choice, finding: choice.result };
}

/** 只将模型确认的原文位置绑定到冻结候选。缺项或歧义保留原问题，正式接纳仍用同一校验。 */
export function applyDirectOriginalTableRepair(reading: DirectOriginalReadingResult, request: RepairRequest,
  response: TableReply, nativePageText?: string): { reading: DirectOriginalReadingResult; candidateKeys: string[] } | null {
  const tables = new Map(response.tables.map(({ id, text }) => [id, text]));
  const targets = new Map(request.targets.map(target => [target.candidate.localKey, target]));
  if (tables.size !== response.tables.length || new Set(response.bindings.map(binding => binding.candidateId)).size !== response.bindings.length
    || response.bindings.some(binding => !targets.has(binding.candidateId) || !tables.has(binding.tableId))) return null;
  const additions = new Map<string, DirectOriginalSourceExcerpt>();
  const addExcerpt = (text: string, role: 'context' | 'finding' | 'heading') => {
    const localKey = `p03_table_${stableHash([request.pageId, role, text]).slice(0, 32)}`;
    additions.set(localKey, { localKey, pageSourceSpanId: request.pageId, role, clarity: 'clear', quote: text });
    return localKey;
  };
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const replacements = new Map<string, RepairedRow>();
  for (const choice of response.bindings) {
    const target = targets.get(choice.candidateId)!;
    const priorSlot = target.candidate.sourceBinding?.structuredSlot;
    if (!priorSlot && !target.missingSlot) continue;
    const finding = replaceableFinding(reading, request.pageId, target.candidate, sources);
    const ref = target.missingSlot ? target.candidate.sourceBinding?.findingEvidence[0] : undefined;
    const primarySource = ref ? sources.get(ref.sourceSpanId) : undefined;
    const slot = tableSlot({ candidate: target.candidate, slot: priorSlot, table: tables.get(choice.tableId)!, pageId: request.pageId,
      findingQuotes: target.findings, choice, ...(finding ? { replaceableFinding: finding } : {}), ...(primarySource ? { primarySource } : {}),
      ...(nativePageText ? { nativePageText } : {}), sources, addExcerpt });
    if (slot) replacements.set(choice.candidateId, { anchor: slot, candidate: target.candidate });
  }
  if (!replacements.size) return null;
  const reviewedTables = new Map(response.bindings.flatMap(choice => replacements.has(choice.candidateId)
    ? [[choice.tableId, tables.get(choice.tableId)!] as const] : []));
  for (const original of reading.extraction.candidates) {
    if (replacements.has(original.localKey)) continue;
    const recovered = printedNoResult(original, reviewedTables, sources, request.pageId);
    if (!recovered) continue;
    const { candidate, choice, finding } = recovered;
    const slot = candidate.sourceBinding!.structuredSlot!;
    const anchor = tableSlot({ candidate, slot, table: reviewedTables.get(choice.tableId)!, pageId: request.pageId,
      findingQuotes: [finding], choice, sources, addExcerpt });
    if (anchor) replacements.set(candidate.localKey, { anchor, candidate });
  }
  const page = reading.pageReadings.find(page => page.sourceSpanId === request.pageId);
  const corrections = page?.status === 'read' && page.resultInventory
    ? inventoryFrames(reading, request.pageId, page.resultInventory, sources, replacements) : new Map<string, InventoryCorrection>();
  const inventory = page?.resultInventory && inventoryWithVerifiedRows(page.resultInventory, request.pageId, sources, replacements, corrections);
  const metadata = reading.extraction.reportMetadata;
  const examItems = page?.status === 'read' && metadata?.examItems.map(item => {
    const [prior] = item.evidence;
    const heading = prior && sources.get(prior.sourceSpanId);
    if (item.evidence.length !== 1 || !prior?.quote || prior.sourceRole === 'duplicate_source' || prior.duplicateBasis != null
      || heading?.role !== 'heading' || heading.clarity !== 'clear' || heading.pageSourceSpanId !== request.pageId
      || !nameColumn.test(canonical(heading.quote)) || canonical(prior.quote) !== canonical(item.value)
      || hasUniqueDirectOriginalReference(heading.quote, prior.quote)) return item;
    const matches = reading.extraction.candidates.filter(candidate => canonical(candidate.originalName) === canonical(item.value));
    const [candidate] = matches;
    const row = candidate && replacements.get(candidate.localKey)?.anchor;
    const actual = row?.slot.rowEvidence[0];
    // 原引用误指列标题时，只有唯一同名的已复核结果行能提供该辅助项目的原字。
    if (matches.length !== 1 || !candidate || !actual?.quote || canonical(actual.quote) !== canonical(item.value)
      || !candidate.sourceBinding?.headingEvidence.some(ref =>
        ref.sourceSpanId === heading.localKey && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null)) return item;
    return { ...item, evidence: [{ ...prior, sourceSpanId: actual.sourceSpanId, quote: actual.quote }] };
  });
  const superseded = new Set([...replacements.values()].flatMap(({ anchor }) => anchor.rebind ? [anchor.rebind.previous] : []));
  const parsed = directOriginalReadingResultSchema.safeParse({ ...reading,
    pageReadings: reading.pageReadings.map(item => item === page && inventory ? { ...item, resultInventory: inventory } : item),
    sourceExcerpts: [...reading.sourceExcerpts.filter(excerpt => !superseded.has(excerpt.localKey)).map(excerpt => {
      const corrected = corrections.get(excerpt.localKey);
      return corrected ? { ...excerpt, role: 'context' as const, clarity: corrected.oldFrameClarity } : excerpt;
    }), ...additions.values()],
    extraction: { ...reading.extraction, ...(examItems && metadata ? { reportMetadata: { ...metadata, examItems } } : {}),
      candidates: reading.extraction.candidates.map(candidate => {
      const repair = replacements.get(candidate.localKey);
      if (!repair) return candidate;
      const { slot, rebind, headings } = repair.anchor;
      const refresh = (refs: ObservationCandidate['evidence']) => refs.map(ref => rebind?.previous === ref.sourceSpanId
        ? { ...ref, sourceSpanId: rebind.rowKey, quote: rebind.result } : ref);
      const binding = repair.candidate.sourceBinding!;
      const evidence = refresh(repair.candidate.evidence);
      const currentFrame = additions.get(slot.contextEvidence[0]!.sourceSpanId)?.quote;
      const priorFrame = candidate.sourceBinding?.structuredSlot?.contextEvidence[0]?.sourceSpanId;
      const preserveEvidence = repair.anchor.retainPriorEvidence || priorFrame !== undefined && corrections.has(priorFrame);
      // 新表框替换定位引用后，用同一真实行或已复核完整表框确认的旧原句仍属于原结果。
      for (const ref of preserveEvidence ? observationStructuredSlotEvidence(candidate) : []) {
        const source = sources.get(ref.sourceSpanId);
        if (source?.role !== 'finding' || source.clarity !== 'clear' || source.pageSourceSpanId !== request.pageId
          || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null || superseded.has(ref.sourceSpanId)
          || corrections.has(ref.sourceSpanId)
          || evidence.some(item => item.sourceSpanId === ref.sourceSpanId)) continue;
        const quoted = ref.quote ?? source.quote;
        if (hasUniqueDirectOriginalReference(source.quote, quoted) && (currentFrame && canonical(quoted) === canonical(currentFrame)
          || hasUniqueDirectOriginalReference(repair.anchor.rowText, source.quote) && hasUniqueDirectOriginalReference(repair.anchor.rowText, quoted))) {
          evidence.push(ref);
        }
      }
      return { ...candidate, value: repair.candidate.value, referenceRangeRaw: repair.anchor.verifiedCells?.wrappedRange ?? candidate.referenceRangeRaw,
        evidence, sourceBinding: { ...binding, structuredSlot: slot,
        headingEvidence: headings, findingEvidence: refresh(binding.findingEvidence) } };
    }) } });
  return parsed.success ? { reading: parsed.data, candidateKeys: [...replacements.keys()] } : null;
}
