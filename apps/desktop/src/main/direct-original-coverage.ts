import type { DirectOriginalReadingResult } from '@contracts';
import type { DirectOriginalCandidateDiagnostic } from '@core';

/** 只核对模型原页盘点与真实候选的引用关系；不从图片、项目词典或数值猜缺了什么。 */
export function inspectDirectOriginalCoverage(reading: DirectOriginalReadingResult, semanticPolicy: 'legacy' | 'model' = 'legacy'): {
  issues: string[]; pageIds: string[]; classifiedSourceKeys: Set<string>; diagnostics: DirectOriginalCandidateDiagnostic[];
} {
  const issues = new Set<string>(); const pages = new Set<string>();
  const diagnostics: DirectOriginalCandidateDiagnostic[] = [];
  const classifiedSourceKeys = new Set<string>();
  const candidates = new Map(reading.extraction.candidates.map((candidate) => [candidate.localKey, candidate]));
  const excerpts = new Map(reading.sourceExcerpts.map((excerpt) => [excerpt.localKey, excerpt]));
  const fail = (pageId: string, code: string) => { pages.add(pageId); issues.add(code); };
  const exactUnique = (text: string, quote: string): boolean => {
    const index = text.indexOf(quote);
    return index >= 0 && text.indexOf(quote, index + 1) < 0;
  };
  const claimedResults = new Set(reading.extraction.candidates.flatMap(candidate =>
    (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).map(ref => ref.sourceSpanId)));
  const unreadResultPages = new Set(reading.sourceExcerpts.flatMap(excerpt =>
    excerpt.clarity === 'uncertain' && ['finding', 'instruction'].includes(excerpt.role) ? [excerpt.pageSourceSpanId] : []));
  for (const page of reading.pageReadings) {
    // 遮挡的结果段即使没有挂候选，或没在复核清单中重列，也仍是原页缺口。
    if (unreadResultPages.has(page.sourceSpanId)) fail(page.sourceSpanId, 'direct_original_result_inventory_unaccounted');
    if (page.resultInventory === undefined) {
      if (page.status === 'read' || page.status === 'partial') fail(page.sourceSpanId, 'direct_original_result_inventory_missing');
      continue;
    }
    const entries = new Set<string>();
    if (page.status === 'read' && page.resultInventory.length === 0) fail(page.sourceSpanId, 'direct_original_result_inventory_unaccounted');
    for (const [index, item] of page.resultInventory.entries()) {
      const excerpt = excerpts.get(item.sourceSpanId);
      if (item.classification) {
        const classification = item.classification;
        const duplicate = classification.duplicateSourceSpanId ? excerpts.get(classification.duplicateSourceSpanId) : undefined;
        if (semanticPolicy === 'model') {
          // 科普、参考或重复摘要的含义由本轮原图复核决定，仅核对目录和引用实际存在。
          if (!excerpt || excerpt.pageSourceSpanId !== page.sourceSpanId || item.candidateKeys.length
            || classifiedSourceKeys.has(item.sourceSpanId)
            || classification.evidence.some(ref => !excerpts.has(ref.sourceSpanId))
            || classification.disposition === 'duplicate_summary' && (!duplicate || !claimedResults.has(duplicate.localKey))) {
            fail(page.sourceSpanId, 'direct_original_inventory_classification_unproven');
          } else classifiedSourceKeys.add(item.sourceSpanId);
          continue;
        }
        const grounded = classification.evidence.every(ref => {
          const context = excerpts.get(ref.sourceSpanId);
          return (context?.pageSourceSpanId === page.sourceSpanId
            || classification.disposition === 'duplicate_summary' && context?.pageSourceSpanId === duplicate?.pageSourceSpanId)
            && context?.clarity === 'clear'
            && ['heading', 'context'].includes(context.role) && exactUnique(context.quote, ref.quote);
        });
        // 相同短结果可能来自不同日期或条件。只有两页完整上下文一致才排除重复摘要，标题相同不够。
        const contexts = classification.evidence.flatMap(ref => {
          const context = excerpts.get(ref.sourceSpanId);
          return context?.role === 'context' && context.quote === ref.quote && excerpt
            && context.quote.length > excerpt.quote.length && exactUnique(context.quote, excerpt.quote) ? [context] : [];
        });
        const sharedContext = contexts.some(context => context.pageSourceSpanId === page.sourceSpanId
          && contexts.some(other => other.pageSourceSpanId === duplicate?.pageSourceSpanId && other.quote === context.quote));
        // 分类仅解释未作为候选的内容；不能隐藏已有候选，不能仅凭pageRole跳过一整页。
        const duplicateProven = classification.disposition === 'duplicate_summary'
          ? duplicate?.clarity === 'clear' && duplicate.pageSourceSpanId !== page.sourceSpanId
            && duplicate.quote === excerpt?.quote && claimedResults.has(duplicate.localKey) && sharedContext
          : classification.duplicateSourceSpanId === null && excerpt?.role === 'context';
        if (!excerpt || excerpt.pageSourceSpanId !== page.sourceSpanId || excerpt.clarity !== 'clear'
          || item.candidateKeys.length !== 0 || claimedResults.has(item.sourceSpanId) || !grounded || !duplicateProven
          || classifiedSourceKeys.has(item.sourceSpanId)) {
          fail(page.sourceSpanId, 'direct_original_inventory_classification_unproven');
        } else classifiedSourceKeys.add(item.sourceSpanId);
        continue;
      }
      const declaredBlank = item.candidateKeys.length > 0 && item.candidateKeys.every((key) => {
        const candidate = candidates.get(key);
        return candidate?.value.kind === 'unknown' && candidate.value.reason === 'original_blank'
          && (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).some((ref) => ref.sourceSpanId === item.sourceSpanId);
      });
      const identity = JSON.stringify([item.sourceSpanId, [...item.candidateKeys].sort()]);
      if (entries.has(identity) || new Set(item.candidateKeys).size !== item.candidateKeys.length
        || !excerpt || excerpt.pageSourceSpanId !== page.sourceSpanId
        || !(declaredBlank && ['heading', 'context'].includes(excerpt.role)) && !['finding', 'instruction'].includes(excerpt.role)
        || page.status === 'no_medical_content') {
        fail(page.sourceSpanId, 'direct_original_result_inventory_invalid');
        continue;
      }
      entries.add(identity);
      // 原件不清楚本身仍由页面/候选保留说明，不能以一个无关候选抵消另一个可读项目。
      const unmatched = item.candidateKeys.filter((key) => {
        const candidate = candidates.get(key);
        return !candidate || !(candidate.sourceBinding?.findingEvidence ?? candidate.evidence)
          .some((reference) => reference.sourceSpanId === item.sourceSpanId && reference.sourceRole !== 'duplicate_source');
      });
      if (item.candidateKeys.length === 0 || unmatched.length) {
        fail(page.sourceSpanId, 'direct_original_result_inventory_unaccounted');
        diagnostics.push({ targetId: page.sourceSpanId, reasonCode: 'direct_original_result_inventory_unaccounted',
          fieldPath: `resultInventory[${index}]`, sourceSpanId: item.sourceSpanId,
          constraint: item.candidateKeys.length === 0 ? '本项尚无对应候选；重新看原页，补入真实结果或保留无法读取原因。'
            : `本项与最终候选的主要结果出处不一致。相关候选：${unmatched.join('、')}。修正候选引用时须在同一page回包中同步resultInventory；引用复用最终findingEvidence的同一localKey，保留本页其余清单，不按名称或相同数值猜对应。` });
      }
    }
  }
  return { issues: [...issues], pageIds: [...pages], classifiedSourceKeys, diagnostics };
}
