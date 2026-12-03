import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelClient, StructuredRequest } from '@engine';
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
});
