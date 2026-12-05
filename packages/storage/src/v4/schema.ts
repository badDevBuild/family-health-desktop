import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import {
  ABNORMAL_FLAGS,
  CLINICAL_FINDING_KINDS,
  DOC_TYPES,
  DOCUMENT_STATUSES,
  JOB_STATUSES,
  REVIEW_STATUSES,
  SEVERITY_HINTS
} from '@engine';

export const V4_SCHEMA_VERSION = 3;

/** V4 精简 15 张表清单（用于架构红线与完整性校验） */
export const V4_TABLE_NAMES = [
  'members',
  'documents',
  'document_pages',
  'extraction_chunks',
  'extraction_jobs',
  'lab_results',
  'clinical_findings',
  'attention_items',
  'member_notes',
  'assessment_jobs',
  'assessment_snapshots',
  'action_items',
  'app_settings',
  'chat_threads',
  'chat_messages'
] as const;

export type V4TableName = (typeof V4_TABLE_NAMES)[number];

function sqlEnum(values: readonly string[]): string {
  return values.map((v) => `'${v}'`).join(',');
}

export function buildV4SchemaSql(): string {
  return `
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT '家人',
  birth_year INTEGER,
  gender_context TEXT,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  family_context_note TEXT,
  data_version INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  vault_rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  media_type TEXT NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  doc_type TEXT NOT NULL DEFAULT 'other' CHECK(doc_type IN (${sqlEnum(DOC_TYPES)})),
  title TEXT,
  organization TEXT,
  department TEXT,
  exam_date TEXT,
  report_date TEXT,
  reported_subject_name TEXT,
  status TEXT NOT NULL CHECK(status IN (${sqlEnum(DOCUMENT_STATUSES)})),
  excluded INTEGER NOT NULL DEFAULT 0 CHECK(excluded IN (0, 1)),
  error_code TEXT,
  error_message TEXT,
  non_medical_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_documents_member_status
  ON documents(member_id, status, excluded);
CREATE INDEX IF NOT EXISTS idx_documents_sha256
  ON documents(sha256);

CREATE TABLE IF NOT EXISTS document_pages (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  source_page_number INTEGER NOT NULL,
  slice_index INTEGER,
  image_rel_path TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'image/jpeg',
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  is_overlap_slice INTEGER NOT NULL DEFAULT 0 CHECK(is_overlap_slice IN (0, 1)),
  native_text TEXT,
  UNIQUE(document_id, page_number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_document_pages_doc
  ON document_pages(document_id, page_number);

CREATE TABLE IF NOT EXISTS extraction_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_sha256 TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  start_page INTEGER NOT NULL,
  end_page INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('completed', 'failed')),
  output_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(document_id, source_sha256, model_id, prompt_version, start_page, end_page)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_extraction_chunks_lookup
  ON extraction_chunks(document_id, source_sha256, model_id, prompt_version, start_page, end_page);

CREATE TABLE IF NOT EXISTS extraction_jobs (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN (${sqlEnum(JOB_STATUSES)})),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  calls_made INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_extraction_jobs_active_doc
  ON extraction_jobs(document_id)
  WHERE status IN ('queued', 'running', 'retry_wait', 'waiting_auth');
CREATE INDEX IF NOT EXISTS idx_extraction_jobs_claim
  ON extraction_jobs(status, next_retry_at, created_at);

CREATE TABLE IF NOT EXISTS lab_results (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  raw_name TEXT NOT NULL,
  canonical_code TEXT,
  display_name TEXT NOT NULL,
  system_id TEXT NOT NULL DEFAULT 'other',
  value_text TEXT NOT NULL,
  numeric_value REAL,
  comparator TEXT,
  unit TEXT,
  normalized_value REAL,
  normalized_unit TEXT,
  converted_from_unit TEXT,
  ref_low REAL,
  ref_high REAL,
  ref_text TEXT,
  abnormal_flag TEXT NOT NULL DEFAULT 'unknown' CHECK(abnormal_flag IN (${sqlEnum(ABNORMAL_FLAGS)})),
  exam_date TEXT,
  specimen TEXT,
  method TEXT,
  page_number INTEGER NOT NULL DEFAULT 1,
  region_hint TEXT,
  needs_attention INTEGER NOT NULL DEFAULT 0 CHECK(needs_attention IN (0, 1)),
  attention_reason TEXT,
  user_edited INTEGER NOT NULL DEFAULT 0 CHECK(user_edited IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_lab_results_member_date
  ON lab_results(member_id, exam_date, system_id);
CREATE INDEX IF NOT EXISTS idx_lab_results_doc
  ON lab_results(document_id);

CREATE TABLE IF NOT EXISTS clinical_findings (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'other' CHECK(kind IN (${sqlEnum(CLINICAL_FINDING_KINDS)})),
  title TEXT NOT NULL,
  department TEXT,
  body_part TEXT,
  system_id TEXT NOT NULL DEFAULT 'other',
  exam_date TEXT,
  start_page INTEGER NOT NULL DEFAULT 1,
  end_page INTEGER,
  findings TEXT NOT NULL,
  impression TEXT,
  recommendations TEXT,
  key_metrics_json TEXT NOT NULL DEFAULT '{}',
  severity_hint TEXT NOT NULL DEFAULT 'unknown' CHECK(severity_hint IN (${sqlEnum(SEVERITY_HINTS)})),
  needs_attention INTEGER NOT NULL DEFAULT 0 CHECK(needs_attention IN (0, 1)),
  attention_reason TEXT,
  user_edited INTEGER NOT NULL DEFAULT 0 CHECK(user_edited IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_clinical_findings_member_date
  ON clinical_findings(member_id, exam_date, system_id);
CREATE INDEX IF NOT EXISTS idx_clinical_findings_doc
  ON clinical_findings(document_id);

CREATE TABLE IF NOT EXISTS attention_items (
  id TEXT PRIMARY KEY,
  member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK(item_type IN ('needs_member', 'lab_result', 'clinical_finding', 'document_meta')),
  target_id TEXT,
  page_number INTEGER NOT NULL DEFAULT 1,
  region_hint TEXT,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  suggested_member_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_attention_items_status
  ON attention_items(status, member_id, document_id);

CREATE TABLE IF NOT EXISTS member_notes (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  effective_date TEXT,
  content TEXT NOT NULL,
  structured_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_member_notes_member
  ON member_notes(member_id, effective_date);

CREATE TABLE IF NOT EXISTS assessment_jobs (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  trigger_data_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN (${sqlEnum(JOB_STATUSES)})),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  calls_made INTEGER NOT NULL DEFAULT 0,
  debounce_until TEXT,
  next_retry_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_assessment_jobs_active_member
  ON assessment_jobs(member_id)
  WHERE status IN ('queued', 'running', 'retry_wait', 'waiting_auth');
CREATE INDEX IF NOT EXISTS idx_assessment_jobs_claim
  ON assessment_jobs(status, debounce_until, next_retry_at);

CREATE TABLE IF NOT EXISTS assessment_snapshots (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  based_on_data_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('published', 'archived')),
  review_status TEXT NOT NULL CHECK(review_status IN (${sqlEnum(REVIEW_STATUSES)})),
  model_id TEXT NOT NULL,
  review_model_id TEXT,
  calls_made INTEGER NOT NULL DEFAULT 0,
  safety_removed_count INTEGER NOT NULL DEFAULT 0,
  draft_json TEXT NOT NULL,
  source_ref_map_json TEXT NOT NULL DEFAULT '{}',
  note_ref_map_json TEXT NOT NULL DEFAULT '{}',
  published_at TEXT NOT NULL,
  archived_at TEXT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_assessment_snapshots_one_published
  ON assessment_snapshots(member_id)
  WHERE status = 'published';
CREATE INDEX IF NOT EXISTS idx_assessment_snapshots_member_version
  ON assessment_snapshots(member_id, version DESC);

CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  snapshot_id TEXT REFERENCES assessment_snapshots(id) ON DELETE SET NULL,
  action_key TEXT NOT NULL,
  domain TEXT NOT NULL CHECK(domain IN ('review', 'watch', 'lifestyle', 'question')),
  is_top_priority INTEGER NOT NULL DEFAULT 0 CHECK(is_top_priority IN (0, 1)),
  title TEXT NOT NULL,
  first_step TEXT NOT NULL,
  timing TEXT NOT NULL,
  department TEXT,
  caution TEXT,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'completed', 'dismissed')),
  user_schedule_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_action_items_member_status
  ON action_items(member_id, status);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS chat_threads (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(id, member_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_chat_threads_member_updated
  ON chat_threads(member_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  content TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  citations_json TEXT NOT NULL DEFAULT '[]',
  model_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('completed', 'streaming', 'aborted', 'failed')),
  error_message TEXT,
  safety_flagged INTEGER NOT NULL DEFAULT 0 CHECK(safety_flagged IN (0, 1)),
  safety_notice TEXT,
  red_flag_detected INTEGER NOT NULL DEFAULT 0 CHECK(red_flag_detected IN (0, 1)),
  created_at TEXT NOT NULL,
  FOREIGN KEY (thread_id, member_id) REFERENCES chat_threads(id, member_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_created
  ON chat_messages(thread_id, created_at ASC);
`.trim();
}

function tightenFilePermissions(path: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // 非阻塞权限加固
  }
}

function quarantineOrphanChatRows(db: Database.Database): {
  orphanThreadIds: string[];
  mismatchMessageIds: string[];
} {
  // 迁表或开库时检出所有孤儿线程（所属成员已不存在）以及与成员/线程不一致的历史消息，转存隔离审计区绝不静默丢弃
  const orphanThreads = db
    .prepare(
      `SELECT t.*
      FROM chat_threads t
      LEFT JOIN members mem ON mem.id = t.member_id
      WHERE mem.id IS NULL`
    )
    .all() as Array<Record<string, unknown>>;

  const mismatchRows = db
    .prepare(
      `SELECT m.*, t.member_id AS thread_member_id
      FROM chat_messages m
      LEFT JOIN chat_threads t ON t.id = m.thread_id
      LEFT JOIN members mem ON mem.id = t.member_id
      WHERE t.id IS NULL OR mem.id IS NULL OR t.member_id != m.member_id`
    )
    .all() as Array<Record<string, unknown>>;

  if (orphanThreads.length > 0 || mismatchRows.length > 0) {
    const existingRow = db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'v3_chat_migration_quarantine_v4'")
      .get() as { value_json: string } | undefined;
    let prevItems: unknown[] = [];
    if (existingRow) {
      try {
        const parsed = JSON.parse(existingRow.value_json);
        if (Array.isArray(parsed)) prevItems = parsed;
      } catch {
        prevItems = [];
      }
    }
    const nextQuarantine = [
      ...prevItems,
      {
        migratedAt: new Date().toISOString(),
        reason: 'v2_to_v3_chat_fk_quarantine',
        orphanThreads,
        rows: mismatchRows
      }
    ];
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)'
    ).run('v3_chat_migration_quarantine_v4', JSON.stringify(nextQuarantine), new Date().toISOString());
  }

  return {
    orphanThreadIds: orphanThreads
      .filter((t): t is Record<string, unknown> & { id: string } => typeof t.id === 'string')
      .map((t) => t.id),
    mismatchMessageIds: mismatchRows
      .filter((r): r is Record<string, unknown> & { id: string } => typeof r.id === 'string')
      .map((r) => r.id)
  };
}

function migrateChatTablesToCompositeForeignKey(db: Database.Database): void {
  const fkInfo = db.prepare('PRAGMA foreign_key_list(chat_messages)').all() as Array<{ table: string; from: string }>;
  const threadFkCols = fkInfo.filter((row) => row.table === 'chat_threads');
  const hasCompositeThreadFk = threadFkCols.some((row) => row.from === 'member_id');
  if (hasCompositeThreadFk) {
    return;
  }

  quarantineOrphanChatRows(db);

  db.exec(`
    CREATE TABLE chat_threads_v3_new (
      id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(id, member_id)
    ) STRICT;

    INSERT INTO chat_threads_v3_new (id, member_id, title, created_at, updated_at)
    SELECT t.id, t.member_id, t.title, t.created_at, t.updated_at
    FROM chat_threads t
    INNER JOIN members mem ON mem.id = t.member_id;

    CREATE TABLE chat_messages_v3_new (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      citations_json TEXT NOT NULL DEFAULT '[]',
      model_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('completed', 'streaming', 'aborted', 'failed')),
      error_message TEXT,
      safety_flagged INTEGER NOT NULL DEFAULT 0 CHECK(safety_flagged IN (0, 1)),
      safety_notice TEXT,
      red_flag_detected INTEGER NOT NULL DEFAULT 0 CHECK(red_flag_detected IN (0, 1)),
      created_at TEXT NOT NULL,
      FOREIGN KEY (thread_id, member_id) REFERENCES chat_threads_v3_new(id, member_id) ON DELETE CASCADE
    ) STRICT;

    INSERT INTO chat_messages_v3_new (
      id, thread_id, member_id, role, content, attachments_json, citations_json,
      model_id, status, error_message, safety_flagged, safety_notice, red_flag_detected, created_at
    )
    SELECT
      m.id, m.thread_id, t.member_id, m.role, m.content, m.attachments_json, m.citations_json,
      m.model_id, m.status, m.error_message, m.safety_flagged, m.safety_notice, m.red_flag_detected, m.created_at
    FROM chat_messages m
    INNER JOIN chat_threads_v3_new t ON t.id = m.thread_id AND t.member_id = m.member_id;

    DROP TABLE chat_messages;
    DROP TABLE chat_threads;
    ALTER TABLE chat_threads_v3_new RENAME TO chat_threads;
    ALTER TABLE chat_messages_v3_new RENAME TO chat_messages;

    CREATE INDEX IF NOT EXISTS idx_chat_threads_member_updated
      ON chat_threads(member_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_created
      ON chat_messages(thread_id, created_at ASC);
  `);
}

/** 打开并初始化 V4 精简 15 表 SQLite 数据库（启用 FK + WAL + 0o600 私密权限，严格守护版本迁移） */
export function openV4Database(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  tightenFilePermissions(dbPath);

  try {
    const existingVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
    if (existingVersion > V4_SCHEMA_VERSION) {
      throw new Error(`数据库结构版本（v${existingVersion}）高于当前应用支持范围（v${V4_SCHEMA_VERSION}），已拒绝写入以防降级损坏`);
    }

    db.pragma('secure_delete = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');

    // 表重建迁移期间暂关外键，提交后立即开启并全库校验
    db.pragma('foreign_keys = OFF');
    const initTx = db.transaction(() => {
      db.exec(buildV4SchemaSql());
      if (existingVersion > 0 && existingVersion < V4_SCHEMA_VERSION) {
        migrateChatTablesToCompositeForeignKey(db);
      } else if (existingVersion === V4_SCHEMA_VERSION) {
        const cleaned = quarantineOrphanChatRows(db);
        const delMsgStmt = db.prepare('DELETE FROM chat_messages WHERE id = ?');
        for (const mid of cleaned.mismatchMessageIds) {
          delMsgStmt.run(mid);
        }
        const delThreadStmt = db.prepare('DELETE FROM chat_threads WHERE id = ?');
        for (const tid of cleaned.orphanThreadIds) {
          delThreadStmt.run(tid);
        }
      }
      db.pragma(`user_version = ${V4_SCHEMA_VERSION}`);
    });
    initTx();
    db.pragma('foreign_keys = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
