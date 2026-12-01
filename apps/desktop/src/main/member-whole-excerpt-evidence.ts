import type { MemberEvidenceRef } from '@contracts';
import type { AcceptedObservationSummary, WorkspaceStore } from '@storage';

type AcceptedSourceOwner = Pick<AcceptedObservationSummary,
  'id' | 'personId' | 'documentId' | 'sourceSpanId' | 'evidence' | 'clinicalContext' | 'referenceRangeStatus'>;
type OriginalQuoteReader = Pick<WorkspaceStore, 'getTrustedDirectOriginalExcerptQuote'>;

/** 已核实的短字段仍可引用。整行或整表不能把待核范围带回分析输入。 */
export function scopedObservationQuote(observation: AcceptedObservationSummary, quote: string | null): string | null {
  if (observation.referenceRangeStatus !== 'pending_review' || !quote) return quote;
  const supported = [observation.rawText, observation.originalName, observation.unit, observation.specimen,
    observation.method, observation.bodySite, ...(observation.clinicalContext?.conditions ?? []).map((condition) => condition.quote)];
  if (supported.some((value) => value?.trim() && value === quote)) return quote;
  return observation.rawText.trim() && quote.indexOf(observation.rawText) >= 0
    && quote.indexOf(observation.rawText) === quote.lastIndexOf(observation.rawText) ? observation.rawText : null;
}

/**
 * null 引文表示引用整段原件摘录，只在本机成员综合目录中实体化。
 * 非空短引文保留原样，并可附同摘录的只读上下文，避免截去左右侧/表头。
 * 不改观测或趋势；查找失败不从结果、标题或其他片段拼答案。
 */
export function materializeWholeExcerptMemberCatalog(
  store: OriginalQuoteReader,
  personId: string,
  observations: readonly AcceptedSourceOwner[],
  references: readonly MemberEvidenceRef[]
): MemberEvidenceRef[] {
  const owners = new Map(observations.filter((item) => item.personId === personId).map((item) => [item.id, item]));
  const quotes = new Map<string, string | null>();
  return references.map((reference) => {
    if (reference.quote !== null && !reference.quote.trim()
      || !['observation', 'clinical_finding', 'source_span'].includes(reference.kind)
      || reference.observationId === null || reference.documentId === null || reference.sourceSpanId === null) return reference;
    const owner = owners.get(reference.observationId);
    if (owner?.referenceRangeStatus === 'pending_review') return reference;
    if (!owner || owner.documentId !== reference.documentId
      || ![owner.sourceSpanId, ...owner.evidence.map((item) => item.sourceSpanId),
        ...(owner.clinicalContext?.conditions ?? []).map((item) => item.sourceSpanId)].includes(reference.sourceSpanId)) return reference;
    const key = JSON.stringify([personId, reference.documentId, reference.sourceSpanId]);
    if (!quotes.has(key)) quotes.set(key, store.getTrustedDirectOriginalExcerptQuote(
      personId, reference.documentId, reference.sourceSpanId));
    const quote = quotes.get(key)!;
    if (quote === null) return reference;
    if (reference.quote === null) return { ...reference, quote };
    // 不修正不匹配的显式引文，不用另一段内容给它背书。
    return quote !== reference.quote && quote.includes(reference.quote)
      ? { ...reference, excerptContext: { scope: 'same_source_excerpt', quote } } : reference;
  });
}
