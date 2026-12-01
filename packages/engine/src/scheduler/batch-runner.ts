import { ModelError, type ModelClient } from '../ai/model-client.js';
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

export interface BatchDocumentInput {
  documentId: string;
  filePath?: string;
  displayName?: string;
  bytes?: Uint8Array;
  expectedMember: MemberIdentityProfile;
}

export interface DocumentTaskOutcome {
  documentId: string;
  displayName: string;
  kind?: string;
  pageCount?: number;
  status: 'ready' | 'ready_with_attention' | 'needs_member' | 'non_medical' | 'failed';
  errorCode?: string;
  errorMessage?: string;
  callsMade: number;
  attempts: number;
  elapsedMs: number;
  extraction?: ExtractedDocumentResult;
}

export interface BatchRunSummary {
  outcomes: DocumentTaskOutcome[];
  totalCalls: number;
  rateLimitEvents: number;
  succeededCount: number;
  failedCount: number;
  needsMemberCount: number;
  nonMedicalCount: number;
  elapsedMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasContentLimitationWarning(warnings: readonly string[]): boolean {
  return warnings.some((w) =>
    w.includes('embedded_images_not_extracted')
    || w.includes('unsupported')
    || w.includes('skipped')
  );
}

/** 通用轻量信号量（用于限制本地 PDF/HEIC 解码并发，控制内存峰值） */
export class SimpleSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }
}

/**
 * 通道级自适应限流与退避执行器（无饥饿、无惊群）：
 * - 默认并发 4；
 * - 遇到 429/503 先更新通道冷却与降速（同一冷却窗口不重复连续腰斩），再判断是否重试；
 * - 使用 drainQueue() 批量唤醒所有空闲槽位，彻底解决降到 1 后永久饿死问题；
 * - 退避等待在释放槽位之后执行，绝不占槽休眠。
 */
export class ChannelRateLimiter {
  private readonly maxConcurrency: number;
  private currentLimit: number;
  private active = 0;
  private consecutiveSuccess = 0;
  private cooldownUntil = 0;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue: Array<() => void> = [];
  rateLimitCount = 0;

  constructor(initialConcurrency = 4) {
    this.maxConcurrency = Math.max(1, initialConcurrency);
    this.currentLimit = this.maxConcurrency;
  }

  private scheduleCooldownWakeup(): void {
    const remaining = this.cooldownUntil - Date.now();
    if (remaining <= 0) {
      this.drainQueue();
      return;
    }
    if (this.cooldownTimer) return;
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      this.drainQueue();
    }, remaining);
  }

  private drainQueue(): void {
    const now = Date.now();
    if (now < this.cooldownUntil) {
      this.scheduleCooldownWakeup();
      return;
    }
    while (this.active < this.currentLimit && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      this.active += 1;
      next();
    }
  }

  private async acquire(): Promise<void> {
    if (Date.now() >= this.cooldownUntil && this.active < this.currentLimit && this.queue.length === 0) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
      this.scheduleCooldownWakeup();
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drainQueue();
  }

  getActiveConcurrencyLimit(): number {
    return this.currentLimit;
  }

  async run<T>(
    fn: () => Promise<T>,
    options?: { maxRetries?: number; baseBackoffMs?: number; onAttemptFailed?: (err: unknown) => void }
  ): Promise<{ value: T; attempts: number }> {
    const maxRetries = options?.maxRetries ?? 3;
    const baseBackoffMs = options?.baseBackoffMs ?? 1_500;
    let attempt = 0;

    while (true) {
      attempt += 1;
      await this.acquire();
      let postReleaseSleepMs = 0;
      try {
        const value = await fn();
        this.consecutiveSuccess += 1;
        if (this.consecutiveSuccess >= 4 && this.currentLimit < this.maxConcurrency) {
          this.currentLimit = Math.min(this.maxConcurrency, this.currentLimit + 1);
          this.consecutiveSuccess = 0;
          this.drainQueue();
        }
        return { value, attempts: attempt };
      } catch (error) {
        const isModelErr = error instanceof ModelError;
        if (isModelErr && (error.code === 'rate_limited' || error.code === 'server_busy')) {
          this.rateLimitCount += 1;
          const now = Date.now();
          const backoff = error.retryAfterMs ?? Math.min(30_000, baseBackoffMs * 2 ** (attempt - 1));
          // 同一冷却窗口内仅降速一次，防止 4 个并发同时 429 连斩到 1
          if (now >= this.cooldownUntil) {
            this.consecutiveSuccess = 0;
            this.currentLimit = Math.max(1, Math.floor(this.currentLimit / 2));
          }
          this.cooldownUntil = Math.max(this.cooldownUntil, now + backoff);
          this.scheduleCooldownWakeup();
        } else if (isModelErr && error.retryable) {
          postReleaseSleepMs = Math.min(10_000, baseBackoffMs * attempt);
        }

        const canRetry = isModelErr && error.retryable && attempt <= maxRetries;
        if (!canRetry) throw error;

        options?.onAttemptFailed?.(error);
      } finally {
        this.release();
      }

      if (postReleaseSleepMs > 0) {
        await sleep(postReleaseSleepMs);
      }
    }
  }
}

/**
 * 单文档完全隔离并发批处理调度器：
 * 20 份文件拆成 20 个独立文档任务并发执行，任一份损坏/限流/归属异常绝不连坐其余文档。
 */
export async function runDocumentBatch(params: {
  documents: readonly BatchDocumentInput[];
  allMembers: readonly MemberIdentityProfile[];
  client: ModelClient;
  workDir: string;
  concurrency?: number;
  prepareConcurrency?: number;
  baseBackoffMs?: number;
  maxPagesPerBatch?: number;
  getCachedChunk?: ChunkCacheLookup;
  listCachedChunks?: ChunkCacheListByDoc;
  saveCachedChunk?: ChunkCacheSave;
  onDocumentDone?: (outcome: DocumentTaskOutcome) => void;
}): Promise<BatchRunSummary> {
  const startAt = Date.now();
  const limiter = new ChannelRateLimiter(params.concurrency ?? params.client.defaultConcurrency);
  const prepareSemaphore = new SimpleSemaphore(Math.max(1, params.prepareConcurrency ?? 3));

  const runSingle = async (doc: BatchDocumentInput, index: number): Promise<DocumentTaskOutcome> => {
    const docStartAt = Date.now();
    const displayName = doc.displayName ?? doc.documentId;
    let prepared: PreparedDocument;
    try {
      prepared = await prepareSemaphore.run(() =>
        prepareDocument({
          documentId: doc.documentId,
          workDir: params.workDir,
          ...(doc.filePath ? { filePath: doc.filePath } : {}),
          ...(doc.displayName ? { displayName: doc.displayName } : {}),
          ...(doc.bytes ? { bytes: doc.bytes } : {}),
          ...(params.maxPagesPerBatch !== undefined ? { maxPagesPerBatch: params.maxPagesPerBatch } : {})
        })
      );
    } catch (error) {
      const code = error instanceof DocumentPreparationError ? error.code : 'PREPARE_FAILED';
      const msg = error instanceof DocumentPreparationError ? error.safeMessage : '文件准备阶段发生异常';
      const outcome: DocumentTaskOutcome = {
        documentId: doc.documentId,
        displayName,
        status: 'failed',
        errorCode: code,
        errorMessage: msg,
        callsMade: 0,
        attempts: 1,
        elapsedMs: Date.now() - docStartAt
      };
      params.onDocumentDone?.(outcome);
      return outcome;
    }

    let maxAttempts = 1;
    try {
      const extraction = await extractDocument({
        prepared,
        documentRef: `DOC-${String(index + 1).padStart(2, '0')}`,
        client: params.client,
        expectedMember: doc.expectedMember,
        allMembers: params.allMembers,
        schedule: async <T>(fn: () => Promise<T>, onAttemptFailed?: (err: unknown) => void) => {
          const res = await limiter.run(fn, {
            ...(params.baseBackoffMs !== undefined ? { baseBackoffMs: params.baseBackoffMs } : {}),
            ...(onAttemptFailed ? { onAttemptFailed } : {})
          });
          maxAttempts = Math.max(maxAttempts, res.attempts);
          return res;
        },
        ...(params.getCachedChunk ? { getCachedChunk: params.getCachedChunk } : {}),
        ...(params.listCachedChunks ? { listCachedChunks: params.listCachedChunks } : {}),
        ...(params.saveCachedChunk ? { saveCachedChunk: params.saveCachedChunk } : {})
      });

      const needsAttention = extraction.needsAttentionCount > 0
        || hasContentLimitationWarning(extraction.preparationWarnings);

      const status: DocumentTaskOutcome['status'] = !extraction.isMedicalDocument
        ? 'non_medical'
        : extraction.identityResolution.status === 'needs_member'
          ? 'needs_member'
          : needsAttention
            ? 'ready_with_attention'
            : 'ready';

      const outcome: DocumentTaskOutcome = {
        documentId: doc.documentId,
        displayName: prepared.displayName,
        kind: prepared.kind,
        pageCount: prepared.pageCount,
        status,
        callsMade: extraction.callsMade,
        attempts: maxAttempts,
        elapsedMs: Date.now() - docStartAt,
        extraction
      };
      params.onDocumentDone?.(outcome);
      return outcome;
    } catch (error) {
      const code = error instanceof ExtractionRunError
        ? error.code
        : (error instanceof ModelError ? error.code : 'EXTRACT_FAILED');
      const msg = error instanceof ExtractionRunError
        ? error.safeMessage
        : (error instanceof ModelError ? error.safeMessage : '文档提取未完成，请重试');
      const callsMade = error instanceof ExtractionRunError
        ? error.callsMade
        : (error instanceof ModelError && error.httpCallsMade !== undefined ? error.httpCallsMade : 0);

      const outcome: DocumentTaskOutcome = {
        documentId: doc.documentId,
        displayName: prepared.displayName,
        kind: prepared.kind,
        pageCount: prepared.pageCount,
        status: 'failed',
        errorCode: code,
        errorMessage: msg,
        callsMade,
        attempts: maxAttempts,
        elapsedMs: Date.now() - docStartAt
      };
      params.onDocumentDone?.(outcome);
      return outcome;
    }
  };

  const outcomes = await Promise.all(params.documents.map((doc, idx) => runSingle(doc, idx)));
  const totalCalls = outcomes.reduce((sum, o) => sum + o.callsMade, 0);
  const succeededCount = outcomes.filter((o) => o.status === 'ready' || o.status === 'ready_with_attention').length;
  const failedCount = outcomes.filter((o) => o.status === 'failed').length;
  const needsMemberCount = outcomes.filter((o) => o.status === 'needs_member').length;
  const nonMedicalCount = outcomes.filter((o) => o.status === 'non_medical').length;

  return {
    outcomes,
    totalCalls,
    rateLimitEvents: limiter.rateLimitCount,
    succeededCount,
    failedCount,
    needsMemberCount,
    nonMedicalCount,
    elapsedMs: Date.now() - startAt
  };
}
