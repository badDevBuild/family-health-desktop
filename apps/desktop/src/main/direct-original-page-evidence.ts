import type { ObservationCandidate, SourceManifest } from '@contracts';
import { hasUniqueDirectOriginalReference, parseDirectOriginalPrintedNumber } from '@core';
import { proveDirectOriginalPdfPageTexts, type PdfPageTextProof } from '@ingestion';
import { readPdfTableRows } from './direct-original-pdf-table.js';

export const DIRECT_ORIGINAL_PAGE_EVIDENCE_VERSION = 1;
export const DIRECT_ORIGINAL_PAGE_EVIDENCE_CONTRADICTED = 'direct_original_page_evidence_conflict';

export type DirectOriginalCandidatePageEvidence = {
  originalSha256: string;
  page: number;
  originalName?: string;
  value: ObservationCandidate['value'];
  unitRaw: string | null;
  findingQuotes: readonly string[];
};

const compactLiteral = (text: string) => text.normalize('NFKC')
  .replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, '').toLowerCase();

function expectedNumber(input: DirectOriginalCandidatePageEvidence) {
  if (input.value.kind !== 'numeric') return;
  const raw = input.value.rawText.normalize('NFKC').trim();
  const unit = input.unitRaw?.normalize('NFKC').trim();
  const parsed = parseDirectOriginalPrintedNumber(raw)
    ?? (unit && raw.endsWith(unit) ? parseDirectOriginalPrintedNumber(raw.slice(0, -unit.length)) : undefined);
  const decimal = Number(input.value.decimal);
  if (!parsed || !Number.isFinite(decimal)
    || Number(parsed.coefficient.replace(/\s+/gu, '') + (parsed.exponent === undefined ? '' : `e${parsed.exponent}`)) !== decimal) return;
  return decimal;
}

function missingFindingLiterals(texts: readonly string[], quotes: readonly string[]): boolean {
  const literals = quotes.map(compactLiteral);
  const sources = texts.map(compactLiteral);
  return literals.length > 0 && literals.every(literal => literal.length > 0 && sources.every(source => !source.includes(literal)));
}

/** 数值相同的排版、精度或符号变体只用于避免否证，不能代替原结果格的归属。 */
function possiblyContainsNumber(text: string, decimal: number): boolean {
  const source = text.normalize('NFKC').replace(/[−–]/gu, '-');
  if (source.match(/\p{Nd}/gu)?.some(digit => !/[0-9]/u.test(digit))) return true;
  const grouped = source.replace(/(?<=\d)[ ,.'’](?=\d{3}(?!\d))/gu, '');
  const variants = [source, grouped, grouped.replace(/(?<=\d),(?=\d)/gu, '.'),
    source.replace(/(?<=\d)[ \t]+(?=[\d.eE+-])/gu, '').replace(/\s*[×⋅·*x]\s*10\s*\^?\s*(?=[+-]?\d)/giu, 'e')];
  return variants.some(value => [...value.matchAll(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/gu)]
    .some(([token]) => Number(token) === Math.abs(decimal)));
}

/** 这里只确认原件矛盾。缺证、真实扫描页、重名与同值但归属不明仍由原有流程判断。 */
export function auditDirectOriginalCandidatePageEvidence(proof: PdfPageTextProof | undefined,
  input: DirectOriginalCandidatePageEvidence): 'contradicted' | 'unproven' {
  if (!proof || proof.originalSha256 !== input.originalSha256 || proof.page !== input.page) return 'unproven';
  const decimal = expectedNumber(input);
  if (decimal === undefined || !input.findingQuotes.length || input.findingQuotes.some(quote => !quote.trim())) return 'unproven';
  const rows = proof.layout.rows.map(row => row.cells.map(cell => cell.text).join(' '));
  // 即使复核把摘录改成真实原句，也不能用该句支撑整页都没有印刷的数值。
  if (![proof.text, ...rows].some(text => possiblyContainsNumber(text, decimal))) return 'contradicted';
  if (!missingFindingLiterals([proof.text, rows.join('\n')], input.findingQuotes)) return 'unproven';
  const name = input.originalName && compactLiteral(input.originalName);
  if (!name || proof.layout.rows.flatMap(row => row.cells).filter(cell => compactLiteral(cell.text).includes(name)).length !== 1) return 'unproven';
  const named = readPdfTableRows(proof.layout, true).filter(row => row.cells.name && compactLiteral(row.cells.name) === name);
  const result = named.length === 1 ? named[0]?.cells.result : undefined;
  if (!result || !parseDirectOriginalPrintedNumber(result) || possiblyContainsNumber(result, decimal)) return 'unproven';
  return 'contradicted';
}

/** 从现行候选或持久化的原始候选，取得归属于同一原件和物理页的完整 finding 引文。 */
export function directOriginalCandidatePageEvidence(candidate: Pick<ObservationCandidate,
  'originalName' | 'value' | 'unitRaw' | 'sourceBinding' | 'evidence'>, manifest: SourceManifest,
  spans: ReadonlyMap<string, SourceManifest['spans'][number]> = new Map(manifest.spans.map(span => [span.id, span]))):
  DirectOriginalCandidatePageEvidence | undefined {
  if (manifest.mediaType !== 'application/pdf' || candidate.value.kind !== 'numeric') return;
  const refs = (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).filter(ref => ref.sourceRole !== 'duplicate_source');
  let page: number | undefined;
  const findingQuotes = [];
  for (const ref of refs) {
    const span = spans.get(ref.sourceSpanId);
    const evidence = span?.modelEvidence;
    if (!candidate.sourceBinding && evidence?.role !== 'finding') continue;
    const parent = evidence && spans.get(evidence.parentSourceSpanId);
    if (!span || !evidence || !parent || evidence.version !== 1 || evidence.inputKind !== 'image'
      || evidence.role !== 'finding' || evidence.clarity !== 'clear' || span.readability !== 'clear'
      || evidence.originalSha256 !== manifest.sha256 || evidence.originalSourceObjectId !== manifest.sourceObjectId
      || parent.modelEvidence || parent.spanKind !== 'image' || parent.documentId !== span.documentId
      || parent.page == null || parent.page !== span.page || page !== undefined && page !== parent.page
      || !span.quote || ref.quote !== null && !hasUniqueDirectOriginalReference(span.quote, ref.quote)) return;
    page = parent.page;
    findingQuotes.push(ref.quote ?? span.quote);
  }
  if (page === undefined || !findingQuotes.length) return;
  return { originalSha256: manifest.sha256, page, value: candidate.value, originalName: candidate.originalName,
    unitRaw: candidate.unitRaw, findingQuotes };
}

/** 辅助转写只选择需要进一步核对的页，缺席本身不能否证。 */
export async function findContradictedDirectOriginalCandidates(input: {
  candidates: readonly ObservationCandidate[];
  manifest: SourceManifest;
  pdfPageTexts: readonly { page: number; nativeText: string }[];
  readOriginalBytes: () => Uint8Array;
}): Promise<ReadonlySet<string>> {
  const spans = new Map(input.manifest.spans.map(span => [span.id, span]));
  const native = new Map(input.pdfPageTexts.map(page => [page.page, page.nativeText]));
  const candidates = input.candidates.flatMap(candidate => {
    const evidence = directOriginalCandidatePageEvidence(candidate, input.manifest, spans);
    const text = evidence && native.get(evidence.page);
    const decimal = evidence && expectedNumber(evidence);
    return evidence && text && decimal !== undefined
      && (!possiblyContainsNumber(text, decimal) || missingFindingLiterals([text], evidence.findingQuotes))
      ? [{ key: candidate.localKey, evidence }] : [];
  });
  if (!candidates.length) return new Set();
  const proofs = await proveDirectOriginalPdfPageTexts(input.readOriginalBytes(), candidates.map(candidate => candidate.evidence.page));
  return new Set(candidates.filter(({ evidence }) => auditDirectOriginalCandidatePageEvidence(proofs.get(evidence.page), evidence)
    === 'contradicted').map(candidate => candidate.key));
}
