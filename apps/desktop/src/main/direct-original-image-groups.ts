import { directOriginalReadingResultSchema, type DirectOriginalPageReading, type DirectOriginalReadingRepair, type DirectOriginalReadingResult, type ObservationCandidate,
  type PdfTextLocation, type ReportReadingLedger } from '@contracts';
import { hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag, numericValueConsistent, parseDirectOriginalPrintedNumber, stableHash } from '@core';
import type { DirectOriginalImageMapping } from '@ingestion';
import type { ReviewedTableFindingFallback, ReviewedTableHeadingFallback } from './direct-original-reviewed-table-rows.js';
import type { ReviewedTableColumnProof } from './direct-original-table-column-review.js';
import { alignReviewedNumericInventory } from './direct-original-reviewed-inventory.js';
import { printedNonperformance } from './direct-original-no-result.js';

type Receipt = { threadId: string; turnId: string; inputKind?: 'native_text' | 'image' | undefined };
type Metadata = NonNullable<DirectOriginalReadingResult['extraction']['reportMetadata']>;
export type ImageGroupReview = NonNullable<ReportReadingLedger['modelReviews']>[number];

export interface ImageReadingGroup {
  pages: string[];
  rowBand?: DirectOriginalImageMapping['rowBand'];
  reading: DirectOriginalReadingResult;
  receipt: Receipt;
  excerptReceipts: Record<string, Receipt>;
  review?: ImageGroupReview | undefined;
  unreviewedCandidateKeys?: string[] | undefined;
  incompleteReview?: true | undefined;
  deferredTableFindings?: ReviewedTableFindingFallback[] | undefined;
  deferredTableHeadings?: ReviewedTableHeadingFallback[] | undefined;
  nativeVerification?: { candidateKeys: string[]; locations: Record<string, PdfTextLocation> } | undefined;
  tableColumnProofs?: ReviewedTableColumnProof[] | undefined;
}

export function verifyImageReadingGroup(documentId: string, reading: DirectOriginalReadingResult, pages: readonly string[]): void {
  const allowed = new Set(pages);
  if (reading.documentId !== documentId || reading.extraction.documentId !== documentId
    || reading.pageReadings.some(page => !allowed.has(page.sourceSpanId))
    || reading.sourceExcerpts.some(excerpt => !allowed.has(excerpt.pageSourceSpanId))
    || reading.extraction.coveredSourceSpanIds.some(page => !allowed.has(page))
    || reading.sourceExcerpts.some(excerpt => allowed.has(excerpt.localKey))
    || reading.extraction.candidates.some(candidate => allowed.has(candidate.localKey))) {
    throw new Error('DIRECT_ORIGINAL_IMAGE_GROUP_SCOPE_INVALID');
  }
}

/** 页组的传输预算包含结构化契约和图像。实际模型拒绝容量时仍按原页拆分。 */
export function imageGroupRequestFits(prompt: string, outputSchema: Record<string, unknown>,
  images: readonly DirectOriginalImageMapping[], maxBytes: number): boolean {
  const textBytes = Buffer.byteLength(prompt, 'utf8');
  // 以图像块估算预填负荷，固定预留输出及服务包装空间。各服务实际分词仍以其回执为准。
  const visualBytes = images.reduce((sum, image) => sum + Math.ceil(image.width / 28) * Math.ceil(image.height / 28) * 4, 0);
  const schemaBytes = Buffer.byteLength(JSON.stringify(outputSchema), 'utf8');
  return textBytes <= maxBytes && textBytes + schemaBytes + visualBytes + 16 * 1024 <= Math.max(maxBytes, 256 * 1024);
}

export function imageGroupCapacityFailure(error: unknown): boolean {
  return error instanceof Error && ['CODEX_CONTEXT_WINDOW_EXCEEDED', 'DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED',
    'CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED'].includes(error.message);
}

/** 兼容页清单把已知候选键和摘录键倒填。只有该候选在本页正好引用该摘录时才交换两列。 */
export function bindReversedImageInventoryReferences(reading: DirectOriginalReadingResult,
  repair: DirectOriginalReadingRepair): DirectOriginalReadingRepair {
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const candidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  for (const { targetId, action, replacement } of repair.results) {
    if (action !== 'replace') continue;
    if (replacement?.nodeType === 'excerpt' && sources.has(targetId)) sources.set(targetId, replacement.value);
    if (replacement?.nodeType === 'candidate' && candidates.has(targetId)) candidates.set(targetId, replacement.value);
  }
  return { ...repair, results: repair.results.map(result => {
    const replacement = result.replacement;
    if (result.action !== 'replace' || replacement?.nodeType !== 'page' || !replacement.value.resultInventory) return result;
    const pageId = result.targetId;
    const rows = replacement.value.resultInventory;
    const findings = new Map(sources);
    for (const source of replacement.value.newExcerpts ?? []) {
      if (source.pageSourceSpanId === pageId && !findings.has(source.localKey)) findings.set(source.localKey, source);
    }
    const candidateUses = new Map<string, number>();
    for (const row of rows) for (const key of [row.sourceSpanId, ...row.candidateKeys]) if (candidates.has(key)) {
      candidateUses.set(key, (candidateUses.get(key) ?? 0) + 1);
    }
    const inventory = rows.map(row => {
      const candidate = candidates.get(row.sourceSpanId);
      const sourceId = row.candidateKeys[0];
      const source = sourceId ? findings.get(sourceId) : undefined;
      if (row.classification || row.candidateKeys.length !== 1 || candidateUses.get(row.sourceSpanId) !== 1
        || findings.has(row.sourceSpanId) || !candidate || candidate.value.kind === 'unknown'
        || !sourceId || candidates.has(sourceId) || source?.pageSourceSpanId !== pageId
        || source.clarity !== 'clear' || !['finding', 'instruction'].includes(source.role)) return row;
      const cited = candidate.sourceBinding?.findingEvidence;
      const ref = cited?.[0];
      // 这里只绑定索引；原句字面校验、数值和候选接纳依据保持不变。
      if (cited?.length !== 1 || !ref || ref.sourceSpanId !== sourceId || ref.sourceRole === 'duplicate_source'
        || ref.duplicateBasis != null) return row;
      return { sourceSpanId: sourceId, candidateKeys: [row.sourceSpanId] };
    });
    // 共用真实摘录时合并清单的候选引用。结果是否确属不同位置仍由正式接纳验证。
    const bySource = new Map<string, typeof inventory[number]>();
    const changedSources = new Set(inventory.flatMap((row, index) => row !== rows[index] ? [row.sourceSpanId] : []));
    if (!changedSources.size) return result;
    for (const row of inventory) {
      const prior = bySource.get(row.sourceSpanId);
      if (prior && !prior.classification && !row.classification && [prior, row].every(entry => entry.candidateKeys.length > 0)
        && changedSources.has(row.sourceSpanId)) {
        bySource.set(row.sourceSpanId, { ...prior, candidateKeys: [...new Set([...prior.candidateKeys, ...row.candidateKeys])] });
      } else if (prior) return result;
      else bySource.set(row.sourceSpanId, row);
    }
    return { ...result, replacement: { ...replacement, value: { ...replacement.value, resultInventory: [...bySource.values()] } } };
  }) };
}

/** 同页重复回传已存在或已有明确更正的内容，不当成新项。原始回包仍用于回执哈希。 */
export function omitEchoedImageReviewAdditions(reading: DirectOriginalReadingResult,
  repair: DirectOriginalReadingRepair): DirectOriginalReadingRepair {
  const excerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const candidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  for (const { targetId, action, replacement } of repair.results) {
    if (action !== 'replace' || !replacement) continue;
    if (replacement.nodeType === 'excerpt' && replacement.value.localKey === targetId && excerpts.has(targetId)) {
      excerpts.set(targetId, replacement.value);
    }
    if (replacement.nodeType === 'candidate' && replacement.value.localKey === targetId && candidates.has(targetId)) {
      candidates.set(targetId, replacement.value);
    }
  }
  return { ...repair, results: repair.results.map(result => {
    const replacement = result.replacement;
    if (replacement?.nodeType !== 'page') return result;
    const { newExcerpts, newCandidates } = replacement.value;
    const samePageAdditions = new Map((newExcerpts ?? []).filter(excerpt => excerpt.pageSourceSpanId === result.targetId)
      .map(excerpt => [excerpt.localKey, excerpt]));
    const findSource = (id: string) => excerpts.get(id) ?? samePageAdditions.get(id);
    const isRepeatedCandidate = (candidate: ObservationCandidate) => {
      const existing = candidates.get(candidate.localKey);
      if (!existing || stableHash(existing) !== stableHash(candidate)) return false;
      const findings = candidate.sourceBinding?.findingEvidence ?? candidate.evidence.filter(ref =>
        ['finding', 'instruction'].includes(findSource(ref.sourceSpanId)?.role ?? ''));
      return findings.length > 0 && findings.every(ref => findSource(ref.sourceSpanId)?.pageSourceSpanId === result.targetId);
    };
    return { ...result, replacement: { ...replacement, value: { ...replacement.value,
      ...(newExcerpts ? { newExcerpts: newExcerpts.filter(excerpt => {
        const existing = excerpts.get(excerpt.localKey);
        return !existing || excerpt.pageSourceSpanId !== result.targetId || stableHash(existing) !== stableHash(excerpt);
      }) } : {}),
      ...(newCandidates ? { newCandidates: newCandidates.filter(candidate => !isRepeatedCandidate(candidate)) } : {}) } } };
  }) };
}

/** 将误填的页编号还原到同页明确引用的原句。没有逐字引文或有多个匹配时保持原样。 */
export function bindDirectOriginalSlotPageReferences(reading: DirectOriginalReadingResult): DirectOriginalReadingResult {
  const excerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const candidates = reading.extraction.candidates.map(candidate => {
    const binding = candidate.sourceBinding;
    const slot = binding?.structuredSlot;
    if (!binding || !slot) return candidate;
    const findings = binding.findingEvidence.map(ref => excerpts.get(ref.sourceSpanId));
    const page = findings[0]?.pageSourceSpanId;
    if (!page || findings.some(excerpt => !excerpt || excerpt.pageSourceSpanId !== page
      || excerpt.clarity !== 'clear' || !['finding', 'instruction'].includes(excerpt.role))) return candidate;
    const bind = (refs: ObservationCandidate['evidence'], roles: readonly string[]) => refs.map(ref => {
      const quote = ref.quote;
      if (ref.sourceSpanId !== page || !quote?.trim() || ref.sourceRole === 'duplicate_source') return ref;
      const exact = reading.sourceExcerpts.filter(excerpt => {
        if (excerpt.pageSourceSpanId !== page || excerpt.clarity !== 'clear' || !roles.includes(excerpt.role)) return false;
        const first = excerpt.quote.indexOf(quote);
        return first >= 0 && excerpt.quote.indexOf(quote, first + 1) === -1;
      });
      return exact.length === 1 ? { ...ref, sourceSpanId: exact[0]!.localKey } : ref;
    });
    const anchorRoles = ['finding', 'instruction', 'heading', 'context', 'date'];
    return { ...candidate, sourceBinding: { ...binding, structuredSlot: { ...slot,
      contextEvidence: bind(slot.contextEvidence, ['context', 'finding', 'instruction']),
      rowEvidence: bind(slot.rowEvidence, anchorRoles),
      columnEvidence: bind(slot.columnEvidence, anchorRoles),
      axes: slot.axes.map(axis => ({ ...axis, evidence: bind(axis.evidence, anchorRoles) }))
    } } };
  });
  return { ...reading, extraction: { ...reading.extraction, candidates } };
}

/** 紧凑初读省略清单时，把复核已有的明确出处记为部分覆盖。该页仍有清单待核。 */
export function accountDeferredImageResults(reading: DirectOriginalReadingResult, deferred: ReadonlySet<string>): DirectOriginalReadingResult {
  const pending = new Set(reading.pageReadings.filter(page => deferred.has(page.sourceSpanId)
    && (page.status === 'read' || page.status === 'partial') && !page.resultInventory?.length)
    .map(page => page.sourceSpanId));
  if (!pending.size) return reading;
  const excerpts = new Map(reading.sourceExcerpts.filter(source => source.clarity === 'clear'
    && pending.has(source.pageSourceSpanId) && (source.role === 'finding' || source.role === 'instruction'))
    .map(source => [source.localKey, source]));
  const inventory = new Map<string, Map<string, string[]>>();
  for (const candidate of reading.extraction.candidates) {
    const eligible = (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).filter(ref => excerpts.has(ref.sourceSpanId)
      && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
      && (ref.quote === null || hasUniqueDirectOriginalReference(excerpts.get(ref.sourceSpanId)!.quote, ref.quote)));
    const sources = new Set(eligible.map(ref => ref.sourceSpanId));
    if (sources.size !== 1) continue;
    const [sourceSpanId] = sources;
    if (!sourceSpanId) continue;
    const pageId = excerpts.get(sourceSpanId)!.pageSourceSpanId;
    const bySource = inventory.get(pageId) ?? new Map<string, string[]>();
    bySource.set(sourceSpanId, [...(bySource.get(sourceSpanId) ?? []), candidate.localKey]);
    inventory.set(pageId, bySource);
  }
  return { ...reading, pageReadings: reading.pageReadings.map(page => pending.has(page.sourceSpanId) ? {
    ...page, status: 'partial', resultInventory: [...(inventory.get(page.sourceSpanId) ?? [])]
      .map(([sourceSpanId, candidateKeys]) => ({ sourceSpanId, candidateKeys }))
  } : page) };
}

/** 两次读图一致的原行可修复传输表示和引用边界，仍由接纳规则核对结果。 */
export function bindReviewedImageLiterals(initial: DirectOriginalReadingResult,
  reviewed: DirectOriginalReadingResult, reviewedTargets?: ReadonlySet<string>): DirectOriginalReadingResult {
  if (initial.documentId !== reviewed.documentId) return reviewed;
  const originalCandidates = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const originalSources = new Map(initial.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const reviewedSources = new Map(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const finding = (candidate: ObservationCandidate, sources: typeof originalSources) => {
    const refs = candidate.sourceBinding?.findingEvidence ?? candidate.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'finding');
    const ref = refs[0];
    if (refs.length !== 1 || !ref || ref.sourceRole === 'duplicate_source') return;
    const excerpt = sources.get(ref.sourceSpanId);
    return excerpt?.role === 'finding' && excerpt.clarity === 'clear' ? { excerpt, ref } : undefined;
  };
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const original = originalCandidates.get(candidate.localKey);
    if (!original || original.originalName !== candidate.originalName) return candidate;
    const current = finding(candidate, reviewedSources);
    const prior = finding(original, originalSources);
    if (!current || !prior || stableHash(current.excerpt) !== stableHash(prior.excerpt)) return candidate;
    const source = current.excerpt;
    const independentlyEnumerated = [initial, reviewed].every(reading => {
      const page = reading.pageReadings.find(page => page.sourceSpanId === source.pageSourceSpanId && page.status === 'read');
      const entries = page?.resultInventory?.filter(item => item.sourceSpanId === source.localKey
        || item.candidateKeys.includes(candidate.localKey));
      return entries?.length === 1 && entries[0]!.sourceSpanId === source.localKey && !entries[0]!.classification
        && entries[0]!.candidateKeys.length === 1 && entries[0]!.candidateKeys[0] === candidate.localKey;
    });
    if (independentlyEnumerated && !candidate.sourceBinding?.structuredSlot && !original.sourceBinding?.structuredSlot
      && prior.ref.duplicateBasis == null && current.ref.duplicateBasis == null) {
      if (reviewedTargets?.has(candidate.localKey) && reviewedTargets.has(source.localKey)
        && stableHash(candidate) === stableHash(original)) {
        const labeled = narrowReviewedLabeledLine(candidate, source, reviewed.sourceExcerpts, initial.sourceExcerpts);
        if (labeled) return labeled;
      }
      if ([prior.ref, current.ref].every(ref => ref.quote === null || ref.quote === source.quote)) {
        const literal = restoreComparatorFromReviewedLiteral(original, candidate, source.quote);
        if (literal) return literal;
      }
      const narrative = restoreNarrativeLabelSpacing(original, candidate, prior.ref.quote, current.ref.quote, source.localKey, source.quote);
      if (narrative) return narrative;
    }
    if (current.ref.quote !== null || prior.ref.quote !== null) return candidate;
    const normalized = restoreMissingDateIssue(original, candidate, reviewedSources);
    return restoreNumericLiteral(original, normalized, source.quote)
      ?? (stableHash(original) === stableHash(candidate)
        ? narrowImageTableRowReferences(candidate, source.localKey, source.quote) : undefined)
      ?? narrowSectionReferences(normalized, source.localKey, source.quote);
  });
  const bound = candidates.some((candidate, index) => candidate !== reviewed.extraction.candidates[index])
    ? { ...reviewed, extraction: { ...reviewed.extraction, candidates } } : reviewed;
  return alignReviewedNumericInventory(initial, omitConfirmedInventoryHeadings(initial, bound));
}

/** 两次读图的原结果一致，复核误带参考比较方向时恢复原结果的等值表示。 */
function restoreComparatorFromReviewedLiteral(original: ObservationCandidate, candidate: ObservationCandidate, excerpt: string) {
  const { value, unitRaw, referenceRangeRaw } = candidate;
  const before = original.value;
  if (value.kind !== 'numeric' || before.kind !== 'numeric' || before.comparator !== 'eq' || value.comparator === 'eq'
    || value.rawText !== before.rawText || value.decimal !== before.decimal || unitRaw !== original.unitRaw
    || !referenceRangeRaw || referenceRangeRaw !== original.referenceRangeRaw
    || !numericValueConsistent(original) || numericValueConsistent(candidate)) return;
  const direction = value.comparator === 'lt' || value.comparator === 'lte' ? /^[<≤]/u : /^[>≥]/u;
  if (!direction.test(referenceRangeRaw.normalize('NFKC').trim())) return;
  const start = excerpt.indexOf(value.rawText);
  if (start < 0 || /[\r\n]/u.test(excerpt) || !hasUniqueDirectOriginalReference(excerpt, value.rawText)
    || /(?:[\d.<>≤≥＜＞＝≈±~～+−–-]|约为?|不[到低高大]|小于|大于|至)\s*$/u.test(excerpt.slice(0, start))) return;
  const tail = excerpt.slice(start + value.rawText.length).trim();
  if (tail && !/^\((?:\d+\s*(?:d|h|m|min|s)\s*)+\)$/iu.test(tail.normalize('NFKC'))) return;
  return { ...candidate, value: { ...value, comparator: 'eq' as const } };
}

/** 只把同一原段栏目标签后丢失的横向空白恢复为原字面的引用。 */
function restoreNarrativeLabelSpacing(original: ObservationCandidate, candidate: ObservationCandidate,
  beforeQuote: string | null, afterQuote: string | null, sourceSpanId: string, excerpt: string) {
  if (candidate.value.kind !== 'text' || original.value.kind !== 'text' || original.value.rawText !== candidate.value.rawText
    || !beforeQuote || beforeQuote !== afterQuote || afterQuote === excerpt) return;
  const line = /^((?:检查结论|检查结果|检查所见|诊断意见|检验结论)[:：])[ \t]*(\S[^\r\n]*)$/u;
  const printed = line.exec(excerpt);
  const quoted = line.exec(afterQuote);
  if (!printed || !quoted || printed[1] !== quoted[1] || printed[2] !== candidate.value.rawText || printed[2] !== quoted[2]) return;
  const replace = (ref: ObservationCandidate['evidence'][number]) => ref.sourceSpanId === sourceSpanId && ref.quote === afterQuote
    && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null ? { ...ref, quote: excerpt } : ref;
  const binding = candidate.sourceBinding;
  return { ...candidate, evidence: candidate.evidence.map(replace),
    ...(binding ? { sourceBinding: { ...binding, findingEvidence: binding.findingEvidence.map(replace) } } : {}) };
}

/** 两次读图都保留完整候选和原句，只清退已由同页结果入账的纯标题。 */
function omitConfirmedInventoryHeadings(initial: DirectOriginalReadingResult,
  reviewed: DirectOriginalReadingResult): DirectOriginalReadingResult {
  if (initial.documentId !== reviewed.documentId) return reviewed;
  const initialPairs = numericInventoryHeadingPairs(initial);
  if (!initialPairs.size) return reviewed;
  const reviewedPairs = numericInventoryHeadingPairs(reviewed);
  const pageReadings = reviewed.pageReadings.map(page => {
    if (!page.resultInventory) return page;
    const resultInventory = page.resultInventory.filter(item => {
      const proof = reviewedPairs.get(item.sourceSpanId);
      return !proof || initialPairs.get(item.sourceSpanId) !== proof;
    });
    return resultInventory.length < page.resultInventory.length ? { ...page, resultInventory } : page;
  });
  return pageReadings.some((page, index) => page !== reviewed.pageReadings[index]) ? { ...reviewed, pageReadings } : reviewed;
}

function numericInventoryHeadingPairs(reading: DirectOriginalReadingResult): Map<string, string> {
  const proofs = new Map<string, string>();
  const bySource = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const candidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  if (bySource.size !== reading.sourceExcerpts.length || candidates.size !== reading.extraction.candidates.length) return proofs;
  const numericCounts = new Map<number, number>();
  for (const { value } of candidates.values()) if (value.kind === 'numeric') {
    const number = Number(value.decimal);
    numericCounts.set(number, (numericCounts.get(number) ?? 0) + 1);
  }
  for (const page of reading.pageReadings) {
    const inventory = page.resultInventory;
    if (page.status !== 'read' || !inventory || inventory.length < 2) continue;
    const items = new Map(inventory.map(item => [item.sourceSpanId, item]));
    if (items.size !== inventory.length) continue;
    const boundSource = (ref: ObservationCandidate['evidence'][number] | undefined) => {
      const source = ref && bySource.get(ref.sourceSpanId);
      return source?.pageSourceSpanId === page.sourceSpanId && source.clarity === 'clear' && ref?.sourceRole !== 'duplicate_source'
        && (ref?.quote === null || ref?.quote === source.quote) ? source : undefined;
    };
    for (const item of inventory) {
      if (item.classification || item.candidateKeys.length !== 1 || bySource.get(item.sourceSpanId)?.role !== 'heading') continue;
      const candidate = candidates.get(item.candidateKeys[0]!);
      const binding = candidate?.sourceBinding;
      if (candidate?.value.kind !== 'numeric' || numericCounts.get(Number(candidate.value.decimal)) !== 1
        || !numericValueConsistent(candidate) || binding?.structuredSlot || binding?.headingEvidence.length !== 1
        || binding.findingEvidence.length !== 1) continue;
      const heading = boundSource(binding.headingEvidence[0]);
      if (heading?.localKey !== item.sourceSpanId || heading.quote.trim() !== candidate.originalName.trim()) continue;
      const finding = boundSource(binding.findingEvidence[0]);
      const result = finding && items.get(finding.localKey);
      if (finding?.role !== 'finding' || result?.classification || result?.candidateKeys.length !== 1
        || result.candidateKeys[0] !== candidate.localKey || !candidate.evidence.some(ref => boundSource(ref) === finding)) continue;
      const literal = [candidate.value.rawText, candidate.unitRaw].filter(Boolean).join(' ');
      const start = finding.quote.indexOf(literal);
      if (start < 0 || /[\r\n]/u.test(finding.quote) || /[<>=≤≥＜＞＝+−–-]\s*$/u.test(finding.quote.slice(0, start))
        || !hasUniqueDirectOriginalReference(finding.quote, literal)) continue;
      proofs.set(heading.localKey, stableHash({ heading, finding, candidateKey: candidate.localKey, value: candidate.value, unit: candidate.unitRaw }));
    }
  }
  return proofs;
}

/** “日期无法判定”是固定的处理说明。P03 错填在条件出处时，保留原日期和说明。 */
function restoreMissingDateIssue(original: ObservationCandidate, candidate: ObservationCandidate,
  sources: ReadonlyMap<string, unknown>): ObservationCandidate {
  const context = candidate.clinicalContext;
  const condition = context?.conditions[0];
  const code = 'clinical_date_not_assignable';
  if (original.clinicalDate !== null || candidate.clinicalDate !== null || original.clinicalContext?.conditions.length
    || context?.conditions.length !== 1
    || condition?.sourceSpanId !== code || sources.has(code) || condition.quote !== '仅见报告时间，无明确检查/采样日期') return candidate;
  return { ...candidate, clinicalContext: { ...context, conditions: [] }, issues: candidate.issues.some(issue => issue.code === code)
    ? candidate.issues : [...candidate.issues, { code, message: condition.quote }] };
}

function restoreNumericLiteral(original: ObservationCandidate, candidate: ObservationCandidate, excerpt: string): ObservationCandidate | undefined {
  const { value, unitRaw, referenceRangeRaw, reportedAbnormalFlag } = candidate;
  const previous = original.value;
  if (value.kind !== 'numeric' || previous.kind !== 'numeric' || !unitRaw || unitRaw !== original.unitRaw
    || value.comparator !== previous.comparator || referenceRangeRaw !== original.referenceRangeRaw
    || reportedAbnormalFlag !== original.reportedAbnormalFlag || value.rawText !== `${previous.rawText} ${value.comparator}`) return;
  const number = parseDirectOriginalPrintedNumber(previous.rawText);
  if (!number || number.comparator || number.polarity) return;
  const flag = normalizedDirectOriginalAbnormalFlag(reportedAbnormalFlag);
  const arrow = flag === 'high' && value.comparator === 'gte' ? '↑'
    : flag === 'low' && value.comparator === 'lte' ? '↓' : null;
  if (value.comparator !== 'eq' && !arrow) return;
  const row = [candidate.originalName, arrow, previous.rawText, unitRaw, referenceRangeRaw && `(${referenceRangeRaw})`].filter(Boolean).join(' ');
  if (excerpt.replace(/\s+/gu, ' ').trim() !== row.replace(/\s+/gu, ' ').trim()) return;
  return { ...candidate, value: { ...value, rawText: previous.rawText, comparator: 'eq' } };
}

/** P01 与 P03 保留的明确单行数值表，可以按原表头缩窄项目和结果的引文。 */
function narrowImageTableRowReferences(candidate: ObservationCandidate, sourceSpanId: string, excerpt: string): ObservationCandidate | undefined {
  const binding = candidate.sourceBinding;
  const heading = binding?.headingEvidence[0];
  const finding = binding?.findingEvidence[0];
  const { value, unitRaw, referenceRangeRaw } = candidate;
  if (!binding || binding.structuredSlot || binding.headingEvidence.length !== 1 || binding.findingEvidence.length !== 1
    || !heading || !finding || [heading, finding].some(ref => ref.sourceSpanId !== sourceSpanId || ref.quote !== null
      || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null)
    || value.kind !== 'numeric' || !unitRaw || !referenceRangeRaw || candidate.reportedAbnormalFlag !== null) return;

  const lines = excerpt.trim().split(/\r?\n/u);
  if (lines.length !== 2 || !/^(?:检测指标|检验项目|检查项目|项目)\s+(?:检测结果|检验结果|检查结果|结果)\s+(?:参考值|参考范围|参考区间)$/u.test(lines[0]!.trim())) return;
  const row = /^(.+?)\s+((\S+)\s+\(([^()]+)\))\s+(\([^()]+\))$/u.exec(lines[1]!.trim());
  if (!row) return;
  const [, label, result, number, unit, reference] = row;
  if (label !== candidate.originalName || number !== value.rawText || unit !== unitRaw
    || reference !== referenceRangeRaw || !parseDirectOriginalPrintedNumber(number)
    || !hasUniqueDirectOriginalReference(excerpt, label) || !hasUniqueDirectOriginalReference(excerpt, result!)) return;
  return { ...candidate, sourceBinding: { ...binding,
    headingEvidence: [{ ...heading, quote: label }], findingEvidence: [{ ...finding, quote: result! }] } };
}

/** 同一已复核原句形如“栏目：结果”时，在原摘录内分别圈出两段，保留一般证据的整句。 */
function narrowReviewedLabeledLine(candidate: ObservationCandidate, source: DirectOriginalReadingResult['sourceExcerpts'][number],
  reviewedSources: DirectOriginalReadingResult['sourceExcerpts'], originalSources: DirectOriginalReadingResult['sourceExcerpts']) {
  const binding = candidate.sourceBinding;
  const value = candidate.value;
  if (!binding || binding.headingEvidence.length !== 1 || binding.findingEvidence.length !== 1
    || candidate.evidence.length !== 1 || candidate.issues.length || printedNonperformance(value)
    || (value.kind !== 'text' && value.kind !== 'qualitative')) return;
  const heading = binding.headingEvidence[0]!;
  const finding = binding.findingEvidence[0]!;
  if (![heading, finding, candidate.evidence[0]!].every(ref => ref.sourceSpanId === source.localKey
    && ref.quote === null && ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null)) return;
  // 只认一整行、一个明确分隔符和完整原值。栏目相同的另一原行不能由结果文本倒推归属。
  const match = /^([^:\uFF1A\t\r\n]+?) *[:\uFF1A] *([^:\uFF1A\t\r\n]+)$/u.exec(source.quote.trim());
  if (!match || match[1] !== candidate.originalName || match[2] !== value.rawText
    || !hasUniqueDirectOriginalReference(source.quote, match[1]) || !hasUniqueDirectOriginalReference(source.quote, match[2])) return;
  const sameLabel = (excerpt: typeof source) => excerpt.localKey !== source.localKey
    && excerpt.pageSourceSpanId === source.pageSourceSpanId && excerpt.quote.split(/\r?\n/u).some(line =>
      line.split(/[:\uFF1A]/u, 1)[0]?.trim() === candidate.originalName);
  if (reviewedSources.some(sameLabel) || originalSources.some(sameLabel)) return;
  return { ...candidate, sourceBinding: { ...binding, headingEvidence: [{ ...heading, quote: match[1] }],
    findingEvidence: [{ ...finding, quote: match[2] }] } };
}

function narrowSectionReferences(candidate: ObservationCandidate, sourceSpanId: string, excerpt: string): ObservationCandidate {
  const binding = candidate.sourceBinding;
  const heading = binding?.headingEvidence[0];
  if (!binding || binding.structuredSlot || binding.headingEvidence.length !== 1 || !heading || heading.sourceSpanId !== sourceSpanId
    || heading.quote !== null || heading.sourceRole === 'duplicate_source'
    || candidate.value.kind !== 'text' && candidate.value.kind !== 'qualitative') return candidate;
  const match = /^([^\n:：]+?)\s+(?:检查结论|检查结果|检查所见)\s*[:：]\s*(.+?)\s+(?:检查|报告)(?:时间|日期)\s*[:：]\s*\S.*$/su.exec(excerpt.trim());
  const title = match?.[1]?.trim();
  const result = match?.[2]?.trim();
  if (!title || !result || result !== candidate.value.rawText || !hasUniqueDirectOriginalReference(excerpt, title)
    || !hasUniqueDirectOriginalReference(excerpt, result)) return candidate;
  // 保留整段一般证据，仅缩小用于识别标题和展示结果的两个引用。
  return { ...candidate, sourceBinding: { ...binding, headingEvidence: [{ ...heading, quote: title }],
    findingEvidence: [{ ...binding.findingEvidence[0]!, quote: result }] } };
}

function referencedSources(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(referencedSources);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => typeof child === 'string'
    && (key === 'sourceSpanId' || key === 'duplicateSourceSpanId') ? [child] : referencedSources(child));
}

/** 复核拆包时复用来源关系完整的初读。跨包引用或无法定位的节点需要重读对应原页。 */
export function sliceImageGroupReading(reading: DirectOriginalReadingResult, pages: readonly string[]): DirectOriginalReadingResult | null {
  const allowed = new Set(pages);
  const pageReadings = reading.pageReadings.filter(page => allowed.has(page.sourceSpanId));
  if (pageReadings.length !== allowed.size) return null;
  const bySource = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt.pageSourceSpanId]));
  for (const page of reading.pageReadings) bySource.set(page.sourceSpanId, page.sourceSpanId);
  const scope = (value: unknown) => {
    const referencedPages = referencedSources(value).map(key => bySource.get(key));
    if (referencedPages.some(page => page === undefined)) return 'mixed';
    const inside = referencedPages.filter(page => allowed.has(page!)).length;
    return inside === 0 ? 'outside' : inside === referencedPages.length ? 'inside' : 'mixed';
  };
  const candidates = reading.extraction.candidates.map(candidate => ({ candidate, scope: scope(candidate) }));
  const { subject, reportMetadata } = reading.extraction;
  if (candidates.some(item => item.scope === 'mixed' || referencedSources(item.candidate).length === 0)
    || scope(subject) === 'mixed' || scope(reportMetadata) === 'mixed'
    || pageReadings.some(page => page.resultInventory?.some(item => scope(item) !== 'inside'))) return null;
  const kept = candidates.filter(item => item.scope === 'inside').map(item => item.candidate);
  const keys = new Set(kept.map(candidate => candidate.localKey));
  if (pageReadings.some(page => page.resultInventory?.some(item => item.candidateKeys.some(key => !keys.has(key))))) return null;
  return directOriginalReadingResultSchema.parse({ ...reading, pageReadings,
    sourceExcerpts: reading.sourceExcerpts.filter(excerpt => allowed.has(excerpt.pageSourceSpanId)),
    extraction: { ...reading.extraction, candidates: kept,
      subject: scope(subject) === 'inside' ? subject : { confidence: 'absent', reportedName: null, evidence: [] },
      reportMetadata: scope(reportMetadata) === 'inside' ? reportMetadata ?? null : null,
      coveredSourceSpanIds: reading.extraction.coveredSourceSpanIds.filter(page => allowed.has(page)) } });
}

const timeKey = (time: Metadata['times'][number]) => stableHash([time.value, time.precision, time.role]);

function mergeMetadata(metadata: Metadata[], incomplete: boolean): Metadata | null {
  const first = metadata[0];
  if (!first) return null;
  const times = [...new Map(metadata.flatMap(item => item.times).map(time => [stableHash(time), time])).values()];
  const proposed = metadata.map(item => item.times[item.primaryClinicalTimeIndex ?? -1]).filter(time => time !== undefined);
  const clinical = times.filter(time => ['sampled', 'examined', 'encounter'].includes(time.role));
  const primary = !incomplete && proposed.length && new Set(clinical.map(time => time.value)).size === 1
    && proposed.every(time => ['sampled', 'examined', 'encounter'].includes(time.role) && time.value === proposed[0]!.value)
    ? times.findIndex(time => timeKey(time) === timeKey(proposed[0]!)) : -1;
  // 各页原始时间及出处保留。存在未核范围时不为整份报告推断主要日期。
  const fields = ['reportKind', 'title', 'organization', 'campus', 'department', 'reportNumber', 'encounterIdentifier'] as const;
  const merged = { ...first };
  for (const field of fields) {
    const values = metadata.flatMap(item => item[field] ? [item[field]!] : []);
    merged[field] = new Set(values.map(item => item.value.normalize('NFKC').trim())).size === 1 ? values[0]! : null;
  }
  // 事件关联标识和机构、主要日期必须来自同一已核页组。
  const anchor = primary < 0 ? null : metadata.find(item => item.organization?.value === merged.organization?.value
    && item.times[item.primaryClinicalTimeIndex ?? -1] === times[primary]);
  merged.encounterIdentifier = anchor?.encounterIdentifier?.value === merged.encounterIdentifier?.value
    ? merged.encounterIdentifier : null;
  merged.sampleIdentifiers = anchor?.sampleIdentifiers ?? [];
  return { ...merged, times, primaryClinicalTimeIndex: primary >= 0 ? primary : null,
    examItems: [...new Map(metadata.flatMap(item => item.examItems).map(item => [item.value, item])).values()] };
}

/** 同页组的短编号只在该组有效。合并保留每条真实摘录的原页及实际读取回执。 */
export function mergeImageReadingGroups(documentId: string, groups: readonly ImageReadingGroup[],
  pendingPages: readonly string[]) {
  const pageBands = new Map<string, Array<ImageReadingGroup['rowBand']>>();
  const excerptReceipts: Record<string, Receipt> = {};
  const reviews: ImageGroupReview[] = [];
  const nativeVerifiedCandidateKeys = new Set<string>();
  const unreviewedCandidateKeys = new Set<string>();
  const pdfTextLocations = new Map<string, PdfTextLocation>();
  const columnProofs = new Map<string, ReviewedTableColumnProof>();
  const readings = groups.map(({ reading, receipt, pages, rowBand, excerptReceipts: groupReceipts, review, nativeVerification,
    unreviewedCandidateKeys: unreviewed, tableColumnProofs }) => {
    verifyImageReadingGroup(documentId, reading, pages);
    if (rowBand && (pages.length !== 1 || rowBand.top < 0 || rowBand.bottom > rowBand.pageImageHeight
      || rowBand.top >= rowBand.bottom || rowBand.firstRow < 0 || rowBand.firstRow >= rowBand.endRow)) {
      throw new Error('DIRECT_ORIGINAL_IMAGE_GROUP_SCOPE_INVALID');
    }
    for (const page of pages) {
      const prior = pageBands.get(page) ?? [];
      if (prior.some(band => !band || !rowBand || band.pageImageSha256 !== rowBand.pageImageSha256
        || band.pageImageHeight !== rowBand.pageImageHeight || (band.top < rowBand.bottom && rowBand.top < band.bottom)
        || (band.firstRow < rowBand.endRow && rowBand.firstRow < band.endRow))) {
        throw new Error('DIRECT_ORIGINAL_IMAGE_GROUP_SCOPE_INVALID');
      }
      pageBands.set(page, [...prior, rowBand]);
    }
    const prefix = 'g_' + stableHash(rowBand ? [pages, rowBand] : pages).slice(0, 18) + '_';
    const sources = new Map(reading.sourceExcerpts.map((node, n) => [node.localKey, prefix + 'e' + (n + 1)]));
    const readablePages = new Set(reading.pageReadings.filter(page => page.status !== 'unreadable').map(page => page.sourceSpanId));
    const readableSources = new Set(reading.sourceExcerpts.filter(excerpt => readablePages.has(excerpt.pageSourceSpanId))
      .map(excerpt => excerpt.localKey));
    const candidates = new Map(reading.extraction.candidates.map((node, n) => [node.localKey, prefix + 'c' + (n + 1)]));
    const unknown = (key: string) => prefix + 'unbound_' + stableHash(key).slice(0, 24);
    const allowed = new Set(pages);
    const rewrite = (node: unknown, field?: string): unknown => {
      if (typeof node === 'string') {
        if (field === 'localKey') return sources.get(node) ?? candidates.get(node) ?? unknown(node);
        if (field === 'sourceSpanId' || field === 'duplicateSourceSpanId') {
          return allowed.has(node) ? node : readableSources.has(node) ? sources.get(node)! : unknown(node);
        }
        if (field === 'candidateKeys') return candidates.get(node) ?? unknown(node);
        return node;
      }
      if (Array.isArray(node)) return node.map(value => rewrite(value, field));
      if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node)
        .map(([key, value]) => [key, rewrite(value, key)]));
      return node;
    };
    const scoped = directOriginalReadingResultSchema.parse(rewrite(reading));
    for (const [source, mapped] of sources) excerptReceipts[mapped] = groupReceipts[source] ?? receipt;
    const locallyChecked = new Set(nativeVerification?.candidateKeys ?? []);
    for (const localKey of locallyChecked) {
      const key = candidates.get(localKey);
      if (!key) throw new Error('DIRECT_ORIGINAL_NATIVE_CHECKPOINT_SCOPE_INVALID');
      nativeVerifiedCandidateKeys.add(key);
    }
    for (const [localKey, location] of Object.entries(nativeVerification?.locations ?? {})) {
      const key = sources.get(localKey);
      if (!key) throw new Error('DIRECT_ORIGINAL_NATIVE_CHECKPOINT_SCOPE_INVALID');
      pdfTextLocations.set(key, location);
    }
    const pending = new Set(unreviewed);
    for (const localKey of pending) {
      const key = candidates.get(localKey);
      if (!key || locallyChecked.has(localKey)) throw new Error('DIRECT_ORIGINAL_PENDING_CHECKPOINT_SCOPE_INVALID');
      unreviewedCandidateKeys.add(key);
    }
    for (const proof of tableColumnProofs ?? []) {
      const candidateKey = candidates.get(proof.candidateKey);
      const original = reading.extraction.candidates.find(candidate => candidate.localKey === proof.candidateKey);
      const renamed = scoped.extraction.candidates.find(candidate => candidate.localKey === candidateKey);
      const rowSourceSpanId = sources.get(proof.rowSourceSpanId);
      const detectionLimitSourceSpanId = sources.get(proof.detectionLimitSourceSpanId);
      if (!original || !renamed || !rowSourceSpanId || !detectionLimitSourceSpanId
        || !allowed.has(proof.pageSourceSpanId) || stableHash(original) !== proof.candidateHash
        || !review || pending.has(proof.candidateKey) || columnProofs.has(renamed.localKey)) {
        throw new Error('DIRECT_ORIGINAL_COLUMN_CHECKPOINT_SCOPE_INVALID');
      }
      columnProofs.set(renamed.localKey, { ...proof, candidateKey: renamed.localKey, candidateHash: stableHash(renamed),
        rowSourceSpanId, detectionLimitSourceSpanId });
    }
    const modelCandidateKeys = [...candidates].filter(([key]) => !locallyChecked.has(key) && !pending.has(key)).map(([, key]) => key);
    if (!review && modelCandidateKeys.length) throw new Error('DIRECT_ORIGINAL_IMAGE_REVIEW_PROOF_MISSING');
    if (review) reviews.push({ ...review, pageSourceSpanIds: [...pages], candidateKeys: modelCandidateKeys });
    return scoped;
  });
  const subjects = readings.map(group => group.extraction.subject);
  const explicit = readings.flatMap(group => {
    const subject = group.extraction.subject;
    const compactName = (value: string) => value.normalize('NFKC').replace(/[\s·•・]/gu, '').toLocaleLowerCase('zh-CN');
    return subject.confidence === 'explicit' && subject.reportedName && subject.evidence.length
      && subject.evidence.every(ref => group.sourceExcerpts.some(excerpt => excerpt.localKey === ref.sourceSpanId
        && excerpt.role === 'identity' && excerpt.clarity === 'clear'
        && (ref.quote === null || excerpt.quote.includes(ref.quote))
        && compactName(ref.quote ?? excerpt.quote).includes(compactName(subject.reportedName!)))) ? [subject] : [];
  });
  const subject: DirectOriginalReadingResult['extraction']['subject'] = explicit[0]
    ?? { reportedName: null, evidence: [],
      confidence: subjects.some(item => item.confidence !== 'absent') ? 'uncertain' : 'absent' };
  const pending = new Set(pendingPages);
  const pageReadings = new Map<string, DirectOriginalPageReading[]>();
  for (const page of readings.flatMap(item => item.pageReadings)) {
    pageReadings.set(page.sourceSpanId, [...(pageReadings.get(page.sourceSpanId) ?? []), page]);
  }
  const pages: DirectOriginalPageReading[] = [...new Set([...pageReadings.keys(), ...pending])].map(sourceSpanId => {
    const results = pageReadings.get(sourceSpanId) ?? [];
    const bands = (pageBands.get(sourceSpanId) ?? []).filter(band => band !== undefined).sort((a, b) => a.top - b.top);
    const hasBandGap = bands.length > 0 && (results.length !== bands.length || bands.at(-1)!.bottom !== bands[0]!.pageImageHeight
      || bands.some((band, index) => band.top !== (bands[index - 1]?.bottom ?? 0)
        || band.firstRow !== (bands[index - 1]?.endRow ?? 0)));
    if (results.length === 1 && !hasBandGap && !pending.has(sourceSpanId)) return results[0]!;
    const readable = results.filter(page => page.status !== 'unreadable');
    const status = !readable.length ? 'unreadable' : hasBandGap || pending.has(sourceSpanId)
      || results.some(page => page.status === 'partial' || page.status === 'unreadable')
        ? 'partial' : readable.every(page => page.status === 'no_medical_content') ? 'no_medical_content' : 'read';
    const inventories = readable.flatMap(page => page.resultInventory === undefined ? [] : [page.resultInventory]);
    const role = readable[0]?.pageRole;
    return { sourceSpanId, status, ...(role && readable.every(page => page.pageRole === role) ? { pageRole: role } : {}),
      ...(inventories.length ? { resultInventory: inventories.flat() } : {}) };
  });
  const reading = directOriginalReadingResultSchema.parse({
    schemaVersion: 1, documentId,
    pageReadings: pages,
    sourceExcerpts: readings.flatMap(item => item.sourceExcerpts),
    extraction: { schemaVersion: 1, documentId, subject,
      reportMetadata: mergeMetadata(readings.flatMap(({ extraction }) => extraction.reportMetadata ? [extraction.reportMetadata] : []),
        pages.some(page => page.status === 'unreadable' || page.status === 'partial')),
      coveredSourceSpanIds: [...new Set(readings.flatMap(item => item.extraction.coveredSourceSpanIds))],
      candidates: readings.flatMap(item => item.extraction.candidates) }
  });
  return { reading, excerptReceipts, reviews, nativeVerifiedCandidateKeys, unreviewedCandidateKeys, pdfTextLocations, columnProofs,
    reportedNames: explicit.map(item => item.reportedName!) };
}
