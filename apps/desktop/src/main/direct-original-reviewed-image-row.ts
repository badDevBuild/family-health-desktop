import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, stableHash } from '@core';
import { nativeReviewGlyphsCover, proveDirectOriginalPdfTextCells, type DirectOriginalImageMapping,
  type PdfTextCell, type PdfTextLayout } from '@ingestion';
import { printedNonperformance } from './direct-original-no-result.js';
import { provePdfResultColumn, type PdfRowRoleTarget } from './direct-original-pdf-row-role.js';
import { rasterLineInk } from './direct-original-raster-review.js';

type EvidenceRef = ObservationCandidate['evidence'][number];
const compact = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');
const emptyResult = /^(?:未(?:检查|检测|测量|做|检|填写|完成)|不检|(?:自愿)?(?:弃查|弃检)|拒绝检查|无数据|空白|无法(?:判定|读取)|notperformed|notdone|skipped|declined|nodata|unreadable)$/iu;
const comparedFields = ['originalName', 'standardNameCandidate', 'unitRaw', 'referenceRangeRaw',
  'reportedAbnormalFlag', 'specimen', 'method', 'bodySite', 'clinicalDate', 'issues'] as const;
const separateEvidenceFields = ['unitRaw', 'referenceRangeRaw', 'reportedAbnormalFlag', 'specimen',
  'method', 'bodySite', 'clinicalDate'] as const;

function refersTo(ref: EvidenceRef | undefined, source: string, quote: string | null) {
  return ref?.sourceSpanId === source && ref.quote === quote && ref.sourceRole !== 'duplicate_source'
    && ref.duplicateBasis == null;
}

function hasOneOwnedRow(reading: DirectOriginalReadingResult, candidate: ObservationCandidate,
  row: DirectOriginalSourceExcerpt) {
  const page = reading.pageReadings.find(page => page.sourceSpanId === row.pageSourceSpanId);
  const entries = page?.resultInventory?.filter(item => item.sourceSpanId === row.localKey
    || item.candidateKeys.includes(candidate.localKey));
  return page?.status === 'read' && entries?.length === 1 && entries[0]!.sourceSpanId === row.localKey
    && !entries[0]!.classification && entries[0]!.candidateKeys.length === 1
    && entries[0]!.candidateKeys[0] === candidate.localKey
    && !reading.sourceExcerpts.some(source => source.localKey !== row.localKey && source.pageSourceSpanId === row.pageSourceSpanId
      && compact(source.quote).includes(compact(candidate.originalName)));
}

function resultCounts(reading: DirectOriginalReadingResult): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { value } of reading.extraction.candidates) if (value.rawText) {
    const key = compact(value.rawText);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

const glyphProofsByImage = new WeakMap<DirectOriginalImageMapping, Promise<ReadonlySet<PdfTextCell> | undefined>>();

/** 同结果可重复，整行引文也可核对，但均须定位同页唯一项目与实际可见的同表结果格。 */
export async function locateRepeatedResultsInPdfImageBand(reading: DirectOriginalReadingResult, targets: ReadonlySet<string>,
  layout: PdfTextLayout, bandImage: DirectOriginalImageMapping, originalImage: DirectOriginalImageMapping | undefined,
  originalPdf?: () => Uint8Array | undefined,
  reviewHeaders?: (targets: readonly PdfRowRoleTarget[]) => Promise<ReadonlySet<string> | undefined>,
  wholeRowTargets?: ReadonlySet<string>) {
  const located = new Set<string>();
  const band = bandImage.rowBand;
  const height = layout.pageHeight;
  if (!band || !height || !originalImage || originalImage.rowBand || originalImage.sourceSpanId !== bandImage.sourceSpanId
    || originalImage.page !== bandImage.page || originalImage.sha256 !== band.pageImageSha256
    || originalImage.height !== band.pageImageHeight || band.top < 0 || band.bottom > originalImage.height) return located;
  const counts = resultCounts(reading);
  const scale = originalImage.height / height;
  const rows = reading.extraction.candidates.flatMap(candidate => {
    const { value } = candidate;
    const wholeRow = wholeRowTargets?.has(candidate.localKey) === true;
    if (!targets.has(candidate.localKey) || (value.kind !== 'text' && value.kind !== 'qualitative')
      || emptyResult.test(compact(value.rawText)) || (!wholeRow && (counts.get(compact(value.rawText)) ?? 0) < 2)) return [];
    const name = compact(candidate.originalName);
    if (!name || !compact(value.rawText)) return [];
    const owners = layout.rows.flatMap((row, index) => row.cells
      .flatMap((cell, column) => compact(cell.text) === name ? [{ row, index, column }] : []));
    if (owners.length !== 1) return [];
    const { row, index, column } = owners[0]!;
    const label = row.cells[column];
    const result = row.cells[column + 1];
    const ink = row.ink;
    if (!label || !result || compact(label.text) !== name || compact(result.text) !== compact(value.rawText)
      || wholeRow && (label.text.trim() !== candidate.originalName || result.text.trim() !== value.rawText)
      || label.right >= result.left || !ink || index < band.firstRow || index >= band.endRow
      || ink.top * scale < band.top || ink.bottom * scale > band.bottom
      || ink.top < (layout.rows[index - 1]?.ink?.bottom ?? 0)
      || ink.bottom > (layout.rows[index + 1]?.ink?.top ?? height)) return [];
    return [{ key: candidate.localKey, row, index, label, result }];
  });
  if (!rows.length) return located;
  const bytes = await readFile(originalImage.path).catch(() => undefined);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== originalImage.sha256) return located;
  const image = await loadImage(bytes).catch(() => undefined);
  if (!image || image.width !== originalImage.width || image.height !== originalImage.height) return located;
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height);
  let glyphProof = glyphProofsByImage.get(originalImage);
  if (!glyphProof && layout.reviewTextCoverage !== 'native_glyphs' && originalPdf) {
    const pdf = await Promise.resolve().then(originalPdf).catch(() => undefined);
    if (pdf) {
      glyphProof = proveDirectOriginalPdfTextCells(pdf, originalImage.page, layout, pixels).catch(() => undefined);
      glyphProofsByImage.set(originalImage, glyphProof);
    }
  }
  const seenCells = await glyphProof;
  const hasInk = await rasterLineInk(bytes, originalImage).catch(() => undefined);
  const visible = (row: PdfTextLayout['rows'][number], cell: PdfTextCell) =>
    seenCells?.has(cell) === true || row.ink !== undefined
      && nativeReviewGlyphsCover(layout, row.baseline, row.baseline, true)
      && hasInk?.({ left: cell.left * scale / originalImage.width, right: cell.right * scale / originalImage.width,
        top: row.ink.top / height, bottom: row.ink.bottom / height }) === true;
  const unverified: PdfRowRoleTarget[] = [];
  for (const { key, row, index, label, result } of rows) {
    if (!visible(row, label) || !visible(row, result)) continue;
    if (provePdfResultColumn(pixels, layout, index, label, result, visible,
      header => unverified.push({ key, row, label, result, header }))) located.add(key);
  }
  if (unverified.length && reviewHeaders) {
    const confirmed = await reviewHeaders(unverified);
    for (const { key } of unverified) if (confirmed?.has(key)) located.add(key);
  }
  return located;
}

/** 收集两次原图均支持的窄引文。首次也只给整行时须另证可见的结果列及行归属。 */
export function planReviewedImageRowQuotes(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  explicitlyReviewed: ReadonlySet<string>) {
  const wholeRowTargets = new Set<string>();
  if (!explicitlyReviewed.size || initial.documentId !== reviewed.documentId) {
    return { wholeRowTargets, bind: () => reviewed };
  }
  const originals = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const initialSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  // 行段回包无坐标时，重复的简短结果仍需整页或明确槽位证据消歧。
  const initialCounts = resultCounts(initial);
  const reviewedCounts = resultCounts(reviewed);
  const repairs = reviewed.extraction.candidates.map(candidate => {
    if (!explicitlyReviewed.has(candidate.localKey)) return candidate;
    const original = originals.get(candidate.localKey);
    const { value, sourceBinding: after } = candidate;
    const before = original?.sourceBinding;
    if (!original || !before || !after || before.structuredSlot || after.structuredSlot
      || (value.kind !== 'text' && value.kind !== 'qualitative') || value.kind !== original.value.kind
      || value.rawText !== original.value.rawText || emptyResult.test(compact(value.rawText))
      || value.kind === 'qualitative' && original.value.kind === 'qualitative'
        && value.category !== null && value.category !== original.value.category
      || comparedFields.some(field => stableHash(candidate[field]) !== stableHash(original[field]))
      || candidate.issues.length || original.clinicalContext?.conditions.length || candidate.clinicalContext?.conditions.length
      || original.clinicalContext && original.clinicalContext.status !== 'complete'
      || candidate.clinicalContext && candidate.clinicalContext.status !== 'complete'
      || before.headingEvidence.length !== 1 || after.headingEvidence.length !== 1
      || before.findingEvidence.length !== 1 || after.findingEvidence.length !== 1
      || original.evidence.length !== 1 || candidate.evidence.length !== 1) return candidate;
    const heading = before.headingEvidence[0]!;
    const finding = after.findingEvidence[0]!;
    const initialFinding = before.findingEvidence[0]!;
    const initialEvidence = original.evidence[0]!;
    const row = initialSources.get(heading.sourceSpanId);
    const checkedRow = row && reviewedSources.get(row.localKey);
    const label = candidate.originalName;
    const wholeRow = heading.quote === null;
    if (!row || !checkedRow || stableHash(row) !== stableHash(checkedRow) || row.role !== 'finding' || row.clarity !== 'clear'
      || wholeRow && (separateEvidenceFields.some(field => candidate[field] !== null) || printedNonperformance(value))
      || !refersTo(heading, row.localKey, wholeRow ? null : label) || !refersTo(after.headingEvidence[0], row.localKey, null)
      || ![null, value.rawText].includes(initialFinding.quote) || !refersTo(initialFinding, row.localKey, initialFinding.quote)
      || !refersTo(finding, row.localKey, null)
      || ![null, row.quote].includes(initialEvidence.quote) || !refersTo(initialEvidence, row.localKey, initialEvidence.quote)
      || !refersTo(candidate.evidence[0], row.localKey, null)) return candidate;
    const result = row.quote.slice(label.length);
    if (!label.trim() || !value.rawText.trim() || /[\r\n]/u.test(row.quote) || !row.quote.startsWith(label)
      || !/^\s/u.test(result) || result.trimStart() !== value.rawText
      || !hasUniqueDirectOriginalReference(row.quote, label) || !hasUniqueDirectOriginalReference(row.quote, value.rawText)
      || !hasOneOwnedRow(initial, original, row) || !hasOneOwnedRow(reviewed, candidate, checkedRow)) return candidate;
    if (wholeRow) wholeRowTargets.add(candidate.localKey);
    return { ...candidate, sourceBinding: { ...after, headingEvidence: [{ ...heading, quote: label }],
      findingEvidence: [{ ...finding, quote: value.rawText }] } };
  });
  return {
    wholeRowTargets,
    bind(locatedPdfRows?: ReadonlySet<string>): DirectOriginalReadingResult {
      const candidates = repairs.map((candidate, index) => {
        if (locatedPdfRows?.has(candidate.localKey) || (!wholeRowTargets.has(candidate.localKey)
          && candidate.value.rawText && initialCounts.get(compact(candidate.value.rawText)) === 1
          && reviewedCounts.get(compact(candidate.value.rawText)) === 1)) return candidate;
        return reviewed.extraction.candidates[index]!;
      });
      return candidates.every((candidate, index) => candidate === reviewed.extraction.candidates[index]) ? reviewed
        : { ...reviewed, extraction: { ...reviewed.extraction, candidates } };
    }
  };
}

export function bindReviewedImageRowQuotes(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  explicitlyReviewed: ReadonlySet<string>, locatedPdfRows?: ReadonlySet<string>): DirectOriginalReadingResult {
  return planReviewedImageRowQuotes(initial, reviewed, explicitlyReviewed).bind(locatedPdfRows);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 单图回包只重述已有摘录时，可由本次图和既有键确定冗余的页号。 */
export function restoreRepeatedImageExcerptPage(output: unknown, reading: DirectOriginalReadingResult, pageId: string) {
  if (!isObject(output) || !isObject(output.payload) || output.contract !== 'repair'
    || !isObject(output.payload.byTarget) || reading.pageReadings.length !== 1
    || reading.pageReadings[0]?.sourceSpanId !== pageId) return;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  let changed = false;
  const byTarget = Object.fromEntries(Object.entries(output.payload.byTarget).map(([key, decision]) => {
    const source = sources.get(key);
    if (source?.pageSourceSpanId !== pageId || !isObject(decision) || decision.nt !== 'excerpt' || !isObject(decision.va)) {
      return [key, decision];
    }
    const { va } = decision;
    if (va.k !== key || !Array.isArray(va.ps) || va.ps.length !== 2 || va.ps[0] !== 'v' || va.ps[1] !== 0
      || va.q !== source.quote || va.ro !== source.role || va.cl !== source.clarity) return [key, decision];
    changed = true;
    return [key, { ...decision, va: { ...va, ps: pageId } }];
  }));
  return changed ? { ...output, payload: { ...output.payload, byTarget } } : undefined;
}

/** 两次同图明确重述同一双列表时，按完整原行拆开共同摘录。 */
export function bindRepeatedImageTableRows(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult,
  explicitlyReviewed: ReadonlySet<string>): DirectOriginalReadingResult {
  const [page] = reviewed.pageReadings;
  const [priorPage] = initial.pageReadings;
  const entries = page?.resultInventory;
  if (initial.documentId !== reviewed.documentId || explicitlyReviewed.size === 0 || !entries || !priorPage?.resultInventory
    || reviewed.pageReadings.length !== 1 || initial.pageReadings.length !== 1
    || page!.sourceSpanId !== priorPage.sourceSpanId || page!.status !== 'read' || priorPage.status !== 'read') return reviewed;
  const originals = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const initialSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const additions = new Map<string, DirectOriginalSourceExcerpt>();
  const newKeys = new Map<string, string>();
  const reserved = new Set([...reviewedSources.keys(), page!.sourceSpanId, 'subject', 'metadata',
    ...reviewed.extraction.candidates.map(candidate => candidate.localKey)]);
  const isOwned = (key: string, sourceSpanId: string, inventory: typeof entries) => {
    const owned = inventory.filter(item => item.candidateKeys.includes(key));
    return owned.length === 1 && owned[0]!.sourceSpanId === sourceSpanId
      && !owned[0]!.classification && owned[0]!.candidateKeys.length === 1;
  };
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const key = candidate.localKey;
    const old = originals.get(key);
    const before = old?.sourceBinding;
    const ref = candidate.evidence[0];
    const id = ref?.sourceSpanId;
    const value = candidate.value;
    const printedMissing = printedNonperformance(value);
    if (!explicitlyReviewed.has(key) || !old || !before || !ref || !id
      || candidate.sourceBinding || before.structuredSlot || old.evidence.length !== 1 || candidate.evidence.length !== 1
      || before.headingEvidence.length !== 1 || before.findingEvidence.length !== 1
      || ![before.headingEvidence[0], before.findingEvidence[0], old.evidence[0], ref].every(item => refersTo(item, id, null))
      || (value.kind !== 'text' && value.kind !== 'qualitative') || value.rawText !== old.value.rawText
      || stableHash(value) !== stableHash(old.value) && (!printedMissing || printedMissing !== printedNonperformance(old.value))
      || comparedFields.some(field => stableHash(candidate[field]) !== stableHash(old[field]))
      || candidate.clinicalDate !== null || candidate.unitRaw !== null || candidate.referenceRangeRaw !== null || candidate.method !== null
      || candidate.specimen !== null || candidate.bodySite !== null || candidate.reportedAbnormalFlag !== null || candidate.issues.length
      || [old, candidate].some(item => item.clinicalContext
        && (item.clinicalContext.status !== 'complete' || item.clinicalContext.conditions.length))) return candidate;
    const source = reviewedSources.get(id);
    const prior = initialSources.get(id);
    if (!source || !prior || stableHash(prior) !== stableHash(source) || source.role !== 'finding' || source.clarity !== 'clear'
      || source.pageSourceSpanId !== page!.sourceSpanId || !isOwned(key, id, entries) || !isOwned(key, id, priorPage.resultInventory!)) return candidate;
    const [header, ...rows] = source.quote.split(/\r?\n/u);
    if (!header || !/^(?:(?:检查|检验|检测)?项目(?:名称)?|test|item)\s+(?:(?:检查|检验|检测)?结果|result)$/iu.test(header.trim())
      || rows.length < 3) return candidate;
    const label = candidate.originalName;
    const row = rows.filter(line => line.startsWith(label) && /^\s/u.test(line.slice(label.length)));
    const literal = row[0];
    if (!label.trim() || !literal || row.length !== 1 || literal.slice(label.length).trim() !== value.rawText
      || !hasUniqueDirectOriginalReference(literal, label) || !hasUniqueDirectOriginalReference(literal, value.rawText)
      // 原图回包没有行坐标时，重复的简短临床结果不能另行证实。未做状态仍按完整同行和清单判定。
      || !printedMissing && rows.filter(line => compact(line).endsWith(compact(value.rawText))).length !== 1
      || [...initial.extraction.candidates, ...reviewed.extraction.candidates].some(other => other.localKey !== key
        && (compact(other.originalName) === compact(label)
          || compact(`${other.originalName} ${other.value.rawText ?? ''}`) === compact(literal)))
      || [...initialSources.values(), ...reviewedSources.values()].some(other => other.localKey !== id
        && other.pageSourceSpanId === source.pageSourceSpanId && compact(other.quote).includes(compact(label)))) return candidate;
    const sourceSpanId = 'image_row_' + stableHash([id, source.pageSourceSpanId, literal]).slice(0, 32);
    if (reserved.has(sourceSpanId) || additions.has(sourceSpanId)) return candidate;
    additions.set(sourceSpanId, { ...source, localKey: sourceSpanId, quote: literal });
    newKeys.set(key, sourceSpanId);
    const finding = { ...ref, sourceSpanId, quote: value.rawText };
    return { ...candidate, evidence: [finding, ref], sourceBinding: {
      headingEvidence: [{ ...ref, sourceSpanId, quote: label }], findingEvidence: [finding]
    } };
  });
  return newKeys.size ? { ...reviewed, extraction: { ...reviewed.extraction, candidates },
    sourceExcerpts: [...reviewed.sourceExcerpts, ...additions.values()], pageReadings: [{ ...page!,
      resultInventory: entries.map(item => {
        const key = item.candidateKeys.length === 1 && newKeys.get(item.candidateKeys[0]!);
        return key ? { ...item, sourceSpanId: key } : item;
      }) }] } : reviewed;
}
