import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import {
  ChunkExtractionOutputSchema,
  EXTRACTION_PROMPT_VERSION,
  finalizeChunkOutputs,
  mergeSeamFusionChunk,
  softNormalizeClinicalFinding,
  softNormalizeLabResult,
  type ChunkCacheKey,
  type ChunkExtractionOutput,
  type DocType,
  type DocumentStatus,
  type ExtractedDocumentResult,
  type MemberIdentityProfile,
  type PreparedDocument
} from '@engine';
import type { JobsRepositoryV4 } from './jobs-repo.js';
import type { MembersRepositoryV4 } from './members-repo.js';
import type { V4Vault } from './vault.js';

export interface DocumentRecordV4 {
  id: string;
  memberId: string | null;
  displayName: string;
  vaultRelPath: string;
  sha256: string;
  mediaType: string;
  fileSize: number;
  pageCount: number;
  docType: DocType;
  title: string | null;
  organization: string | null;
  department: string | null;
  examDate: string | null;
  reportDate: string | null;
  reportedSubjectName: string | null;
  status: DocumentStatus;
  excluded: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  nonMedicalReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentPageRecordV4 {
  id: string;
  documentId: string;
  pageNumber: number;
  sourcePageNumber: number;
  sliceIndex: number | null;
  imageRelPath: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
  byteSize: number;
  isOverlapSlice: boolean;
  nativeText: string | null;
}

export interface IngestDocumentInputV4 {
  id?: string;
  memberId?: string | null;
  filePath?: string;
  bytes?: Buffer | Uint8Array;
  displayName?: string;
  allowDuplicate?: boolean;
  nowIso?: string;
}

export interface IngestDocumentResultV4 {
  document: DocumentRecordV4;
  deduplicated: boolean;
  jobEnqueued: boolean;
}

export interface ReassignDocumentResultV4 {
  document: DocumentRecordV4;
  reusedChunks: boolean;
  callsMade: number;
}

interface DocumentRow {
  id: string;
  member_id: string | null;
  display_name: string;
  vault_rel_path: string;
  sha256: string;
  media_type: string;
  file_size: number;
  page_count: number;
  doc_type: DocType;
  title: string | null;
  organization: string | null;
  department: string | null;
  exam_date: string | null;
  report_date: string | null;
  reported_subject_name: string | null;
  status: DocumentStatus;
  excluded: number;
  error_code: string | null;
  error_message: string | null;
  non_medical_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface DocumentPageRow {
  id: string;
  document_id: string;
  page_number: number;
  source_page_number: number;
  slice_index: number | null;
  image_rel_path: string;
  media_type: string;
  width: number;
  height: number;
  byte_size: number;
  is_overlap_slice: number;
  native_text: string | null;
}

interface ChunkRow {
  id: string;
  start_page: number;
  end_page: number;
  model_id: string;
  prompt_version: string;
  output_json: string;
  updated_at: string;
}

function mapDocumentRow(row: DocumentRow): DocumentRecordV4 {
  return {
    id: row.id,
    memberId: row.member_id,
    displayName: row.display_name,
    vaultRelPath: row.vault_rel_path,
    sha256: row.sha256,
    mediaType: row.media_type,
    fileSize: row.file_size,
    pageCount: row.page_count,
    docType: row.doc_type,
    title: row.title,
    organization: row.organization,
    department: row.department,
    examDate: row.exam_date,
    reportDate: row.report_date,
    reportedSubjectName: row.reported_subject_name,
    status: row.status,
    excluded: row.excluded === 1,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    nonMedicalReason: row.non_medical_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapPageRow(row: DocumentPageRow): DocumentPageRecordV4 {
  return {
    id: row.id,
    documentId: row.document_id,
    pageNumber: row.page_number,
    sourcePageNumber: row.source_page_number,
    sliceIndex: row.slice_index,
    imageRelPath: row.image_rel_path,
    mediaType: (row.media_type === 'image/png' || row.media_type === 'image/webp' ? row.media_type : 'image/jpeg'),
    width: row.width,
    height: row.height,
    byteSize: row.byte_size,
    isOverlapSlice: row.is_overlap_slice === 1,
    nativeText: row.native_text
  };
}

export class DocumentsRepositoryV4 {
  constructor(
    private readonly db: Database.Database,
    private readonly vault: V4Vault,
    private readonly membersRepo: MembersRepositoryV4,
    private readonly jobsRepo: JobsRepositoryV4
  ) {}

  ingestDocument(input: IngestDocumentInputV4): IngestDocumentResultV4 {
    if (!input.filePath && !input.bytes) {
      throw new Error('上传文档必须提供 filePath 或 bytes');
    }
    const displayName = input.displayName?.trim()
      || (input.filePath ? basename(input.filePath) : '未命名健康资料.bin');
    const blob = input.bytes
      ? this.vault.storeBuffer(input.bytes, displayName)
      : this.vault.storeFileFromPath(input.filePath!, displayName);

    const memberId = input.memberId ?? null;
    if (!input.allowDuplicate && memberId) {
      const dup = this.db
        .prepare('SELECT * FROM documents WHERE member_id = ? AND sha256 = ? LIMIT 1')
        .get(memberId, blob.sha256) as DocumentRow | undefined;
      if (dup) {
        return { document: mapDocumentRow(dup), deduplicated: true, jobEnqueued: false };
      }
    }

    const id = input.id ?? randomUUID();
    const now = input.nowIso ?? new Date().toISOString();
    const initialStatus: DocumentStatus = memberId ? 'queued' : 'unassigned';

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO documents (
            id, member_id, display_name, vault_rel_path, sha256, media_type, file_size,
            page_count, doc_type, status, excluded, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'other', ?, 0, ?, ?)`
        )
        .run(id, memberId, displayName, blob.vaultRelPath, blob.sha256, blob.mediaType, blob.fileSize, initialStatus, now, now);

      if (memberId) {
        this.jobsRepo.enqueueExtractionJob(id, now);
      }
    });
    tx();

    return {
      document: this.getDocument(id)!,
      deduplicated: false,
      jobEnqueued: Boolean(memberId)
    };
  }

  getDocument(documentId: string): DocumentRecordV4 | null {
    const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId) as DocumentRow | undefined;
    return row ? mapDocumentRow(row) : null;
  }

  listDocuments(filter?: { memberId?: string; status?: DocumentStatus; includeExcluded?: boolean }): DocumentRecordV4[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter?.memberId !== undefined) {
      clauses.push('member_id = ?');
      args.push(filter.memberId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      args.push(filter.status);
    }
    if (filter?.includeExcluded === false) {
      clauses.push('excluded = 0');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM documents ${where} ORDER BY created_at DESC`)
      .all(...args) as DocumentRow[];
    return rows.map(mapDocumentRow);
  }

  listDocumentPages(documentId: string): DocumentPageRecordV4[] {
    const rows = this.db
      .prepare('SELECT * FROM document_pages WHERE document_id = ? ORDER BY page_number ASC')
      .all(documentId) as DocumentPageRow[];
    return rows.map(mapPageRow);
  }

  savePreparedPages(
    documentId: string,
    prepared: PreparedDocument,
    leaseGuard?: () => boolean
  ): DocumentPageRecordV4[] {
    if (leaseGuard && !leaseGuard()) {
      throw new Error('WORKER_LEASE_LOST: extraction lease expired before storing page previews');
    }
    const revisionToken = randomUUID().slice(0, 12);
    let persisted: Array<{ page: PreparedDocument['pages'][number]; imageRelPath: string }> = [];
    try {
      persisted = prepared.pages.map((p) => {
        const imageRelPath = this.vault.storePagePreview(documentId, p.pageNumber, p.imagePath, revisionToken);
        return { page: p, imageRelPath };
      });

      const now = new Date().toISOString();
      const tx = this.db.transaction(() => {
        if (leaseGuard && !leaseGuard()) {
          throw new Error('WORKER_LEASE_LOST: extraction lease expired before committing prepared pages');
        }
        this.db.prepare('DELETE FROM document_pages WHERE document_id = ?').run(documentId);
        const insertStmt = this.db.prepare(
          `INSERT INTO document_pages (
            id, document_id, page_number, source_page_number, slice_index,
            image_rel_path, media_type, width, height, byte_size, is_overlap_slice, native_text
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const item of persisted) {
          insertStmt.run(
            randomUUID(),
            documentId,
            item.page.pageNumber,
            item.page.sourcePageNumber,
            item.page.sliceIndex ?? null,
            item.imageRelPath,
            item.page.mediaType,
            item.page.width,
            item.page.height,
            item.page.byteSize,
            item.page.isOverlapSlice ? 1 : 0,
            item.page.nativeText ?? null
          );
        }
        this.db
          .prepare('UPDATE documents SET page_count = ?, updated_at = ? WHERE id = ?')
          .run(prepared.pageCount, now, documentId);
      });
      tx();
    } catch (error) {
      this.vault.removePageRevisionDir(documentId, revisionToken);
      throw error;
    }
    this.vault.pruneOldPageRevisions(documentId, new Set(persisted.map((item) => item.imageRelPath)));
    return this.listDocumentPages(documentId);
  }

  /** 按需持久化单页原图预览（主要服务 V3 迁移文档的按页即时渲染） */
  upsertSinglePagePreview(input: {
    documentId: string;
    pageNumber: number;
    imageBytes: Buffer;
    width: number;
    height: number;
    totalPages: number;
    nativeText?: string | null;
  }): DocumentPageRecordV4 {
    const imageRelPath = this.vault.storePagePreviewBuffer(input.documentId, input.pageNumber, input.imageBytes);
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO document_pages (
            id, document_id, page_number, source_page_number, slice_index,
            image_rel_path, media_type, width, height, byte_size, is_overlap_slice, native_text
          ) VALUES (?, ?, ?, ?, NULL, ?, 'image/jpeg', ?, ?, ?, 0, ?)
          ON CONFLICT(document_id, page_number) DO UPDATE SET
            image_rel_path = excluded.image_rel_path,
            media_type = excluded.media_type,
            width = excluded.width,
            height = excluded.height,
            byte_size = excluded.byte_size,
            native_text = COALESCE(excluded.native_text, document_pages.native_text)`
        )
        .run(
          randomUUID(),
          input.documentId,
          input.pageNumber,
          input.pageNumber,
          imageRelPath,
          input.width,
          input.height,
          input.imageBytes.byteLength,
          input.nativeText ?? null
        );
      this.db
        .prepare('UPDATE documents SET page_count = MAX(page_count, ?), updated_at = ? WHERE id = ?')
        .run(input.totalPages, now, input.documentId);
    });
    tx();
    const row = this.db
      .prepare('SELECT * FROM document_pages WHERE document_id = ? AND page_number = ?')
      .get(input.documentId, input.pageNumber) as DocumentPageRow;
    return mapPageRow(row);
  }

  // ── 页组断点缓存适配器（对应 @engine extractDocument 三项缓存回调） ──

  getCachedChunk(key: ChunkCacheKey): ChunkExtractionOutput | null {
    const row = this.db
      .prepare(
        `SELECT output_json FROM extraction_chunks
         WHERE document_id = ? AND source_sha256 = ? AND model_id = ? AND prompt_version = ?
           AND start_page = ? AND end_page = ? AND status = 'completed'
         LIMIT 1`
      )
      .get(
        key.documentId,
        key.sourceSha256,
        key.modelId,
        key.promptVersion,
        key.startPage,
        key.endPage
      ) as { output_json: string } | undefined;
    if (!row) return null;
    try {
      return ChunkExtractionOutputSchema.parse(JSON.parse(row.output_json));
    } catch {
      return null;
    }
  }

  listCachedChunks(filter: {
    documentId: string;
    sourceSha256: string;
    modelId: string;
    promptVersion: string;
  }): Array<{ startPage: number; endPage: number; output: ChunkExtractionOutput }> {
    const rows = this.db
      .prepare(
        `SELECT start_page, end_page, output_json FROM extraction_chunks
         WHERE document_id = ? AND source_sha256 = ? AND model_id = ? AND prompt_version = ? AND status = 'completed'
         ORDER BY start_page ASC, end_page ASC`
      )
      .all(filter.documentId, filter.sourceSha256, filter.modelId, filter.promptVersion) as Array<{
        start_page: number;
        end_page: number;
        output_json: string;
      }>;
    const out: Array<{ startPage: number; endPage: number; output: ChunkExtractionOutput }> = [];
    for (const row of rows) {
      try {
        out.push({
          startPage: row.start_page,
          endPage: row.end_page,
          output: ChunkExtractionOutputSchema.parse(JSON.parse(row.output_json))
        });
      } catch {
        // 损坏缓存跳过，让对应页组重提
      }
    }
    return out;
  }

  saveCachedChunk(entry: ChunkCacheKey & { output: ChunkExtractionOutput }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO extraction_chunks (
          id, document_id, source_sha256, model_id, prompt_version,
          start_page, end_page, status, output_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)
        ON CONFLICT(document_id, source_sha256, model_id, prompt_version, start_page, end_page)
        DO UPDATE SET status = 'completed', output_json = excluded.output_json, updated_at = excluded.updated_at`
      )
      .run(
        randomUUID(),
        entry.documentId,
        entry.sourceSha256,
        entry.modelId,
        entry.promptVersion,
        entry.startPage,
        entry.endPage,
        JSON.stringify(entry.output),
        now,
        now
      );
  }

  private clearMaterializedFactsForDocument(documentId: string, nowIso: string): void {
    this.db.prepare('DELETE FROM lab_results WHERE document_id = ?').run(documentId);
    this.db.prepare('DELETE FROM clinical_findings WHERE document_id = ?').run(documentId);
    this.db
      .prepare("UPDATE attention_items SET status = 'resolved', resolved_at = ? WHERE document_id = ? AND status = 'open'")
      .run(nowIso, documentId);
  }

  private materializeMatchedFacts(params: {
    documentId: string;
    memberId: string;
    result: ExtractedDocumentResult;
    nowIso: string;
  }): number {
    const { documentId, memberId, result, nowIso } = params;
    const insertLab = this.db.prepare(
      `INSERT INTO lab_results (
        id, document_id, member_id, raw_name, canonical_code, display_name, system_id,
        value_text, numeric_value, comparator, unit, normalized_value, normalized_unit,
        converted_from_unit, ref_low, ref_high, ref_text, abnormal_flag, exam_date,
        specimen, method, page_number, region_hint, needs_attention, attention_reason,
        user_edited, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    );
    const insertFinding = this.db.prepare(
      `INSERT INTO clinical_findings (
        id, document_id, member_id, kind, title, department, body_part, system_id,
        exam_date, start_page, end_page, findings, impression, recommendations,
        key_metrics_json, severity_hint, needs_attention, attention_reason,
        user_edited, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    );
    const insertAttention = this.db.prepare(
      `INSERT INTO attention_items (
        id, member_id, document_id, item_type, target_id, page_number, region_hint,
        title, reason, suggested_member_id, status, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?, NULL)`
    );

    let openAttentionCount = 0;

    for (const rawLab of result.labResults) {
      const norm = softNormalizeLabResult(documentId, rawLab);
      const labId = randomUUID();
      insertLab.run(
        labId,
        documentId,
        memberId,
        norm.rawName,
        norm.canonicalCode,
        norm.canonicalName ?? norm.rawName,
        norm.systemIds[0] ?? 'other',
        norm.valueText,
        norm.numericValue,
        norm.comparator,
        norm.unit,
        norm.normalizedValue,
        norm.normalizedUnit,
        norm.convertedFromUnit,
        norm.normalizedRefLow,
        norm.normalizedRefHigh,
        norm.normalizedRefText,
        norm.abnormalFlag,
        norm.examDate,
        norm.specimen,
        norm.method,
        norm.pageNumber,
        norm.regionHint,
        norm.needsAttention ? 1 : 0,
        norm.attentionReason,
        nowIso,
        nowIso
      );
      if (norm.needsAttention) {
        openAttentionCount += 1;
        insertAttention.run(
          randomUUID(),
          memberId,
          documentId,
          'lab_result',
          labId,
          norm.pageNumber,
          norm.regionHint,
          norm.rawName,
          norm.attentionReason ?? '数值或参考范围建议对照原图核对',
          nowIso
        );
      }
    }

    for (const rawFinding of result.clinicalFindings) {
      const norm = softNormalizeClinicalFinding(documentId, rawFinding);
      const findingId = randomUUID();
      insertFinding.run(
        findingId,
        documentId,
        memberId,
        norm.kind,
        norm.title,
        norm.department,
        norm.bodyPart,
        norm.systemIds[0] ?? 'other',
        norm.examDate,
        norm.startPage,
        norm.endPage,
        norm.findings,
        norm.impression,
        norm.recommendations,
        JSON.stringify(norm.keyMetrics),
        norm.severityHint,
        norm.needsAttention ? 1 : 0,
        norm.attentionReason,
        nowIso,
        nowIso
      );
      if (norm.needsAttention) {
        openAttentionCount += 1;
        insertAttention.run(
          randomUUID(),
          memberId,
          documentId,
          'clinical_finding',
          findingId,
          norm.startPage,
          null,
          norm.title,
          norm.attentionReason ?? '该条临床摘要建议对照原图确认',
          nowIso
        );
      }
    }

    return openAttentionCount;
  }

  /** 将提取成果原子写入 V4 事实表（非医疗 / 身份冲突 / 正常入账严格分流，并按需递增成员 data_version） */
  commitExtractionResult(params: {
    documentId: string;
    expectedMemberId: string;
    result: ExtractedDocumentResult;
    nowIso?: string;
  }): DocumentRecordV4 {
    const now = params.nowIso ?? new Date().toISOString();
    const { documentId, expectedMemberId, result } = params;

    const tx = this.db.transaction(() => {
      const existingDoc = this.getDocument(documentId);
      if (!existingDoc) throw new Error(`文档不存在：${documentId}`);

      // 若在途提取期间用户已将文档确认或改归给其他成员，严禁旧归属回包覆盖新归属与已落库事实，亦不干扰新成员并发任务
      if (existingDoc.memberId && existingDoc.memberId !== expectedMemberId) {
        if (existingDoc.status === 'extracting') {
          const activeJob = this.db
            .prepare("SELECT 1 FROM extraction_jobs WHERE document_id = ? AND status IN ('queued', 'running', 'retry_wait') LIMIT 1")
            .get(documentId);
          if (!activeJob) {
            this.db
              .prepare("UPDATE documents SET status = 'queued', updated_at = ? WHERE id = ?")
              .run(now, documentId);
            this.jobsRepo.enqueueExtractionJob(documentId, now);
          }
        }
        return;
      }

      this.clearMaterializedFactsForDocument(documentId, now);

      if (!result.isMedicalDocument) {
        this.db
          .prepare(
            `UPDATE documents SET
              page_count = ?, doc_type = ?, title = ?, organization = ?, department = ?,
              exam_date = ?, report_date = ?, reported_subject_name = ?,
              status = 'non_medical', error_code = NULL, error_message = NULL,
              non_medical_reason = ?, updated_at = ?
            WHERE id = ?`
          )
          .run(
            result.pageCount,
            result.documentMeta.docType,
            result.documentMeta.title,
            result.documentMeta.organization,
            result.documentMeta.department,
            result.documentMeta.examDate,
            result.documentMeta.reportDate,
            result.identityResolution.reportedName,
            result.nonMedicalReason ?? '非医疗健康资料',
            now,
            documentId
          );
        return;
      }

      if (result.identityResolution.status === 'needs_member') {
        this.db
          .prepare(
            `UPDATE documents SET
              page_count = ?, doc_type = ?, title = ?, organization = ?, department = ?,
              exam_date = ?, report_date = ?, reported_subject_name = ?,
              status = 'needs_member', error_code = NULL, error_message = NULL,
              non_medical_reason = NULL, updated_at = ?
            WHERE id = ?`
          )
          .run(
            result.pageCount,
            result.documentMeta.docType,
            result.documentMeta.title,
            result.documentMeta.organization,
            result.documentMeta.department,
            result.documentMeta.examDate,
            result.documentMeta.reportDate,
            result.identityResolution.reportedName,
            now,
            documentId
          );

        this.db
          .prepare(
            `INSERT INTO attention_items (
              id, member_id, document_id, item_type, target_id, page_number, region_hint,
              title, reason, suggested_member_id, status, created_at, resolved_at
            ) VALUES (?, ?, ?, 'needs_member', ?, 1, NULL, ?, ?, ?, 'open', ?, NULL)`
          )
          .run(
            randomUUID(),
            expectedMemberId,
            documentId,
            documentId,
            result.documentMeta.title ?? existingDoc.displayName,
            result.identityResolution.reason ?? '报告姓名与所选成员不一致，请确认归属成员',
            result.identityResolution.matchedMemberId,
            now
          );
        return;
      }

      const openAttentionCount = this.materializeMatchedFacts({
        documentId,
        memberId: expectedMemberId,
        result,
        nowIso: now
      });
      const finalStatus: DocumentStatus = openAttentionCount > 0 ? 'ready_with_attention' : 'ready';

      this.db
        .prepare(
          `UPDATE documents SET
            member_id = ?, page_count = ?, doc_type = ?, title = ?, organization = ?, department = ?,
            exam_date = ?, report_date = ?, reported_subject_name = ?,
            status = ?, error_code = NULL, error_message = NULL, non_medical_reason = NULL, updated_at = ?
          WHERE id = ?`
        )
        .run(
          expectedMemberId,
          result.pageCount,
          result.documentMeta.docType,
          result.documentMeta.title,
          result.documentMeta.organization,
          result.documentMeta.department,
          result.documentMeta.examDate,
          result.documentMeta.reportDate,
          result.identityResolution.reportedName,
          finalStatus,
          now,
          documentId
        );

      this.membersRepo.incrementDataVersion(expectedMemberId);
    });
    tx();

    return this.getDocument(documentId)!;
  }

  /**
   * 身份确认 / 改归属（V4 核心体验）：
   * - 若 `extraction_chunks` 中已有已完成页组缓存，直接复用缓存并按新成员重落 `lab_results`/`clinical_findings`，**0 LLM 重读**；
   * - 仅当无缓存（如 `unassigned` 或早期 `failed`）时才重置为 `queued` 入队提取。
   */
  reassignDocumentMember(
    documentId: string,
    newMemberId: string,
    opts?: { addReportedNameAsAlias?: boolean; nowIso?: string }
  ): ReassignDocumentResultV4 {
    const now = opts?.nowIso ?? new Date().toISOString();
    const doc = this.getDocument(documentId);
    if (!doc) throw new Error(`文档不存在：${documentId}`);
    const newMember = this.membersRepo.getMember(newMemberId);
    if (!newMember) throw new Error(`目标成员不存在：${newMemberId}`);

    const previousMemberId = doc.memberId;

    const latestChunkMeta = this.db
      .prepare(
        `SELECT model_id, prompt_version FROM extraction_chunks
         WHERE document_id = ? AND source_sha256 = ? AND status = 'completed'
           AND model_id NOT LIKE '%::seam-fuse'
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(documentId, doc.sha256) as { model_id: string; prompt_version: string } | undefined;

    if (latestChunkMeta) {
      const chunkRows = this.db
        .prepare(
          `SELECT * FROM extraction_chunks
           WHERE document_id = ? AND source_sha256 = ? AND model_id = ? AND prompt_version = ? AND status = 'completed'
           ORDER BY start_page ASC, end_page ASC`
        )
        .all(documentId, doc.sha256, latestChunkMeta.model_id, latestChunkMeta.prompt_version) as ChunkRow[];

      const parsedChunks: Array<{ startPage: number; endPage: number; updatedAt: string; output: ChunkExtractionOutput }> = [];
      for (const cr of chunkRows) {
        try {
          parsedChunks.push({
            startPage: cr.start_page,
            endPage: cr.end_page,
            updatedAt: cr.updated_at,
            output: ChunkExtractionOutputSchema.parse(JSON.parse(cr.output_json))
          });
        } catch {
          // 跳过异常缓存
        }
      }

      const pages = this.listDocumentPages(documentId);
      const expectedTotalPages = Math.max(1, doc.pageCount || pages.length || 1);
      // 选择互不重叠、严格覆盖 [1..expectedTotalPages] 的最小切片组合；有交叠无法精确拼接则退回重抽
      const dp: Array<{ chunks: Array<typeof parsedChunks[number]>; latestUpdatedAt: string } | null> = Array.from(
        { length: expectedTotalPages + 1 },
        () => null
      );
      dp[0] = { chunks: [], latestUpdatedAt: '' };
      for (let p = 0; p < expectedTotalPages; p += 1) {
        const base = dp[p];
        if (!base) continue;
        for (const chunk of parsedChunks) {
          if (chunk.startPage !== p + 1 || chunk.endPage < chunk.startPage || chunk.endPage > expectedTotalPages) {
            continue;
          }
          const nextLatest = chunk.updatedAt > base.latestUpdatedAt ? chunk.updatedAt : base.latestUpdatedAt;
          const candidate = {
            chunks: [...base.chunks, chunk],
            latestUpdatedAt: nextLatest
          };
          const prevBest = dp[chunk.endPage];
          if (
            !prevBest
            || candidate.chunks.length < prevBest.chunks.length
            || (candidate.chunks.length === prevBest.chunks.length && candidate.latestUpdatedAt > prevBest.latestUpdatedAt)
          ) {
            dp[chunk.endPage] = candidate;
          }
        }
      }
      const disjointCover = dp[expectedTotalPages];

      if (disjointCover) {
        let mergedChunks: ChunkExtractionOutput[] = disjointCover.chunks.map((c) => c.output);
        const seamRows = this.db
          .prepare(
            `SELECT * FROM extraction_chunks
             WHERE document_id = ? AND source_sha256 = ? AND model_id = ? AND prompt_version = ? AND status = 'completed'
             ORDER BY start_page ASC, end_page ASC`
          )
          .all(documentId, doc.sha256, `${latestChunkMeta.model_id}::seam-fuse`, latestChunkMeta.prompt_version) as ChunkRow[];
        for (const sr of seamRows) {
          try {
            const seamOut = ChunkExtractionOutputSchema.parse(JSON.parse(sr.output_json));
            mergedChunks = mergeSeamFusionChunk({
              chunkOutputs: mergedChunks,
              seamLeftPage: sr.start_page,
              seamRightPage: sr.end_page,
              seamOutput: seamOut
            });
          } catch {
            // 跳过损坏 seam 缓存
          }
        }

        const overlapPages = new Set(pages.filter((p) => p.isOverlapSlice).map((p) => p.pageNumber));
        const allProfiles: MemberIdentityProfile[] = this.membersRepo
          .listMembers()
          .map((m) => ({ id: m.id, displayName: m.displayName, aliases: m.aliases }));

        const merged = finalizeChunkOutputs({
          documentId,
          pageCount: expectedTotalPages,
          overlapPages,
          chunkOutputs: mergedChunks,
          expectedMember: { id: newMember.id, displayName: newMember.displayName, aliases: newMember.aliases },
          allMembers: allProfiles,
          callsMade: 0
        });

        const tx = this.db.transaction(() => {
          this.jobsRepo.cancelActiveExtractionJobs(documentId, 'REASSIGNED', now);
          this.clearMaterializedFactsForDocument(documentId, now);

          if (opts?.addReportedNameAsAlias && merged.identityResolution.reportedName) {
            this.membersRepo.addAlias(newMemberId, merged.identityResolution.reportedName);
          }

          if (!merged.isMedicalDocument) {
            this.db
              .prepare("UPDATE documents SET member_id = ?, status = 'non_medical', non_medical_reason = ?, updated_at = ? WHERE id = ?")
              .run(newMemberId, merged.nonMedicalReason ?? '非医疗健康资料', now, documentId);
          } else {
            const openAttentionCount = this.materializeMatchedFacts({
              documentId,
              memberId: newMemberId,
              result: merged,
              nowIso: now
            });
            const finalStatus: DocumentStatus = openAttentionCount > 0 ? 'ready_with_attention' : 'ready';
            this.db
              .prepare(
                `UPDATE documents SET
                  member_id = ?, doc_type = ?, title = ?, organization = ?, department = ?,
                  exam_date = ?, report_date = ?, reported_subject_name = ?,
                  status = ?, error_code = NULL, error_message = NULL, updated_at = ?
                WHERE id = ?`
              )
              .run(
                newMemberId,
                merged.documentMeta.docType,
                merged.documentMeta.title,
                merged.documentMeta.organization,
                merged.documentMeta.department,
                merged.documentMeta.examDate,
                merged.documentMeta.reportDate,
                merged.identityResolution.reportedName,
                finalStatus,
                now,
                documentId
              );
          }

          if (previousMemberId && previousMemberId !== newMemberId && this.membersRepo.getMember(previousMemberId)) {
            this.membersRepo.incrementDataVersion(previousMemberId);
          }
          this.membersRepo.incrementDataVersion(newMemberId);
        });
        tx();

        return {
          document: this.getDocument(documentId)!,
          reusedChunks: true,
          callsMade: 0
        };
      }
    }

    // 无已完成缓存：取消旧在途任务，分配新成员并重新入队提取
    const tx = this.db.transaction(() => {
      this.jobsRepo.cancelActiveExtractionJobs(documentId, 'REASSIGNED', now);
      this.clearMaterializedFactsForDocument(documentId, now);
      this.db
        .prepare("UPDATE documents SET member_id = ?, status = 'queued', error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?")
        .run(newMemberId, now, documentId);
      if (previousMemberId && previousMemberId !== newMemberId && this.membersRepo.getMember(previousMemberId)) {
        this.membersRepo.incrementDataVersion(previousMemberId);
      }
      this.jobsRepo.enqueueExtractionJob(documentId, now);
    });
    tx();

    return {
      document: this.getDocument(documentId)!,
      reusedChunks: false,
      callsMade: 0
    };
  }

  /** 允许无 LLM 重读的占位常量，确保引用稳定 */
  static readonly PROMPT_VERSION = EXTRACTION_PROMPT_VERSION;

  setDocumentExcluded(documentId: string, excluded: boolean): DocumentRecordV4 {
    const existing = this.getDocument(documentId);
    if (!existing) throw new Error(`文档不存在：${documentId}`);
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare('UPDATE documents SET excluded = ?, updated_at = ? WHERE id = ?')
        .run(excluded ? 1 : 0, now, documentId);
      if (existing.memberId) {
        this.membersRepo.incrementDataVersion(existing.memberId);
      }
    });
    tx();
    return this.getDocument(documentId)!;
  }

  private isBlobReferencedByLegacyV3(vaultRelPath: string): boolean {
    const clean = vaultRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const withoutPrefix = clean.startsWith('vault/') ? clean.slice('vault/'.length) : clean;
    const withPrefix = `vault/${withoutPrefix}`;
    const candidates: [string, string, string, string] = [
      withoutPrefix,
      withPrefix,
      `/${withoutPrefix}`,
      `/${withPrefix}`
    ];

    const dbPaths = new Set<string>([join(this.vault.workspaceDir, 'health.db')]);
    const receipt = this.jobsRepo.getSetting<{ legacyDbPath?: string; backupDbPath?: string | null }>('legacy_v3_import_receipt');
    if (receipt?.legacyDbPath) dbPaths.add(receipt.legacyDbPath);
    if (receipt?.backupDbPath) dbPaths.add(receipt.backupDbPath);

    for (const dbPath of dbPaths) {
      if (!existsSync(dbPath)) continue;
      let legacyDb: Database.Database | null = null;
      try {
        legacyDb = new Database(dbPath, { readonly: true });
        const hasSourceObjects = legacyDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_objects' LIMIT 1")
          .get();
        if (!hasSourceObjects) continue;
        const refRow = legacyDb
          .prepare("SELECT 1 FROM source_objects WHERE REPLACE(vault_relative_path, '\\', '/') IN (?, ?, ?, ?) LIMIT 1")
          .get(...candidates);
        if (refRow) return true;
      } catch {
        // 既有旧库存在但无法安全只读排查时保守保留共享原件
        return true;
      } finally {
        legacyDb?.close();
      }
    }
    return false;
  }

  /** 单条 SQL 级联删除文档及其页图、缓存、任务、化验项、临床叙事与待核项，并清理仅被 V4 引用的原件 */
  deleteDocument(documentId: string): boolean {
    const existing = this.getDocument(documentId);
    if (!existing) return false;

    let shouldDeleteBlob = false;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId);
      if (existing.memberId && this.membersRepo.getMember(existing.memberId)) {
        this.membersRepo.incrementDataVersion(existing.memberId);
      }
      const refCount = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM documents WHERE vault_rel_path = ?')
        .get(existing.vaultRelPath) as { cnt: number };
      shouldDeleteBlob = refCount.cnt === 0;
    });
    tx();

    this.vault.removeDocumentPages(documentId);
    if (shouldDeleteBlob && !this.isBlobReferencedByLegacyV3(existing.vaultRelPath)) {
      this.vault.removeVaultBlob(existing.vaultRelPath);
    }
    return true;
  }
}
