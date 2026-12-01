import { observationStructuredSlotEvidence, type DirectOriginalReadingRepair, type DirectOriginalReadingResult,
  type ObservationCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, numericValueConsistent, parseDirectOriginalPrintedNumber, stableHash } from '@core';

type EvidenceRef = ObservationCandidate['evidence'][number];
const line = (value: string) => value.trim().replace(/[ \t]+/gu, ' ');
const compactName = (value: string) => value.normalize('NFKC').replace(/\s/gu, '').toUpperCase();
const clinicalFields = ({ evidence: _evidence, sourceBinding: _binding, clinicalContext: _context,
  ...fields }: ObservationCandidate) => stableHash(fields);
const resultLabelPattern = '(?:(?:检测|检查|检验|测定)?结果(?:值)?|result(?: value)?)';
const resultLabel = new RegExp('^' + resultLabelPattern + '$', 'iu');
const tableHeading = new RegExp([
  '^(?:(?:英文简称|项目简称|英文缩写|检验简称|简称|缩写|abbr|code|abbreviation) )?',
  '(?:(?:检测|检查|检验)?项目(?:名称)?|名称|test|item|name) ',
  '(?:(?:互认标识|互认标志) )?',
  resultLabelPattern + ' ',
  '(?:(?:提示|异常(?:提示|标志)?|标志|flag) )?',
  '(?:单位|unit) (?:参考(?:范围|区间|值)|reference(?: range| interval)?) ',
  '(?:(?:检测|检验)?方法|method)$'
].join(''), 'iu');

function refersTo(ref: EvidenceRef | undefined, source: string, quote: string | null): boolean {
  return ref?.sourceSpanId === source && ref.quote === quote
    && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null;
}

function repeatsOneTableRow(context: string, heading: string, row: string): boolean {
  const prefix = line(heading) + ' ';
  const text = line(context.replace(/\r?\n/gu, ' '));
  if (!text.startsWith(prefix)) return false;
  // 初读的表框可能改了行首英文简称的大小写。行摘录和复核字段仍要逐字一致。
  const foldLeadingCode = (value: string) => value.replace(/^[A-Za-z][A-Za-z0-9_./-]* /u, code => code.toUpperCase());
  return foldLeadingCode(text.slice(prefix.length)) === foldLeadingCode(line(row));
}

/** 已复核的完整数值行误拆进条件引用时，只消除逐字重复的行内容。实际结果仍走原接纳门禁。 */
export function removeReviewedRowConditionEchoes(reading: DirectOriginalReadingResult, repair: DirectOriginalReadingRepair,
  allowedPages: readonly string[]): DirectOriginalReadingRepair {
  const [pageId] = allowedPages;
  if (!pageId || allowedPages.length !== 1 || reading.documentId !== repair.documentId || reading.pageReadings.length !== 1
    || reading.pageReadings[0]?.sourceSpanId !== pageId || reading.pageReadings[0].status !== 'read'
    || repair.results.some(result => result.replacement?.nodeType === 'page')) return repair;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const candidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const sourceUpdates = new Map(repair.results.flatMap(result =>
    result.replacement?.nodeType === 'excerpt' ? [[result.targetId, result.replacement.value] as const] : []));
  const unchangedExcerpt = (source: DirectOriginalReadingResult['sourceExcerpts'][number]) =>
    !sourceUpdates.has(source.localKey) || stableHash(sourceUpdates.get(source.localKey)) === stableHash(source);
  const checkedRow = (result: DirectOriginalReadingRepair['results'][number]) => {
    if (result.action !== 'replace' || result.replacement?.nodeType !== 'candidate') return;
    const candidate = result.replacement.value;
    const prior = candidates.get(result.targetId);
    const context = candidate.clinicalContext;
    const echo = context?.conditions[0];
    const before = prior?.sourceBinding;
    const after = candidate.sourceBinding;
    const slot = before?.structuredSlot;
    const finding = before?.findingEvidence[0];
    const row = finding && sources.get(finding.sourceSpanId);
    if (!prior || !row || row.role !== 'finding' || row.clarity !== 'clear' || row.pageSourceSpanId !== pageId
      || !unchangedExcerpt(row)
      || context?.status !== 'complete' || context.conditions.length !== 1 || !echo
      || echo.sourceSpanId !== candidate.originalName || sources.has(echo.sourceSpanId) || echo.sourceSpanId === pageId
      || candidates.has(echo.sourceSpanId) || echo.sourceSpanId === 'subject' || echo.sourceSpanId === 'metadata'
      || prior.clinicalContext != null || candidate.issues.length || candidate.reportedAbnormalFlag !== null
      || candidate.value.kind !== 'numeric' || candidate.localKey !== result.targetId
      || !parseDirectOriginalPrintedNumber(candidate.value.rawText) || !numericValueConsistent(candidate)
      || !candidate.unitRaw || !candidate.referenceRangeRaw || !candidate.method
      || clinicalFields(candidate) !== clinicalFields(prior)
      || !before || slot?.kind !== 'table_cell' || slot.axes.length || slot.component || slot.rowPosition || slot.columnPosition
      || slot.rowEvidence.length !== 1 || before.headingEvidence.length !== 1 || before.findingEvidence.length !== 1
      || !after || after.structuredSlot || after.headingEvidence.length || after.findingEvidence.length !== 1
      || prior.evidence.length !== 1 || candidate.evidence.length !== 1
      || !refersTo(slot.rowEvidence[0], row.localKey, row.quote)
      || ![finding, after.findingEvidence[0], prior.evidence[0], candidate.evidence[0]].every(ref =>
        refersTo(ref, row.localKey, row.quote) || refersTo(ref, row.localKey, null))) return;
    const column = slot.columnEvidence[0];
    const heading = column && sources.get(column.sourceSpanId);
    const columnLabel = column?.quote;
    const table = slot.contextEvidence[0];
    if (slot.columnEvidence.length !== 1 || slot.contextEvidence.length !== 1 || !heading || heading.role !== 'heading'
      || heading.clarity !== 'clear' || heading.pageSourceSpanId !== pageId || !columnLabel || !table?.quote
      || !refersTo(column, heading.localKey, columnLabel) || !resultLabel.test(line(columnLabel))
      || !hasUniqueDirectOriginalReference(heading.quote, columnLabel) || !tableHeading.test(line(heading.quote))
      || !refersTo(before.headingEvidence[0], heading.localKey, heading.quote)
      || !refersTo(table, heading.localKey, table.quote)
      || !unchangedExcerpt(heading)) return;
    const tail = [candidate.value.rawText, candidate.unitRaw, candidate.referenceRangeRaw, candidate.method].join(' ');
    const label = compactName(candidate.originalName);
    if (!label || [row.quote, echo.quote, tail].some(value => /[\r\n]/u.test(value))
      || (line(echo.quote) !== line(tail) && line(echo.quote) !== candidate.value.rawText)
      || line(row.quote) !== line(candidate.originalName + ' ' + tail)
      || !hasUniqueDirectOriginalReference(row.quote, candidate.value.rawText)
      || reading.sourceExcerpts.some(other => other.localKey !== row.localKey && other.pageSourceSpanId === pageId
        && compactName(other.quote).includes(label))
      || reading.extraction.candidates.some(other => other.localKey !== prior.localKey
        && (compactName(other.originalName) === label
          || [...other.evidence, ...(other.sourceBinding?.findingEvidence ?? [])].some(ref => ref.sourceSpanId === row.localKey)))) return;
    return { row, heading, tableQuote: table.quote,
      includesOwnRow: repeatsOneTableRow(table.quote, heading.quote, row.quote),
      replacement: { ...result.replacement, value: { ...candidate, clinicalContext: { ...context, conditions: [] } } } };
  };
  const confirmed = new Map(repair.results.flatMap(result => {
    const proof = checkedRow(result);
    return proof ? [[result.targetId, proof] as const] : [];
  }));
  if (!confirmed.size) return repair;
  const pageSources = reading.sourceExcerpts.filter(source => source.pageSourceSpanId === pageId);
  const headingKeys = (excerpts: typeof pageSources) => excerpts.filter(source => source.role === 'heading'
    && tableHeading.test(line(source.quote))).map(source => source.localKey);
  const initialHeadings = headingKeys(pageSources);
  const [headingKey] = initialHeadings;
  const reviewedHeadings = headingKeys(pageSources.map(source => sourceUpdates.get(source.localKey) ?? source));
  const positions = new Map(pageSources.map((source, index) => [source.localKey, index]));
  const proofByRow = new Map([...confirmed.values()].map(proof => [proof.row.localKey, proof]));
  const supportsTablePrefix = (proof: NonNullable<ReturnType<typeof checkedRow>>) => {
    if (headingKey !== proof.heading.localKey || initialHeadings.length !== 1
      || reviewedHeadings.length !== 1 || reviewedHeadings[0] !== headingKey) return false;
    const [heading, ...quotedRows] = proof.tableQuote.trim().split(/\r?\n/u).map(line);
    if (heading !== line(proof.heading.quote) || quotedRows.length < 2
      || quotedRows.at(-1) !== line(proof.row.quote)) return false;
    const witnesses = [...proofByRow.values()].filter(other => other.includesOwnRow
      && other.heading.localKey === headingKey && line(other.row.quote) === quotedRows[0]);
    if (witnesses.length !== 1) return false;
    const headingPosition = positions.get(headingKey)!;
    const firstPosition = positions.get(witnesses[0]!.row.localKey)!;
    const rowPosition = positions.get(proof.row.localKey)!;
    // 摘录清单可能把首行列在表头之前。每个行摘录都须紧邻并给出截至本行的完整表框。
    if (Math.abs(firstPosition - headingPosition) !== 1 || rowPosition <= headingPosition) return false;
    const block = pageSources.slice(Math.min(firstPosition, headingPosition), rowPosition + 1)
      .filter(source => source.localKey !== headingKey);
    return block.length === quotedRows.length && block.every((source, index) => {
      const row = proofByRow.get(source.localKey);
      return row?.heading.localKey === headingKey && line(source.quote) === quotedRows[index]
        && (index === 0 || row.tableQuote.trim().split(/\r?\n/u).map(line).join('\n') ===
          [heading, ...quotedRows.slice(0, index + 1)].join('\n'));
    });
  };
  const results = repair.results.map(result => {
    const proof = confirmed.get(result.targetId);
    return proof && (proof.includesOwnRow || supportsTablePrefix(proof)) ? { ...result, replacement: proof.replacement } : result;
  });
  return results.some((result, index) => result !== repair.results[index]) ? { ...repair, results } : repair;
}

/** 复核明确把同一行的初读项目引用更正为结果时，只缩窄已保留的原行引用。 */
export function bindReviewedFlatScanRows(initial: DirectOriginalReadingResult,
  reviewed: DirectOriginalReadingResult, reviewedKeys: ReadonlySet<string>): DirectOriginalReadingResult {
  const [page] = initial.pageReadings;
  if (!page || initial.documentId !== reviewed.documentId || initial.pageReadings.length !== 1
    || reviewed.pageReadings.length !== 1 || page.sourceSpanId !== reviewed.pageReadings[0]?.sourceSpanId
    || page.status !== 'read' || page.resultInventory !== undefined || reviewed.pageReadings[0]?.resultInventory !== undefined) return reviewed;
  const prior = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey,candidate]));
  const originals = new Map(initial.sourceExcerpts.map(excerpt => [excerpt.localKey,excerpt]));
  const sources = new Map(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey,excerpt]));
  const exactSource = (ref: EvidenceRef | undefined, role: 'heading' | 'finding', index = originals) => {
    const source = ref && index.get(ref.sourceSpanId);
    return source?.pageSourceSpanId === page.sourceSpanId && source.clarity === 'clear' && source.role === role
      && refersTo(ref,source.localKey,null) ? source : undefined;
  };
  const auxiliary = new Set<string>();
  const changed = reviewed.extraction.candidates.map(candidate => {
    const before = prior.get(candidate.localKey);
    const slot = before?.sourceBinding?.structuredSlot;
    const binding = candidate.sourceBinding;
    const afterValue = candidate.value;
    const value = before?.value;
    if (!before || !reviewedKeys.has(candidate.localKey) || value?.kind !== 'numeric' || afterValue.kind !== 'numeric'
      || value.comparator !== 'eq' || afterValue.comparator !== 'eq'
      || !numericValueConsistent(before) || !parseDirectOriginalPrintedNumber(value.rawText)
      || afterValue.rawText !== value.rawText + ' eq' || before.clinicalContext != null
      || candidate.clinicalContext?.status !== 'complete' || candidate.clinicalContext.conditions.length
      || !before.unitRaw || !before.referenceRangeRaw || !before.method || before.reportedAbnormalFlag !== null
      || clinicalFields(before) !== clinicalFields({ ...candidate,value:{ ...afterValue,rawText:value.rawText } })
      || !slot || slot.kind !== 'table_cell' || slot.axes.length || slot.component
      || slot.contextEvidence.length !== 1 || slot.rowEvidence.length !== 1 || slot.columnEvidence.length !== 1
      || before.sourceBinding?.headingEvidence.length !== 1 || before.sourceBinding.findingEvidence.length !== 1
      || !binding || binding.structuredSlot || binding.headingEvidence.length || binding.findingEvidence.length !== 1
      || candidate.evidence.length !== 1 || before.evidence.length !== 1) return candidate;
    const header = exactSource(slot.contextEvidence[0],'heading');
    const column = exactSource(slot.columnEvidence[0],'heading');
    const label = exactSource(slot.rowEvidence[0],'finding');
    const result = exactSource(candidate.evidence[0],'finding',sources);
    const row = exactSource(before.sourceBinding.findingEvidence[0],'finding');
    const checked = row && exactSource(binding.findingEvidence[0],'finding',sources);
    if (!header || !column || !label || !result || !row || !checked || label.localKey !== result.localKey
      || !refersTo(before.sourceBinding.headingEvidence[0],header.localKey,null)
      || !refersTo(before.evidence[0],row.localKey,null)
      || stableHash(row) !== stableHash(checked)
      || stableHash(header) !== stableHash(sources.get(header.localKey))
      || stableHash(column) !== stableHash(sources.get(column.localKey))
      || !tableHeading.test(line(header.quote)) || !resultLabel.test(line(column.quote))
      || !hasUniqueDirectOriginalReference(header.quote,column.quote)
      || label.quote !== candidate.originalName || result.quote !== value.rawText) return candidate;
    const printed = [candidate.originalName,value.rawText,before.unitRaw,before.referenceRangeRaw,before.method].join(' ');
    if (line(row.quote.replace(/\r?\n/gu,' ')) !== line(printed)
      || !hasUniqueDirectOriginalReference(row.quote,candidate.originalName)
      || !hasUniqueDirectOriginalReference(row.quote,value.rawText)
      || initial.extraction.candidates.some(other => other.localKey !== before.localKey
        && (compactName(other.originalName) === compactName(before.originalName)
          || other.sourceBinding?.findingEvidence.some(ref => ref.sourceSpanId === row.localKey)
          || other.sourceBinding?.structuredSlot?.rowEvidence.some(ref => ref.sourceSpanId === label.localKey)))) return candidate;
    const source = binding.findingEvidence[0]!;
    const finding = { ...source,quote:value.rawText };
    auxiliary.add(result.localKey);
    return { ...candidate,value,evidence:[finding],sourceBinding:{
      headingEvidence:[{...source,quote:candidate.originalName}],findingEvidence:[finding]
    } };
  });
  if (!auxiliary.size) return reviewed;
  const metadata = reviewed.extraction.reportMetadata;
  const reportFields = [metadata?.reportKind, metadata?.title, metadata?.organization, metadata?.campus,
    metadata?.department, metadata?.reportNumber, metadata?.encounterIdentifier, ...metadata?.sampleIdentifiers ?? [],
    ...metadata?.examItems ?? [], ...metadata?.times ?? []];
  const stillUsed = new Set([...reviewed.extraction.subject.evidence, ...reportFields.flatMap(field => field?.evidence ?? []),
    ...changed.flatMap(candidate => [...candidate.evidence, ...candidate.sourceBinding?.headingEvidence ?? [],
      ...candidate.sourceBinding?.findingEvidence ?? [], ...observationStructuredSlotEvidence(candidate),
      ...candidate.clinicalContext?.conditions ?? []])].map(ref => ref.sourceSpanId));
  return { ...reviewed,extraction:{ ...reviewed.extraction,candidates:changed },
    sourceExcerpts:reviewed.sourceExcerpts.map(source => auxiliary.has(source.localKey) && !stillUsed.has(source.localKey)
      ? { ...source, role:'context' } : source) };
}

/** 只识别两个回复都需要独立列证的原行，不改候选和接纳状态。 */
export function pendingScanTableRows(reading: DirectOriginalReadingResult, repair: DirectOriginalReadingRepair,
  pageId: string): string[] {
  const [page] = reading.pageReadings;
  if (!page || reading.documentId !== repair.documentId || reading.pageReadings.length !== 1
    || page.sourceSpanId !== pageId || page.status !== 'read' || page.resultInventory !== undefined
    || repair.results.some(item => item.replacement && !['excerpt','candidate'].includes(item.replacement.nodeType))) return [];
  const sources = new Map(reading.sourceExcerpts.map(row => [row.localKey,row]));
  const previous = new Map(reading.extraction.candidates.map(row => [row.localKey,row]));
  const changed = new Map(repair.results.flatMap(item => item.replacement?.nodeType === 'excerpt'
    ? [[item.targetId,item.replacement.value] as const] : []));
  if ([...changed].some(([id,value]) => {
    const prior = sources.get(id);
    return !prior || prior.pageSourceSpanId !== pageId || value.pageSourceSpanId !== pageId
      || (prior.role !== 'finding' && stableHash(value) !== stableHash(prior))
      || value.clarity !== prior.clarity || value.role !== prior.role;
  })) return [];
  const keys = repair.results.flatMap(item => {
    if (item.replacement?.nodeType !== 'candidate') return [];
    const candidate = item.replacement.value;
    const prior = previous.get(item.targetId);
    const before = prior?.sourceBinding;
    const after = candidate.sourceBinding;
    const marker = candidate.clinicalContext?.conditions[0];
    const first = before?.findingEvidence[0];
    const row = first && sources.get(first.sourceSpanId);
    if (!prior || !row || row.pageSourceSpanId !== pageId || row.role !== 'finding' || row.clarity !== 'clear'
      || (changed.has(row.localKey) && stableHash(changed.get(row.localKey)) !== stableHash(row))
      || prior.value.kind !== 'numeric' || prior.value.comparator !== 'eq' || !numericValueConsistent(prior)
      || prior.clinicalContext != null || prior.issues.length || prior.reportedAbnormalFlag !== null
      || before?.structuredSlot?.kind !== 'table_cell' || before.structuredSlot.axes.length
      || before.findingEvidence.length !== 1 || !after || after.structuredSlot?.kind !== 'table_cell'
      || after.structuredSlot.columnEvidence.length || after.structuredSlot.axes.length || after.structuredSlot.component
      || after.structuredSlot.rowPosition || after.structuredSlot.columnPosition || after.headingEvidence.length
      || after.structuredSlot.contextEvidence.length !== 1 || after.structuredSlot.rowEvidence.length !== 1
      || after.findingEvidence.length !== 1 || candidate.evidence.length !== 1
      || ![first,after.findingEvidence[0],candidate.evidence[0],
        after.structuredSlot.contextEvidence[0],after.structuredSlot.rowEvidence[0]].every(ref=>refersTo(ref,row.localKey,null))
      || candidate.clinicalContext?.status !== 'complete' || candidate.clinicalContext.conditions.length !== 1
      || !marker || marker.sourceSpanId !== candidate.originalName || sources.has(marker.sourceSpanId)
      || previous.has(marker.sourceSpanId) || marker.sourceSpanId === pageId
      || !/^[a-z][a-z0-9_./-]*$/iu.test(candidate.originalName)
      || candidate.standardNameCandidate !== prior.originalName
      || clinicalFields({ ...candidate,originalName:prior.originalName,standardNameCandidate:prior.standardNameCandidate }) !== clinicalFields(prior)
      || !prior.referenceRangeRaw || !prior.method) return [];
    const tail = [prior.value.rawText,prior.unitRaw,prior.referenceRangeRaw,prior.method].filter(Boolean).join(' ');
    if (![prior.originalName,prior.originalName+' '+tail].includes(line(marker.quote))
      || line(row.quote) !== line([candidate.originalName,prior.originalName,tail].join(' '))
      || !hasUniqueDirectOriginalReference(row.quote,prior.value.rawText)
      || reading.extraction.candidates.some(other=>other.localKey!==prior.localKey
        && (compactName(other.originalName)===compactName(prior.originalName)
          || other.sourceBinding?.findingEvidence.some(ref=>ref.sourceSpanId===row.localKey)))) return [];
    return [prior.localKey];
  });
  const replacements = repair.results.filter(item=>item.replacement?.nodeType === 'candidate').length;
  return keys.length === replacements && keys.length === reading.extraction.candidates.length ? keys : [];
}
