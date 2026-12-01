import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { z } from 'zod';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import { DIRECT_ORIGINAL_RANGE_REVIEW_BLOCK, hasUniqueDirectOriginalReference, numericValueConsistent, stableHash } from '@core';
import type { DirectOriginalImageMapping, PdfTextLayout } from '@ingestion';
import { isPdfTableFlagLabel, isPrintedLabRecognitionMark, readPdfTableRows, type PdfTableRow } from './direct-original-pdf-table.js';

export const unresolvedTableReference = '同一原表行的限值与参考范围需核对。';
const unresolvedRowReference = '同一原表行的结果和限值列已定位，参考范围需独立核对。';
export const referenceColumnLabel = /参考(?:范围|区间|值)|reference (?:range|interval)/iu;
const standaloneReferenceColumn = /^(?:参考(?:范围|区间|值)|reference (?:range|interval))$/iu;
const annotatedReference = /[*＊†‡]|(?:见附|按(?:成人|儿童)|(?:成人|儿童|孕妇|男性|女性)[:：])/u;
const limitLabel = /限|阈值|界值|limit|threshold|cut[\s-]?off/iu;
const detectionLimitLabel = /^(?:检测下限|检出限)$/u;
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const compact = (text: string) => normalize(text).replace(/ /gu, '');
const cellText = z.string().max(512).regex(/^[^\t\r\n]*$/u);
const roles = z.enum(['item', 'result', 'unit', 'reference_range', 'detection_limit', 'quantitation_limit',
  'reporting_limit', 'decision_limit', 'method', 'flag', 'other']);
const columnCells = z.array(z.object({ heading: cellText.min(1), literal: cellText, role: roles }).strict()).max(20);
const targetId = z.string().min(1).max(120);
const columnReply = z.object({
  rows: z.array(z.object({
    targetId,
    referenceRange: z.enum(['printed', 'not_printed', 'unclear']),
    columns: columnCells
  }).strict()).max(16)
}).strict();

const referenceEvidence = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('column'), heading: cellText.trim().min(1), literal: cellText.trim().min(1) }).strict(),
  z.object({ kind: z.literal('footnote'), marker: cellText.trim().min(1),
    quote: z.string().trim().min(1).max(1500), appliesTo: cellText.trim().min(1) }).strict()
]);
const verifiedColumnReply = z.object({ rows: z.array(z.object({ targetId, columns: columnCells,
  reference: z.discriminatedUnion('status', [
    z.object({ status: z.literal('not_printed') }).strict(),
    z.object({ status: z.literal('unclear') }).strict(),
    z.object({ status: z.literal('printed'), evidence: referenceEvidence }).strict()
  ])
}).strict()).max(16) }).strict();

type ColumnReview = z.infer<typeof columnReply>['rows'][number] & { referenceEvidence?: z.infer<typeof referenceEvidence> };
type ColumnReply = { rows: ColumnReview[] };
type EvidenceRef = ObservationCandidate['evidence'][number];
type MatchedExcerpt = { source: DirectOriginalSourceExcerpt; quote: string };
type ColumnCrop = { left: number; right: number; top: number; bottom: number; pageHeight: number };
export const reviewedTableColumnProofSchema = z.object({
  candidateKey: targetId, candidateHash: z.string().regex(/^[a-f0-9]{64}$/u),
  pageSourceSpanId: targetId, rowSourceSpanId: targetId, detectionLimitSourceSpanId: targetId,
  detectionLimitRaw: cellText.min(1), referenceRangeStatus: z.enum(['pending_review', 'not_printed'])
}).strict();
export type ReviewedTableColumnProof = z.infer<typeof reviewedTableColumnProofSchema>;

type ColumnTarget = {
  candidate: ObservationCandidate;
  slot: NonNullable<NonNullable<ObservationCandidate['sourceBinding']>['structuredSlot']>;
  heading: string;
  row: string;
  item: string;
  resultColumn: string;
  finding: string;
} & ({ focused: false } | { focused: true; fullHeading: string; fullRow: string; crop?: ColumnCrop });

export function decodeReviewedTableColumns(output: unknown): ColumnReply | undefined {
  const result = columnReply.safeParse(output);
  return result.success ? result.data : undefined;
}

export function decodeVerifiedTableColumns(output: unknown): ColumnReply | undefined {
  const result = decodeVerifiedTableColumnFields(output);
  if (!result) return;
  for (const { columns, referenceRange, referenceEvidence } of result.rows) {
    const ranges = columns.filter(column => column.role === 'reference_range');
    if (referenceRange === 'not_printed' && columns.some(column =>
      column.role === 'reference_range' || referenceColumnLabel.test(column.heading))) return;
    if (referenceEvidence?.kind === 'column') {
      const { heading, literal } = referenceEvidence;
      if (!standaloneReferenceColumn.test(normalize(heading)) || ranges.length !== 1
        || normalize(ranges[0]!.heading) !== normalize(heading) || normalize(ranges[0]!.literal) !== normalize(literal)) return;
    }
  }
  return result;
}

/** 列读数与参考范围判断独立验收，完整回包保留模型的实际判断。 */
export function decodeVerifiedTableColumnFields(output: unknown): ColumnReply | undefined {
  const result = verifiedColumnReply.safeParse(output);
  return result.success ? { rows: result.data.rows.map(({ targetId, columns, reference }) => ({
    targetId, columns, referenceRange: reference.status,
    ...(reference.status === 'printed' ? { referenceEvidence: reference.evidence } : {})
  })) } : undefined;
}

function needsColumnReview(candidate: ObservationCandidate) {
  return candidate.issues.length === 1 && candidate.issues[0]?.code === 'blocking_source_unclear'
    && [unresolvedTableReference, unresolvedRowReference].includes(candidate.issues[0].message);
}

function belowLimitResult(candidate: ObservationCandidate) {
  return candidate.value.kind === 'numeric' && ['lt', 'lte'].includes(candidate.value.comparator)
    ? normalize(candidate.value.rawText) : undefined;
}

function repeatsBelowLimitResult(candidate: ObservationCandidate) {
  return belowLimitResult(candidate) === normalize(candidate.referenceRangeRaw ?? '');
}

function matchesPrintedLimit(candidate: ObservationCandidate, literal: string) {
  const reference = normalize(candidate.referenceRangeRaw ?? '');
  const limit = normalize(literal);
  const result = belowLimitResult(candidate);
  return !!limit && (reference === limit || !!result && (candidate.referenceRangeRaw === null || reference === result)
    && result.replace(/^(?:<=|<|≤)\s*/u, '') === limit);
}

function uniqueLimitFrame(layout: PdfTextLayout | undefined, frame: string, candidate: ObservationCandidate) {
  if (!layout) return;
  // 字面换行有时以转义显示，原摘录保留，只有选取复核范围时处理。
  const text = candidate.referenceRangeRaw === null ? frame.replace(/\\n/gu, '\n') : frame;
  const rows = readPdfTableRows(layout, false, true).filter(row => normalize(row.cells.name ?? '') === normalize(candidate.originalName));
  const [row] = rows;
  if (rows.length !== 1 || !row || compact(row.context) !== compact(text) || !row.cells.detectionLimit
    || !matchesPrintedLimit(candidate, row.cells.detectionLimit) || row.cells.range) return;
  const lines = text.split(/\r?\n/u);
  const [heading, data] = row.context.split('\n');
  if (!heading || !data || referenceColumnLabel.test(heading)
    || (lines.length !== 1 && (lines.length !== 2 || compact(lines[0]!) !== compact(heading)
      || compact(lines[1]!) !== compact(data)))) return;
  return row;
}

function tableRowCrop(layout: PdfTextLayout, table: PdfTableRow): ColumnCrop | undefined {
  const { pageHeight } = layout;
  if (!pageHeight || table.tableBottom !== table.baseline) return;
  const rows = layout.rows.filter(row => row.baseline >= table.tableTop && row.baseline <= table.baseline);
  if (rows.length < 2 || rows.length > 3 || rows.some(row => !row.ink || !row.cells.length)) return;
  const cells = rows.flatMap(row => row.cells);
  const top = Math.min(...rows.map(row => row.ink!.top)) - 2;
  const bottom = Math.max(...rows.map(row => row.ink!.bottom)) + 2;
  if (top < 0 || bottom >= pageHeight || layout.rows.some(row => !rows.includes(row) && row.ink
    && row.ink.top < bottom && row.ink.bottom > top)) return;
  return { left: Math.min(...cells.map(cell => cell.left)) - 5,
    right: Math.max(...cells.map(cell => cell.right)) + 5, top, bottom, pageHeight };
}

/** 本机布局仅提供原图坐标。取完整表头和一行，所有列角色仍由原图复核。 */
export async function cropReviewedTableRow(image: DirectOriginalImageMapping, crop: ColumnCrop, directory: string) {
  if (image.rowBand || image.mediaType !== 'image/png') return;
  const scale = image.height / crop.pageHeight;
  const left = Math.max(0, Math.floor(crop.left * scale));
  const right = Math.min(image.width, Math.ceil(crop.right * scale));
  const top = Math.floor(crop.top * scale);
  const bottom = Math.ceil(crop.bottom * scale);
  const width = right - left;
  const height = bottom - top;
  if (![left, right, top, bottom].every(Number.isSafeInteger) || width < 1 || height < 1
    || top < 0 || bottom > image.height || height >= image.height / 2) return;
  const original = await readFile(image.path);
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  if (digest(original) !== image.sha256) return;
  const source = await loadImage(original);
  if (source.width !== image.width || source.height !== image.height) return;
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(source, left, top, width, height, 0, 0, width, height);
  const bytes = canvas.toBuffer('image/png');
  const sha256 = digest(bytes);
  const path = join(directory, 'p03-table-row-' + sha256 + '.png');
  await writeFile(path, bytes, { mode: 0o600 });
  return { image: { ...image, path, sha256, width, height }, proof: {
    imageIndex: 0, method: 'table_column_row_v1', left, right, top, bottom, originalWidth: image.width,
    originalHeight: image.height, originalImageSha256: image.sha256, sourceImageSha256: sha256
  } };
}

/** 单结果表只联接两次原图回执已确认且属于唯一标本的采集时刻。 */
function reviewedCollectionRef(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  candidate: ObservationCandidate, layout: PdfTextLayout, tableTop: number, explicitlyReviewed: ReadonlySet<string> | undefined,
  same: (first: EvidenceRef, next: EvidenceRef) => MatchedExcerpt | undefined): EvidenceRef | undefined {
  if (!candidate.clinicalDate || !explicitlyReviewed?.has(candidate.localKey)) return;
  const metadata = reviewed.extraction.reportMetadata;
  if (!metadata || stableHash(metadata) !== stableHash(initial.extraction.reportMetadata)
    || metadata.examItems.length !== 1 || normalize(metadata.examItems[0]!.value) !== normalize(candidate.originalName)) return;
  const date = metadata.times[metadata.primaryClinicalTimeIndex ?? -1];
  const [sample] = metadata.sampleIdentifiers ?? [];
  if (!date || date.role !== 'sampled' || date.precision !== 'day' || date.value !== candidate.clinicalDate
    || metadata.times.filter(time => time.role !== 'report_issued').length !== 1
    || metadata.sampleIdentifiers?.length !== 1 || sample?.evidence.length !== 1 || date.evidence.length !== 1) return;
  const dateRef = date.evidence[0]!;
  const sampleRef = sample.evidence[0]!;
  if (!explicitlyReviewed.has(dateRef.sourceSpanId) || !explicitlyReviewed.has(sampleRef.sourceSpanId)) return;
  const collection = same(dateRef, dateRef);
  const specimen = same(sampleRef, sampleRef);
  const collectionLabel = /^(?:标本|样本)?(?:采集|采样)(?:时间|日期)\s*:/u;
  const specimenLabel = /^(?:标本|样本)(?:编号|号)\s*:/u;
  if (collection?.source.role !== 'date' || specimen?.source.role !== 'identity'
    || !hasUniqueDirectOriginalReference(specimen.quote, sample.value)) return;
  const headerCell = (label: RegExp, quote: string) => {
    const cells = layout.rows.flatMap(row => row.cells.flatMap(cell => {
      const text = normalize(cell.text);
      return label.test(text) ? [{ text, baseline: row.baseline }] : [];
    }));
    return cells.length === 1 && cells[0]!.baseline < tableTop && cells[0]!.text === normalize(quote);
  };
  return headerCell(collectionLabel, collection.quote) && headerCell(specimenLabel, specimen.quote) ? dateRef : undefined;
}

/** 同值复核把表框缩成结果短语时，用两份回执共同确认的原格定位定点复核。 */
function stageShortenedLimitFrame(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  previous: ObservationCandidate, current: ObservationCandidate, layout: PdfTextLayout | undefined,
  explicitlyReviewed: ReadonlySet<string> | undefined): DirectOriginalReadingResult {
  const [beforePage] = initial.pageReadings;
  const [page] = reviewed.pageReadings;
  const pageId = page!.sourceSpanId;
  const before = previous.sourceBinding!;
  const after = current.sourceBinding!;
  const oldSlot = before.structuredSlot!;
  const newSlot = after.structuredSlot!;
  const beforeSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const afterSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const literal = (ref: EvidenceRef, sources: typeof beforeSources, structural = false) => {
    const source = sources.get(ref.sourceSpanId);
    const quote = ref.quote ?? source?.quote;
    if (ref.sourceRole !== 'duplicate_source' && (ref.duplicateBasis == null || structural && ref.duplicateBasis === 'report_structure')
      && source?.pageSourceSpanId === pageId && source.clarity === 'clear' && quote
      && hasUniqueDirectOriginalReference(source.quote, quote)) return { source, quote };
  };
  const same = (first: EvidenceRef, next: EvidenceRef, structural = false) => {
    const old = literal(first, beforeSources);
    return old && stableHash(old) === stableHash(literal(next, afterSources, structural)) ? old : undefined;
  };
  const result = belowLimitResult(current);
  const frameRef = oldSlot.contextEvidence[0]!;
  const frame = literal(frameRef, beforeSources);
  const short = literal(newSlot.contextEvidence[0]!, afterSources);
  const finding = same(before.findingEvidence[0]!, after.findingEvidence[0]!);
  const item = same(oldSlot.rowEvidence[0]!, newSlot.rowEvidence[0]!, true);
  const heading = same(before.headingEvidence[0]!, after.headingEvidence[0]!, true);
  const column = same(oldSlot.columnEvidence[0]!, newSlot.columnEvidence[0]!, true);
  if (!result || current.reportedAbnormalFlag !== null || current.bodySite !== null
    || beforePage?.pageRole !== 'results' || page?.pageRole !== 'results'
    || stableHash(initial.extraction.subject) !== stableHash(reviewed.extraction.subject)
    || !frame || frameRef.quote !== frame.source.quote || !short || short.source.localKey !== frame.source.localKey
    || short.source.role !== 'finding' || frame.source.role !== 'finding' || normalize(short.quote) !== result
    || !finding || finding.source.role !== 'finding' || finding.source.localKey === frame.source.localKey
    || previous.evidence.length !== 1 || current.evidence.length !== 1
    || same(previous.evidence[0]!, current.evidence[0]!)?.source.localKey !== finding.source.localKey
    || same(oldSlot.component!.evidence[0]!, newSlot.component!.evidence[0]!)?.source.localKey !== finding.source.localKey
    || !item || item.source.role !== 'heading' || heading?.source.localKey !== item.source.localKey
    || normalize(item.quote) !== normalize(current.originalName) || !column || column.source.role !== 'heading'
    || originalScopeUsesFrame(initial, frame.source.localKey) || originalScopeUsesFrame(reviewed, frame.source.localKey)) return reviewed;
  const row = uniqueLimitFrame(layout, frame.quote, current);
  if (!layout || !row || normalize(row.columnLabel) !== normalize(column.quote) || normalize(row.cells.result ?? '') !== result
    || !current.unitRaw || normalize(row.cells.unit ?? '') !== normalize(current.unitRaw)
    || normalize(row.cells.method ?? '') !== normalize(current.method ?? '') || row.cells.flag
    || normalize(finding.quote) !== normalize([(row.cells.annotation ?? '') + row.cells.result, row.cells.unit].join(' '))) return reviewed;
  const axes = new Map<string, string>([['unit', normalize(current.unitRaw)]]);
  if (current.method) axes.set('method', normalize(current.method));
  if (oldSlot.axes.length !== axes.size || newSlot.axes.length !== axes.size || new Set(oldSlot.axes.map(axis => axis.kind)).size !== axes.size
    || !oldSlot.axes.every((axis, index) => {
      const next = newSlot.axes[index]!;
      return axis.kind === next.kind && axis.evidence.length === 1 && next.evidence.length === 1
        && normalize(same(axis.evidence[0]!, next.evidence[0]!)?.quote ?? '') === axes.get(axis.kind);
    })) return reviewed;
  const inventory = page!.resultInventory;
  const anchors = new Set([item.source.localKey, finding.source.localKey]);
  if (!inventory || stableHash(inventory) !== stableHash(beforePage!.resultInventory)
    || inventory.filter(entry => anchors.has(entry.sourceSpanId)).length !== 2
    || new Set(inventory.map(entry => entry.sourceSpanId)).size !== inventory.length
    || !inventory.every(entry => {
      if (entry.classification) return false;
      if (anchors.has(entry.sourceSpanId)) return entry.candidateKeys.length === 1 && entry.candidateKeys[0] === current.localKey;
      const source = beforeSources.get(entry.sourceSpanId);
      return !entry.candidateKeys.length && source?.role === 'identity' && source.clarity === 'clear' && source.pageSourceSpanId === pageId
        && stableHash(source) === stableHash(afterSources.get(source.localKey))
        && [initial, reviewed].every(reading => reading.extraction.subject.evidence.some(ref => literal(ref, beforeSources)?.source === source));
    })) return reviewed;
  const resultRef = { ...before.findingEvidence[0]!, quote: current.value.rawText };
  const dateRef = reviewedCollectionRef(initial, reviewed, current, layout, row.tableTop, explicitlyReviewed, same);
  return { ...reviewed, sourceExcerpts: reviewed.sourceExcerpts.map(source => source.localKey === frame.source.localKey ? frame.source : source),
    pageReadings: [{ ...page!, resultInventory: [{ sourceSpanId: finding.source.localKey, candidateKeys: [current.localKey] }] }],
    extraction: { ...reviewed.extraction, candidates: [{ ...current, evidence: dateRef ? [resultRef, dateRef] : [resultRef], sourceBinding: {
      ...before, findingEvidence: [resultRef], structuredSlot: { ...oldSlot, component: { kind: 'quantitative', evidence: [resultRef] } }
    }, issues: [{ code: 'blocking_source_unclear' as const, message: unresolvedTableReference }] }] } };
}

/** 原表摘录仍经原图复核确认，只有候选错误缩窄了该摘录和行名时，恢复原行并发起列核对。 */
function stageRepeatedLimitRow(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  prior: ObservationCandidate, candidate: ObservationCandidate, layout: PdfTextLayout | undefined,
  explicitlyReviewed: ReadonlySet<string> | undefined, confirmed: ReadonlySet<string>): DirectOriginalReadingResult | undefined {
  const [oldPage] = initial.pageReadings;
  const [page] = reviewed.pageReadings;
  const pageId = page!.sourceSpanId;
  if (!layout || !explicitlyReviewed?.has(candidate.localKey) || candidate.reportedAbnormalFlag !== null
    || candidate.value.kind !== 'numeric' || !candidate.unitRaw || oldPage?.pageRole !== 'results'
    || page?.pageRole !== 'results' || stableHash(initial.extraction.subject) !== stableHash(reviewed.extraction.subject)) return;
  const before = prior.sourceBinding!;
  const after = candidate.sourceBinding!;
  const oldSlot = before.structuredSlot!;
  const slot = after.structuredSlot!;
  const sourceByKey = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const confirmedSources = new Map(reviewed.sourceExcerpts.filter(source => confirmed.has(source.localKey)
    && stableHash(source) === stableHash(sourceByKey.get(source.localKey))).map(source => [source.localKey, source]));
  const literal = (ref: EvidenceRef): MatchedExcerpt | undefined => {
    const source = confirmedSources.get(ref.sourceSpanId);
    const quote = ref.quote ?? source?.quote;
    if (source?.pageSourceSpanId === pageId && source.clarity === 'clear' && quote
      && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
      && hasUniqueDirectOriginalReference(source.quote, quote)) return { source, quote };
  };
  const same = (prev: EvidenceRef, next: EvidenceRef) => {
    const first = literal(prev);
    return first && stableHash(first) === stableHash(literal(next)) ? first : undefined;
  };
  const formerFrame = literal(oldSlot.contextEvidence[0]!);
  const narrowed = literal(slot.contextEvidence[0]!);
  const item = same(before.headingEvidence[0]!, oldSlot.rowEvidence[0]!);
  const title = same(after.headingEvidence[0]!, slot.rowEvidence[0]!);
  const column = same(oldSlot.columnEvidence[0]!, slot.columnEvidence[0]!);
  const finding = same(before.findingEvidence[0]!, after.findingEvidence[0]!);
  if (!formerFrame || formerFrame.quote !== formerFrame.source.quote || !narrowed
    || narrowed.source !== formerFrame.source
    || !item || normalize(item.quote) !== normalize(candidate.originalName) || !title
    || title.source.role !== 'heading' || !column || column.source.role !== 'heading'
    || !finding || finding.source.role !== 'finding' || normalize(finding.quote) !== normalize(candidate.value.rawText)
    || same(oldSlot.component!.evidence[0]!, slot.component!.evidence[0]!)?.source !== finding.source
    || new Set([formerFrame.source.localKey, item.source.localKey, column.source.localKey, finding.source.localKey]).size !== 4
    || originalScopeUsesFrame(initial, formerFrame.source.localKey) || originalScopeUsesFrame(reviewed, formerFrame.source.localKey)) return;
  const table = uniqueLimitFrame(layout, formerFrame.quote.replace(/\\n/gu, '\n'), candidate);
  if (!table || !tableRowCrop(layout, table) || !table.cells.detectionLimit
    || normalize(candidate.referenceRangeRaw ?? '') !== normalize(table.cells.detectionLimit)
    || normalize(table.cells.result ?? '') !== normalize(finding.quote) || normalize(table.cells.unit ?? '') !== normalize(candidate.unitRaw)
    || normalize(table.cells.method ?? '') !== normalize(candidate.method ?? '') || table.cells.flag
    || normalize(table.columnLabel) !== normalize(column.quote)) return;
  // 原结果可附同行同格的已定位互认标记。该标记不属于数值比较符。
  const shortResult = normalize(narrowed.quote);
  const result = normalize(finding.quote);
  const { annotation } = table.cells;
  if (shortResult !== result && (!isPrintedLabRecognitionMark(annotation) || shortResult !== normalize(annotation + result))) return;
  const alternateHeadings = layout.rows.filter(row => row.cells.some(cell =>
    hasUniqueDirectOriginalReference(cell.text, title.quote)));
  if (title.source !== item.source && (alternateHeadings.length !== 1 || alternateHeadings[0]!.baseline >= table.tableTop)) return;
  const axes = new Map<string, string>([['unit', candidate.unitRaw]]);
  if (candidate.method) axes.set('method', candidate.method);
  if (new Set(slot.axes.map(axis => axis.kind)).size !== axes.size || slot.axes.length !== axes.size
    || oldSlot.axes.length !== axes.size || !slot.axes.every(axis => {
      const priorAxis = oldSlot.axes.find(entry => entry.kind === axis.kind);
      const expected = axes.get(axis.kind);
      return expected && priorAxis?.evidence.length === 1 && axis.evidence.length === 1
        && normalize(same(priorAxis.evidence[0]!, axis.evidence[0]!)?.quote ?? '') === normalize(expected);
    })) return;
  const anchors = new Set([item.source.localKey, finding.source.localKey]);
  const inventory = page.resultInventory;
  if (!inventory || stableHash(inventory) !== stableHash(oldPage.resultInventory)
    || new Set(inventory.map(entry => entry.sourceSpanId)).size !== inventory.length
    || !inventory.some(entry => entry.sourceSpanId === item.source.localKey)
    || !inventory.every(entry => {
      if (entry.classification) return false;
      if (anchors.has(entry.sourceSpanId)) return entry.candidateKeys.length === 1 && entry.candidateKeys[0] === candidate.localKey;
      return !entry.candidateKeys.length && confirmedSources.get(entry.sourceSpanId)?.role === 'identity'
        && reviewed.extraction.subject.evidence.some(ref => literal(ref)?.source.localKey === entry.sourceSpanId);
    })) return;
  const resultRef = before.findingEvidence[0]!;
  const resultEvidence = (entry: ObservationCandidate) => entry.evidence.filter(ref => ref.sourceSpanId === finding.source.localKey);
  if ([prior, candidate].some(entry => {
    const refs = resultEvidence(entry);
    return refs.length !== 1 || !same(resultRef, refs[0]!);
  })) return;
  const earlierDates = prior.evidence.filter(ref => ref.sourceSpanId !== finding.source.localKey);
  const laterDates = candidate.evidence.filter(ref => ref.sourceSpanId !== finding.source.localKey);
  if (earlierDates.length > 1 || earlierDates.length !== laterDates.length
    || !earlierDates.every((ref, index) => candidate.clinicalDate && literal(ref)?.source.role === 'date'
      && laterDates[index]!.sourceSpanId === ref.sourceSpanId
      && (same(ref, laterDates[index]!) || laterDates[index]!.quote === candidate.clinicalDate))) return;
  const checked = new Set([...explicitlyReviewed, ...confirmed]);
  const dateRef = reviewedCollectionRef(initial, reviewed, candidate, layout, table.tableTop, checked, same);
  return { ...reviewed, pageReadings: [{ ...page, resultInventory: [{
    sourceSpanId: finding.source.localKey, candidateKeys: [candidate.localKey]
  }] }], extraction: { ...reviewed.extraction, candidates: [{ ...candidate,
    evidence: dateRef ? [resultRef, dateRef] : [resultRef],
    sourceBinding: before,
    issues: [{ code: 'blocking_source_unclear', message: unresolvedRowReference }]
  }] } };
}

/** 初读完整表框和复核结果同值时，保留原框作为定点复核范围。此处的 PDF 位置只用来规划复核。 */
export function stageReviewedFlatLimitColumns(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  layouts: ReadonlyMap<string, PdfTextLayout>, explicitlyReviewed?: ReadonlySet<string>,
  confirmedExcerpts?: ReadonlySet<string>): DirectOriginalReadingResult {
  const [page] = reviewed.pageReadings;
  const [beforePage] = initial.pageReadings;
  const [candidate] = reviewed.extraction.candidates;
  const [prior] = initial.extraction.candidates;
  if (!page || page.status !== 'read' || beforePage?.status !== 'read' || page.sourceSpanId !== beforePage.sourceSpanId
    || initial.documentId !== reviewed.documentId || initial.pageReadings.length !== 1 || reviewed.pageReadings.length !== 1
    || !candidate || !prior || initial.extraction.candidates.length !== 1 || reviewed.extraction.candidates.length !== 1
    || candidate.value.kind !== 'numeric' || candidate.issues.length || !numericValueConsistent(candidate)) return reviewed;
  const pageId = page.sourceSpanId;
  const facts = ({ evidence: _evidence, sourceBinding: _binding, clinicalContext, ...rest }: ObservationCandidate) =>
    stableHash({ ...rest, clinicalContext: clinicalContext ?? null });
  const before = prior.sourceBinding;
  const after = candidate.sourceBinding;
  const slot = before?.structuredSlot;
  const later = after?.structuredSlot;
  if (facts(candidate) !== facts(prior) || slot?.kind !== 'table_cell' || later?.kind !== 'table_cell'
    || !before || !after || [slot, later].some(value => value.contextEvidence.length !== 1 || value.rowEvidence.length !== 1
      || value.columnEvidence.length !== 1 || value.rowPosition || value.columnPosition
      || value.component?.kind !== 'quantitative' || value.component.evidence.length !== 1)
    || [before, after].some(binding => binding.findingEvidence.length !== 1 || binding.headingEvidence.length !== 1)) return reviewed;
  if (candidate.referenceRangeRaw === null) {
    return stageShortenedLimitFrame(initial, reviewed, prior, candidate, layouts.get(pageId), explicitlyReviewed);
  }
  const narrow = confirmedExcerpts && stageRepeatedLimitRow(initial, reviewed, prior, candidate, layouts.get(pageId),
    explicitlyReviewed, confirmedExcerpts);
  if (narrow) return narrow;
  const beforeSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const afterSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const literal = (ref: EvidenceRef, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>) => {
    const source = sources.get(ref.sourceSpanId);
    const quote = ref.quote ?? source?.quote;
    return ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null && source?.pageSourceSpanId === pageId
      && source.clarity === 'clear' && quote && hasUniqueDirectOriginalReference(source.quote, quote) ? { source, quote } : undefined;
  };
  const frame = literal(slot.contextEvidence[0]!, beforeSources);
  const item = literal(slot.rowEvidence[0]!, beforeSources);
  const finding = literal(before.findingEvidence[0]!, beforeSources);
  const check = literal(after.findingEvidence[0]!, afterSources);
  const erroneousRow = literal(later.rowEvidence[0]!, afterSources);
  if (!frame || frame.quote !== frame.source.quote || !item || normalize(item.quote) !== normalize(candidate.originalName)
    || !finding || finding.source.role !== 'finding' || !check || check.source.role !== 'finding'
    || frame.source.localKey === finding.source.localKey || check.source.localKey !== frame.source.localKey
    || later.contextEvidence[0]!.sourceSpanId !== check.source.localKey || later.component!.evidence[0]!.sourceSpanId !== check.source.localKey
    || slot.component!.evidence[0]!.sourceSpanId !== finding.source.localKey
    || stableHash(literal(before.findingEvidence[0]!, afterSources)) !== stableHash(finding)
    || normalize(finding.quote) !== normalize(candidate.value.rawText)
    || erroneousRow?.source.role !== 'heading' || erroneousRow.source.localKey !== after.headingEvidence[0]!.sourceSpanId
    || hasUniqueDirectOriginalReference(erroneousRow.quote, item.quote)) return reviewed;
  const proof = uniqueLimitFrame(layouts.get(pageId), frame.quote, candidate);
  if (!proof || normalize(proof.cells.result ?? '') !== normalize(finding.quote)) return reviewed;
  const annotatedResult = [proof.cells.annotation ?? '', proof.cells.result].join('');
  const reviewedResult = normalize(check.quote);
  if (reviewedResult !== normalize(finding.quote) && (!repeatsBelowLimitResult(candidate)
    || normalize(proof.cells.unit ?? '') !== normalize(candidate.unitRaw ?? '')
    || normalize(proof.cells.method ?? '') !== normalize(candidate.method ?? '')
    || reviewedResult !== normalize([annotatedResult, proof.cells.unit].join(' ')))) return reviewed;
  const sameRefs = (old: EvidenceRef[], current: EvidenceRef[]) => old.length === current.length && old.every((ref, index) => {
    const source = literal(ref, beforeSources);
    return source && stableHash(literal(current[index]!, afterSources)) === stableHash(source);
  });
  if (!sameRefs(slot.columnEvidence, later.columnEvidence) || slot.axes.length !== later.axes.length
    || !slot.axes.every((axis, index) => later.axes[index]!.kind === axis.kind && sameRefs(axis.evidence, later.axes[index]!.evidence))) return reviewed;
  const soleItem = (current: NonNullable<typeof page>) => current.resultInventory?.length === 1
    && (current.resultInventory[0]?.sourceSpanId === item.source.localKey
      || repeatsBelowLimitResult(candidate) && current.resultInventory[0]?.sourceSpanId === frame.source.localKey)
    && !current.resultInventory[0].classification
    && current.resultInventory[0].candidateKeys.join() === candidate.localKey;
  if (!soleItem(page) || !soleItem(beforePage)
    || candidate.evidence.filter(ref => ref.sourceSpanId === check.source.localKey).length !== 1
    || originalScopeUsesFrame(initial, frame.source.localKey) || originalScopeUsesFrame(reviewed, frame.source.localKey)) return reviewed;
  return { ...reviewed, sourceExcerpts: reviewed.sourceExcerpts.map(source => source.localKey === frame.source.localKey ? frame.source : source),
    pageReadings: [{ ...page, resultInventory: [{ sourceSpanId: finding.source.localKey, candidateKeys: [candidate.localKey] }] }],
    extraction: { ...reviewed.extraction, candidates: [{ ...candidate, sourceBinding: before,
      evidence: candidate.evidence.map(ref => ref.sourceSpanId === check.source.localKey ? before.findingEvidence[0]! : ref),
      issues: [{ code: 'blocking_source_unclear', message: unresolvedTableReference }] }] } };
}

function originalScopeUsesFrame(reading: DirectOriginalReadingResult, key: string): boolean {
  const metadata = reading.extraction.reportMetadata;
  const values = metadata ? [metadata.reportKind, metadata.title, metadata.organization, metadata.campus, metadata.department,
    metadata.reportNumber, metadata.encounterIdentifier, ...metadata.examItems, ...metadata.times, ...metadata.sampleIdentifiers ?? []] : [];
  return [...reading.extraction.subject.evidence, ...values.flatMap(value => value?.evidence ?? [])]
    .some(ref => ref.sourceSpanId === key);
}

export function prepareReviewedTableColumns(reading: DirectOriginalReadingResult, pageId: string, layout?: PdfTextLayout) {
  if (reading.pageReadings.filter(page => page.sourceSpanId === pageId && page.status === 'read').length !== 1) return [];
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const literal = (ref: ObservationCandidate['evidence'][number] | undefined) => {
    const source = ref && sources.get(ref.sourceSpanId);
    if (!ref || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || source?.pageSourceSpanId !== pageId || source.clarity !== 'clear') return;
    const text = ref.quote ?? source.quote;
    return hasUniqueDirectOriginalReference(source.quote, text) ? text : undefined;
  };
  return reading.extraction.candidates.flatMap<ColumnTarget>(candidate => {
    const binding = candidate.sourceBinding;
    const slot = binding?.structuredSlot;
    if (!needsColumnReview(candidate) || candidate.value.kind !== 'numeric'
      || slot?.kind !== 'table_cell' || slot.contextEvidence.length !== 1 || slot.rowEvidence.length !== 1
      || slot.columnEvidence.length !== 1 || binding?.findingEvidence.length !== 1) return [];
    const frame = literal(slot.contextEvidence[0]);
    const item = literal(slot.rowEvidence[0]);
    const resultColumn = literal(slot.columnEvidence[0]);
    const finding = literal(binding.findingEvidence[0]);
    if (!frame || !item || !resultColumn || !finding || normalize(item) !== normalize(candidate.originalName)
      || !hasUniqueDirectOriginalReference(finding, candidate.value.rawText)) return [];
    const [heading, ...lines] = frame.split(/\r?\n/u);
    const rows = lines.filter(row => hasUniqueDirectOriginalReference(row, item) && hasUniqueDirectOriginalReference(row, finding));
    const target = { candidate, slot, item, resultColumn, finding };
    if (candidate.issues[0]?.message === unresolvedRowReference) {
      const table = uniqueLimitFrame(layout, frame.replace(/\\n/gu, '\n'), candidate);
      const crop = layout && table && tableRowCrop(layout, table);
      if (!crop || !table || normalize(table.columnLabel) !== normalize(resultColumn)) return [];
      const [fullHeading, fullRow] = table.context.split('\n');
      return [{ ...target, heading: fullHeading!, row: fullRow!, focused: true as const, fullHeading: fullHeading!, fullRow: fullRow!, crop }];
    }
    const proof = uniqueLimitFrame(layout, frame, candidate);
    if (candidate.referenceRangeRaw && heading && rows.length === 1 && hasUniqueDirectOriginalReference(heading, resultColumn)
      && !(proof && repeatsBelowLimitResult(candidate))) {
      return [{ ...target, heading, row: rows[0]!, focused: false as const }];
    }
    if (!proof || normalize(proof.columnLabel) !== normalize(resultColumn)) return [];
    const [head, data] = proof.context.split('\n').map(text => text.split('\t'));
    const indexes = head!.flatMap((label, index) => [proof.nameLabel, proof.columnLabel].includes(label) || limitLabel.test(label) ? [index] : []);
    if (indexes.length !== 3) return [];
    return [{ ...target, heading: indexes.map(index => head![index]).join('\t'),
      row: indexes.map(index => data![index]).join('\t'), focused: true as const,
      fullHeading: head!.join('\t'), fullRow: data!.join('\t') }];
  }).slice(0, 16);
}

type ColumnTargets = ReturnType<typeof prepareReviewedTableColumns>;

export function buildReviewedTableColumnsTurn(pageId: string, originalSha256: string, targets: ColumnTargets,
  protocol: 'legacy' | 'evidence' = 'legacy') {
  const scope = { pageId, originalSha256, targets: targets.map(({ candidate, item, focused }) =>
    ({ targetId: candidate.localKey, item, ...(focused ? { focus: 'result_limit_and_reference' } : {}) })) };
  const focused = targets.length > 0 && targets.every(target => target.focused);
  const [target] = targets;
  if (protocol === 'evidence' && targets.length === 1 && target?.focused && target.crop) return {
    prompt: '# DIRECT_ORIGINAL_P03\n\n原图只含表头和一个待核行。独立读出每一列，顺序与原图一致。'
      + '每列填原印 heading、literal 和 role，空格保留为空串。保留结果比较符、单位及结果格内的印刷标记。'
      + '把检测下限等分析限值按其真实列角色填写。检测限和结果都不能用作临床参考。'
      + '仅当图内确有明确的临床参考栏及该行原字时填写 printed 并给出该栏独立原文。'
      + '图内没有列出可确认的临床参考时写 unclear，局部图不能证明整页未印。'
      + '格式只返回 rows，包含 targetId、columns、reference。列头或项目无法唯一读清时省略目标。\n\n'
      + 'TABLE_COLUMN_REVIEW_REQUEST=' + JSON.stringify(scope),
    outputSchema: z.toJSONSchema(verifiedColumnReply, { target: 'draft-7' })
  };
  const checkCompleteRow = targets.some(target => target.candidate.referenceRangeRaw === null);
  if (protocol === 'evidence') return {
    prompt: '# DIRECT_ORIGINAL_P03\n\n只核对附图中指定的同一原表行。columns 按原列顺序给 heading、literal、role。'
      + (focused && !checkCompleteRow ? '逐字抄项目、结果、检测下限三列，结果保留比较符和印刷标记。'
        : '逐字抄完整表头和本行所有单元格，空格留空。')
      + '检测下限、定量限、报告限、判断限各有独立列角色。检查完整表头、本行及适用脚注，reference 必须单独给出：'
      + '没有适用的临床参考栏或脚注时输出 {"status":"not_printed"}。'
      + '有适用的临床参考栏时，在 columns 中加上该栏，并输出 {"status":"printed","evidence":{"kind":"column","heading":"原栏标题","literal":"该行原文"}}。'
      + '只有适用脚注时，给 evidence 的 kind=footnote、marker（原标记）、quote（脚注原文）、appliesTo（原页的适用项目原字）。'
      + '看不清、重名、参考栏空白、脚注归属不明确或无法提供独立出处时输出 {"status":"unclear"}。'
      + '禁止拿结果或检测下限充作参考。只输出 rows。\n\nTABLE_COLUMN_REVIEW_REQUEST=' + JSON.stringify(scope),
    outputSchema: z.toJSONSchema(verifiedColumnReply, { target: 'draft-7' })
  };
  return {
    prompt: focused ? '# DIRECT_ORIGINAL_P03\n\n只独立核对附图中指定的同一原表行。按原图列顺序抄项目、结果、限值三列。给每列的 heading、literal、role。保留比较符和结果格标记。'
      + '查看本表其它列标题及本行附近是否有适用的临床参考范围。确认无参考范围栏或脚注才写 not_printed。若有明确适用的参考范围，写 printed 并抄该栏原字。'
      + '原件文字不可见、重名行、归属不清或范围有脚注时写 unclear。只输出 rows。\n\n'
      + 'TABLE_COLUMN_REVIEW_REQUEST=' + JSON.stringify(scope)
      : '# DIRECT_ORIGINAL_P03\n\n只独立核对附图中列出的表格项目。照原图顺序抄出完整表头和同一行每格的原文，'
      + '每列给 heading、literal、role，空格位的 literal 用空串。项目名是定位线索，请查清真实结果列、单位、方法、'
      + '各类检出限／定量限／报告限／判断限和临床参考范围各在哪一列。保留原报告的比较符和标记。'
      + '若原图有参考范围列，且本行有明确适用的原值，referenceRange 写 printed。'
      + '看清整张表头与本行，确认此表没有参考范围栏且本行没有脚注或另处适用的参考范围，写 not_printed。'
      + '空白参考栏、脚注、按人群分层的范围、重名行、任何读不清或无法确认的栏位，写 unclear。'
      + '若无法逐字抄完整表头与本行，省略该目标。只输出 rows。\n\n'
      + 'TABLE_COLUMN_REVIEW_REQUEST=' + JSON.stringify(scope),
    outputSchema: z.toJSONSchema(columnReply, { target: 'draft-7' })
  };
}

/** 完整旧回包确实读对同一行、只缺矛盾的参考栏证据时，才允许定点再看一次。 */
export function needsIndependentColumnReference(reply: ColumnReply, targets: ColumnTargets): boolean {
  const [review] = reply.rows;
  const [target] = targets;
  if (!target?.focused || !review || reply.rows.length !== 1 || targets.length !== 1
    || review.targetId !== target.candidate.localKey || review.referenceRange !== 'printed'
    || review.columns.some(column => column.role === 'reference_range' || referenceColumnLabel.test(column.heading))) return false;
  const rolesFor = (role: z.infer<typeof roles>) => review.columns.filter(column => column.role === role);
  const items = rolesFor('item');
  const results = rolesFor('result');
  const limits = rolesFor('detection_limit');
  const [item] = items;
  const [result] = results;
  const [limit] = limits;
  if (!item || !result || !limit || items.length !== 1 || results.length !== 1 || limits.length !== 1
    || normalize(item.literal) !== normalize(target.item) || normalize(result.heading) !== normalize(target.resultColumn)
    || !hasUniqueDirectOriginalReference(result.literal, target.finding)
    || !limitLabel.test(limit.heading) || !matchesPrintedLimit(target.candidate, limit.literal)) return false;
  const fullFrame = review.columns.length !== 3;
  const heading = (fullFrame ? target.fullHeading : target.heading).split('\t');
  const row = (fullFrame ? target.fullRow : target.row).split('\t');
  return review.columns.length === heading.length && heading.length === row.length
    && review.columns.every((column, index) => normalize(column.heading) === normalize(heading[index]!)
      && normalize(column.literal) === normalize(row[index]!));
}

function independentlyReadLimit(target: ColumnTarget, review: ColumnReview) {
  if (!target.focused || !numericValueConsistent(target.candidate)) return;
  const { candidate } = target;
  const [limit] = review.columns.filter(column => column.role === 'detection_limit');
  if (!limit || !detectionLimitLabel.test(normalize(limit.heading)) || !matchesPrintedLimit(candidate, limit.literal)
    || review.columns.filter(column => detectionLimitLabel.test(normalize(column.heading)) || column.role === 'detection_limit').length !== 1) return;
  return limit;
}

/** 只能保留独立读清的完整数值行。冲突的参考范围、空白标记和原字引文分别存证。 */
export function applyReviewedTableColumnsWithPendingReference(reading: DirectOriginalReadingResult, pageId: string,
  targets: ColumnTargets, reply: ColumnReply) {
  const [target] = targets;
  const [review] = reply.rows;
  if (!target?.focused || !review || targets.length !== 1 || reply.rows.length !== 1
    || review.targetId !== target.candidate.localKey || review.referenceRange === 'not_printed' && !target.crop
    || target.candidate.reportedAbnormalFlag !== null
    || review.columns.some(column => column.role === 'reference_range' || referenceColumnLabel.test(column.heading)
      || (column.role === 'flag' || isPdfTableFlagLabel(column.heading)) && normalize(column.literal)
      || column.role === 'unit' && normalize(column.literal) !== normalize(target.candidate.unitRaw ?? '')
      || column.role === 'method' && normalize(column.literal) !== normalize(target.candidate.method ?? ''))) return;
  const headings = target.fullHeading.split('\t');
  const cells = target.fullRow.split('\t');
  if (review.columns.length !== headings.length || cells.length !== headings.length
    || review.columns.some((column, index) => normalize(column.heading) !== normalize(headings[index]!)
      || normalize(column.literal) !== normalize(cells[index]!))) return;
  const limit = independentlyReadLimit(target, review);
  const evidence = review.referenceEvidence;
  if (!limit || evidence?.kind === 'column' && (normalize(evidence.heading) !== normalize(limit.heading)
    || normalize(evidence.literal) !== normalize(limit.literal))) return;
  // 局部裁图无法确定整页没有参考范围，限值与数值仍按独立字段保存。
  const verified = target.crop && review.referenceRange === 'not_printed'
    ? { rows: [{ ...review, referenceRange: 'unclear' as const }] } : reply;
  return bindReviewedColumns(reading, pageId, targets, verified, true);
}

export function applyReviewedTableColumns(reading: DirectOriginalReadingResult, pageId: string,
  targets: ColumnTargets, reply: ColumnReply) {
  return bindReviewedColumns(reading, pageId, targets, reply, false);
}

function bindReviewedColumns(reading: DirectOriginalReadingResult, pageId: string, targets: ColumnTargets,
  reply: ColumnReply, pendingReference: boolean) {
  const scope = new Map(targets.map(target => [target.candidate.localKey, target]));
  if (new Set(reply.rows.map(row => row.targetId)).size !== reply.rows.length
    || reply.rows.some(row => !scope.has(row.targetId))) return;
  const excerpts = new Map<string, DirectOriginalReadingResult['sourceExcerpts'][number]>();
  const replacements = new Map<string, ObservationCandidate>();
  const proofs: ReviewedTableColumnProof[] = [];
  for (const review of reply.rows) {
    const target = scope.get(review.targetId)!;
    const { candidate, slot, item, resultColumn, finding, focused } = target;
    const binding = candidate.sourceBinding!;
    if (!pendingReference && (review.referenceRange === 'unclear' || review.referenceEvidence?.kind === 'footnote')
      || review.columns.length < 2) continue;
    const selectedColumns = focused && review.columns.length === 3;
    if (selectedColumns && candidate.referenceRangeRaw === null) continue;
    const heading = focused && !selectedColumns ? target.fullHeading : target.heading;
    const row = focused && !selectedColumns ? target.fullRow : target.row;
    const headings = review.columns.map(column => column.heading.trim());
    const cells = review.columns.map(column => column.literal.trim());
    if (headings.some(label => !label) || new Set(headings.map(compact)).size !== headings.length
      || compact(headings.join(' ')) !== compact(heading) || compact(cells.join(' ')) !== compact(row)) continue;
    if (focused && (!pendingReference && review.referenceRange !== 'not_printed' || headings.length !== heading.split('\t').length
      || headings.some((value, index) => normalize(value) !== normalize(heading.split('\t')[index]!))
      || cells.some((value, index) => normalize(value) !== normalize(row.split('\t')[index]!)))) continue;
    const byRole = (role: z.infer<typeof roles>) => review.columns.filter(column => column.role === role);
    const [label] = byRole('item');
    const [result] = byRole('result');
    if (!label || !result || byRole('item').length !== 1 || byRole('result').length !== 1
      || normalize(label.literal) !== normalize(item) || normalize(result.heading) !== normalize(resultColumn)
      || !hasUniqueDirectOriginalReference(result.literal, finding)
      || !selectedColumns && candidate.unitRaw != null && (byRole('unit').length !== 1 || normalize(byRole('unit')[0]!.literal) !== normalize(candidate.unitRaw))
      || !selectedColumns && candidate.method != null && (byRole('method').length !== 1 || normalize(byRole('method')[0]!.literal) !== normalize(candidate.method))) continue;
    const reference = normalize(candidate.referenceRangeRaw ?? '');
    const ranges = byRole('reference_range');
    if (review.columns.some(column => referenceColumnLabel.test(column.heading) && column.role !== 'reference_range')) continue;
    if (!pendingReference && review.referenceRange === 'printed' && (ranges.length !== 1 || !standaloneReferenceColumn.test(normalize(ranges[0]!.heading))
      || annotatedReference.test(ranges[0]!.literal) || normalize(ranges[0]!.literal) !== reference)) continue;
    if (review.referenceRange === 'not_printed' && (ranges.length || review.columns.filter(column =>
      ['detection_limit', 'quantitation_limit', 'reporting_limit', 'decision_limit'].includes(column.role)
      && limitLabel.test(column.heading) && matchesPrintedLimit(candidate, column.literal)).length !== 1)) continue;
    const quote = [headings.join('\t'), cells.join('\t')].join('\n');
    const localKey = 'reviewed_columns_' + stableHash([pageId, quote]).slice(0, 32);
    if (reading.sourceExcerpts.some(source => source.localKey === localKey)) continue;
    excerpts.set(localKey, { localKey, pageSourceSpanId: pageId, quote, role: 'context', clarity: 'clear' });
    const priorRow = slot.rowEvidence[0]!;
    const rowRef = { sourceSpanId: localKey, quote: item };
    // 已核完整表格中的行标题可替代同一候选原来指向项目短摘录的标题引用。
    // 不以项目展示名猜测另一条标题的归属。
    const headingEvidence = binding.headingEvidence.map(ref => ref.sourceSpanId === priorRow.sourceSpanId
      && ref.quote === priorRow.quote && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
      && hasUniqueDirectOriginalReference(quote, item) ? rowRef : ref);
    // 最新表框负责行列定位，初读完整表框继续作为同一结果的原始证据。
    const evidence = [...candidate.evidence, ...(focused ? [{ sourceSpanId: localKey, quote: null }] : []), ...slot.contextEvidence.filter(ref =>
      !candidate.evidence.some(existing => existing.sourceSpanId === ref.sourceSpanId && existing.quote === ref.quote))];
    const corrected: ObservationCandidate = { ...candidate, evidence,
      referenceRangeRaw: review.referenceRange === 'not_printed' ? null : candidate.referenceRangeRaw,
      issues: pendingReference ? [{ code: DIRECT_ORIGINAL_RANGE_REVIEW_BLOCK, message: '结果与检测下限已核对，参考范围需确认。' }] : [],
      sourceBinding: { ...binding, headingEvidence, structuredSlot: { ...slot,
        contextEvidence: selectedColumns ? slot.contextEvidence : [{ sourceSpanId: localKey, quote: null }],
        ...(slot.rowPosition ? { rowPosition: undefined } : {}), ...(slot.columnPosition ? { columnPosition: undefined } : {}) } } };
    const limit = pendingReference || review.referenceRange === 'not_printed' ? independentlyReadLimit(target, review) : undefined;
    if (pendingReference && !limit) return;
    if (limit) {
      const limitQuote = limit.heading.trim() + '\t' + limit.literal.trim();
      const limitKey = 'reviewed_limit_' + stableHash([pageId, candidate.localKey, limitQuote]).slice(0, 32);
      if (reading.sourceExcerpts.some(source => source.localKey === limitKey)) return;
      excerpts.set(limitKey, { localKey: limitKey, pageSourceSpanId: pageId, quote: limitQuote, role: 'context', clarity: 'clear' });
      proofs.push({ candidateKey: candidate.localKey, candidateHash: stableHash(corrected), pageSourceSpanId: pageId,
        rowSourceSpanId: localKey, detectionLimitSourceSpanId: limitKey, detectionLimitRaw: limit.literal.trim(),
        referenceRangeStatus: pendingReference ? 'pending_review' : 'not_printed' });
    }
    replacements.set(candidate.localKey, corrected);
  }
  if (!replacements.size) return;
  return { added: [...excerpts.keys()], proofs, reading: { ...reading, sourceExcerpts: [...reading.sourceExcerpts, ...excerpts.values()],
    extraction: { ...reading.extraction, candidates: reading.extraction.candidates.map(candidate =>
      replacements.get(candidate.localKey) ?? candidate) } } };
}
