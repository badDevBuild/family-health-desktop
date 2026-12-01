import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import { calendarDateOccurrences, hasUniqueDirectOriginalReference, isDirectOriginalConditionSourceRole, normalizeCalendarDate,
  numericValueConsistent, stableHash } from '@core';

const compact = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');
const periodLabel = '监测(?:时间|时段|区间|周期)';
const dateText = String.raw`\d{4}[/-]\d{1,2}[/-]\d{1,2}`;
const rangeText = `(${periodLabel}:(${dateText})[-~～至–—](${dateText}))`;
const header = new RegExp(`^${rangeText}(?:((?:报告生成|报告|出具|签发)时间):(${dateText}))?$`, 'u');
const markedPeriod = new RegExp(`${periodLabel}:`, 'gu');
const spacingMarker = new RegExp(`(?<=[ \\t])${String.fromCharCode(1)}(?=[ \\t])`, 'gu');
const independentDay = {
  sampled: new RegExp(`^(?:采样|采集|取材)(?:时间|日期):(${dateText})(?:[T ]?\\d{1,2}:\\d{2}(?::\\d{2})?)?$`, 'u'),
  examined: new RegExp(`^(?:检查|受检|检测)(?:时间|日期):(${dateText})(?:[T ]?\\d{1,2}:\\d{2}(?::\\d{2})?)?$`, 'u'),
  report_issued: new RegExp(`^(?:报告生成|报告|出具|签发)(?:时间|日期):(${dateText})(?:[T ]?\\d{1,2}:\\d{2}(?::\\d{2})?)?$`, 'u')
};

const metrics: readonly { name: RegExp; label: string; unit: string }[] = [
  { name: /^预估糖化血红蛋白(?:eHbA1c|\(eHbA1c\))?$/iu, label: '预估糖化血红蛋白', unit: '%' },
  { name: /^平均葡萄糖值(?:MG|\(MG\))?$/iu, label: '平均葡萄糖值', unit: 'mmol/L' },
  { name: /^葡萄糖标准差(?:SD|\(SD\))?$/iu, label: '葡萄糖标准差', unit: 'mmol/L' },
  ...['高', '正常', '低'].map(label => ({
    name: new RegExp(`^(?:葡萄糖目标范围内时间\\(TIR\\)[-:]?|TIR[-:]?)${label}$`, 'iu'), label, unit: '%'
  }))
];

function measurementIdentity(candidate: ObservationCandidate): string {
  return stableHash({
    name: candidate.originalName, value: candidate.value, unit: candidate.unitRaw, range: candidate.referenceRangeRaw,
    flag: candidate.reportedAbnormalFlag, bodySite: candidate.bodySite, specimen: candidate.specimen, method: candidate.method
  });
}

function monitoringHeader(text: string) {
  const native = text.replace(spacingMarker, ' ');
  if ([...compact(native).matchAll(markedPeriod)].length !== 1) return;
  const lines = native.split(/\r?\n/u).map(compact);
  const matches = lines.flatMap(line => {
    const match = header.exec(line);
    return match ? [match] : [];
  });
  if (matches.length !== 1) return;
  const match = matches[0]!;
  const start = normalizeCalendarDate(match[2]!);
  const end = normalizeCalendarDate(match[3]!);
  const issued = match[5] && normalizeCalendarDate(match[5]);
  if (!start || !end || start >= end || match[5] && !issued || issued && issued < end) return;
  return { native, period: match[1]!, start, end, issued: issued || null,
    issueReference: match[4] && match[5] ? `${match[4]}:${match[5]}` : null };
}

type Time = NonNullable<DirectOriginalReadingResult['extraction']['reportMetadata']>['times'][number];
type Evidence = ObservationCandidate['evidence'][number];

function clearPageReference(ref: Evidence | undefined, sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>, page: string) {
  const source = ref && sources.get(ref.sourceSpanId);
  if (!ref || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
    || source?.pageSourceSpanId !== page || source.clarity !== 'clear') return;
  const quote = ref.quote ?? source.quote;
  if (hasUniqueDirectOriginalReference(source.quote, quote)) return { source, quote };
}

/** 监测起止日期属于整页汇总。已复核同一原句时，保留区间并移除误用的起止点。 */
export function preserveReportMonitoringWindow(reviewed: DirectOriginalReadingResult,
  initial: DirectOriginalReadingResult): DirectOriginalReadingResult {
  const [page] = reviewed.pageReadings;
  const [beforePage] = initial.pageReadings;
  const metadata = reviewed.extraction.reportMetadata;
  if (!metadata || !page || page.status !== 'read' || beforePage?.status !== 'read'
    || initial.documentId !== reviewed.documentId || reviewed.pageReadings.length !== 1 || initial.pageReadings.length !== 1
    || page.sourceSpanId !== beforePage.sourceSpanId) return reviewed;
  const pageId = page.sourceSpanId;
  const sources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const earlierSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const windows = reviewed.sourceExcerpts.flatMap(source => {
    if (source.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'date'
      || stableHash(earlierSources.get(source.localKey)) !== stableHash(source)) return [];
    const proof = monitoringHeader(source.quote);
    return proof && compact(source.quote) === proof.period ? [{ source, proof }] : [];
  });
  if (windows.length !== 1) return reviewed;
  const { source, proof } = windows[0]!;
  const endpoint = (time: Time, excerpts: typeof sources) =>
    (time.role === 'sampled' || time.role === 'examined') && time.precision === 'day'
    && [proof.start, proof.end].some(day => day === normalizeCalendarDate(time.value)) && time.evidence.length === 1
    && time.evidence.every(ref => {
      const linked = clearPageReference(ref, excerpts, pageId);
      return linked?.source.localKey === source.localKey && compact(linked.quote) === proof.period;
    });
  const times = metadata.times.filter(time => !endpoint(time, sources));
  if (times.length === metadata.times.length || !initial.extraction.reportMetadata?.times.some(time => endpoint(time, earlierSources))) return reviewed;
  const primary = metadata.primaryClinicalTimeIndex;
  const primaryTime = primary == null ? undefined : metadata.times[primary];
  if (primary != null && !primaryTime) return reviewed;
  const primaryIndex = primaryTime ? times.indexOf(primaryTime) : -1;
  const nextMetadata = { ...metadata, times, primaryClinicalTimeIndex: primaryIndex < 0 ? null : primaryIndex };
  const datedReadings = { ...reviewed, extraction: { ...reviewed.extraction, reportMetadata: nextMetadata } };

  // 有独立点日期或多个时间范围时，无法把同一段监测时间追加到整页指标。
  if (times.length !== 1 || times[0]!.role !== 'report_issued' || times[0]!.precision !== 'day'
    || times[0]!.evidence.length !== 1 || reviewed.extraction.coveredSourceSpanIds.join() !== pageId
    || initial.extraction.coveredSourceSpanIds.join() !== pageId) return datedReadings;
  const issued = clearPageReference(times[0]!.evidence[0], sources, pageId);
  if (issued?.source.role !== 'date') return datedReadings;
  const issuedLiteral = independentDay.report_issued.exec(compact(issued.quote));
  const day = issuedLiteral && normalizeCalendarDate(issuedLiteral[1]!);
  if (!day || day !== normalizeCalendarDate(times[0]!.value) || day < proof.end
    || stableHash(earlierSources.get(issued.source.localKey)) !== stableHash(issued.source)) return datedReadings;
  const originals = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const findings = new Set<string>();
  const allResults = reviewed.extraction.candidates.every(candidate => {
    const original = originals.get(candidate.localKey);
    const refs = candidate.sourceBinding?.findingEvidence;
    if (!original || original.clinicalDate !== null || candidate.clinicalDate !== null || candidate.value.kind !== 'numeric'
      || measurementIdentity(candidate) !== measurementIdentity(original) || !numericValueConsistent(candidate)
      || refs?.length !== 1 || original.sourceBinding?.findingEvidence.length !== 1
      || stableHash(candidate.clinicalContext ?? null) !== stableHash(original.clinicalContext ?? null)) return false;
    const finding = clearPageReference(refs[0], sources, pageId);
    const priorFinding = clearPageReference(original.sourceBinding.findingEvidence[0], earlierSources, pageId);
    if (!finding || finding.source.role !== 'finding' || findings.has(finding.source.localKey)
      || !priorFinding || stableHash(priorFinding) !== stableHash(finding)
      || !hasUniqueDirectOriginalReference(finding.quote, candidate.value.rawText)) return false;
    const context = candidate.clinicalContext;
    if (context && (context.status !== 'complete' || context.conditions.some(ref => {
      const condition = clearPageReference(ref, sources, pageId);
      return !condition || !isDirectOriginalConditionSourceRole(condition.source.role)
        || stableHash(condition) !== stableHash(clearPageReference(ref, earlierSources, pageId))
        || ref.sourceSpanId !== source.localKey && calendarDateOccurrences(condition.quote).length > 0;
    }))) return false;
    const matched = [beforePage, page].every(current => {
      const entries = current.resultInventory?.filter(item =>
        item.sourceSpanId === finding.source.localKey || item.candidateKeys.includes(candidate.localKey));
      return entries?.length === 1 && entries[0]!.sourceSpanId === finding.source.localKey
        && !entries[0]!.classification && entries[0]!.candidateKeys.join() === candidate.localKey;
    });
    if (matched) findings.add(finding.source.localKey);
    return matched;
  });
  if (!allResults || !findings.size || originals.size !== findings.size
    || [beforePage, page].some(current => current.resultInventory?.some(item =>
      item.candidateKeys.length && !findings.has(item.sourceSpanId)))) return datedReadings;
  const candidates = datedReadings.extraction.candidates.map(candidate => {
    const existing = candidate.clinicalContext;
    if (existing?.conditions.some(ref => ref.sourceSpanId === source.localKey
      && compact(ref.quote) === proof.period)) return candidate;
    return { ...candidate, clinicalContext: { version: 1 as const, status: 'complete' as const,
      conditions: [...existing?.conditions ?? [], { sourceSpanId: source.localKey, quote: source.quote }] } };
  });
  return { ...datedReadings, extraction: { ...datedReadings.extraction, candidates } };
}

/** 两次完整读图都确认同一页的区间和值时，可以保留区间引用。真实点日期须另有自己的日期标签。 */
export function restoreReviewedMonitoringPeriod(reviewed: DirectOriginalReadingResult,
  initial: DirectOriginalReadingResult): DirectOriginalReadingResult {
  const [beforePage] = initial.pageReadings;
  const [page] = reviewed.pageReadings;
  const metadata = reviewed.extraction.reportMetadata;
  const beforeMetadata = initial.extraction.reportMetadata;
  if (!page || page.status !== 'read' || initial.documentId !== reviewed.documentId
    || initial.pageReadings.length !== 1 || reviewed.pageReadings.length !== 1
    || beforePage?.status !== 'read' || beforePage.sourceSpanId !== page.sourceSpanId || !metadata || !beforeMetadata) return reviewed;
  const sources = new Map(reviewed.sourceExcerpts.map(source => [source.localKey, source]));
  const earlierSources = new Map(initial.sourceExcerpts.map(source => [source.localKey, source]));
  const original = new Map(initial.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const initialContext = initial.extraction.candidates[0]?.clinicalContext;
  const condition = initialContext?.conditions[0];
  if (initialContext?.status !== 'complete' || initialContext.conditions.length !== 1 || !condition
    || original.size !== initial.extraction.candidates.length || original.size !== reviewed.extraction.candidates.length) return reviewed;
  const dateEvidence = clearPageReference(condition, sources, page.sourceSpanId);
  const oldDateSource = earlierSources.get(condition.sourceSpanId);
  const proof = dateEvidence && monitoringHeader(dateEvidence.quote);
  if (!dateEvidence || !isDirectOriginalConditionSourceRole(dateEvidence.source.role) || !proof
    || compact(dateEvidence.quote) !== proof.period || stableHash(oldDateSource) !== stableHash(dateEvidence.source)) return reviewed;
  const dateType = (time: Time, excerpts: typeof sources) => {
    if (time.precision !== 'day' || time.evidence.length !== 1) return;
    const ref = clearPageReference(time.evidence[0], excerpts, page.sourceSpanId);
    if (ref?.source.role !== 'date') return;
    const printed = compact(ref.quote);
    const day = normalizeCalendarDate(time.value);
    const pointRole = time.role === 'sampled' || time.role === 'examined';
    if (pointRole && ref.source.localKey === condition.sourceSpanId && printed === proof.period
      && (day === proof.start || day === proof.end)) return { kind: 'endpoint', day, quote: printed, sourceId: ref.source.localKey };
    if (time.role !== 'sampled' && time.role !== 'examined' && time.role !== 'report_issued') return;
    const point = independentDay[time.role].exec(printed);
    if (!point || !day || normalizeCalendarDate(point[1]!) !== day) return;
    return { kind: time.role, day, quote: printed, sourceId: ref.source.localKey };
  };
  const olderTimes = beforeMetadata.times.map(time => dateType(time, earlierSources));
  const times = metadata.times.map(time => dateType(time, sources));
  const primary = metadata.primaryClinicalTimeIndex;
  const chosenTime = primary == null ? undefined : times[primary];
  const dateConflict = times.some(time => !time) || olderTimes.some(time => !time)
    || stableHash(times.filter(time => time?.kind !== 'endpoint')) !== stableHash(olderTimes.filter(time => time?.kind !== 'endpoint'))
    || primary != null && (!chosenTime || chosenTime.kind === 'report_issued');
  const finding = (candidate: ObservationCandidate, excerpts: typeof sources, inventory: typeof page.resultInventory) => {
    const refs = candidate.sourceBinding?.findingEvidence ?? candidate.evidence.filter(ref => excerpts.get(ref.sourceSpanId)?.role === 'finding');
    if (refs.length !== 1) return;
    const linked = clearPageReference(refs[0], excerpts, page.sourceSpanId);
    if (!linked || linked.source.role !== 'finding' || !candidate.value.rawText
      || !hasUniqueDirectOriginalReference(linked.quote, candidate.value.rawText)) return;
    const entries = inventory?.filter(item => item.sourceSpanId === linked.source.localKey || item.candidateKeys.includes(candidate.localKey));
    return entries?.length === 1 && entries[0]!.sourceSpanId === linked.source.localKey && !entries[0]!.classification
      && entries[0]!.candidateKeys.length === 1 && entries[0]!.candidateKeys[0] === candidate.localKey ? linked : undefined;
  };
  const uniquelyBound = new Set<string>();
  let unresolved = false;
  const candidates = reviewed.extraction.candidates.map(candidate => {
    const earlier = original.get(candidate.localKey);
    if (!earlier || candidate.value.kind !== 'numeric' || measurementIdentity(earlier) !== measurementIdentity(candidate)
      || stableHash(earlier.clinicalContext) !== stableHash(initialContext)) return candidate;
    const before = finding(earlier, earlierSources, beforePage.resultInventory);
    const after = finding(candidate, sources, page.resultInventory);
    if (!before || !after || uniquelyBound.has(after.source.localKey) || stableHash(before) !== stableHash(after)) return candidate;
    uniquelyBound.add(after.source.localKey);
    const context = candidate.clinicalContext;
    const pointDate = candidate.clinicalDate;
    const validPoint = pointDate === null || times.some(time => time?.day === pointDate
      && (time.kind === 'sampled' || time.kind === 'examined')
      && candidate.evidence.some(ref => {
        const linked = clearPageReference(ref, sources, page.sourceSpanId);
        return linked?.source.localKey === time.sourceId && compact(linked.quote) === time.quote;
      }));
    if (dateConflict || earlier.clinicalDate !== pointDate || !validPoint
      || context && (context.status !== 'complete' || context.conditions.length && stableHash(context) !== stableHash(initialContext))) {
      unresolved = true;
      return candidate.issues.some(issue => issue.code === 'blocking_source_unclear') ? candidate : { ...candidate,
        issues: [...candidate.issues, { code: 'blocking_source_unclear' as const, message: '监测区间与独立日期的出处需核对。' }] };
    }
    return context?.conditions.length ? candidate : { ...candidate, clinicalContext: initialContext };
  });
  if (uniquelyBound.size !== reviewed.extraction.candidates.length) return reviewed;
  const remaining = metadata.times.filter((_, index) => times[index]?.kind !== 'endpoint');
  const cutoff = primary == null ? primary : remaining.indexOf(metadata.times[primary]!);
  const reportMetadata = unresolved || remaining.length === metadata.times.length ? metadata
    : { ...metadata, times: remaining, ...(cutoff === undefined ? {} : { primaryClinicalTimeIndex: cutoff === -1 ? null : cutoff }) };
  return candidates.some((candidate, index) => candidate !== reviewed.extraction.candidates[index]) || reportMetadata !== metadata
    ? { ...reviewed, extraction: { ...reviewed.extraction, candidates, reportMetadata } } : reviewed;
}

/** 监测区间的端点需要独立日期标签才能承担单次采样或检查角色。 */
export function removePdfMonitoringEndpointTimes(reading: DirectOriginalReadingResult, pages: ReadonlyMap<string, string>) {
  const [page] = reading.pageReadings;
  const metadata = reading.extraction.reportMetadata;
  if (!metadata?.times.length || reading.pageReadings.length !== 1 || !page || page.status !== 'read'
    || pages.size !== 1 || reading.extraction.coveredSourceSpanIds.join() !== page.sourceSpanId) return;
  const native = pages.get(page.sourceSpanId);
  const proof = native && monitoringHeader(native);
  if (!proof || compact(proof.native).split(proof.period).length !== 2) return;
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const times = metadata.times.filter(time => {
    if (time.role !== 'sampled' && time.role !== 'examined' || time.precision !== 'day' || time.evidence.length !== 1) return true;
    const date = normalizeCalendarDate(time.value);
    if (date !== proof.start && date !== proof.end) return true;
    const [ref] = time.evidence;
    const source = ref && sources.get(ref.sourceSpanId);
    if (!ref || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || source?.role !== 'date' || source.clarity !== 'clear' || source.pageSourceSpanId !== page.sourceSpanId) return true;
    const quote = ref.quote ?? source.quote;
    return compact(quote) !== proof.period || !hasUniqueDirectOriginalReference(source.quote, quote);
  });
  if (times.length === metadata.times.length) return;
  const selected = metadata.primaryClinicalTimeIndex;
  const primary = selected == null ? null : metadata.times[selected];
  if (selected != null && !primary) return;
  const index = primary ? times.indexOf(primary) : selected;
  return { ...reading, extraction: { ...reading.extraction,
    reportMetadata: { ...metadata, times, ...(index === undefined ? {} : { primaryClinicalTimeIndex: index === -1 ? null : index }) } } };
}

function exactPeriodTimeReferences(metadata: DirectOriginalReadingResult['extraction']['reportMetadata'],
  condition: { sourceSpanId: string; quote: string }, proof: NonNullable<ReturnType<typeof monitoringHeader>>,
  sources: ReadonlyMap<string, DirectOriginalSourceExcerpt>) {
  if (!metadata) return;
  let periodDateIndex: number | null = null;
  for (const [index, time] of metadata.times.entries()) {
    if (time.precision !== 'day' || time.evidence.length !== 1) return;
    const ref = time.evidence[0]!;
    const source = sources.get(ref.sourceSpanId);
    if (ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null || source?.role !== 'date' || source.clarity !== 'clear'
      || source.pageSourceSpanId !== sources.get(condition.sourceSpanId)?.pageSourceSpanId) return;
    const quote = ref.quote ?? source.quote;
    if (!hasUniqueDirectOriginalReference(source.quote, quote)) return;
    const day = normalizeCalendarDate(time.value);
    if (time.role === 'sampled' && day === proof.start && ref.sourceSpanId === condition.sourceSpanId
      && compact(quote) === proof.period && periodDateIndex === null) {
      periodDateIndex = index;
    } else if (time.role !== 'report_issued' || !proof.issued || !proof.issueReference
      || day !== proof.issued || compact(quote) !== proof.issueReference) return;
  }
  // 主临床日期只能在它独占引用已核实的完整区间时一同清除。
  if (metadata.primaryClinicalTimeIndex !== null && metadata.primaryClinicalTimeIndex !== periodDateIndex) return;
  return { periodDateIndex };
}

/** 只恢复同一张 CGM 摘要页上，初读和原生文字均证明有共同监测范围的现有项目。 */
export function restoreCgmMonitoringPeriod(reading: DirectOriginalReadingResult, firstReading: DirectOriginalReadingResult,
  pages: ReadonlyMap<string, string>): DirectOriginalReadingResult | undefined {
  if (reading.documentId !== firstReading.documentId || reading.extraction.documentId !== reading.documentId
    || firstReading.extraction.documentId !== firstReading.documentId
    || reading.extraction.candidates.length !== metrics.length || firstReading.extraction.candidates.length !== metrics.length
    || reading.pageReadings.length !== 1 || firstReading.pageReadings.length !== 1 || pages.size !== 1) return;
  const page = reading.pageReadings[0]!;
  const firstPage = firstReading.pageReadings[0]!;
  const text = pages.get(page.sourceSpanId);
  if (!text || page.status !== 'read' || firstPage.status !== 'read' || firstPage.sourceSpanId !== page.sourceSpanId
    || firstReading.extraction.coveredSourceSpanIds.join() !== page.sourceSpanId
    || reading.extraction.coveredSourceSpanIds.join() !== page.sourceSpanId) return;
  const proof = monitoringHeader(text);
  if (!proof) return;
  // PDF 常把同一个汉字词组拆成连续字形。只忽略兼容字形和布局空白，整段仍须唯一逐字出现。
  const nativeText = compact(proof.native);
  if (!/(?:动态|连续)(?:葡萄糖|血糖)(?:评估|监测)报告/u.test(nativeText)) return;

  const initial = new Map(firstReading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const initialSources = new Map(firstReading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const context = firstReading.extraction.candidates[0]?.clinicalContext;
  const condition = context?.conditions[0];
  const source = condition && sources.get(condition.sourceSpanId);
  const initialSource = condition && initialSources.get(condition.sourceSpanId);
  if (!context || !condition || context.status !== 'complete' || context.conditions.length !== 1 || compact(condition.quote) !== proof.period
    || !hasUniqueDirectOriginalReference(proof.native, condition.quote) || !source
    || source.pageSourceSpanId !== page.sourceSpanId || source.clarity !== 'clear' || !isDirectOriginalConditionSourceRole(source.role)
    || !initialSource || stableHash(source) !== stableHash(initialSource)
    || !source.quote.includes(condition.quote) || !hasUniqueDirectOriginalReference(source.quote, condition.quote)) return;

  const previousDates = exactPeriodTimeReferences(firstReading.extraction.reportMetadata, condition, proof, initialSources);
  const reviewedDates = exactPeriodTimeReferences(reading.extraction.reportMetadata, condition, proof, sources);
  if (!previousDates || !reviewedDates) return;
  const slots = new Set<number>();
  const resultSources = new Set<string>();
  for (const candidate of reading.extraction.candidates) {
    const before = initial.get(candidate.localKey);
    const beforeContext = before?.clinicalContext;
    const afterContext = candidate.clinicalContext;
    const references = candidate.sourceBinding?.findingEvidence
      ?? candidate.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'finding');
    const ref = references?.[0];
    const excerpt = ref && sources.get(ref.sourceSpanId);
    const slot = metrics.findIndex(metric => metric.name.test(compact(candidate.originalName)));
    const metric = metrics[slot];
    if (!before || !beforeContext || stableHash(beforeContext) !== stableHash(context)
      || afterContext && (afterContext.status !== 'complete'
        || afterContext.conditions.length > 0 && stableHash(afterContext) !== stableHash(context))
      || before.clinicalDate !== null || candidate.clinicalDate !== null || candidate.value.kind !== 'numeric'
      || candidate.value.comparator !== 'eq' || measurementIdentity(candidate) !== measurementIdentity(before)
      || !metric || slots.has(slot) || candidate.unitRaw !== metric.unit
      || !ref || references.length !== 1 || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null
      || !excerpt || excerpt.role !== 'finding' || excerpt.clarity !== 'clear' || excerpt.pageSourceSpanId !== page.sourceSpanId
      || resultSources.has(excerpt.localKey)
      || !before.sourceBinding?.findingEvidence.some(old => old.sourceSpanId === ref.sourceSpanId
        && old.sourceRole !== 'duplicate_source' && old.duplicateBasis == null)
      || !compact(excerpt.quote).startsWith(metric.label)
      || !hasUniqueDirectOriginalReference(excerpt.quote, candidate.value.rawText)
      || nativeText.split(compact(excerpt.quote)).length !== 2
      || !page.resultInventory?.some(entry => entry.sourceSpanId === ref.sourceSpanId
        && !entry.classification && entry.candidateKeys.length === 1 && entry.candidateKeys[0] === candidate.localKey)) return;
    slots.add(slot);
    resultSources.add(excerpt.localKey);
  }
  if (page.resultInventory?.length !== metrics.length || firstPage.resultInventory?.length !== metrics.length) return;

  const metadata = reading.extraction.reportMetadata!;
  const candidates = reading.extraction.candidates.map(candidate => ({
    ...candidate, clinicalContext: candidate.clinicalContext?.conditions.length ? candidate.clinicalContext : context
  }));
  const { periodDateIndex } = reviewedDates;
  if (reading.extraction.candidates.every(candidate => candidate.clinicalContext?.conditions.length)
    && periodDateIndex === null) return;
  // 区间首日只有范围证据，不能保留为一个采样点。报告出具日期有独立的原文标签。
  return { ...reading, extraction: { ...reading.extraction, candidates,
    reportMetadata: periodDateIndex === null ? metadata : { ...metadata, primaryClinicalTimeIndex: null,
      times: metadata.times.filter((_, index) => index !== periodDateIndex) } } };
}
