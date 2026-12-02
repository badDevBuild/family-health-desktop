import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelClient, StructuredRequest } from '@engine';
import { V4AppService } from './v4-app-service.js';

const tempDirs: string[] = [];

function makePngBytes(label: string): Buffer {
  const canvas = createCanvas(640, 480);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 640, 480);
  ctx.fillStyle = '#111111';
  ctx.font = '20px sans-serif';
  ctx.fillText(label, 24, 48);
  return canvas.toBuffer('image/png');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('V4AppService 主进程薄服务：加密存 Key、知情同意门禁、提取入账、微调清待核、改归属0重读与删文档', () => {
  it('打通 19 条 IPC 核心闭环且绝不在设置视图回传明文 Key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-svc-'));
    tempDirs.push(dir);
    const workspaceDir = join(dir, 'workspace');
    const secretsDir = join(dir, 'secrets');
    const fixtureFile = join(dir, 'lab-photo.png');
    writeFileSync(fixtureFile, makePngBytes('V4 App Service Sample'));

    const events: string[] = [];
    const mockClient: ModelClient = {
      channelKey: 'mock:v4',
      recipient: 'Mock Gateway',
      defaultConcurrency: 2,
      async checkConnection() {
        return { ok: true, latencyMs: 12, recipient: 'Mock Gateway', modelId: 'mock-m', message: '连通正常' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'extract') {
          return {
            data: req.schema.parse({
              isMedicalDocument: true,
              documentMeta: { docType: 'lab', title: '血脂检验', examDate: '2026-04-02', patientName: '测试成员甲' },
              labResults: [
                {
                  rawName: '低密度脂蛋白胆固醇',
                  valueText: '4.1?',
                  numericValue: null,
                  unit: 'mmol/L',
                  refHigh: 3.4,
                  abnormalFlag: 'high',
                  pageNumber: 1,
                  regionHint: '第1页第1行',
                  needsAttention: true,
                  attentionReason: '末位反光建议核对'
                }
              ],
              clinicalFindings: [
                {
                  kind: 'imaging',
                  title: '甲状腺彩超',
                  bodyPart: '甲状腺',
                  startPage: 1,
                  findings: '右叶微小低回声结节',
                  impression: 'TI-RADS 3类',
                  recommendations: '半年复查',
                  severityHint: 'attention'
                }
              ]
            }),
            modelId: 'mock-m',
            latencyMs: 5,
            httpCallsMade: 1
          };
        }
        if (req.purpose === 'assess') {
          return {
            data: req.schema.parse({
              overview: { headline: '血脂建议复查', summary: '低密度脂蛋白建议对照原图核对后咨询医生。', limitations: [] },
              systems: [{ systemId: 'cardiovascular', status: 'attention', headline: '血脂需留意', summary: '建议咨询心内科', keyFacts: [], sourceRefs: ['D1#p1'] }],
              crossSystemInsights: [],
              actions: [{ id: 'act-1', domain: 'review', isTopPriority: true, title: '心内科复诊', firstStep: '携带报告复查', timing: '1个月内', sourceRefs: ['D1#p1'] }]
            }),
            modelId: 'mock-m',
            latencyMs: 6,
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

    const svc = new V4AppService({
      workspaceDir,
      secretsDir,
      safeStorage: null,
      onEvent: (ev) => events.push(ev),
      clientFactory: () => mockClient
    });

    try {
      const m1Res = svc.saveMember({ displayName: '测试成员甲', relation: '本人' });
      const m2Res = svc.saveMember({ displayName: '测试成员乙', relation: '家人' });
      expect(m1Res.ok && m2Res.ok).toBe(true);
      if (!m1Res.ok || !m2Res.ok) return;

      // 保存并测试模型，绝不回传明文 Key
      const aiRes = await svc.saveAndTestAiSettings({
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-2.5-flash',
        concurrency: 4,
        apiKey: 'test-token-value-123456',
        runConnectionTest: true
      });
      expect(aiRes.ok).toBe(true);
      if (!aiRes.ok) return;
      expect(aiRes.data.hasStoredApiKey).toBe(true);
      expect(JSON.stringify(aiRes.data)).not.toContain('test-token-value-123456');

      // 导入文件（暂不自动处理）
      const imp = await svc.importPaths({ memberId: m1Res.data.id, filePaths: [fixtureFile], autoStart: false });
      expect(imp.ok).toBe(true);
      if (!imp.ok) return;
      expect(imp.data.importedCount).toBe(1);

      // 首次处理必须触发知情同意门禁
      const needConsent = svc.processAll({});
      expect(needConsent.ok).toBe(false);
      if (needConsent.ok) return;
      expect(needConsent.error.code).toBe('CONSENT_REQUIRED');

      // 同意后触发异步调度并等待跑完
      const started = svc.processAll({ consentAcceptedRecipient: needConsent.error.recipientLabel });
      expect(started.ok).toBe(true);
      await svc.waitForIdle();

      const ov1 = svc.getMemberOverview(m1Res.data.id);
      expect(ov1.ok).toBe(true);
      if (!ov1.ok) return;
      expect(ov1.data.labResults).toHaveLength(1);
      expect(ov1.data.clinicalFindings).toHaveLength(1);
      expect(ov1.data.publishedAssessment?.reviewStatus).toBe('verified_passed');

      // 获取原图页预览（base64 data URL）
      const docId = ov1.data.labResults[0]!.documentId;
      const previewRes = await svc.getPagePreview(docId, 1);
      expect(previewRes.ok).toBe(true);
      if (previewRes.ok) {
        expect(previewRes.data.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
      }

      // 行内微调清待核，文档状态自动由 ready_with_attention 转为 ready
      const labId = ov1.data.labResults[0]!.id;
      const editRes = svc.updateFact({ kind: 'lab_result', id: labId, valueText: '4.12', numericValue: 4.12 });
      expect(editRes.ok).toBe(true);
      const docsAfterEdit = svc.listDocuments(m1Res.data.id);
      expect(docsAfterEdit.ok && docsAfterEdit.data.documents[0]!.status).toBe('ready');

      // 改归属至测试成员乙：0 LLM 重读复用 chunk 缓存
      const reassignRes = svc.reassignDocument({ documentId: docId, newMemberId: m2Res.data.id });
      expect(reassignRes.ok).toBe(true);
      if (reassignRes.ok) {
        expect(reassignRes.data.reusedChunks).toBe(true);
      }
      expect(svc.getMemberOverview(m2Res.data.id).ok && (svc.getMemberOverview(m2Res.data.id) as { ok: true; data: { labResults: unknown[] } }).data.labResults).toHaveLength(1);

      // 行内作废单条临床发现（如未检占位项），同步清除待核并递增成员数据版本
      const ov2Before = svc.getMemberOverview(m2Res.data.id);
      expect(ov2Before.ok).toBe(true);
      if (ov2Before.ok) {
        const prevOpenCount = ov2Before.data.openAttentions.length;
        const findingId = ov2Before.data.clinicalFindings[0]!.id;
        svc.store.facts.insertAttentionItem({
          memberId: m2Res.data.id,
          documentId: docId,
          itemType: 'clinical_finding',
          targetId: findingId,
          pageNumber: 1,
          regionHint: null,
          title: '甲状腺彩超',
          reason: '未检空项测试'
        });
        const delRes = svc.updateFact({ kind: 'clinical_finding', id: findingId, delete: true });
        expect(delRes).toEqual({ ok: true, data: { updated: true } });
        const ov2After = svc.getMemberOverview(m2Res.data.id);
        expect(ov2After.ok && ov2After.data.clinicalFindings).toHaveLength(0);
        expect(ov2After.ok && ov2After.data.openAttentions).toHaveLength(prevOpenCount);
        expect(ov2After.ok && ov2After.data.member.dataVersion).toBe(ov2Before.data.member.dataVersion + 1);
      }

      // 删除文档联动清空事实
      expect(svc.deleteDocument(docId)).toEqual({ ok: true, data: { deleted: true } });
      const docsAfterDelete = svc.listDocuments(null);
      expect(docsAfterDelete.ok && docsAfterDelete.data.documents).toHaveLength(0);
      expect(events.length).toBeGreaterThan(0);
    } finally {
      svc.shutdown();
    }
  });
});
