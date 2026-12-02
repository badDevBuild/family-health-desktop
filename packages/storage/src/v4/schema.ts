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

/** V4 精简 13 张表清单（用于架构红线与完整性校验） */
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
  'app_settings'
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

/** 打开并初始化 V4 精简 13 表 SQLite 数据库（启用 FK + WAL + 0o600 私密权限） */
export function openV4Database(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  tightenFilePermissions(dbPath);

  db.pragma('foreign_keys = ON');
  db.pragma('secure_delete = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');

  const initTx = db.transaction(() => {
    db.exec(buildV4SchemaSql());
    db.pragma('user_version = 1');
  });
  initTx();
  return db;
}
