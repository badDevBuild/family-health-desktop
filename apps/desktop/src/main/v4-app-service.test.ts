import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { v4ChatSendMessageInputSchema } from '@contracts';
import { MemberAssessmentDraftV4Schema, type ChatStreamRequest, type ModelClient, type StructuredRequest } from '@engine';
import { openV4HealthStore } from '@storage';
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
      const started = svc.processAll({
        consentAcceptedRecipient: needConsent.error.recipientLabel,
        consentAcceptedEndpointKey: needConsent.error.endpointKey
      });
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

      // 同域名切换不同接口路径时，即使接收方显示名相同，也必须重新弹出知情同意且不沿用旧端点密钥，并严格校验 endpointKey
      const sameHostNewPath = await svc.saveAndTestAiSettings({
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/tenant-b',
        model: 'gemini-2.5-flash',
        concurrency: 4,
        apiKey: 'tenant-b-secret-key',
        runConnectionTest: true
      });
      expect(sameHostNewPath.ok).toBe(true);
      const needReconsent = svc.processAll({});
      expect(needReconsent.ok).toBe(false);
      if (!needReconsent.ok) {
        expect(needReconsent.error.code).toBe('CONSENT_REQUIRED');
        expect(needReconsent.error.endpointUrl).toBe('https://generativelanguage.googleapis.com/v1beta/tenant-b');
        const spoofed = svc.processAll({
          consentAcceptedRecipient: needReconsent.error.recipientLabel,
          consentAcceptedEndpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta'
        });
        expect(spoofed.ok).toBe(false);
        if (!spoofed.ok) expect(spoofed.error.code).toBe('CONSENT_REQUIRED');
      }
    } finally {
      svc.shutdown();
    }
  });

  it('连接测试失败不破坏既有已保存配置；切换端点立即中止旧调度不让新导入报告发往旧服务；缺页不回退第1页', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-svc-guard-'));
    tempDirs.push(dir);
    const workspaceDir = join(dir, 'workspace');
    const secretsDir = join(dir, 'secrets');
    const docPath1 = join(dir, 'doc1.png');
    const docPath2 = join(dir, 'doc2.png');
    writeFileSync(docPath1, makePngBytes('Doc 1'));
    writeFileSync(docPath2, makePngBytes('Doc 2'));

    let failCheck = false;
    let resolveInFlight!: () => void;
    const inFlightWait = new Promise<void>((r) => { resolveInFlight = r; });
    const extractCallsByBaseUrl: string[] = [];

    const svc = new V4AppService({
      workspaceDir,
      secretsDir,
      safeStorage: null,
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        async checkConnection() {
          if (failCheck) {
            return { ok: false, latencyMs: 5, recipient: cfg.recipient, modelId: cfg.model, errorCode: 'fatal' as const, message: '模拟测试失败' };
          }
          return { ok: true, latencyMs: 5, recipient: cfg.recipient, modelId: cfg.model, message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          if (req.purpose === 'extract') {
            extractCallsByBaseUrl.push(cfg.baseUrl);
            if (cfg.baseUrl.includes('endpoint-a')) {
              await new Promise<void>((resolve, reject) => {
                resolveInFlight();
                req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
              });
            }
            return {
              data: req.schema.parse({
                isMedicalDocument: true,
                documentMeta: { docType: 'lab', title: '检验', patientName: '成员' },
                labResults: [],
                clinicalFindings: []
              }),
              modelId: cfg.model,
              latencyMs: 2,
              httpCallsMade: 1
            };
          }
          if (req.purpose === 'assess') {
            return {
              data: req.schema.parse({
                overview: { headline: 'ok', summary: 'ok', limitations: [] },
                systems: [],
                crossSystemInsights: [],
                actions: []
              }),
              modelId: cfg.model,
              latencyMs: 2,
              httpCallsMade: 1
            };
          }
          return { data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }), modelId: cfg.model, latencyMs: 1, httpCallsMade: 1 };
        }
      })
    });

    try {
      const mRes = svc.saveMember({ displayName: '成员', relation: '本人' });
      expect(mRes.ok).toBe(true);
      if (!mRes.ok) return;

      // 1. 先保存通过的端点 A
      const okA = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://endpoint-a.example.com/v1',
        model: 'model-a',
        concurrency: 1,
        apiKey: 'key-a',
        runConnectionTest: true
      });
      expect(okA.ok).toBe(true);

      // 2. 用测试失败的新配置发起保存并测试：旧已保存配置与端点 A 密钥不得被覆盖
      failCheck = true;
      const failedSave = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://bad-endpoint.example.com/v1',
        model: 'bad-model',
        concurrency: 2,
        apiKey: 'bad-key',
        runConnectionTest: true
      });
      expect(failedSave.ok).toBe(false);
      const currentSettings = svc.getAiSettings();
      expect(currentSettings.ok && currentSettings.data.baseUrl).toBe('https://endpoint-a.example.com/v1');
      failCheck = false;

      // 3. 缺页预览不得默不作声退回第 1 页
      await svc.importPaths({ memberId: mRes.data.id, filePaths: [docPath1], autoStart: false });
      const firstDoc = svc.listDocuments(mRes.data.id);
      expect(firstDoc.ok).toBe(true);
      if (firstDoc.ok) {
        const doc1 = firstDoc.data.documents[0]!;
        svc.store.documents.upsertSinglePagePreview({ documentId: doc1.id, pageNumber: 1, imageBytes: makePngBytes('p1'), width: 100, height: 100, totalPages: 1 });
        const missPage2 = await svc.getPagePreview(doc1.id, 2);
        expect(missPage2.ok).toBe(false);
        if (!missPage2.ok) expect(missPage2.error.code).toBe('PREVIEW_PAGE_UNAVAILABLE');
      }

      // 4. 在端点 A 调度运行中途切换到端点 B 并导入新文档：旧调度立刻中止，新文档发往端点 B
      const consentNeed = svc.processAll({});
      expect(consentNeed.ok).toBe(false);
      if (!consentNeed.ok) {
        svc.processAll({
          consentAcceptedRecipient: consentNeed.error.recipientLabel,
          consentAcceptedEndpointKey: consentNeed.error.endpointKey
        });
      }
      await inFlightWait;

      const okB = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://endpoint-b.example.com/v1',
        model: 'model-b',
        concurrency: 1,
        apiKey: 'key-b',
        runConnectionTest: true
      });
      expect(okB.ok).toBe(true);

      await svc.importPaths({ memberId: mRes.data.id, filePaths: [docPath2], autoStart: false });
      const consentB = svc.processAll({});
      expect(consentB.ok).toBe(false);
      if (!consentB.ok) {
        svc.processAll({
          consentAcceptedRecipient: consentB.error.recipientLabel,
          consentAcceptedEndpointKey: consentB.error.endpointKey
        });
      }
      await svc.waitForIdle();
      expect(extractCallsByBaseUrl.filter((u) => u.includes('endpoint-a'))).toHaveLength(1);
      expect(extractCallsByBaseUrl.some((u) => u.includes('endpoint-b'))).toBe(true);

      // 5. 同主机+路径仅查询参数不同的租户 (?tenant=A vs ?tenant=B) 各自拥有独立密钥与知情同意
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://query-gw.example/v1?tenant=A',
        model: 'model-a',
        concurrency: 1,
        apiKey: 'secret-tenant-a',
        runConnectionTest: true
      });
      const tenantBQueryNoKey = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://query-gw.example/v1?tenant=B',
        model: 'model-b',
        concurrency: 1,
        runConnectionTest: true
      });
      expect(tenantBQueryNoKey.ok).toBe(false);
      if (!tenantBQueryNoKey.ok) expect(tenantBQueryNoKey.error.code).toBe('API_KEY_REQUIRED');

      // 6. 旧主机键与精确键共存时仅在对应已配置端点保存后清理，使用“仅保存”切换同主机新路径绝不继承旧主机键
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://legacy-gw.example.com/tenant-a',
        model: 'model-a',
        concurrency: 1,
        apiKey: 'exact-a-secret',
        runConnectionTest: false
      });
      svc.vaultSecrets.setApiKey('v4:openai_compatible:legacy-gw.example.com', 'legacy-secret');
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://legacy-gw.example.com/tenant-b',
        model: 'model-b',
        concurrency: 1,
        runConnectionTest: false
      });
      const viewB = svc.getAiSettings();
      expect(viewB.ok && viewB.data.hasStoredApiKey).toBe(false);
      expect(svc.vaultSecrets.getApiKey('v4:openai_compatible:legacy-gw.example.com')).toBeNull();

      // 启动迁移：重新打开工作区时仅将仅存旧主机键的激活端点迁到精确键
      svc.vaultSecrets.setApiKey('v4:openai_compatible:legacy-gw.example.com', 'boot-legacy-secret');
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://legacy-gw.example.com/tenant-a',
        model: 'model-a',
        concurrency: 1,
        clearStoredKey: true,
        runConnectionTest: false
      });
      svc.vaultSecrets.setApiKey('v4:openai_compatible:legacy-gw.example.com', 'boot-legacy-secret');
      svc.shutdown();

      const rebooted = new V4AppService({
        workspaceDir,
        secretsDir,
        safeStorage: null,
        clientFactory: () => ({
          channelKey: 're',
          recipient: 're',
          defaultConcurrency: 1,
          async checkConnection() {
            return { ok: true, latencyMs: 1, recipient: 're', modelId: 'm', message: 'ok' };
          },
          async generateStructured<T>(req: StructuredRequest<T>) {
            return { data: req.schema.parse({}), modelId: 'm', latencyMs: 1, httpCallsMade: 0 };
          }
        })
      });
      try {
        const bootedView = rebooted.getAiSettings();
        expect(bootedView.ok && bootedView.data.hasStoredApiKey).toBe(true);
        expect(rebooted.vaultSecrets.getApiKey('v4:openai_compatible:legacy-gw.example.com')).toBeNull();

        // 7. 未生成切片缓存的 PNG 第 2 页预览必须返回 PREVIEW_PAGE_UNAVAILABLE，且非法日期 2026-13 被 updateFact 拒绝
        const docPath3 = join(dir, 'doc3.png');
        writeFileSync(docPath3, makePngBytes('Raw Png 3'));
        await rebooted.importPaths({ memberId: mRes.data.id, filePaths: [docPath3], autoStart: false });
        const list3 = rebooted.listDocuments(mRes.data.id);
        if (list3.ok) {
          const rawPngDoc = list3.data.documents.find((d) => d.displayName === 'doc3.png')!;
          const rawPage2 = await rebooted.getPagePreview(rawPngDoc.id, 2);
          expect(rawPage2.ok).toBe(false);
          if (!rawPage2.ok) expect(rawPage2.error.code).toBe('PREVIEW_PAGE_UNAVAILABLE');
        }

        const badDateRes = rebooted.updateFact({ kind: 'lab_result', id: 'nonexistent', examDate: '2026-13' });
        expect(badDateRes.ok).toBe(false);
        if (!badDateRes.ok) expect(badDateRes.error.code).toBe('INVALID_INPUT');

        // 8. ?tenant=group/ 保留查询串末尾 '/'、含中文编码超长 URL 安全映射为短密钥且可按需为缺页旧文本/文档生成预览
        const slashQueryUrl = 'https://gw-slash.example.com/v1?tenant=group/';
        const slashRes = await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: slashQueryUrl,
          model: 'model-slash',
          concurrency: 1,
          apiKey: 'secret-slash-group',
          runConnectionTest: false
        });
        expect(slashRes.ok).toBe(true);
        if (slashRes.ok) {
          expect(slashRes.data.baseUrl).toBe(slashQueryUrl);
          expect(slashRes.data.hasStoredApiKey).toBe(true);
        }

        const leakedUrlRes = await rebooted.saveAndTestAiSettings({
          protocol: 'gemini',
          baseUrl: 'https://gw.example/v1beta?key=secret-xyz',
          model: 'gemini-2.5-flash',
          concurrency: 1,
          apiKey: 'secret-xyz',
          runConnectionTest: false
        });
        expect(leakedUrlRes.ok).toBe(false);
        if (!leakedUrlRes.ok) {
          expect(leakedUrlRes.error.code).toBe('INVALID_BASE_URL_CREDENTIAL');
        }
        expect(rebooted.getAiSettings()).toMatchObject({ ok: true, data: { baseUrl: slashQueryUrl } });

        // 含 ?client_secret= 的端点保存同样必须拒绝
        const clientSecretSaveRes = await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: 'https://gw.example/v1?client_secret=super-secret-888',
          model: 'model-legacy',
          concurrency: 1,
          apiKey: 'secret-key-888',
          runConnectionTest: false
        });
        expect(clientSecretSaveRes.ok).toBe(false);
        if (!clientSecretSaveRes.ok) {
          expect(clientSecretSaveRes.error.code).toBe('INVALID_BASE_URL_CREDENTIAL');
        }

        // 即使历史 app_settings 残留带 ?token= 或 ?client_secret= 的 URL，读取设置与触发知情同意时也会立即清洗落盘，且清零 SQLite 释放页字节
        rebooted.store.jobs.setSetting('ai_connection_v4', {
          configured: true,
          protocol: 'openai_compatible',
          baseUrl: 'https://gw.example/v1?client_secret=legacy-client-sec-777',
          model: 'model-legacy',
          assessModel: null,
          reviewModel: null,
          concurrency: 1,
          recipientLabel: 'gw.example',
          lastTestOk: null,
          lastTestMessage: null,
          lastTestLatencyMs: null
        });
        rebooted.store.jobs.setSetting('ai_consent_v4', {
          recipientLabel: 'gw.example',
          endpointKey: 'v4:openai_compatible:https://gw.example/v1?token=legacy-leak-999',
          consentedAt: '2026-03-01T00:00:00.000Z'
        });
        rebooted.vaultSecrets.setApiKey('v4:openai_compatible:https://gw.example/v1', 'kept-clean-key');
        const legacyConsentRes = rebooted.processAll({});
        expect(legacyConsentRes.ok).toBe(false);
        if (!legacyConsentRes.ok) {
          expect(legacyConsentRes.error.code).toBe('CONSENT_REQUIRED');
          expect(legacyConsentRes.error.message).not.toContain('legacy-leak-999');
          expect(legacyConsentRes.error.message).not.toContain('legacy-client-sec-777');
          expect(legacyConsentRes.error.message).not.toContain('token=');
          expect(legacyConsentRes.error.message).not.toContain('client_secret=');
          expect(legacyConsentRes.error.endpointUrl).toBe('https://gw.example/v1');
        }
        expect(rebooted.store.jobs.getSetting<{ baseUrl: string }>('ai_connection_v4')?.baseUrl).toBe('https://gw.example/v1');
        expect(rebooted.store.jobs.getSetting('ai_consent_v4')).toBeNull();
        expect(rebooted.store.db.prepare("SELECT key FROM app_settings WHERE key = 'ai_consent_v4'").get()).toBeUndefined();
        const serializedDbBytes = Buffer.from(rebooted.store.db.serialize()).toString('latin1');
        const diskDbBytes = readFileSync(rebooted.store.dbPath).toString('latin1');
        expect(serializedDbBytes).not.toContain('legacy-leak-999');
        expect(serializedDbBytes).not.toContain('legacy-client-sec-777');
        expect(diskDbBytes).not.toContain('legacy-leak-999');
        expect(diskDbBytes).not.toContain('legacy-client-sec-777');

        // 切换端点 A -> B -> A 必须失效原有知情同意并要求重新确认
        await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: 'https://endpoint-a.example/v1',
          model: 'model-a',
          concurrency: 1,
          apiKey: 'key-a',
          runConnectionTest: false
        });
        const firstA = rebooted.processAll({
          consentAcceptedRecipient: 'endpoint-a.example',
          consentAcceptedEndpointKey: 'v4:openai_compatible:https://endpoint-a.example/v1'
        });
        expect(firstA.ok).toBe(true);
        await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: 'https://endpoint-b.example/v1',
          model: 'model-b',
          concurrency: 1,
          apiKey: 'key-b',
          runConnectionTest: false
        });
        await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: 'https://endpoint-a.example/v1',
          model: 'model-a',
          concurrency: 1,
          apiKey: 'key-a',
          runConnectionTest: false
        });
        const switchBackARes = rebooted.processAll({});
        expect(switchBackARes.ok).toBe(false);
        if (!switchBackARes.ok) {
          expect(switchBackARes.error.code).toBe('CONSENT_REQUIRED');
        }

        const encodedLongUrl = `https://long-gw.example.com/v1?q=${'家庭健康检查接口地址长编码校验'.repeat(6)}#frag`;
        const longSaveRes = await rebooted.saveAndTestAiSettings({
          protocol: 'openai_compatible',
          baseUrl: encodedLongUrl,
          model: 'model-long',
          concurrency: 1,
          apiKey: 'secret-long-url',
          runConnectionTest: false
        });
        expect(longSaveRes.ok).toBe(true);
        if (longSaveRes.ok) {
          expect(longSaveRes.data.baseUrl).not.toContain('#frag');
          expect(longSaveRes.data.hasStoredApiKey).toBe(true);
        }

        // 已完成但尚无 document_pages 缓存的文档，查看原图时按需无损生成预览而不诱导点“整理全部待处理”
        const { document: readyTextDoc } = rebooted.store.documents.ingestDocument({
          id: 'doc-ready-nopages',
          memberId: mRes.data.id,
          displayName: 'legacy-note.txt',
          bytes: Buffer.from('检查报告摘要：血脂正常\n建议每年体检一次', 'utf8')
        });
        rebooted.store.db.prepare("UPDATE documents SET status = 'ready' WHERE id = ?").run(readyTextDoc.id);
        const onDemandPreview = await rebooted.getPagePreview(readyTextDoc.id, 1);
        expect(onDemandPreview.ok).toBe(true);
        if (onDemandPreview.ok) {
          expect(onDemandPreview.data.dataUrl.startsWith('data:image/')).toBe(true);
          expect(onDemandPreview.data.nativeText).toContain('血脂正常');
        }

        // 模拟单份文档被切换服务中止并转为 retry_wait(ABORTED) 后，队列统计不再卡死 isProcessing=true 且文档回到 queued
        const singleDocPath = join(dir, 'abort-unlock.png');
        writeFileSync(singleDocPath, makePngBytes('Abort Unlock'));
        await rebooted.importPaths({ memberId: mRes.data.id, filePaths: [singleDocPath], autoStart: false });
        const listAfterImport = rebooted.listDocuments(mRes.data.id);
        expect(listAfterImport.ok).toBe(true);
        if (listAfterImport.ok) {
          const targetDoc = listAfterImport.data.documents.find((d) => d.displayName === 'abort-unlock.png')!;
          const job = rebooted.store.jobs.listExtractionJobs(targetDoc.id)[0]!;
          rebooted.store.db.prepare("UPDATE documents SET status = 'extracting' WHERE id = ?").run(targetDoc.id);
          rebooted.store.db.prepare("UPDATE extraction_jobs SET status = 'running', lease_owner = 'w-abort', attempt_count = 1, lease_expires_at = ? WHERE id = ?").run(
            new Date(Date.now() + 60_000).toISOString(),
            job.id
          );
          rebooted.store.jobs.scheduleExtractionRetry(job.id, 0, 0, 'ABORTED', '模型配置已切换', {
            leaseOwner: 'w-abort',
            attemptCount: 1
          });
          const afterAbortList = rebooted.listDocuments(mRes.data.id);
          expect(afterAbortList.ok).toBe(true);
          if (afterAbortList.ok) {
            expect(afterAbortList.data.stats.isProcessing).toBe(false);
            expect(afterAbortList.data.stats.queuedCount).toBeGreaterThanOrEqual(1);
            const refreshedDoc = afterAbortList.data.documents.find((d) => d.id === targetDoc.id)!;
            expect(refreshedDoc.status).toBe('queued');
          }
        }
      } finally {
        rebooted.shutdown();
      }
      return;
    } finally {
      svc.shutdown();
    }
  });

  it('升级时继承旧版 desktop-state.json 的减少界面动画偏好，并在重开前清洗残留 freelist 凭据、VACUUM BUSY 自动重试及并发切换知情同意失效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-reduce-motion-'));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'desktop-state.json'),
      JSON.stringify({
        activeWorkspaceMode: 'personal',
        displayPreferences: { fontScale: 'standard', reduceMotion: true, dateStyle: 'friendly' }
      }),
      'utf8'
    );

    // 1) 模拟早期未开启 secure_delete 时覆盖过含凭据的设置：当前记录看似干净，但 freelist_scrub_v1 尚未完成
    const preStore = openV4HealthStore({ workspaceDir: join(dir, 'workspace') });
    preStore.db.pragma('secure_delete = OFF');
    preStore.jobs.setSetting('ai_connection_v4', {
      configured: true,
      protocol: 'openai_compatible',
      baseUrl: 'https://gw.example/v1?token=pre-upgrade-ghost-123',
      model: 'model-old',
      assessModel: null,
      reviewModel: null,
      concurrency: 1,
      recipientLabel: 'gw.example',
      lastTestOk: null,
      lastTestMessage: null,
      lastTestLatencyMs: null
    });
    preStore.jobs.setSetting('ai_connection_v4', {
      configured: true,
      protocol: 'openai_compatible',
      baseUrl: 'https://gw.example/v1',
      model: 'model-clean',
      assessModel: null,
      reviewModel: null,
      concurrency: 1,
      recipientLabel: 'gw.example',
      lastTestOk: null,
      lastTestMessage: null,
      lastTestLatencyMs: null
    });
    preStore.close();

    // 2) 使用可控制异步连接测速时序的 clientFactory 测试并发交错 B -> A -> B 与 VACUUM BUSY 重试
    const deferredChecks: Array<{ baseUrl: string; resolve: () => void }> = [];
    const svc = new V4AppService({
      workspaceDir: join(dir, 'workspace'),
      secretsDir: join(dir, 'secrets'),
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (v) => Buffer.from(v),
        decryptString: (b) => b.toString('utf8')
      },
      clientFactory: ({ baseUrl, recipient, model }) => ({
        channelKey: `mock:${baseUrl}`,
        recipient,
        modelId: model,
        defaultConcurrency: 1,
        async checkConnection() {
          if (baseUrl.includes('slow-race')) {
            await new Promise<void>((resolve) => {
              deferredChecks.push({ baseUrl, resolve });
            });
          }
          return { ok: true, latencyMs: 1, recipient, modelId: model, message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          return { data: req.schema.parse({}), modelId: model, latencyMs: 1, httpCallsMade: 1 };
        }
      })
    });
    try {
      const boot = svc.bootstrap('darwin', '0.1.0');
      expect(boot.ok).toBe(true);
      if (boot.ok) {
        expect(boot.data.reduceMotion).toBe(true);
      }

      // 启动完成一次性 freelist 清理后，先前被覆盖的幽灵凭据字节也必须彻底消失
      expect(Buffer.from(svc.store.db.serialize()).toString('latin1')).not.toContain('pre-upgrade-ghost-123');
      expect(readFileSync(svc.store.dbPath).toString('latin1')).not.toContain('pre-upgrade-ghost-123');

      // 3) 模拟清洗时 VACUUM 首次遇到 SQLITE_BUSY：保留 pending，并在随后 getAiSettings 时自动补清
      const origExec = svc.store.db.exec.bind(svc.store.db);
      svc.store.db.exec = ((sql: string) => {
        if (sql.trim().toUpperCase() === 'VACUUM') {
          throw new Error('SQLITE_BUSY');
        }
        return origExec(sql);
      }) as typeof svc.store.db.exec;
      svc.store.jobs.setSetting('ai_consent_v4', {
        recipientLabel: 'gw.example',
        endpointKey: 'v4:openai_compatible:https://gw.example/v1?client_secret=busy-retry-secret-456',
        consentedAt: '2026-03-01T00:00:00.000Z'
      });
      svc.getAiSettings();
      expect(svc.store.jobs.getSetting<{ status: string }>('freelist_scrub_v1')?.status).toBe('pending');
      svc.store.db.exec = origExec;
      svc.getAiSettings();
      expect(svc.store.jobs.getSetting<{ status: string }>('freelist_scrub_v1')?.status).toBe('done');
      expect(Buffer.from(svc.store.db.serialize()).toString('latin1')).not.toContain('busy-retry-secret-456');

      // 3.5) 模拟 wal_checkpoint(TRUNCATE) 返回 { busy: 1 }（不抛异常）：绝不可误记为 done，下次空闲读取应补清
      const origPragma = svc.store.db.pragma.bind(svc.store.db);
      svc.store.db.pragma = ((source: string, options?: unknown) => {
        if (source.toLowerCase().includes('wal_checkpoint')) {
          return [{ busy: 1, log: 4, checkpointed: 0 }];
        }
        return origPragma(source, options as never);
      }) as typeof svc.store.db.pragma;
      svc.store.jobs.setSetting('ai_consent_v4', {
        recipientLabel: 'gw.example',
        endpointKey: 'v4:openai_compatible:https://gw.example/v1?client_secret=wal-busy-secret-789',
        consentedAt: '2026-03-01T00:00:00.000Z'
      });
      svc.getAiSettings();
      expect(svc.store.jobs.getSetting<{ status: string }>('freelist_scrub_v1')?.status).toBe('pending');
      svc.store.db.pragma = origPragma;
      svc.getAiSettings();
      expect(svc.store.jobs.getSetting<{ status: string }>('freelist_scrub_v1')?.status).toBe('done');
      expect(Buffer.from(svc.store.db.serialize()).toString('latin1')).not.toContain('wal-busy-secret-789');

      // 4) 并发重叠连接测速：已同意 B -> 并发触发切 A 与切 B（A 先完成，B 后完成）-> B 的旧同意仍必须失效
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://b.slow-race.example/v1',
        model: 'm-b',
        concurrency: 1,
        apiKey: 'key-b',
        runConnectionTest: false
      });
      const consentB = svc.processAll({
        consentAcceptedRecipient: 'b.slow-race.example',
        consentAcceptedEndpointKey: 'v4:openai_compatible:https://b.slow-race.example/v1'
      });
      expect(consentB.ok).toBe(true);

      const pSaveA = svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://a.slow-race.example/v1',
        model: 'm-a',
        concurrency: 1,
        apiKey: 'key-a',
        runConnectionTest: true
      });
      const pSaveB = svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://b.slow-race.example/v1',
        model: 'm-b',
        concurrency: 1,
        apiKey: 'key-b',
        runConnectionTest: true
      });
      await new Promise((r) => setTimeout(r, 10));
      const checkA = deferredChecks.find((d) => d.baseUrl.includes('a.slow-race'));
      const checkB = deferredChecks.find((d) => d.baseUrl.includes('b.slow-race'));
      checkA?.resolve();
      await pSaveA;
      checkB?.resolve();
      await pSaveB;

      const afterOverlap = svc.processAll({});
      expect(afterOverlap.ok).toBe(false);
      if (!afterOverlap.ok) {
        expect(afterOverlap.error.code).toBe('CONSENT_REQUIRED');
      }

      // 5) 模拟密钥写入 ENOSPC：旧配置、旧知情同意与运行中的中止控制器均保持原状，提交前不部分落盘；随后恢复正常保存并立即中止旧调度
      const consentForC = svc.processAll({
        consentAcceptedRecipient: 'b.slow-race.example',
        consentAcceptedEndpointKey: 'v4:openai_compatible:https://b.slow-race.example/v1'
      });
      expect(consentForC.ok).toBe(true);
      const internalSvc = svc as unknown as {
        vaultSecrets: {
          setApiKey: (k: string, v: string) => void;
          deleteApiKey: (k: string) => void;
          getApiKey: (k: string) => string | null;
        };
        activeAbortController: AbortController | null;
      };
      const origSetApiKey = internalSvc.vaultSecrets.setApiKey.bind(internalSvc.vaultSecrets);
      const origDeleteApiKey = internalSvc.vaultSecrets.deleteApiKey.bind(internalSvc.vaultSecrets);
      const activeCtrl = new AbortController();
      internalSvc.activeAbortController = activeCtrl;
      internalSvc.vaultSecrets.setApiKey = () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      };
      const enospcSave = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://c.enospc.example/v1',
        model: 'm-c',
        concurrency: 1,
        apiKey: 'key-c',
        runConnectionTest: false
      });
      expect(enospcSave.ok).toBe(false);
      if (!enospcSave.ok) {
        expect(enospcSave.error.code).toBe('SECRET_SAVE_FAILED');
      }
      expect(activeCtrl.signal.aborted).toBe(false);
      const stillOld = svc.getAiSettings();
      expect(stillOld.ok).toBe(true);
      if (stillOld.ok) {
        expect(stillOld.data.baseUrl).toBe('https://b.slow-race.example/v1');
        expect(stillOld.data.consentedRecipient).toBe('b.slow-race.example');
      }

      // 6) clearStoredKey 部分失败：无论旧主机键还是精确端点键删除抛 ENOSPC，均必须保留精确端点密钥且配置不丢失
      internalSvc.vaultSecrets.setApiKey = origSetApiKey;
      internalSvc.vaultSecrets.setApiKey('v4:openai_compatible:b.slow-race.example', 'legacy-host-key-b');
      internalSvc.vaultSecrets.deleteApiKey = (key: string) => {
        if (key === 'v4:openai_compatible:b.slow-race.example') {
          throw Object.assign(new Error('ENOSPC: legacy key delete failed'), { code: 'ENOSPC' });
        }
        return origDeleteApiKey(key);
      };
      const clearLegacyFail = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://b.slow-race.example/v1',
        model: 'm-b',
        concurrency: 1,
        clearStoredKey: true,
        runConnectionTest: false
      });
      expect(clearLegacyFail.ok).toBe(false);
      if (!clearLegacyFail.ok) {
        expect(clearLegacyFail.error.code).toBe('SECRET_SAVE_FAILED');
      }
      const afterClearLegacyFail = svc.getAiSettings();
      expect(afterClearLegacyFail.ok).toBe(true);
      if (afterClearLegacyFail.ok) {
        expect(afterClearLegacyFail.data.hasStoredApiKey).toBe(true);
      }

      internalSvc.vaultSecrets.deleteApiKey = (key: string) => {
        if (key.includes('b.slow-race.example/v1')) {
          throw Object.assign(new Error('ENOSPC: provider key delete failed'), { code: 'ENOSPC' });
        }
        return origDeleteApiKey(key);
      };
      const clearProviderFail = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://b.slow-race.example/v1',
        model: 'm-b',
        concurrency: 1,
        clearStoredKey: true,
        runConnectionTest: false
      });
      expect(clearProviderFail.ok).toBe(false);
      if (!clearProviderFail.ok) {
        expect(clearProviderFail.error.code).toBe('SECRET_SAVE_FAILED');
      }
      expect(internalSvc.vaultSecrets.getApiKey('v4:openai_compatible:b.slow-race.example')).toBe('legacy-host-key-b');
      const afterClearProviderFail = svc.getAiSettings();
      expect(afterClearProviderFail.ok).toBe(true);
      if (afterClearProviderFail.ok) {
        expect(afterClearProviderFail.data.hasStoredApiKey).toBe(true);
      }
      internalSvc.vaultSecrets.deleteApiKey = origDeleteApiKey;

      const okSaveC = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://c.enospc.example/v1',
        model: 'm-c',
        concurrency: 1,
        apiKey: 'key-c',
        runConnectionTest: false
      });
      expect(okSaveC.ok).toBe(true);
      expect(activeCtrl.signal.aborted).toBe(true);
    } finally {
      svc.shutdown();
    }
  });

  it('默认推荐配置为 Gemini 3.8 Flash，支持 cli_agent 免 Key 保存、CLI 探测缓存、切换重签知情同意与拒绝非法 cli:// 地址', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-svc-cli-'));
    tempDirs.push(dir);
    const workspaceDir = join(dir, 'workspace');
    const secretsDir = join(dir, 'secrets');

    const factoryCalls: Array<{
      protocol: string;
      baseUrl: string;
      apiKey: string;
      model: string;
      concurrency: number;
      recipient: string;
      cliExecutablePath?: string | null;
    }> = [];

    let detectCalls = 0;
    const svc = new V4AppService({
      workspaceDir,
      secretsDir,
      safeStorage: null,
      cliDetector: () => {
        detectCalls += 1;
        return [
          {
            id: 'codex',
            label: 'Codex CLI',
            installed: true,
            executablePath: '/usr/local/bin/codex',
            version: '0.160.1',
            diagnostic: null
          },
          {
            id: 'claude',
            label: 'Claude Code CLI',
            installed: false,
            executablePath: null,
            version: null,
            diagnostic: null
          }
        ];
      },
      clientFactory: (cfg) => {
        factoryCalls.push(cfg);
        return {
          channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
          recipient: cfg.recipient,
          defaultConcurrency: cfg.concurrency,
          async checkConnection() {
            return {
              ok: true,
              latencyMs: 18,
              recipient: cfg.recipient,
              modelId: cfg.model || 'default',
              message: 'CLI 连通正常'
            };
          },
          async generateStructured<T>(req: StructuredRequest<T>) {
            return { data: req.schema.parse({}), modelId: cfg.model || 'default', latencyMs: 5, httpCallsMade: 1 };
          }
        };
      }
    });

    try {
      // 1. 首次启动默认推荐配置为 gemini / gemini-3.8-flash，且同步携带 detectedClis 与 cliExecutablePath: null
      const boot = svc.bootstrap('darwin', '0.1.0');
      expect(boot.ok).toBe(true);
      if (!boot.ok) return;
      expect(boot.data.aiSettings).toMatchObject({
        configured: false,
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.8-flash',
        concurrency: 4,
        recipientLabel: '未配置模型服务',
        cliExecutablePath: null,
        hasStoredApiKey: false
      });
      expect(boot.data.aiSettings.detectedClis).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'codex', installed: true, version: '0.160.1' })
        ])
      );
      expect(detectCalls).toBe(1);

      // 2. 先保存一个 HTTP API 配置并确认知情同意
      const httpSave = await svc.saveAndTestAiSettings({
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.8-flash',
        concurrency: 4,
        apiKey: 'http-gemini-key',
        runConnectionTest: true
      });
      expect(httpSave.ok).toBe(true);
      const httpConsent = svc.processAll({
        consentAcceptedRecipient: 'Google Gemini API',
        consentAcceptedEndpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta'
      });
      expect(httpConsent.ok).toBe(true);

      // 3. 切换到 cli_agent（cli://codex、留空模型、带自定义可执行路径、并发 6 自动钳位到 4、免填 API Key）
      const cliSave = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: '',
        concurrency: 6,
        cliExecutablePath: '/usr/local/bin/codex',
        runConnectionTest: true
      });
      expect(cliSave.ok).toBe(true);
      if (!cliSave.ok) return;
      expect(cliSave.data).toMatchObject({
        configured: true,
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: '',
        concurrency: 4,
        recipientLabel: 'OpenAI Codex CLI (本机订阅)',
        cliExecutablePath: '/usr/local/bin/codex',
        hasStoredApiKey: false,
        consentedRecipient: null,
        lastTestOk: true
      });
      const lastCliFactoryCall = factoryCalls.at(-1);
      expect(lastCliFactoryCall).toMatchObject({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        apiKey: '',
        model: '',
        concurrency: 4,
        cliExecutablePath: '/usr/local/bin/codex'
      });
      expect(svc.vaultSecrets.getApiKey('v4:cli_agent:cli://codex')).toBeNull();

      // 4. 从 HTTP 切到 cli_agent 后必须强制重签知情同意，且 endpointKey 绑定自定义可执行路径摘要（不泄露明文路径）
      const needCliConsent = svc.processAll({});
      expect(needCliConsent.ok).toBe(false);
      if (!needCliConsent.ok) {
        expect(needCliConsent.error.code).toBe('CONSENT_REQUIRED');
        expect(needCliConsent.error.endpointUrl).toBe('cli://codex');
        expect(needCliConsent.error.endpointKey).toMatch(/^v4:cli_agent:cli:\/\/codex\|bin=[0-9a-f]{16}$/);
        expect(needCliConsent.error.endpointKey).not.toContain('/usr/local/bin/codex');
        expect(needCliConsent.error.recipientLabel).toBe('OpenAI Codex CLI (本机订阅)');
      }

      const cliEndpointKey1 = !needCliConsent.ok ? needCliConsent.error.endpointKey : undefined;
      const cliStarted = svc.processAll({
        consentAcceptedRecipient: 'OpenAI Codex CLI (本机订阅)',
        consentAcceptedEndpointKey: cliEndpointKey1
      });
      expect(cliStarted.ok).toBe(true);
      await svc.waitForIdle();

      // 4.1 同一 CLI 路径不变仅切换模型（'' -> 'gpt-5-mini'）不重复触发知情同意
      const samePathNewModel = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: 'gpt-5-mini',
        concurrency: 2,
        cliExecutablePath: '/usr/local/bin/codex',
        runConnectionTest: false
      });
      expect(samePathNewModel.ok).toBe(true);
      const stillConsented = svc.processAll({});
      expect(stillConsented.ok).toBe(true);
      await svc.waitForIdle();

      // 4.2 同一 CLI 更换自定义可执行文件路径必须清除旧授权并强制重签知情同意
      const changedExecPath = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: 'gpt-5-mini',
        concurrency: 2,
        cliExecutablePath: '/opt/alt/bin/codex',
        runConnectionTest: false
      });
      expect(changedExecPath.ok).toBe(true);
      const needExecPathReconsent = svc.processAll({});
      expect(needExecPathReconsent.ok).toBe(false);
      if (!needExecPathReconsent.ok) {
        expect(needExecPathReconsent.error.code).toBe('CONSENT_REQUIRED');
        expect(needExecPathReconsent.error.endpointKey).toMatch(/^v4:cli_agent:cli:\/\/codex\|bin=[0-9a-f]{16}$/);
        expect(needExecPathReconsent.error.endpointKey).not.toBe(cliEndpointKey1);
      }

      // 4.3 OpenCode 同一 provider 前缀换模型不重复弹窗，切换 provider/ 前缀强制重签知情同意
      const opencodeAnthropic = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://opencode',
        model: 'anthropic/claude-sonnet-5-5',
        concurrency: 2,
        runConnectionTest: false
      });
      expect(opencodeAnthropic.ok).toBe(true);
      const opencodeNeedConsent = svc.processAll({});
      expect(opencodeNeedConsent.ok).toBe(false);
      if (!opencodeNeedConsent.ok) {
        expect(opencodeNeedConsent.error.code).toBe('CONSENT_REQUIRED');
        expect(opencodeNeedConsent.error.endpointKey).toBe('v4:cli_agent:cli://opencode|provider=anthropic');
        const opencodeAccepted = svc.processAll({
          consentAcceptedRecipient: opencodeNeedConsent.error.recipientLabel,
          consentAcceptedEndpointKey: opencodeNeedConsent.error.endpointKey
        });
        expect(opencodeAccepted.ok).toBe(true);
        await svc.waitForIdle();
      }

      const opencodeSameProvider = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://opencode',
        model: 'anthropic/claude-haiku-5-5',
        concurrency: 2,
        runConnectionTest: false
      });
      expect(opencodeSameProvider.ok).toBe(true);
      expect(svc.processAll({}).ok).toBe(true);
      await svc.waitForIdle();

      const opencodeSwitchProvider = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://opencode',
        model: 'openai/gpt-5-mini',
        concurrency: 2,
        runConnectionTest: false
      });
      expect(opencodeSwitchProvider.ok).toBe(true);
      const opencodeReconsent = svc.processAll({});
      expect(opencodeReconsent.ok).toBe(false);
      if (!opencodeReconsent.ok) {
        expect(opencodeReconsent.error.code).toBe('CONSENT_REQUIRED');
        expect(opencodeReconsent.error.endpointKey).toBe('v4:cli_agent:cli://opencode|provider=openai');
      }

      // 5. 不同 CLI 之间切换（opencode -> claude）必须再次触发知情同意重签，且伪造旧 CLI endpointKey 无法绕过
      const switchClaude = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://claude',
        model: 'sonnet',
        concurrency: 2,
        runConnectionTest: false
      });
      expect(switchClaude.ok).toBe(true);

      const spoofedClaude = svc.processAll({
        consentAcceptedRecipient: 'Claude Code CLI (本机订阅)',
        consentAcceptedEndpointKey: 'v4:cli_agent:cli://codex'
      });
      expect(spoofedClaude.ok).toBe(false);
      if (!spoofedClaude.ok) {
        expect(spoofedClaude.error.code).toBe('CONSENT_REQUIRED');
        expect(spoofedClaude.error.endpointUrl).toBe('cli://claude');
        expect(spoofedClaude.error.endpointKey).toBe('v4:cli_agent:cli://claude');
      }

      // 6. 非法 cli://evil 地址在测试或仅保存模式下均被明确拒绝，且不覆盖已有配置
      const evilSaveTest = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://evil',
        model: '',
        concurrency: 1,
        runConnectionTest: true
      });
      expect(evilSaveTest.ok).toBe(false);
      if (!evilSaveTest.ok) {
        expect(evilSaveTest.error.code).toBe('INVALID_CLI_PROVIDER');
      }

      const evilSaveOnly = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://evil;rm -rf /',
        model: '',
        concurrency: 1,
        runConnectionTest: false
      });
      expect(evilSaveOnly.ok).toBe(false);
      if (!evilSaveOnly.ok) {
        expect(evilSaveOnly.error.code).toBe('INVALID_CLI_PROVIDER');
      }
      expect(svc.getAiSettings()).toMatchObject({
        ok: true,
        data: { protocol: 'cli_agent', baseUrl: 'cli://claude' }
      });

      // 7. 新目录端点（TokenHub hy4 / 百度千帆 ernie-4.5-turbo-vl / DeepSeek deepseek-v4-pro / Gemini gemini-4-carbon）接收方推导与兼容旧库缺失 cliExecutablePath
      const tokenHubSave = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        model: 'hy4',
        assessModel: 'deepseek-v4-pro',
        reviewModel: 'gemini-4-carbon',
        concurrency: 2,
        apiKey: 'tokenhub-test-key',
        runConnectionTest: false
      });
      expect(tokenHubSave.ok).toBe(true);
      if (tokenHubSave.ok) {
        expect(tokenHubSave.data.recipientLabel).toBe('腾讯云 TokenHub API');
        expect(tokenHubSave.data.model).toBe('hy4');
      }

      const qianfanSave = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        model: 'ernie-4.5-turbo-vl',
        concurrency: 2,
        apiKey: 'qianfan-test-key',
        runConnectionTest: false
      });
      expect(qianfanSave.ok).toBe(true);
      if (qianfanSave.ok) {
        expect(qianfanSave.data.recipientLabel).toBe('百度千帆 API');
        expect(qianfanSave.data.model).toBe('ernie-4.5-turbo-vl');
      }

      svc.store.jobs.setSetting('ai_connection_v4', {
        configured: true,
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.8-flash',
        assessModel: null,
        reviewModel: null,
        concurrency: 4,
        recipientLabel: 'Google Gemini API',
        lastTestOk: true,
        lastTestMessage: 'ok',
        lastTestLatencyMs: 20
      });
      const legacyView = svc.getAiSettings();
      expect(legacyView.ok).toBe(true);
      if (legacyView.ok) {
        expect(legacyView.data.cliExecutablePath).toBeNull();
      }
    } finally {
      svc.shutdown();
    }
  });

  it('延迟返回的异步 cliDetector 不阻塞同步 bootstrap/getAiSettings，forceCliRefresh 复用在飞探测、绕过 30s 缓存，且自动发现可执行文件变更强制重签知情同意', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-svc-async-cli-'));
    tempDirs.push(dir);
    type CliList = Array<{
      id: 'codex' | 'antigravity';
      label: string;
      installed: boolean;
      executablePath: string | null;
      version: string | null;
      diagnostic: string | null;
    }>;
    let resolveFirstDetect!: (list: CliList) => void;
    let detectCount = 0;
    let nextDetectedCodexPath = '/usr/local/bin/codex';
    let nextDetectedCodexVersion = '0.160.1';

    const svc = new V4AppService({
      workspaceDir: join(dir, 'workspace'),
      secretsDir: join(dir, 'secrets'),
      safeStorage: null,
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: cfg.concurrency,
        async checkConnection() {
          return { ok: true, latencyMs: 5, recipient: cfg.recipient, modelId: cfg.model || 'default', message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          return { data: req.schema.parse({}), modelId: cfg.model || 'default', latencyMs: 5, httpCallsMade: 1 };
        }
      }),
      cliDetector: () => {
        detectCount += 1;
        if (detectCount === 1) {
          return new Promise<CliList>((resolve) => {
            resolveFirstDetect = resolve;
          });
        }
        return Promise.resolve([
          {
            id: 'codex',
            label: 'Codex CLI',
            installed: true,
            executablePath: nextDetectedCodexPath,
            version: nextDetectedCodexVersion,
            diagnostic: null
          },
          {
            id: 'antigravity',
            label: 'Antigravity CLI',
            installed: true,
            executablePath: '/usr/local/bin/agy',
            version: '1.2.0',
            diagnostic: null
          }
        ]);
      }
    });

    try {
      // 1. 首次探测尚未返回时，同步 bootstrap/getAiSettings 立即返回默认 9 项（installed: false）
      const boot = svc.bootstrap('darwin', '0.1.0');
      expect(boot.ok).toBe(true);
      if (boot.ok) {
        expect(boot.data.aiSettings.detectedClis).toHaveLength(9);
        expect(boot.data.aiSettings.detectedClis?.every((c) => !c.installed)).toBe(true);
      }

      // 2. 在飞探测期间调用 getAiSettingsAsync({ forceCliRefresh: true }) 复用进行中探测（不重复触发）
      const asyncPending = svc.getAiSettingsAsync({ forceCliRefresh: true });
      expect(detectCount).toBe(1);
      resolveFirstDetect([
        {
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: nextDetectedCodexPath,
          version: nextDetectedCodexVersion,
          diagnostic: null
        },
        {
          id: 'antigravity',
          label: 'Antigravity CLI',
          installed: true,
          executablePath: '/usr/local/bin/agy',
          version: '1.2.0',
          diagnostic: null
        }
      ]);

      const asyncRes = await asyncPending;
      expect(asyncRes.ok).toBe(true);
      if (asyncRes.ok) {
        expect(asyncRes.data.detectedClis).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 'codex', installed: true, version: '0.160.1' }),
            expect.objectContaining({ id: 'antigravity', installed: true, version: '1.2.0' })
          ])
        );
      }

      // 3. 30s TTL 内普通调用命中缓存；forceCliRefresh: true 强制绕过 30s 缓存重新探测
      const cachedRes = await svc.getAiSettingsAsync();
      expect(cachedRes.ok).toBe(true);
      expect(detectCount).toBe(1);

      // 4. 未手填 cliExecutablePath 保存 cli://codex，自动探测路径 /usr/local/bin/codex 纳入知情同意键（含 |bin= 摘要且无明文路径）
      const saveAutoCli = await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: '',
        concurrency: 2,
        runConnectionTest: false
      });
      expect(saveAutoCli.ok).toBe(true);
      const firstConsentNeed = svc.processAll({});
      expect(firstConsentNeed.ok).toBe(false);
      if (firstConsentNeed.ok) return;
      expect(firstConsentNeed.error.code).toBe('CONSENT_REQUIRED');
      expect(firstConsentNeed.error.endpointKey).toMatch(/^v4:cli_agent:cli:\/\/codex\|bin=[0-9a-f]{16}$/);
      expect(firstConsentNeed.error.endpointKey).not.toContain('/usr/local/bin/codex');

      const autoAccepted = svc.processAll({
        consentAcceptedRecipient: firstConsentNeed.error.recipientLabel,
        consentAcceptedEndpointKey: firstConsentNeed.error.endpointKey
      });
      expect(autoAccepted.ok).toBe(true);
      await svc.waitForIdle();

      // 未变化时再次触发不打断用户
      expect(svc.processAll({}).ok).toBe(true);
      await svc.waitForIdle();

      // 5. 底层自动发现的 codex 路径变更后，forceCliRefresh: true 绕过 30s 缓存并触发重新签署 CONSENT_REQUIRED
      nextDetectedCodexPath = '/opt/homebrew/bin/codex';
      nextDetectedCodexVersion = '0.161.0';
      const forcedRes = await svc.getAiSettingsAsync({ forceCliRefresh: true });
      expect(forcedRes.ok).toBe(true);
      expect(detectCount).toBeGreaterThanOrEqual(2);
      if (forcedRes.ok) {
        expect(forcedRes.data.detectedClis).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 'codex', executablePath: '/opt/homebrew/bin/codex', version: '0.161.0' })
          ])
        );
      }

      const reconsentAfterAutoPathChange = svc.processAll({});
      expect(reconsentAfterAutoPathChange.ok).toBe(false);
      if (!reconsentAfterAutoPathChange.ok) {
        expect(reconsentAfterAutoPathChange.error.code).toBe('CONSENT_REQUIRED');
        expect(reconsentAfterAutoPathChange.error.endpointKey).toMatch(/^v4:cli_agent:cli:\/\/codex\|bin=[0-9a-f]{16}$/);
        expect(reconsentAfterAutoPathChange.error.endpointKey).not.toBe(firstConsentNeed.error.endpointKey);
      }
    } finally {
      svc.shutdown();
    }
  });

  it('reconcileMemberSemanticMerges 遵守知情同意门禁、按指标签名去重归并并刷新成员趋势', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-svc-semantic-merge-'));
    tempDirs.push(dir);
    const emitted: Array<{ event: string; payload: unknown }> = [];
    let normalizeCalls = 0;

    const svc = new V4AppService({
      workspaceDir: join(dir, 'workspace'),
      secretsDir: join(dir, 'secrets'),
      safeStorage: null,
      onEvent: (event, payload) => emitted.push({ event, payload }),
      clientFactory: () => ({
        channelKey: 'mock',
        recipient: 'Mock Gateway',
        modelId: 'mock-m',
        defaultConcurrency: 2,
        async checkConnection() {
          return { ok: true, latencyMs: 5, recipient: 'Mock Gateway', modelId: 'mock-m', message: 'ok' };
        },
        async generateStructured<T>(req: StructuredRequest<T>) {
          if (req.purpose === 'normalize') {
            normalizeCalls += 1;
            const items = req.userPrompt
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line.startsWith('{'))
              .map((line) => JSON.parse(line) as { key: string });
            return {
              data: req.schema.parse({
                merges: [
                  {
                    displayName: '葡萄糖',
                    targetUnit: 'mmol/l',
                    sourceKeys: items.map((i) => i.key),
                    mergeKind: 'empty_unit',
                    confidence: 'high',
                    reason: '同成员同量级葡萄糖缺单位记录归并'
                  }
                ]
              }),
              modelId: 'mock-m',
              latencyMs: 5,
              httpCallsMade: 1
            };
          }
          throw new Error(`unexpected purpose: ${req.purpose}`);
        }
      })
    });

    try {
      const mRes = svc.saveMember({ displayName: '测试成员丁', relation: '家人' });
      expect(mRes.ok).toBe(true);
      if (!mRes.ok) return;
      const memberId = mRes.data.id;

      const docPath1 = join(dir, 'lab1.pdf');
      const docPath2 = join(dir, 'lab2.pdf');
      writeFileSync(docPath1, '%PDF-1.4 doc1');
      writeFileSync(docPath2, '%PDF-1.4 doc2');
      const d1 = svc.store.documents.ingestDocument({ memberId, filePath: docPath1, displayName: 'lab1.pdf' }).document;
      const d2 = svc.store.documents.ingestDocument({ memberId, filePath: docPath2, displayName: 'lab2.pdf' }).document;

      const commitOne = (documentId: string, rawName: string, unit: string | null, val: number, examDate: string) => {
        svc.store.documents.commitExtractionResult({
          documentId,
          expectedMemberId: memberId,
          result: {
            documentId,
            pageCount: 1,
            preparationWarnings: [],
            isMedicalDocument: true,
            nonMedicalReason: null,
            documentMeta: {
              docType: 'lab',
              title: '化验单',
              organization: '测试医院',
              department: null,
              examDate,
              reportDate: null,
              patientName: '测试成员丁',
              patientGender: null,
              patientAge: null
            },
            labResults: [{
              rawName,
              valueText: String(val),
              numericValue: val,
              comparator: 'eq',
              unit,
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'normal',
              examDate,
              specimen: '血清',
              method: null,
              pageNumber: 1,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }],
            clinicalFindings: [],
            identityResolution: {
              status: 'matched',
              reportedName: '测试成员丁',
              reportedNames: ['测试成员丁'],
              matchedMemberId: memberId,
              reason: null
            },
            needsAttentionCount: 0,
            callsMade: 1,
            chunksCompleted: 1
          }
        });
      };

      commitOne(d1.id, '葡萄糖', 'mmol/L', 4.9, '2025-04-10');
      commitOne(d2.id, '葡萄糖(Glu)', null, 5.2, '2026-01-26');

      const saveRes = await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-123',
        model: 'gpt-4o-mini',
        concurrency: 2,
        runConnectionTest: true
      });
      expect(saveRes.ok).toBe(true);

      // 未确认知情同意前绝不调用大模型
      expect(await svc.reconcileMemberSemanticMerges(memberId)).toBe(false);
      expect(normalizeCalls).toBe(0);

      // 确认知情同意后触发语义归并
      const consentNeed = svc.processAll({});
      expect(consentNeed.ok).toBe(false);
      if (consentNeed.ok) return;
      expect(consentNeed.error.code).toBe('CONSENT_REQUIRED');
      const consented = svc.processAll({
        consentAcceptedRecipient: consentNeed.error.recipientLabel,
        consentAcceptedEndpointKey: consentNeed.error.endpointKey
      });
      expect(consented.ok).toBe(true);
      await svc.waitForIdle();

      expect(await svc.reconcileMemberSemanticMerges(memberId)).toBe(true);
      expect(normalizeCalls).toBe(1);
      expect(emitted.some((e) => e.event === 'documentUpdated' && (e.payload as { documentId?: string }).documentId === 'semantic-lab-merge')).toBe(true);

      // 再次调用指纹命中直接跳过
      expect(await svc.reconcileMemberSemanticMerges(memberId)).toBe(false);
      expect(normalizeCalls).toBe(1);

      const overview = svc.getMemberOverview(memberId);
      expect(overview.ok).toBe(true);
      if (!overview.ok) return;
      expect(overview.data.labTrends).toHaveLength(1);
      expect(overview.data.labTrends[0]!.displayName).toBe('葡萄糖');
      expect(overview.data.labTrends[0]!.unit).toBe('mmol/l');
      expect(overview.data.labTrends[0]!.points.map((p) => `${p.date}:${p.valueText}`)).toEqual([
        '2025-04-10:4.9',
        '2026-01-26:5.2'
      ]);
    } finally {
      svc.shutdown();
    }
  });

  it('健康 AI 对话遵守知情同意门禁、支持发图与流式推送、红线过滤、纯文本拒图以及多成员会话严格隔离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-'));
    tempDirs.push(dir);
    const sampleImgPath = join(dir, 'med-box.png');
    const sampleImgBytes = makePngBytes('Med Box');
    writeFileSync(sampleImgPath, sampleImgBytes);
    const sampleImgDataUrl = `data:image/png;base64,${sampleImgBytes.toString('base64')}`;

    const capturedSystemPrompts: string[] = [];
    const capturedExtractPrompts: string[] = [];
    const emitted: Array<{ event: string; payload: unknown }> = [];
    let abortObserved = false;

    const svc = new V4AppService({
      workspaceDir: join(dir, 'ws'),
      secretsDir: join(dir, 'sec'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      onEvent: (event, payload) => emitted.push({ event, payload }),
      clientFactory: () => ({
        channelKey: 'mock:chat',
        recipient: 'Mock AI',
        defaultConcurrency: 2,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock AI', modelId: 'gpt-4o', message: 'ok' }),
        generateStructured: async <T>(req: StructuredRequest<T>) => {
          if (req.purpose === 'chat_note') {
            capturedExtractPrompts.push(req.userPrompt);
            return {
              data: req.schema.parse({
                items: [
                  {
                    kind: '症状与习惯',
                    effectiveDate: '2026-03-19',
                    content: '近期偶发头晕并咨询退烧药使用注意事项',
                    sourceMessageId: 'U1',
                    sourceQuote: '头晕'
                  }
                ],
                reasonIfEmpty: null
              }),
              modelId: 'gpt-4o',
              latencyMs: 8,
              httpCallsMade: 1
            };
          }
          throw new Error(`unexpected structured: ${req.purpose}`);
        },
        async streamChat(req: ChatStreamRequest) {
          capturedSystemPrompts.push(req.systemPrompt);
          if (req.messages.some((m) => m.content.includes('慢速'))) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 500);
              req.signal?.addEventListener('abort', () => {
                clearTimeout(t);
                abortObserved = true;
                resolve();
              }, { once: true });
            });
            req.onDelta?.('部分回答');
            return { text: '部分回答', modelId: 'gpt-4o', latencyMs: 10, httpCallsMade: 1 };
          }
          const delta1 = '结合您的检查档案[D1#p1]，血压近期基本稳定。\n';
          const delta2 = '建议服用阿托伐他汀 20mg 每晚一片。\n';
          const delta3 = '今天饮食宜清淡少盐，如有胸闷加重请及时就医[D1#p1]。';
          req.onDelta?.(delta1);
          req.onDelta?.(delta2);
          req.onDelta?.(delta3);
          return { text: `${delta1}${delta2}${delta3}`, modelId: 'gpt-4o', latencyMs: 15, httpCallsMade: 1 };
        }
      })
    });

    try {
      const m1 = svc.saveMember({ displayName: '测试成员甲', relation: '本人' });
      const m2 = svc.saveMember({ displayName: '测试成员乙', relation: '配偶' });
      expect(m1.ok && m2.ok).toBe(true);
      if (!m1.ok || !m2.ok) return;

      const docPath = join(dir, 'm1-checkup.pdf');
      writeFileSync(docPath, '%PDF-1.4 m1');
      const d1 = svc.store.documents.ingestDocument({ memberId: m1.data.id, filePath: docPath, displayName: 'm1-checkup.pdf' }).document;
      svc.store.documents.commitExtractionResult({
        documentId: d1.id,
        expectedMemberId: m1.data.id,
        result: {
          documentId: d1.id,
          pageCount: 2,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'checkup',
            title: '2026 年度体检',
            organization: '示例医院',
            department: null,
            examDate: '2026-03-18',
            reportDate: null,
            patientName: '测试成员甲',
            patientGender: '男',
            patientAge: '40'
          },
          labResults: [{
            rawName: '低密度脂蛋白胆固醇',
            valueText: '4.1',
            numericValue: 4.1,
            comparator: 'eq',
            unit: 'mmol/L',
            refLow: null,
            refHigh: 3.4,
            refText: '<3.4',
            abnormalFlag: 'high',
            examDate: '2026-03-18',
            specimen: '血清',
            method: null,
            pageNumber: 1,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '测试成员甲',
            reportedNames: ['测试成员甲'],
            matchedMemberId: m1.data.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-chat-test',
        model: 'gpt-4o',
        concurrency: 2,
        runConnectionTest: true
      });

      // 1. 未确认知情同意前直接拦截并返回 CONSENT_REQUIRED (带 scope = 'chat')
      const blocked = await svc.sendChatMessage({ memberId: m1.data.id, text: '测试成员甲最近能吃什么' });
      expect(blocked.ok).toBe(false);
      if (blocked.ok) return;
      expect(blocked.error.code).toBe('CONSENT_REQUIRED');
      expect(blocked.error.consentScope).toBe('chat');

      // 拒绝渲染层直传任意 file_path
      const legacyFilePathRejected = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '旧式文件路径应被契约拒绝',
        attachments: [{ kind: 'file_path', path: sampleImgPath }]
      });
      expect(legacyFilePathRejected.ok).toBe(false);
      if (!legacyFilePathRejected.ok) {
        expect(legacyFilePathRejected.error.code).toBe('INVALID_INPUT');
      }

      // 在 m1 名下插入一个未就绪(queued)文档和一个未认领(needs_member)文档，验证它们绝不会进入 AI 对话上下文
      const queuedDocPath = join(dir, 'm1-queued.pdf');
      writeFileSync(queuedDocPath, '%PDF-1.4 queued');
      svc.store.documents.ingestDocument({ memberId: m1.data.id, filePath: queuedDocPath, displayName: '待处理密件_NOT_IN_CHAT.pdf' });

      // 2. 带同意凭证 + data_url 图片发送成功，Canvas 清洗去 EXIF 并流式完成与按需读取原图
      const sent = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '测试成员甲今天头晕，能看下药盒吗？',
        attachments: [{ kind: 'data_url', dataUrl: sampleImgDataUrl, displayName: 'med-box.png' }],
        consentAcceptedRecipient: blocked.error.recipientLabel,
        consentAcceptedEndpointKey: blocked.error.endpointKey
      });
      expect(sent.ok).toBe(true);
      if (!sent.ok) return;

      await svc.waitForChatIdle();
      const threadDetail = await svc.getChatThread({ memberId: m1.data.id, threadId: sent.data.thread.id });
      expect(threadDetail.ok).toBe(true);
      if (!threadDetail.ok) return;
      expect(threadDetail.data.messages).toHaveLength(2);
      const userMsg = threadDetail.data.messages[0]!;
      const assistantMsg = threadDetail.data.messages[1]!;
      expect(userMsg.attachments[0]?.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
      const fullAtt = await svc.getChatAttachment({
        memberId: m1.data.id,
        threadId: sent.data.thread.id,
        attachmentId: userMsg.attachments[0]!.id
      });
      expect(fullAtt.ok).toBe(true);
      if (fullAtt.ok) {
        expect(fullAtt.data.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
      }
      expect(assistantMsg.status).toBe('completed');
      expect(assistantMsg.safetyFlagged).toBe(true);
      expect(assistantMsg.content).not.toContain('阿托伐他汀 20mg');
      expect(assistantMsg.citations.map((c) => c.ref)).toEqual(['D1#p1']);
      expect(capturedSystemPrompts[0]).not.toContain('测试成员甲');
      expect(capturedSystemPrompts[0]).not.toContain('待处理密件_NOT_IN_CHAT');
      expect(capturedSystemPrompts[0]).toContain('低密度脂蛋白胆固醇');

      // 3. 成员间会严格隔离：禁止跨成员读写/删除/取图/中止 m1 的 threadId
      const crossMemberBlocked = await svc.sendChatMessage({
        memberId: m2.data.id,
        threadId: sent.data.thread.id,
        text: '跨成员尝试'
      });
      expect(crossMemberBlocked.ok).toBe(false);
      if (!crossMemberBlocked.ok) {
        expect(crossMemberBlocked.error.code).toBe('THREAD_NOT_FOUND');
      }
      const crossGetThread = await svc.getChatThread({ memberId: m2.data.id, threadId: sent.data.thread.id });
      expect(crossGetThread.ok).toBe(false);
      const crossGetAtt = await svc.getChatAttachment({
        memberId: m2.data.id,
        threadId: sent.data.thread.id,
        attachmentId: userMsg.attachments[0]!.id
      });
      expect(crossGetAtt.ok).toBe(false);
      const crossDelThread = svc.deleteChatThread({ memberId: m2.data.id, threadId: sent.data.thread.id });
      expect(crossDelThread.ok && crossDelThread.data.deleted).toBe(false);

      // 4. 成员乙独立多会话创建与停止流式生成
      const slowSent = await svc.sendChatMessage({ memberId: m2.data.id, text: '慢速流式测试' });
      expect(slowSent.ok).toBe(true);
      if (slowSent.ok) {
        const abortRes = svc.abortChatStream({ memberId: m2.data.id, threadId: slowSent.data.thread.id });
        expect(abortRes.ok && abortRes.data.aborted).toBe(true);
        await svc.waitForChatIdle();
        expect(abortObserved).toBe(true);
        const m2Detail = await svc.getChatThread({ memberId: m2.data.id, threadId: slowSent.data.thread.id });
        expect(m2Detail.ok && m2Detail.data.messages[1]?.status).toBe('aborted');
      }

      // 5. 纯文本模型（deepseek-chat）在带图发送前直接拦截
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds-text',
        model: 'deepseek-chat',
        concurrency: 2,
        runConnectionTest: true
      });
      const consent2 = await svc.sendChatMessage({ memberId: m1.data.id, text: '同意切换端点' });
      expect(consent2.ok).toBe(false);
      if (!consent2.ok && consent2.error.code === 'CONSENT_REQUIRED') {
        const rejectedImg = await svc.sendChatMessage({
          memberId: m1.data.id,
          text: '带图问纯文本模型',
          attachments: [{ kind: 'data_url', dataUrl: sampleImgDataUrl, displayName: 'med-box.png' }],
          consentAcceptedRecipient: consent2.error.recipientLabel,
          consentAcceptedEndpointKey: consent2.error.endpointKey
        });
        expect(rejectedImg.ok).toBe(false);
        if (!rejectedImg.ok) {
          expect(rejectedImg.error.code).toBe('CHAT_VISION_UNSUPPORTED');
        }
      }
      // 6. 从整段对话提炼个人近期状态与情况：遵循跨成员隔离、独立 chat_extract 知情同意与附件名脱敏
      const emptyThread = svc.createChatThread({ memberId: m1.data.id, title: '空会话' });
      expect(emptyThread.ok).toBe(true);
      if (emptyThread.ok) {
        const emptyExtract = await svc.extractChatNotes({
          memberId: m1.data.id,
          threadId: emptyThread.data.id
        });
        expect(emptyExtract.ok).toBe(true);
        if (emptyExtract.ok) {
          expect(emptyExtract.data.items).toEqual([]);
        }
      }

      const crossExtract = await svc.extractChatNotes({
        memberId: m2.data.id,
        threadId: sent.data.thread.id
      });
      expect(crossExtract.ok).toBe(false);
      if (!crossExtract.ok) {
        expect(crossExtract.error.code).toBe('THREAD_NOT_FOUND');
      }

      // 切换到纯文本模型后，extractChatNotes 需先获取独立 chat_extract 知情同意，再正常提炼且仅输出中性图片数量
      const extractConsentReq = await svc.extractChatNotes({
        memberId: m1.data.id,
        threadId: sent.data.thread.id
      });
      expect(extractConsentReq.ok).toBe(false);
      if (!extractConsentReq.ok) {
        expect(extractConsentReq.error.code).toBe('CONSENT_REQUIRED');
        expect(extractConsentReq.error.consentScope).toBe('chat_extract');
        const extracted = await svc.extractChatNotes({
          memberId: m1.data.id,
          threadId: sent.data.thread.id,
          consentAcceptedRecipient: extractConsentReq.error.recipientLabel,
          consentAcceptedEndpointKey: extractConsentReq.error.endpointKey
        });
        expect(extracted.ok).toBe(true);
        if (extracted.ok) {
          expect(extracted.data.items).toEqual([{
            kind: '症状与习惯',
            effectiveDate: '2026-03-19',
            content: '近期偶发头晕并咨询退烧药使用注意事项',
            sourceMessageId: 'U1',
            evidenceQuote: '头晕'
          }]);
          expect(capturedExtractPrompts[0]).not.toContain('测试成员甲');
          expect(capturedExtractPrompts[0]).not.toContain('med-box.png');
          expect(capturedExtractPrompts[0]).toContain('附带 1 张图片');
        }
      }

      // 7. 单次聊天附带图片上限为 10 张：prepareChatImagePreviews 截断至 10 张，sendChatMessage 拒绝 11 张
      const previewRes = await svc.prepareChatImagePreviews(Array.from({ length: 11 }, () => sampleImgPath));
      expect(previewRes.ok).toBe(true);
      if (previewRes.ok) {
        expect(previewRes.data).toHaveLength(10);
      }
      expect(v4ChatSendMessageInputSchema.safeParse({
        memberId: m1.data.id,
        text: '10 张图片边界测试',
        attachments: Array.from({ length: 10 }, (_, idx) => ({
          kind: 'data_url' as const,
          dataUrl: sampleImgDataUrl,
          displayName: `img-${idx}.png`
        }))
      }).success).toBe(true);
      const elevenRejected = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '超过 10 张应拦截',
        attachments: Array.from({ length: 11 }, () => ({ kind: 'data_url' as const, dataUrl: sampleImgDataUrl }))
      });
      expect(elevenRejected.ok).toBe(false);
      if (!elevenRejected.ok) {
        expect(elevenRejected.error.code).toBe('INVALID_INPUT');
      }

      // 8. 归档成员时中止正在进行中的流式对话，并严格拒绝后续列/读/删/取图/中止请求
      const consentedM2 = await svc.sendChatMessage({
        memberId: m2.data.id,
        text: '慢速流式归档测试'
      });
      expect(consentedM2.ok).toBe(true);
      if (consentedM2.ok) {
        const archived = svc.archiveMember(m2.data.id);
        expect(archived.ok).toBe(true);
        await svc.waitForChatIdle();
        expect(svc.store.chat.getMessage(consentedM2.data.assistantMessage.id)?.status).toBe('aborted');
        expect(svc.listChatThreads(m2.data.id)).toMatchObject({ ok: false, error: { code: 'MEMBER_ARCHIVED' } });
        expect(await svc.getChatThread({ memberId: m2.data.id, threadId: consentedM2.data.thread.id })).toMatchObject({
          ok: false,
          error: { code: 'MEMBER_ARCHIVED' }
        });
        expect(svc.deleteChatThread({ memberId: m2.data.id, threadId: consentedM2.data.thread.id })).toMatchObject({
          ok: false,
          error: { code: 'MEMBER_ARCHIVED' }
        });
        expect(svc.abortChatStream({ memberId: m2.data.id, threadId: consentedM2.data.thread.id })).toMatchObject({
          ok: false,
          error: { code: 'MEMBER_ARCHIVED' }
        });
        expect(await svc.getChatAttachment({
          memberId: m2.data.id,
          threadId: consentedM2.data.thread.id,
          attachmentId: 'any'
        })).toMatchObject({ ok: false, error: { code: 'MEMBER_ARCHIVED' } });
      }

      expect(emitted.some((e) => e.event === 'chatStreamEvent')).toBe(true);
    } finally {
      svc.shutdown();
    }
  });

  it('回归：终态门控不泄未放行尾句、声明 JPEG 实为 PNG 拒收、needs_member/过期快照隔离、原件成员核验与 CLI 纯文本拒图', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-r2-'));
    tempDirs.push(dir);
    const pngBytes = makePngBytes('Disguised PNG');
    const pngAsJpegDataUrl = `data:image/jpeg;base64,${pngBytes.toString('base64')}`;
    const validPngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
    const prompts: string[] = [];

    const svc = new V4AppService({
      workspaceDir: join(dir, 'ws'),
      secretsDir: join(dir, 'sec'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      clientFactory: () => ({
        channelKey: 'mock:r2',
        recipient: 'Mock R2',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock R2', modelId: 'gpt-4o', message: 'ok' }),
        generateStructured: async () => {
          throw new Error('unused');
        },
        async streamChat(req: ChatStreamRequest) {
          prompts.push(req.systemPrompt);
          req.onDelta?.('第一句安全提示。');
          req.onDelta?.('尚未放行的危险尾巴直接服用阿托伐他汀 20mg');
          throw new ModelErrorFallback('upstream boom');
        }
      })
    });

    try {
      const m1 = svc.saveMember({ displayName: '成员一', relation: '本人' });
      const m2 = svc.saveMember({ displayName: '成员二', relation: '配偶' });
      if (!m1.ok || !m2.ok) return;

      // 放入 needs_member 文档与 m2 的文档（验证隔离与 getPagePreview 越权校验）
      const unownedPath = join(dir, 'needs-member.pdf');
      writeFileSync(unownedPath, '%PDF-1.4 unowned');
      svc.store.documents.ingestDocument({ memberId: null, filePath: unownedPath, displayName: '未认领秘密报告.pdf' });

      const m2DocPath = join(dir, 'm2.pdf');
      writeFileSync(m2DocPath, '%PDF-1.4 m2');
      const m2Doc = svc.store.documents.ingestDocument({ memberId: m2.data.id, filePath: m2DocPath, displayName: 'm2-doc.pdf' }).document;
      const previewWrongMember = await svc.getPagePreview(m2Doc.id, 1, m1.data.id);
      expect(previewWrongMember).toMatchObject({ ok: false, error: { code: 'DOC_NOT_FOUND' } });

      // 为 m1 发布一份快照后新增笔记，使该快照变为 isOutdated: true，验证过期快照绝不进入聊天上下文
      const outdatedDraft = MemberAssessmentDraftV4Schema.parse({
        overview: { headline: '过期旧解读绝不进聊天', summary: '过期总结内容', limitations: [] },
        systems: [],
        crossSystemInsights: [],
        actions: []
      });
      svc.store.assessments.publishSnapshot({
        memberId: m1.data.id,
        basedOnDataVersion: svc.store.members.getMember(m1.data.id)!.dataVersion,
        reviewStatus: 'verified_passed',
        modelId: 'gpt-4o',
        callsMade: 1,
        safetyRemovedCount: 0,
        draft: outdatedDraft
      });
      svc.store.members.addNote({ memberId: m1.data.id, kind: '居家记录', content: '触发快照过期的新增备注' });
      expect(svc.store.assessments.getPublishedSnapshot(m1.data.id)?.isOutdated).toBe(true);

      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-r2',
        model: 'gpt-4o',
        concurrency: 1,
        runConnectionTest: true
      });
      const consent = await svc.sendChatMessage({ memberId: m1.data.id, text: '触发同意' });
      expect(consent.ok).toBe(false);
      if (consent.ok) return;

      // 1. 声明为 image/jpeg 但字节为 PNG 时必须拒绝
      const mismatchRes = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '测试格式伪装',
        attachments: [{ kind: 'data_url', dataUrl: pngAsJpegDataUrl, displayName: 'fake.jpg' }],
        consentAcceptedRecipient: consent.error.recipientLabel,
        consentAcceptedEndpointKey: consent.error.endpointKey
      });
      expect(mismatchRes).toMatchObject({ ok: false, error: { code: 'CHAT_IMAGE_INVALID' } });

      // 2. 流途中报错时，failed 终态绝不能包含未放行的尾巴（且 needs_member 文档未进入上下文）
      const failedTurn = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '流中途失败测试',
        consentAcceptedRecipient: consent.error.recipientLabel,
        consentAcceptedEndpointKey: consent.error.endpointKey
      });
      expect(failedTurn.ok).toBe(true);
      await svc.waitForChatIdle();
      if (failedTurn.ok) {
        const savedFailed = svc.store.chat.getMessage(failedTurn.data.assistantMessage.id);
        expect(savedFailed?.status).toBe('failed');
        expect(savedFailed?.content).not.toContain('阿托伐他汀');
        expect(savedFailed?.content).not.toContain('尚未放行');
      }
      expect(prompts[0]).not.toContain('未认领秘密报告');
      expect(prompts[0]).not.toContain('过期旧解读绝不进聊天');

      // 3. CLI 频道若填写已知纯文本模型，同样前置拒绝带图
      await svc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: 'deepseek-chat',
        concurrency: 1,
        runConnectionTest: false
      });
      const cliConsent = await svc.sendChatMessage({ memberId: m1.data.id, text: 'CLI 授权' });
      expect(cliConsent.ok).toBe(false);
      if (!cliConsent.ok && cliConsent.error.code === 'CONSENT_REQUIRED') {
        const cliTextOnlyImg = await svc.sendChatMessage({
          memberId: m1.data.id,
          text: 'CLI 纯文本拒图',
          attachments: [{ kind: 'data_url', dataUrl: validPngDataUrl, displayName: 'box.png' }],
          consentAcceptedRecipient: cliConsent.error.recipientLabel,
          consentAcceptedEndpointKey: cliConsent.error.endpointKey
        });
        expect(cliTextOnlyImg).toMatchObject({ ok: false, error: { code: 'CHAT_VISION_UNSUPPORTED' } });
      }
    } finally {
      svc.shutdown();
    }
  });

  it('Round-3 回归：失效文档历史结论隔离、冷启动 CLI 寻址锁定与旧附件写库失败保留原文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-r3-'));
    tempDirs.push(dir);
    const pngBytes = makePngBytes('Legacy Uncleaned');
    const capturedTurnMessages: Array<ChatStreamRequest['messages']> = [];
    const capturedExtractPrompts: string[] = [];
    const seenFactoryExecPaths: Array<string | null | undefined> = [];

    const svc = new V4AppService({
      workspaceDir: join(dir, 'ws'),
      secretsDir: join(dir, 'sec'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      clientFactory: (cfg) => {
        seenFactoryExecPaths.push(cfg.cliExecutablePath);
        return {
          channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
          recipient: cfg.recipient,
          defaultConcurrency: 1,
          checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-4o', message: 'ok' }),
          generateStructured: async <T>(req: StructuredRequest<T>) => {
            if (req.purpose === 'chat_note') {
              capturedExtractPrompts.push(req.userPrompt);
              return {
                data: req.schema.parse({ items: [], reasonIfEmpty: '无新增个人状态' }),
                modelId: 'gpt-4o',
                latencyMs: 5,
                httpCallsMade: 1
              };
            }
            throw new Error('unused');
          },
          async streamChat(req: ChatStreamRequest) {
            capturedTurnMessages.push([...req.messages]);
            const hasActiveDoc = req.systemPrompt.includes('可引用报告.pdf');
            return {
              text: hasActiveDoc ? '结合该报告结论显示空腹血糖 9.9[D1#p1][D1#p9]。' : '当前重新按有效档案解答。',
              modelId: cfg.model || 'gpt-4o',
              latencyMs: 5,
              httpCallsMade: 1
            };
          }
        };
      }
    });

    try {
      const m1 = svc.saveMember({ displayName: '成员丙', relation: '本人' });
      if (!m1.ok) return;

      const docPath = join(dir, 'valid-report.pdf');
      writeFileSync(docPath, '%PDF-1.4 valid');
      const doc = svc.store.documents.ingestDocument({
        memberId: m1.data.id,
        filePath: docPath,
        displayName: '可引用报告.pdf'
      }).document;
      svc.store.documents.commitExtractionResult({
        documentId: doc.id,
        expectedMemberId: m1.data.id,
        result: {
          documentId: doc.id,
          pageCount: 2,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'lab',
            title: '可引用报告.pdf',
            organization: null,
            department: null,
            examDate: '2026-03-01',
            reportDate: null,
            patientName: '成员丙',
            patientGender: null,
            patientAge: null
          },
          labResults: [],
          clinicalFindings: [],
          identityResolution: { status: 'matched', reportedName: '成员丙', reportedNames: ['成员丙'], matchedMemberId: m1.data.id, reason: '一致' },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-r3',
        model: 'gpt-4o',
        concurrency: 1,
        runConnectionTest: true
      });
      const consent = await svc.sendChatMessage({ memberId: m1.data.id, text: '看报告' });
      expect(consent.ok).toBe(false);
      if (consent.ok) return;

      const turn1 = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '先看这份报告',
        consentAcceptedRecipient: consent.error.recipientLabel,
        consentAcceptedEndpointKey: consent.error.endpointKey
      });
      expect(turn1.ok).toBe(true);
      await svc.waitForChatIdle();
      if (!turn1.ok) return;

      // 新回复中越界页码 [D1#p9] 在落库正文即已剥离
      const savedA1 = svc.store.chat.getMessage(turn1.data.assistantMessage.id)!;
      expect(savedA1.content).not.toContain('D1#p9');
      expect(savedA1.content).toContain('[D1#p1]');

      // 随后将该文档排除：下一轮历史中曾引用失效文档的旧结论整条隔离
      svc.setDocumentExcluded(doc.id, true);
      const turn2 = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: turn1.data.thread.id,
        text: '再帮我确认一下'
      });
      expect(turn2.ok).toBe(true);
      await svc.waitForChatIdle();
      const historyTurnForA1 = capturedTurnMessages[1]!.find((m) => m.role === 'assistant');
      expect(historyTurnForA1?.content).toContain('原结论已自动隔离');
      expect(historyTurnForA1?.content).not.toContain('9.9');

      // 在同一线程调用提炼个人记录，传给模型的上下文同样已隔离失效文档的助手旧结论
      const extractNeedConsent = await svc.extractChatNotes({
        memberId: m1.data.id,
        threadId: turn1.data.thread.id
      });
      if (!extractNeedConsent.ok && extractNeedConsent.error.code === 'CONSENT_REQUIRED') {
        const extractedRes = await svc.extractChatNotes({
          memberId: m1.data.id,
          threadId: turn1.data.thread.id,
          consentAcceptedRecipient: extractNeedConsent.error.recipientLabel,
          consentAcceptedEndpointKey: extractNeedConsent.error.endpointKey
        });
        expect(extractedRes.ok).toBe(true);
      }
      expect(capturedExtractPrompts).toHaveLength(1);
      expect(capturedExtractPrompts[0]).toContain('原结论已自动隔离');
      expect(capturedExtractPrompts[0]).not.toContain('9.9');

      // 构造历史未清洗旧附件（无 thumbRelPath），模拟 updateMessage 写库异常：必须保留原文件且不发送未清洗图
      const legacyRel = svc.store.vault.storeChatAttachmentBuffer(turn1.data.thread.id, pngBytes, '.png');
      const legacyAbs = svc.store.vault.resolveSafePath(legacyRel);
      const legacyUserMsg = svc.store.chat.appendMessage({
        threadId: turn1.data.thread.id,
        memberId: m1.data.id,
        role: 'user',
        content: '旧版未清图提问',
        status: 'completed',
        attachments: [{ id: 'att-legacy', displayName: 'old.png', mimeType: 'image/png', relPath: legacyRel }]
      });
      const origUpdate = svc.store.chat.updateMessage.bind(svc.store.chat);
      const spyUpdate = vi.spyOn(svc.store.chat, 'updateMessage').mockImplementation((msgId, patch) => {
        if (msgId === legacyUserMsg.id && patch.attachments) {
          throw new Error('simulated db error');
        }
        return origUpdate(msgId, patch);
      });
      const turn3 = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: turn1.data.thread.id,
        text: '结合上面旧图看看'
      });
      expect(turn3.ok).toBe(true);
      await svc.waitForChatIdle();
      spyUpdate.mockRestore();
      expect(existsSync(legacyAbs)).toBe(true);
      const sentUserMsgWithLegacyImg = capturedTurnMessages[2]!.find((m) => m.content === '旧版未清图提问');
      expect(sentUserMsgWithLegacyImg?.images).toBeUndefined();
    } finally {
      svc.shutdown();
    }

    // 冷启动未完成缓存填充时调用 cli://codex，resolveAuthorizedChatModel 必须等待异步探测绑定执行路径
    const coldSvc = new V4AppService({
      workspaceDir: join(dir, 'ws-cold'),
      secretsDir: join(dir, 'sec-cold'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return [{
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: '/opt/cold/bin/codex',
          version: '1.0.0',
          diagnostic: null
        }];
      },
      clientFactory: (cfg) => {
        seenFactoryExecPaths.push(cfg.cliExecutablePath);
        return {
          channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
          recipient: cfg.recipient,
          defaultConcurrency: 1,
          checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'codex', message: 'ok' }),
          generateStructured: async () => {
            throw new Error('unused');
          },
          async streamChat() {
            return { text: 'ok', modelId: 'codex', latencyMs: 1, httpCallsMade: 1 };
          }
        };
      }
    });
    try {
      const mc = coldSvc.saveMember({ displayName: '冷启动成员', relation: '本人' });
      if (!mc.ok) return;
      await coldSvc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: '',
        concurrency: 1,
        runConnectionTest: false
      });
      const coldConsent = await coldSvc.sendChatMessage({ memberId: mc.data.id, text: '冷启动询问' });
      expect(coldConsent.ok).toBe(false);
      if (coldConsent.ok) return;
      expect(coldConsent.error.endpointKey).toMatch(/^v4:cli_agent:cli:\/\/codex\|bin=[0-9a-f]{16}$/);
      const coldSend = await coldSvc.sendChatMessage({
        memberId: mc.data.id,
        text: '冷启动询问',
        consentAcceptedRecipient: coldConsent.error.recipientLabel,
        consentAcceptedEndpointKey: coldConsent.error.endpointKey
      });
      expect(coldSend.ok).toBe(true);
      await coldSvc.waitForChatIdle();
      expect(seenFactoryExecPaths[seenFactoryExecPaths.length - 1]).toBe('/opt/cold/bin/codex');
    } finally {
      coldSvc.shutdown();
    }
  });

  it('Round-5 回归：extractChatNotes 冷启动删会话/归档零外发、无文档时隔离旧 [D1] 结论，流式与终态拦截无主语诊断及加粗停药', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-r5-'));
    tempDirs.push(dir);
    const wsDir = join(dir, 'ws');
    const secDir = join(dir, 'sec');

    // 先由首个会话写入有效配置与 chat_extract / chat 知情同意（模拟重启前用户已授权）
    const initSvc = new V4AppService({
      workspaceDir: wsDir,
      secretsDir: secDir,
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => [{
        id: 'codex',
        label: 'Codex CLI',
        installed: true,
        executablePath: '/opt/r5/bin/codex',
        version: '1.0.0',
        diagnostic: null
      }],
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-5.4-mini', message: 'ok' }),
        generateStructured: async (req) => ({
          data: req.schema.parse({ items: [], reasonIfEmpty: null }),
          modelId: 'gpt-5.4-mini',
          latencyMs: 1,
          httpCallsMade: 1
        }),
        async streamChat() {
          return { text: 'ok', modelId: 'gpt-5.4-mini', latencyMs: 1, httpCallsMade: 1 };
        }
      })
    });
    const seeded = {
      memberDelId: '',
      memberArchId: '',
      memberZeroDocId: '',
      threadDelId: '',
      threadArchId: '',
      extractConsentRecipient: '',
      extractConsentKey: '',
      chatConsentRecipient: '',
      chatConsentKey: ''
    };
    try {
      const mDel = initSvc.saveMember({ displayName: '成员丁', relation: '本人' });
      const mArch = initSvc.saveMember({ displayName: '成员戊', relation: '配偶' });
      const mZeroDoc = initSvc.saveMember({ displayName: '成员己', relation: '父亲' });
      if (!mDel.ok || !mArch.ok || !mZeroDoc.ok) return;
      seeded.memberDelId = mDel.data.id;
      seeded.memberArchId = mArch.data.id;
      seeded.memberZeroDocId = mZeroDoc.data.id;

      await initSvc.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: 'gpt-5.4-mini',
        concurrency: 1,
        runConnectionTest: false
      });

      const thDel = initSvc.store.chat.commitChatTurnPair({
        memberId: seeded.memberDelId,
        newThreadTitle: '待删会话',
        user: { content: '昨天头晕了', attachments: [], redFlagDetected: false },
        assistant: { modelId: 'm', redFlagDetected: false }
      });
      const thArch = initSvc.store.chat.commitChatTurnPair({
        memberId: seeded.memberArchId,
        newThreadTitle: '待归档会话',
        user: { content: '昨晚睡眠差', attachments: [], redFlagDetected: false },
        assistant: { modelId: 'm', redFlagDetected: false }
      });
      seeded.threadDelId = thDel.thread.id;
      seeded.threadArchId = thArch.thread.id;

      const cExt = await initSvc.extractChatNotes({ memberId: seeded.memberDelId, threadId: seeded.threadDelId });
      expect(cExt.ok).toBe(false);
      if (cExt.ok) return;
      seeded.extractConsentRecipient = cExt.error.recipientLabel ?? '';
      seeded.extractConsentKey = cExt.error.endpointKey ?? '';

      const cChat = await initSvc.sendChatMessage({ memberId: seeded.memberZeroDocId, text: '同意授权检查' });
      expect(cChat.ok).toBe(false);
      if (cChat.ok) return;
      seeded.chatConsentRecipient = cChat.error.recipientLabel ?? '';
      seeded.chatConsentKey = cChat.error.endpointKey ?? '';

      await initSvc.extractChatNotes({
        memberId: seeded.memberDelId,
        threadId: seeded.threadDelId,
        consentAcceptedRecipient: seeded.extractConsentRecipient,
        consentAcceptedEndpointKey: seeded.extractConsentKey
      });
    } finally {
      initSvc.shutdown();
    }

    // 模拟重启冷启动（detectedClisUpdatedAt === 0）
    let releaseColdCli!: () => void;
    let extractModelCalls = 0;
    const seenExtractPrompts: string[] = [];
    const svc = new V4AppService({
      workspaceDir: wsDir,
      secretsDir: secDir,
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => {
        await new Promise<void>((resolve) => {
          releaseColdCli = resolve;
        });
        return [{
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: '/opt/r5/bin/codex',
          version: '1.0.0',
          diagnostic: null
        }];
      },
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-5.4-mini', message: 'ok' }),
        generateStructured: async (req) => {
          extractModelCalls += 1;
          seenExtractPrompts.push(req.userPrompt);
          return {
            data: req.schema.parse({ items: [], reasonIfEmpty: null }),
            modelId: 'gpt-5.4-mini',
            latencyMs: 1,
            httpCallsMade: 1
          };
        },
        async streamChat(req) {
          seenChatPrompts.push(req.messages.map((m) => m.content).join('\n'));
          if (req.messages.some((m) => m.role === 'user' && m.content.includes('触发失败半句'))) {
            req.onDelta?.('先输出一半的危险猜测，');
            throw new Error('响应未完成，请重试');
          }
          const text = req.messages.some((m) => m.content.includes('触发诊断'))
            ? '目前已确诊为糖尿病。建议先补水。'
            : '您不要继[D99]\u2060续服用降压药。日常注意低盐。';
          req.onDelta?.(text);
          return { text, modelId: 'gpt-5.4-mini', latencyMs: 1, httpCallsMade: 1 };
        }
      })
    });

    const seenChatPrompts: string[] = [];
    try {
      // 1. 等待冷启动 resolveAuthorizedChatModel 期间分别删除会话、归档成员，解除等待后必须直接拒绝且 0 次模型调用
      const pDel = svc.extractChatNotes({ memberId: seeded.memberDelId, threadId: seeded.threadDelId });
      const pArch = svc.extractChatNotes({ memberId: seeded.memberArchId, threadId: seeded.threadArchId });

      await new Promise((r) => setTimeout(r, 20));
      svc.deleteChatThread({ memberId: seeded.memberDelId, threadId: seeded.threadDelId });
      svc.archiveMember(seeded.memberArchId);
      releaseColdCli();

      const [resDel, resArch] = await Promise.all([pDel, pArch]);
      expect(resDel.ok).toBe(false);
      if (!resDel.ok) expect(resDel.error.code).toBe('THREAD_NOT_FOUND');
      expect(resArch.ok).toBe(false);
      if (!resArch.ok) expect(resArch.error.code).toBe('MEMBER_ARCHIVED');
      expect(extractModelCalls).toBe(0);

      // 2. 有效文档为 0 时，历史助手含 [D1] 但缺 documentId 的旧结论必须被隔离
      const thZero = svc.store.chat.createThread(seeded.memberZeroDocId, '无有效文档会话');
      svc.store.chat.appendMessage({
        threadId: thZero.id,
        memberId: seeded.memberZeroDocId,
        role: 'user',
        content: '最近吃得少',
        status: 'completed'
      });
      svc.store.chat.appendMessage({
        threadId: thZero.id,
        memberId: seeded.memberZeroDocId,
        role: 'assistant',
        content: '旧结论显示血糖 9.9[D1]。',
        citations: [],
        status: 'completed'
      });
      const extractZero = await svc.extractChatNotes({
        memberId: seeded.memberZeroDocId,
        threadId: thZero.id
      });
      expect(extractZero.ok).toBe(true);
      expect(seenExtractPrompts).toHaveLength(1);
      expect(seenExtractPrompts[0]).toContain('原结论已自动隔离');
      expect(seenExtractPrompts[0]).not.toContain('9.9');

      // 3. runChatStreamTask 拦截无主语诊断与含 U+2060/角标拆词停药；失败流不写半句进库且不进下一轮历史
      const s1 = await svc.sendChatMessage({
        memberId: seeded.memberZeroDocId,
        text: '触发诊断',
        consentAcceptedRecipient: seeded.chatConsentRecipient,
        consentAcceptedEndpointKey: seeded.chatConsentKey
      });
      await svc.waitForChatIdle();
      expect(s1.ok).toBe(true);
      if (s1.ok) {
        const msg1 = svc.store.chat.getMessage(s1.data.assistantMessage.id)!;
        expect(msg1.safetyFlagged).toBe(true);
        expect(msg1.content).not.toContain('糖尿病');
        expect(msg1.content).toContain('建议先补水');
      }

      const s2 = await svc.sendChatMessage({ memberId: seeded.memberZeroDocId, text: '问停药' });
      await svc.waitForChatIdle();
      expect(s2.ok).toBe(true);
      if (s2.ok) {
        const msg2 = svc.store.chat.getMessage(s2.data.assistantMessage.id)!;
        expect(msg2.safetyFlagged).toBe(true);
        expect(msg2.content).not.toContain('降压药');
        expect(msg2.content).toContain('日常注意低盐');
      }

      const sFail = await svc.sendChatMessage({
        memberId: seeded.memberZeroDocId,
        threadId: thZero.id,
        text: '触发失败半句'
      });
      await svc.waitForChatIdle();
      expect(sFail.ok).toBe(true);
      if (sFail.ok) {
        const failedMsg = svc.store.chat.getMessage(sFail.data.assistantMessage.id)!;
        expect(failedMsg.status).toBe('failed');
        expect(failedMsg.content).toBe('');
      }
      // 验证下一轮续聊历史不含 failed 半句且不含旧未映射 [D1] 结论
      const origStreamSpy = svc.store.chat.listMessages(thZero.id);
      expect(origStreamSpy.some((m) => m.status === 'failed' && m.content.includes('危险猜测'))).toBe(false);
      await svc.sendChatMessage({
        memberId: seeded.memberZeroDocId,
        threadId: thZero.id,
        text: '继续上一话题'
      });
      await svc.waitForChatIdle();
      const followUpPrompt = seenChatPrompts[seenChatPrompts.length - 1] ?? '';
      expect(followUpPrompt).not.toContain('危险猜测');
      expect(followUpPrompt).not.toContain('9.9');
      expect(followUpPrompt).toContain('原结论已自动隔离');
    } finally {
      svc.shutdown();
    }

    // 4. 冷启动 resolveAuthorizedChatModel 等待 cliDetector 期间调用 shutdown() 绝不抛 TypeError，安全返回 APP_SHUTDOWN
    let releaseShutdownCli!: () => void;
    let shutdownExtractCalls = 0;
    const svcShutdown = new V4AppService({
      workspaceDir: wsDir,
      secretsDir: secDir,
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => {
        await new Promise<void>((resolve) => {
          releaseShutdownCli = resolve;
        });
        return [{
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: '/opt/r5/bin/codex',
          version: '1.0.0',
          diagnostic: null
        }];
      },
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-5.4-mini', message: 'ok' }),
        generateStructured: async (req) => {
          shutdownExtractCalls += 1;
          seenChatPrompts.push(req.userPrompt);
          return { data: req.schema.parse({ items: [], reasonIfEmpty: null }), modelId: 'm', latencyMs: 1, httpCallsMade: 0 };
        },
        async streamChat() {
          return { text: 'ok', modelId: 'm', latencyMs: 1, httpCallsMade: 0 };
        }
      })
    });
    const thShutdown = svcShutdown.store.chat.createThread(seeded.memberZeroDocId, '关停竞态会话');
    svcShutdown.store.chat.appendMessage({
      threadId: thShutdown.id,
      memberId: seeded.memberZeroDocId,
      role: 'user',
      content: '睡眠良好',
      status: 'completed'
    });
    const pShutdown = svcShutdown.extractChatNotes({ memberId: seeded.memberZeroDocId, threadId: thShutdown.id });
    await new Promise((r) => setTimeout(r, 20));
    svcShutdown.shutdown();
    releaseShutdownCli();
    const resShutdown = await pShutdown;
    expect(resShutdown).toMatchObject({ ok: false, error: { code: 'APP_SHUTDOWN' } });
    expect(shutdownExtractCalls).toBe(0);

    // 5. sendChatMessage 在 resolveAuthorizedChatModel 返回前关闭服务，安全返回 APP_SHUTDOWN 且不抛 TypeError
    let releaseChatShutdownCli!: () => void;
    const svcChatShutdown = new V4AppService({
      workspaceDir: wsDir,
      secretsDir: secDir,
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => {
        await new Promise<void>((resolve) => {
          releaseChatShutdownCli = resolve;
        });
        return [{
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: '/opt/r5/bin/codex',
          version: '1.0.0',
          diagnostic: null
        }];
      },
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-5.4-mini', message: 'ok' }),
        generateStructured: async () => {
          throw new Error('unused');
        },
        async streamChat() {
          return { text: 'ok', modelId: 'm', latencyMs: 1, httpCallsMade: 0 };
        }
      })
    });
    const pChatShutdown = svcChatShutdown.sendChatMessage({
      memberId: seeded.memberZeroDocId,
      threadId: thShutdown.id,
      text: '关停续聊测试'
    });
    await new Promise((r) => setTimeout(r, 20));
    svcChatShutdown.shutdown();
    releaseChatShutdownCli();
    const resChatShutdown = await pChatShutdown;
    expect(resChatShutdown).toMatchObject({ ok: false, error: { code: 'APP_SHUTDOWN' } });

    // 6. runChatStreamTask 异步洗图期间排除文档后重算最新档案上下文，绝不将已排除文档或半角逗号停药放入对话/数据库
    const seenRefreshSystems: string[] = [];
    const svcRefresh = new V4AppService({
      workspaceDir: join(dir, 'ws-r8'),
      secretsDir: join(dir, 'sec-r8'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      cliDetector: async () => [{
        id: 'codex',
        label: 'Codex CLI',
        installed: true,
        executablePath: '/opt/r8/bin/codex',
        version: '1.0.0',
        diagnostic: null
      }],
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: 'gpt-5.4-mini', message: 'ok' }),
        generateStructured: async () => {
          throw new Error('unused');
        },
        async streamChat(req) {
          seenRefreshSystems.push(req.systemPrompt);
          const out = '切勿自行停药, 停用降压药。日常散步有益。';
          req.onDelta?.(out);
          return { text: out, modelId: 'gpt-5.4-mini', latencyMs: 1, httpCallsMade: 1 };
        }
      })
    });
    try {
      const mRef = svcRefresh.saveMember({ displayName: '成员庚', relation: '本人' });
      if (!mRef.ok) return;
      const pdfR8 = join(dir, 'r8.pdf');
      writeFileSync(pdfR8, '%PDF-1.4 r8');
      const docR8 = svcRefresh.store.documents.ingestDocument({
        memberId: mRef.data.id,
        filePath: pdfR8,
        displayName: '待中途排除报告.pdf'
      }).document;
      svcRefresh.store.documents.commitExtractionResult({
        documentId: docR8.id,
        expectedMemberId: mRef.data.id,
        result: {
          documentId: docR8.id,
          pageCount: 1,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'lab',
            title: '待中途排除化验单',
            organization: null,
            department: null,
            examDate: '2026-03-01',
            reportDate: null,
            patientName: '成员庚',
            patientGender: null,
            patientAge: null
          },
          labResults: [{
            rawName: '特殊标志指标R8',
            valueText: '8.88',
            numericValue: 8.88,
            comparator: null,
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            abnormalFlag: 'high',
            examDate: '2026-03-01',
            specimen: '血清',
            method: null,
            pageNumber: 1,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }],
          clinicalFindings: [],
          identityResolution: { status: 'matched', reportedName: '成员庚', reportedNames: ['成员庚'], matchedMemberId: mRef.data.id, reason: '一致' },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      const thRef = svcRefresh.store.chat.createThread(mRef.data.id, '洗图窗口会话');
      const legacyRelR8 = svcRefresh.store.vault.storeChatAttachmentBuffer(thRef.id, makePngBytes('r8-old'), '.png');
      svcRefresh.store.chat.appendMessage({
        threadId: thRef.id,
        memberId: mRef.data.id,
        role: 'user',
        content: '旧附图提问',
        status: 'completed',
        attachments: [{ id: 'att-r8', displayName: 'old.png', mimeType: 'image/png', relPath: legacyRelR8 }]
      });

      await svcRefresh.saveAndTestAiSettings({
        protocol: 'cli_agent',
        baseUrl: 'cli://codex',
        model: 'gpt-5.4-mini',
        concurrency: 1,
        runConnectionTest: false
      });
      const r8Consent = await svcRefresh.sendChatMessage({
        memberId: mRef.data.id,
        threadId: thRef.id,
        text: '测试窗口刷新'
      });
      expect(r8Consent.ok).toBe(false);
      if (r8Consent.ok) return;

      const origUpdateMsg = svcRefresh.store.chat.updateMessage.bind(svcRefresh.store.chat);
      vi.spyOn(svcRefresh.store.chat, 'updateMessage').mockImplementation((msgId, patch) => {
        if (patch.attachments) {
          svcRefresh.setDocumentExcluded(docR8.id, true);
        }
        return origUpdateMsg(msgId, patch);
      });

      const r8Send = await svcRefresh.sendChatMessage({
        memberId: mRef.data.id,
        threadId: thRef.id,
        text: '测试窗口刷新',
        consentAcceptedRecipient: r8Consent.error.recipientLabel,
        consentAcceptedEndpointKey: r8Consent.error.endpointKey
      });
      await svcRefresh.waitForChatIdle();
      expect(r8Send.ok).toBe(true);
      expect(seenRefreshSystems).toHaveLength(1);
      expect(seenRefreshSystems[0]).not.toContain('待中途排除化验单');
      expect(seenRefreshSystems[0]).not.toContain('8.88');
      if (r8Send.ok) {
        const finalR8 = svcRefresh.store.chat.getMessage(r8Send.data.assistantMessage.id)!;
        expect(finalR8.safetyFlagged).toBe(true);
        expect(finalR8.content).not.toContain('降压药');
        expect(finalR8.content).toContain('日常散步有益');
      }
    } finally {
      svcRefresh.shutdown();
    }
  });

  it('Round-9 回归：越界页码被剥离后仍隔离改归文档旧结论，且 12 张旧附件仅惰性解码实际入窗的 2 张（并发<=2）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-r9-'));
    tempDirs.push(dir);
    const pngBytes = makePngBytes('Round9 Legacy');
    const capturedSystems: string[] = [];
    const capturedHistoryByTurn: Array<ChatStreamRequest['messages']> = [];
    const capturedExtractPrompts: string[] = [];
    let modelImagesPerTurn: number[] = [];

    const svc = new V4AppService({
      workspaceDir: join(dir, 'ws'),
      secretsDir: join(dir, 'sec'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: cfg.model || 'gpt-4o', message: 'ok' }),
        generateStructured: async <T>(req: StructuredRequest<T>) => {
          if (req.purpose === 'chat_note') {
            capturedExtractPrompts.push(req.userPrompt);
            return {
              data: req.schema.parse({ items: [], reasonIfEmpty: '无新增个人状态' }),
              modelId: cfg.model || 'gpt-4o',
              latencyMs: 5,
              httpCallsMade: 1
            };
          }
          throw new Error('unused');
        },
        async streamChat(req: ChatStreamRequest) {
          capturedSystems.push(req.systemPrompt);
          capturedHistoryByTurn.push([...req.messages]);
          modelImagesPerTurn.push(req.messages.reduce((sum, m) => sum + (m.images?.length ?? 0), 0));
          const hasSecretMarker = req.systemPrompt.includes('R9SecretTag8842');
          const userPromptText = req.messages[req.messages.length - 1]?.content ?? '';
          const text = !hasSecretMarker
            ? '已按当前有效档案重新核对。'
            : (userPromptText.includes('作息')
              ? '近期饮食清淡、保持规律作息与复查节奏即可。'
              : '依据该单页报告 R9SecretTag8842 数值偏高[D1#p2]。');
          return {
            text,
            modelId: cfg.model || 'gpt-4o',
            latencyMs: 5,
            httpCallsMade: 1
          };
        }
      })
    });

    try {
      const m1 = svc.saveMember({ displayName: '成员辛', relation: '本人' });
      const m2 = svc.saveMember({ displayName: '成员壬', relation: '配偶' });
      if (!m1.ok || !m2.ok) return;

      const docPath = join(dir, 'r9-single-page.pdf');
      writeFileSync(docPath, '%PDF-1.4 single page');
      const doc = svc.store.documents.ingestDocument({
        memberId: m1.data.id,
        filePath: docPath,
        displayName: '单页复查单.pdf'
      }).document;
      svc.store.documents.commitExtractionResult({
        documentId: doc.id,
        expectedMemberId: m1.data.id,
        result: {
          documentId: doc.id,
          pageCount: 1,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'lab',
            title: '单页复查单 R9SecretTag8842',
            organization: null,
            department: null,
            examDate: '2026-04-01',
            reportDate: null,
            patientName: '成员辛',
            patientGender: null,
            patientAge: null
          },
          labResults: [{
            rawName: '谷丙转氨酶',
            valueText: '88',
            numericValue: 88,
            comparator: null,
            unit: 'U/L',
            refLow: 0,
            refHigh: 40,
            refText: '0-40',
            abnormalFlag: 'high',
            examDate: '2026-04-01',
            specimen: '血清',
            method: null,
            pageNumber: 1,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }],
          clinicalFindings: [],
          identityResolution: { status: 'matched', reportedName: '成员辛', reportedNames: ['成员辛'], matchedMemberId: m1.data.id, reason: '一致' },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o',
        apiKey: 'sk-r9-test',
        concurrency: 2,
        runConnectionTest: false
      });

      const needConsent = await svc.sendChatMessage({ memberId: m1.data.id, text: '先看这份单页报告' });
      expect(needConsent.ok).toBe(false);
      if (needConsent.ok) return;

      const t1 = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '先看这份单页报告',
        consentAcceptedRecipient: needConsent.error.recipientLabel,
        consentAcceptedEndpointKey: needConsent.error.endpointKey
      });
      expect(t1.ok).toBe(true);
      await svc.waitForChatIdle();
      if (!t1.ok) return;

      // 保存后越界页码 [D1#p2] 从展示正文与视图 citations 剥离，但内部持久化保留隐藏溯源
      const detail1 = await svc.getChatThread({ memberId: m1.data.id, threadId: t1.data.thread.id });
      expect(detail1.ok).toBe(true);
      if (detail1.ok) {
        const a1View = detail1.data.messages.find((m) => m.id === t1.data.assistantMessage.id)!;
        expect(a1View.content).not.toContain('[D1');
        expect(a1View.citations).toEqual([]);
      }

      // 仅对显式引用该报告（含越界 [D1#p2]）的回复隔离，未引用报告的常规生活回复应保留不被整档案误伤
      const tRestate = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: t1.data.thread.id,
        text: '结合日常作息有什么建议'
      });
      expect(tRestate.ok).toBe(true);
      await svc.waitForChatIdle();

      // 将单页报告改归成员乙（成员壬）后，含 [D1#p2] 的第 1 轮必须被隔离，未引用文档的常规回复保留
      const reassigned = svc.reassignDocument({ documentId: doc.id, newMemberId: m2.data.id });
      expect(reassigned.ok).toBe(true);

      const t2 = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: t1.data.thread.id,
        text: '继续结合之前结果分析'
      });
      expect(t2.ok).toBe(true);
      await svc.waitForChatIdle();
      expect(capturedSystems[2]).not.toContain('R9SecretTag8842');
      const postReassignAssistants = capturedHistoryByTurn[2]!.filter((m) => m.role === 'assistant');
      expect(postReassignAssistants).toHaveLength(2);
      expect(postReassignAssistants[0]?.content).toContain('原结论已自动隔离');
      expect(postReassignAssistants[0]?.content).not.toContain('R9SecretTag8842');
      expect(postReassignAssistants[1]?.content).toContain('保持规律作息与复查节奏即可');

      // 改归之后新生成的第 3 轮无源回复不再携带已被移走文档的溯源，第 4 轮正常保留
      const tPostValid = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: t1.data.thread.id,
        text: '确认改归后新回复不被误隔离'
      });
      expect(tPostValid.ok).toBe(true);
      await svc.waitForChatIdle();
      const postAssistantsInTurn4 = capturedHistoryByTurn[3]!.filter((m) => m.role === 'assistant');
      expect(postAssistantsInTurn4[2]?.content).toBe('已按当前有效档案重新核对。');

      // 改归后重新打开旧会话与列表预览，引用已移出文档的第 1 轮自动隐藏，其余无关日常回复保留
      const reopenedAfterReassign = await svc.getChatThread({ memberId: m1.data.id, threadId: t1.data.thread.id });
      expect(reopenedAfterReassign.ok).toBe(true);
      if (reopenedAfterReassign.ok) {
        const legacyAssistantViews = reopenedAfterReassign.data.messages.filter((m) => m.role === 'assistant');
        expect(legacyAssistantViews[0]?.content).toContain('原内容已自动隐藏');
        expect(legacyAssistantViews[0]?.content).not.toContain('R9SecretTag8842');
        expect(legacyAssistantViews[0]?.citations).toEqual([]);
        expect(legacyAssistantViews[1]?.content).toContain('保持规律作息与复查节奏即可');
        expect(legacyAssistantViews[2]?.content).toBe('已按当前有效档案重新核对。');
      }
      const listedAfterReassign = svc.listChatThreads(m1.data.id);
      expect(listedAfterReassign.ok).toBe(true);
      if (listedAfterReassign.ok) {
        const thSummary = listedAfterReassign.data.find((t) => t.id === t1.data.thread.id);
        expect(thSummary?.lastPreview ?? '').not.toContain('R9SecretTag8842');
      }

      const exConsent = await svc.extractChatNotes({ memberId: m1.data.id, threadId: t1.data.thread.id });
      if (!exConsent.ok && exConsent.error.code === 'CONSENT_REQUIRED') {
        const exOk = await svc.extractChatNotes({
          memberId: m1.data.id,
          threadId: t1.data.thread.id,
          consentAcceptedRecipient: exConsent.error.recipientLabel,
          consentAcceptedEndpointKey: exConsent.error.endpointKey
        });
        expect(exOk.ok).toBe(true);
      }
      expect(capturedExtractPrompts).toHaveLength(1);
      expect(capturedExtractPrompts[0]).toContain('原结论已自动隔离');
      expect(capturedExtractPrompts[0]).not.toContain('R9SecretTag8842');

      // P2-3：12 张旧附件跨早期轮次 + 1 次纯文字追问，仅惰性解码实际进入模型请求的 2 张图且峰值并发 <= 2
      const thImg = svc.store.chat.createThread(m1.data.id, '12张旧附件窗口裁剪');
      for (let i = 0; i < 12; i += 1) {
        const legacyRel = svc.store.vault.storeChatAttachmentBuffer(thImg.id, pngBytes, '.png');
        svc.store.chat.appendMessage({
          threadId: thImg.id,
          memberId: m1.data.id,
          role: 'user',
          content: `旧轮次-${i}`,
          status: 'completed',
          attachments: [{ id: `legacy-${i}`, displayName: `old-${i}.png`, mimeType: 'image/png', relPath: legacyRel }]
        });
        svc.store.chat.appendMessage({
          threadId: thImg.id,
          memberId: m1.data.id,
          role: 'assistant',
          content: `旧答复-${i}`,
          status: 'completed',
          attachments: []
        });
      }

      let inFlightDecodes = 0;
      let peakDecodes = 0;
      let totalDecodes = 0;
      const origNormalize = (svc as unknown as {
        normalizeChatImageBytes: (rawBytes: Buffer, displayName: string, declaredMime?: string) => Promise<{
          bytes: Buffer;
          thumbBytes: Buffer;
          mimeType: 'image/jpeg';
          ext: '.jpg';
          displayName: string;
        }>;
      }).normalizeChatImageBytes.bind(svc);
      Object.defineProperty(svc, 'normalizeChatImageBytes', {
        configurable: true,
        value: async (rawBytes: Buffer, displayName: string, declaredMime?: string) => {
          totalDecodes += 1;
          inFlightDecodes += 1;
          peakDecodes = Math.max(peakDecodes, inFlightDecodes);
          try {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return await origNormalize(rawBytes, displayName, declaredMime);
          } finally {
            inFlightDecodes -= 1;
          }
        }
      });

      modelImagesPerTurn = [];
      const followUp = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: thImg.id,
        text: '仅做文字追问'
      });
      expect(followUp.ok).toBe(true);
      await svc.waitForChatIdle();
      expect(totalDecodes).toBe(2);
      expect(peakDecodes).toBeLessThanOrEqual(2);
      expect(modelImagesPerTurn).toEqual([2]);

      // P2-3 近 2 轮各带 8 张现存图时仅检查 10 个预算路径（不检查 16 个），且近 2 轮文件均缺失时不向第 9/10 轮回捞
      const th8x2 = svc.store.chat.createThread(m1.data.id, '两轮各8图预算上限10');
      const att8x2Paths = new Set<string>();
      for (const turnTag of ['a', 'b']) {
        const atts = Array.from({ length: 8 }, (_, idx) => {
          const rel = svc.store.vault.storeChatAttachmentBuffer(th8x2.id, pngBytes, '.png');
          att8x2Paths.add(rel);
          return { id: `m-${turnTag}-${idx}`, displayName: `${turnTag}-${idx}.png`, mimeType: 'image/png' as const, relPath: rel };
        });
        svc.store.chat.appendMessage({
          threadId: th8x2.id,
          memberId: m1.data.id,
          role: 'user',
          content: `批次-${turnTag}`,
          status: 'completed',
          attachments: atts
        });
        svc.store.chat.appendMessage({
          threadId: th8x2.id,
          memberId: m1.data.id,
          role: 'assistant',
          content: `回复-${turnTag}`,
          status: 'completed',
          attachments: []
        });
      }
      const checked8x2Paths = new Set<string>();
      const origResolveSafe8x2 = svc.store.vault.resolveSafePath.bind(svc.store.vault);
      const resolveSpy8x2 = vi.spyOn(svc.store.vault, 'resolveSafePath').mockImplementation((relPath) => {
        if (att8x2Paths.has(relPath)) checked8x2Paths.add(relPath);
        return origResolveSafe8x2(relPath);
      });
      totalDecodes = 0;
      peakDecodes = 0;
      modelImagesPerTurn = [];
      const res8x2 = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: th8x2.id,
        text: '测试8x2仅查10路径'
      });
      expect(res8x2.ok).toBe(true);
      await svc.waitForChatIdle();
      resolveSpy8x2.mockRestore();
      expect(checked8x2Paths.size).toBe(10);
      expect(totalDecodes).toBe(10);
      expect(peakDecodes).toBeLessThanOrEqual(2);
      expect(modelImagesPerTurn).toEqual([10]);

      // 近 2 轮带图消息文件全部缺失，更早第 9/10 轮存在图片 -> 严禁回捞更早轮次，发图数为 0
      const thMissingRecent = svc.store.chat.createThread(m1.data.id, '近两轮缺图不回捞早期');
      for (let i = 0; i < 12; i += 1) {
        const rel = i < 10
          ? svc.store.vault.storeChatAttachmentBuffer(thMissingRecent.id, pngBytes, '.png')
          : `chat-attachments/${thMissingRecent.id}/missing-${i}.png`;
        svc.store.chat.appendMessage({
          threadId: thMissingRecent.id,
          memberId: m1.data.id,
          role: 'user',
          content: `历史-${i}`,
          status: 'completed',
          attachments: [{ id: `miss-${i}`, displayName: `miss-${i}.png`, mimeType: 'image/png', relPath: rel }]
        });
        svc.store.chat.appendMessage({
          threadId: thMissingRecent.id,
          memberId: m1.data.id,
          role: 'assistant',
          content: `答复-${i}`,
          status: 'completed',
          attachments: []
        });
      }
      totalDecodes = 0;
      modelImagesPerTurn = [];
      const resMissingRecent = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: thMissingRecent.id,
        text: '近两轮缺图追问'
      });
      expect(resMissingRecent.ok).toBe(true);
      await svc.waitForChatIdle();
      expect(totalDecodes).toBe(0);
      expect(modelImagesPerTurn).toEqual([0]);

      // 切换为纯文本模型（deepseek-chat）后，历史图片零路径检查、零解码、零随请求发出
      const thTextOnly = svc.store.chat.createThread(m1.data.id, '纯文本零路径检查');
      const legacyTextOnlyIds = new Set<string>();
      for (let i = 0; i < 12; i += 1) {
        const rel = svc.store.vault.storeChatAttachmentBuffer(thTextOnly.id, pngBytes, '.png');
        legacyTextOnlyIds.add(rel);
        svc.store.chat.appendMessage({
          threadId: thTextOnly.id,
          memberId: m1.data.id,
          role: 'user',
          content: `纯文本旧轮次-${i}`,
          status: 'completed',
          attachments: [{ id: `txt-legacy-${i}`, displayName: `txt-old-${i}.png`, mimeType: 'image/png', relPath: rel }]
        });
        svc.store.chat.appendMessage({
          threadId: thTextOnly.id,
          memberId: m1.data.id,
          role: 'assistant',
          content: `纯文本旧答复-${i}`,
          status: 'completed',
          attachments: []
        });
      }
      const checkedLegacyPaths = new Set<string>();
      const origResolveSafe = svc.store.vault.resolveSafePath.bind(svc.store.vault);
      vi.spyOn(svc.store.vault, 'resolveSafePath').mockImplementation((relPath) => {
        if (legacyTextOnlyIds.has(relPath)) checkedLegacyPaths.add(relPath);
        return origResolveSafe(relPath);
      });

      totalDecodes = 0;
      peakDecodes = 0;
      modelImagesPerTurn = [];
      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-r9-ds',
        concurrency: 2,
        runConnectionTest: false
      });
      const dsNeedConsent = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: thTextOnly.id,
        text: '再问一个纯文字问题'
      });
      expect(dsNeedConsent.ok).toBe(false);
      if (dsNeedConsent.ok) return;
      const textOnlyFollow = await svc.sendChatMessage({
        memberId: m1.data.id,
        threadId: thTextOnly.id,
        text: '再问一个纯文字问题',
        consentAcceptedRecipient: dsNeedConsent.error.recipientLabel,
        consentAcceptedEndpointKey: dsNeedConsent.error.endpointKey
      });
      expect(textOnlyFollow.ok).toBe(true);
      await svc.waitForChatIdle();
      expect(checkedLegacyPaths.size).toBe(0);
      expect(totalDecodes).toBe(0);
      expect(modelImagesPerTurn).toEqual([0]);
    } finally {
      svc.shutdown();
    }
  });

  it('Round-12 回归：流式生成期间文档被改归或排除时立即中止、停止下发后续增量且终态事件自动遮罩', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-app-chat-r12-'));
    tempDirs.push(dir);
    const events: Array<{ phase: string; deltaText?: string; message?: { content: string; contentMasked?: boolean; citations: unknown[] } }> = [];

    const svc = new V4AppService({
      workspaceDir: join(dir, 'ws'),
      secretsDir: join(dir, 'sec'),
      safeStorage: null,
      enableBackgroundSemanticMerge: false,
      onEvent: (event, payload) => {
        if (event === 'chatStreamEvent') {
          events.push(payload as typeof events[number]);
        }
      },
      clientFactory: (cfg) => ({
        channelKey: `${cfg.protocol}:${cfg.baseUrl}`,
        recipient: cfg.recipient,
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: cfg.recipient, modelId: cfg.model || 'gpt-4o', message: 'ok' }),
        generateStructured: async () => {
          throw new Error('unused');
        },
        async streamChat(req: ChatStreamRequest) {
          req.onDelta?.('依据 R12StreamSecret 初步读取第一段。');
          await new Promise((resolve) => setTimeout(resolve, 65));
          // 第一个 delta 发出后由测试触发改归/排除，后续 chunk 不得再进入事件流或完成正文明文
          expect(req.signal?.aborted).toBe(true);
          req.onDelta?.('这段改归后的 R12StreamSecret 增量绝不能泄露。');
          return {
            text: '依据 R12StreamSecret 初步读取第一段。这段改归后的 R12StreamSecret 增量绝不能泄露。',
            modelId: cfg.model || 'gpt-4o',
            latencyMs: 70,
            httpCallsMade: 1
          };
        }
      })
    });

    try {
      const m1 = svc.saveMember({ displayName: '成员子', relation: '本人' });
      const m2 = svc.saveMember({ displayName: '成员丑', relation: '配偶' });
      if (!m1.ok || !m2.ok) return;

      const docPath = join(dir, 'r12-mid-stream.pdf');
      writeFileSync(docPath, '%PDF-1.4 mid stream');
      const doc = svc.store.documents.ingestDocument({
        memberId: m1.data.id,
        filePath: docPath,
        displayName: '流中改归单.pdf'
      }).document;
      svc.store.documents.commitExtractionResult({
        documentId: doc.id,
        expectedMemberId: m1.data.id,
        result: {
          documentId: doc.id,
          pageCount: 1,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'lab',
            title: 'R12StreamSecret 化验单',
            organization: null,
            department: null,
            examDate: '2026-04-02',
            reportDate: null,
            patientName: '成员子',
            patientGender: null,
            patientAge: null
          },
          labResults: [],
          clinicalFindings: [],
          identityResolution: { status: 'matched', reportedName: '成员子', reportedNames: ['成员子'], matchedMemberId: m1.data.id, reason: '一致' },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      await svc.saveAndTestAiSettings({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o',
        apiKey: 'sk-r12-test',
        concurrency: 2,
        runConnectionTest: false
      });

      const needConsent = await svc.sendChatMessage({ memberId: m1.data.id, text: '解读一下' });
      expect(needConsent.ok).toBe(false);
      if (needConsent.ok) return;

      const sent = await svc.sendChatMessage({
        memberId: m1.data.id,
        text: '解读一下',
        consentAcceptedRecipient: needConsent.error.recipientLabel,
        consentAcceptedEndpointKey: needConsent.error.endpointKey
      });
      expect(sent.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reassigned = svc.reassignDocument({ documentId: doc.id, newMemberId: m2.data.id });
      expect(reassigned.ok).toBe(true);
      await svc.waitForChatIdle();

      const allDeltas = events.filter((e) => e.phase === 'delta').map((e) => e.deltaText ?? '').join('');
      expect(allDeltas).not.toContain('这段改归后的');
      const terminal = events.find((e) => e.phase === 'aborted' || e.phase === 'completed');
      expect(terminal?.message?.contentMasked).toBe(true);
      expect(terminal?.message?.content).toContain('原内容已自动隐藏');
      expect(terminal?.message?.content).not.toContain('R12StreamSecret');
      expect(terminal?.message?.citations).toEqual([]);
      // 落盘 SQLite 同样不再保留被移出文档的泄露片段
      const storedMsgs = sent.ok ? svc.store.chat.listMessages(sent.data.thread.id) : [];
      const storedReply = storedMsgs.find((m) => m.role === 'assistant');
      expect(storedReply?.content ?? '').toBe('');
      expect(storedReply?.citations ?? []).toEqual([]);
    } finally {
      svc.shutdown();
    }
  });
});

class ModelErrorFallback extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'Error';
  }
}
