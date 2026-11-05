/**
 * Antigravity 托管模型的 P04 引用修订约束。
 *
 * 复核时模型可以删除节点里不该有的引用（删减是纠错），但不能引入原节点没有的引用。
 * 只删减、调序引用的修订照常保留。
 * 只要某个 replace 试图新增引用，整个节点改判为 hold（暂缓发布）：
 * 新正文可能正依赖那条被拒的引用，只套用其余修改会留下没有证据支撑的文字；
 * 也不能改判为 pass——模型已经指出这个节点有问题，系统不能替它背书。
 */

/** 只在这些引用字段上执行“只许删减”规则。 */
const REFERENCE_FIELDS = new Set([
  'evidenceIds', 'counterEvidenceIds', 'claimIds', 'actionIds', 'relatedClaimIds',
  'systemIds', 'knowledgeSourceIds', 'trendIds', 'criteriaBasis'
]);

export const REFERENCE_ESCALATION_HOLD_REASON = '复核要求引入原节点没有的引用，已暂缓发布';

type Edit = { field: string; value: unknown };
type ReviewEntry = { verdict?: unknown; reason?: unknown; replacement?: unknown };

/** 取出某个引用字段值中的全部 ID；criteriaBasis 取各条依据的 evidenceIds。 */
function referenceIds(field: string, value: unknown): string[] | null {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.every(item => typeof item === 'string') ? value as string[] : null;
  if (field === 'criteriaBasis' && typeof value === 'object') {
    const requirements = (value as { requirements?: unknown }).requirements;
    if (!Array.isArray(requirements)) return null;
    const ids: string[] = [];
    for (const requirement of requirements) {
      const evidenceIds = (requirement as { evidenceIds?: unknown } | null)?.evidenceIds;
      if (!Array.isArray(evidenceIds) || evidenceIds.some(id => typeof id !== 'string')) return null;
      ids.push(...evidenceIds as string[]);
    }
    return ids;
  }
  return null;
}

/** 新值里的 ID 必须全部来自原值；无法识别结构时按新增处理。 */
function onlyRemovesReferences(field: string, value: unknown, original: unknown): boolean {
  const next = referenceIds(field, value);
  const before = referenceIds(field, original);
  if (!next || !before) return false;
  const allowed = new Set(before);
  return next.every(id => allowed.has(id));
}

/** changeAssessment 的两期证据同样只许删减。 */
function changeAssessmentOnlyRemoves(value: unknown, original: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const next = value as Record<string, unknown>;
  const before = (original && typeof original === 'object' ? original : {}) as Record<string, unknown>;
  return ['currentEvidenceIds', 'previousEvidenceIds']
    .every(field => onlyRemovesReferences(field, next[field] ?? [], before[field] ?? []));
}

/**
 * 原地约束一份 P04 回包（resultsByTarget 或 results 两种格式均可）。
 * originalNode 按 targetId 返回复核前的冻结节点。
 */
export function constrainReviewReferenceEdits(output: unknown, originalNode: (targetId: string) => unknown): void {
  if (!output || typeof output !== 'object') return;
  const container = output as { resultsByTarget?: unknown; results?: unknown };
  const entries: Array<[string, ReviewEntry]> = [];
  if (container.resultsByTarget && typeof container.resultsByTarget === 'object') {
    for (const [targetId, entry] of Object.entries(container.resultsByTarget as Record<string, unknown>)) {
      if (entry && typeof entry === 'object') entries.push([targetId, entry as ReviewEntry]);
    }
  } else if (Array.isArray(container.results)) {
    for (const entry of container.results) {
      const targetId = (entry as { targetId?: unknown } | null)?.targetId;
      if (typeof targetId === 'string') entries.push([targetId, entry as ReviewEntry]);
    }
  }
  for (const [targetId, entry] of entries) {
    if (entry.verdict !== 'replace') continue;
    const replacement = entry.replacement as { edits?: unknown } | null | undefined;
    if (!replacement || !Array.isArray(replacement.edits)) continue;
    const original = originalNode(targetId) as Record<string, unknown> | undefined;
    if (!original) continue;
    const escalated = (replacement.edits as unknown[]).some((raw) => {
      if (!raw || typeof raw !== 'object' || typeof (raw as Edit).field !== 'string') return false;
      const edit = raw as Edit;
      if (REFERENCE_FIELDS.has(edit.field)) return !onlyRemovesReferences(edit.field, edit.value, original[edit.field]);
      if (edit.field === 'changeAssessment') return !changeAssessmentOnlyRemoves(edit.value, original.changeAssessment);
      return false;
    });
    if (escalated) {
      entry.verdict = 'hold';
      entry.reason = REFERENCE_ESCALATION_HOLD_REASON;
      entry.replacement = null;
    }
  }
}
