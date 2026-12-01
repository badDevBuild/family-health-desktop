import type { DirectOriginalReadingResult, ObservationCandidate, PdfTextLocation } from '@contracts';
import { observationStructuredSlotEvidence } from '@contracts';
import { hasUniqueDirectOriginalReference, stableHash } from '@core';
import { nativeReviewGlyphsCover, type PdfTextLayout, type PdfTextRow } from '@ingestion';
import { printedNonperformance } from './direct-original-no-result.js';
import { isPdfTableHeader, readPdfTableRows, tableText } from './direct-original-pdf-table.js';

type MainBinding = NonNullable<ObservationCandidate['sourceBinding']>;
type Reference = ObservationCandidate['evidence'][number];

function columnTail(layout: PdfTextLayout, first: number, maxGap: number, itemX: number, resultX: number, resultEnd: number) {
  const lines: PdfTextRow[] = [];
  let title: PdfTextRow | undefined;
  for (let index = first; index < layout.rows.length; index++) {
    const current = layout.rows[index]!;
    const previous = layout.rows[index - 1]!;
    if (current.baseline - previous.baseline > maxGap || isPdfTableHeader(current)) break;
    const [cell] = current.cells;
    if (!cell) return;
    let result = cell;
    if (Math.abs(cell.left - itemX) <= 2 && cell.right < resultX) {
      if (title || current.cells.length > 2) return;
      title = current;
      if (current.cells.length === 1) continue;
      result = current.cells[1]!;
    } else if (current.cells.length > 1) {
      return;
    }
    if (Math.abs(result.left - resultX) > 2 || result.right >= resultEnd) return;
    lines.push({ ...current, cells: [result] });
  }
  const firstLine = lines[0];
  const lastLine = lines.at(-1);
  if (!title || !firstLine || !lastLine || lines.length < 2 || lines.length > 12
    || title.baseline <= firstLine.baseline || title.baseline >= lastLine.baseline) return;
  const gaps = lines.slice(1).map((line, index) => line.baseline - lines[index]!.baseline);
  const shortest = Math.min(...gaps);
  if (shortest <= 0 || Math.max(...gaps) > shortest * 1.35
    || Math.abs(title.baseline - (firstLine.baseline + lastLine.baseline) / 2) > Math.max(1, shortest * 0.18)) return;
  return { title: title.cells[0]!.text, literal: lines.map(line => line.cells[0]!.text).join(' '),
    top: firstLine.baseline, bottom: lastLine.baseline,
    baselines: [title.baseline, ...lines.map(line => line.baseline)] };
}

function visibleMergedTableResults(layout: PdfTextLayout) {
  const tables = readPdfTableRows(layout, false, true);
  const lastInTable = new Map(tables.map(row => [row.tableTop, row]));
  return [...lastInTable.values()].flatMap(row => {
    const header = layout.rows.find(line => line.baseline === row.tableTop);
    const lastIndex = layout.rows.findIndex(line => line.baseline === row.baseline);
    const previous = tables.findLast(line => line.tableTop === row.tableTop && line.baseline < row.baseline);
    const item = header?.cells.find(cell => cell.text === row.nameLabel);
    const result = header?.cells.find(cell => cell.text === row.columnLabel);
    if (!header || !item || !result || item.left >= result.left || row.baseline !== row.tableBottom
      || !previous || lastIndex < 1) return [];
    const resultEnd = header.cells.find(cell => cell.left > result.left)?.left ?? Infinity;
    const lineGap = row.baseline - previous.baseline;
    if (lineGap <= 0) return [];
    const proof = columnTail(layout, lastIndex + 1, lineGap * 1.4, item.left, result.left, resultEnd);
    if (!proof || tables.some(other => tableText(other.cells.name ?? '') === tableText(proof.title)
      && tableText(other.cells.result ?? '') === tableText(proof.literal))) return [];
    return [{ ...proof, header: header.baseline }];
  });
}

function refers(ref: Reference | undefined, key: string, allowedQuotes: readonly (string | null)[], heading = false) {
  return ref?.sourceSpanId === key && ref.sourceRole !== 'duplicate_source'
    && (ref.duplicateBasis == null || heading && ref.duplicateBasis === 'report_structure') && allowedQuotes.includes(ref.quote);
}

function ownedBy(reading: DirectOriginalReadingResult, pageId: string, key: string, sourceKey: string) {
  const page = reading.pageReadings.find(page => page.sourceSpanId === pageId);
  const entries = page?.resultInventory?.filter(item => item.sourceSpanId === sourceKey || item.candidateKeys.includes(key));
  return (page?.status === 'read' || page?.status === 'partial') && entries?.length === 1
    && entries[0]!.sourceSpanId === sourceKey && !entries[0]!.classification
    && entries[0]!.candidateKeys.length === 1 && entries[0]!.candidateKeys[0] === key
    && !reading.extraction.candidates.some(candidate => candidate.localKey !== key && [
      ...candidate.evidence, ...candidate.sourceBinding?.headingEvidence ?? [], ...candidate.sourceBinding?.findingEvidence ?? [],
      ...observationStructuredSlotEvidence(candidate), ...candidate.clinicalContext?.conditions ?? []
    ].some(ref => ref.sourceSpanId === sourceKey));
}

function hasSingleBinding(binding: MainBinding | null | undefined): binding is MainBinding {
  return Boolean(binding && !binding.structuredSlot && binding.headingEvidence.length === 1 && binding.findingEvidence.length === 1);
}

function unchangedMedicalFields(item: ObservationCandidate) {
  const { sourceBinding: _binding, clinicalContext: _context, evidence: _evidence, ...fields } = item;
  return stableHash(fields);
}

/** 列头、居中项目与右栏正文均在同页且清晰时，收窄两次一致的整段引用。 */
export function bindReviewedPdfMergedResults(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  pageId: string, layout: PdfTextLayout, baselines: ReadonlySet<number>, explicitlyReviewed: ReadonlySet<string>) {
  if (initial.documentId !== reviewed.documentId || !explicitlyReviewed.size) return;
  const proofs = visibleMergedTableResults(layout);
  if (!proofs.length) return;
  const locations = new Map<string, PdfTextLocation>();
  const first = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const originals = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const checked = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const candidates = reviewed.extraction.candidates.map(candidate => {
    if (!explicitlyReviewed.has(candidate.localKey)) return candidate;
    const old = first.get(candidate.localKey);
    const before = old?.sourceBinding;
    const after = candidate.sourceBinding;
    const { originalName, value, localKey } = candidate;
    if (!old || !hasSingleBinding(before) || !hasSingleBinding(after) || value.kind !== 'text' || !value.rawText.trim()
      || printedNonperformance(value) || unchangedMedicalFields(old) !== unchangedMedicalFields(candidate)
      || candidate.unitRaw !== null || candidate.referenceRangeRaw !== null || candidate.reportedAbnormalFlag !== null
      || candidate.specimen !== null || candidate.method !== null || candidate.bodySite !== null || candidate.clinicalDate !== null
      || candidate.issues.length || old.evidence.length !== 1 || candidate.evidence.length !== 1
      || [old, candidate].some(item => item.clinicalContext && (item.clinicalContext.status !== 'complete'
        || item.clinicalContext.conditions.length))) return candidate;
    const matches = proofs.filter(proof => tableText(proof.title) === tableText(originalName)
      && tableText(proof.literal) === tableText(value.rawText));
    const proof = matches[0];
    if (matches.length !== 1 || !proof || ![proof.header, ...proof.baselines].every(row => baselines.has(row))
      || !nativeReviewGlyphsCover(layout, proof.header, proof.bottom, true)) return candidate;
    const key = before.headingEvidence[0]!.sourceSpanId;
    const source = originals.get(key);
    const current = checked.get(key);
    if (!source || !current || stableHash(source) !== stableHash(current) || source.pageSourceSpanId !== pageId
      || source.role !== 'finding' || source.clarity !== 'clear'
      || tableText(source.quote) !== tableText(originalName + ' ' + value.rawText)
      || !hasUniqueDirectOriginalReference(source.quote, originalName) || !hasUniqueDirectOriginalReference(source.quote, value.rawText)
      || !refers(before.headingEvidence[0], key, [originalName])
      || !refers(after.headingEvidence[0], key, [null, originalName], true)
      || ![before.findingEvidence[0], after.findingEvidence[0], old.evidence[0], candidate.evidence[0]].every(ref =>
        refers(ref, key, [null, value.rawText, source.quote]))
      || !ownedBy(initial, pageId, localKey, key) || !ownedBy(reviewed, pageId, localKey, key)
      || locations.has(key)) return candidate;
    locations.set(key, { version: 1, top: proof.top, bottom: proof.bottom });
    return { ...candidate, sourceBinding: {
      ...after, headingEvidence: [{ sourceSpanId: key, quote: originalName, sourceRole: 'primary' as const }],
      findingEvidence: [{ sourceSpanId: key, quote: value.rawText, sourceRole: 'primary' as const }]
    } };
  });
  return locations.size ? { reading: { ...reviewed, extraction: { ...reviewed.extraction, candidates } }, locations } : undefined;
}
