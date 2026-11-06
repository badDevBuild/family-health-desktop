import { reviewReplacementSchema } from '@contracts';
import { stableHash } from '@core';

/**
 * Antigravity 托管模型的 P04 引用修订约束与单节点补丁归一化。
 *
 * 1. 复核时叶子节点（claim / action / question）可以删除不该有的引用（删减是纠错），
 *    但不能引入原节点没有的引用；一旦试图新增引用或补丁结构损坏，整个叶子节点改判为 hold（暂缓发布）。
 * 2. 聚合节点（overview / system:*）不包含直接证据引用，仅汇总内部 claimIds / actionIds；
 *    若模型在修订聚合摘要时顺手扩充了 claimIds / actionIds，将其裁剪回原节点已有 ID 的子集，
 *    避免因聚合节点变成 hold 导致整份成员评估以 model_review_result_incomplete 作废。
 */

/** 只在这些引用字段上执行“只许删减”规则。 */
const REFERENCE_FIELDS = new Set([
  'evidenceIds', 'counterEvidenceIds', 'claimIds', 'actionIds', 'relatedClaimIds',
  'systemIds', 'knowledgeSourceIds', 'trendIds', 'criteriaBasis'
]);

export const REFERENCE_ESCALATION_HOLD_REASON = '复核要求引入原节点没有的引用，已暂缓发布';

export interface AllowedReferencePool {
  evidenceIds?: ReadonlySet<string>;
  claimIds?: ReadonlySet<string>;
  actionIds?: ReadonlySet<string>;
  systemIds?: ReadonlySet<string>;
  knowledgeSourceIds?: ReadonlySet<string>;
  trendIds?: ReadonlySet<string>;
}

type Edit = { field: string; value: unknown };
type ReviewEntry = { verdict?: unknown; reason?: unknown; replacement?: unknown };

function isAggregateTargetId(targetId: string): boolean {
  return targetId === 'overview' || targetId.startsWith('system:');
}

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

function poolForField(field: string, pool?: AllowedReferencePool): ReadonlySet<string> | undefined {
  if (!pool) return undefined;
  if (
    field === 'evidenceIds' ||
    field === 'counterEvidenceIds' ||
    field === 'criteriaBasis' ||
    field === 'currentEvidenceIds' ||
    field === 'previousEvidenceIds'
  ) {
    return pool.evidenceIds;
  }
  if (field === 'claimIds' || field === 'relatedClaimIds') return pool.claimIds;
  if (field === 'actionIds') return pool.actionIds;
  if (field === 'systemIds') return pool.systemIds;
  if (field === 'knowledgeSourceIds') return pool.knowledgeSourceIds;
  if (field === 'trendIds') return pool.trendIds;
  return undefined;
}

/** 新值里的 ID 必须全部来自原值或本人本轮真实存在的证据/节点池；无法识别结构时按越界处理。 */
function withinAllowedReferences(field: string, value: unknown, original: unknown, pool?: AllowedReferencePool): boolean {
  const next = referenceIds(field, value);
  const before = referenceIds(field, original);
  if (!next || !before) return false;
  const extra = poolForField(field, pool);
  const allowed = new Set<string>(before);
  if (extra) {
    for (const id of extra) allowed.add(id);
  }
  return next.every(id => allowed.has(id));
}

/** changeAssessment 的两期证据同样受本人真实证据池约束。 */
function changeAssessmentWithinAllowed(value: unknown, original: unknown, pool?: AllowedReferencePool): boolean {
  if (!value || typeof value !== 'object') return true;
  const next = value as Record<string, unknown>;
  const before = (original && typeof original === 'object' ? original : {}) as Record<string, unknown>;
  return ['currentEvidenceIds', 'previousEvidenceIds']
    .every(field => withinAllowedReferences(field, next[field] ?? [], before[field] ?? [], pool));
}

/**
 * 原地约束一份 P04 回包（resultsByTarget 或 results 两种格式均可）。
 * originalNode 按 targetId 返回复核前的冻结节点；pool 可选提供本轮本人真实存在的证据与节点 ID 池。
 */
export function constrainReviewReferenceEdits(
  output: unknown,
  originalNode: (targetId: string) => unknown,
  pool?: AllowedReferencePool
): void {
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
    const isAggregate = isAggregateTargetId(targetId);
    if (entry.verdict !== 'replace') {
      entry.replacement = null;
      if (isAggregate && entry.verdict === 'hold') {
        entry.verdict = 'pass';
      }
      continue;
    }
    const replacement = entry.replacement as { nodeType?: unknown; originalNodeHash?: unknown; edits?: unknown } | null | undefined;
    const original = originalNode(targetId) as Record<string, unknown> | undefined;
    if (!replacement || !Array.isArray(replacement.edits) || !original) {
      entry.verdict = isAggregate ? 'pass' : 'hold';
      entry.replacement = null;
      continue;
    }

    // 用本机冻结节点补齐准确的 originalNodeHash，并对同名字段补丁去重（保留最后一项）
    replacement.originalNodeHash = stableHash(original);
    const dedupedEdits = new Map<string, Edit>();
    for (const raw of replacement.edits as unknown[]) {
      if (raw && typeof raw === 'object' && typeof (raw as Edit).field === 'string' && (raw as Edit).field !== 'id') {
        dedupedEdits.set((raw as Edit).field, raw as Edit);
      }
    }

    if (isAggregate) {
      // 聚合节点只含内部 claimIds / actionIds，裁剪回允许集合，不因聚合列表改动将整份评估判废
      for (const [field, edit] of dedupedEdits) {
        if ((field === 'claimIds' || field === 'actionIds') && Array.isArray(edit.value) && Array.isArray(original[field])) {
          const allowed = new Set<string>(original[field] as string[]);
          const extra = poolForField(field, pool);
          if (extra) {
            for (const id of extra) allowed.add(id);
          }
          edit.value = (edit.value as unknown[]).filter((id): id is string => typeof id === 'string' && allowed.has(id));
        }
      }
      const nextEdits = [...dedupedEdits.values()];
      replacement.edits = nextEdits;
      if (nextEdits.length === 0) {
        entry.verdict = 'pass';
        entry.replacement = null;
        continue;
      }
      const originalValid = reviewReplacementSchema.safeParse({ nodeType: replacement.nodeType, value: original }).success;
      if (originalValid) {
        const mergedValue = {
          ...structuredClone(original),
          ...Object.fromEntries(nextEdits.map(({ field, value }) => [field, value]))
        };
        if (!reviewReplacementSchema.safeParse({ nodeType: replacement.nodeType, value: mergedValue }).success) {
          entry.verdict = 'pass';
          entry.replacement = null;
        }
      }
      continue;
    }

    const nextEdits = [...dedupedEdits.values()];
    replacement.edits = nextEdits;
    const escalated = nextEdits.some((edit) => {
      if (REFERENCE_FIELDS.has(edit.field)) return !withinAllowedReferences(edit.field, edit.value, original[edit.field], pool);
      if (edit.field === 'changeAssessment') return !changeAssessmentWithinAllowed(edit.value, original.changeAssessment, pool);
      return false;
    });
    if (escalated) {
      entry.verdict = 'hold';
      entry.reason = REFERENCE_ESCALATION_HOLD_REASON;
      entry.replacement = null;
      continue;
    }
    if (nextEdits.length === 0) {
      entry.verdict = 'pass';
      entry.replacement = null;
      continue;
    }
    const originalValid = reviewReplacementSchema.safeParse({ nodeType: replacement.nodeType, value: original }).success;
    if (originalValid) {
      const mergedValue = {
        ...structuredClone(original),
        ...Object.fromEntries(nextEdits.map(({ field, value }) => [field, value]))
      };
      if (!reviewReplacementSchema.safeParse({ nodeType: replacement.nodeType, value: mergedValue }).success) {
        entry.verdict = 'hold';
        entry.replacement = null;
      }
    }
  }
}
