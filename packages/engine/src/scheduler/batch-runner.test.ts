import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChunkExtractionOutput } from '../contracts.js';
import { ModelError, type ModelClient, type StructuredRequest } from '../ai/model-client.js';
import { ChannelRateLimiter, runDocumentBatch } from './batch-runner.js';

describe('单文档独立批处理调度、限流恢复与真实记账', () => {
  it('ChannelRateLimiter 降速到并发 1 后连续成功可真正恢复到并发 >= 3（绝不永久饿死在单并发）', async () => {
    const limiter = new ChannelRateLimiter(4);
    let inFlight = 0;
    let maxObservedAfterRecovery = 0;
    let trigger429Count = 0;

    // 先触发两次独立冷却窗口的 429，把 currentLimit 从 4 -> 2 -> 1
    for (let i = 0; i < 2; i += 1) {
      await limiter.run(
        async () => {
          if (trigger429Count <= i) {
            trigger429Count += 1;
            throw new ModelError({ code: 'rate_limited', retryable: true, retryAfterMs: 10, safeMessage: '429' });
          }
          return 'ok';
        },
        { maxRetries: 2, baseBackoffMs: 5 }
      );
    }
    expect(limiter.getActiveConcurrencyLimit()).toBe(1);

    // 连续跑 16 个任务，每个任务内部异步延迟 20ms，验证并发度确实恢复到 >= 3
    await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        limiter.run(async () => {
          inFlight += 1;
          if (idx >= 8) {
            maxObservedAfterRecovery = Math.max(maxObservedAfterRecovery, inFlight);
          }
          await new Promise((r) => setTimeout(r, 20));
          inFlight -= 1;
          return idx;
        })
      )
    );
    expect(limiter.getActiveConcurrencyLimit()).toBeGreaterThanOrEqual(3);
    expect(maxObservedAfterRecovery).toBeGreaterThanOrEqual(3);
  });

  it('损坏文件 0 连坐、429 自动退避间隔生效、失败记入真实 callsMade、改归属后 0 重读完成入账', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'v4-batch-test-'));
    try {
      const chunkCache = new Map<string, ChunkExtractionOutput>();
      const memberA = { id: 'm-a', displayName: '成员甲' };
      const memberB = { id: 'm-b', displayName: '成员乙' };
      const retryTimestamps: number[] = [];
      let hit429Once = false;
      let modelCalls = 0;

      const client: ModelClient = {
        channelKey: 'mock:batch',
        recipient: 'Mock',
        defaultConcurrency: 3,
        async checkConnection() {
          return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          modelCalls += 1;
          if (req.userPrompt.includes('DOC-02')) {
            retryTimestamps.push(Date.now());
            if (!hit429Once) {
              hit429Once = true;
              throw new ModelError({ code: 'rate_limited', retryable: true, retryAfterMs: 45, httpCallsMade: 1, safeMessage: '429' });
            }
          }
          if (req.userPrompt.includes('DOC-04')) {
            throw new ModelError({ code: 'auth_failed', retryable: false, httpCallsMade: 1, safeMessage: '401' });
          }

          const isOtherMember = req.userPrompt.includes('DOC-03');
          const out: ChunkExtractionOutput = {
            isMedicalDocument: true,
            nonMedicalReason: null,
            documentMeta: {
              docType: 'lab',
              title: '化验单',
              organization: null,
              department: null,
              examDate: '2026-03-10',
              reportDate: null,
              patientName: isOtherMember ? '成员乙' : '成员甲',
              patientGender: null,
              patientAge: null
            },
            labResults: [{
              rawName: '空腹血糖',
              valueText: '5.2',
              numericValue: 5.2,
              comparator: 'eq',
              unit: 'mmol/L',
              refLow: 3.9,
              refHigh: 6.1,
              refText: '3.9-6.1',
              abnormalFlag: 'normal',
              examDate: '2026-03-10',
              specimen: null,
              method: null,
              pageNumber: 1,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }],
            clinicalFindings: []
          };
          return { data: req.schema.parse(out), modelId: 'm', latencyMs: 2, httpCallsMade: 1 };
        }
      };

      const docs = [
        { documentId: 'doc-ok', displayName: 'doc-ok.txt', bytes: Buffer.from('空腹血糖 5.2 mmol/L', 'utf8'), expectedMember: memberA },
        { documentId: 'doc-rate-limit', displayName: 'doc-rate-limit.txt', bytes: Buffer.from('空腹血糖 5.2 mmol/L', 'utf8'), expectedMember: memberA },
        { documentId: 'doc-other-member', displayName: 'doc-other-member.txt', bytes: Buffer.from('空腹血糖 5.2', 'utf8'), expectedMember: memberA },
        { documentId: 'doc-auth-fail', displayName: 'doc-auth-fail.txt', bytes: Buffer.from('空腹血糖 5.2', 'utf8'), expectedMember: memberA },
        { documentId: 'doc-broken', displayName: 'doc-broken.pdf', bytes: Buffer.from('%PDF-BROKEN', 'utf8'), expectedMember: memberA }
      ];

      const summary = await runDocumentBatch({
        documents: docs,
        allMembers: [memberA, memberB],
        client,
        workDir,
        baseBackoffMs: 10,
        getCachedChunk: async (k) => chunkCache.get(`${k.documentId}:${k.sourceSha256}:${k.startPage}-${k.endPage}`) ?? null,
        saveCachedChunk: async (e) => {
          chunkCache.set(`${e.documentId}:${e.sourceSha256}:${e.startPage}-${e.endPage}`, e.output);
        }
      });

      expect(summary.succeededCount).toBe(2);
      expect(summary.needsMemberCount).toBe(1);
      expect(summary.failedCount).toBe(2);
      expect(summary.rateLimitEvents).toBe(1);
      // 429 冷却等待时间真实生效
      expect(retryTimestamps).toHaveLength(2);
      expect(retryTimestamps[1]! - retryTimestamps[0]!).toBeGreaterThanOrEqual(35);

      // 失败的 doc-auth-fail 必须如实记入 callsMade=1（不再漏记成 0）
      const authFailedOutcome = summary.outcomes.find((o) => o.documentId === 'doc-auth-fail');
      expect(authFailedOutcome?.callsMade).toBe(1);
      expect(summary.totalCalls).toBe(5); // 1(ok) + 2(429+retry) + 1(conflict) + 1(auth_fail) + 0(broken pdf)

      // 改归属为成员乙后重跑第 3 份：0 模型调用直接 ready 且完整带出数据
      const callsBefore = modelCalls;
      const reassigned = await runDocumentBatch({
        documents: [{ ...docs[2]!, expectedMember: memberB }],
        allMembers: [memberA, memberB],
        client,
        workDir,
        getCachedChunk: async (k) => chunkCache.get(`${k.documentId}:${k.sourceSha256}:${k.startPage}-${k.endPage}`) ?? null
      });
      expect(modelCalls).toBe(callsBefore);
      expect(reassigned.totalCalls).toBe(0);
      expect(reassigned.outcomes[0]!.status).toBe('ready');
      expect(reassigned.outcomes[0]!.extraction?.labResults).toHaveLength(1);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
