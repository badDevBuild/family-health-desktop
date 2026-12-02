import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  MemberAssessmentDraftV4Schema,
  type MemberAssessmentDraftV4,
  type ReviewStatus
} from '@engine';

export interface StoredAssessmentSnapshotV4 {
  id: string;
  memberId: string;
  version: number;
  basedOnDataVersion: number;
  status: 'published' | 'archived';
  reviewStatus: ReviewStatus;
  modelId: string;
  reviewModelId: string | null;
  callsMade: number;
  safetyRemovedCount: number;
  draft: MemberAssessmentDraftV4;
  sourceRefMap: Record<string, string>;
  noteRefMap: Record<string, string>;
  publishedAt: string;
  archivedAt: string | null;
}

export interface PublishedSnapshotViewV4 {
  snapshot: StoredAssessmentSnapshotV4;
  currentDataVersion: number;
  isOutdated: boolean;
}

export interface ActionItemRecordV4 {
  id: string;
  memberId: string;
  snapshotId: string | null;
  actionKey: string;
  domain: 'review' | 'watch' | 'lifestyle' | 'question';
  isTopPriority: boolean;
  title: string;
  firstStep: string;
  timing: string;
  department: string | null;
  caution: string | null;
  sourceRefs: string[];
  status: 'open' | 'completed' | 'dismissed';
  userScheduleText: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

interface SnapshotRow {
  id: string;
  member_id: string;
  version: number;
  based_on_data_version: number;
  status: 'published' | 'archived';
  review_status: ReviewStatus;
  model_id: string;
  review_model_id: string | null;
  calls_made: number;
  safety_removed_count: number;
  draft_json: string;
  source_ref_map_json: string;
  note_ref_map_json: string;
  published_at: string;
  archived_at: string | null;
}

interface ActionRow {
  id: string;
  member_id: string;
  snapshot_id: string | null;
  action_key: string;
  domain: ActionItemRecordV4['domain'];
  is_top_priority: number;
  title: string;
  first_step: string;
  timing: string;
  department: string | null;
  caution: string | null;
  source_refs_json: string;
  status: ActionItemRecordV4['status'];
  user_schedule_text: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function parseRecordMap(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // 忽略损坏 JSON
  }
  return {};
}

function mapSnapshotRow(row: SnapshotRow): StoredAssessmentSnapshotV4 {
  const draft = MemberAssessmentDraftV4Schema.parse(JSON.parse(row.draft_json));
  return {
    id: row.id,
    memberId: row.member_id,
    version: row.version,
    basedOnDataVersion: row.based_on_data_version,
    status: row.status,
    reviewStatus: row.review_status,
    modelId: row.model_id,
    reviewModelId: row.review_model_id,
    callsMade: row.calls_made,
    safetyRemovedCount: row.safety_removed_count,
    draft,
    sourceRefMap: parseRecordMap(row.source_ref_map_json),
    noteRefMap: parseRecordMap(row.note_ref_map_json),
    publishedAt: row.published_at,
    archivedAt: row.archived_at
  };
}

function mapActionRow(row: ActionRow): ActionItemRecordV4 {
  let sourceRefs: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.source_refs_json);
    if (Array.isArray(parsed)) {
      sourceRefs = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    sourceRefs = [];
  }
  return {
    id: row.id,
    memberId: row.member_id,
    snapshotId: row.snapshot_id,
    actionKey: row.action_key,
    domain: row.domain,
    isTopPriority: row.is_top_priority === 1,
    title: row.title,
    firstStep: row.first_step,
    timing: row.timing,
    department: row.department,
    caution: row.caution,
    sourceRefs,
    status: row.status,
    userScheduleText: row.user_schedule_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  };
}

function normalizeTitleKey(title: string): string {
  return title.normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase();
}

export class AssessmentsRepositoryV4 {
  constructor(private readonly db: Database.Database) {}

  /**
   * 永远不返回假空状态：只要成员有 published 快照，始终返回完整快照，
   * 仅通过 `isOutdated = (member.data_version > snapshot.based_on_data_version)` 提示有新资料待更新。
   */
  getPublishedSnapshot(memberId: string): PublishedSnapshotViewV4 | null {
    const memberRow = this.db
      .prepare('SELECT data_version FROM members WHERE id = ?')
      .get(memberId) as { data_version: number } | undefined;
    const row = this.db
      .prepare("SELECT * FROM assessment_snapshots WHERE member_id = ? AND status = 'published' ORDER BY version DESC LIMIT 1")
      .get(memberId) as SnapshotRow | undefined;
    if (!row) return null;
    const snapshot = mapSnapshotRow(row);
    const currentDataVersion = memberRow?.data_version ?? snapshot.basedOnDataVersion;
    return {
      snapshot,
      currentDataVersion,
      isOutdated: currentDataVersion > snapshot.basedOnDataVersion
    };
  }

  listSnapshotHistory(memberId: string): StoredAssessmentSnapshotV4[] {
    const rows = this.db
      .prepare('SELECT * FROM assessment_snapshots WHERE member_id = ? ORDER BY version DESC')
      .all(memberId) as SnapshotRow[];
    return rows.map(mapSnapshotRow);
  }

  /**
   * 原子发布新综合快照：
   * - 同事务内把旧 `published` 转为 `archived`，再写入新 `published`；
   * - 同步行动项时按 `actionKey` 或规范化标题继承用户已勾选的 `completed`/`dismissed` 状态与日程备注。
   */
  publishSnapshot(input: {
    memberId: string;
    basedOnDataVersion: number;
    reviewStatus: ReviewStatus;
    modelId: string;
    reviewModelId?: string | null;
    callsMade: number;
    safetyRemovedCount: number;
    draft: MemberAssessmentDraftV4;
    sourceRefMap?: Record<string, string>;
    noteRefMap?: Record<string, string>;
    publishedAt?: string;
    syncActions?: boolean;
  }): StoredAssessmentSnapshotV4 {
    const now = input.publishedAt ?? new Date().toISOString();
    const snapshotId = randomUUID();

    const tx = this.db.transaction(() => {
      const maxVerRow = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM assessment_snapshots WHERE member_id = ?')
        .get(input.memberId) as { max_ver: number };
      const nextVersion = maxVerRow.max_ver + 1;

      this.db
        .prepare("UPDATE assessment_snapshots SET status = 'archived', archived_at = ? WHERE member_id = ? AND status = 'published'")
        .run(now, input.memberId);

      this.db
        .prepare(
          `INSERT INTO assessment_snapshots (
            id, member_id, version, based_on_data_version, status, review_status,
            model_id, review_model_id, calls_made, safety_removed_count,
            draft_json, source_ref_map_json, note_ref_map_json, published_at, archived_at
          ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          snapshotId,
          input.memberId,
          nextVersion,
          input.basedOnDataVersion,
          input.reviewStatus,
          input.modelId,
          input.reviewModelId ?? null,
          input.callsMade,
          input.safetyRemovedCount,
          JSON.stringify(input.draft),
          JSON.stringify(input.sourceRefMap ?? {}),
          JSON.stringify(input.noteRefMap ?? {}),
          now
        );

      if (input.syncActions !== false) {
        const existingActions = this.db
          .prepare('SELECT * FROM action_items WHERE member_id = ?')
          .all(input.memberId) as ActionRow[];

        const existingByKey = new Map<string, ActionRow>();
        const existingByTitle = new Map<string, ActionRow>();
        for (const act of existingActions) {
          existingByKey.set(act.action_key, act);
          existingByTitle.set(normalizeTitleKey(act.title), act);
        }

        const matchedOldIds = new Set<string>();
        for (const item of input.draft.actions) {
          const actionKey = item.id.trim() || normalizeTitleKey(item.title);
          const matched = existingByKey.get(actionKey) ?? existingByTitle.get(normalizeTitleKey(item.title));
          if (matched) {
            matchedOldIds.add(matched.id);
            this.db
              .prepare(
                `UPDATE action_items SET
                  snapshot_id = ?, action_key = ?, domain = ?, is_top_priority = ?,
                  title = ?, first_step = ?, timing = ?, department = ?, caution = ?,
                  source_refs_json = ?, updated_at = ?
                WHERE id = ?`
              )
              .run(
                snapshotId,
                actionKey,
                item.domain,
                item.isTopPriority ? 1 : 0,
                item.title,
                item.firstStep,
                item.timing,
                item.department ?? null,
                item.caution ?? null,
                JSON.stringify(item.sourceRefs),
                now,
                matched.id
              );
          } else {
            this.db
              .prepare(
                `INSERT INTO action_items (
                  id, member_id, snapshot_id, action_key, domain, is_top_priority,
                  title, first_step, timing, department, caution, source_refs_json,
                  status, user_schedule_text, created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, NULL)`
              )
              .run(
                randomUUID(),
                input.memberId,
                snapshotId,
                actionKey,
                item.domain,
                item.isTopPriority ? 1 : 0,
                item.title,
                item.firstStep,
                item.timing,
                item.department ?? null,
                item.caution ?? null,
                JSON.stringify(item.sourceRefs),
                now,
                now
              );
          }
        }

        // 未被新快照继续推荐的旧 open 行动项归档为 dismissed；用户主动完成或定制过日程的保留不动
        for (const old of existingActions) {
          if (!matchedOldIds.has(old.id) && old.status === 'open') {
            this.db
              .prepare("UPDATE action_items SET status = 'dismissed', updated_at = ? WHERE id = ?")
              .run(now, old.id);
          }
        }
      }
    });
    tx();

    const row = this.db.prepare('SELECT * FROM assessment_snapshots WHERE id = ?').get(snapshotId) as SnapshotRow;
    return mapSnapshotRow(row);
  }

  listActionItems(memberId: string, opts?: { includeDismissed?: boolean }): ActionItemRecordV4[] {
    const sql = opts?.includeDismissed
      ? 'SELECT * FROM action_items WHERE member_id = ? ORDER BY is_top_priority DESC, created_at ASC'
      : "SELECT * FROM action_items WHERE member_id = ? AND status != 'dismissed' ORDER BY is_top_priority DESC, created_at ASC";
    const rows = this.db.prepare(sql).all(memberId) as ActionRow[];
    return rows.map(mapActionRow);
  }

  updateActionItem(
    actionId: string,
    patch: { status?: ActionItemRecordV4['status']; userScheduleText?: string | null }
  ): ActionItemRecordV4 {
    const existing = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(actionId) as ActionRow | undefined;
    if (!existing) throw new Error(`行动项不存在：${actionId}`);
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? existing.status;
    const completedAt = nextStatus === 'completed'
      ? (existing.completed_at ?? now)
      : patch.status !== undefined
        ? null
        : existing.completed_at;
    this.db
      .prepare(
        `UPDATE action_items SET
          status = ?, user_schedule_text = ?, completed_at = ?, updated_at = ?
        WHERE id = ?`
      )
      .run(
        nextStatus,
        patch.userScheduleText !== undefined ? patch.userScheduleText : existing.user_schedule_text,
        completedAt,
        now,
        actionId
      );
    const updated = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(actionId) as ActionRow;
    return mapActionRow(updated);
  }

  /** 直接插入历史遗留行动项（V3 导入器专用） */
  insertLegacyActionItem(input: {
    id?: string;
    memberId: string;
    snapshotId?: string | null;
    actionKey: string;
    domain: ActionItemRecordV4['domain'];
    isTopPriority?: boolean;
    title: string;
    firstStep: string;
    timing: string;
    sourceRefs?: string[];
    status: ActionItemRecordV4['status'];
    userScheduleText?: string | null;
    updatedAt?: string;
  }): void {
    const now = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO action_items (
          id, member_id, snapshot_id, action_key, domain, is_top_priority,
          title, first_step, timing, department, caution, source_refs_json,
          status, user_schedule_text, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id ?? randomUUID(),
        input.memberId,
        input.snapshotId ?? null,
        input.actionKey,
        input.domain,
        input.isTopPriority ? 1 : 0,
        input.title,
        input.firstStep,
        input.timing,
        JSON.stringify(input.sourceRefs ?? []),
        input.status,
        input.userScheduleText ?? null,
        now,
        now,
        input.status === 'completed' ? now : null
      );
  }
}
