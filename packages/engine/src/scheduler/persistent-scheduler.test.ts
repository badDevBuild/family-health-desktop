import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChunkExtractionOutputSchema,
  EXTRACTION_PROMPT_VERSION,
  ModelError,
  PersistentV4Scheduler,
  type ModelClient,
  type SchedulerEvent,
  type StructuredRequest
} from '@engine';
import { createSchedulerStoreAdapter, openV4HealthStore } from '@storage';

const tempDirs: string[] = [];

function makePng(label: string, width = 800, height = 500): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#111111';
  ctx.font = '20px sans-serif';
  ctx.fillText(label, 20, 40);
  return canvas.toBuffer('image/png');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PersistentV4Scheduler SQLite 队列：独立隔离、429 恢复、waiting_auth、断点续跑与防抖综合', () => {
  it('完成并发提取、损坏文件隔离、429 退避、auth_failed 挂起与防抖综合，且失败保留旧版快照', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-sched-test-'));
    tempDirs.push(dir);
    const store = openV4HealthStore({ workspaceDir: dir });

    try {
      const memberA = store.members.createMember({ id: 'm-a', displayName: '测试成员甲', relation: '本人' });

      const docOk = store.documents.ingestDocument({
        id: 'doc-ok',
        memberId: memberA.id,
        bytes: Buffer.from('【体检】测试成员甲 2026-03-10 空腹血糖 5.3 mmol/L', 'utf8'),
        displayName: '正常体检.txt'
      }).document;

      const doc429 = store.documents.ingestDocument({
        id: 'doc-429',
        memberId: memberA.id,
        bytes: Buffer.from('【血脂】测试成员甲 2026-03-18 LDL 4.0 mmol/L', 'utf8'),
        displayName: '偶发限流血脂.txt'
      }).document;

      const docBroken = store.documents.ingestDocument({
        id: 'doc-broken',
        memberId: memberA.id,
        bytes: Buffer.from('%PDF-1.4\nBROKEN_BINARY', 'utf8'),
        displayName: '坏损报告.pdf'
      }).document;

      let rateLimitedOnce = false;
      let assessCount = 0;
      const events: SchedulerEvent[] = [];

      const client: ModelClient = {
        channelKey: 'mock:test',
        recipient: 'Mock',
        defaultConcurrency: 3,
        async checkConnection() {
          return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          if (req.purpose === 'extract') {
            if (req.userPrompt.includes(doc429.id) && !rateLimitedOnce) {
              rateLimitedOnce = true;
              throw new ModelError({ code: 'rate_limited', retryable: true, retryAfterMs: 25, httpCallsMade: 1, safeMessage: '429' });
            }
            const isLdl = req.userPrompt.includes(doc429.id);
            return {
              data: req.schema.parse({
                isMedicalDocument: true,
                documentMeta: { docType: 'lab', title: isLdl ? '血脂' : '血糖', examDate: '2026-03-18', patientName: '测试成员甲' },
                labResults: [
                  isLdl
                    ? { rawName: '低密度脂蛋白胆固醇', valueText: '4.0', numericValue: 4.0, unit: 'mmol/L', refHigh: 3.4, abnormalFlag: 'high', pageNumber: 1 }
                    : { rawName: '空腹血糖', valueText: '5.3', numericValue: 5.3, unit: 'mmol/L', refLow: 3.9, refHigh: 6.1, abnormalFlag: 'normal', pageNumber: 1 }
                ],
                clinicalFindings: []
              }),
              modelId: 'mock-m',
              latencyMs: 5,
              httpCallsMade: 1
            };
          }
          if (req.purpose === 'assess') {
            assessCount += 1;
            return {
              data: req.schema.parse({
                overview: { headline: '血脂需关注', summary: '低密度脂蛋白胆固醇 4.0 mmol/L 偏高，血糖平稳。', limitations: [] },
                systems: [{ systemId: 'cardiovascular', status: 'attention', headline: '血脂关注', summary: '建议复查或咨询医生', keyFacts: [], sourceRefs: [] }],
                crossSystemInsights: [],
                actions: [{ id: 'a1', domain: 'review', isTopPriority: true, title: '咨询心内科医生', firstStep: '携带化验单就诊', timing: '2周内', sourceRefs: [] }]
              }),
              modelId: 'mock-m',
              latencyMs: 5,
              httpCallsMade: 1
            };
          }
          return {
            data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
            modelId: 'mock-m',
            latencyMs: 3,
            httpCallsMade: 1
          };
        }
      };

      const scheduler = new PersistentV4Scheduler({
        store: createSchedulerStoreAdapter(store),
        extractClient: client,
        concurrency: 3,
        baseBackoffMs: 15,
        assessmentDebounceMs: 25,
        analysisDate: '2026-12-01',
        onEvent: (ev) => events.push(ev)
      });

      await scheduler.runUntilIdle();

      expect(store.documents.getDocument(docOk.id)!.status).toBe('ready');
      expect(store.documents.getDocument(doc429.id)!.status).toBe('ready');
      expect(store.documents.getDocument(docBroken.id)!.status).toBe('failed');
      // 两份可用文档防抖合并成仅 1 次成员综合分析
      expect(assessCount).toBe(1);
      expect(scheduler.getRateLimitCount()).toBe(1);

      const snap1 = store.assessments.getPublishedSnapshot(memberA.id)!;
      expect(snap1.snapshot.reviewStatus).toBe('verified_passed');
      expect(snap1.isOutdated).toBe(false);
      expect(events.some((e) => e.type === 'assessment_updated' && e.status === 'published')).toBe(true);

      // 注入 401 凭证失效：挂起 waiting_auth 且保留旧版已发布快照
      const authFailDoc = store.documents.ingestDocument({
        id: 'doc-auth',
        memberId: memberA.id,
        bytes: makePng('Auth Fail Doc'),
        displayName: '鉴权测试.png'
      }).document;

      const authClient: ModelClient = {
        ...client,
        async generateStructured() {
          throw new ModelError({ code: 'auth_failed', retryable: false, httpCallsMade: 1, safeMessage: '401 invalid' });
        }
      };
      const authScheduler = new PersistentV4Scheduler({
        store: createSchedulerStoreAdapter(store),
        extractClient: authClient,
        enableAssessment: false
      });
      await authScheduler.runUntilIdle();
      const authJob = store.jobs.listExtractionJobs(authFailDoc.id)[0]!;
      expect(authJob.status).toBe('waiting_auth');

      // 凭证恢复后可批量唤醒继续
      expect(store.jobs.resumeWaitingAuthJobs()).toBe(1);
      expect(store.jobs.listExtractionJobs(authFailDoc.id)[0]!.status).toBe('queued');
      expect(store.assessments.getPublishedSnapshot(memberA.id)!.snapshot.id).toBe(snap1.snapshot.id);
    } finally {
      store.close();
    }
  });

  it('应用崩溃重启后恢复过期租约并接力已完成 extraction_chunks 区间缓存（不重复调用已读页组）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-resume-test-'));
    tempDirs.push(dir);
    const store = openV4HealthStore({ workspaceDir: dir });

    try {
      const member = store.members.createMember({ id: 'm-r', displayName: '测试成员甲', relation: '本人' });
      // 高 3000px 竖图会被 prepareDocument 切成 3 个重叠虚拟页
      const tallDoc = store.documents.ingestDocument({
        id: 'doc-tall',
        memberId: member.id,
        bytes: makePng('Tall Medical Screenshot', 600, 3_000),
        displayName: '超长检查截图.png'
      }).document;

      // 预先写入全部页组 1..3 的 chunk 缓存，并把任务置为崩溃遗留的 running + 过期 lease
      store.documents.saveCachedChunk({
        documentId: tallDoc.id,
        sourceSha256: tallDoc.sha256,
        modelId: 'mock:resume',
        startPage: 1,
        endPage: 3,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: ChunkExtractionOutputSchema.parse({
          isMedicalDocument: true,
          documentMeta: { docType: 'lab', title: '超长检验单', examDate: '2026-04-12', patientName: '测试成员甲' },
          labResults: [{ rawName: '总胆固醇', valueText: '5.1', numericValue: 5.1, unit: 'mmol/L', abnormalFlag: 'normal', pageNumber: 2 }],
          clinicalFindings: []
        })
      });
      store.db
        .prepare("UPDATE extraction_jobs SET status = 'running', lease_owner = 'dead-proc', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE document_id = ?")
        .run(tallDoc.id);

      let modelCalls = 0;
      const client: ModelClient = {
        channelKey: 'mock:resume',
        recipient: 'Mock',
        defaultConcurrency: 2,
        async checkConnection() {
          return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
        },
        async generateStructured() {
          modelCalls += 1;
          throw new Error('不应再次调用大模型');
        }
      };

      const scheduler = new PersistentV4Scheduler({
        store: createSchedulerStoreAdapter(store),
        extractClient: client,
        enableAssessment: false
      });
      scheduler.recoverOnStartup();
      await scheduler.runUntilIdle();

      expect(modelCalls).toBe(0);
      expect(store.documents.getDocument(tallDoc.id)!.status).toBe('ready');
      expect(store.facts.listLabResults(member.id)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
