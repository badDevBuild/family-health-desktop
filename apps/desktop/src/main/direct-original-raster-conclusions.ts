import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate, SourceManifest, SourceSpan } from '@contracts';
import { calendarDateOccurrences, hasUniqueDirectOriginalReference, resolveDirectOriginalWholeExcerptQuote, stableHash } from '@core';
import type { DirectOriginalImageMapping } from '@ingestion';
import { rasterLineInk, rasterLineRectangle, type RasterPageReview, type ReadRasterPageReview } from './direct-original-raster-review.js';

type EvidenceRef = ObservationCandidate['evidence'][number];
type VisualLine = RasterPageReview['lines'][number];
type CardLine = { line: VisualLine; parts: VisualLine[] };
type Card = { heading: VisualLine; finding: CardLine; time: CardLine; result: string; timestamp: string; day: string };

const literal = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const findingLabel = /^(?:检查|检验|诊断)结论\s*:\s*(.+)$/u;
const singleLabeledFinding = /^([^:：\r\n\u2028\u2029]+?)[\p{Zs}\t]*([:：])[\p{Zs}\t]*([^:：\r\n\u2028\u2029]+)$/u;
const issuedLabel = /^(?:报告|签发|出具)时间\s*:\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}:\d{2})$/u;
const printedTimestamp = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}:\d{2}$/u;
const clinicalTimeLabel = /^(?:检查|检验|诊断|采样|取样|采集|就诊)(?:时间|日期)\s*:/u;
const rasterSourceKey = (pageId: string, role: 'context' | 'date', quote: string) =>
  `p03_raster_source_${stableHash([pageId, role, quote]).slice(0, 40)}`;

/** 同栏报告卡的裸时刻没有独立检查标签时，不能生成检查日。 */
export function holdAliasedRasterConclusionDates(reading: DirectOriginalReadingResult, pageId: string) {
  const metadata = reading.extraction.reportMetadata;
  if (!metadata) return;
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const timestamps = metadata.times.map(time => {
    if (time.precision !== 'day' || time.evidence.length !== 1) return;
    const ref = time.evidence[0]!;
    const source = sources.get(ref.sourceSpanId);
    if (ref.sourceRole === 'duplicate_source' || source?.pageSourceSpanId !== pageId || source.role !== 'date'
      || source.clarity !== 'clear' || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote)
      || clinicalTimeLabel.test(literal(source.quote))) return;
    const quote = literal(ref.quote ?? source.quote);
    const timestamp = issuedLabel.exec(quote)?.[1] ?? (printedTimestamp.test(quote) ? quote : undefined);
    return timestamp && calendarDateOccurrences(timestamp)[0]?.date === time.value ? timestamp : undefined;
  });
  const issued = new Set(metadata.times.flatMap((time, index) =>
    time.role === 'report_issued' && timestamps[index] ? [timestamps[index]!] : []));
  const issuedDays = new Set(metadata.times.flatMap((time, index) =>
    time.role === 'report_issued' && timestamps[index] ? [time.value] : []));
  const aliases = new Set(metadata.times.flatMap((time, index) =>
    time.role === 'examined' && timestamps[index]
    && (issued.has(timestamps[index]!) || issuedDays.has(time.value)) ? [index] : []));
  if (!aliases.size) return;
  const retained = metadata.times.filter((_, index) => !aliases.has(index));
  const ambiguousDates = new Set(metadata.times.flatMap((time, index) => aliases.has(index)
    && !retained.some(other => ['sampled', 'examined', 'encounter'].includes(other.role) && other.value === time.value) ? [time.value] : []));
  const candidates = reading.extraction.candidates.filter(candidate => candidate.value.kind === 'text'
    && candidate.clinicalDate !== null && ambiguousDates.has(candidate.clinicalDate)
    && candidate.sourceBinding?.findingEvidence.some(ref => sources.get(ref.sourceSpanId)?.pageSourceSpanId === pageId));
  if (candidates.length < 2) return;
  const headings = candidates.map(candidate => {
    const ref = candidate.sourceBinding?.headingEvidence[0];
    const source = ref && sources.get(ref.sourceSpanId);
    if (candidate.sourceBinding?.headingEvidence.length !== 1 || !ref || ref.sourceRole === 'duplicate_source'
      || source?.pageSourceSpanId !== pageId || source.role !== 'heading' || source.clarity !== 'clear'
      || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote)) return;
    return literal(ref.quote ?? source.quote);
  });
  if (headings.some(heading => !heading) || new Set(headings).size !== 1) return;
  const targets = new Set(candidates.map(candidate => candidate.localKey));
  const dateRefs = new Set(metadata.times.flatMap((time, index) => aliases.has(index) ? time.evidence.map(ref => ref.sourceSpanId) : []));
  const primary = metadata.times[metadata.primaryClinicalTimeIndex ?? -1];
  const primaryIndex = primary ? retained.indexOf(primary) : -1;
  return { targets, reading: { ...reading, extraction: { ...reading.extraction,
    reportMetadata: { ...metadata, times: retained, primaryClinicalTimeIndex: primaryIndex >= 0 ? primaryIndex : null },
    candidates: reading.extraction.candidates.map(candidate => !targets.has(candidate.localKey) ? candidate : {
      ...candidate, clinicalDate: null,
      evidence: candidate.evidence.filter(ref => !dateRefs.has(ref.sourceSpanId)),
      issues: [...candidate.issues, { code: 'clinical_date_not_assignable', message: '同一时刻兼作报告时间，检查日缺少独立出处。' }]
    }) } } };
}

function cardLine(lead: VisualLine, lines: VisualLine[], pattern: RegExp): CardLine | undefined {
  if (lead.clarity !== 'clear') return;
  if (pattern.test(literal(lead.text))) return { line: lead, parts: [lead] };
  if (!literal(lead.text).endsWith(':')) return;
  const box = rasterLineRectangle(lead);
  const followers = lines.filter(line => {
    const adjacent = rasterLineRectangle(line);
    return line !== lead && adjacent.left >= box.right
      && Math.abs(adjacent.top - box.top) <= Math.min(lead.bounds[3], line.bounds[3]) * 0.4
      && adjacent.left - box.right <= lead.bounds[3] * 4;
  });
  const [follower] = followers;
  if (followers.length !== 1 || !follower || follower.clarity !== 'clear') return;
  const text = lead.text + ' ' + follower.text;
  if (!pattern.test(literal(text))) return;
  return { line: { ...lead, text }, parts: [lead, follower] };
}

function verifiedFindingText(finding: CardLine, sourceQuote: string, pageText: string) {
  const text = finding.line.text;
  if (hasUniqueDirectOriginalReference(pageText, sourceQuote)) return text;
  if (finding.parts.length === 1) {
    const original = singleLabeledFinding.exec(sourceQuote.trim());
    const reviewed = singleLabeledFinding.exec(text.trim());
    // 只对同一个已定位的行框兼容冒号两侧空白，保留标签、标点和整段结果原字。
    if (original && reviewed && original[1] === reviewed[1] && original[2] === reviewed[2] && original[3] === reviewed[3]
      && hasUniqueDirectOriginalReference(pageText, text) && hasUniqueDirectOriginalReference(pageText, reviewed[3]!)) {
      return sourceQuote.trim();
    }
    return;
  }
  if (finding.parts.length !== 2) return;
  const [label, result] = finding.parts;
  const contiguous = label!.text.trimEnd() + result!.text.trimStart();
  // 分框只改变标签与原值的交界。两框均已核实位置时才去掉拼接带来的空格。
  if (literal(contiguous) === literal(sourceQuote) && hasUniqueDirectOriginalReference(pageText, text)
    && hasUniqueDirectOriginalReference(pageText, result!.text)) return contiguous;
}

function locateRepeatedCards(receipt: RasterPageReview, title: string): Card[] | undefined {
  const lines = receipt.lines.filter(line => line.text.trim()).sort((a, b) =>
    b.bounds[1] + b.bounds[3] - a.bounds[1] - a.bounds[3]);
  const headings = lines.filter(line => literal(line.text) === title);
  if (headings.length < 2 || headings.length > 6) return;
  const left = headings[0]!.bounds[0];
  if (headings.some(line => line.clarity !== 'clear' || Math.abs(line.bounds[0] - left) > 0.025)) return;
  // 只检查同一列连续的标题、结论、报告时刻。右侧导航图标不属于该列正文。
  const column = lines.filter(line => Math.abs(line.bounds[0] - left) <= 0.025);
  const cards: Card[] = [];
  for (const heading of headings) {
    const index = column.indexOf(heading);
    const finding = column[index + 1] && cardLine(column[index + 1]!, lines, findingLabel);
    const time = column[index + 2] && cardLine(column[index + 2]!, lines, issuedLabel);
    if (!finding || !time) return;
    const result = findingLabel.exec(literal(finding.line.text))?.[1];
    const timestamp = issuedLabel.exec(literal(time.line.text))?.[1];
    const days = timestamp ? calendarDateOccurrences(timestamp) : [];
    if (!result || !timestamp || days.length !== 1) return;
    const separated = (upper: VisualLine, lower: VisualLine) => {
      const above = rasterLineRectangle(upper);
      const below = rasterLineRectangle(lower);
      // 相邻行框的中线均须落在各自独占区，之后仍须逐行核对原图的独占字带。
      return above.bottom < (below.top + below.bottom) / 2 && (above.top + above.bottom) / 2 < below.top
        && below.top - above.bottom <= Math.max(upper.bounds[3], lower.bounds[3]) * 4;
    };
    if (!separated(heading, finding.line) || !separated(finding.line, time.line)) return;
    cards.push({ heading, finding, time, result, timestamp, day: days[0]!.date });
  }
  // 核对共同文本实际覆盖的连续列。中间出现另一种栏目、读不清的字段或未证实的行就不拼接。
  const first = column.indexOf(cards[0]!.heading);
  const last = column.indexOf(cards.at(-1)!.time.parts[0]!);
  if (last - first + 1 !== cards.length * 3 || new Set(cards.map(card => card.timestamp)).size !== cards.length) return;
  return cards;
}

/** 首次上传的相同标题结果，只有原图把每个结论和各自带标签时刻逐字、逐行定位后才区分。 */
export async function bindRepeatedRasterConclusions(reading: DirectOriginalReadingResult, image: DirectOriginalImageMapping,
  targets: ReadonlySet<string>, reviewPage: ReadRasterPageReview) {
  const pageId = image.sourceSpanId;
  const page = reading.pageReadings.find(item => item.sourceSpanId === pageId);
  const metadata = reading.extraction.reportMetadata;
  if (image.rowBand || page?.status !== 'read' || !metadata?.times.length || !page.resultInventory?.length) return;
  const sources = new Map(reading.sourceExcerpts.map(item => [item.localKey, item]));
  const originalRef = (ref: EvidenceRef | undefined, roles: readonly DirectOriginalSourceExcerpt['role'][]) => {
    const source = ref && sources.get(ref.sourceSpanId);
    // 兼容回包给 primary 多写了表式标记。该标记只作保留，不能参与原件位置证明。
    if (!ref || ref.sourceRole === 'duplicate_source' || (ref.duplicateBasis != null
      && !(ref.sourceRole === 'primary' && ref.duplicateBasis === 'report_structure')) || source?.pageSourceSpanId !== pageId
      || source.clarity !== 'clear' || !roles.includes(source.role)
      || ref.quote !== null && !hasUniqueDirectOriginalReference(source.quote, ref.quote)) return;
    return source;
  };
  const entries = page.resultInventory;
  if (entries.some(entry => entry.classification) || new Set(entries.map(entry => entry.sourceSpanId)).size !== entries.length) return;
  const findings = entries.filter(entry => sources.get(entry.sourceSpanId)?.role === 'finding');
  const candidates = reading.extraction.candidates.filter(item => findings.some(entry => entry.candidateKeys.includes(item.localKey)));
  if (candidates.length < 2 || candidates.length !== findings.length || findings.some(entry => entry.candidateKeys.length !== 1)) return;

  const untrusted = candidates.flatMap(candidate => {
    const binding = candidate.sourceBinding;
    if (!targets.has(candidate.localKey) || candidate.value.kind !== 'text'
      || binding?.structuredSlot || binding?.headingEvidence.length !== 1 || binding.findingEvidence.length !== 1
      || candidate.issues.some(issue => issue.code !== 'clinical_date_not_assignable' || candidate.clinicalDate !== null)
      || candidate.clinicalContext?.conditions.length) return [];
    const heading = originalRef(binding.headingEvidence[0], ['heading']);
    const finding = originalRef(binding.findingEvidence[0], ['finding']);
    if (!heading || !finding || !findings.some(entry => entry.candidateKeys[0] === candidate.localKey && entry.sourceSpanId === finding.localKey)) return [];
    const title = literal(binding.headingEvidence[0]!.quote ?? heading.quote);
    const value = literal(candidate.value.rawText);
    const result = literal(binding.findingEvidence[0]!.quote ?? finding.quote);
    return value && (result === value || findingLabel.exec(result)?.[1] === value) ? [{ candidate, heading, title, value, finding }] : [];
  });
  if (untrusted.length !== candidates.length || new Set(untrusted.map(item => item.title)).size !== 1
    || new Set(untrusted.map(item => item.value)).size !== candidates.length) return;

  const bytes = await readFile(image.path).catch(() => undefined);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== image.sha256) return;
  const receipt = await reviewPage(image, untrusted.map(item => item.candidate.localKey), 'cards');
  if (!receipt || receipt.imageSize?.width !== image.width || receipt.imageSize.height !== image.height
    || receipt.lines.some(line => clinicalTimeLabel.test(literal(line.text)))) return;
  // 旧坐标可能使用不同原点。比较每组完整几何，不跨格式混接单个字带。
  const groups = receipt.alternativeLines ? [receipt.lines, receipt.alternativeLines] : [receipt.lines];
  const possibleCards = groups.flatMap(lines => {
    const flipped = lines.map((line): VisualLine => {
      const [x, y, width, height] = line.bounds;
      return { ...line, bounds: [x, 1 - y - height, width, height] };
    });
    return [lines, flipped].flatMap(positions => {
      const cards = locateRepeatedCards({ imageSize: receipt.imageSize, lines: positions }, untrusted[0]!.title);
      return cards?.length === candidates.length ? [{ cards, positions }] : [];
    });
  });
  const hasInk = possibleCards.length ? await rasterLineInk(bytes, receipt.imageSize).catch(() => undefined) : undefined;
  const located = new Map<string, (typeof possibleCards)[number]>();
  for (const possibility of possibleCards) {
    const rows = possibility.cards.flatMap(card => [[card.heading], card.finding.parts, card.time.parts]);
    const boxes = rows.map(row => row.map(rasterLineRectangle));
    // 松框边缘略重叠时，只检查本行独占的字带。相邻行的像素不能替代当前行的定位。
    const independentlyVisible = boxes.every((row, index) => {
      const previousBottom = boxes[index - 1] && Math.max(...boxes[index - 1]!.map(box => box.bottom));
      const nextTop = boxes[index + 1] && Math.min(...boxes[index + 1]!.map(box => box.top));
      return row.every(box => hasInk?.({ ...box, top: Math.max(box.top, previousBottom ?? 0),
        bottom: Math.min(box.bottom, nextTop ?? 1) }));
    });
    if (independentlyVisible) located.set(stableHash(rows.flat()), possibility);
  }
  if (located.size !== 1) return;
  const { cards, positions } = [...located.values()][0]!;

  const pageText = positions.map(line => line.text).join('\n');
  const matched = untrusted.map(item => {
    const possible = cards.filter(card => card.result === item.value);
    const card = possible[0];
    if (possible.length !== 1 || !card
      || item.candidate.clinicalDate !== null && item.candidate.clinicalDate !== card.day) return;
    const findingText = verifiedFindingText(card.finding, item.finding.quote, pageText);
    if (findingText) return { ...item, card, findingText };
  });
  if (!matched.every(item => item !== undefined)) return;
  const findingsByCard = new Map(matched.map(item => [item.card, item.findingText]));
  const transcript = cards.flatMap(card => [card.heading.text, findingsByCard.get(card), card.time.line.text]).join('\n');
  if (matched.some(item => !hasUniqueDirectOriginalReference(transcript, item.finding.quote))) return;

  const printedTime = (quote: string) => {
    const text = literal(quote);
    // 带标签的日期须沿用原图标签。仅归一标签冒号两侧的排版空白。
    return issuedLabel.test(text) ? text.replace(/\s*:\s*/u, ':') : text;
  };
  const dateCards = new Map<string, Card>();
  for (const time of metadata.times) {
    if (time.precision !== 'day' || !['examined', 'report_issued'].includes(time.role) || time.evidence.length !== 1) return;
    const ref = time.evidence[0]!;
    const source = originalRef(ref, ['date']);
    if (!source) return;
    const matches = cards.filter(card => {
      const allowed = [card.timestamp, printedTime(card.time.line.text)];
      return allowed.includes(printedTime(source.quote)) && allowed.includes(printedTime(ref.quote ?? source.quote)) && time.value === card.day;
    });
    if (matches.length !== 1 || dateCards.has(ref.sourceSpanId) && dateCards.get(ref.sourceSpanId) !== matches[0]) return;
    dateCards.set(ref.sourceSpanId, matches[0]!);
  }
  const candidateDates = matched.map(({ candidate }) => candidate.evidence.filter(ref => sources.get(ref.sourceSpanId)?.role === 'date'));
  const shared = candidateDates[0]?.[0];
  // 只纠正所有结论重复承接同一个无标签检查时刻的情况。各卡已有独立的日期引用时，不交换归属。
  const inheritedTime = shared && candidateDates.every(refs => refs.length === 1 && stableHash(refs[0]) === stableHash(shared))
    && metadata.times.some(time => time.role === 'examined' && stableHash(time.evidence[0]) === stableHash(shared)) ? shared : undefined;
  if (new Set(dateCards.values()).size !== cards.length || matched.some(item => item.candidate.evidence.some(ref => {
    if (sources.get(ref.sourceSpanId)?.role !== 'date' || dateCards.get(ref.sourceSpanId) === item.card) return false;
    const source = originalRef(ref, ['date']);
    return ref.sourceSpanId !== inheritedTime?.sourceSpanId || !source || !printedTimestamp.test(literal(source.quote))
      || dateCards.get(ref.sourceSpanId)?.day !== item.card.day || item.candidate.clinicalDate !== item.card.day;
  }))) return;

  // 原图已逐卡证明的标题和报告时刻保留在出处，误列为结果的项退出结果清单。
  const findingIds = new Set(findings.map(entry => entry.sourceSpanId));
  const listedTimes = new Set<Card>();
  for (const entry of entries) {
    if (findingIds.has(entry.sourceSpanId)) continue;
    const source = sources.get(entry.sourceSpanId);
    if (source?.pageSourceSpanId !== pageId || source.clarity !== 'clear') return;
    if (source.role === 'heading') {
      const matches = matched.filter(item => item.heading.localKey === source.localKey);
      const match = matches[0];
      if (matches.length !== 1 || !match || entry.candidateKeys.length !== 1
        || entry.candidateKeys[0] !== match.candidate.localKey || literal(source.quote) !== literal(match.card.heading.text)) return;
    } else if (source.role === 'date') {
      const card = dateCards.get(source.localKey);
      if (entry.candidateKeys.length || !card || listedTimes.has(card)) return;
      listedTimes.add(card);
    } else return;
  }

  const add = (role: 'context' | 'date', quote: string): DirectOriginalSourceExcerpt => ({
    localKey: rasterSourceKey(pageId, role, quote),
    pageSourceSpanId: pageId, role, quote, clarity: 'clear'
  });
  const common = add('context', transcript);
  const dates = new Map(cards.map(card => [card, add('date', card.time.line.text)]));
  const excerpts = [common, ...dates.values()];
  if (excerpts.some(item => sources.has(item.localKey))) return;
  const selected = new Map(matched.map(item => [item.candidate.localKey, item.card]));
  const bindDate = (card: Card): EvidenceRef => ({ sourceSpanId: dates.get(card)!.localKey, quote: null });
  const corrected = reading.extraction.candidates.map(candidate => {
    const card = selected.get(candidate.localKey);
    return card ? { ...candidate, clinicalDate: null,
      evidence: [...candidate.evidence.filter(ref => !dateCards.has(ref.sourceSpanId)),
        { sourceSpanId: common.localKey, quote: null }, bindDate(card)],
      issues: candidate.clinicalDate === null ? candidate.issues : [...candidate.issues,
        { code: 'clinical_date_not_assignable', message: '原图该栏目只列报告时间。' }] } : candidate;
  });
  const reportMetadata = { ...metadata, primaryClinicalTimeIndex: null,
    times: cards.map(card => ({ value: card.day, precision: 'day' as const, role: 'report_issued' as const, evidence: [bindDate(card)] })) };
  const pageReadings = entries.length === findings.length ? reading.pageReadings : reading.pageReadings.map(item =>
    item === page ? { ...page, resultInventory: findings } : item);
  return { reading: { ...reading, pageReadings, sourceExcerpts: [...reading.sourceExcerpts, ...excerpts],
    extraction: { ...reading.extraction, reportMetadata, candidates: corrected } }, added: excerpts.map(item => item.localKey) };
}

type PublishedConclusion = { valueKind: string; rawText: string; evidence: readonly { sourceSpanId: string }[] };

/** 仅识别同原件内由本地原图证明添加的共同段落和时刻引用。 */
function checkedRasterQuote(span: SourceSpan | undefined, manifest: SourceManifest, pageId: string, role: 'context' | 'date') {
  const model = span?.modelEvidence;
  if (!span || !model || model.role !== role || model.inputKind !== 'image' || model.parentSourceSpanId !== pageId || !span.quote) return;
  const key = rasterSourceKey(pageId, role, span.quote);
  const known = [key, key.replace(/^p03_/u, '')].some(localKey => {
  const id = `model-original-${stableHash({ documentId: span.documentId, originalSha256: manifest.sha256,
    parentId: pageId, localKey, receipt: { threadId: model.threadId, turnId: model.turnId }, quote: span.quote, role }).slice(0, 40)}`;
    return id === span.id;
  });
  if (known && resolveDirectOriginalWholeExcerptQuote(manifest, span.documentId, span.id) !== null) return span.quote;
}

/** 老回包有时只提取同卡结论末段。已发布完整原句时，重读不因名称或值类型变化再加一次。 */
export function holdPreviouslyVerifiedRasterConclusions(reading: DirectOriginalReadingResult, manifest: SourceManifest,
  pageId: string, existing: readonly PublishedConclusion[]): DirectOriginalReadingResult {
  if (!manifest.mediaType.startsWith('image/') || existing.length < 2) return reading;
  const spans = new Map(manifest.spans.map(span => [span.id, span]));
  const verified = new Map<string, string[]>();
  for (const row of existing) {
    if (row.valueKind !== 'text') continue;
    const context = row.evidence.flatMap(ref => checkedRasterQuote(spans.get(ref.sourceSpanId), manifest, pageId, 'context') ?? []);
    const timestamps = row.evidence.flatMap(ref => checkedRasterQuote(spans.get(ref.sourceSpanId), manifest, pageId, 'date') ?? []);
    if (context.length !== 1 || timestamps.length !== 1) continue;
    const timestamp = issuedLabel.exec(literal(timestamps[0]!))?.[1];
    const lines = context[0]!.split('\n');
    const timeIndex = lines.findIndex((line, index) => index % 3 === 2 && literal(line) === literal(timestamps[0]!));
    if (!timestamp || timeIndex < 0 || lines.length < 6 || lines.length % 3 !== 0
      || !hasUniqueDirectOriginalReference(context[0]!, timestamps[0]!)
      || findingLabel.exec(literal(lines[timeIndex - 1]!))?.[1] !== literal(row.rawText)) continue;
    verified.set(timestamp, [...verified.get(timestamp) ?? [], row.rawText]);
  }
  if (verified.size < 2) return reading;
  const excerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const candidates = reading.extraction.candidates.map(candidate => {
    const code = 'blocking_source_binding_ambiguous';
    if (candidate.value.kind !== 'qualitative' || candidate.sourceBinding?.structuredSlot || candidate.issues.some(issue => issue.code === code)) return candidate;
    const references = candidate.sourceBinding?.findingEvidence ?? candidate.evidence;
    const ref = references[0];
    const source = ref && excerpts.get(ref.sourceSpanId);
    if (references.length !== 1 || !ref || ref.sourceRole === 'duplicate_source' || ref.quote !== null
      || source?.pageSourceSpanId !== pageId || source.clarity !== 'clear' || source.role !== 'finding') return candidate;
    const lines = source.quote.trim().split(/\r?\n/u);
    if (lines.length !== 2) return candidate;
    const timestamp = issuedLabel.exec(literal(lines[1]!))?.[1];
    const conclusion = /(?:检查|检验|诊断)结论\s*:\s*(.+)$/u.exec(literal(lines[0]!))?.[1];
    const report = timestamp && verified.get(timestamp);
    if (!conclusion || !report || report.length !== 1 || !hasUniqueDirectOriginalReference(conclusion, candidate.value.rawText)
      || !hasUniqueDirectOriginalReference(report[0]!, candidate.value.rawText)) return candidate;
    return { ...candidate, issues: [...candidate.issues,
      { code, message: '这条旧式短结论与已存结论指向同一报告栏目。' }] };
  });
  return candidates.some((candidate, index) => candidate !== reading.extraction.candidates[index])
    ? { ...reading, extraction: { ...reading.extraction, candidates } } : reading;
}
