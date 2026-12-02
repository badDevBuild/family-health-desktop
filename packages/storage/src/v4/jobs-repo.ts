import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { JobStatus } from '@engine';

export interface JobLeaseFence {
  leaseOwner: string;
  attemptCount: number;
}

export interface ExtractionJobRecordV4 {
  id: string;
  documentId: string;
  status: JobStatus;
  attemptCount: number;
  callsMade: number;
  nextRetryAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AssessmentJobRecordV4 {
  id: string;
  memberId: string;
  triggerDataVersion: number;
  status: JobStatus;
  attemptCount: number;
  callsMade: number;
  debounceUntil: string | null;
  nextRetryAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ExtractionJobRow {
  id: string;
  document_id: string;
  status: JobStatus;
  attempt_count: number;
  calls_made: number;
  next_retry_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AssessmentJobRow {
  id: string;
  member_id: string;
  trigger_data_version: number;
  status: JobStatus;
  attempt_count: number;
  calls_made: number;
  debounce_until: string | null;
  next_retry_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapExtractionJob(row: ExtractionJobRow): ExtractionJobRecordV4 {
  return {
    id: row.id,
    documentId: row.document_id,
    status: row.status,
    attemptCount: row.attempt_count,
    callsMade: row.calls_made,
    nextRetryAt: row.next_retry_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAssessmentJob(row: AssessmentJobRow): AssessmentJobRecordV4 {
  return {
    id: row.id,
    memberId: row.member_id,
    triggerDataVersion: row.trigger_data_version,
    status: row.status,
    attemptCount: row.attempt_count,
    callsMade: row.calls_made,
    debounceUntil: row.debounce_until,
    nextRetryAt: row.next_retry_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class JobsRepositoryV4 {
  constructor(private readonly db: Database.Database) {}

  // ── 提取任务 ──

  enqueueExtractionJob(documentId: string, nowIso = new Date().toISOString()): ExtractionJobRecordV4 {
    const existing = this.db
      .prepare("SELECT * FROM extraction_jobs WHERE document_id = ? AND status IN ('queued', 'running', 'retry_wait', 'waiting_auth')")
      .get(documentId) as ExtractionJobRow | undefined;
    if (existing) return mapExtractionJob(existing);

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO extraction_jobs (
          id, document_id, status, attempt_count, calls_made,
          next_retry_at, lease_owner, lease_expires_at, error_code, error_message,
          started_at, finished_at, created_at, updated_at
        ) VALUES (?, ?, 'queued', 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(id, documentId, nowIso, nowIso);
    return mapExtractionJob(this.db.prepare('SELECT * FROM extraction_jobs WHERE id = ?').get(id) as ExtractionJobRow);
  }

  claimNextExtractionJobs(workerId: string, limit: number, leaseMs = 90_000, nowIso?: string): ExtractionJobRecordV4[] {
    const now = nowIso ?? new Date().toISOString();
    const leaseExpires = new Date(Date.parse(now) + leaseMs).toISOString();
    const claimed: ExtractionJobRecordV4[] = [];

    const tx = this.db.transaction(() => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM extraction_jobs
           WHERE status = 'queued'
              OR (status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?))
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .all(now, Math.max(1, limit)) as ExtractionJobRow[];

      for (const row of candidates) {
        const updated = this.db
          .prepare(
            `UPDATE extraction_jobs SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ?,
              lease_expires_at = ?,
              next_retry_at = NULL,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
            WHERE id = ? AND status IN ('queued', 'retry_wait')
            RETURNING *`
          )
          .get(workerId, leaseExpires, now, now, row.id) as ExtractionJobRow | undefined;
        if (updated) {
          this.db
            .prepare("UPDATE documents SET status = 'extracting', error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ? AND status IN ('queued', 'failed')")
            .run(now, row.document_id);
          claimed.push(mapExtractionJob(updated));
        }
      }
    });
    tx();
    return claimed;
  }

  hasActiveExtractionLease(jobId: string, fence: JobLeaseFence, nowIso = new Date().toISOString()): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM extraction_jobs
         WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
           AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .get(jobId, fence.leaseOwner, fence.attemptCount, nowIso);
    return Boolean(row);
  }

  hasActiveAssessmentLease(jobId: string, fence: JobLeaseFence, nowIso = new Date().toISOString()): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM assessment_jobs
         WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
           AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .get(jobId, fence.leaseOwner, fence.attemptCount, nowIso);
    return Boolean(row);
  }

  renewExtractionLease(jobId: string, workerId: string, leaseMs = 90_000, attemptCount?: number): boolean {
    const now = new Date().toISOString();
    const leaseExpires = new Date(Date.now() + leaseMs).toISOString();
    const res = attemptCount !== undefined
      ? this.db
          .prepare(
            `UPDATE extraction_jobs SET lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
               AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
          )
          .run(leaseExpires, now, jobId, workerId, attemptCount, now)
      : this.db
          .prepare(
            `UPDATE extraction_jobs SET lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
               AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
          )
          .run(leaseExpires, now, jobId, workerId, now);
    return res.changes > 0;
  }

  completeExtractionJob(
    jobId: string,
    callsMadeDelta: number,
    fence: JobLeaseFence,
    nowIso = new Date().toISOString()
  ): boolean {
    const now = nowIso;
    const res = this.db
      .prepare(
        `UPDATE extraction_jobs SET
          status = 'succeeded',
          calls_made = calls_made + ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          finished_at = ?,
          updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .run(Math.max(0, callsMadeDelta), now, now, jobId, fence.leaseOwner, fence.attemptCount, now);
    return res.changes > 0;
  }

  scheduleExtractionRetry(
    jobId: string,
    delayMs: number,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence
  ): boolean {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextRetryAt = new Date(nowMs + Math.max(0, delayMs)).toISOString();
    let updated = false;
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare(
          `UPDATE extraction_jobs SET
            status = 'retry_wait',
            calls_made = calls_made + ?,
            next_retry_at = ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            error_code = ?,
            error_message = ?,
            updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
        )
        .run(Math.max(0, callsMadeDelta), nextRetryAt, errorCode, errorMessage, now, jobId, fence.leaseOwner, fence.attemptCount, now);
      updated = res.changes > 0;
      if (updated && errorCode === 'ABORTED') {
        this.db
          .prepare(
            `UPDATE documents SET
              status = 'queued',
              updated_at = ?
            WHERE id = (SELECT document_id FROM extraction_jobs WHERE id = ?)
              AND status = 'extracting'`
          )
          .run(now, jobId);
      }
    });
    tx();
    return updated;
  }

  /** 文档改归成员后取消既有活跃提取任务，防止旧在途任务继续回写或抢占队列 */
  cancelActiveExtractionJobs(documentId: string, reasonCode = 'REASSIGNED', nowIso = new Date().toISOString()): number {
    const res = this.db
      .prepare(
        `UPDATE extraction_jobs SET
          status = 'failed',
          lease_owner = NULL,
          lease_expires_at = NULL,
          next_retry_at = NULL,
          error_code = ?,
          error_message = '文档归属成员已变更，已取消旧归属提取任务',
          finished_at = ?,
          updated_at = ?
        WHERE document_id = ? AND status IN ('queued', 'running', 'retry_wait', 'waiting_auth')`
      )
      .run(reasonCode, nowIso, nowIso, documentId);
    return res.changes;
  }

  /** 仅结束已失效的单个旧归属提取任务，不波及改归后新成员并发启动的任务与文档状态 */
  finalizeReassignedExtractionJob(
    jobId: string,
    callsMadeDelta: number,
    fence: JobLeaseFence,
    nowIso = new Date().toISOString()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE extraction_jobs SET
          status = 'failed',
          calls_made = calls_made + ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          next_retry_at = NULL,
          error_code = 'REASSIGNED',
          error_message = '文档已改归其他成员，忽略旧归属回包',
          finished_at = ?,
          updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .run(Math.max(0, callsMadeDelta), nowIso, nowIso, jobId, fence.leaseOwner, fence.attemptCount, nowIso);
    return res.changes > 0;
  }

  parkExtractionWaitingAuth(
    jobId: string,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence
  ): boolean {
    const now = new Date().toISOString();
    let parked = false;
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare(
          `UPDATE extraction_jobs SET
            status = 'waiting_auth',
            calls_made = calls_made + ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            error_code = ?,
            error_message = ?,
            updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
        )
        .run(Math.max(0, callsMadeDelta), errorCode, errorMessage, now, jobId, fence.leaseOwner, fence.attemptCount, now);
      parked = res.changes > 0;
      if (parked) {
        // 挂起鉴权时立刻解除文档上的“读取中”转圈状态，清晰提示需检查模型授权
        this.db
          .prepare(
            `UPDATE documents SET
              status = 'queued',
              error_code = ?,
              error_message = ?,
              updated_at = ?
            WHERE id = (SELECT document_id FROM extraction_jobs WHERE id = ?)
              AND status = 'extracting'`
          )
          .run(errorCode, errorMessage, now, jobId);
      }
    });
    tx();
    return parked;
  }

  parkAssessmentWaitingAuth(
    jobId: string,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence
  ): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE assessment_jobs SET
          status = 'waiting_auth',
          calls_made = calls_made + ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          error_code = ?,
          error_message = ?,
          updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .run(Math.max(0, callsMadeDelta), errorCode, errorMessage, now, jobId, fence.leaseOwner, fence.attemptCount, now);
    return res.changes > 0;
  }

  resumeWaitingAuthJobs(): number {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE documents SET error_code = NULL, error_message = NULL, updated_at = ?
           WHERE id IN (SELECT document_id FROM extraction_jobs WHERE status = 'waiting_auth')
             AND status = 'queued'`
        )
        .run(now);
      const extRes = this.db
        .prepare("UPDATE extraction_jobs SET status = 'queued', error_code = NULL, error_message = NULL, updated_at = ? WHERE status = 'waiting_auth'")
        .run(now);
      const assessRes = this.db
        .prepare("UPDATE assessment_jobs SET status = 'queued', error_code = NULL, error_message = NULL, updated_at = ? WHERE status = 'waiting_auth'")
        .run(now);
      return extRes.changes + assessRes.changes;
    });
    return tx();
  }

  failExtractionJob(
    jobId: string,
    documentId: string,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence
  ): boolean {
    const now = new Date().toISOString();
    let failed = false;
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare(
          `UPDATE extraction_jobs SET
            status = 'failed',
            calls_made = calls_made + ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            error_code = ?,
            error_message = ?,
            finished_at = ?,
            updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
        )
        .run(Math.max(0, callsMadeDelta), errorCode, errorMessage, now, now, jobId, fence.leaseOwner, fence.attemptCount, now);
      failed = res.changes > 0;
      if (failed) {
        this.db
          .prepare("UPDATE documents SET status = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND status = 'extracting'")
          .run(errorCode, errorMessage, now, documentId);
      }
    });
    tx();
    return failed;
  }

  cancelExtractionJob(jobId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE extraction_jobs SET
          status = 'cancelled',
          lease_owner = NULL,
          lease_expires_at = NULL,
          finished_at = ?,
          updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running', 'retry_wait', 'waiting_auth')`
      )
      .run(now, now, jobId);
  }

  requeueExpiredExtractionLeases(nowIso = new Date().toISOString()): number {
    const tx = this.db.transaction(() => {
      const expired = this.db
        .prepare("SELECT id, document_id FROM extraction_jobs WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?")
        .all(nowIso) as Array<{ id: string; document_id: string }>;
      for (const row of expired) {
        this.db
          .prepare("UPDATE extraction_jobs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?")
          .run(nowIso, row.id);
        this.db
          .prepare("UPDATE documents SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'extracting'")
          .run(nowIso, row.document_id);
      }
      return expired.length;
    });
    return tx();
  }

  /** 应用冷启动恢复：把上次中断的 running/retry_wait 任务安全回退queued，完整保留已完成 extraction_chunks */
  recoverInterruptedJobsOnStartup(nowIso = new Date().toISOString()): { extractionRecovered: number; assessmentRecovered: number } {
    const tx = this.db.transaction(() => {
      const extRows = this.db
        .prepare("SELECT id, document_id FROM extraction_jobs WHERE status IN ('running', 'retry_wait')")
        .all() as Array<{ id: string; document_id: string }>;
      for (const row of extRows) {
        this.db
          .prepare("UPDATE extraction_jobs SET status = 'queued', next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?")
          .run(nowIso, row.id);
        this.db
          .prepare("UPDATE documents SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'extracting'")
          .run(nowIso, row.document_id);
      }

      const assessRes = this.db
        .prepare("UPDATE assessment_jobs SET status = 'queued', debounce_until = NULL, next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE status IN ('running', 'retry_wait')")
        .run(nowIso);

      return { extractionRecovered: extRows.length, assessmentRecovered: assessRes.changes };
    });
    return tx();
  }

  listExtractionJobs(documentId?: string): ExtractionJobRecordV4[] {
    const rows = documentId
      ? (this.db.prepare('SELECT * FROM extraction_jobs WHERE document_id = ? ORDER BY created_at DESC').all(documentId) as ExtractionJobRow[])
      : (this.db.prepare('SELECT * FROM extraction_jobs ORDER BY created_at DESC').all() as ExtractionJobRow[]);
    return rows.map(mapExtractionJob);
  }

  // ── 成员防抖综合任务 ──

  scheduleDebouncedAssessment(memberId: string, triggerDataVersion: number, debounceMs = 1_500, nowIso?: string): AssessmentJobRecordV4 {
    const now = nowIso ?? new Date().toISOString();
    const debounceUntil = new Date(Date.parse(now) + Math.max(0, debounceMs)).toISOString();

    const active = this.db
      .prepare("SELECT * FROM assessment_jobs WHERE member_id = ? AND status IN ('queued', 'running', 'retry_wait', 'waiting_auth')")
      .get(memberId) as AssessmentJobRow | undefined;

    if (active) {
      if (active.status === 'queued' || active.status === 'retry_wait') {
        this.db
          .prepare('UPDATE assessment_jobs SET trigger_data_version = MAX(trigger_data_version, ?), debounce_until = ?, updated_at = ? WHERE id = ?')
          .run(triggerDataVersion, debounceUntil, now, active.id);
      } else {
        this.db
          .prepare('UPDATE assessment_jobs SET trigger_data_version = MAX(trigger_data_version, ?), updated_at = ? WHERE id = ?')
          .run(triggerDataVersion, now, active.id);
      }
      return mapAssessmentJob(this.db.prepare('SELECT * FROM assessment_jobs WHERE id = ?').get(active.id) as AssessmentJobRow);
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO assessment_jobs (
          id, member_id, trigger_data_version, status, attempt_count, calls_made,
          debounce_until, next_retry_at, lease_owner, lease_expires_at,
          error_code, error_message, started_at, finished_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'queued', 0, 0, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(id, memberId, triggerDataVersion, debounceUntil, now, now);
    return mapAssessmentJob(this.db.prepare('SELECT * FROM assessment_jobs WHERE id = ?').get(id) as AssessmentJobRow);
  }

  claimDueAssessmentJobs(workerId: string, limit: number, leaseMs = 180_000, nowIso?: string): AssessmentJobRecordV4[] {
    const now = nowIso ?? new Date().toISOString();
    const leaseExpires = new Date(Date.parse(now) + leaseMs).toISOString();
    const claimed: AssessmentJobRecordV4[] = [];

    const tx = this.db.transaction(() => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM assessment_jobs
           WHERE (status = 'queued' AND (debounce_until IS NULL OR debounce_until <= ?))
              OR (status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?))
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .all(now, now, Math.max(1, limit)) as AssessmentJobRow[];

      for (const row of candidates) {
        const updated = this.db
          .prepare(
            `UPDATE assessment_jobs SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ?,
              lease_expires_at = ?,
              next_retry_at = NULL,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
            WHERE id = ? AND status IN ('queued', 'retry_wait')
            RETURNING *`
          )
          .get(workerId, leaseExpires, now, now, row.id) as AssessmentJobRow | undefined;
        if (updated) claimed.push(mapAssessmentJob(updated));
      }
    });
    tx();
    return claimed;
  }

  renewAssessmentLease(jobId: string, workerId: string, leaseMs = 180_000, attemptCount?: number): boolean {
    const now = new Date().toISOString();
    const leaseExpires = new Date(Date.now() + leaseMs).toISOString();
    const res = attemptCount !== undefined
      ? this.db
          .prepare(
            `UPDATE assessment_jobs SET lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
               AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
          )
          .run(leaseExpires, now, jobId, workerId, attemptCount, now)
      : this.db
          .prepare(
            `UPDATE assessment_jobs SET lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
               AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
          )
          .run(leaseExpires, now, jobId, workerId, now);
    return res.changes > 0;
  }

  completeAssessmentJob(
    jobId: string,
    callsMadeDelta: number,
    fence: JobLeaseFence,
    completedDataVersion?: number,
    nowIso = new Date().toISOString()
  ): boolean {
    const now = nowIso;
    let updated = false;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT member_id, trigger_data_version FROM assessment_jobs WHERE id = ?')
        .get(jobId) as { member_id: string; trigger_data_version: number } | undefined;
      const res = this.db
        .prepare(
          `UPDATE assessment_jobs SET
            status = 'succeeded',
            calls_made = calls_made + ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            finished_at = ?,
            updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
        )
        .run(Math.max(0, callsMadeDelta), now, now, jobId, fence.leaseOwner, fence.attemptCount, now);
      updated = res.changes > 0;

      if (updated && existing && completedDataVersion !== undefined) {
        const memberRow = this.db
          .prepare('SELECT data_version FROM members WHERE id = ?')
          .get(existing.member_id) as { data_version: number } | undefined;
        const latestVersion = Math.max(existing.trigger_data_version, memberRow?.data_version ?? 0);
        if (latestVersion > completedDataVersion) {
          this.scheduleDebouncedAssessment(existing.member_id, latestVersion, 0, now);
        }
      }
    });
    tx();
    return updated;
  }

  scheduleAssessmentRetry(
    jobId: string,
    delayMs: number,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence
  ): boolean {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextRetryAt = new Date(nowMs + Math.max(0, delayMs)).toISOString();
    const res = this.db
      .prepare(
        `UPDATE assessment_jobs SET
          status = 'retry_wait',
          calls_made = calls_made + ?,
          next_retry_at = ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          error_code = ?,
          error_message = ?,
          updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
      )
      .run(Math.max(0, callsMadeDelta), nextRetryAt, errorCode, errorMessage, now, jobId, fence.leaseOwner, fence.attemptCount, now);
    return res.changes > 0;
  }

  failAssessmentJob(
    jobId: string,
    callsMadeDelta: number,
    errorCode: string,
    errorMessage: string,
    fence: JobLeaseFence,
    failedDataVersion?: number
  ): boolean {
    const now = new Date().toISOString();
    let updated = false;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT member_id, trigger_data_version FROM assessment_jobs WHERE id = ?')
        .get(jobId) as { member_id: string; trigger_data_version: number } | undefined;
      const res = this.db
        .prepare(
          `UPDATE assessment_jobs SET
            status = 'failed',
            calls_made = calls_made + ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            error_code = ?,
            error_message = ?,
            finished_at = ?,
            updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt_count = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`
        )
        .run(Math.max(0, callsMadeDelta), errorCode, errorMessage, now, now, jobId, fence.leaseOwner, fence.attemptCount, now);
      updated = res.changes > 0;

      if (updated && existing && failedDataVersion !== undefined) {
        const memberRow = this.db
          .prepare('SELECT data_version FROM members WHERE id = ?')
          .get(existing.member_id) as { data_version: number } | undefined;
        const latestVersion = Math.max(existing.trigger_data_version, memberRow?.data_version ?? 0);
        if (latestVersion > failedDataVersion) {
          this.scheduleDebouncedAssessment(existing.member_id, latestVersion, 0, now);
        }
      }
    });
    tx();
    return updated;
  }

  requeueExpiredAssessmentLeases(nowIso = new Date().toISOString()): number {
    const res = this.db
      .prepare("UPDATE assessment_jobs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?")
      .run(nowIso, nowIso);
    return res.changes;
  }

  listAssessmentJobs(memberId?: string): AssessmentJobRecordV4[] {
    const rows = memberId
      ? (this.db.prepare('SELECT * FROM assessment_jobs WHERE member_id = ? ORDER BY created_at DESC').all(memberId) as AssessmentJobRow[])
      : (this.db.prepare('SELECT * FROM assessment_jobs ORDER BY created_at DESC').all() as AssessmentJobRow[]);
    return rows.map(mapAssessmentJob);
  }

  // ── 轻量键值设置 ──

  getSetting<T = unknown>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), now);
  }

  deleteSetting(key: string): void {
    this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  }
}
