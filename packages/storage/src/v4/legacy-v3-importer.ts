import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  ABNORMAL_FLAGS,
  CLINICAL_FINDING_KINDS,
  DOC_TYPES,
  MemberAssessmentDraftV4Schema,
  softNormalizeClinicalFinding,
  softNormalizeLabResult,
  type AbnormalFlag,
  type ClinicalFindingKind,
  type DocType,
  type MemberAssessmentDraftV4,
  type ValueComparator
} from '@engine';
import type { V4HealthStore } from './index.js';

export interface LegacyV3ImportReceipt {
  alreadyImported: boolean;
  importedAt: string;
  legacyDbPath: string;
  backupDbPath: string | null;
  counts: {
    members: number;
    documents: number;
    labResults: number;
    clinicalFindings: number;
    memberNotes: number;
    snapshots: number;
    actionItems: number;
  };
}

const IMPORT_SETTING_KEY = 'legacy_v3_import_receipt';

const DOC_TYPE_SET = new Set<string>(DOC_TYPES);
const FINDING_KIND_SET = new Set<string>(CLINICAL_FINDING_KINDS);
const ABNORMAL_SET = new Set<string>(ABNORMAL_FLAGS);

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return Boolean(row);
}

function getColumnSet(db: Database.Database, tableName: string): Set<string> {
  if (!tableExists(db, tableName)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function normalizeVaultRelPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return normalized.startsWith('vault/') ? normalized : `vault/${normalized}`;
}

function nonEmptyText(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function mapLegacyDocType(rawKind: string | null | undefined): DocType {
  if (!rawKind) return 'other';
  const norm = rawKind.trim().toLowerCase();
  if (DOC_TYPE_SET.has(norm)) return norm as DocType;
  if (norm.includes('checkup') || norm.includes('exam') || norm.includes('physical') || norm.includes('体检')) return 'checkup';
  if (norm.includes('lab') || norm.includes('blood') || norm.includes('检验') || norm.includes('化验')) return 'lab';
  if (norm.includes('imaging') || norm.includes('ultrasound') || norm.includes('ct') || norm.includes('mri') || norm.includes('影像') || norm.includes('超声')) return 'imaging';
  if (norm.includes('path') || norm.includes('病理')) return 'pathology';
  if (norm.includes('discharge') || norm.includes('出院')) return 'discharge';
  if (norm.includes('outpatient') || norm.includes('clinic') || norm.includes('门诊')) return 'outpatient';
  if (norm.includes('prescrip') || norm.includes('med') || norm.includes('处方')) return 'prescription';
  if (norm.includes('vaccin') || norm.includes('接种')) return 'vaccination';
  return 'other';
}

function mapLegacyFindingKind(rawKind: string | null | undefined, docType?: DocType): ClinicalFindingKind {
  const combined = `${rawKind ?? ''}`.trim().toLowerCase();
  if (FINDING_KIND_SET.has(combined)) return combined as ClinicalFindingKind;
  if (/影像|超声|彩超|b超|ct|mri|dr|x线|胸片|摄影/.test(combined)) return 'imaging';
  if (/病理|活检|tct|hpv/.test(combined)) return 'pathology';
  if (/出院|住院/.test(combined)) return 'discharge_summary';
  if (/门诊|病历|问诊|就诊/.test(combined)) return 'outpatient_note';
  if (/总检|体检结论|综述|健康建议|汇总/.test(combined)) return 'checkup_summary';
  if (/心电|ecg|肺功能|电测听|脑电/.test(combined)) return 'ecg_or_function';
  if (/用药|处方/.test(combined)) return 'medication_record';
  if (/接种|疫苗|内镜|肠镜|胃镜|手术/.test(combined)) return 'procedure_or_vaccine';
  if (docType === 'imaging') return 'imaging';
  if (docType === 'pathology') return 'pathology';
  if (docType === 'discharge') return 'discharge_summary';
  if (docType === 'outpatient') return 'outpatient_note';
  if (docType === 'checkup') return 'checkup_summary';
  if (docType === 'prescription') return 'medication_record';
  return 'other';
}

function mapLegacyComparator(qualifier: string | null | undefined): ValueComparator | null {
  if (!qualifier) return null;
  const q = qualifier.trim().toLowerCase();
  if (q === '<' || q === 'lt') return 'lt';
  if (q === '<=' || q === '≤' || q === 'lte') return 'lte';
  if (q === '>' || q === 'gt') return 'gt';
  if (q === '>=' || q === '≥' || q === 'gte') return 'gte';
  if (q === '=' || q === 'eq') return 'eq';
  return null;
}

function mapLegacySystemStatus(rawStatus: unknown): 'normal' | 'attention' | 'urgent' | 'no_data' {
  const norm = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (norm === 'no_signal_in_scope' || norm === 'insufficient_data' || norm === 'no_data') return 'no_data';
  if (norm === 'stable' || norm === 'normal') return 'normal';
  if (norm === 'urgent') return 'urgent';
  return 'attention';
}

function mapLegacyActionDomain(act: Record<string, unknown>): 'review' | 'lifestyle' | 'watch' {
  const explicit = typeof act.domain === 'string' ? act.domain.trim().toLowerCase() : '';
  if (explicit === 'review' || explicit === 'lifestyle' || explicit === 'watch') return explicit;
  const kind = typeof act.kind === 'string' ? act.kind.trim().toLowerCase() : '';
  if (kind === 'habit') return 'lifestyle';
  if (kind === 'self_monitor') return 'watch';
  if (kind === 'test_followup' || kind === 'seek_care' || kind === 'treatment_discussion' || kind === 'documented_plan') {
    return 'review';
  }
  return 'watch';
}

function mapLegacyDraftPayload(rawJson: string): MemberAssessmentDraftV4 | null {
  try {
    const raw = JSON.parse(rawJson) as Record<string, unknown>;
    const overviewRaw = (raw.overview ?? {}) as Record<string, unknown>;
    const claimsList = Array.isArray(raw.claims) ? (raw.claims as Array<Record<string, unknown>>) : [];
    const claimTextById = new Map<string, string>();
    for (const c of claimsList) {
      const cid = nonEmptyText(c.id);
      const claimText = nonEmptyText(c.text) ?? nonEmptyText(c.statement);
      if (cid && claimText) {
        claimTextById.set(cid, claimText);
      }
    }

    const systemsRaw = Array.isArray(raw.systems) ? (raw.systems as Array<Record<string, unknown>>) : [];
    const actionsRaw = Array.isArray(raw.actions) ? (raw.actions as Array<Record<string, unknown>>) : [];

    const draftCandidate = {
      overview: {
        headline: nonEmptyText(overviewRaw.headline) ?? '历史综合解读（已从旧版导入）',
        summary: nonEmptyText(overviewRaw.summary) ?? '已完整保留旧版成员综合解读内容。',
        limitations: Array.isArray(overviewRaw.limitations) ? overviewRaw.limitations : []
      },
      systems: systemsRaw.map((sys) => {
        const claimIds = Array.isArray(sys.claimIds) ? sys.claimIds.filter((x): x is string => typeof x === 'string') : [];
        const keyFacts = claimIds.map((cid) => claimTextById.get(cid)).filter((x): x is string => Boolean(x));
        return {
          systemId: typeof sys.systemId === 'string' ? sys.systemId : 'other',
          status: mapLegacySystemStatus(sys.status),
          headline: nonEmptyText(sys.headline) ?? '系统评估摘要',
          summary: typeof sys.summary === 'string' && sys.summary.trim() ? sys.summary : '详见历史指标与原件记录。',
          keyFacts,
          sourceRefs: []
        };
      }),
      crossSystemInsights: [],
      actions: actionsRaw.map((act, idx) => ({
        id: nonEmptyText(act.id) ?? `legacy-act-${idx + 1}`,
        domain: mapLegacyActionDomain(act),
        isTopPriority: Boolean(
          act.isTopPriority
          || act.priority === 'urgent'
          || act.priority === 'important'
          || act.urgency === 'urgent'
          || act.urgency === 'soon'
        ),
        title: nonEmptyText(act.title) ?? '健康关注建议',
        firstStep: nonEmptyText(act.firstStep) ?? nonEmptyText(act.detail) ?? nonEmptyText(act.why) ?? '请结合医生建议跟进',
        timing: nonEmptyText(act.timing) ?? nonEmptyText(act.dueText) ?? '按需跟进',
        ...(nonEmptyText(act.caution) ? { caution: nonEmptyText(act.caution) } : {}),
        sourceRefs: []
      }))
    };

    return MemberAssessmentDraftV4Schema.parse(draftCandidate);
  } catch {
    return null;
  }
}

/**
 * 零丢失 V3 -> V4 迁入器：
 * 1. 首先将旧 `health.db` 原子复制为冷备份（只读打开源库，绝不改写旧库）；
 * 2. 零拷贝复用原 `vault_relative_path` 原件引用（自动补齐 `vault/` 前缀）；
 * 3. 迁入成员与别名、文档、检验与文本类临床陈述、手动备注、行动项及最新 `current`/`published` 评估快照（标 `legacy_imported`）。
 */
export function importLegacyV3Database(params: {
  legacyDbPath: string;
  store: V4HealthStore;
  backupDir?: string;
}): LegacyV3ImportReceipt {
  const existingReceipt = params.store.jobs.getSetting<LegacyV3ImportReceipt>(IMPORT_SETTING_KEY);
  if (existingReceipt) {
    return { ...existingReceipt, alreadyImported: true };
  }

  if (!existsSync(params.legacyDbPath)) {
    throw new Error(`旧版数据库不存在：${params.legacyDbPath}`);
  }

  const backupDir = params.backupDir ?? params.store.vault.backupsDir;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDbPath = join(backupDir, `health-v3-backup-${stamp}.db`);
  copyFileSync(params.legacyDbPath, backupDbPath);
  if (process.platform !== 'win32') {
    try {
      chmodSync(backupDbPath, 0o600);
    } catch {
      // 非阻塞
    }
  }

  const legacyDb = new Database(params.legacyDbPath, { readonly: true });
  const counts = {
    members: 0,
    documents: 0,
    labResults: 0,
    clinicalFindings: 0,
    memberNotes: 0,
    snapshots: 0,
    actionItems: 0
  };

  try {
    const tx = params.store.db.transaction(() => {
      const now = new Date().toISOString();

      // 1. 成员与历史别名
      const aliasMap = new Map<string, string[]>();
      if (tableExists(legacyDb, 'person_name_aliases')) {
        const aliasRows = legacyDb
          .prepare('SELECT person_id, reported_name FROM person_name_aliases WHERE revoked_at IS NULL')
          .all() as Array<{ person_id: string; reported_name: string }>;
        for (const a of aliasRows) {
          const arr = aliasMap.get(a.person_id) ?? [];
          arr.push(a.reported_name);
          aliasMap.set(a.person_id, arr);
        }
      }

      const importedMemberIds = new Set<string>();
      if (tableExists(legacyDb, 'persons')) {
        const persons = legacyDb
          .prepare('SELECT id, display_name, relation, birth_year, gender_context, archived_at, created_at FROM persons')
          .all() as Array<{
            id: string;
            display_name: string;
            relation: string | null;
            birth_year: number | null;
            gender_context: string | null;
            archived_at: string | null;
            created_at: string;
          }>;
        const insertMember = params.store.db.prepare(
          `INSERT OR IGNORE INTO members (
            id, display_name, relation, birth_year, gender_context, aliases_json,
            family_context_note, data_version, archived_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)`
        );
        for (const p of persons) {
          importedMemberIds.add(p.id);
          const res = insertMember.run(
            p.id,
            p.display_name,
            p.relation?.trim() || '家人',
            p.birth_year ?? null,
            p.gender_context ?? null,
            JSON.stringify([...new Set(aliasMap.get(p.id) ?? [])]),
            p.archived_at ?? null,
            p.created_at,
            now
          );
          if (res.changes > 0) counts.members += 1;
        }
      }

      // 2. 文档（零拷贝复用 vault_relative_path，补全标题/机构/页数/报告日期）
      const docOwnerMap = new Map<string, string | null>();
      const docTypeMap = new Map<string, DocType>();
      if (tableExists(legacyDb, 'documents') && tableExists(legacyDb, 'source_objects')) {
        const hasOccurrences = tableExists(legacyDb, 'source_occurrences');
        const hasManifests = tableExists(legacyDb, 'source_manifests');
        const hasReportMeta = tableExists(legacyDb, 'report_records') && tableExists(legacyDb, 'report_source_links');

        const manifestByDoc = new Map<string, { displayName: string | null; totalUnits: number | null }>();
        if (hasManifests) {
          const mRows = legacyDb
            .prepare('SELECT document_id, original_display_name, total_units FROM source_manifests')
            .all() as Array<{ document_id: string; original_display_name: string | null; total_units: number | null }>;
          for (const mr of mRows) {
            manifestByDoc.set(mr.document_id, { displayName: mr.original_display_name, totalUnits: mr.total_units });
          }
        }

        const reportMetaByDoc = new Map<string, { title: string | null; organization: string | null; reportDate: string | null; reportKind: string | null }>();
        if (hasReportMeta) {
          const rRows = legacyDb
            .prepare(
              `SELECT l.document_id, r.title, r.organization, r.report_date, r.report_kind
               FROM report_source_links l
               JOIN report_records r ON r.id = l.report_id`
            )
            .all() as Array<{
              document_id: string;
              title: string | null;
              organization: string | null;
              report_date: string | null;
              report_kind: string | null;
            }>;
          for (const rr of rRows) {
            if (!reportMetaByDoc.has(rr.document_id)) {
              reportMetaByDoc.set(rr.document_id, {
                title: rr.title,
                organization: rr.organization,
                reportDate: rr.report_date,
                reportKind: rr.report_kind
              });
            }
          }
        }

        const docRows = legacyDb
          .prepare(
            `SELECT d.id, d.person_id, d.document_kind, d.status, d.excluded_from_analysis, d.confirmed_reported_name, d.created_at,
                    so.sha256, so.media_type, so.size, so.vault_relative_path
             FROM documents d
             JOIN source_objects so ON so.id = d.source_object_id`
          )
          .all() as Array<{
            id: string;
            person_id: string | null;
            document_kind: string;
            status: string;
            excluded_from_analysis: number;
            confirmed_reported_name: string | null;
            created_at: string;
            sha256: string;
            media_type: string;
            size: number;
            vault_relative_path: string;
          }>;

        const nameStmt = hasOccurrences
          ? legacyDb.prepare('SELECT display_name FROM source_occurrences WHERE source_object_id = (SELECT source_object_id FROM documents WHERE id = ?) LIMIT 1')
          : null;

        const insertDoc = params.store.db.prepare(
          `INSERT OR IGNORE INTO documents (
            id, member_id, display_name, vault_rel_path, sha256, media_type, file_size,
            page_count, doc_type, title, organization, exam_date, report_date,
            reported_subject_name, status, excluded, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const d of docRows) {
          const ownerId = d.person_id && importedMemberIds.has(d.person_id) ? d.person_id : null;
          docOwnerMap.set(d.id, ownerId);
          const occRow = nameStmt?.get(d.id) as { display_name?: string } | undefined;
          const manifest = manifestByDoc.get(d.id);
          const reportMeta = reportMetaByDoc.get(d.id);
          const displayName = occRow?.display_name?.trim() || manifest?.displayName?.trim() || `${d.id.slice(0, 8)}.bin`;
          const docType = mapLegacyDocType(d.document_kind || reportMeta?.reportKind);
          docTypeMap.set(d.id, docType);
          const pageCount = manifest?.totalUnits && manifest.totalUnits >= 1 ? manifest.totalUnits : 1;
          const mappedStatus =
            d.status === 'failed'
              ? 'failed'
              : !ownerId
                ? 'needs_member'
                : d.status === 'needs_review'
                  ? 'ready_with_attention'
                  : 'ready';
          const res = insertDoc.run(
            d.id,
            ownerId,
            displayName,
            normalizeVaultRelPath(d.vault_relative_path),
            d.sha256,
            d.media_type,
            d.size,
            pageCount,
            docType,
            nonEmptyText(reportMeta?.title),
            nonEmptyText(reportMeta?.organization),
            nonEmptyText(reportMeta?.reportDate),
            nonEmptyText(reportMeta?.reportDate),
            d.confirmed_reported_name ?? null,
            mappedStatus,
            d.excluded_from_analysis ? 1 : 0,
            d.created_at,
            now
          );
          if (res.changes > 0) counts.documents += 1;
        }
      }

      // 3. 观测指标拆分迁入：numeric/qualitative -> lab_results；text -> clinical_findings
      if (tableExists(legacyDb, 'observations') && tableExists(legacyDb, 'observation_revisions')) {
        const revCols = getColumnSet(legacyDb, 'observation_revisions');
        const obsCols = getColumnSet(legacyDb, 'observations');
        const hasValueKind = revCols.has('value_kind');
        const hasEncounters = obsCols.has('encounter_id') && tableExists(legacyDb, 'encounters');
        const hasSpans = tableExists(legacyDb, 'source_spans');

        const obsRows = legacyDb
          .prepare(
            `SELECT o.id, o.person_id, o.concept_key, o.original_name, o.created_at,
                    ${hasValueKind ? 'r.value_kind' : "NULL AS value_kind"},
                    r.raw_text, r.decimal_value, r.qualifier, r.unit, r.reference_range,
                    r.abnormal_flag, r.specimen, r.method,
                    ${hasEncounters ? 'COALESCE(r.clinical_date, e.clinical_date)' : 'r.clinical_date'} AS clinical_date,
                    r.source_span_id
             FROM observations o
             JOIN observation_revisions r
               ON r.observation_id = o.id AND r.revision = o.current_revision
             ${hasEncounters ? 'LEFT JOIN encounters e ON e.id = o.encounter_id' : ''}`
          )
          .all() as Array<{
            id: string;
            person_id: string;
            concept_key: string;
            original_name: string | null;
            created_at: string;
            value_kind: string | null;
            raw_text: string;
            decimal_value: string | null;
            qualifier: string | null;
            unit: string | null;
            reference_range: string | null;
            abnormal_flag: string;
            specimen: string | null;
            method: string | null;
            clinical_date: string | null;
            source_span_id: string;
          }>;

        const spanDocStmt = hasSpans
          ? legacyDb.prepare('SELECT document_id, page_number FROM source_spans WHERE id = ? LIMIT 1')
          : null;

        const insertLab = params.store.db.prepare(
          `INSERT OR IGNORE INTO lab_results (
            id, document_id, member_id, raw_name, canonical_code, display_name, system_id,
            value_text, numeric_value, comparator, unit, normalized_value, normalized_unit,
            converted_from_unit, ref_low, ref_high, ref_text, abnormal_flag, exam_date,
            specimen, method, page_number, region_hint, needs_attention, attention_reason,
            user_edited, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, 0, ?, ?)`
        );

        const insertFindingFromObs = params.store.db.prepare(
          `INSERT OR IGNORE INTO clinical_findings (
            id, document_id, member_id, kind, title, department, body_part, system_id,
            exam_date, start_page, end_page, findings, impression, recommendations,
            key_metrics_json, severity_hint, needs_attention, attention_reason,
            user_edited, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL, '{}', ?, 0, NULL, 0, ?, ?)`
        );

        for (const o of obsRows) {
          if (!importedMemberIds.has(o.person_id)) continue;
          const span = spanDocStmt?.get(o.source_span_id) as { document_id: string; page_number: number | null } | undefined;
          const documentId = span?.document_id;
          if (!documentId || !docOwnerMap.has(documentId)) continue;

          const pageNum = span?.page_number && span.page_number >= 1 ? span.page_number : 1;

          if (o.value_kind === 'text') {
            const title = o.original_name?.trim() || o.concept_key || '临床检查记录';
            const kind = mapLegacyFindingKind(title, docTypeMap.get(documentId));
            const severity = o.abnormal_flag === 'normal'
              ? 'normal'
              : o.abnormal_flag === 'unknown'
                ? 'unknown'
                : 'attention';
            const norm = softNormalizeClinicalFinding(documentId, {
              kind,
              title,
              department: null,
              bodyPart: null,
              examDate: o.clinical_date,
              startPage: pageNum,
              endPage: pageNum,
              findings: o.raw_text,
              impression: null,
              recommendations: null,
              keyMetrics: {},
              severityHint: severity,
              needsAttention: false,
              attentionReason: null
            });
            const res = insertFindingFromObs.run(
              o.id,
              documentId,
              o.person_id,
              norm.kind,
              norm.title,
              norm.systemIds[0] ?? 'other',
              norm.examDate,
              pageNum,
              pageNum,
              norm.findings,
              norm.severityHint,
              o.created_at,
              now
            );
            if (res.changes > 0) counts.clinicalFindings += 1;
            continue;
          }

          const parsedNum = o.decimal_value !== null && Number.isFinite(Number(o.decimal_value))
            ? Number(o.decimal_value)
            : null;
          const flag = ABNORMAL_SET.has(o.abnormal_flag) ? (o.abnormal_flag as AbnormalFlag) : 'unknown';

          const normalized = softNormalizeLabResult(documentId, {
            rawName: o.original_name?.trim() || o.concept_key,
            valueText: o.raw_text,
            numericValue: parsedNum,
            comparator: mapLegacyComparator(o.qualifier),
            unit: o.unit,
            refLow: null,
            refHigh: null,
            refText: o.reference_range,
            abnormalFlag: flag,
            examDate: o.clinical_date,
            specimen: o.specimen,
            method: o.method,
            pageNumber: pageNum,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          });

          const res = insertLab.run(
            o.id,
            documentId,
            o.person_id,
            normalized.rawName,
            normalized.canonicalCode ?? o.concept_key,
            normalized.canonicalName ?? normalized.rawName,
            normalized.systemIds[0] ?? 'other',
            normalized.valueText,
            normalized.numericValue,
            normalized.comparator,
            normalized.unit,
            normalized.normalizedValue,
            normalized.normalizedUnit,
            normalized.convertedFromUnit,
            normalized.normalizedRefLow,
            normalized.normalizedRefHigh,
            normalized.normalizedRefText,
            normalized.abnormalFlag,
            normalized.examDate,
            normalized.specimen,
            normalized.method,
            normalized.pageNumber,
            o.created_at,
            now
          );
          if (res.changes > 0) counts.labResults += 1;
        }
      }

      // 4. 独立 clinical_statements 表（如存在记录）
      if (tableExists(legacyDb, 'clinical_statements')) {
        const stmtRows = legacyDb
          .prepare('SELECT id, person_id, document_id, statement_kind, text, reported_status, created_at FROM clinical_statements')
          .all() as Array<{
            id: string;
            person_id: string;
            document_id: string | null;
            statement_kind: string;
            text: string;
            reported_status: string | null;
            created_at: string;
          }>;

        const insertFinding = params.store.db.prepare(
          `INSERT OR IGNORE INTO clinical_findings (
            id, document_id, member_id, kind, title, department, body_part, system_id,
            exam_date, start_page, end_page, findings, impression, recommendations,
            key_metrics_json, severity_hint, needs_attention, attention_reason,
            user_edited, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 1, 1, ?, ?, NULL, '{}', 'unknown', 0, NULL, 0, ?, ?)`
        );

        for (const s of stmtRows) {
          if (!importedMemberIds.has(s.person_id) || !s.document_id || !docOwnerMap.has(s.document_id)) continue;
          const kind = mapLegacyFindingKind(s.statement_kind, docTypeMap.get(s.document_id));
          const norm = softNormalizeClinicalFinding(s.document_id, {
            kind,
            title: s.statement_kind || '临床记录',
            department: null,
            bodyPart: null,
            examDate: null,
            startPage: 1,
            endPage: null,
            findings: s.text,
            impression: s.reported_status,
            recommendations: null,
            keyMetrics: {},
            severityHint: 'unknown',
            needsAttention: false,
            attentionReason: null
          });
          const res = insertFinding.run(
            s.id,
            s.document_id,
            s.person_id,
            norm.kind,
            norm.title,
            norm.systemIds[0] ?? 'other',
            norm.findings,
            norm.impression,
            s.created_at,
            now
          );
          if (res.changes > 0) counts.clinicalFindings += 1;
        }
      }

      // 5. 手动备注
      if (tableExists(legacyDb, 'user_notes')) {
        const notes = legacyDb
          .prepare('SELECT id, person_id, recorded_at, effective_date, immutable_text, structured_fields_json FROM user_notes')
          .all() as Array<{
            id: string;
            person_id: string;
            recorded_at: string;
            effective_date: string | null;
            immutable_text: string;
            structured_fields_json: string;
          }>;
        const insertNote = params.store.db.prepare(
          `INSERT OR IGNORE INTO member_notes (id, member_id, kind, effective_date, content, structured_json, created_at, updated_at)
           VALUES (?, ?, 'legacy_note', ?, ?, ?, ?, ?)`
        );
        for (const n of notes) {
          if (!importedMemberIds.has(n.person_id)) continue;
          const res = insertNote.run(
            n.id,
            n.person_id,
            n.effective_date,
            n.immutable_text,
            n.structured_fields_json || '{}',
            n.recorded_at,
            now
          );
          if (res.changes > 0) counts.memberNotes += 1;
        }
      }

      // 6. 独立行动项表（先迁入，以便判断快照是否需补同步 actions）
      const legacyActionCountByMember = new Map<string, number>();
      if (tableExists(legacyDb, 'action_items')) {
        const actions = legacyDb
          .prepare('SELECT id, person_id, status, title, detail, due_text, user_schedule_text, updated_at FROM action_items')
          .all() as Array<{
            id: string;
            person_id: string;
            status: string;
            title: string;
            detail: string;
            due_text: string | null;
            user_schedule_text: string | null;
            updated_at: string;
          }>;
        for (const a of actions) {
          if (!importedMemberIds.has(a.person_id)) continue;
          const mappedStatus = a.status === 'completed' || a.status === 'done'
            ? 'completed'
            : a.status === 'dismissed'
              ? 'dismissed'
              : 'open';
          params.store.assessments.insertLegacyActionItem({
            id: a.id,
            memberId: a.person_id,
            actionKey: `legacy-${a.id}`,
            domain: 'watch',
            title: a.title,
            firstStep: a.detail,
            timing: a.due_text ?? '按需跟进',
            status: mappedStatus,
            userScheduleText: a.user_schedule_text,
            updatedAt: a.updated_at
          });
          counts.actionItems += 1;
          legacyActionCountByMember.set(a.person_id, (legacyActionCountByMember.get(a.person_id) ?? 0) + 1);
        }
      }

      // 7. 旧综合快照（同时识别 current 与 published，标为 legacy_imported，保证升级后首屏立即可读）
      if (tableExists(legacyDb, 'member_assessment_snapshots_v3')) {
        const snapRows = legacyDb
          .prepare(
            `SELECT id, person_id, model_id, payload_json, created_at
             FROM member_assessment_snapshots_v3
             WHERE status IN ('current', 'published')
             ORDER BY created_at DESC`
          )
          .all() as Array<{
            id: string;
            person_id: string;
            model_id: string;
            payload_json: string;
            created_at: string;
          }>;
        const seenMembers = new Set<string>();
        for (const row of snapRows) {
          if (!importedMemberIds.has(row.person_id) || seenMembers.has(row.person_id)) continue;
          const draft = mapLegacyDraftPayload(row.payload_json);
          if (!draft) continue;
          seenMembers.add(row.person_id);
          const shouldSyncSnapshotActions = (legacyActionCountByMember.get(row.person_id) ?? 0) === 0;
          params.store.assessments.publishSnapshot({
            memberId: row.person_id,
            basedOnDataVersion: 1,
            reviewStatus: 'legacy_imported',
            modelId: row.model_id,
            callsMade: 0,
            safetyRemovedCount: 0,
            draft,
            publishedAt: row.created_at,
            syncActions: shouldSyncSnapshotActions
          });
          counts.snapshots += 1;
          if (shouldSyncSnapshotActions) {
            counts.actionItems += draft.actions.length;
          }
        }
      }
    });
    tx();

    const receipt: LegacyV3ImportReceipt = {
      alreadyImported: false,
      importedAt: new Date().toISOString(),
      legacyDbPath: params.legacyDbPath,
      backupDbPath,
      counts
    };
    params.store.jobs.setSetting(IMPORT_SETTING_KEY, receipt);
    return receipt;
  } finally {
    legacyDb.close();
  }
}
