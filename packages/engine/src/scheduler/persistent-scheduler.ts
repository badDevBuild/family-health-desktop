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
import {
  buildLabMergeCandidates,
  computeLabMergeFingerprint,
  hasPotentialSemanticMergeCandidates,
  resolveSemanticLabMerges,
  type StoredSemanticLabMergeCache
} from '../normalize/semantic-lab-merge.js';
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
  renewExtractionLease(jobId: string, workerId: string, leaseMs: number, attemptCount?: number): boolean;
  hasActiveExtractionLease?(jobId: string, workerId: string, attemptCount: number): boolean;
  getExtractionContext(documentId: string): SchedulerExtractionContext | null;
  savePreparedPages(
    documentId: string,
    prepared: PreparedDocument,
    lease?: { jobId: string; leaseOwner: string; attemptCount: number }
  ): void;
  getCachedChunk?: ChunkCacheLookup;
  listCachedChunks?: ChunkCacheListByDoc;
  saveCachedChunk?: (
    entry: Parameters<ChunkCacheSave>[0],
    lease?: { jobId: string; leaseOwner: string; attemptCount: number }
  ) => ReturnType<ChunkCacheSave>;
  commitExtractionSuccess(params: {
    jobId: string;
    documentId: string;
    expectedMemberId: string;
    leaseOwner: string;
    attemptCount: number;
    result: ExtractedDocumentResult;
    callsMadeDelta: number;
  }): { memberId: string; documentStatus: DocumentStatus; memberDataVersion: number; applied?: boolean; reassigned?: boolean };
  scheduleExtractionRetry(params: {
    jobId: string;
    documentId: string;
    leaseOwner: string;
    attemptCount: number;
    delayMs: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): boolean | void;
  parkExtractionWaitingAuth(params: {
    jobId: string;
    documentId: string;
    leaseOwner: string;
    attemptCount: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): boolean | void;
  failExtractionJob(params: {
    jobId: string;
    documentId: string;
    leaseOwner: string;
    attemptCount: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): boolean | void;
  scheduleDebouncedAssessment(memberId: string, dataVersion: number, debounceMs: number): void;
  claimDueAssessmentJobs(workerId: string, limit: number, leaseMs: number): ScheduledAssessmentJob[];
  renewAssessmentLease(jobId: string, workerId: string, leaseMs: number, attemptCount?: number): boolean;
  hasActiveAssessmentLease?(jobId: string, workerId: string, attemptCount: number): boolean;
  getAssessmentContext(memberId: string): SchedulerAssessmentContext | null;
  getMemberSemanticMergeInput?(memberId: string): {
    baseTrends: LabTrendSeries[];
    cached: StoredSemanticLabMergeCache | null;
  } | null;
  saveMemberSemanticMergeCache?(memberId: string, cache: StoredSemanticLabMergeCache): void;
  getMemberNormalizedLabTrends?(memberId: string): LabTrendSeries[];
  publishAssessmentSuccess(params: {
    jobId: string;
    memberId: string;
    leaseOwner: string;
    attemptCount: number;
    basedOnDataVersion: number;
    callsMadeDelta: number;
    assessModelId: string;
    reviewModelId?: string;
    snapshot: PublishedAssessmentSnapshotV4;
    sourceRefMap: Record<string, string>;
    noteRefMap: Record<string, string>;
  }): { published?: boolean; applied?: boolean } | void;
  scheduleAssessmentRetry(params: {
    jobId: string;
    memberId: string;
    leaseOwner: string;
    attemptCount: number;
    delayMs: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): boolean | void;
  parkAssessmentWaitingAuth(params: {
    jobId: string;
    memberId: string;
    leaseOwner: string;
    attemptCount: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
  }): boolean | void;
  failAssessmentJob(params: {
    jobId: string;
    memberId: string;
    leaseOwner: string;
    attemptCount: number;
    callsMadeDelta: number;
    errorCode: string;
    errorMessage: string;
    basedOnDataVersion?: number;
  }): boolean | void;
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAuthErrorCode(code: string): boolean {
  return code === 'auth_failed';
}

function isRetryableExtractionCode(code: string, err: unknown): boolean {
  if (err instanceof ModelError) return err.retryable;
  return code === 'rate_limited' || code === 'server_busy' || code === 'timeout';
}

function wrapClientWithLeaseGuard(client: ModelClient, assertLeaseActive: () => void): ModelClient {
  return {
    channelKey: client.channelKey,
    recipient: client.recipient,
    ...(client.modelId !== undefined ? { modelId: client.modelId } : {}),
    defaultConcurrency: client.defaultConcurrency,
    checkConnection: () => client.checkConnection(),
    generateStructured(req) {
      assertLeaseActive();
      const origBeforeSend = req.beforeSend;
      return client.generateStructured({
        ...req,
        beforeSend: () => {
          assertLeaseActive();
          origBeforeSend?.();
        }
      });
    }
  };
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
        leaseOwner: this.workerId,
        attemptCount: job.attemptCount,
        callsMadeDelta: 0,
        errorCode: 'DOCUMENT_NOT_FOUND',
        errorMessage: '未找到文档记录或成员归属信息'
      });
      return;
    }

    const jobAbort = new AbortController();
    const onOuterAbort = () => jobAbort.abort(signal?.reason);
    if (signal?.aborted) {
      jobAbort.abort(signal.reason);
    } else if (signal) {
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    const heartbeat = setInterval(() => {
      const renewed = this.store.renewExtractionLease(job.id, this.workerId, this.extractLeaseMs, job.attemptCount);
      if (!renewed) {
        clearInterval(heartbeat);
        jobAbort.abort(new Error('WORKER_LEASE_LOST'));
      }
    }, this.leaseHeartbeatMs);

    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(join(tmpdir(), 'v4-sched-'));
      const prepared = await this.prepareSemaphore.run(() =>
        prepareDocument({
          documentId: ctx.document.documentId,
          filePath: ctx.document.filePath,
          displayName: ctx.document.displayName,
          workDir: tempDir!,
          ...(this.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: this.maxPagesPerBatch } : {})
        })
      );
      if (this.store.hasActiveExtractionLease && !this.store.hasActiveExtractionLease(job.id, this.workerId, job.attemptCount)) {
        return;
      }
      this.store.savePreparedPages(job.documentId, prepared, {
        jobId: job.id,
        leaseOwner: this.workerId,
        attemptCount: job.attemptCount
      });

      const rawSaveCachedChunk = this.store.saveCachedChunk;
      const guardedSaveCachedChunk = rawSaveCachedChunk
        ? (async (entry: Parameters<NonNullable<typeof rawSaveCachedChunk>>[0]) => {
          if (this.store.hasActiveExtractionLease && !this.store.hasActiveExtractionLease(job.id, this.workerId, job.attemptCount)) {
            throw new Error('WORKER_LEASE_LOST: extraction lease expired before saving cached chunk');
          }
          await rawSaveCachedChunk(entry, {
            jobId: job.id,
            leaseOwner: this.workerId,
            attemptCount: job.attemptCount
          });
        })
        : undefined;

      const assertExtractLease = () => {
        if (this.store.hasActiveExtractionLease && !this.store.hasActiveExtractionLease(job.id, this.workerId, job.attemptCount)) {
          jobAbort.abort(new Error('WORKER_LEASE_LOST'));
          throw new Error('WORKER_LEASE_LOST: extraction lease lost before HTTP send');
        }
      };
      const guardedExtractClient = wrapClientWithLeaseGuard(this.extractClient, assertExtractLease);
      const guardedVerifyClient = wrapClientWithLeaseGuard(this.assessClient, assertExtractLease);
      const shouldPassVerifyModel = Boolean(this.assessModelOverride)
        && this.assessModelOverride !== (this.extractModelOverride ?? this.extractClient.modelId);
      const shouldPassVerifyClient = shouldPassVerifyModel || this.assessClient !== this.extractClient;
      const extraction = await extractDocument({
        prepared,
        documentRef: job.documentId,
        client: guardedExtractClient,
        ...(shouldPassVerifyClient ? { verifyClient: guardedVerifyClient } : {}),
        ...(shouldPassVerifyModel && this.assessModelOverride ? { verifyModelOverride: this.assessModelOverride } : {}),
        expectedMember: ctx.expectedMember,
        allMembers: ctx.allMembers,
        ...(this.extractModelOverride ? { modelOverride: this.extractModelOverride } : {}),
        ...(this.store.getCachedChunk ? { getCachedChunk: this.store.getCachedChunk } : {}),
        ...(this.store.listCachedChunks ? { listCachedChunks: this.store.listCachedChunks } : {}),
        ...(guardedSaveCachedChunk ? { saveCachedChunk: guardedSaveCachedChunk } : {}),
        signal: jobAbort.signal,
        schedule: (fn, onAttemptFailed) =>
          this.rateLimiter.run(() => {
            if (this.store.hasActiveExtractionLease && !this.store.hasActiveExtractionLease(job.id, this.workerId, job.attemptCount)) {
              throw new Error('WORKER_LEASE_LOST: extraction lease expired before model call');
            }
            return fn();
          }, {
            maxRetries: 2,
            baseBackoffMs: this.baseBackoffMs,
            ...(onAttemptFailed ? { onAttemptFailed } : {})
          })
      });

      const committed = this.store.commitExtractionSuccess({
        jobId: job.id,
        documentId: job.documentId,
        expectedMemberId: ctx.expectedMember.id,
        leaseOwner: this.workerId,
        attemptCount: job.attemptCount,
        result: extraction,
        callsMadeDelta: extraction.callsMade
      });

      if (committed.applied === false || committed.memberId !== ctx.expectedMember.id) {
        if (committed.reassigned) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'extract',
            jobId: job.id,
            targetId: job.documentId,
            status: 'failed',
            errorCode: 'REASSIGNED'
          });
        }
        return;
      }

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
      if (
        (error instanceof Error
          && (error.message.startsWith('WORKER_LEASE_LOST')
            || (error.cause instanceof Error && error.cause.message.startsWith('WORKER_LEASE_LOST'))))
        || (jobAbort.signal.aborted && !signal?.aborted)
      ) {
        return;
      }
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

      if (signal?.aborted || code === 'ABORTED') {
        const applied = this.store.scheduleExtractionRetry({
          jobId: job.id,
          documentId: job.documentId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          delayMs: 0,
          callsMadeDelta,
          errorCode: 'ABORTED',
          errorMessage: '模型配置已切换，将使用新服务继续整理'
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'extract',
            jobId: job.id,
            targetId: job.documentId,
            status: 'retry_wait',
            errorCode: 'ABORTED'
          });
        }
      } else if (isAuthErrorCode(code)) {
        const applied = this.store.parkExtractionWaitingAuth({
          jobId: job.id,
          documentId: job.documentId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'extract',
            jobId: job.id,
            targetId: job.documentId,
            status: 'waiting_auth',
            errorCode: code
          });
          this.onEvent?.({
            type: 'document_updated',
            documentId: job.documentId,
            memberId: ctx.expectedMember.id,
            status: 'queued'
          });
        }
      } else if (isRetryableExtractionCode(code, error) && job.attemptCount < this.maxAttempts) {
        const retryAfterMs = error instanceof ModelError ? error.retryAfterMs : undefined;
        const delayMs = retryAfterMs ?? Math.min(30_000, this.baseBackoffMs * 2 ** (job.attemptCount - 1));
        const applied = this.store.scheduleExtractionRetry({
          jobId: job.id,
          documentId: job.documentId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          delayMs,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'extract',
            jobId: job.id,
            targetId: job.documentId,
            status: 'retry_wait',
            errorCode: code
          });
        }
      } else {
        const applied = this.store.failExtractionJob({
          jobId: job.id,
          documentId: job.documentId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          callsMadeDelta,
          errorCode: code,
          errorMessage: safeMessage
        });
        if (applied !== false) {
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
      }
    } finally {
      clearInterval(heartbeat);
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async runAssessmentJob(job: ScheduledAssessmentJob, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      const applied = this.store.scheduleAssessmentRetry({
        jobId: job.id,
        memberId: job.memberId,
        leaseOwner: this.workerId,
        attemptCount: job.attemptCount,
        delayMs: 0,
        callsMadeDelta: 0,
        errorCode: 'ABORTED',
        errorMessage: '模型配置已切换，将使用新服务继续综合解读'
      });
      if (applied !== false) {
        this.onEvent?.({
          type: 'job_updated',
          kind: 'assess',
          jobId: job.id,
          targetId: job.memberId,
          status: 'retry_wait',
          errorCode: 'ABORTED'
        });
      }
      return;
    }

    const ctx = this.store.getAssessmentContext(job.memberId);
    if (!ctx) {
      this.store.failAssessmentJob({
        jobId: job.id,
        memberId: job.memberId,
        leaseOwner: this.workerId,
        attemptCount: job.attemptCount,
        callsMadeDelta: 0,
        errorCode: 'MEMBER_NOT_FOUND',
        errorMessage: '未找到成员档案或可用于综合分析的资料'
      });
      return;
    }

    const jobAbort = new AbortController();
    const onOuterAbort = () => jobAbort.abort(signal?.reason);
    if (signal?.aborted) {
      jobAbort.abort(signal.reason);
    } else if (signal) {
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    const heartbeat = setInterval(() => {
      const renewed = this.store.renewAssessmentLease(job.id, this.workerId, this.assessLeaseMs, job.attemptCount);
      if (!renewed) {
        clearInterval(heartbeat);
        jobAbort.abort(new Error('WORKER_LEASE_LOST'));
      }
    }, this.leaseHeartbeatMs);

    try {
      if (this.store.hasActiveAssessmentLease && !this.store.hasActiveAssessmentLease(job.id, this.workerId, job.attemptCount)) {
        return;
      }

      const assertAssessLease = () => {
        if (this.store.hasActiveAssessmentLease && !this.store.hasActiveAssessmentLease(job.id, this.workerId, job.attemptCount)) {
          jobAbort.abort(new Error('WORKER_LEASE_LOST'));
          throw new Error('WORKER_LEASE_LOST: assessment lease lost before HTTP send');
        }
      };

      let resolvedTrends = ctx.trends;
      if (this.store.getMemberSemanticMergeInput && this.store.saveMemberSemanticMergeCache) {
        const mergeInput = this.store.getMemberSemanticMergeInput(job.memberId);
        if (mergeInput) {
          const candidates = buildLabMergeCandidates(mergeInput.baseTrends, ctx.knownNames);
          const fingerprint = computeLabMergeFingerprint(candidates);
          if (mergeInput.cached?.fingerprint !== fingerprint && hasPotentialSemanticMergeCandidates(candidates)) {
            try {
              const mergeClient = wrapClientWithLeaseGuard(this.extractClient, assertAssessLease);
              const mergeRes = await this.rateLimiter.run(
                () => resolveSemanticLabMerges({
                  candidates,
                  client: mergeClient,
                  ...(this.extractModelOverride ? { modelOverride: this.extractModelOverride } : {}),
                  signal: jobAbort.signal
                }),
                { maxRetries: 1, baseBackoffMs: this.baseBackoffMs }
              );
              if (jobAbort.signal.aborted) return;
              this.store.saveMemberSemanticMergeCache(job.memberId, mergeRes.value.cache);
              if (this.store.getMemberNormalizedLabTrends) {
                resolvedTrends = this.store.getMemberNormalizedLabTrends(job.memberId);
              }
            } catch (mergeErr) {
              if (
                jobAbort.signal.aborted
                || signal?.aborted
                || (mergeErr instanceof Error && mergeErr.message.startsWith('WORKER_LEASE_LOST'))
              ) {
                throw mergeErr;
              }
              // 语义归并瞬态失败降级沿用基础趋势，绝不阻断综合分析
            }
          }
        }
      }

      const analysisDate = this.analysisDate ?? new Date().toISOString().slice(0, 10);
      const input = buildMemberAnalysisInput({
        analysisDate,
        member: ctx.member,
        documents: ctx.documents,
        trends: resolvedTrends,
        notes: ctx.notes,
        knownNames: ctx.knownNames
      });

      const guardedAssessClient = wrapClientWithLeaseGuard(this.assessClient, assertAssessLease);
      const guardedReviewClient = wrapClientWithLeaseGuard(this.reviewClient, assertAssessLease);

      const res = await runMemberAssessment({
        input,
        assessClient: guardedAssessClient,
        reviewClient: guardedReviewClient,
        ...(this.assessModelOverride ? { assessModelOverride: this.assessModelOverride } : {}),
        ...(this.reviewModelOverride ? { reviewModelOverride: this.reviewModelOverride } : {}),
        signal: jobAbort.signal,
        previousPublished: ctx.previousPublished,
        hasNewMaterial: ctx.hasNewMaterial
      });

      if (jobAbort.signal.aborted && !signal?.aborted) {
        return;
      }

      if (res.status === 'published') {
        const sourceRefMap = Object.fromEntries(input.docRefMap.entries());
        const noteRefMap = Object.fromEntries(input.noteRefMap.entries());
        const pubRes = this.store.publishAssessmentSuccess({
          jobId: job.id,
          memberId: job.memberId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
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
        if (!pubRes || pubRes.applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'assess',
            jobId: job.id,
            targetId: job.memberId,
            status: 'succeeded'
          });
          if (!pubRes || pubRes.published !== false) {
            this.onEvent?.({
              type: 'assessment_updated',
              memberId: job.memberId,
              status: 'published',
              version: res.snapshot.version
            });
          }
        }
        return;
      }

      if (signal?.aborted || res.errorCode === 'ABORTED') {
        const applied = this.store.scheduleAssessmentRetry({
          jobId: job.id,
          memberId: job.memberId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          delayMs: 0,
          callsMadeDelta: res.callsMade,
          errorCode: 'ABORTED',
          errorMessage: '模型配置已切换，将使用新服务继续综合解读'
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'assess',
            jobId: job.id,
            targetId: job.memberId,
            status: 'retry_wait',
            errorCode: 'ABORTED'
          });
        }
      } else if (isAuthErrorCode(res.errorCode)) {
        const applied = this.store.parkAssessmentWaitingAuth({
          jobId: job.id,
          memberId: job.memberId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'assess',
            jobId: job.id,
            targetId: job.memberId,
            status: 'waiting_auth',
            errorCode: res.errorCode
          });
        }
      } else if (res.retryable && job.attemptCount < this.maxAssessAttempts) {
        const delayMs = Math.min(30_000, this.baseBackoffMs * 2 ** (job.attemptCount - 1));
        const applied = this.store.scheduleAssessmentRetry({
          jobId: job.id,
          memberId: job.memberId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          delayMs,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage
        });
        if (applied !== false) {
          this.onEvent?.({
            type: 'job_updated',
            kind: 'assess',
            jobId: job.id,
            targetId: job.memberId,
            status: 'retry_wait',
            errorCode: res.errorCode
          });
        }
      } else {
        const applied = this.store.failAssessmentJob({
          jobId: job.id,
          memberId: job.memberId,
          leaseOwner: this.workerId,
          attemptCount: job.attemptCount,
          callsMadeDelta: res.callsMade,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
          basedOnDataVersion: ctx.currentDataVersion
        });
        if (applied !== false) {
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
      }
    } finally {
      clearInterval(heartbeat);
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  /** 执行一轮队列领取并并发运行；返回本轮实际处理任务数 */
  async runOnePass(signal?: AbortSignal): Promise<{ extractionCount: number; assessmentCount: number }> {
    if (signal?.aborted) return { extractionCount: 0, assessmentCount: 0 };
    this.store.requeueExpiredLeases();

    const extractSlots = Math.max(1, this.extractClient.defaultConcurrency);
    const extractJobs = signal?.aborted
      ? []
      : this.store.claimNextExtractionJobs(this.workerId, extractSlots, this.extractLeaseMs);

    if (extractJobs.length > 0) {
      await Promise.allSettled(extractJobs.map((job) => this.runExtractionJob(job, signal)));
    }
    if (signal?.aborted) {
      return { extractionCount: extractJobs.length, assessmentCount: 0 };
    }
    const assessJobs = this.enableAssessment
      ? this.store.claimDueAssessmentJobs(this.workerId, 2, this.assessLeaseMs)
      : [];
    if (assessJobs.length > 0) {
      await Promise.allSettled(assessJobs.map((job) => this.runAssessmentJob(job, signal)));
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
      if (opts?.signal?.aborted) break;
      if (res.extractionCount > 0 || res.assessmentCount > 0) {
        continue;
      }
      const wakeDelay = this.store.getEarliestWakeDelayMs();
      if (wakeDelay === null) break;
      await sleep(Math.min(maxWaitSliceMs, Math.max(10, wakeDelay)), opts?.signal);
    }
  }
}
