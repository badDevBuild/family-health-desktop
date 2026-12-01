import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { stableHash } from '@core';

type Checkpoint = Record<string, unknown>;
const clinicalTables = ['persons', 'person_revisions', 'person_context_revisions', 'person_name_aliases',
  'source_objects', 'source_occurrences', 'documents', 'document_conversions', 'source_spans',
  'source_manifests', 'source_manifest_spans', 'encounters', 'encounter_documents', 'acceptance_decisions',
  'observations', 'observation_revisions', 'observation_evidence_holds', 'clinical_statements', 'user_notes', 'action_items', 'action_events',
  'document_commits', 'report_records', 'report_source_links', 'report_metadata_revisions', 'report_clinical_contexts',
  'concept_definitions', 'concept_aliases', 'observation_concept_mappings', 'system_fact_links', 'health_events_v2',
  'event_report_links', 'review_issues', 'member_assessment_snapshots_v3', 'concept_mapping_corrections',
  'snapshot_evidence', 'derived_snapshots', 'system_analysis_snapshots_v2', 'action_adoptions_v2',
  'lifestyle_proposals_v2', 'event_relation_changes'];

function sameRows(current: Database.Database, old: Database.Database, table: string): boolean {
  const hashes = (db: Database.Database) => {
    // 旧备份没有按修订保存的来源待核记录，只有当前表也为空时才视为相同。
    if (table === 'observation_evidence_holds'
      && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return [];
    return (db.prepare(`SELECT * FROM ${table}`).all() as unknown[])
    .map((row) => {
      if (table !== 'observation_revisions') return stableHash(row);
      const { reference_details_json, ...revision } = row as Record<string, unknown>;
      // 45 版没有该列。缺省与空列同义，但任何已记录的状态或依据都参与保护表核对。
      return stableHash(reference_details_json == null ? revision : { ...revision, reference_details_json });
    }).sort();
  };
  return stableHash(hashes(current)) === stableHash(hashes(old));
}

/** 仅恢复本机自动备份中的任务缓存。结果表、其他任务和原终态完全不回滚。 */
export function readStoppedAssessmentCheckpoint(db: Database.Database, root: string, jobId: string): {
  assessmentTurns: Record<string, unknown>; sourceHash: string; pointName: string;
} | null {
  const current = db.prepare('SELECT * FROM jobs WHERE id=? AND status=\'cancelled\'').get(jobId) as {
    id: string; person_id: string; batch_id: string; stage: string; checkpoint_json: string;
  } | undefined;
  if (!current || !['analyze', 'review_derived', 'guidance', 'system_analysis', 'system_review'].includes(current.stage)) return null;
  const cp = JSON.parse(current.checkpoint_json) as Checkpoint;
  const documents = cp.documentIds as string[] | undefined;
  const processed = new Set(cp.processedDocumentIds as string[] | undefined);
  if (!documents?.length || !documents.every(id => processed.has(id)) || cp.assessmentTurns) return null;
  const consent = db.prepare('SELECT * FROM consents WHERE id=? AND revoked_at IS NULL').get(cp.consentId) as object | undefined;
  if (!consent || db.prepare('SELECT 1 FROM job_attempts WHERE job_id=? AND finished_at IS NULL').get(jobId)) return null;
  const directory = join(root, 'recovery-points');
  let names: string[];
  try { names = readdirSync(directory).filter(name => /^(?:daily-\d{4}-\d{2}-\d{2}|weekly-\d{4}-W\d{2})\.db$/.test(name)).sort().reverse(); }
  catch { return null; }
  for (const name of names) {
    let old: Database.Database | undefined;
    try {
      const path = join(directory, name);
      if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) continue;
      old = new Database(path, { readonly: true, fileMustExist: true });
      old.pragma('query_only = ON'); old.exec('BEGIN');
      const workspaceId = (database: Database.Database) => (database.prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }).id;
      if (workspaceId(db) !== workspaceId(old)) continue;
      const prior = old.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) as typeof current;
      if (!prior || prior.person_id !== current.person_id || prior.batch_id !== current.batch_id) continue;
      const saved = JSON.parse(prior.checkpoint_json) as Checkpoint;
      if (['consentId', 'documentIds', 'processedDocumentIds', 'assessmentRestartAfter'].some(key => stableHash(saved[key] ?? null) !== stableHash(cp[key] ?? null))) continue;
      if (stableHash(old.prepare('SELECT * FROM consents WHERE id=?').get(cp.consentId)) !== stableHash(consent)) continue;
      const turns = saved.assessmentTurns as Record<string, { consentId: string; documentId: string; output: {
        phase?: string; signature?: string; responseHash?: string; response?: { threadId?: string; turnId?: string; output?: unknown };
      } }> | undefined;
      if (!turns || !Object.keys(turns).length || Object.keys(turns).length > 48) continue;
      const runtime = Object.values(cp.runtimeTurns as Record<string, { state: {
        threadId: string | null; turnId: string | null; phase: string; terminalStatus: string | null;
      } }> ?? {}).map(turn => turn.state);
      let completed = 0;
      const valid = Object.entries(turns).every(([signature, turn]) => {
        if (turn.consentId !== cp.consentId || !documents.includes(turn.documentId) || !turn.output) return false;
        if (turn.output.phase !== 'response_saved') return true;
        const response = turn.output.response;
        if (turn.output.signature !== signature || !response || !Object.hasOwn(response, 'output')
          || turn.output.responseHash !== stableHash(response)) return false;
        completed += 1;
        return runtime.some(state => state.threadId === response.threadId && state.turnId === response.turnId
          && state.phase === 'turn_terminal' && state.terminalStatus === 'completed');
      });
      if (!valid || completed === 0 || old.pragma('integrity_check', { simple: true }) !== 'ok') continue;
      if (!clinicalTables.every(table => sameRows(db, old!, table))) continue;
      return { assessmentTurns: turns, sourceHash: stableHash(turns), pointName: name };
    } catch { /* 损坏、异库或版本不同的恢复点不能用于续跑。 */ }
    finally { old?.close(); }
  }
  return null;
}

/** 同一个任务跨日恢复仍使用首次分析的参考日，不借“今天”改变已保存请求的签名。 */
export function assessmentReferenceDate(db: Database.Database, jobId: string, fallback: string): string {
  const row = db.prepare('SELECT checkpoint_json FROM jobs WHERE id=?').get(jobId) as { checkpoint_json: string };
  const cp = JSON.parse(row.checkpoint_json) as Checkpoint;
  const old = db.prepare(`SELECT started_at FROM ai_transmissions WHERE job_id=? AND stage='member_assessment'
    AND started_at >= ? ORDER BY started_at,rowid LIMIT 1`).get(jobId, cp.assessmentRestartAfter ?? '') as { started_at: string } | undefined;
  const value = cp.assessmentReferenceDate ?? old?.started_at.slice(0, 10) ?? fallback;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('ASSESSMENT_REFERENCE_DATE_INVALID');
  }
  if (cp.assessmentReferenceDate === undefined) db.prepare('UPDATE jobs SET checkpoint_json=? WHERE id=? AND checkpoint_json=?')
    .run(JSON.stringify({ ...cp, assessmentReferenceDate: value }), jobId, row.checkpoint_json);
  return value;
}
