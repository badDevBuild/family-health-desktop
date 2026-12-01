import type { MemberEvidencePackageV3, MemberEvidenceRef } from '@contracts';
import { resolveDirectOriginalBackgroundQuote, stableHash } from '@core';
import { projectEventDate, projectReportIssuedTime, type EventDateSource } from './event-date-projection.js';

export function isReportDemographicLabel(quote: string, sourceRole: string): boolean {
  return /(?:年龄|出生|周岁|生于|\bage\b|\bdate of birth\b|\bDOB\b)/iu.test(quote)
    || /(?:(?:生理)?性\s*别\s*[:：]\s*(?:男|女|男性|女性|其他|未知|不详)|(?:生理)?性\s*别\s+(?:男|女|男性|女性)|\b(?:sex|gender)\s*[:：]\s*(?:female|male|other|unknown|f|m)\b)/iu.test(quote)
    || (sourceRole === 'identity' && /^(?:\s*(?:男|女|男性|女性|female|male)\s*)$/iu.test(quote));
}

/**
 * 只选择已有模型背景摘录供综合模型理解，不从原图识别、不解析年龄数值或代填出生年。
 * 身份摘录路由受检者年龄与明确记载的性别背景；方法与条件标题按可信原句传递，不当作新的检查结果。
 * 语义、所属成员、冲突与适用时间仍由模型核对。
 */
export function buildMemberReportBackground(sources: readonly EventDateSource[], acceptedContext: readonly {
  documentId: string; sourceSpanId: string; quote: string | null;
}[] = []): {
  reportBackground: NonNullable<MemberEvidencePackageV3['reportBackground']>;
  evidenceCatalog: MemberEvidenceRef[];
} {
  const reportBackground: NonNullable<MemberEvidencePackageV3['reportBackground']> = [];
  const catalog = new Map<string, MemberEvidenceRef>();
  for (const { report, manifest } of sources) {
    if (!manifest) continue;
    const projection = projectEventDate([{ report, manifest }], []);
    const projectedTime = (!projection.hasExplicitRange && projection.sourceTime?.evidence.length ? projection.sourceTime : null)
      ?? projectReportIssuedTime([{ report, manifest }]);
    const sourceTime = projectedTime ? { ...projectedTime,
      evidence: projectedTime.evidence.map(({ sourceSpanId, quote }) => ({ sourceSpanId, quote })) } : null;
    for (const span of manifest.spans) {
      const sourceRole = span.modelEvidence?.role;
      if (sourceRole !== 'identity' && sourceRole !== 'context' && sourceRole !== 'heading') continue;
      const whole = resolveDirectOriginalBackgroundQuote(manifest, report.documentId, span.id);
      if (!whole) continue;
      const demographicLabel = isReportDemographicLabel(whole, sourceRole);
      if (sourceRole === 'identity' && !demographicLabel) continue;
      // context 常含整张表。只有正式接纳字段已使用的窄栏目/条件引用才能传递，
      // 不再因为模型把表格标为context就把未接纳的结果传成背景。
      const refs = [...acceptedContext.filter(ref => ref.documentId === report.documentId),
        ...(report.extracted?.examItems ?? []).flatMap(item => item.evidence).map(ref => ({ ...ref, documentId: report.documentId }))];
      const selected = refs.filter(ref => ref.sourceSpanId === span.id && ref.quote?.trim()
        && whole.includes(ref.quote) && !/[\r\n\t|]/u.test(ref.quote) && ref.quote.length <= 240).map(ref => ref.quote!);
      const compactLabel = !/[\r\n\t|]/u.test(whole) && whole.length <= 240;
      const quotes = [...new Set((sourceRole === 'identity' || demographicLabel) && compactLabel
        ? [whole] : selected)];
      for (const quote of quotes) {
        const evidenceIds: string[] = [];
        const references = [{ sourceSpanId: span.id, quote }, ...(sourceTime?.evidence ?? [])];
        for (const reference of references) {
          const id = `report-background:${report.documentId}:${reference.sourceSpanId}:${stableHash(reference.quote ?? '').slice(0, 16)}`;
          const located = manifest.spans.find(item => item.id === reference.sourceSpanId);
          catalog.set(id, { id, kind: 'source_span', observationId: null, eventId: report.eventId,
            documentId: report.documentId, sourceSpanId: reference.sourceSpanId, knowledgeId: null,
            label: report.title ?? manifest.originalDisplayName,
            locator: located?.page ? `第${located.page}页` : null, quote: reference.quote });
          evidenceIds.push(id);
        }
        reportBackground.push({ documentId: report.documentId, sourceSpanId: span.id, sourceRole,
          quote, evidenceIds: [...new Set(evidenceIds)], sourceTime: sourceTime ? structuredClone(sourceTime) : null });
      }
    }
  }
  return { reportBackground, evidenceCatalog: [...catalog.values()] };
}
