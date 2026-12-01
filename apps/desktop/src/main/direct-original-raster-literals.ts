import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { observationStructuredSlotEvidence, type DirectOriginalReadingResult, type DirectOriginalSourceExcerpt,
  type ObservationCandidate } from '@contracts';
import { calendarDateOccurrences, hasUniqueDirectOriginalReference, numericValueConsistent, parseDirectOriginalPrintedNumber, stableHash } from '@core';
import type { DirectOriginalImageMapping } from '@ingestion';
import type { RasterPageReview, ReadRasterPageReview } from './direct-original-raster-review.js';

type CandidateRef = ObservationCandidate['evidence'][number];
type VisualLine = RasterPageReview['lines'][number];
type Sources = ReadonlyMap<string, DirectOriginalSourceExcerpt>;
const compact = (text: string) => text.normalize('NFKC').replace(/\s/gu, '');
const approximation = /(?:约为|大约|约|≈)[ \t]*$/u;
const needsQualifier = 'blocking_source_unclear';
const resultWithUnit = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([\p{L}%‰°][\p{L}\p{N}%‰°/·²³]*)$/u;
const reportOpinionHeadings = ['临床诊断', '诊断意见'] as const;

function originalExcerpt(ref: CandidateRef | undefined, pageId: string, sources: Sources, role: DirectOriginalSourceExcerpt['role']) {
  const source = ref && sources.get(ref.sourceSpanId);
  if (!ref || ref.sourceRole === 'duplicate_source' || source?.role !== role || source.pageSourceSpanId !== pageId
    || source.clarity !== 'clear' || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote)) return;
  return source;
}

/** 复核回包通过等价解包恢复后，解剖部位仍需原页中当前结果或栏目的明确出处。 */
export function holdUnprovenRecoveredRasterSites(reading: DirectOriginalReadingResult, pageId: string,
  previous?: DirectOriginalReadingResult): DirectOriginalReadingResult {
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const priorSources = new Map(previous?.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const candidates = reading.extraction.candidates.map(candidate => {
    if (!candidate.bodySite || candidate.issues.some(issue => issue.code === 'blocking_source_unclear')) return candidate;
    const references = [...(candidate.sourceBinding?.findingEvidence ?? candidate.evidence),
      ...(candidate.sourceBinding?.headingEvidence ?? [])];
    const site = compact(candidate.bodySite);
    const verified = references.some(ref => {
      const excerpt = sources.get(ref.sourceSpanId);
      if (excerpt?.role !== 'heading' && excerpt?.role !== 'finding') return false;
      const source = originalExcerpt(ref, pageId, sources, excerpt.role);
      return source && hasUniqueDirectOriginalReference(compact(ref.quote ?? source.quote), site);
    });
    if (verified) return candidate;
    const prior = previous?.extraction.candidates.find(item => item.localKey === candidate.localKey);
    const finding = candidate.sourceBinding?.findingEvidence[0];
    const original = originalExcerpt(finding, pageId, sources, 'finding');
    if (prior && candidate.value.kind === 'numeric' && !candidate.sourceBinding?.structuredSlot && !prior.sourceBinding?.structuredSlot
      && candidate.sourceBinding?.findingEvidence.length === 1 && original
      && prior.originalName === candidate.originalName && prior.unitRaw === candidate.unitRaw
      && stableHash(prior.value) === stableHash(candidate.value)
      && stableHash(prior.sourceBinding?.findingEvidence) === stableHash(candidate.sourceBinding.findingEvidence)
      && originalExcerpt(finding, pageId, priorSources, 'finding')?.quote === original.quote) {
      const quote = compact(finding?.quote ?? original.quote);
      const label = compact(candidate.originalName);
      const value = compact(candidate.value.rawText);
      // 两次读回及同一行的完整项目、原值都一致时，可保留测量，去掉原行没有的附加部位字段。
      const printed = [label + ':' + value, label + value];
      if (printed.some(text => hasUniqueDirectOriginalReference(quote, text))) return { ...candidate, bodySite: null };
    }
    return { ...candidate, issues: [...candidate.issues,
      { code: 'blocking_source_unclear', message: '部位缺少同一原页当前结果或栏目的明确原文。' }] };
  });
  return candidates.every((candidate, index) => candidate === reading.extraction.candidates[index]) ? reading
    : { ...reading, extraction: { ...reading.extraction, candidates } };
}

/** 结果行中的“约”属于数值。当前比较符无近似值，原印范围以文字保存并保留单位。 */
function preserveApproximation(candidate: ObservationCandidate, pageId: string, sources: Sources):
  { replacement: ObservationCandidate; visualLiteral?: string } | undefined {
  const binding = candidate.sourceBinding;
  const findings = binding?.findingEvidence ?? candidate.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'finding');
  const [ref] = findings;
  if (findings.length !== 1 || !ref || candidate.value.kind !== 'numeric') return;
  const source = originalExcerpt(ref, pageId, sources, 'finding');
  if (!source) return;
  const raw = candidate.value.rawText.trim();
  const value = raw.replace(/^(?:约为|大约|约|≈)[ \t]*/u, '');
  const unit = candidate.unitRaw ?? resultWithUnit.exec(value)?.[2] ?? null;
  const number = unit && value.endsWith(unit) ? value.slice(0, -unit.length).trim() : value;
  if (!number || !parseDirectOriginalPrintedNumber(number)
    || !numericValueConsistent({ ...candidate, unitRaw: unit, value: { ...candidate.value, rawText: number } })) return;
  const quotes = [...new Set(unit && !value.endsWith(unit) ? [`${value} ${unit}`, `${value}${unit}`] : [value])];
  const matches = quotes.flatMap(quote => {
    const offsets: number[] = [];
    for (let index = source.quote.indexOf(quote); index >= 0; index = source.quote.indexOf(quote, index + 1)) offsets.push(index);
    // 只接受数值和单位后确有边界的完整表达，不能把更长数值或单位截短。
    return offsets.flatMap(offset => {
      const after = source.quote.slice(offset + quote.length);
      if (after && !/^[\s，,。；;、）)\]]/u.test(after)) return [];
      const mark = approximation.exec(source.quote.slice(0, offset));
      return mark ? [{ approximate: source.quote.slice(mark.index, offset + quote.length), value: quote }] : [];
    });
  });
  if (!matches.length) return;
  const entry = matches[0]!;
  const exact = matches.length === 1 && hasUniqueDirectOriginalReference(source.quote, entry.value)
    && (ref.quote === null || hasUniqueDirectOriginalReference(ref.quote, entry.approximate)
      || ref.quote.trim() === entry.value)
    && candidate.value.comparator === 'eq' && !binding?.structuredSlot;
  if (!exact) {
    if (!candidate.issues.some(issue => issue.code === needsQualifier)) return { replacement: {
      ...candidate, issues: [...candidate.issues, { code: needsQualifier, message: '原印近似符号的结果范围需要核对。' }]
    } };
    return;
  }
  const exactRef = { ...ref, quote: entry.approximate };
  return { replacement: { ...candidate, unitRaw: unit, value: { kind: 'text', rawText: entry.approximate },
    ...(binding ? { sourceBinding: { ...binding, findingEvidence: [exactRef] } }
      : { evidence: candidate.evidence.map(item => item === ref ? exactRef : item) }) },
    ...(unit && !candidate.unitRaw ? { visualLiteral: entry.approximate } : {}) };
}

/** 同一完整复核直接保留了明示单位的近似原句，无须另开一次读图。 */
export function preserveReviewedRasterApproximation(reading: DirectOriginalReadingResult, pageId: string): DirectOriginalReadingResult {
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const candidates = reading.extraction.candidates.map(candidate => {
    const result = preserveApproximation(candidate, pageId, sources);
    return result && !result.visualLiteral ? result.replacement : candidate;
  });
  return candidates.every((candidate, index) => candidate === reading.extraction.candidates[index]) ? reading
    : { ...reading, extraction: { ...reading.extraction, candidates } };
}

const top = (line: VisualLine) => 1 - line.bounds[1] - line.bounds[3];
const bottom = (line: VisualLine) => 1 - line.bounds[1];

function textAfterHeading(lines: VisualLine[], heading: string): string | undefined {
  const hits = lines.flatMap((line, index) => compact(line.text).replace(/[:：]$/u, '') === heading ? [index] : []);
  if (hits.length !== 1) return;
  const label = lines[hits[0]!]!;
  if (label.clarity !== 'clear') return;
  let prior = label;
  const assembled: string[] = [];
  let column: number | undefined;
  for (let index = hits[0]! + 1; index < lines.length; index++) {
    const line = lines[index]!;
    const firstOnSameRow = column === undefined && Math.abs(top(line) - top(label)) <= label.bounds[3] * 0.45
      && line.bounds[0] >= label.bounds[0] + label.bounds[2];
    // 字形紧框只占行高的一部分。普通的隔一倍字形行距仍是同栏连续正文。
    if (!firstOnSameRow && (top(line) < bottom(prior) - 0.002
      || top(line) - bottom(prior) > Math.max(line.bounds[3], prior.bounds[3]) * 1.25)
      || column !== undefined && Math.abs(line.bounds[0] - column) > 0.025) break;
    if (line.clarity !== 'clear') return;
    column ??= line.bounds[0];
    assembled.push(line.text.trim());
    prior = line;
  }
  return assembled.length ? assembled.join('\n') : undefined;
}

function narrativeScope(reading: DirectOriginalReadingResult, pageId: string, sources: Sources, allowUnselectedDate = false) {
  const page = reading.pageReadings[0];
  const metadata = reading.extraction.reportMetadata;
  if (reading.pageReadings.length !== 1 || page?.sourceSpanId !== pageId || page.status !== 'read'
    || !page.resultInventory?.length || metadata?.examItems.length !== 1) return;
  const clinical = metadata.times.filter(time => time.role === 'examined');
  const report = metadata.times.filter(time => time.role === 'report_issued');
  const time = clinical[0];
  const issued = report[0];
  if (!time || !issued || clinical.length !== 1 || report.length !== 1 || metadata.times.length !== 2
    || metadata.times[metadata.primaryClinicalTimeIndex ?? -1] !== time
      && !(allowUnselectedDate && metadata.primaryClinicalTimeIndex == null)
    || [time, issued].some(entry => entry.precision !== 'day' || entry.evidence.length !== 1
      || !originalExcerpt(entry.evidence[0], pageId, sources, 'date'))) return;
  return { page, time, issued, metadata };
}

function duplicateNarratives(reading: DirectOriginalReadingResult, pageId: string, sources: Sources, allowUnselectedDate = false) {
  const scope = narrativeScope(reading, pageId, sources, allowUnselectedDate);
  if (!scope) return;
  const { page, time } = scope;
  const entries = page.resultInventory!;
  const find = (label: string) => reading.extraction.candidates.flatMap(candidate => {
    const shape = candidate.sourceBinding;
    if (candidate.originalName !== label || candidate.value.kind !== 'text' || candidate.issues.length
      || candidate.clinicalDate !== null && candidate.clinicalDate !== time.value
      || shape?.structuredSlot || shape?.headingEvidence.length !== 1 || shape.findingEvidence.length !== 1
      || candidate.clinicalContext?.conditions.length || candidate.clinicalContext?.status === 'unresolved') return [];
    const heading = originalExcerpt(shape.headingEvidence[0], pageId, sources, 'heading');
    const finding = originalExcerpt(shape.findingEvidence[0], pageId, sources, 'finding');
    if (!heading || !finding || compact(shape.headingEvidence[0]!.quote ?? heading.quote).replace(/[:：]$/u, '') !== label
      || compact(finding.quote) !== compact(candidate.value.rawText)
      || entries.filter(item => item.sourceSpanId === finding.localKey).length !== 1
      || !entries.some(item => item.sourceSpanId === finding.localKey && !item.classification
        && item.candidateKeys.length === 1 && item.candidateKeys[0] === candidate.localKey)) return [];
    return [{ candidate, heading, finding, text: candidate.value.rawText }];
  });
  const [intake, ...otherIntakes] = find(reportOpinionHeadings[0]);
  const [opinion, ...otherOpinions] = find(reportOpinionHeadings[1]);
  if (!intake || !opinion || otherIntakes.length || otherOpinions.length || intake.finding.localKey === opinion.finding.localKey
    || compact(intake.text) !== compact(opinion.text)) return;
  const context = (candidate: ObservationCandidate) => [candidate.clinicalDate, candidate.bodySite, candidate.specimen, candidate.method,
    candidate.reportedAbnormalFlag, candidate.referenceRangeRaw, candidate.unitRaw, candidate.clinicalContext ?? null];
  if (stableHash(context(intake.candidate)) !== stableHash(context(opinion.candidate))) return;
  return { ...scope, intake, opinion };
}

function retainOneOpinion(reading: DirectOriginalReadingResult, match: NonNullable<ReturnType<typeof duplicateNarratives>>) {
  const { intake, opinion, page } = match;
  const retained: ObservationCandidate = { ...opinion.candidate, evidence: [...opinion.candidate.evidence,
    { sourceSpanId: intake.finding.localKey, quote: null, sourceRole: 'duplicate_source', duplicateBasis: 'report_structure' }] };
  const inventory = page.resultInventory!.map(entry => entry.sourceSpanId !== intake.finding.localKey ? entry
    : { sourceSpanId: entry.sourceSpanId, candidateKeys: [], classification: { disposition: 'duplicate_summary' as const,
      duplicateSourceSpanId: opinion.finding.localKey, evidence: [intake.heading, opinion.heading].map(source =>
        ({ sourceSpanId: source.localKey, quote: source.quote })) } });
  return { ...reading, pageReadings: [{ ...page, resultInventory: inventory }],
    extraction: { ...reading.extraction, candidates: reading.extraction.candidates
      .filter(candidate => candidate.localKey !== intake.candidate.localKey)
      .map(candidate => candidate.localKey === opinion.candidate.localKey ? retained : candidate) } };
}

/** 初读和完整图像复核均定位到同一页的双份原文时，只保存一条正文及双出处。 */
export function mergeConfirmedRasterSummaries(initial: DirectOriginalReadingResult, reading: DirectOriginalReadingResult,
  pageId: string): DirectOriginalReadingResult {
  const match = (value: DirectOriginalReadingResult) =>
    duplicateNarratives(value, pageId, new Map(value.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt])), true);
  const before = match(initial);
  const after = match(reading);
  if (!before || !after || stableHash([before.time, before.issued]) !== stableHash([after.time, after.issued])) return reading;
  const raw = (copy: typeof before.intake) => [copy.candidate.localKey, copy.heading, copy.finding, copy.text];
  return stableHash([raw(before.intake), raw(before.opinion)]) === stableHash([raw(after.intake), raw(after.opinion)])
    ? retainOneOpinion(reading, after) : reading;
}

type RasterLiteralCorrection = { reading: DirectOriginalReadingResult;
  newSourceOrigin?: { anchorKey: string; fallback: DirectOriginalReadingResult } };

async function reviewedLines(image: DirectOriginalImageMapping, targets: string[], reviewPage: ReadRasterPageReview,
  withOpinion: boolean): Promise<VisualLine[]> {
  const bytes = await readFile(image.path).catch(() => undefined);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== image.sha256) return [];
  const receipt = await reviewPage(image, targets, 'literals', withOpinion ? {
    sections: reportOpinionHeadings, timeRoles: ['检查日期或检查时间', '报告日期或报告时间']
  } : undefined);
  if (receipt?.imageSize.width !== image.width || receipt.imageSize.height !== image.height) return [];
  return receipt.lines.filter(line => Boolean(line.text.trim())).sort((a, b) =>
    Math.abs(top(a) - top(b)) < Math.min(a.bounds[3], b.bounds[3]) * 0.45 ? a.bounds[0] - b.bounds[0] : top(a) - top(b));
}

function hasUniquePrintedLiteral(lines: VisualLine[], literal: string): boolean {
  const result = compact(literal);
  // 单行同时印出数值和单位。跨栏相邻字串不能成为单位出处。
  const matching = lines.filter(line => compact(line.text).includes(result));
  return matching.length === 1 && matching[0]!.clarity === 'clear'
    && hasUniqueDirectOriginalReference(matching[0]!.text, literal);
}

function holdMisboundText(candidate: ObservationCandidate, pageId: string, sources: Sources): ObservationCandidate {
  const binding = candidate.sourceBinding;
  const ref = binding?.findingEvidence[0];
  if (candidate.value.kind !== 'text' || !candidate.value.rawText || binding?.structuredSlot || binding?.findingEvidence.length !== 1
    || !ref || candidate.issues.some(issue => issue.code === needsQualifier)) return candidate;
  const text = candidate.value.rawText;
  const own = originalExcerpt(ref, pageId, sources, 'finding');
  if (!own || compact(ref.quote ?? own.quote).includes(compact(text))) return candidate;
  const appearsElsewhere = [...sources.values()].some(other => other.localKey !== own.localKey
    && other.role === 'finding' && other.pageSourceSpanId === pageId && other.clarity === 'clear'
    && hasUniqueDirectOriginalReference(other.quote, text));
  return appearsElsewhere ? { ...candidate, issues: [...candidate.issues, {
    code: needsQualifier, message: '结果原话见于本页其他段，当前栏目出处不包含该原话。'
  }] } : candidate;
}

function truncatedOpinion(reading: DirectOriginalReadingResult, pageId: string, sources: Sources) {
  const scope = narrativeScope(reading, pageId, sources);
  if (!scope || reading.extraction.candidates.some(candidate =>
    reportOpinionHeadings.some(heading => compact(candidate.originalName) === heading))) return;
  const metadata = reading.extraction.reportMetadata!;
  const metaFields = [metadata.reportKind, metadata.title, metadata.organization, metadata.campus, metadata.department,
    metadata.reportNumber, metadata.encounterIdentifier, ...(metadata.sampleIdentifiers ?? []), ...metadata.examItems, ...metadata.times];
  const usedKeys = new Set([...reading.extraction.subject.evidence, ...metaFields.flatMap(field => field?.evidence ?? []),
    ...reading.extraction.candidates.flatMap(candidate => [...candidate.evidence, ...observationStructuredSlotEvidence(candidate),
      ...(candidate.sourceBinding?.headingEvidence ?? []), ...(candidate.sourceBinding?.findingEvidence ?? []),
      ...(candidate.clinicalContext?.conditions ?? [])])].map(ref => ref.sourceSpanId));
  const [prefix, ...others] = reading.sourceExcerpts.filter(excerpt => excerpt.pageSourceSpanId === pageId
    && excerpt.role === 'finding' && excerpt.clarity === 'clear' && !usedKeys.has(excerpt.localKey)
    && !scope.page.resultInventory?.some(item => item.sourceSpanId === excerpt.localKey && item.classification));
  return prefix && !others.length && compact(prefix.quote).length >= 8 ? { ...scope, prefix } : undefined;
}

function dateAtLabel(lines: VisualLine[], label: RegExp, expected: string): string | undefined {
  const positions = lines.flatMap((line, index) => label.test(line.text.trim()) ? [index] : []);
  if (positions.length !== 1) return;
  const index = positions[0]!;
  const line = lines[index]!;
  if (line.clarity !== 'clear') return;
  let quote = line.text.trim();
  if (!quote.replace(label, '').replace(/^\s*[:：]\s*/u, '').trim()) {
    const value = lines[index + 1];
    if (value?.clarity !== 'clear' || value.bounds[0] < line.bounds[0] + line.bounds[2]
      || Math.abs(top(value) - top(line)) > Math.min(line.bounds[3], value.bounds[3]) * 0.45) return;
    quote += '\n' + value.text.trim();
  }
  const dates = calendarDateOccurrences(quote);
  return dates.length === 1 && dates[0]!.date === expected ? quote : undefined;
}

function matchingOpinions(lines: VisualLine[], scope: NonNullable<ReturnType<typeof narrativeScope>>) {
  const examDate = dateAtLabel(lines, /^检查(?:时间|日期)/u, scope.time.value);
  const reportDate = dateAtLabel(lines, /^报告(?:时间|日期)/u, scope.issued.value);
  if (!examDate || !reportDate) return;
  const upper = textAfterHeading(lines, reportOpinionHeadings[0]);
  const lower = textAfterHeading(lines, reportOpinionHeadings[1]);
  if (!upper || !lower || compact(upper) !== compact(lower)) return;
  return { upper, lower, examDate, reportDate };
}

function restoreTruncatedOpinion(reading: DirectOriginalReadingResult, pageId: string,
  match: NonNullable<ReturnType<typeof truncatedOpinion>>, body: NonNullable<ReturnType<typeof matchingOpinions>>) {
  const full = compact(body.lower);
  const prefix = compact(match.prefix.quote);
  // 同栏连续印字的软换行可以跨越，完整词和值的字符边界仍需唯一。
  if (full.length <= prefix.length || !full.startsWith(prefix) || !hasUniqueDirectOriginalReference(full, prefix)) return reading;
  const keys = ['clinical_heading', 'opinion_heading', 'clinical_text', 'opinion_text', 'opinion', 'exam_date', 'report_date'].map(
    role => `p03_raster_${role}_${stableHash([pageId, match.prefix.localKey, role]).slice(0, 16)}`);
  if (reading.sourceExcerpts.some(source => keys.includes(source.localKey))
    || reading.extraction.candidates.some(candidate => keys.includes(candidate.localKey))) return reading;
  const [upperHeading, lowerHeading, upperFinding, lowerFinding, candidateKey, examDate, reportDate] = keys as
    [string, string, string, string, string, string, string];
  const [intakeHeading, opinionHeading] = reportOpinionHeadings;
  const excerpt = (localKey: string, role: DirectOriginalSourceExcerpt['role'], quote: string): DirectOriginalSourceExcerpt =>
    ({ localKey, pageSourceSpanId: pageId, role, quote, clarity: 'clear' });
  const finding: CandidateRef = { sourceSpanId: lowerFinding, quote: null };
  const heading: CandidateRef = { sourceSpanId: lowerHeading, quote: null };
  const candidate: ObservationCandidate = { localKey: candidateKey, originalName: opinionHeading, standardNameCandidate: null,
    value: { kind: 'text', rawText: body.lower }, unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null,
    specimen: null, method: null, bodySite: null, clinicalDate: null, issues: [],
    evidence: [finding, { sourceSpanId: upperFinding, quote: null, sourceRole: 'duplicate_source', duplicateBasis: 'report_structure' }],
    sourceBinding: { headingEvidence: [heading], findingEvidence: [finding] } };
  const resultInventory = match.page.resultInventory!.filter(item => item.sourceSpanId !== match.prefix.localKey);
  resultInventory.push({ sourceSpanId: lowerFinding, candidateKeys: [candidateKey] }, {
    sourceSpanId: upperFinding, candidateKeys: [], classification: {
      disposition: 'duplicate_summary', duplicateSourceSpanId: lowerFinding, evidence: [
        { sourceSpanId: upperHeading, quote: intakeHeading }, { sourceSpanId: lowerHeading, quote: opinionHeading }
      ]
    }
  });
  // 保留原复核的短摘录，完整正文与两处标题由同一原图分别定位。
  const sourceExcerpts = reading.sourceExcerpts.map(source => source.localKey === match.prefix.localKey
    ? { ...source, role: 'context' as const } : source);
  sourceExcerpts.push(excerpt(upperHeading, 'heading', intakeHeading), excerpt(lowerHeading, 'heading', opinionHeading),
    excerpt(upperFinding, 'finding', body.upper), excerpt(lowerFinding, 'finding', body.lower),
    excerpt(examDate, 'date', body.examDate), excerpt(reportDate, 'date', body.reportDate));
  const reportMetadata = { ...match.metadata, times: match.metadata.times.map(time => ({ ...time,
    evidence: [{ sourceSpanId: time === match.time ? examDate : reportDate, quote: null }]
  })) };
  return { ...reading, pageReadings: [{ ...match.page, resultInventory }], sourceExcerpts,
    extraction: { ...reading.extraction, reportMetadata, candidates: [...reading.extraction.candidates, candidate] } };
}

/** 同页印字足以支持时修复数值表示和意见出处。 */
export async function reconcileReviewedRasterLiterals(reading: DirectOriginalReadingResult, image: DirectOriginalImageMapping,
  reviewPage: ReadRasterPageReview): Promise<RasterLiteralCorrection> {
  if (image.rowBand) return { reading };
  const pageId = image.sourceSpanId;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const initial = reading.extraction.candidates;
  const edits = initial.map(candidate => preserveApproximation(candidate, pageId, sources));
  const match = duplicateNarratives(reading, pageId, sources);
  const partial = truncatedOpinion(reading, pageId, sources);
  const targets = [...new Set([
    ...initial.flatMap((candidate, index) => edits[index]?.visualLiteral ? [candidate.localKey] : []),
    ...(match ? [match.intake.candidate.localKey, match.opinion.candidate.localKey] : []),
    ...(partial ? [partial.prefix.localKey] : [])
  ])];
  const lines = targets.length ? await reviewedLines(image, targets, reviewPage, Boolean(match || partial)) : [];
  const candidates = initial.map((candidate, index) => {
    const edit = edits[index];
    const corrected = edit && (!edit.visualLiteral || hasUniquePrintedLiteral(lines, edit.visualLiteral))
      ? edit.replacement : candidate;
    return holdMisboundText(corrected, pageId, sources);
  });
  const next = candidates.some((candidate, index) => candidate !== initial[index])
    ? { ...reading, extraction: { ...reading.extraction, candidates } } : reading;
  const scope = match ?? partial;
  const proof = scope && matchingOpinions(lines, scope);
  if (!proof) return { reading: next };
  if (partial) {
    const restored = restoreTruncatedOpinion(next, pageId, partial, proof);
    return restored === next ? { reading: next }
      : { reading: restored, newSourceOrigin: { anchorKey: partial.prefix.localKey, fallback: next } };
  }
  if (!match || compact(proof.upper) !== compact(match.intake.text) || compact(proof.lower) !== compact(match.opinion.text)) return { reading: next };
  return { reading: retainOneOpinion(next, match) };
}
