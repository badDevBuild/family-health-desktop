import type { MemberEvidencePackageV3, MemberEvidenceRef } from '@contracts';
import { resolveDirectOriginalBackgroundQuote, stableHash } from '@core';
import { projectEventDate, projectReportIssuedTime, type EventDateSource } from './event-date-projection.js';

/**
 * 只选择已有模型背景摘录供综合模型理解，不从原图识别、不解析年龄数值或代填出生年。
 * 身份摘录只路由年龄背景；方法与条件标题按可信原句传递，不当作新的检查结果。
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
    const sourceTime = (!projection.hasExplicitRange && projection.sourceTime?.evidence.length ? projection.sourceTime : null)
      ?? projectReportIssuedTime([{ report, manifest }]);
    for (const span of manifest.spans) {
      const sourceRole = span.modelEvidence?.role;
      if (sourceRole !== 'identity' && sourceRole !== 'context' && sourceRole !== 'heading') continue;
      const whole = resolveDirectOriginalBackgroundQuote(manifest, report.documentId, span.id);
      if (!whole) continue;
      const ageLabel = /(?:年龄|出生|周岁|生于|\bage\b|\bdate of birth\b|\bDOB\b)/iu.test(whole);
      if (sourceRole === 'identity' && !ageLabel) continue;
      // context 常含整张表。只有正式接纳字段已使用的窄栏目/条件引用才能传递，
      // 不再因为模型把表格标为context就把未接纳的结果传成背景。
      const refs = [...acceptedContext.filter(ref => ref.documentId === report.documentId),
        ...(report.extracted?.examItems ?? []).flatMap(item => item.evidence).map(ref => ({ ...ref, documentId: report.documentId }))];
      const selected = refs.filter(ref => ref.sourceSpanId === span.id && ref.quote?.trim()
        && whole.includes(ref.quote) && !/[\r\n\t|]/u.test(ref.quote) && ref.quote.length <= 240).map(ref => ref.quote!);
      const compactLabel = !/[\r\n\t|]/u.test(whole) && whole.length <= 240;
      const quotes = [...new Set((sourceRole === 'identity' || ageLabel) && compactLabel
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
