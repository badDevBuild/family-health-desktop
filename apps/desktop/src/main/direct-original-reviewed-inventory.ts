import type { DirectOriginalReadingResult, ObservationCandidate } from '@contracts';
import { hasUniqueDirectOriginalReference, normalizedDirectOriginalAbnormalFlag, numericValueConsistent, parseDirectOriginalPrintedNumber, stableHash } from '@core';

type Correction = { candidate: ObservationCandidate; proof: string; inventorySource: string };

const typeset = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

/** 核对项目名后紧随的完整结果、单位及可选参考栏；不从范围或邻栏截取同字数字。 */
function printedRowMatches(candidate: ObservationCandidate, text: string): boolean {
  if (candidate.value.kind !== 'numeric' || candidate.specimen || candidate.method || candidate.bodySite) return false;
  const row = typeset(text);
  const raw = typeset(candidate.value.rawText);
  const unit = candidate.unitRaw && typeset(candidate.unitRaw);
  const results = unit && parseDirectOriginalPrintedNumber(raw)
    ? [`${raw} (${unit})`, `${raw}(${unit})`, `${raw} ${unit}`, `${raw}${unit}`] : [raw];
  const name = typeset(candidate.originalName);
  const reference = candidate.referenceRangeRaw && typeset(candidate.referenceRangeRaw);
  const flag = normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag);
  return results.some(result => {
    const prefix = `${name} ${result}`;
    if (row !== prefix && !row.startsWith(prefix + ' ')) return false;
    let tail = row.slice(prefix.length).trim();
    if (reference) {
      const ending = [reference, `(${reference})`].find(form => tail === form || tail.endsWith(' ' + form));
      if (!ending) return false;
      tail = tail.slice(0, -ending.length).trimEnd();
    }
    return !tail ? flag == null : flag != null && normalizedDirectOriginalAbnormalFlag(tail) === flag;
  });
}

/** 只使用模型已分别给出的清单、项目、结果引文；编号修正必须能逐字复验。 */
function numericInventoryCorrections(reading: DirectOriginalReadingResult) {
  const corrections = new Map<string, Correction>();
  const [page] = reading.pageReadings;
  if (reading.pageReadings.length !== 1 || page?.status !== 'read' || !page.resultInventory?.length) return corrections;
  const candidates = new Map(reading.extraction.candidates.map(candidate => [candidate.localKey, candidate]));
  const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
  const findings = reading.sourceExcerpts.filter(source => source.pageSourceSpanId === page.sourceSpanId
    && (source.role === 'finding' || source.role === 'instruction'));
  const quoteCounts = new Map<string, number>();
  for (const source of findings) quoteCounts.set(source.quote, (quoteCounts.get(source.quote) ?? 0) + 1);
  const uses = new Map<string, number>();
  const counted = new Set<string>();
  for (const item of page.resultInventory) {
    if (counted.has(item.sourceSpanId)) return corrections;
    counted.add(item.sourceSpanId);
    for (const key of item.candidateKeys) uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  for (const item of page.resultInventory) {
    const key = item.candidateKeys[0];
    if (!key || item.classification || item.candidateKeys.length !== 1 || uses.get(key) !== 1) continue;
    const candidate = candidates.get(key);
    const enumerated = sources.get(item.sourceSpanId);
    if (!candidate || candidate.value.kind !== 'numeric' || !numericValueConsistent(candidate)
      || !enumerated || enumerated.pageSourceSpanId !== page.sourceSpanId || enumerated.clarity !== 'clear'
      || candidate.sourceBinding?.structuredSlot || candidate.evidence.length !== 1) continue;
    const ref = candidate.evidence[0]!;
    const source = sources.get(ref.sourceSpanId);
    if (!source || ref.sourceRole === 'duplicate_source' || ref.duplicateBasis != null || source.clarity !== 'clear'
      || source.pageSourceSpanId !== page.sourceSpanId) continue;
    const binding = candidate.sourceBinding;
    const proof = () => stableHash({ candidate, item, enumerated, source });
    if (!binding && candidates.size === 1 && page.resultInventory.length === 1 && findings.length === 1
      && enumerated.role === 'heading' && enumerated.quote === candidate.originalName && source.role === 'finding'
      && source.quote === candidate.value.rawText && (ref.quote === null || ref.quote === source.quote)
      && printedRowMatches(candidate, `${enumerated.quote} ${source.quote}`)) {
      // 单项卡片已把唯一结果逐字摘出，但盘点指向它的项目标题。
      corrections.set(key, { proof: proof(), inventorySource: source.localKey, candidate: { ...candidate,
        sourceBinding: { headingEvidence: [{ sourceSpanId: enumerated.localKey, quote: enumerated.quote }], findingEvidence: [ref] } } });
      continue;
    }
    if (!binding || binding.findingEvidence.length !== 1 || stableHash(binding.findingEvidence[0]) !== stableHash(ref)
      || source.role !== 'heading' || !binding.headingEvidence.some(heading => heading.sourceSpanId === source.localKey
        && heading.sourceRole !== 'duplicate_source' && (heading.quote === source.quote || heading.quote === null))
      || enumerated.role !== 'finding' || quoteCounts.get(enumerated.quote) !== 1 || ref.quote !== enumerated.quote
      || /[\r\n]/u.test(enumerated.quote) || source.quote.includes(enumerated.quote)
      || !hasUniqueDirectOriginalReference(enumerated.quote, candidate.originalName)
      || !hasUniqueDirectOriginalReference(enumerated.quote, candidate.value.rawText)
      || !printedRowMatches(candidate, enumerated.quote)) continue;
    // 引文和盘点都指明唯一完整结果行，只有结果引用误用了列头编号。
    const result = { ...ref, sourceSpanId: enumerated.localKey };
    corrections.set(key, { proof: proof(), inventorySource: enumerated.localKey,
      candidate: { ...candidate, evidence: [result], sourceBinding: { ...binding, findingEvidence: [result] } } });
  }
  return corrections;
}

export function alignReviewedNumericInventory(initial: DirectOriginalReadingResult, reviewed: DirectOriginalReadingResult) {
  if (initial.documentId !== reviewed.documentId) return reviewed;
  const after = numericInventoryCorrections(reviewed);
  if (!after.size) return reviewed;
  const before = numericInventoryCorrections(initial);
  const confirmed = new Map([...after].filter(([key, change]) => before.get(key)?.proof === change.proof));
  if (!confirmed.size) return reviewed;
  return { ...reviewed, extraction: { ...reviewed.extraction, candidates: reviewed.extraction.candidates.map(candidate =>
    confirmed.get(candidate.localKey)?.candidate ?? candidate) },
  pageReadings: reviewed.pageReadings.map(page => ({ ...page, resultInventory: page.resultInventory!.map(item => {
    const corrected = item.candidateKeys.length === 1 && confirmed.get(item.candidateKeys[0]!);
    return corrected && corrected.inventorySource !== item.sourceSpanId ? { ...item, sourceSpanId: corrected.inventorySource } : item;
  }) })) };
}
