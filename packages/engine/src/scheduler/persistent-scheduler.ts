import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelError, type ModelClient } from '../ai/model-client.js';
import {
  buildMemberAnalysisInput,
  runMemberAssessment,
  type MemberAssessmentProfile,
  type MemberNoteInput,
  type MemberSourceDocumentInput,
  type PublishedAssessmentSnapshotV4
} from '../assessment/assess-member.js';
import type { DocumentStatus, JobStatus } from '../contracts.js';
import {
  extractDocument,
  ExtractionRunError,
  type ChunkCacheListByDoc,
  type ChunkCacheLookup,
  type ChunkCacheSave,
  type ExtractedDocumentResult,
  type MemberIdentityProfile
} from '../extraction/extract-document.js';
import { DocumentPreparationError, prepareDocument, type PreparedDocument } from '../ingestion/prepare-document.js';
import type { LabTrendSeries } from '../normalize/soft-normalize.js';
import { ChannelRateLimiter, SimpleSemaphore } from './batch-runner.js';

export interface ScheduledExtractionJob {
  id: string;
  documentId: string;
  attemptCount: number;
  callsMade: number;
}

export interface ScheduledAssessmentJob {
  id: string;
  memberId: string;
  triggerDataVersion: number;
  attemptCount: number;
  callsMade: number;
}

export interface SchedulerExtractionContext {
  document: {
    documentId: string;
    displayName: string;
    filePath: string;
    memberId: string;
    sha256: string;
    excluded: boolean;
  };
  expectedMember: MemberIdentityProfile;
  allMembers: MemberIdentityProfile[];
}

export interface SchedulerAssessmentContext {
  member: MemberAssessmentProfile;
  currentDataVersion: number;
  documents: MemberSourceDocumentInput[];
  trends: LabTrendSeries[];
  notes: MemberNoteInput[];
  knownNames: string[];
  previousPublished: PublishedAssessmentSnapshotV4 | null;
  hasNewMaterial: boolean;
}

export type SchedulerEvent =
  | { type: 'document_updated'; documentId: string; memberId: string | null; status: DocumentStatus }
  | { type: 'job_updated'; kind: 'extract' | 'assess'; jobId: string; targetId: string; status: JobStatus; errorCode?: string }
  | { type: 'assessment_updated'; memberId: string; status: 'published' | 'failed'; version?: number; errorCode?: string };

/** 引擎与 SQLite 存储层之间的最窄持久化调度接口（保证 @engine 零 SQLite 运行时依赖） */
export interface V4SchedulerStore {
  recoverInterruptedJobsOnStartup(): void;
  requeueExpiredLeases(): void;
  claimNextExtractionJobs(workerId: string, limit: number, leaseMs: number): ScheduledExtractionJob[];
  renewExtractionLease(jobId: string, workerId: string, leaseMs: number): boolean;
  getExtractionContext(documentId: string): SchedulerExtractionContext | null;
  savePreparedPages(documentId: string, prepared: PreparedDocument): void;
  getCachedChunk?: ChunkCacheLookup;
  listCachedChunks?: ChunkCacheListByDoc;
  saveCachedChunk?: ChunkCacheSave;
  commitExtractionSuccess(params: {
    jobId: string;
    documentId: string;
    expectedMemberId: string;
    result: ExtractedDocumentResult;
    callsMadeDelta: number;
  }): { memberId: string; documentStatus: DocumentStatus; memberDataVersion: number };
  scheduleExtractionRetry(params: {
    jobId: string;
    documentId: string;
    delayMs: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  parkExtractionWaitingAuth(params: {
    jobId: string;
    documentId: string;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  failExtractionJob(params: {
    jobId: string;
    documentId: string;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  scheduleDebouncedAssessment(memberId: string, dataVersion: number, debounceMs: number): void;
  claimDueAssessmentJobs(workerId: string, limit: number, leaseMs: number): ScheduledAssessmentJob[];
  renewAssessmentLease(jobId: string, workerId: string, leaseMs: number): boolean;
  getAssessmentContext(memberId: string): SchedulerAssessmentContext | null;
  publishAssessmentSuccess(params: {
    jobId: string;
    memberId: string;
    basedOnDataVersion: number;
    callsMadeDelta: number;
    assessModelId: string;
    reviewModelId?: string;
    snapshot: PublishedAssessmentSnapshotV4;
    sourceRefMap: Record<string, string>;
    noteRefMap: Record<string, string>;
  }): void;
  scheduleAssessmentRetry(params: {
    jobId: string;
    memberId: string;
    delayMs: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  parkAssessmentWaitingAuth(params: {
    jobId: string;
    memberId: string;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  failAssessmentJob(params: {
    jobId: string;
    memberId: string;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): void;
  getEarliestWakeDelayMs(): number | null;
  appendSanitizedLog?(event: Record<string, unknown>): void;
}

export interface PersistentSchedulerConfig {
  store: V4SchedulerStore;
  extractClient: ModelClient;
  assessClient?: ModelClient;
  reviewClient?: ModelClient;
  extractModelOverride?: string;
  assessModelOverride?: string;
  reviewModelOverride?: string;
  workerId?: string;
  concurrency?: number;
  maxPagesPerBatch?: number;
  maxExtractAttempts?: number;
  maxAssessAttempts?: number;
  baseBackoffMs?: number;
  assessmentDebounceMs?: number;
  extractLeaseMs?: number;
  assessLeaseMs?: number;
  leaseHeartbeatMs?: number;
  enableAssessment?: boolean;
  analysisDate?: string;
  onEvent?: (event: SchedulerEvent) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAuthErrorCode(code: string): boolean {
  return code === 'auth_failed';
}

function isRetryableExtractionCode(code: string, err: unknown): boolean {
  if (err instanceof ModelError) return err.retryable;
  return code === 'rate_limited' || code === 'server_busy' || code === 'timeout';
}

/**
 * 基于 SQLite 持久化任务队列的单文档调度与成员防抖综合执行器：
 * - 单文档独立租约与 30s 心跳续租；
 * - 任一步失败隔离在单文档任务，绝不连坐其他报告，且永不清空旧版已发布解读；
 * - 断点恢复时直接接力已完成 extraction_chunks，避免重复计费。
 */
export class PersistentV4Scheduler {
  readonly workerId: string;
  private readonly store: V4SchedulerStore;
  private readonly extractClient: ModelClient;
  private readonly assessClient: ModelClient;
  private readonly reviewClient: ModelClient;
  private readonly rateLimiter: ChannelRateLimiter;
  private readonly prepareSemaphore = new SimpleSemaphore(2);
  private readonly maxAttempts: number;
  private readonly maxAssessAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly assessmentDebounceMs: number;
  private readonly extractLeaseMs: number;
  private readonly assessLeaseMs: number;
  private readonly leaseHeartbeatMs: number;
  private readonly enableAssessment: boolean;
  private readonly maxPagesPerBatch: number | undefined;
  private readonly extractModelOverride: string | undefined;
  private readonly assessModelOverride: string | undefined;
  private readonly reviewModelOverride: string | undefined;
  private readonly analysisDate: string | undefined;
  private readonly onEvent: ((event: SchedulerEvent) => void) | undefined;

  constructor(config: PersistentSchedulerConfig) {
    this.store = config.store;
    this.extractClient = config.extractClient;
    this.assessClient = config.assessClient ?? config.extractClient;
    this.reviewClient = config.reviewClient ?? this.assessClient;
    this.workerId = config.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    const concurrency = Math.max(1, config.concurrency ?? this.extractClient.defaultConcurrency);
    this.rateLimiter = new ChannelRateLimiter(concurrency);
    this.maxPagesPerBatch = config.maxPagesPerBatch;
    this.maxAttempts = Math.max(1, config.maxExtractAttempts ?? 4);
    this.maxAssessAttempts = Math.max(1, config.maxAssessAttempts ?? 3);
    this.baseBackoffMs = Math.max(10, config.baseBackoffMs ?? 1_000);
    this.assessmentDebounceMs = Math.max(0, config.assessmentDebounceMs ?? 1_000);
    this.extractLeaseMs = Math.max(1_000, config.extractLeaseMs ?? 90_000);
    this.assessLeaseMs = Math.max(1_000, config.assessLeaseMs ?? 180_000);
    this.leaseHeartbeatMs = Math.max(200, config.leaseHeartbeatMs ?? 30_000);
    this.enableAssessment = config.enableAssessment ?? true;
    this.extractModelOverride = config.extractModelOverride;
    this.assessModelOverride = config.assessModelOverride;
    this.reviewModelOverride = config.reviewModelOverride;
    this.analysisDate = config.analysisDate;
    this.onEvent = config.onEvent;
  }

  getRateLimitCount(): number {
    return this.rateLimiter.rateLimitCount;
  }

  recoverOnStartup(): void {
    this.store.recoverInterruptedJobsOnStartup();
  }

  private async runExtractionJob(job: ScheduledExtractionJob, signal?: AbortSignal): Promise<void> {
    const ctx = this.store.getExtractionContext(job.documentId);
    if (!ctx) {
      this.store.failExtractionJob({
        jobId: job.id,
        documentId: job.documentId,
        callsMadeDelta: 0,
        errorCode: 'DOCUMENT_NOT_FOUND',
        errorMessage: '未找到文档记录或成员归属信息'
      });
      return;
    }

    const heartbeat = setInterval(() => {
      this.store.renewExtractionLease(job.id, this.workerId, this.extractLeaseMs);
    }, this.leaseHeartbeatMs);

    const tempDir = await mkdtemp(join(tmpdir(), 'v4-sched-'));
    try {
      const prepared = await this.prepareSemaphore.run(() =>
        prepareDocument({
          documentId: ctx.document.documentId,
          filePath: ctx.document.filePath,
          displayName: ctx.document.displayName,
          workDir: tempDir,
          ...(this.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: this.maxPagesPerBatch } : {})
        })
      );
      this.store.savePreparedPages(job.documentId, prepared);

      const shouldPassVerifyModel = Boolean(this.assessModelOverride)
        && this.assessModelOverride !== (this.extractModelOverride ?? this.extractClient.modelId);
      const shouldPassVerifyClient = shouldPassVerifyModel || this.assessClient !== this.extractClient;
      const extraction = await extractDocument({
        prepared,
        documentRef: job.documentId,
        client: this.extractClient,
        ...(shouldPassVerifyClient ? { verifyClient: this.assessClient } : {}),
        ...(shouldPassVerifyModel && this.assessModelOverride ? { verifyModelOverride: this.assessModelOverride } : {}),
        expectedMember: ctx.expectedMember,
        allMembers: ctx.allMembers,
        ...(this.extractModelOverride ? { modelOverride: this.extractModelOverride } : {}),
        ...(this.store.getCachedChunk ? { getCachedChunk: this.store.getCachedChunk } : {}),
        ...(this.store.listCachedChunks ? { listCachedChunks: this.store.listCachedChunks } : {}),
        ...(this.store.saveCachedChunk ? { saveCachedChunk: this.store.saveCachedChunk } : {}),
        ...(signal ? { signal } : {}),
        schedule: (fn, onAttemptFailed) =>
          this.rateLimiter.run(fn, {
            maxRetries: 2,
            baseBackoffMs: this.baseBackoffMs,
            ...(onAttemptFailed ? { onAttemptFailed } : {})
          })
      });

      const committed = this.store.commitExtractionSuccess({
        jobId: job.id,
        documentId: job.documentId,
        expectedMemberId: ctx.expectedMember.id,
        result: extraction,
        callsMadeDelta: extraction.callsMade
      });

      this.onEvent?.({
        type: 'job_updated',
        kind: 'extract',
        jobId: job.id,
        targetId: job.documentId,
        status: 'succeeded'
      });
      this.onEvent?.({
        type: 'document_updated',
        documentId: job.documentId,
        memberId: committed.memberId,
        status: committed.documentStatus
      });

      if (
        this.enableAssessment
        && !ctx.document.excluded
        && (committed.documentStatus === 'ready' || committed.documentStatus === 'ready_with_attention')
      ) {
        this.store.scheduleDebouncedAssessment(
          committed.memberId,
          committed.memberDataVersion,
          this.assessmentDebounceMs
        );
      }
    } catch (error) {
      const callsMadeDelta = error instanceof ExtractionRunError
        ? error.callsMade
        : (error instanceof ModelError ? (error.httpCallsMade ?? 0) : 0);
      const code = error instanceof DocumentPreparationError
        ? error.code
        : error instanceof ExtractionRunError
          ? error.code
          : error instanceof ModelError
            ? error.code
            : 'EXTRACT_FAILED';
      const safeMessage = error instanceof DocumentPreparationError
        ? error.safeMessage
        : error instanceof ExtractionRunError
          ? error.safeMessage
          : error instanceof ModelError
            ? error.safeMessage
            : '文档提取未完成，请检查原件格式或模型服务';

      this.store.appendSanitizedLog?.({
        kind: 'extract_error',
        documentId: job.documentId,
        attempt: job.attemptCount,
        code,
        callsMadeDelta
      });

      if (isAuthErrorCode(code)) {
        this.store.parkExtractionWaitingAuth({
          jobId: job.id,
          documentId: job.documentId,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'extract',
          jobId: job.id,
          targetId: job.documentId,
          status: 'waiting_auth',
          errorCode: code
        });
      } else if (isRetryableExtractionCode(code, error) && job.attemptCount < this.maxAttempts) {
        const retryAfterMs = error instanceof ModelError ? error.retryAfterMs : undefined;
        const delayMs = retryAfterMs ?? Math.min(30_000, this.baseBackoffMs * 2 ** (job.attemptCount - 1));
        this.store.scheduleExtractionRetry({
          jobId: job.id,
          documentId: job.documentId,
          delayMs,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'extract',
          jobId: job.id,
          targetId: job.documentId,
          status: 'retry_wait',
          errorCode: code
        });
      } else {
        this.store.failExtractionJob({
          jobId: job.id,
          documentId: job.documentId,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'extract',
          jobId: job.id,
          targetId: job.documentId,
          status: 'failed',
          errorCode: code
        });
        this.onEvent?.({
          type: 'document_updated',
          documentId: job.documentId,
          memberId: ctx.expectedMember.id,
          status: 'failed'
        });
      }
    } finally {
      clearInterval(heartbeat);
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  private async runAssessmentJob(job: ScheduledAssessmentJob): Promise<void> {
    const ctx = this.store.getAssessmentContext(job.memberId);
    if (!ctx) {
      this.store.failAssessmentJob({
        jobId: job.id,
        memberId: job.memberId,
        callsMadeDelta: 0,
        errorCode: 'MEMBER_NOT_FOUND',
        errorMessage: '未找到成员档案或可用于综合分析的资料'
      });
      return;
    }

    const heartbeat = setInterval(() => {
      this.store.renewAssessmentLease(job.id, this.workerId, this.assessLeaseMs);
    }, this.leaseHeartbeatMs);

    try {
      const analysisDate = this.analysisDate ?? new Date().toISOString().slice(0, 10);
      const input = buildMemberAnalysisInput({
        analysisDate,
        member: ctx.member,
        documents: ctx.documents,
        trends: ctx.trends,
        notes: ctx.notes,
        knownNames: ctx.knownNames
      });

      const res = await runMemberAssessment({
        input,
        assessClient: this.assessClient,
        reviewClient: this.reviewClient,
        ...(this.assessModelOverride ? { assessModelOverride: this.assessModelOverride } : {}),
        ...(this.reviewModelOverride ? { reviewModelOverride: this.reviewModelOverride } : {}),
        previousPublished: ctx.previousPublished,
        hasNewMaterial: ctx.hasNewMaterial
      });

      if (res.status === 'published') {
        const sourceRefMap = Object.fromEntries(input.docRefMap.entries());
        const noteRefMap = Object.fromEntries(input.noteRefMap.entries());
        this.store.publishAssessmentSuccess({
          jobId: job.id,
          memberId: job.memberId,
          basedOnDataVersion: ctx.currentDataVersion,
          callsMadeDelta: res.snapshot.callsMade,
          assessModelId: this.assessModelOverride ?? this.assessClient.modelId ?? this.assessClient.channelKey,
          ...(this.reviewModelOverride ?? this.reviewClient.modelId
            ? { reviewModelId: (this.reviewModelOverride ?? this.reviewClient.modelId)! }
            : {}),
          snapshot: res.snapshot,
          sourceRefMap,
          noteRefMap
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'assess',
          jobId: job.id,
          targetId: job.memberId,
          status: 'succeeded'
        });
        this.onEvent?.({
          type: 'assessment_updated',
          memberId: job.memberId,
          status: 'published',
          version: res.snapshot.version
        });
        return;
      }

      if (isAuthErrorCode(res.errorCode)) {
        this.store.parkAssessmentWaitingAuth({
          jobId: job.id,
          memberId: job.memberId,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'assess',
          jobId: job.id,
          targetId: job.memberId,
          status: 'waiting_auth',
          errorCode: res.errorCode
        });
      } else if (res.retryable && job.attemptCount < this.maxAssessAttempts) {
        const delayMs = Math.min(30_000, this.baseBackoffMs * 2 ** (job.attemptCount - 1));
        this.store.scheduleAssessmentRetry({
          jobId: job.id,
          memberId: job.memberId,
          delayMs,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'assess',
          jobId: job.id,
          targetId: job.memberId,
          status: 'retry_wait',
          errorCode: res.errorCode
        });
      } else {
        this.store.failAssessmentJob({
          jobId: job.id,
          memberId: job.memberId,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage
        });
        this.onEvent?.({
          type: 'job_updated',
          kind: 'assess',
          jobId: job.id,
          targetId: job.memberId,
          status: 'failed',
          errorCode: res.errorCode
        });
        this.onEvent?.({
          type: 'assessment_updated',
          memberId: job.memberId,
          status: 'failed',
          errorCode: res.errorCode
        });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** 执行一轮队列领取并并发运行；返回本轮实际处理任务数 */
  async runOnePass(signal?: AbortSignal): Promise<{ extractionCount: number; assessmentCount: number }> {
    this.store.requeueExpiredLeases();

    const extractSlots = Math.max(1, this.extractClient.defaultConcurrency);
    const extractJobs = this.store.claimNextExtractionJobs(this.workerId, extractSlots, this.extractLeaseMs);
    const assessJobs = this.enableAssessment
      ? this.store.claimDueAssessmentJobs(this.workerId, 2, this.assessLeaseMs)
      : [];

    if (extractJobs.length > 0) {
      await Promise.allSettled(extractJobs.map((job) => this.runExtractionJob(job, signal)));
    }
    if (assessJobs.length > 0) {
      await Promise.allSettled(assessJobs.map((job) => this.runAssessmentJob(job)));
    }
    return { extractionCount: extractJobs.length, assessmentCount: assessJobs.length };
  }

  /** 持续清空全部可运行提取与防抖综合任务（遇到等待重试或防抖延迟时精确休眠唤醒） */
  async runUntilIdle(opts?: { maxIterations?: number; maxWaitSliceMs?: number; signal?: AbortSignal }): Promise<void> {
    const maxIterations = opts?.maxIterations ?? 200;
    const maxWaitSliceMs = opts?.maxWaitSliceMs ?? 2_000;

    for (let i = 0; i < maxIterations; i += 1) {
      if (opts?.signal?.aborted) break;
      const res = await this.runOnePass(opts?.signal);
      if (res.extractionCount > 0 || res.assessmentCount > 0) {
        continue;
      }
      const wakeDelay = this.store.getEarliestWakeDelayMs();
      if (wakeDelay === null) break;
      await sleep(Math.min(maxWaitSliceMs, Math.max(10, wakeDelay)));
    }
  }
}
