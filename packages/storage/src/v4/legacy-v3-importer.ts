import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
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
const LEGACY_PENDING_REPAIR_KEY = 'legacy_v3_pending_repair_v2';
const LEGACY_SOURCE_REFS_REPAIR_KEY = 'legacy_v3_source_refs_repaired_v4';

/** 修复早期迁移器将旧库 queued/pending/processing/blocked 等未完成提取报告误标为 ready 且无任务记录的问题 */
function repairMisimportedPendingLegacyDocuments(legacyDbPath: string, store: V4HealthStore): number {
  if (!existsSync(legacyDbPath)) return 0;
  let repairedCount = 0;
  const legacyDb = new Database(legacyDbPath, { readonly: true });
  try {
    if (!tableExists(legacyDb, 'documents')) return 0;
    const legacyRows = legacyDb
      .prepare(
        `SELECT id FROM documents
         WHERE LOWER(TRIM(status)) IN ('queued', 'pending', 'extracting', 'running', 'processing', 'unassigned', 'blocked')`
      )
      .all() as Array<{ id: string }>;
    if (legacyRows.length === 0) return 0;

    const now = new Date().toISOString();
    const checkDoc = store.db.prepare(
      `SELECT id FROM documents WHERE id = ? AND status = 'ready' AND member_id IS NOT NULL`
    );
    const hasLab = store.db.prepare('SELECT 1 FROM lab_results WHERE document_id = ? LIMIT 1');
    const hasFinding = store.db.prepare('SELECT 1 FROM clinical_findings WHERE document_id = ? LIMIT 1');
    const hasJob = store.db.prepare('SELECT 1 FROM extraction_jobs WHERE document_id = ? LIMIT 1');
    const markQueued = store.db.prepare("UPDATE documents SET status = 'queued', updated_at = ? WHERE id = ?");

    const tx = store.db.transaction(() => {
      for (const r of legacyRows) {
        if (!checkDoc.get(r.id)) continue;
        if (hasLab.get(r.id) || hasFinding.get(r.id) || hasJob.get(r.id)) continue;
        markQueued.run(now, r.id);
        store.jobs.enqueueExtractionJob(r.id);
        repairedCount += 1;
      }
    });
    tx();
    return repairedCount;
  } finally {
    legacyDb.close();
  }
}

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

interface LegacyDocPageTarget {
  documentId: string;
  pageNumber: number;
}

interface MemberDocAliasState {
  sourceRefMap: Record<string, string>;
  docAliasById: Map<string, string>;
}

function createMemberDocAliasState(initialMap?: Record<string, string>): MemberDocAliasState {
  const sourceRefMap: Record<string, string> = initialMap ? { ...initialMap } : {};
  const docAliasById = new Map<string, string>();
  for (const [alias, docId] of Object.entries(sourceRefMap)) {
    if (typeof docId === 'string' && docId.length > 0 && !docAliasById.has(docId)) {
      docAliasById.set(docId, alias);
    }
  }
  return { sourceRefMap, docAliasById };
}

function allocateDocPageRef(state: MemberDocAliasState, documentId: string, pageNumber: number): string {
  let alias = state.docAliasById.get(documentId);
  if (!alias) {
    let seq = state.docAliasById.size + 1;
    while (Object.prototype.hasOwnProperty.call(state.sourceRefMap, `D${seq}`)) {
      seq += 1;
    }
    alias = `D${seq}`;
    state.docAliasById.set(documentId, alias);
    state.sourceRefMap[alias] = documentId;
  }
  return `${alias}#p${Math.max(1, pageNumber)}`;
}

interface LegacyEvidenceMaps {
  docOwnerMap: ReadonlyMap<string, string | null>;
  spanDocPageMap: ReadonlyMap<string, LegacyDocPageTarget>;
  obsDocPageMap: ReadonlyMap<string, LegacyDocPageTarget>;
  csDocMap: ReadonlyMap<string, LegacyDocPageTarget>;
  proposalDocPagesMap: ReadonlyMap<string, LegacyDocPageTarget[]>;
  snapshotActionDocPagesMap: ReadonlyMap<string, LegacyDocPageTarget[]>;
  snapshotEvidenceByIdMap: ReadonlyMap<string, LegacyDocPageTarget>;
}

interface LegacySnapshotEvidenceContext extends LegacyEvidenceMaps {
  memberId: string;
  aliasState?: MemberDocAliasState;
}

function resolveLegacyEvidenceItemTarget(
  item: unknown,
  maps: Pick<LegacyEvidenceMaps, 'docOwnerMap' | 'spanDocPageMap' | 'obsDocPageMap' | 'csDocMap'>,
  extraById?: ReadonlyMap<string, LegacyDocPageTarget>
): LegacyDocPageTarget | undefined {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return undefined;
    return (
      extraById?.get(trimmed)
      ?? maps.spanDocPageMap.get(trimmed)
      ?? maps.obsDocPageMap.get(trimmed)
      ?? maps.csDocMap.get(trimmed)
    );
  }
  if (!item || typeof item !== 'object') return undefined;
  const rec = item as Record<string, unknown>;
  const fromExtra = typeof rec.id === 'string' ? extraById?.get(rec.id) : undefined;
  const fromSpan = typeof rec.sourceSpanId === 'string' ? maps.spanDocPageMap.get(rec.sourceSpanId) : undefined;
  const fromObs = typeof rec.observationId === 'string' ? maps.obsDocPageMap.get(rec.observationId) : undefined;
  const fromCs = typeof rec.id === 'string' ? maps.csDocMap.get(rec.id) : undefined;
  const fromDoc = typeof rec.documentId === 'string' && maps.docOwnerMap.has(rec.documentId)
    ? {
      documentId: rec.documentId,
      pageNumber: typeof rec.pageNumber === 'number' && Number.isInteger(rec.pageNumber) && rec.pageNumber >= 1
        ? rec.pageNumber
        : (parsePageFromLocator(rec.locator) ?? 1)
    }
    : undefined;
  return fromExtra ?? fromSpan ?? fromObs ?? fromCs ?? fromDoc;
}

function collectLegacyEvidenceMaps(
  legacyDb: Database.Database,
  docOwnerMap: ReadonlyMap<string, string | null>
): LegacyEvidenceMaps {
  const spanDocPageMap = new Map<string, LegacyDocPageTarget>();
  if (tableExists(legacyDb, 'source_spans')) {
    const spanRows = legacyDb
      .prepare('SELECT id, document_id, page_number FROM source_spans')
      .all() as Array<{ id: string; document_id: string; page_number: number | null }>;
    for (const s of spanRows) {
      if (!docOwnerMap.has(s.document_id)) continue;
      spanDocPageMap.set(s.id, {
        documentId: s.document_id,
        pageNumber: s.page_number && s.page_number >= 1 ? s.page_number : 1
      });
    }
  }

  const obsDocPageMap = new Map<string, LegacyDocPageTarget>();
  if (tableExists(legacyDb, 'observations') && tableExists(legacyDb, 'observation_revisions')) {
    const obsRows = legacyDb
      .prepare(
        `SELECT o.id, r.source_span_id
         FROM observations o
         JOIN observation_revisions r
           ON r.observation_id = o.id AND r.revision = o.current_revision`
      )
      .all() as Array<{ id: string; source_span_id: string | null }>;
    for (const o of obsRows) {
      if (!o.source_span_id) continue;
      const resolved = spanDocPageMap.get(o.source_span_id);
      if (resolved) {
        obsDocPageMap.set(o.id, resolved);
      }
    }
  }

  const csDocMap = new Map<string, LegacyDocPageTarget>();
  if (tableExists(legacyDb, 'clinical_statements')) {
    const csRows = legacyDb
      .prepare('SELECT id, document_id FROM clinical_statements')
      .all() as Array<{ id: string; document_id: string | null }>;
    for (const cs of csRows) {
      if (cs.document_id && docOwnerMap.has(cs.document_id)) {
        csDocMap.set(cs.id, { documentId: cs.document_id, pageNumber: 1 });
      }
    }
  }

  const baseMaps = { docOwnerMap, spanDocPageMap, obsDocPageMap, csDocMap };

  const proposalDocPagesMap = new Map<string, LegacyDocPageTarget[]>();
  if (tableExists(legacyDb, 'lifestyle_proposals_v2') && getColumnSet(legacyDb, 'lifestyle_proposals_v2').has('evidence_refs_json')) {
    const propRows = legacyDb
      .prepare('SELECT id, evidence_refs_json FROM lifestyle_proposals_v2')
      .all() as Array<{ id: string; evidence_refs_json: string | null }>;
    for (const prop of propRows) {
      if (!prop.evidence_refs_json) continue;
      try {
        const refsRaw = JSON.parse(prop.evidence_refs_json) as unknown[];
        if (!Array.isArray(refsRaw)) continue;
        const targets: LegacyDocPageTarget[] = [];
        for (const item of refsRaw) {
          const picked = resolveLegacyEvidenceItemTarget(item, baseMaps);
          if (picked) targets.push(picked);
        }
        if (targets.length > 0) {
          proposalDocPagesMap.set(prop.id, targets);
        }
      } catch {
        // 忽略损坏 JSON
      }
    }
  }

  // 索引全部 V3 综合快照（不限 status，含已被替代的历史快照）中行动项与 evidenceCatalog 的原页证据，供 assessment-v3: / 孤立行动项回溯
  const snapshotActionDocPagesMap = new Map<string, LegacyDocPageTarget[]>();
  const snapshotEvidenceByIdMap = new Map<string, LegacyDocPageTarget>();
  if (tableExists(legacyDb, 'member_assessment_snapshots_v3')) {
    const snapRows = legacyDb
      .prepare('SELECT id, person_id, payload_json FROM member_assessment_snapshots_v3 ORDER BY created_at DESC')
      .all() as Array<{ id: string; person_id: string; payload_json: string }>;
    for (const snap of snapRows) {
      try {
        const raw = JSON.parse(snap.payload_json) as Record<string, unknown>;
        const evById = new Map<string, LegacyDocPageTarget>();
        if (Array.isArray(raw.evidenceCatalog)) {
          for (const item of raw.evidenceCatalog) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const evId = nonEmptyText(rec.id);
            const target = resolveLegacyEvidenceItemTarget(rec, baseMaps);
            if (evId && target && docOwnerMap.get(target.documentId) === snap.person_id) {
              evById.set(evId, target);
              snapshotEvidenceByIdMap.set(`snapshot:${snap.id}:ev:${evId}`, target);
            }
          }
        }
        const claimEvById = new Map<string, string[]>();
        if (Array.isArray(raw.claims)) {
          for (const c of raw.claims) {
            if (!c || typeof c !== 'object') continue;
            const cid = nonEmptyText((c as Record<string, unknown>).id);
            if (cid) claimEvById.set(cid, asStringArray((c as Record<string, unknown>).evidenceIds));
          }
        }
        if (!Array.isArray(raw.actions)) continue;
        for (const act of raw.actions) {
          if (!act || typeof act !== 'object') continue;
          const rec = act as Record<string, unknown>;
          const targets: LegacyDocPageTarget[] = [];
          if (Array.isArray(rec.evidenceRefs)) {
            for (const er of rec.evidenceRefs) {
              const target = resolveLegacyEvidenceItemTarget(er, baseMaps, evById);
              if (target) targets.push(target);
            }
          }
          const evIds = [
            ...asStringArray(rec.evidenceIds),
            ...asStringArray(rec.claimIds).flatMap((cid) => claimEvById.get(cid) ?? [])
          ];
          for (const evId of evIds) {
            const target = resolveLegacyEvidenceItemTarget(evId, baseMaps, evById);
            if (target) targets.push(target);
          }
          if (targets.length === 0) continue;
          const actId = nonEmptyText(rec.id);
          const dedupeKey = nonEmptyText(rec.dedupeKey);
          if (actId) {
            snapshotActionDocPagesMap.set(`snapshot:${snap.id}:action:${actId}`, targets);
            if (!snapshotActionDocPagesMap.has(`member:${snap.person_id}:action:${actId}`)) {
              snapshotActionDocPagesMap.set(`member:${snap.person_id}:action:${actId}`, targets);
            }
          }
          if (dedupeKey) {
            snapshotActionDocPagesMap.set(`snapshot:${snap.id}:dedupe:${dedupeKey}`, targets);
            if (!snapshotActionDocPagesMap.has(`member:${snap.person_id}:dedupe:${dedupeKey}`)) {
              snapshotActionDocPagesMap.set(`member:${snap.person_id}:dedupe:${dedupeKey}`, targets);
            }
          }
        }
      } catch {
        // 忽略损坏快照 JSON
      }
    }
  }

  return {
    docOwnerMap,
    spanDocPageMap,
    obsDocPageMap,
    csDocMap,
    proposalDocPagesMap,
    snapshotActionDocPagesMap,
    snapshotEvidenceByIdMap
  };
}

function convertAliasRefsToDirectDocRefs(
  refs: readonly string[],
  sourceRefMap: Record<string, string>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    const trimmed = raw.trim();
    if (/^doc:[^#]+(?:#p\d+)?$/i.test(trimmed)) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
      continue;
    }
    const m = /^(D\d+)(?:#p(\d+))?$/i.exec(trimmed);
    if (!m) continue;
    const docId = sourceRefMap[m[1]!.toUpperCase()];
    if (!docId) continue;
    const direct = `doc:${docId}#p${Math.max(1, Number(m[2] ?? '1'))}`;
    if (!seen.has(direct)) {
      seen.add(direct);
      out.push(direct);
    }
  }
  return out;
}

function resolveStandaloneActionSourceRefs(
  rawSourceRef: string | null | undefined,
  memberId: string,
  evMaps: LegacyEvidenceMaps
): string[] {
  const ref = rawSourceRef?.trim();
  if (!ref) return [];
  const targets: LegacyDocPageTarget[] = [];
  const fromObs = evMaps.obsDocPageMap.get(ref);
  if (fromObs) targets.push(fromObs);
  const fromSpan = evMaps.spanDocPageMap.get(ref);
  if (fromSpan) targets.push(fromSpan);
  const fromCs = evMaps.csDocMap.get(ref);
  if (fromCs) targets.push(fromCs);
  const pushOwnedTargets = (candidateTargets: readonly LegacyDocPageTarget[] | undefined): number => {
    if (!candidateTargets || candidateTargets.length === 0) return 0;
    let added = 0;
    for (const t of candidateTargets) {
      if (evMaps.docOwnerMap.get(t.documentId) !== memberId) continue;
      targets.push(t);
      added += 1;
    }
    return added;
  };
  if (ref.startsWith('proposal:')) {
    pushOwnedTargets(evMaps.proposalDocPagesMap.get(ref.slice('proposal:'.length)));
  } else if (ref.startsWith('assessment-v3:')) {
    try {
      const parsed = JSON.parse(ref.slice('assessment-v3:'.length)) as Record<string, unknown>;
      const snapshotId = nonEmptyText(parsed.snapshotId);
      const actionId = nonEmptyText(parsed.actionId);
      const dedupeKey = nonEmptyText(parsed.dedupeKey);
      // 1) 优先使用显式内嵌证据（evidenceRefs / evidenceIds，并查找绑定快照的 evidenceCatalog）；只要命中则绝不再叠加其他快照记录
      if (Array.isArray(parsed.evidenceRefs)) {
        for (const er of parsed.evidenceRefs) {
          const t = resolveLegacyEvidenceItemTarget(er, evMaps);
          if (t) pushOwnedTargets([t]);
        }
      }
      if (Array.isArray(parsed.evidenceIds)) {
        for (const evId of asStringArray(parsed.evidenceIds)) {
          const bySnapEv = snapshotId ? evMaps.snapshotEvidenceByIdMap.get(`snapshot:${snapshotId}:ev:${evId}`) : undefined;
          const t = bySnapEv ?? resolveLegacyEvidenceItemTarget(evId, evMaps);
          if (t) pushOwnedTargets([t]);
        }
      }
      // 2) 显式证据为空时，若已明确绑定 snapshotId，只在该快照内部按 actionId -> dedupeKey 依次回溯，严禁跨快照混入新报告证据
      if (targets.length === 0) {
        if (snapshotId) {
          const bySnapAction = actionId
            ? pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`snapshot:${snapshotId}:action:${actionId}`))
            : 0;
          if (bySnapAction === 0 && dedupeKey) {
            pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`snapshot:${snapshotId}:dedupe:${dedupeKey}`));
          }
        } else {
          const byMemAction = actionId
            ? pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`member:${memberId}:action:${actionId}`))
            : 0;
          if (byMemAction === 0 && dedupeKey) {
            pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`member:${memberId}:dedupe:${dedupeKey}`));
          }
        }
      }
    } catch {
      // 忽略损坏 JSON
    }
  } else if (ref.startsWith('member_assessment_v3:')) {
    const rest = ref.slice('member_assessment_v3:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const snapId = rest.slice(0, sep);
      const actId = rest.slice(sep + 1);
      pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`snapshot:${snapId}:action:${actId}`));
    } else {
      pushOwnedTargets(evMaps.snapshotActionDocPagesMap.get(`member:${memberId}:action:${rest}`));
    }
  }
  if (evMaps.docOwnerMap.get(ref) === memberId) {
    targets.push({ documentId: ref, pageNumber: 1 });
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    if (evMaps.docOwnerMap.get(t.documentId) !== memberId) continue;
    // 独立迁入的历史行动项一律存为自包含 doc:<documentId>#p<page>，避免重生成综合解读重编 D# 后指错原件
    const formatted = `doc:${t.documentId}#p${Math.max(1, t.pageNumber)}`;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      refs.push(formatted);
    }
  }
  return refs;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
}

function parsePageFromLocator(locator: unknown): number | null {
  if (typeof locator !== 'string') return null;
  const trimmed = locator.trim();
  const explicit = trimmed.match(/(?:第\s*(\d+)\s*页|\bp(?:age)?\.?\s*(\d+)\b|#p(\d+))/i);
  const rawNum = explicit?.[1] ?? explicit?.[2] ?? explicit?.[3] ?? (/^\d+$/.test(trimmed) ? trimmed : null);
  if (!rawNum) return null;
  const n = Number(rawNum);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function mapLegacyDraftPayload(
  rawJson: string,
  evidenceCtx?: LegacySnapshotEvidenceContext
): { draft: MemberAssessmentDraftV4; sourceRefMap: Record<string, string> } | null {
  try {
    const raw = JSON.parse(rawJson) as Record<string, unknown>;
    const overviewRaw = (raw.overview ?? {}) as Record<string, unknown>;
    const claimsList = Array.isArray(raw.claims) ? (raw.claims as Array<Record<string, unknown>>) : [];
    const claimTextById = new Map<string, string>();
    const claimEvidenceById = new Map<string, string[]>();
    for (const c of claimsList) {
      const cid = nonEmptyText(c.id);
      const claimText = nonEmptyText(c.text) ?? nonEmptyText(c.statement);
      if (cid && claimText) {
        claimTextById.set(cid, claimText);
      }
      if (cid) {
        claimEvidenceById.set(cid, asStringArray(c.evidenceIds));
      }
    }

    const evTargetById = new Map<string, { documentId: string; pageNumber: number }>();
    if (evidenceCtx && Array.isArray(raw.evidenceCatalog)) {
      for (const item of raw.evidenceCatalog as Array<Record<string, unknown>>) {
        const evId = nonEmptyText(item.id);
        if (!evId) continue;
        const fromSpan = typeof item.sourceSpanId === 'string' ? evidenceCtx.spanDocPageMap.get(item.sourceSpanId) : undefined;
        const fromObs = typeof item.observationId === 'string' ? evidenceCtx.obsDocPageMap.get(item.observationId) : undefined;
        const fromCs = evidenceCtx.csDocMap.get(evId);
        let resolved = fromSpan ?? fromObs ?? fromCs;
        if (!resolved && typeof item.documentId === 'string' && evidenceCtx.docOwnerMap.get(item.documentId) === evidenceCtx.memberId) {
          const explicitPage = typeof item.pageNumber === 'number' && item.pageNumber >= 1
            ? Math.trunc(item.pageNumber)
            : (parsePageFromLocator(item.locator) ?? 1);
          resolved = { documentId: item.documentId, pageNumber: explicitPage };
        }
        if (resolved && evidenceCtx.docOwnerMap.get(resolved.documentId) === evidenceCtx.memberId) {
          evTargetById.set(evId, resolved);
        }
      }
    }

    const aliasState = evidenceCtx?.aliasState ?? createMemberDocAliasState();
    const resolveSourceRefs = (evIds: readonly string[]): string[] => {
      if (!evidenceCtx) return [];
      const refs: string[] = [];
      const seen = new Set<string>();
      for (const evId of evIds) {
        const resolved =
          evTargetById.get(evId)
          ?? evidenceCtx.spanDocPageMap.get(evId)
          ?? evidenceCtx.obsDocPageMap.get(evId)
          ?? evidenceCtx.csDocMap.get(evId);
        if (!resolved || evidenceCtx.docOwnerMap.get(resolved.documentId) !== evidenceCtx.memberId) continue;
        const ref = allocateDocPageRef(aliasState, resolved.documentId, resolved.pageNumber);
        if (!seen.has(ref)) {
          seen.add(ref);
          refs.push(ref);
        }
      }
      return refs;
    };

    const systemsRaw = Array.isArray(raw.systems) ? (raw.systems as Array<Record<string, unknown>>) : [];
    const actionsRaw = Array.isArray(raw.actions) ? (raw.actions as Array<Record<string, unknown>>) : [];

    const draftCandidate = {
      overview: {
        headline: nonEmptyText(overviewRaw.headline) ?? '历史综合解读（已从旧版导入）',
        summary: nonEmptyText(overviewRaw.summary) ?? '已完整保留旧版成员综合解读内容。',
        limitations: Array.isArray(overviewRaw.limitations) ? overviewRaw.limitations : []
      },
      systems: systemsRaw.map((sys) => {
        const claimIds = asStringArray(sys.claimIds);
        const keyFacts = claimIds.map((cid) => claimTextById.get(cid)).filter((x): x is string => Boolean(x));
        const evIds = [
          ...asStringArray(sys.evidenceIds),
          ...claimIds.flatMap((cid) => claimEvidenceById.get(cid) ?? [])
        ];
        return {
          systemId: typeof sys.systemId === 'string' ? sys.systemId : 'other',
          status: mapLegacySystemStatus(sys.status),
          headline: nonEmptyText(sys.headline) ?? '系统评估摘要',
          summary: typeof sys.summary === 'string' && sys.summary.trim() ? sys.summary : '详见历史指标与原件记录。',
          keyFacts,
          sourceRefs: resolveSourceRefs(evIds)
        };
      }),
      crossSystemInsights: [],
      actions: actionsRaw.map((act, idx) => {
        const actClaimIds = asStringArray(act.claimIds);
        const evIds = [
          ...asStringArray(act.evidenceIds),
          ...actClaimIds.flatMap((cid) => claimEvidenceById.get(cid) ?? [])
        ];
        return {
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
          sourceRefs: resolveSourceRefs(evIds)
        };
      })
    };

    return {
      draft: MemberAssessmentDraftV4Schema.parse(draftCandidate),
      sourceRefMap: { ...aliasState.sourceRefMap }
    };
  } catch {
    return null;
  }
}

/** 幂等补齐早期迁入历史综合解读与独立行动项（含 snapshot_id IS NULL）缺失的 sourceRefs 与 sourceRefMap */
function repairLegacySnapshotSourceRefs(legacyDbPath: string, store: V4HealthStore): number {
  if (!existsSync(legacyDbPath)) return 0;
  const legacySnaps = store.db
    .prepare(
      `SELECT id, member_id FROM assessment_snapshots
       WHERE status = 'published' AND review_status = 'legacy_imported' AND source_ref_map_json = '{}'`
    )
    .all() as Array<{ id: string; member_id: string }>;
  const emptyActionRows = store.db
    .prepare(
      `SELECT id, member_id, snapshot_id, action_key, title, source_refs_json
       FROM action_items
       WHERE source_refs_json = '[]'
          OR (snapshot_id IS NULL AND source_refs_json LIKE '%"D%')`
    )
    .all() as Array<{ id: string; member_id: string; snapshot_id: string | null; action_key: string; title: string; source_refs_json: string }>;
  if (legacySnaps.length === 0 && emptyActionRows.length === 0) return 0;

  const legacyDb = new Database(legacyDbPath, { readonly: true });
  try {
    const docRows = store.db
      .prepare('SELECT id, member_id FROM documents WHERE member_id IS NOT NULL')
      .all() as Array<{ id: string; member_id: string }>;
    const docOwnerMap = new Map<string, string | null>(docRows.map((d) => [d.id, d.member_id]));
    const evMaps = collectLegacyEvidenceMaps(legacyDb, docOwnerMap);
    const hasLegacySnapshotsTable = tableExists(legacyDb, 'member_assessment_snapshots_v3');
    const snapStmt = hasLegacySnapshotsTable
      ? legacyDb.prepare(
        `SELECT payload_json FROM member_assessment_snapshots_v3
         WHERE person_id = ? AND status IN ('current', 'published')
         ORDER BY created_at DESC LIMIT 1`
      )
      : null;

    const legacyActionRefById = new Map<string, string>();
    if (tableExists(legacyDb, 'action_items') && getColumnSet(legacyDb, 'action_items').has('source_ref')) {
      const legacyActRows = legacyDb
        .prepare('SELECT id, source_ref FROM action_items WHERE source_ref IS NOT NULL')
        .all() as Array<{ id: string; source_ref: string | null }>;
      for (const r of legacyActRows) {
        if (r.source_ref?.trim()) {
          legacyActionRefById.set(r.id, r.source_ref.trim());
        }
      }
    }

    const updateSnapStmt = store.db.prepare(
      'UPDATE assessment_snapshots SET draft_json = ?, source_ref_map_json = ? WHERE id = ?'
    );
    const updateSnapMapOnlyStmt = store.db.prepare(
      'UPDATE assessment_snapshots SET source_ref_map_json = ? WHERE id = ?'
    );
    const updateActionByIdStmt = store.db.prepare(
      'UPDATE action_items SET source_refs_json = ? WHERE id = ?'
    );
    const updateActionByKeyStmt = store.db.prepare(
      "UPDATE action_items SET source_refs_json = ? WHERE snapshot_id = ? AND action_key = ? AND source_refs_json = '[]'"
    );

    const aliasStateByMember = new Map<string, MemberDocAliasState>();
    const publishedSnapByMember = new Map<string, { id: string; sourceRefMapJson: string }>();
    const pubSnaps = store.db
      .prepare("SELECT id, member_id, source_ref_map_json FROM assessment_snapshots WHERE status = 'published'")
      .all() as Array<{ id: string; member_id: string; source_ref_map_json: string }>;
    for (const p of pubSnaps) {
      publishedSnapByMember.set(p.member_id, { id: p.id, sourceRefMapJson: p.source_ref_map_json });
      try {
        const parsed = JSON.parse(p.source_ref_map_json) as Record<string, string>;
        aliasStateByMember.set(p.member_id, createMemberDocAliasState(parsed));
      } catch {
        aliasStateByMember.set(p.member_id, createMemberDocAliasState());
      }
    }
    const getMemberAliasState = (memberId: string): MemberDocAliasState => {
      let state = aliasStateByMember.get(memberId);
      if (!state) {
        state = createMemberDocAliasState();
        aliasStateByMember.set(memberId, state);
      }
      return state;
    };

    let repaired = 0;
    const mappedByMember = new Map<string, ReturnType<typeof mapLegacyDraftPayload>>();
    const getMappedForMember = (memberId: string) => {
      if (mappedByMember.has(memberId)) return mappedByMember.get(memberId) ?? null;
      const legacyRow = snapStmt?.get(memberId) as { payload_json: string } | undefined;
      if (!legacyRow) {
        mappedByMember.set(memberId, null);
        return null;
      }
      const mapped = mapLegacyDraftPayload(legacyRow.payload_json, {
        memberId,
        aliasState: getMemberAliasState(memberId),
        ...evMaps
      });
      mappedByMember.set(memberId, mapped);
      return mapped;
    };

    const tx = store.db.transaction(() => {
      for (const snap of legacySnaps) {
        const mapped = getMappedForMember(snap.member_id);
        if (!mapped || Object.keys(mapped.sourceRefMap).length === 0) continue;
        updateSnapStmt.run(JSON.stringify(mapped.draft), JSON.stringify(mapped.sourceRefMap), snap.id);
        for (const act of mapped.draft.actions) {
          if (act.sourceRefs.length > 0) {
            updateActionByKeyStmt.run(JSON.stringify(act.sourceRefs), snap.id, act.id);
          }
        }
        repaired += 1;
      }

      const dirtyMapMembers = new Set<string>();
      for (const act of emptyActionRows) {
        const hasPubSnap = publishedSnapByMember.has(act.member_id);
        const aliasState = hasPubSnap ? getMemberAliasState(act.member_id) : null;
        const beforeAliasCount = aliasState ? Object.keys(aliasState.sourceRefMap).length : 0;
        const legacyRawId = act.action_key.startsWith('legacy-') ? act.action_key.slice('legacy-'.length) : act.id;
        const legacyRef = legacyActionRefById.get(legacyRawId) ?? legacyActionRefById.get(act.id);
        let refs = resolveStandaloneActionSourceRefs(legacyRef, act.member_id, evMaps);
        if (!legacyRef?.trim() && refs.length === 0 && hasPubSnap) {
          const mapped = getMappedForMember(act.member_id);
          const matchedAct = mapped?.draft.actions.find(
            (a) => a.id === act.action_key || a.id === legacyRawId || a.title.trim() === act.title.trim()
          );
          if (matchedAct && matchedAct.sourceRefs.length > 0) {
            refs = act.snapshot_id
              ? matchedAct.sourceRefs
              : convertAliasRefsToDirectDocRefs(matchedAct.sourceRefs, mapped!.sourceRefMap);
          }
        }
        if (refs.length > 0) {
          const nextJson = JSON.stringify(refs);
          if (nextJson !== act.source_refs_json) {
            updateActionByIdStmt.run(nextJson, act.id);
            repaired += 1;
          }
          if (aliasState && Object.keys(aliasState.sourceRefMap).length !== beforeAliasCount) {
            dirtyMapMembers.add(act.member_id);
          }
        }
      }

      for (const memberId of dirtyMapMembers) {
        const pub = publishedSnapByMember.get(memberId);
        const state = aliasStateByMember.get(memberId);
        if (pub && state) {
          updateSnapMapOnlyStmt.run(JSON.stringify(state.sourceRefMap), pub.id);
        }
      }
    });
    tx();
    return repaired;
  } finally {
    legacyDb.close();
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
    if (!params.store.jobs.getSetting(LEGACY_PENDING_REPAIR_KEY)) {
      const repairedCount = repairMisimportedPendingLegacyDocuments(params.legacyDbPath, params.store);
      params.store.jobs.setSetting(LEGACY_PENDING_REPAIR_KEY, {
        repairedAt: new Date().toISOString(),
        repairedCount
      });
    }
    if (!params.store.jobs.getSetting(LEGACY_SOURCE_REFS_REPAIR_KEY)) {
      const repairedSourceRefs = repairLegacySnapshotSourceRefs(params.legacyDbPath, params.store);
      params.store.jobs.setSetting(LEGACY_SOURCE_REFS_REPAIR_KEY, {
        repairedAt: new Date().toISOString(),
        repairedCount: repairedSourceRefs
      });
    }
    return { ...existingReceipt, alreadyImported: true };
  }

  if (!existsSync(params.legacyDbPath)) {
    throw new Error(`旧版数据库不存在：${params.legacyDbPath}`);
  }

  const backupDir = params.backupDir ?? params.store.vault.backupsDir;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDbPath = join(backupDir, `health-v3-backup-${stamp}.db`);
  const backupTempPath = `${backupDbPath}.tmp`;

  const verifySqliteBackup = (filePath: string): void => {
    const checkDb = new Database(filePath, { readonly: true });
    try {
      const rows = checkDb.pragma('quick_check') as Array<{ quick_check?: string }>;
      if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
        throw new Error(`冷备份校验未通过：${JSON.stringify(rows)}`);
      }
    } finally {
      checkDb.close();
    }
  };

  const legacyDb = new Database(params.legacyDbPath, { readonly: true });
  try {
    try {
      // 优先使用 SQLite VACUUM INTO 生成含全部已提交 WAL 帧的独立单文件一致性冷备份，不改写源文件
      legacyDb.exec(`VACUUM INTO '${backupTempPath.replace(/'/g, "''")}'`);
      verifySqliteBackup(backupTempPath);
      renameSync(backupTempPath, backupDbPath);
    } catch (vacuumErr) {
      rmSync(backupTempPath, { force: true });
      const activeSidecar = (['-wal', '-shm', '-journal'] as const).find((suffix) =>
        existsSync(`${params.legacyDbPath}${suffix}`)
      );
      if (activeSidecar) {
        const msg = vacuumErr instanceof Error ? vacuumErr.message : String(vacuumErr);
        throw new Error(
          `旧版数据库含活跃 WAL/事务文件（${activeSidecar}）且 VACUUM INTO 失败，已中止迁移以避免产生不一致冷备份：${msg}`,
          { cause: vacuumErr }
        );
      }
      // 仅当源库已静默为单文件（无任何 -wal/-shm/-journal 旁路文件）时允许直接复制并强校验
      try {
        copyFileSync(params.legacyDbPath, backupTempPath);
        verifySqliteBackup(backupTempPath);
        renameSync(backupTempPath, backupDbPath);
      } catch (copyErr) {
        rmSync(backupTempPath, { force: true });
        throw copyErr;
      }
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(backupDbPath, 0o600);
      } catch {
        // 非阻塞
      }
    }
    const counts = {
      members: 0,
      documents: 0,
      labResults: 0,
      clinicalFindings: 0,
      memberNotes: 0,
      snapshots: 0,
      actionItems: 0
    };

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
          const legacyStatus = (d.status ?? '').trim().toLowerCase();
          const isLegacyPending =
            legacyStatus === 'queued'
            || legacyStatus === 'pending'
            || legacyStatus === 'extracting'
            || legacyStatus === 'running'
            || legacyStatus === 'processing'
            || legacyStatus === 'unassigned'
            || legacyStatus === 'blocked';
          const mappedStatus =
            legacyStatus === 'failed'
              ? 'failed'
              : !ownerId
                ? 'needs_member'
                : isLegacyPending
                  ? 'queued'
                  : legacyStatus === 'needs_review'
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
          if (res.changes > 0) {
            counts.documents += 1;
            if (mappedStatus === 'queued') {
              params.store.jobs.enqueueExtractionJob(d.id);
            }
          }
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

      // 6. 规划旧综合快照并提取原件别名表，随后导入独立行动项（有已发布快照共享 D#p 索引，无快照则生成自包含 doc:<id>#p<page>），最后发布快照
      const evMaps = collectLegacyEvidenceMaps(legacyDb, docOwnerMap);
      const aliasStateByMember = new Map<string, MemberDocAliasState>();
      const getAliasState = (memberId: string): MemberDocAliasState => {
        let state = aliasStateByMember.get(memberId);
        if (!state) {
          state = createMemberDocAliasState();
          aliasStateByMember.set(memberId, state);
        }
        return state;
      };

      const plannedSnapshotsByMember = new Map<string, {
        row: { id: string; person_id: string; model_id: string; payload_json: string; created_at: string };
        mapped: { draft: MemberAssessmentDraftV4; sourceRefMap: Record<string, string> };
      }>();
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
        for (const row of snapRows) {
          if (!importedMemberIds.has(row.person_id) || plannedSnapshotsByMember.has(row.person_id)) continue;
          const mapped = mapLegacyDraftPayload(row.payload_json, {
            memberId: row.person_id,
            aliasState: getAliasState(row.person_id),
            ...evMaps
          });
          if (!mapped) continue;
          plannedSnapshotsByMember.set(row.person_id, { row, mapped });
        }
      }

      const legacyActionCountByMember = new Map<string, number>();
      if (tableExists(legacyDb, 'action_items')) {
        const actionCols = getColumnSet(legacyDb, 'action_items');
        const hasActionSourceRef = actionCols.has('source_ref');
        const hasDueDate = actionCols.has('due_date');
        const hasDueText = actionCols.has('due_text');
        const hasUserScheduleText = actionCols.has('user_schedule_text');
        const actions = legacyDb
          .prepare(
            `SELECT id, person_id, status, title, detail, updated_at,
                    ${hasDueDate ? 'due_date' : 'NULL AS due_date'},
                    ${hasDueText ? 'due_text' : 'NULL AS due_text'},
                    ${hasUserScheduleText ? 'user_schedule_text' : 'NULL AS user_schedule_text'},
                    ${hasActionSourceRef ? 'source_ref' : 'NULL AS source_ref'}
             FROM action_items`
          )
          .all() as Array<{
            id: string;
            person_id: string;
            status: string;
            title: string;
            detail: string;
            due_date: string | null;
            due_text: string | null;
            user_schedule_text: string | null;
            updated_at: string;
            source_ref: string | null;
          }>;
        for (const a of actions) {
          if (!importedMemberIds.has(a.person_id)) continue;
          const mappedStatus = a.status === 'completed' || a.status === 'done'
            ? 'completed'
            : a.status === 'dismissed'
              ? 'dismissed'
              : 'open';
          const planned = plannedSnapshotsByMember.get(a.person_id);
          let sourceRefs = resolveStandaloneActionSourceRefs(a.source_ref, a.person_id, evMaps);
          // 仅当旧行动项本身无 source_ref 时，才按 id/title 从当前快照行动项兜底并转换为自包含 doc:<id>#p<page>
          if (!a.source_ref?.trim() && sourceRefs.length === 0 && planned) {
            const matchedAct = planned.mapped.draft.actions.find(
              (act) => act.id === a.id || act.title.trim() === a.title.trim()
            );
            if (matchedAct && matchedAct.sourceRefs.length > 0) {
              sourceRefs = convertAliasRefsToDirectDocRefs(matchedAct.sourceRefs, planned.mapped.sourceRefMap);
            }
          }
          params.store.assessments.insertLegacyActionItem({
            id: a.id,
            memberId: a.person_id,
            actionKey: `legacy-${a.id}`,
            domain: 'watch',
            title: a.title,
            firstStep: a.detail,
            timing: nonEmptyText(a.due_text) ?? nonEmptyText(a.due_date) ?? '按需跟进',
            sourceRefs,
            status: mappedStatus,
            userScheduleText: nonEmptyText(a.user_schedule_text) ?? nonEmptyText(a.due_date),
            updatedAt: a.updated_at
          });
          counts.actionItems += 1;
          legacyActionCountByMember.set(a.person_id, (legacyActionCountByMember.get(a.person_id) ?? 0) + 1);
        }
      }

      // 7. 发布旧综合快照（sourceRefMap 已合并快照与该成员独立行动项分配的 D# 别名；标为 legacy_imported，保证升级后首屏立即可读）
      for (const [memberId, { row, mapped }] of plannedSnapshotsByMember.entries()) {
        const shouldSyncSnapshotActions = (legacyActionCountByMember.get(memberId) ?? 0) === 0;
        params.store.assessments.publishSnapshot({
          memberId,
          basedOnDataVersion: 1,
          reviewStatus: 'legacy_imported',
          modelId: row.model_id,
          callsMade: 0,
          safetyRemovedCount: 0,
          draft: mapped.draft,
          sourceRefMap: { ...getAliasState(memberId).sourceRefMap },
          publishedAt: row.created_at,
          syncActions: shouldSyncSnapshotActions
        });
        counts.snapshots += 1;
        if (shouldSyncSnapshotActions) {
          counts.actionItems += mapped.draft.actions.length;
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
    params.store.jobs.setSetting(LEGACY_PENDING_REPAIR_KEY, {
      repairedAt: receipt.importedAt,
      repairedCount: 0
    });
    params.store.jobs.setSetting(LEGACY_SOURCE_REFS_REPAIR_KEY, {
      repairedAt: receipt.importedAt,
      repairedCount: 0
    });
    return receipt;
  } finally {
    legacyDb.close();
  }
}
