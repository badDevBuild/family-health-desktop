import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  buildLabMergeCandidates,
  buildNormalizedLabTrends,
  normalizeUnit,
  SEMANTIC_MERGE_VERSION,
  softNormalizeLabResult,
  validateSemanticLabMerges,
  type AbnormalFlag,
  type ClinicalFindingKind,
  type DocumentStatus,
  type LabTrendSeries,
  type NormalizedClinicalFinding,
  type NormalizedLabResult,
  type SeverityHint,
  type StoredSemanticLabMergeCache,
  type ValueComparator
} from '@engine';
import {
  evaluateLabAbnormalFlag,
  parseLabValueWithComparator,
  type BodySystemId
} from '@contracts';

export interface StoredLabResultV4 extends NormalizedLabResult {
  id: string;
  memberId: string;
  userEdited: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredClinicalFindingV4 extends NormalizedClinicalFinding {
  id: string;
  memberId: string;
  userEdited: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AttentionItemRecordV4 {
  id: string;
  memberId: string | null;
  documentId: string;
  itemType: 'needs_member' | 'lab_result' | 'clinical_finding' | 'document_meta';
  targetId: string | null;
  pageNumber: number;
  regionHint: string | null;
  title: string;
  reason: string;
  suggestedMemberId: string | null;
  status: 'open' | 'resolved' | 'dismissed';
  createdAt: string;
  resolvedAt: string | null;
}

interface LabRow {
  id: string;
  document_id: string;
  member_id: string;
  raw_name: string;
  canonical_code: string | null;
  display_name: string;
  system_id: string;
  value_text: string;
  numeric_value: number | null;
  comparator: string | null;
  unit: string | null;
  normalized_value: number | null;
  normalized_unit: string | null;
  converted_from_unit: string | null;
  ref_low: number | null;
  ref_high: number | null;
  ref_text: string | null;
  abnormal_flag: AbnormalFlag;
  exam_date: string | null;
  specimen: string | null;
  method: string | null;
  page_number: number;
  region_hint: string | null;
  needs_attention: number;
  attention_reason: string | null;
  user_edited: number;
  created_at: string;
  updated_at: string;
  doc_exam_date?: string | null;
  doc_report_date?: string | null;
}

interface FindingRow {
  id: string;
  document_id: string;
  member_id: string;
  kind: ClinicalFindingKind;
  title: string;
  department: string | null;
  body_part: string | null;
  system_id: string;
  exam_date: string | null;
  start_page: number;
  end_page: number | null;
  findings: string;
  impression: string | null;
  recommendations: string | null;
  key_metrics_json: string;
  severity_hint: SeverityHint;
  needs_attention: number;
  attention_reason: string | null;
  user_edited: number;
  created_at: string;
  updated_at: string;
  doc_exam_date?: string | null;
  doc_report_date?: string | null;
}

interface AttentionRow {
  id: string;
  member_id: string | null;
  document_id: string;
  item_type: AttentionItemRecordV4['itemType'];
  target_id: string | null;
  page_number: number;
  region_hint: string | null;
  title: string;
  reason: string;
  suggested_member_id: string | null;
  status: AttentionItemRecordV4['status'];
  created_at: string;
  resolved_at: string | null;
}

function mapLabRow(row: LabRow): StoredLabResultV4 {
  return {
    id: row.id,
    documentId: row.document_id,
    memberId: row.member_id,
    rawName: row.raw_name,
    canonicalCode: row.canonical_code,
    canonicalName: row.display_name,
    systemIds: [row.system_id as BodySystemId],
    valueText: row.value_text,
    numericValue: row.numeric_value,
    comparator: (row.comparator as ValueComparator | null) ?? null,
    unit: row.unit,
    normalizedValue: row.normalized_value,
    normalizedUnit: row.normalized_unit,
    convertedFromUnit: row.converted_from_unit,
    refLow: row.ref_low,
    refHigh: row.ref_high,
    refText: row.ref_text,
    normalizedRefLow: row.ref_low,
    normalizedRefHigh: row.ref_high,
    normalizedRefText: row.ref_text,
    abnormalFlag: row.abnormal_flag,
    examDate: row.exam_date,
    specimen: row.specimen,
    method: row.method,
    pageNumber: row.page_number,
    regionHint: row.region_hint,
    needsAttention: row.needs_attention === 1,
    attentionReason: row.attention_reason,
    userEdited: row.user_edited === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    docExamDate: row.doc_exam_date ?? null,
    docReportDate: row.doc_report_date ?? null
  };
}

function mapFindingRow(row: FindingRow): StoredClinicalFindingV4 {
  let keyMetrics: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(row.key_metrics_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      keyMetrics = parsed as Record<string, string>;
    }
  } catch {
    keyMetrics = {};
  }

  return {
    id: row.id,
    documentId: row.document_id,
    memberId: row.member_id,
    kind: row.kind,
    title: row.title,
    department: row.department,
    bodyPart: row.body_part,
    systemIds: [row.system_id as BodySystemId],
    examDate: row.exam_date,
    startPage: row.start_page,
    endPage: row.end_page,
    findings: row.findings,
    impression: row.impression,
    recommendations: row.recommendations,
    keyMetrics,
    severityHint: row.severity_hint,
    needsAttention: row.needs_attention === 1,
    attentionReason: row.attention_reason,
    userEdited: row.user_edited === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAttentionRow(row: AttentionRow): AttentionItemRecordV4 {
  return {
    id: row.id,
    memberId: row.member_id,
    documentId: row.document_id,
    itemType: row.item_type,
    targetId: row.target_id,
    pageNumber: row.page_number,
    regionHint: row.region_hint,
    title: row.title,
    reason: row.reason,
    suggestedMemberId: row.suggested_member_id,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

export class FactsRepositoryV4 {
  constructor(private readonly db: Database.Database) {}

  private syncDocumentAttentionStatus(documentId: string, nowIso: string): void {
    const doc = this.db
      .prepare('SELECT status FROM documents WHERE id = ?')
      .get(documentId) as { status: DocumentStatus } | undefined;
    if (!doc || (doc.status !== 'ready' && doc.status !== 'ready_with_attention')) return;

    const openCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM attention_items WHERE document_id = ? AND status = 'open'")
      .get(documentId) as { cnt: number };
    const nextStatus: DocumentStatus = openCountRow.cnt > 0 ? 'ready_with_attention' : 'ready';
    this.db
      .prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, nowIso, documentId);
  }

  listLabResults(memberId: string, opts?: { includeExcluded?: boolean; documentId?: string }): StoredLabResultV4[] {
    const clauses = ['l.member_id = ?'];
    const args: unknown[] = [memberId];
    if (!opts?.includeExcluded) clauses.push('d.excluded = 0');
    if (opts?.documentId) {
      clauses.push('l.document_id = ?');
      args.push(opts.documentId);
    }
    const sql = `
      SELECT l.*, d.exam_date AS doc_exam_date, d.report_date AS doc_report_date
      FROM lab_results l
      JOIN documents d ON d.id = l.document_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(l.exam_date, '0000-00-00') DESC, l.page_number ASC, l.created_at ASC
    `;
    const rows = this.db.prepare(sql).all(...args) as LabRow[];
    return rows.map(mapLabRow);
  }

  getSemanticLabMergeCache(memberId: string): StoredSemanticLabMergeCache | null {
    const key = `lab_semantic_merges_v1:${memberId}`;
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json) as StoredSemanticLabMergeCache;
      if (!parsed || parsed.version !== SEMANTIC_MERGE_VERSION || !Array.isArray(parsed.rules)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  saveSemanticLabMergeCache(memberId: string, cache: StoredSemanticLabMergeCache): void {
    const key = `lab_semantic_merges_v1:${memberId}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(cache), now);
  }

  /**
   * 读时全量重标准化（兼顾历史旧库升级与防二次换算）：
   * - 已做过单位换算（convertedFromUnit !== null）的历史行绝不重复换算，仅刷新概念归属、系统映射与单位符号归一；
   * - 未换算行按最新版软词典与冲突护栏重新标准化，保留人工修正值、原始文本、异常标志与文档日期上下文。
   */
  getRenormalizedLabResults(memberId: string): StoredLabResultV4[] {
    return this.listLabResults(memberId).map((lab) => {
      if (lab.convertedFromUnit !== null) {
        const cleanNormUnit = normalizeUnit(lab.normalizedUnit ?? lab.unit);
        const renormConcept = softNormalizeLabResult(lab.documentId, {
          ...lab,
          unit: cleanNormUnit ?? lab.unit,
          numericValue: lab.normalizedValue,
          refLow: lab.refLow,
          refHigh: lab.refHigh,
          refText: lab.refText
        });
        return {
          ...lab,
          canonicalCode: renormConcept.canonicalCode,
          canonicalName: renormConcept.canonicalName,
          systemIds: renormConcept.systemIds,
          normalizedUnit: cleanNormUnit
        };
      }

      const renorm = softNormalizeLabResult(lab.documentId, lab);
      return {
        ...lab,
        canonicalCode: renorm.canonicalCode,
        canonicalName: renorm.canonicalName,
        systemIds: renorm.systemIds,
        normalizedValue: renorm.normalizedValue,
        normalizedUnit: renorm.normalizedUnit,
        convertedFromUnit: renorm.convertedFromUnit,
        normalizedRefLow: renorm.normalizedRefLow,
        normalizedRefHigh: renorm.normalizedRefHigh,
        normalizedRefText: renorm.normalizedRefText
      };
    });
  }

  getNormalizedLabTrends(
    memberId: string,
    opts?: { applySemanticMerges?: boolean; allowedDocumentIds?: ReadonlySet<string> }
  ): LabTrendSeries[] {
    const rawLabs = this.getRenormalizedLabResults(memberId);
    const labs = opts?.allowedDocumentIds
      ? rawLabs.filter((l) => opts.allowedDocumentIds!.has(l.documentId))
      : rawLabs;
    const baseTrends = buildNormalizedLabTrends(labs);
    if (opts?.applySemanticMerges === false) {
      return baseTrends;
    }

    const cached = this.getSemanticLabMergeCache(memberId);
    if (!cached || cached.rules.length === 0) {
      return baseTrends;
    }

    const candidates = buildLabMergeCandidates(baseTrends);
    const safeRules = validateSemanticLabMerges(
      cached.rules.map((r) => ({ ...r, confidence: 'high' as const })),
      candidates
    );
    if (safeRules.length === 0) {
      return baseTrends;
    }
    return buildNormalizedLabTrends(labs, { semanticMerges: safeRules });
  }

  listClinicalFindings(memberId: string, opts?: { includeExcluded?: boolean; documentId?: string }): StoredClinicalFindingV4[] {
    const clauses = ['f.member_id = ?'];
    const args: unknown[] = [memberId];
    if (!opts?.includeExcluded) clauses.push('d.excluded = 0');
    if (opts?.documentId) {
      clauses.push('f.document_id = ?');
      args.push(opts.documentId);
    }
    const sql = `
      SELECT f.*
      FROM clinical_findings f
      JOIN documents d ON d.id = f.document_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(f.exam_date, '0000-00-00') DESC, f.start_page ASC, f.created_at ASC
    `;
    const rows = this.db.prepare(sql).all(...args) as FindingRow[];
    return rows.map(mapFindingRow);
  }

  listAttentionItems(filter?: {
    memberId?: string;
    documentId?: string;
    status?: AttentionItemRecordV4['status'];
  }): AttentionItemRecordV4[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter?.memberId) {
      clauses.push('member_id = ?');
      args.push(filter.memberId);
    }
    if (filter?.documentId) {
      clauses.push('document_id = ?');
      args.push(filter.documentId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      args.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM attention_items ${where} ORDER BY created_at DESC`)
      .all(...args) as AttentionRow[];
    return rows.map(mapAttentionRow);
  }

  resolveAttentionItem(attentionId: string, status: 'resolved' | 'dismissed' = 'resolved'): AttentionItemRecordV4 {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM attention_items WHERE id = ?')
        .get(attentionId) as AttentionRow | undefined;
      if (!existing) throw new Error(`待核项不存在：${attentionId}`);
      this.db
        .prepare('UPDATE attention_items SET status = ?, resolved_at = ? WHERE id = ?')
        .run(status, now, attentionId);
      if (existing.target_id && existing.item_type === 'lab_result') {
        this.db
          .prepare('UPDATE lab_results SET needs_attention = 0, attention_reason = NULL, updated_at = ? WHERE id = ?')
          .run(now, existing.target_id);
      } else if (existing.target_id && existing.item_type === 'clinical_finding') {
        this.db
          .prepare('UPDATE clinical_findings SET needs_attention = 0, attention_reason = NULL, updated_at = ? WHERE id = ?')
          .run(now, existing.target_id);
      }
      this.syncDocumentAttentionStatus(existing.document_id, now);
    });
    tx();
    const row = this.db.prepare('SELECT * FROM attention_items WHERE id = ?').get(attentionId) as AttentionRow;
    return mapAttentionRow(row);
  }

  /** 原图对照抽屉行内微调化验项（同步重新软标准化、清待核、递增成员版本号） */
  updateLabResult(
    labId: string,
    patch: {
      rawName?: string;
      valueText?: string;
      numericValue?: number | null;
      unit?: string | null;
      refLow?: number | null;
      refHigh?: number | null;
      refText?: string | null;
      abnormalFlag?: AbnormalFlag;
      examDate?: string | null;
    }
  ): StoredLabResultV4 {
    const existingRow = this.db.prepare('SELECT * FROM lab_results WHERE id = ?').get(labId) as LabRow | undefined;
    if (!existingRow) throw new Error(`检验结果不存在：${labId}`);
    const now = new Date().toISOString();

    const nextValueText = patch.valueText !== undefined ? patch.valueText.trim() : existingRow.value_text;
    const parsedFromText = patch.valueText !== undefined ? parseLabValueWithComparator(nextValueText) : null;
    const nextComparator: ValueComparator | null = patch.valueText !== undefined
      ? parsedFromText!.comparator
      : ((existingRow.comparator as ValueComparator | null) ?? null);
    const nextNumeric = patch.valueText !== undefined
      ? (patch.numericValue ?? parsedFromText!.numericValue)
      : (patch.numericValue !== undefined ? patch.numericValue : existingRow.numeric_value);

    const nextUnit = patch.unit !== undefined ? patch.unit : existingRow.unit;
    const normUnitStr = (u: string | null | undefined) => (u ?? '').trim().toLowerCase().replace(/\s+/g, '');
    const sameUnit = normUnitStr(nextUnit) === normUnitStr(existingRow.unit);
    const refPatchProvided = patch.refLow !== undefined || patch.refHigh !== undefined || patch.refText !== undefined;
    const preserveExistingRefVerbatim = sameUnit && !refPatchProvided;
    const isSameConvertedUnit = Boolean(existingRow.converted_from_unit) && sameUnit;
    const keepConvertedLow = isSameConvertedUnit && patch.refLow === undefined;
    const keepConvertedHigh = isSameConvertedUnit && patch.refHigh === undefined;

    const reNormalized = softNormalizeLabResult(existingRow.document_id, {
      rawName: patch.rawName?.trim() || existingRow.raw_name,
      valueText: nextValueText,
      numericValue: nextNumeric,
      comparator: nextComparator,
      unit: nextUnit,
      refLow: keepConvertedLow ? null : (patch.refLow !== undefined ? patch.refLow : existingRow.ref_low),
      refHigh: keepConvertedHigh ? null : (patch.refHigh !== undefined ? patch.refHigh : existingRow.ref_high),
      refText: keepConvertedLow && keepConvertedHigh ? null : (patch.refText !== undefined ? patch.refText : existingRow.ref_text),
      abnormalFlag: patch.abnormalFlag ?? existingRow.abnormal_flag,
      examDate: patch.examDate !== undefined ? patch.examDate : existingRow.exam_date,
      specimen: existingRow.specimen,
      method: existingRow.method,
      pageNumber: existingRow.page_number,
      regionHint: existingRow.region_hint,
      needsAttention: false,
      attentionReason: null
    });

    const finalRefLow = preserveExistingRefVerbatim
      ? existingRow.ref_low
      : (keepConvertedLow ? existingRow.ref_low : reNormalized.normalizedRefLow);
    const finalRefHigh = preserveExistingRefVerbatim
      ? existingRow.ref_high
      : (keepConvertedHigh ? existingRow.ref_high : reNormalized.normalizedRefHigh);
    const formatMergedRefText = (low: number | null, high: number | null, sourceRefText?: string | null): string | null => {
      if (low !== null && high !== null) return `${low} - ${high}`;
      const cleanSource = (sourceRefText ?? '').normalize('NFKC').trim();
      const strictUpper = /^(?:<|小于)\s*(?!=)/.test(cleanSource);
      const strictLower = /^(?:>|大于)\s*(?!=)/.test(cleanSource);
      if (low !== null) return `${strictLower ? '>' : '>='}${low}`;
      if (high !== null) return `${strictUpper ? '<' : '<='}${high}`;
      return null;
    };
    let finalRefText: string | null;
    if (preserveExistingRefVerbatim) {
      finalRefText = existingRow.ref_text;
    } else if (patch.refText !== undefined) {
      finalRefText =
        reNormalized.convertedFromUnit !== null && (patch.refLow !== undefined || patch.refHigh !== undefined)
          ? (formatMergedRefText(finalRefLow, finalRefHigh, patch.refText) ?? patch.refText)
          : patch.refText;
    } else if (keepConvertedLow && keepConvertedHigh) {
      finalRefText = existingRow.ref_text;
    } else {
      finalRefText =
        formatMergedRefText(finalRefLow, finalRefHigh, patch.refText ?? existingRow.ref_text)
        ?? reNormalized.normalizedRefText;
    }

    const compareValue = reNormalized.convertedFromUnit ? reNormalized.normalizedValue : reNormalized.numericValue;
    const valueOrRefChanged =
      reNormalized.numericValue !== existingRow.numeric_value
      || reNormalized.normalizedValue !== existingRow.normalized_value
      || reNormalized.valueText !== existingRow.value_text
      || reNormalized.comparator !== existingRow.comparator
      || finalRefLow !== existingRow.ref_low
      || finalRefHigh !== existingRow.ref_high
      || (finalRefText ?? null) !== (existingRow.ref_text ?? null)
      || normUnitStr(reNormalized.unit) !== normUnitStr(existingRow.unit);
    let finalAbnormalFlag: AbnormalFlag = reNormalized.abnormalFlag;
    if (patch.abnormalFlag === undefined || (valueOrRefChanged && patch.abnormalFlag === existingRow.abnormal_flag)) {
      const evaluatedFlag = evaluateLabAbnormalFlag({
        value: compareValue,
        comparator: reNormalized.comparator,
        refLow: finalRefLow,
        refHigh: finalRefHigh,
        refText: finalRefText
      });
      if (evaluatedFlag !== null) {
        finalAbnormalFlag = evaluatedFlag;
      } else if (valueOrRefChanged && (finalAbnormalFlag === 'normal' || finalAbnormalFlag === 'low' || finalAbnormalFlag === 'high')) {
        // 数值或参考区间已变更但失去可比区间时，清空过时的常规/高低标记为 unknown
        finalAbnormalFlag = 'unknown';
      }
    }

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE lab_results SET
            raw_name = ?, canonical_code = ?, display_name = ?, system_id = ?,
            value_text = ?, numeric_value = ?, comparator = ?, unit = ?,
            normalized_value = ?, normalized_unit = ?, converted_from_unit = ?,
            ref_low = ?, ref_high = ?, ref_text = ?, abnormal_flag = ?, exam_date = ?,
            needs_attention = 0, attention_reason = NULL, user_edited = 1, updated_at = ?
          WHERE id = ?`
        )
        .run(
          reNormalized.rawName,
          reNormalized.canonicalCode,
          reNormalized.canonicalName ?? reNormalized.rawName,
          reNormalized.systemIds[0] ?? 'other',
          reNormalized.valueText,
          reNormalized.numericValue,
          reNormalized.comparator,
          reNormalized.unit,
          reNormalized.normalizedValue,
          reNormalized.normalizedUnit,
          reNormalized.convertedFromUnit,
          finalRefLow,
          finalRefHigh,
          finalRefText,
          finalAbnormalFlag,
          reNormalized.examDate,
          now,
          labId
        );
      this.db
        .prepare("UPDATE attention_items SET status = 'resolved', resolved_at = ? WHERE target_id = ? AND item_type = 'lab_result' AND status = 'open'")
        .run(now, labId);
      this.syncDocumentAttentionStatus(existingRow.document_id, now);
      this.db
        .prepare('UPDATE members SET data_version = data_version + 1, updated_at = ? WHERE id = ?')
        .run(now, existingRow.member_id);
    });
    tx();

    const updated = this.db.prepare('SELECT * FROM lab_results WHERE id = ?').get(labId) as LabRow;
    return mapLabRow(updated);
  }

  /** 原图对照抽屉行内微调临床叙事（清待核、递增成员版本号） */
  updateClinicalFinding(
    findingId: string,
    patch: {
      title?: string;
      examDate?: string | null;
      findings?: string;
      impression?: string | null;
      recommendations?: string | null;
      severityHint?: SeverityHint;
    }
  ): StoredClinicalFindingV4 {
    const existingRow = this.db.prepare('SELECT * FROM clinical_findings WHERE id = ?').get(findingId) as FindingRow | undefined;
    if (!existingRow) throw new Error(`临床发现不存在：${findingId}`);
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE clinical_findings SET
            title = ?, exam_date = ?, findings = ?, impression = ?, recommendations = ?, severity_hint = ?,
            needs_attention = 0, attention_reason = NULL, user_edited = 1, updated_at = ?
          WHERE id = ?`
        )
        .run(
          patch.title?.trim() || existingRow.title,
          patch.examDate !== undefined ? patch.examDate : existingRow.exam_date,
          patch.findings?.trim() || existingRow.findings,
          patch.impression !== undefined ? patch.impression : existingRow.impression,
          patch.recommendations !== undefined ? patch.recommendations : existingRow.recommendations,
          patch.severityHint ?? existingRow.severity_hint,
          now,
          findingId
        );
      this.db
        .prepare("UPDATE attention_items SET status = 'resolved', resolved_at = ? WHERE target_id = ? AND item_type = 'clinical_finding' AND status = 'open'")
        .run(now, findingId);
      this.syncDocumentAttentionStatus(existingRow.document_id, now);
      this.db
        .prepare('UPDATE members SET data_version = data_version + 1, updated_at = ? WHERE id = ?')
        .run(now, existingRow.member_id);
    });
    tx();

    const updated = this.db.prepare('SELECT * FROM clinical_findings WHERE id = ?').get(findingId) as FindingRow;
    return mapFindingRow(updated);
  }

  private deleteFactByTable(
    table: 'lab_results' | 'clinical_findings',
    itemType: 'lab_result' | 'clinical_finding',
    factId: string
  ): { documentId: string; memberId: string } | null {
    const existing = this.db
      .prepare(`SELECT document_id, member_id FROM ${table} WHERE id = ?`)
      .get(factId) as { document_id: string; member_id: string } | undefined;
    if (!existing) return null;

    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(factId);
      this.db
        .prepare("UPDATE attention_items SET status = 'dismissed', resolved_at = ? WHERE target_id = ? AND item_type = ? AND status = 'open'")
        .run(now, factId, itemType);
      this.syncDocumentAttentionStatus(existing.document_id, now);
      this.db
        .prepare('UPDATE members SET data_version = data_version + 1, updated_at = ? WHERE id = ?')
        .run(now, existing.member_id);
    });
    tx();
    return { documentId: existing.document_id, memberId: existing.member_id };
  }

  /** 原图对照抽屉行内作废误提或未检化验项（同步清待核、同步文档状态并递增成员版本号） */
  deleteLabResult(labId: string): { documentId: string; memberId: string } | null {
    return this.deleteFactByTable('lab_results', 'lab_result', labId);
  }

  /** 原图对照抽屉行内作废未检或跨页残缺临床条目（同步清待核、同步文档状态并递增成员版本号） */
  deleteClinicalFinding(findingId: string): { documentId: string; memberId: string } | null {
    return this.deleteFactByTable('clinical_findings', 'clinical_finding', findingId);
  }

  /** 直接插入规范化待核项（供仓储提交/迁移共用） */
  insertAttentionItem(input: {
    memberId: string | null;
    documentId: string;
    itemType: AttentionItemRecordV4['itemType'];
    targetId: string | null;
    pageNumber: number;
    regionHint: string | null;
    title: string;
    reason: string;
    suggestedMemberId?: string | null;
    nowIso?: string;
  }): AttentionItemRecordV4 {
    const id = randomUUID();
    const now = input.nowIso ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO attention_items (
          id, member_id, document_id, item_type, target_id, page_number, region_hint,
          title, reason, suggested_member_id, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)`
      )
      .run(
        id,
        input.memberId,
        input.documentId,
        input.itemType,
        input.targetId,
        input.pageNumber,
        input.regionHint,
        input.title,
        input.reason,
        input.suggestedMemberId ?? null,
        now
      );
    const row = this.db.prepare('SELECT * FROM attention_items WHERE id = ?').get(id) as AttentionRow;
    return mapAttentionRow(row);
  }
}
