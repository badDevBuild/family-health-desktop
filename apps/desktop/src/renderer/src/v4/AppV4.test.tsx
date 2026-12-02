// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HealthDesktopV4Bridge, V4BootstrapPayload, V4DetectedCliView, V4MemberOverview } from '@contracts';
import { AppV4 } from './AppV4.js';
import { BodyHealthMap, selectBodyAtlasVariant } from './BodyHealthMap.js';
import { TrendLineChart } from './HealthCharts.js';
import { resolveSourceRefLabels } from './system-meta.js';
import { ModalShell } from './v4-motion.js';

afterEach(() => {
  cleanup();
  delete window.healthDesktopV4;
});

function markPreviewImgLoaded(img: HTMLElement): void {
  Object.defineProperty(img, 'complete', { value: true, configurable: true });
  Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
  fireEvent.load(img);
}

function installMockV4Bridge(options?: {
  twoMembers?: boolean;
  threeCollidingMembers?: boolean;
  reviewModel?: string | null;
  labExamDate?: string;
  labConvertedMgDl?: boolean;
  previewError?: string | null;
  includeUnassignedDoc?: boolean;
  includeQueuedAndOldDoc?: boolean;
  saveNotePromise?: () => Promise<void>;
  detectedClis?: V4DetectedCliView[];
  getAiSettingsImpl?: HealthDesktopV4Bridge['getAiSettings'];
}) {
  const member2Overview: V4MemberOverview = {
    member: {
      id: 'm2',
      displayName: '测试成员乙',
      relation: '配偶',
      birthYear: 1990,
      genderContext: '女',
      aliases: [],
      familyContextNote: null,
      dataVersion: 1,
      documentCount: 1,
      attentionCount: 0,
      hasPublishedAssessment: false,
      assessmentOutdated: false
    },
    publishedAssessment: null,
    assessmentJobStatus: null,
    assessmentJobError: null,
    documents: [
      {
        id: 'doc-2',
        displayName: 'checkup-m2.pdf',
        docType: 'checkup',
        title: '2024 年度配偶体检',
        organization: '示例二院',
        department: '体检中心',
        examDate: '2024-05-10',
        pageCount: 2,
        status: 'failed',
        labCount: 0,
        abnormalLabCount: 0,
        findingCount: 0,
        attentionFindingCount: 0
      }
    ],
    labResults: [],
    labTrends: [],
    clinicalFindings: [],
    notes: [
      {
        id: 'note-init-1',
        memberId: 'm1',
        kind: '居家自测',
        effectiveDate: '2026-03-19',
        content: '早晨空腹血压 122/78',
        createdAt: '2026-03-19'
      }
    ],
    actions: [],
    openAttentions: []
  };

  let overview: V4MemberOverview = {
    member: {
      id: 'm1',
      displayName: '测试成员甲',
      relation: '本人',
      birthYear: 1989,
      genderContext: '男',
      aliases: [],
      familyContextNote: null,
      dataVersion: 2,
      documentCount: 1,
      attentionCount: 1,
      hasPublishedAssessment: true,
      assessmentOutdated: true
    },
    publishedAssessment: {
      id: 'snap-1',
      version: 1,
      basedOnDataVersion: 1,
      currentDataVersion: 2,
      isOutdated: true,
      reviewStatus: 'verified_passed',
      modelId: 'm',
      publishedAt: '2026-03-18T10:00:00Z',
      safetyRemovedCount: 0,
      overview: { headline: '整体基本平稳', summary: '血脂略高建议复查', limitations: [] },
      systems: [
        {
          systemId: 'cardiovascular',
          status: 'attention',
          headline: '血脂关注',
          summary: 'LDL 偏高，需定期复查血脂水平。',
          keyFacts: ['2026-03-18 LDL 4.1 mmol/L，偏高于参考范围'],
          advice: '建议 3 个月后空腹复查血脂四项。',
          sourceRefs: ['D1#p1']
        },
        {
          systemId: 'digestive',
          status: 'attention',
          headline: '慢性浅表性胃炎伴糜烂',
          summary: '近期胃镜及病理提示轻度慢性胃炎活动性，饮食需温和规律。',
          keyFacts: ['2026-07-02 胃镜提示慢性浅表性胃炎伴糜烂'],
          advice: '携带胃镜及病理结果至消化内科确认后续复查周期。',
          sourceRefs: ['D1#p1']
        }
      ],
      crossSystemInsights: [],
      lifestyleGuide: {
        summary: '结合血脂与胃部炎症状态，日常饮食以温软清淡为主并坚持规律快走。',
        topPriorities: ['三餐温和护胃，减少辛辣酒精刺激', '每周快走 3~4 次、每次 30 分钟'],
        items: [
          {
            id: 'lg-diet-1',
            domain: 'diet',
            title: '温软清淡护胃饮食',
            recommendation: '主食适量加入山药或燕麦，少吃煎炸辛辣与浓咖啡。',
            why: '减少胃窦粘膜刺激同时控制血脂波动。',
            caution: null,
            sourceRefs: ['D1']
          },
          {
            id: 'lg-ex-1',
            domain: 'exercise',
            title: '饭后温和快走',
            recommendation: '餐后 1 小时后快走 30 分钟，每周 4 次。',
            why: '帮助血脂代谢而不增加胃部反流负担。',
            caution: null,
            sourceRefs: ['D1']
          }
        ]
      }
    },
    assessmentJobStatus: null,
    assessmentJobError: null,
    documents: [
      {
        id: 'doc-1',
        displayName: 'blood.pdf',
        docType: 'checkup',
        title: '2026 年度检查档案',
        organization: '示例医院',
        department: '体检中心',
        examDate: '2026-03-18',
        pageCount: 1,
        status: 'ready_with_attention',
        labCount: 1,
        abnormalLabCount: 1,
        findingCount: 1,
        attentionFindingCount: 1
      },
      ...(options?.includeQueuedAndOldDoc
        ? [
          {
            id: 'doc-queued',
            displayName: 'queued.pdf',
            docType: 'lab' as const,
            title: '刚导入待整理化验',
            organization: '示例三院',
            department: null,
            examDate: '2026-04-01',
            pageCount: 1,
            status: 'queued' as const,
            labCount: 0,
            abnormalLabCount: 0,
            findingCount: 0,
            attentionFindingCount: 0
          },
          {
            id: 'doc-old',
            displayName: 'old-2023.pdf',
            docType: 'checkup' as const,
            title: '2023 年度旧体检',
            organization: '示例医院',
            department: null,
            examDate: '2023-06-15',
            pageCount: 1,
            status: 'ready' as const,
            labCount: 0,
            abnormalLabCount: 0,
            findingCount: 0,
            attentionFindingCount: 0
          }
        ]
        : [])
    ],
    labResults: [
      {
        id: 'lab-1',
        documentId: 'doc-1',
        memberId: 'm1',
        rawName: options?.labConvertedMgDl ? '空腹血糖' : '低密度脂蛋白胆固醇',
        canonicalCode: options?.labConvertedMgDl ? 'metabolic-fasting-glucose' : 'ldl',
        displayName: options?.labConvertedMgDl ? '空腹血糖' : '低密度脂蛋白胆固醇',
        systemId: options?.labConvertedMgDl ? 'endocrine_metabolic' : 'cardiovascular',
        valueText: options?.labConvertedMgDl ? '100' : '4.1?',
        numericValue: options?.labConvertedMgDl ? 100 : null,
        unit: options?.labConvertedMgDl ? 'mg/dL' : 'mmol/L',
        normalizedValue: options?.labConvertedMgDl ? 5.55 : null,
        normalizedUnit: options?.labConvertedMgDl ? 'mmol/l' : 'mmol/L',
        convertedFromUnit: options?.labConvertedMgDl ? 'mg/dl' : null,
        refLow: options?.labConvertedMgDl ? 3.89 : null,
        refHigh: options?.labConvertedMgDl ? 6.105 : 3.4,
        refText: options?.labConvertedMgDl ? '3.89 - 6.105' : '< 3.4',
        abnormalFlag: options?.labConvertedMgDl ? 'normal' : 'high',
        examDate: options?.labExamDate ?? '2026-03-18',
        specimen: '血清',
        pageNumber: 1,
        regionHint: '第1页血脂栏',
        needsAttention: true,
        attentionReason: '末位反光建议核对',
        userEdited: false
      },
      {
        id: 'lab-prev',
        documentId: 'doc-1',
        memberId: 'm1',
        rawName: '低密度脂蛋白胆固醇',
        canonicalCode: 'loinc-like-ldl-c',
        displayName: '低密度脂蛋白胆固醇',
        systemId: 'cardiovascular',
        valueText: '3.6',
        numericValue: 3.6,
        unit: 'mmol/L',
        normalizedValue: 3.6,
        normalizedUnit: 'mmol/L',
        convertedFromUnit: null,
        refLow: 0,
        refHigh: 3.4,
        refText: '< 3.4',
        abnormalFlag: 'high',
        examDate: '2025-03-18',
        specimen: '血清',
        pageNumber: 2,
        regionHint: '第2页历史血脂栏',
        needsAttention: false,
        attentionReason: null,
        userEdited: false
      }
    ],
    labTrends: [
      {
        seriesKey: 'loinc-like-ldl-c::blood::mmol/l',
        displayName: '低密度脂蛋白胆固醇',
        canonicalCode: 'loinc-like-ldl-c',
        systemIds: ['cardiovascular'],
        unit: 'mmol/L',
        refLow: 0,
        refHigh: 3.4,
        refText: '< 3.4',
        hasAbnormal: true,
        points: [
          { date: '2025-03-18', valueText: '3.6', numericValue: 3.6, unit: 'mmol/L', refLow: 0, refHigh: 3.4, refText: '< 3.4', abnormalFlag: 'high', sourceDocIds: ['doc-1'], sourceLabIds: ['lab-prev'], needsAttention: false },
          { date: '2026-03-18', valueText: '4.1', numericValue: 4.1, unit: 'mmol/L', refLow: 0, refHigh: 3.4, refText: '< 3.4', abnormalFlag: 'high', sourceDocIds: ['doc-1'], sourceLabIds: ['lab-1'], needsAttention: true }
        ]
      }
    ],
    clinicalFindings: [
      {
        id: 'find-1',
        documentId: 'doc-1',
        memberId: 'm1',
        kind: 'imaging',
        title: '甲状腺彩超',
        department: '超声科',
        bodyPart: '甲状腺',
        systemId: 'endocrine_metabolic',
        examDate: '2026-03-18',
        startPage: 1,
        endPage: 1,
        findings: '右叶可见微小结节',
        impression: 'TI-RADS 3类',
        recommendations: '6-12个月复查',
        keyMetrics: { 分类: 'TI-RADS 3类' },
        severityHint: 'attention',
        needsAttention: true,
        attentionReason: '页面底部截断，结节描述需对照原图确认',
        userEdited: false
      }
    ],
    notes: [
      {
        id: 'note-init-1',
        memberId: 'm1',
        kind: '居家自测',
        effectiveDate: '2026-03-19',
        content: '早晨空腹血压 122/78',
        createdAt: '2026-03-19'
      }
    ],
    actions: [
      {
        id: 'act-1',
        memberId: 'm1',
        domain: 'review',
        isTopPriority: true,
        title: '复查血脂',
        firstStep: '携带报告前往心内科',
        timing: '1个月内',
        department: '心内科',
        caution: null,
        sourceRefs: ['D1#p1'],
        status: 'open',
        userScheduleText: null
      }
    ],
    openAttentions: [
      {
        id: 'att-lab-1',
        memberId: 'm1',
        documentId: 'doc-1',
        itemType: 'lab_result',
        targetId: 'lab-1',
        pageNumber: 1,
        regionHint: '第1页血脂栏',
        title: '低密度脂蛋白胆固醇',
        reason: '末位反光建议核对',
        suggestedMemberId: null,
        status: 'open'
      },
      {
        id: 'att-find-1',
        memberId: 'm1',
        documentId: 'doc-1',
        itemType: 'clinical_finding',
        targetId: 'find-1',
        pageNumber: 1,
        regionHint: null,
        title: '甲状腺彩超',
        reason: '页面底部截断，结节描述需对照原图确认',
        suggestedMemberId: null,
        status: 'open'
      }
    ]
  };

  const updateFact = vi.fn<HealthDesktopV4Bridge['updateFact']>(async (input) => {
    if (input.kind === 'lab_result') {
      overview = {
        ...overview,
        labResults: overview.labResults.map((l) => (l.id === input.id ? { ...l, valueText: input.valueText ?? l.valueText, needsAttention: false } : l))
      };
    }
    return { ok: true, data: { updated: true } };
  });

  const processAll = vi.fn<HealthDesktopV4Bridge['processAll']>(async (input) => {
    if (!input?.consentAcceptedRecipient || !input?.consentAcceptedEndpointKey) {
      return {
        ok: false,
        error: {
          code: 'CONSENT_REQUIRED',
          message: '需要知情同意',
          retryable: false,
          recipientLabel: 'Google Gemini API',
          endpointUrl: 'https://generativelanguage.googleapis.com/v1beta',
          endpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta'
        }
      };
    }
    return { ok: true, data: { started: true, queuedCount: 1, resumedAuthCount: 0, requeuedFailedCount: 0 } };
  });

  const membersList = options?.threeCollidingMembers
    ? [
      { ...overview.member, displayName: '王小刚' },
      { ...member2Overview.member, displayName: '王大刚' },
      { ...member2Overview.member, id: 'm3', displayName: '王刚', relation: '父亲' }
    ]
    : options?.twoMembers
      ? [overview.member, member2Overview.member]
      : [overview.member];

  const saveAndTestAiSettings = vi.fn<HealthDesktopV4Bridge['saveAndTestAiSettings']>(async (input) => ({
    ok: true as const,
    data: {
      ...bootstrapPayload.aiSettings,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      model: input.model,
      assessModel: input.assessModel ?? null,
      reviewModel: input.reviewModel ?? null,
      concurrency: input.concurrency,
      recipientLabel: input.recipientLabel ?? bootstrapPayload.aiSettings.recipientLabel,
      cliExecutablePath: input.cliExecutablePath ?? null,
      hasStoredApiKey: input.protocol === 'cli_agent'
        ? false
        : (input.clearStoredKey ? false : Boolean(input.apiKey) || bootstrapPayload.aiSettings.hasStoredApiKey)
    }
  }));

  const deleteNote = vi.fn<HealthDesktopV4Bridge['deleteNote']>(async () => ({ ok: true as const, data: { deleted: true } }));
  const saveNote = vi.fn<HealthDesktopV4Bridge['saveNote']>(async (input) => {
    if (options?.saveNotePromise) {
      await options.saveNotePromise();
    }
    return {
      ok: true as const,
      data: {
        id: 'n1',
        memberId: input.memberId,
        kind: input.kind ?? '居家自测',
        effectiveDate: input.effectiveDate ?? null,
        content: input.content,
        createdAt: '2026-04-01'
      }
    };
  });
  const reassignDocument = vi.fn<HealthDesktopV4Bridge['reassignDocument']>(async () => ({
    ok: true as const,
    data: { reusedChunks: true, status: 'ready' as const }
  }));

  const bootstrapPayload: V4BootstrapPayload = {
    platform: 'darwin',
    appVersion: '0.1.0-v4',
    members: membersList,
    activeMemberId: 'm1',
    aiSettings: {
      configured: true,
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      assessModel: null,
      reviewModel: options?.reviewModel ?? null,
      concurrency: 4,
      recipientLabel: 'Google Gemini API',
      hasStoredApiKey: true,
      consentedRecipient: null,
      lastTestOk: true,
      lastTestMessage: 'ok',
      lastTestLatencyMs: 90,
      cliExecutablePath: null,
      ...(options?.detectedClis ? { detectedClis: options.detectedClis } : {})
    },
    queueStats: {
      totalCount: options?.twoMembers ? 2 : 1,
      queuedCount: 0,
      runningCount: 0,
      needsMemberCount: 0,
      needsAttentionCount: 1,
      failedCount: options?.twoMembers ? 1 : 0,
      readyCount: 1,
      isProcessing: false
    },
    legacyMigratedCount: 0
  };

  window.healthDesktopV4 = {
    bootstrap: vi.fn(async () => ({ ok: true as const, data: bootstrapPayload })),
    listMembers: vi.fn(async () => ({ ok: true as const, data: membersList })),
    saveMember: vi.fn(async () => ({ ok: true as const, data: overview.member })),
    archiveMember: vi.fn(async (memberId) => ({ ok: true as const, data: { memberId } })),
    getMemberOverview: vi.fn(async (memberId) => ({
      ok: true as const,
      data: memberId === 'm2' ? member2Overview : overview
    })),
    saveNote,
    deleteNote,
    listDocuments: vi.fn(async () => ({
      ok: true as const,
      data: {
        documents: [
          {
            id: 'doc-1',
            memberId: 'm1',
            displayName: 'blood.pdf',
            pageCount: 1,
            docType: 'lab' as const,
            title: '血脂化验',
            organization: null,
            examDate: '2026-03-18',
            reportedSubjectName: '测试成员甲',
            status: 'ready_with_attention' as const,
            excluded: false,
            errorCode: null,
            errorMessage: null,
            nonMedicalReason: null,
            jobStatus: 'succeeded' as const,
            openAttentionCount: 1,
            suggestedMemberId: null,
            attentionReason: '末位反光建议核对',
            createdAt: '2026-03-18',
            updatedAt: '2026-03-18'
          },
            ...(options?.includeUnassignedDoc
              ? [{
                id: 'doc-unassigned',
                memberId: null,
                displayName: 'unknown-member.pdf',
                pageCount: 1,
                docType: 'checkup' as const,
                title: '待归属体检报告',
                organization: '示例医院',
                examDate: '2026-03-20',
                reportedSubjectName: '李某某',
                status: 'needs_member' as const,
                excluded: false,
                errorCode: null,
                errorMessage: null,
                nonMedicalReason: null,
                jobStatus: 'succeeded' as const,
                openAttentionCount: 1,
                suggestedMemberId: null,
                attentionReason: '未找到明确匹配成员',
                createdAt: '2026-03-20',
                updatedAt: '2026-03-20'
              }]
              : []),
            ...(options?.twoMembers
            ? [{
              id: 'doc-2',
              memberId: 'm2',
              displayName: 'checkup-m2.pdf',
              pageCount: 2,
              docType: 'checkup' as const,
              title: '2024 年度配偶体检',
              organization: null,
              examDate: '2024-05-10',
              reportedSubjectName: '测试成员乙',
              status: 'failed' as const,
              excluded: false,
              errorCode: 'EXTRACT_FAILED',
              errorMessage: '模拟超时',
              nonMedicalReason: null,
              jobStatus: 'failed' as const,
              openAttentionCount: 0,
              suggestedMemberId: null,
              attentionReason: null,
              createdAt: '2024-05-10',
              updatedAt: '2024-05-10'
            }]
            : [])
        ],
        stats: bootstrapPayload.queueStats
      }
    })),
    pickAndImportDocuments: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    importPaths: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    importDroppedFiles: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    reassignDocument,
    setDocumentExcluded: vi.fn(async (documentId, excluded) => ({ ok: true as const, data: { documentId, excluded } })),
    deleteDocument: vi.fn(async () => ({ ok: true as const, data: { deleted: true } })),
    getPagePreview: vi.fn(async (documentId, pageNumber = 1) => {
      if (options?.previewError) {
        return {
          ok: false as const,
          error: { code: 'PREVIEW_PAGE_UNAVAILABLE', message: options.previewError, retryable: false }
        };
      }
      return {
        ok: true as const,
        data: { documentId, pageNumber, totalPages: 2, pageNumbers: [1, 2], dataUrl: 'data:image/png;base64,AA==', nativeText: null }
      };
    }),
    updateFact,
    updateAction: vi.fn(async () => ({ ok: true as const, data: { ...overview.actions[0]!, status: 'completed' as const } })),
    processAll,
    getAiSettings: options?.getAiSettingsImpl
      ? vi.fn(options.getAiSettingsImpl)
      : vi.fn(async () => ({ ok: true as const, data: bootstrapPayload.aiSettings })),
    saveAndTestAiSettings,
    onDocumentUpdated: () => () => {},
    onJobUpdated: () => () => {},
    onAssessmentUpdated: () => () => {}
  };

  return { updateFact, processAll, saveAndTestAiSettings, deleteNote, saveNote, reassignDocument };
}

describe('AppV4 温暖卡片壳层、临床叙事、原图对照微调与知情同意弹窗', () => {
  it('展示非化验临床记录与常驻免责条，支持打开原图对照抽屉保存微调及触发知情同意', async () => {
    const { updateFact, processAll } = installMockV4Bridge();
    render(<AppV4 />);

    // 首屏展示免责条、综合解读与一等临床记录（甲状腺彩超）
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();
    expect(screen.getByText(/不替代医生面诊/)).toBeTruthy();
    expect(screen.getByText('甲状腺彩超')).toBeTruthy();

    // 切到化验指标并验证同指标双图表渐变 ID 唯一与引用匹配，随后打开原图对照抽屉保存微调
    fireEvent.click(screen.getByRole('tab', { name: /检验指标与趋势/ }));
    const gradientsBeforeLeave = Array.from(document.querySelectorAll('linearGradient'));
    expect(gradientsBeforeLeave.length).toBeGreaterThanOrEqual(2);
    const gradientIds = gradientsBeforeLeave.map((el) => el.getAttribute('id'));
    expect(new Set(gradientIds).size).toBe(gradientIds.length);
    for (const grad of gradientsBeforeLeave) {
      const svg = grad.closest('svg');
      const gid = grad.getAttribute('id');
      expect(gid).toBeTruthy();
      expect(svg?.querySelector(`path[fill="url(#${gid})"]`)).toBeTruthy();
    }
    // 验证同份报告按历史点（25-03）精确打开第 2 页原件并可通过 Escape 关闭归还焦点
    fireEvent.click(screen.getAllByRole('button', { name: '选择更早一次记录' })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: '查看 25-03 原图' }));
    expect(await screen.findByText(/第2页历史血脂栏/)).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '原图对照与微调' })).toBeNull());

    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));
    markPreviewImgLoaded(await screen.findByAltText('报告第 1 页原图'));
    const valInput = await screen.findByLabelText('检查结果');
    fireEvent.change(valInput, { target: { value: '4.12' } });
    fireEvent.click(screen.getByRole('button', { name: /保存并标记已核对/ }));
    await waitFor(() => expect(updateFact).toHaveBeenCalledTimes(1));

    // 切到“资料与整理”，点击整理全部待处理触发知情同意轻弹窗
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    fireEvent.click(await screen.findByRole('button', { name: /整理全部待处理/ }));
    expect(await screen.findByText('确认本次报告解读方式')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /知情并开始整理/ }));
    await waitFor(() => expect(processAll).toHaveBeenLastCalledWith({
      consentAcceptedRecipient: 'Google Gemini API',
      consentAcceptedEndpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta'
    }));

    // 切回“健康总览”，验证精细人体插画图谱、趋势标尺图与身体系统钻取、检查时间轴及日常生活指南四标签
    fireEvent.click(screen.getByRole('button', { name: '健康总览' }));
    expect(await screen.findByLabelText('交互式人体器官健康图谱')).toBeTruthy();
    expect(screen.getByAltText('成年男性人体器官分布示意图')).toBeTruthy();
    expect(screen.getByRole('button', { name: /心血管.*点击查看详情/ })).toBeTruthy();
    expect(screen.getByText('关键指标走势一眼看')).toBeTruthy();
    const digestiveCardBtn = await screen.findByRole('button', { name: /消化系统，需关注：慢性浅表性胃炎伴糜烂，点击查看详情/ });
    fireEvent.click(digestiveCardBtn);
    expect(await screen.findByText('胃镜提示慢性浅表性胃炎伴糜烂')).toBeTruthy();
    expect(screen.getByText('2026-07-02')).toBeTruthy();
    expect(screen.getByText(/携带胃镜及病理结果至消化内科确认后续复查周期/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /检查时间轴/ }));
    expect(await screen.findByText('2026 年')).toBeTruthy();
    expect(screen.getByText('2026 年度检查档案')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /日常生活指南/ }));
    expect(await screen.findByText('温软清淡护胃饮食')).toBeTruthy();
    expect(screen.getByText('饭后温和快走')).toBeTruthy();
  });

  it('点击待核对入口可展开行内待核清单，并一键打开检验或临床原图对照抽屉', async () => {
    installMockV4Bridge();
    render(<AppV4 />);

    const toggleBtn = await screen.findByRole('button', { name: /2 项建议对照原图核对/ });
    fireEvent.click(toggleBtn);

    expect(await screen.findByRole('region', { name: '待对照原图核对清单' })).toBeTruthy();
    expect(screen.getByText('末位反光建议核对')).toBeTruthy();
    expect(screen.getByText('页面底部截断，结节描述需对照原图确认')).toBeTruthy();

    const inspectButtons = screen.getAllByRole('button', { name: '对照原图核对' });
    expect(inspectButtons.length).toBe(2);
    fireEvent.click(inspectButtons[1]!);

    expect(await screen.findByRole('dialog', { name: '原图对照与微调' })).toBeTruthy();
    expect(screen.getByText(/系统提示：页面底部截断，结节描述需对照原图确认/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /保存并标记已核对/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /删除此条目/ })).toBeTruthy();
  });

  it('在原图对照抽屉中支持两步确认删除未检或跨页重复条目', async () => {
    const { updateFact } = installMockV4Bridge();
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('button', { name: /2 项建议对照原图核对/ }));
    const inspectButtons = await screen.findAllByRole('button', { name: '对照原图核对' });
    fireEvent.click(inspectButtons[1]!);

    fireEvent.click(await screen.findByRole('button', { name: /删除此条目/ }));
    expect(await screen.findByText(/确认删除这条记录吗/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    await waitFor(() =>
      expect(updateFact).toHaveBeenCalledWith({
        kind: 'clinical_finding',
        id: 'find-1',
        delete: true
      })
    );
  });

  it('模型设置同接口保留 reviewModel、跨接口清零防混用，且支持 Escape 与 Tab 焦点陷阱', async () => {
    const { saveAndTestAiSettings } = installMockV4Bridge({ reviewModel: 'gemini-2.5-pro' });
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('button', { name: /Google Gemini API/ }));
    const dialog = await screen.findByRole('dialog', { name: '模型连接设置' });
    expect(dialog).toBeTruthy();

    // 同一接口下保存：保留既有 reviewModel
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() =>
      expect(saveAndTestAiSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reviewModel: 'gemini-2.5-pro',
          recipientLabel: 'Google Gemini API'
        })
      )
    );

    // 打开高级参数并切换到 OpenAI 接口：清空不兼容的 reviewModel，更新接收方
    fireEvent.click(screen.getByRole('button', { name: /高级接口参数/ }));
    fireEvent.change(screen.getByLabelText('接口地址（Base URL）'), {
      target: { value: 'https://api.openai.com/v1' }
    });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));

    await waitFor(() =>
      expect(saveAndTestAiSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reviewModel: null,
          recipientLabel: 'OpenAI API'
        })
      )
    );
    expect((await screen.findAllByText('模型设置已保存')).length).toBeGreaterThanOrEqual(1);

    // 验证 Tab 焦点陷阱在弹窗末位元素按下 Tab 时回到弹窗首位可聚焦元素
    const closeBtn = screen.getByRole('button', { name: '关闭设置' });
    const saveTestBtn = screen.getByRole('button', { name: /保存并测试连接/ });
    saveTestBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '模型连接设置' })).toBeNull());
  });

  it('资料队列点击状态概要卡可筛选对应报告，且上传目标自动跟随活跃成员', async () => {
    installMockV4Bridge({ twoMembers: true });
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('button', { name: /资料与整理/ }));
    expect(await screen.findByText('blood.pdf', { exact: false })).toBeTruthy();
    expect(screen.getByText('2024 年度配偶体检')).toBeTruthy();

    // 点击“未能读取”状态卡进行过滤，再次点击取消过滤
    const failedCard = screen.getByRole('button', { name: /未能读取/ });
    fireEvent.click(failedCard);
    expect(screen.queryByText('血脂化验')).toBeNull();
    expect(screen.getByText('2024 年度配偶体检')).toBeTruthy();

    fireEvent.click(failedCard);
    expect(screen.getByText('血脂化验')).toBeTruthy();

    // 切换左侧活跃成员，“上传目标成员”自动同步为新成员
    fireEvent.click(screen.getByRole('button', { name: /测试成员乙/ }));
    const uploadSelect = screen.getByLabelText('上传目标成员') as HTMLSelectElement;
    expect(uploadSelect.value).toBe('m2');
  });

  it('个人记录删除需二次确认，切换成员隔离笔记草稿并保持当前所在子页签', async () => {
    const { deleteNote, saveNote } = installMockV4Bridge({ twoMembers: true });
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('tab', { name: /个人补充与自测/ }));
    const contentInput = screen.getByLabelText('记录内容') as HTMLInputElement;
    fireEvent.change(contentInput, { target: { value: '早间血压 126/80' } });

    // 删除现有记录第一步只展开确认，不直接删库；点击取消后仍保留；点击确认删除才调用
    fireEvent.click(screen.getByRole('button', { name: '删除此条个人记录' }));
    expect(deleteNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(deleteNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除此条个人记录' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(deleteNote).toHaveBeenCalledWith('note-init-1'));

    // 提交个人记录
    fireEvent.click(screen.getByRole('button', { name: /添加记录/ }));
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));

    // 切到“检查时间轴”并切换家庭成员乙，页面保持在检查时间轴展示成员乙档案
    fireEvent.click(screen.getByRole('button', { name: /检查时间轴/ }));
    expect(await screen.findByText('2026 年度检查档案')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /测试成员乙/ }));
    expect(await screen.findByText('2024 年度配偶体检')).toBeTruthy();
    expect(screen.getByText('检查与就诊时间轴')).toBeTruthy();
  });

  it('原图抽屉改数值自动预判正常状态，未保存改动按 Escape 先提示放弃确认', async () => {
    installMockV4Bridge();
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));
    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));

    const valInput = await screen.findByLabelText('检查结果');
    fireEvent.change(valInput, { target: { value: '3.1' } });
    const flagSelect = screen.getByLabelText(/异常标记/) as HTMLSelectElement;
    expect(flagSelect.value).toBe('normal');
    expect(screen.getByText(/已按参考范围自动判断/)).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await screen.findByText(/修改尚未保存，确定放弃当前更改吗/)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '原图对照与微调' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '放弃修改并关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '原图对照与微调' })).toBeNull());
  });

  it('跨页切回保持个人记录草稿，保存期间继续输入不覆盖新文本', async () => {
    let resolveSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const { saveNote } = installMockV4Bridge({ saveNotePromise: () => pendingSave });
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('tab', { name: /个人补充与自测/ }));
    const input = screen.getByLabelText('记录内容') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '空腹血糖 5.4' } });

    // 切换到“资料与整理”再返回，切换回“个人补充与自测”后草稿应保留
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    expect(await screen.findByText('blood.pdf', { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '健康总览' }));
    fireEvent.click(await screen.findByRole('tab', { name: /个人补充与自测/ }));
    expect((screen.getByLabelText('记录内容') as HTMLInputElement).value).toBe('空腹血糖 5.4');

    // 提交后未 resolve 前继续输入新内容，保存完成后不应覆盖用户新打字
    fireEvent.click(screen.getByRole('button', { name: /添加记录/ }));
    fireEvent.change(screen.getByLabelText('记录内容'), { target: { value: '顺便记一下午后血压 120/76' } });
    resolveSave();
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText('记录内容') as HTMLInputElement).value).toBe('顺便记一下午后血压 120/76');
  });

  it('部分日期（YYYY-MM）保留原始精度、未归属资料默认不预选成员、时间轴排队报告显示待整理并支持一键重置筛选', async () => {
    const { reassignDocument } = installMockV4Bridge({
      twoMembers: true,
      labExamDate: '2026-02',
      includeUnassignedDoc: true,
      includeQueuedAndOldDoc: true
    });
    render(<AppV4 />);

    // 1. 部分日期保留 YYYY-MM（退格编辑过程中仍为 text 不闪切空白日历），“改为精确到日”清空等待选日而不伪造 -01
    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));
    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));
    const dateInput = (await screen.findByLabelText(/检查日期/)) as HTMLInputElement;
    expect(dateInput.type).toBe('text');
    expect(dateInput.value).toBe('2026-02');
    fireEvent.change(dateInput, { target: { value: '2026-0' } });
    expect(((screen.getByLabelText(/检查日期/)) as HTMLInputElement).type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: '改为精确到日' }));
    const calInput = screen.getByLabelText(/检查日期/) as HTMLInputElement;
    expect(calInput.type).toBe('date');
    expect(calInput.value).toBe('');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: '放弃修改并关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '原图对照与微调' })).toBeNull());

    // 2. 时间轴 queued 显示“待整理”，筛选与搜索后可点击“显示全部检查记录”一次性清空
    fireEvent.click(screen.getByRole('button', { name: /检查时间轴/ }));
    expect(await screen.findByText('待整理')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /2023 年/ }));
    fireEvent.click(screen.getByRole('button', { name: /含异常 \/ 关注/ }));
    const resetBtn = await screen.findByRole('button', { name: '显示全部检查记录' });
    fireEvent.click(resetBtn);
    expect(await screen.findByText('刚导入待整理化验')).toBeTruthy();

    // 3. 待归属资料（队列卡片与原图对照抽屉）均不自动替用户预选成员
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    const inlineSelect = (await screen.findByLabelText('选择 unknown-member.pdf 的归属成员')) as HTMLSelectElement;
    expect(inlineSelect.value).toBe('');
    const inlineConfirm = inlineSelect.parentElement!.querySelector('button.primary-button') as HTMLButtonElement;
    expect(inlineConfirm.disabled).toBe(true);

    const unassignedCard = (await screen.findByText('待归属体检报告')).closest('article')!;
    const previewBtn = unassignedCard.querySelector('button.secondary-button') as HTMLButtonElement;
    fireEvent.click(previewBtn);
    const memberSelect = (await screen.findByLabelText('选择成员')) as HTMLSelectElement;
    expect(memberSelect.value).toBe('');
    const drawerDialog = screen.getByRole('dialog', { name: '原图对照与微调' });
    const confirmAssignBtn = Array.from(drawerDialog.querySelectorAll('button')).find((b) => b.textContent?.includes('确认归属并保存')) as HTMLButtonElement;
    expect(confirmAssignBtn.disabled).toBe(true);
    fireEvent.change(memberSelect, { target: { value: 'm2' } });
    expect(confirmAssignBtn.disabled).toBe(false);
    fireEvent.click(confirmAssignBtn);
    await waitFor(() => expect(reassignDocument).toHaveBeenCalledWith({
      documentId: 'doc-unassigned',
      newMemberId: 'm2',
      addReportedNameAsAlias: false,
      autoStartIfQueued: true
    }));
  });

  it('定性趋势同月分组展开不崩溃、档案 tab 支持方向键关联 tabpanel，且叠层弹窗内联回调更新不抢占顶层 Escape', async () => {
    // 1. TrendLineChart 同月两次阴性分组展开/收起不触发无限重渲染
    const onSelectPt = vi.fn();
    render(
      <TrendLineChart
        series={{
          seriesKey: 'ua-pro',
          displayName: '尿蛋白',
          canonicalCode: null,
          systemIds: ['renal'],
          unit: null,
          refLow: null,
          refHigh: null,
          refText: '阴性',
          hasAbnormal: false,
          points: [
            { date: '2026-05-02', valueText: '阴性', numericValue: null, unit: null, refLow: null, refHigh: null, refText: '阴性', abnormalFlag: 'negative', sourceDocIds: ['d1'], sourceLabIds: ['l1'], needsAttention: false },
            { date: '2026-05-18', valueText: '阴性', numericValue: null, unit: null, refLow: null, refHigh: null, refText: '阴性', abnormalFlag: 'negative', sourceDocIds: ['d2'], sourceLabIds: ['l2'], needsAttention: false }
          ]
        }}
        onSelectPoint={onSelectPt}
      />
    );
    const groupBtn = screen.getByRole('button', { name: /共 2 次，展开逐条查看原件/ });
    fireEvent.click(groupBtn);
    expect(screen.getByRole('region', { name: /组内检查原件/ })).toBeTruthy();
    fireEvent.click(groupBtn);
    cleanup();

    // 2. 叠层 ModalShell 下层重渲染内联 onRequestClose 时，按 Escape 始终只关最顶层且后台 shell 设 inert
    const onCloseBottom = vi.fn();
    const onCloseTop = vi.fn();
    const { rerender } = render(
      <div className="app-shell">
        <ModalShell open onRequestClose={onCloseBottom} ariaLabel="下层弹窗">
          <button type="button">底层按钮</button>
        </ModalShell>
        <ModalShell open onRequestClose={onCloseTop} ariaLabel="顶层弹窗">
          <button type="button">顶层按钮</button>
        </ModalShell>
      </div>
    );
    expect((document.querySelector('.app-shell') as HTMLElement & { inert?: boolean }).inert).toBe(true);
    rerender(
      <div className="app-shell">
        <ModalShell open onRequestClose={() => onCloseBottom()} ariaLabel="下层弹窗">
          <button type="button">底层按钮</button>
        </ModalShell>
        <ModalShell open onRequestClose={onCloseTop} ariaLabel="顶层弹窗">
          <button type="button">顶层按钮</button>
        </ModalShell>
      </div>
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseTop).toHaveBeenCalledTimes(1);
    expect(onCloseBottom).not.toHaveBeenCalled();
    cleanup();
    expect((document.querySelector('.app-shell') as HTMLElement | null)).toBeNull();

    // 3. 原始档案 tablist 支持 ArrowRight 切换并绑定 tabpanel，提交笔记期间卸载重挂后仍保护后续输入
    let resolveSave!: () => void;
    const delayed = new Promise<void>((r) => { resolveSave = r; });
    const { saveNote } = installMockV4Bridge({ saveNotePromise: () => delayed });
    render(<AppV4 />);
    const firstTab = await screen.findByRole('tab', { name: /临床检查与病历记录/ });
    fireEvent.keyDown(firstTab, { key: 'ArrowRight' });
    const labsTab = screen.getByRole('tab', { name: /检验指标与趋势/ });
    expect(labsTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: /检验指标与趋势/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /个人补充与自测/ }));
    fireEvent.change(screen.getByLabelText('记录内容'), { target: { value: '首轮提交内容' } });
    fireEvent.click(screen.getByRole('button', { name: /添加记录/ }));
    // 卸载再切回后输入新文字，旧请求返回也不清空新草稿
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    fireEvent.click(screen.getByRole('button', { name: '健康总览' }));
    fireEvent.click(await screen.findByRole('tab', { name: /个人补充与自测/ }));
    fireEvent.change(screen.getByLabelText('记录内容'), { target: { value: '切换页面后新输入的血压' } });
    resolveSave();
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText('记录内容') as HTMLInputElement).value).toBe('切换页面后新输入的血压');
  });

  it('预览失败锁定保存、单位仅改大小写不误判偏高、非法月份拦截提交，且三名同首尾字成员头像各不相同', async () => {
    // 1. 缺页预览错误时，保存按钮锁定且显示友好提示
    const { updateFact } = installMockV4Bridge({ previewError: '原件尚未生成预览图' });
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));
    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));
    expect(await screen.findByText(/暂不可保存修改/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /保存并标记已核对/ }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    // 2. 单位 mg/dL 仅改写大小写为 mg/dl 不触发误判偏高，非法月份 2026-13 被前端拦截且三位首尾撞字成员头像均唯一
    const secondMock = installMockV4Bridge({
      threeCollidingMembers: true,
      labConvertedMgDl: true,
      labExamDate: '2026-02'
    });
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));

    const avatars = Array.from(document.querySelectorAll('.v4-member-avatar')).map((el) => el.textContent);
    expect(avatars).toHaveLength(3);
    expect(new Set(avatars).size).toBe(3);
    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));
    markPreviewImgLoaded(await screen.findByAltText('报告第 1 页原图'));

    fireEvent.change(screen.getByLabelText('单位'), { target: { value: 'mg/dl' } });
    expect((screen.getByLabelText(/异常标记/) as HTMLSelectElement).value).toBe('normal');

    // 将已换算的血糖从 100 改为 180 mg/dL，界面自动预判为 high
    fireEvent.change(screen.getByLabelText('检查结果'), { target: { value: '180' } });
    expect((screen.getByLabelText(/异常标记/) as HTMLSelectElement).value).toBe('high');

    fireEvent.change(screen.getByLabelText(/检查日期/), { target: { value: '2026-13' } });
    fireEvent.click(screen.getByRole('button', { name: /保存并标记已核对/ }));
    expect(await screen.findByText(/检查日期无效/)).toBeTruthy();
    expect(secondMock.updateFact).not.toHaveBeenCalled();
    expect(updateFact).not.toHaveBeenCalled();
  });

  it('图片加载失败锁定保存且支持重试、仅改笔记类型不丢草稿、三名同名短姓名成员头像唯一，且 18/50 点趋势图点击列互不重叠', async () => {
    // 1. 图片未解码(naturalWidth=0)锁定保存；onError 后即使翻到第 2 页也锁定并提示切回第 1 页；重试加载成功后才解锁
    installMockV4Bridge();
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));
    fireEvent.click(await screen.findByRole('button', { name: /核对原图/ }));
    const previewImg = await screen.findByAltText('报告第 1 页原图');
    // 未触发 onLoad/naturalWidth=0 时仍禁止保存
    expect((screen.getByRole('button', { name: /保存并标记已核对/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.error(previewImg);
    expect(screen.getAllByText(/原图图片加载失败/).length).toBeGreaterThanOrEqual(1);
    expect((screen.getByRole('button', { name: /保存并标记已核对/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /重新加载原图/ }));
    await screen.findByAltText('报告第 1 页原图');
    // 第 1 页未加载完成时翻到第 2 页并让第 2 页加载，保存按钮仍锁定且提示先切回第 1 页
    fireEvent.click(screen.getByRole('button', { name: /下一页/ }));
    markPreviewImgLoaded(await screen.findByAltText('报告第 2 页原图'));
    expect((screen.getByRole('button', { name: /保存并标记已核对/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/请先切回第 1 页成功查看原图后再保存核对结果/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '切回第 1 页' }));
    markPreviewImgLoaded(await screen.findByAltText('报告第 1 页原图'));
    expect((screen.getByRole('button', { name: /保存并标记已核对/ }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    // 2. 仅修改个人记录类型（日期/内容未改）期间旧请求返回不得清空草稿
    let resolveNoteSave!: () => void;
    const delayedNote = new Promise<void>((r) => { resolveNoteSave = r; });
    const { saveNote } = installMockV4Bridge({ saveNotePromise: () => delayedNote });
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('tab', { name: /个人补充与自测/ }));
    fireEvent.change(screen.getByLabelText('记录内容'), { target: { value: '同一条血压记录' } });
    fireEvent.click(screen.getByRole('button', { name: /添加记录/ }));
    fireEvent.change(screen.getByLabelText('类型'), { target: { value: '当前用药' } });
    resolveNoteSave();
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText('记录内容') as HTMLInputElement).value).toBe('同一条血压记录');
    expect((screen.getByLabelText('类型') as HTMLSelectElement).value).toBe('当前用药');
    cleanup();

    // 3. 极短且全同名的 3 位家庭成员在窄侧栏头像全部唯一
    installMockV4Bridge();
    const prevBridge = window.healthDesktopV4!;
    const dupBootstrap = await prevBridge.bootstrap();
    if (dupBootstrap.ok) {
      const threeDupMembers = [
        { ...dupBootstrap.data.members[0]!, id: 'd1', displayName: '王刚', relation: '本人' },
        { ...dupBootstrap.data.members[0]!, id: 'd2', displayName: '王刚', relation: '配偶' },
        { ...dupBootstrap.data.members[0]!, id: 'd3', displayName: '王刚', relation: '配偶' }
      ];
      window.healthDesktopV4 = {
        ...prevBridge,
        bootstrap: async () => ({
          ok: true,
          data: {
            ...dupBootstrap.data,
            members: threeDupMembers,
            activeMemberId: 'd1'
          }
        }),
        listMembers: async () => ({ ok: true, data: threeDupMembers })
      };
    }
    render(<AppV4 />);
    await screen.findByRole('tab', { name: /检验指标与趋势/ });
    const dupAvatars = Array.from(document.querySelectorAll('.v4-member-avatar')).map((el) => el.textContent);
    expect(dupAvatars).toHaveLength(3);
    expect(new Set(dupAvatars).size).toBe(3);
    cleanup();

    // 4. 9 点窄容器保底 minWidth >= 418px，18/50 点趋势图点击列 >=44px 互不重叠，且方向键切点同步移焦点确保 Enter 打开新点
    for (const count of [9, 18, 50]) {
      const points = Array.from({ length: count }, (_, idx) => ({
        date: `2025-${String((idx % 12) + 1).padStart(2, '0')}-${String((idx % 28) + 1).padStart(2, '0')}`,
        valueText: String(4 + (idx % 3) * 0.2),
        numericValue: 4 + (idx % 3) * 0.2,
        unit: 'mmol/L',
        refLow: 3.9,
        refHigh: 6.1,
        refText: '3.9-6.1',
        abnormalFlag: 'normal' as const,
        sourceDocIds: ['doc-1'],
        needsAttention: false
      }));
      const selectedDates: string[] = [];
      const { container } = render(
        <TrendLineChart
          series={{
            seriesKey: `glu-${count}`,
            displayName: '空腹血糖',
            canonicalCode: 'metabolic-fasting-glucose',
            systemIds: ['endocrine_metabolic'],
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            points,
            hasAbnormal: false
          }}
          onSelectPoint={(pt) => selectedDates.push(pt.date)}
        />
      );
      const svg = container.querySelector('svg.v4-trend-svg') as SVGSVGElement;
      const viewBoxParts = svg.getAttribute('viewBox')!.split(' ').map(Number);
      expect(viewBoxParts[2]).toBeGreaterThanOrEqual(42 + 24 + (count - 1) * 44);
      if (count === 9) {
        expect(Number.parseInt(svg.style.minWidth || '0', 10)).toBeGreaterThanOrEqual(418);
        const pointGroups = Array.from(container.querySelectorAll('g.v4-trend-point')) as SVGGElement[];
        pointGroups[0]!.focus();
        fireEvent.keyDown(pointGroups[0]!, { key: 'ArrowRight' });
        expect(document.activeElement).toBe(pointGroups[1]!);
        fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
        expect(selectedDates).toEqual([points[1]!.date]);
      }
      const hits = Array.from(container.querySelectorAll('rect.v4-trend-point-hit'));
      expect(hits).toHaveLength(count);
      for (let i = 0; i < hits.length; i += 1) {
        const x = Number(hits[i]!.getAttribute('x'));
        const w = Number(hits[i]!.getAttribute('width'));
        const h = Number(hits[i]!.getAttribute('height'));
        expect(w).toBeGreaterThanOrEqual(44);
        expect(h).toBeGreaterThanOrEqual(44);
        if (i + 1 < hits.length) {
          const nextX = Number(hits[i + 1]!.getAttribute('x'));
          expect(x + w).toBeLessThanOrEqual(nextX + 0.01);
        }
      }
      cleanup();
    }

    // 5. waiting_auth 报告展示“需检查模型授权”与提示，绝不伪装转圈“正在读取”
    installMockV4Bridge();
    const baseBridge = window.healthDesktopV4!;
    const bootRes = await baseBridge.bootstrap();
    if (bootRes.ok) {
      window.healthDesktopV4 = {
        ...baseBridge,
        listDocuments: async () => ({
          ok: true,
          data: {
            documents: [{
              id: 'doc-wa',
              memberId: 'm1',
              displayName: 'wait-auth.pdf',
              pageCount: 1,
              docType: 'checkup',
              title: '待核密钥报告',
              organization: null,
              examDate: '2026-03-01',
              reportedSubjectName: null,
              status: 'queued',
              excluded: false,
              errorCode: 'auth_failed',
              errorMessage: '密钥无效',
              nonMedicalReason: null,
              jobStatus: 'waiting_auth',
              openAttentionCount: 0,
              suggestedMemberId: null,
              attentionReason: null,
              createdAt: '2026-03-01',
              updatedAt: '2026-03-01'
            }],
            stats: {
              totalCount: 1,
              queuedCount: 1,
              runningCount: 0,
              needsMemberCount: 0,
              needsAttentionCount: 0,
              failedCount: 0,
              readyCount: 0,
              isProcessing: false
            }
          }
        })
      };
    }
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('button', { name: /资料与整理/ }));
    expect(await screen.findByText('需检查模型授权')).toBeTruthy();
    expect(screen.getByText(/模型服务鉴权失败/)).toBeTruthy();
    expect(document.querySelector('.v4-doc-card .v4-spin')).toBeNull();
    cleanup();

    // 6. 对带有比较符(<90)且含 numericValue 的条目只修改检查日期时，绝不清空 numericValue 为 null
    const mockCompRes = installMockV4Bridge();
    const baseBridgeComp = window.healthDesktopV4!;
    const compBoot = await baseBridgeComp.bootstrap();
    if (compBoot.ok) {
      const compOverview = await baseBridgeComp.getMemberOverview('m1');
      if (compOverview.ok) {
        const compLab = {
          ...compOverview.data.labResults[0]!,
          id: 'lab-comp-lt90',
          rawName: '甲状腺抗体',
          displayName: '甲状腺抗体',
          valueText: '<90',
          numericValue: 90,
          unit: 'IU/mL',
          refLow: null,
          refHigh: 100,
          refText: '<100',
          abnormalFlag: 'normal' as const,
          needsAttention: false
        };
        window.healthDesktopV4 = {
          ...baseBridgeComp,
          getMemberOverview: async () => ({
            ok: true as const,
            data: { ...compOverview.data, labResults: [compLab], attentionItems: [] }
          })
        };
      }
    }
    render(<AppV4 />);
    fireEvent.click(await screen.findByRole('tab', { name: /检验指标与趋势/ }));
    fireEvent.click(await screen.findByRole('button', { name: /核对原图|查看\/修改/ }));
    markPreviewImgLoaded(await screen.findByAltText('报告第 1 页原图'));
    fireEvent.change(screen.getByLabelText(/检查日期/), { target: { value: '2026-04-01' } });
    fireEvent.click(screen.getByRole('button', { name: /保存并标记已核对/ }));
    await waitFor(() => expect(mockCompRes.updateFact).toHaveBeenCalled());
    const lastCall = mockCompRes.updateFact.mock.calls.at(-1)?.[0];
    expect(lastCall).toMatchObject({ kind: 'lab_result', id: 'lab-comp-lt90', examDate: '2026-04-01' });
    expect((lastCall as Record<string, unknown>).numericValue).not.toBeNull();
    cleanup();

    // 7. 若升级继承 reduceMotion=true，挂载时应用 .app-shell.reduce-motion 与 data-reduce-motion="true"
    installMockV4Bridge();
    const rmBridge = window.healthDesktopV4!;
    const origBoot = rmBridge.bootstrap.bind(rmBridge);
    window.healthDesktopV4 = {
      ...rmBridge,
      bootstrap: async () => {
        const res = await origBoot();
        return res.ok ? { ok: true as const, data: { ...res.data, reduceMotion: true } } : res;
      }
    };
    render(<AppV4 />);
    await waitFor(() => {
      expect(document.querySelector('.app-shell.reduce-motion')).not.toBeNull();
      expect(document.documentElement.dataset.reduceMotion).toBe('true');
    });
    cleanup();
    expect(document.documentElement.dataset.reduceMotion).toBe('false');

    // 8. 无 sourceRefMap 时，自包含 doc:<id>#p<page> 引用也能解析出可读报告名与页码，且在首页行动项展开区实际展示依据与个人安排
    const noSnapDoc = {
      id: 'doc-ns-1',
      displayName: '2025体检报告.pdf',
      docType: 'checkup' as const,
      title: '年度综合体检',
      organization: '仁济医院',
      department: null,
      examDate: '2025-05-01',
      pageCount: 6,
      status: 'ready' as const,
      labCount: 1,
      abnormalLabCount: 0,
      findingCount: 0,
      attentionFindingCount: 0
    };
    expect(resolveSourceRefLabels(['doc:doc-ns-1#p2'], undefined, [noSnapDoc])).toEqual([
      '2025-05-01 年度综合体检 第2页'
    ]);

    installMockV4Bridge();
    const nsBridge = window.healthDesktopV4!;
    const origNsOverview = nsBridge.getMemberOverview.bind(nsBridge);
    window.healthDesktopV4 = {
      ...nsBridge,
      getMemberOverview: async (memberId) => {
        const res = await origNsOverview(memberId);
        if (!res.ok) return res;
        return {
          ok: true as const,
          data: {
            ...res.data,
            publishedAssessment: null,
            documents: [noSnapDoc],
            actions: [
              {
                id: 'act-ns-ui-1',
                memberId: res.data.member.id,
                actionKey: 'legacy-act-ns-ui-1',
                domain: 'review',
                isTopPriority: true,
                title: '核对甲状腺超声复查',
                firstStep: '携带超声单前往内分泌科',
                timing: '半年后',
                department: '内分泌科',
                caution: null,
                sourceRefs: ['doc:doc-ns-1#p2'],
                status: 'open',
                userScheduleText: '2026-08-15',
                updatedAt: '2026-04-01T00:00:00Z'
              }
            ]
          }
        };
      }
    };
    render(<AppV4 />);
    const actionBtn = await screen.findByRole('button', { name: /^核对甲状腺超声复查$/ });
    const actionRow = actionBtn.closest('.v4-action-row') as HTMLElement;
    expect(actionRow).not.toBeNull();
    expect(actionRow.textContent).toContain('安排：2026-08-15');
    fireEvent.click(actionBtn);
    await waitFor(() => {
      expect(actionRow.textContent).toContain('依据：2025-05-01 年度综合体检 第2页');
    });
    cleanup();

    // 9. 三套人体图谱变体选择与环绕微状态卡：男女儿童自动区分、无需悬停直出关注结论且点击直达详情
    expect(selectBodyAtlasVariant({ birthYear: 2019, genderContext: '男', relation: '儿子' }, 2026)).toBe('child');
    expect(selectBodyAtlasVariant({ birthYear: null, genderContext: null, relation: '母亲' }, 2026)).toBe('female');
    expect(selectBodyAtlasVariant({ birthYear: 1988, genderContext: '女', relation: '老婆' }, 2026)).toBe('female');
    expect(selectBodyAtlasVariant({ birthYear: 1964, genderContext: '男', relation: '父亲' }, 2026)).toBe('male');
    expect(selectBodyAtlasVariant({ birthYear: null, genderContext: null, relation: '本人' }, 2026)).toBe('male');

    const pickedSystems: string[] = [];
    const sampleSystems = [
      {
        systemId: 'cardiovascular',
        status: 'attention' as const,
        headline: '低密度脂蛋白偏高需饮食配合复查',
        summary: '摘要',
        keyFacts: ['LDL 4.1 mmol/L'],
        advice: '3个月后复查',
        sourceRefs: ['D1#p1']
      },
      {
        systemId: 'respiratory',
        status: 'normal' as const,
        headline: '双肺纹理清晰平稳',
        summary: '平稳',
        keyFacts: [],
        advice: null,
        sourceRefs: []
      }
    ];
    const { rerender } = render(
      <BodyHealthMap
        systems={sampleSystems}
        member={{ birthYear: 1988, genderContext: '女', relation: '老婆' }}
        onSelectSystem={(id) => pickedSystems.push(id)}
      />
    );
    expect(screen.getByAltText('成年女性人体器官分布示意图')).toBeTruthy();
    expect(screen.getByText('低密度脂蛋白偏高需饮食配合复查')).toBeTruthy();
    expect(screen.queryByText('双肺纹理清晰平稳')).toBeNull();
    // 默认静止态不渲染器官点与连接线，悬停或聚焦对应器官后才显示单点
    expect(document.querySelectorAll('.v4-body-dot.is-visible').length).toBe(0);
    expect(document.querySelectorAll('.v4-body-atlas__connectors path').length).toBe(0);

    const cardioCard = screen.getByRole('button', { name: /心血管与血脂血压，需关注：低密度脂蛋白偏高需饮食配合复查/ });
    fireEvent.mouseEnter(cardioCard);
    expect(document.querySelectorAll('.v4-body-dot.is-visible').length).toBe(1);
    fireEvent.mouseLeave(cardioCard);
    expect(document.querySelectorAll('.v4-body-dot.is-visible').length).toBe(0);

    fireEvent.click(cardioCard);
    expect(pickedSystems).toEqual(['cardiovascular']);

    rerender(
      <BodyHealthMap
        systems={sampleSystems}
        member={{ birthYear: 2019, genderContext: '男', relation: '儿子' }}
        onSelectSystem={(id) => pickedSystems.push(id)}
      />
    );
    expect(screen.getByAltText('儿童少年人体器官分布示意图')).toBeTruthy();
    cleanup();
  });

  it('模型设置支持双模式切换、国内厂商预设与纯文本提醒、自由模型输入及本机 CLI 免 Key 保存与高级路径参数', async () => {
    const { saveAndTestAiSettings } = installMockV4Bridge({
      detectedClis: [
        {
          id: 'codex',
          label: 'Codex CLI',
          installed: true,
          executablePath: '/usr/local/bin/codex',
          version: '0.160.1',
          diagnostic: null
        },
        {
          id: 'antigravity',
          label: 'Antigravity CLI',
          installed: true,
          executablePath: '/usr/local/bin/agy',
          version: '1.2.0',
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
      ]
    });
    render(<AppV4 />);

    fireEvent.click(await screen.findByRole('button', { name: /Google Gemini API/ }));
    expect(await screen.findByRole('dialog', { name: '模型连接设置' })).toBeTruthy();

    // 1. API 模式下点击国内厂商预设（DeepSeek）、点选推荐模型胶囊、输入 deepseek-v4-pro 触发纯文本不可读图提醒、自由输入自定义模型
    const httpTab = screen.getByRole('tab', { name: /云端 \/ 本地 API/ });
    const cliTab = screen.getByRole('tab', { name: /本机订阅 CLI/ });
    expect(httpTab.getAttribute('aria-selected')).toBe('true');
    expect(cliTab.getAttribute('aria-selected')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: /DeepSeek（深度求索）/ }));
    const modelInput = screen.getByLabelText('读图与提取主模型') as HTMLInputElement;
    expect(modelInput.value).toBe('deepseek-flash');

    fireEvent.click(screen.getByRole('button', { name: /DeepSeek V4 Pro/ }));
    expect(modelInput.value).toBe('deepseek-v4-pro');
    expect(screen.getByText(/属于纯文本模型，无法直接读取体检图片或扫描件/)).toBeTruthy();

    fireEvent.change(modelInput, { target: { value: 'custom-vision-model-2026' } });
    expect(modelInput.value).toBe('custom-vision-model-2026');
    expect(screen.queryByText(/属于纯文本模型，无法直接读取体检图片或扫描件/)).toBeNull();

    // 点击腾讯混元 (TokenHub) 验证 hy4-flash / hy4，百度千帆验证 ernie-4.5-turbo-vl，硅基流动验证移除 GLM-4.6V
    fireEvent.click(screen.getByRole('button', { name: /腾讯混元 \(TokenHub\)/ }));
    expect(modelInput.value).toBe('hy4-flash');
    fireEvent.click(screen.getByRole('button', { name: /Hunyuan HY4.*旗舰多模态通用模型/ }));
    expect(modelInput.value).toBe('hy4');

    fireEvent.click(screen.getByRole('button', { name: /百度千帆/ }));
    fireEvent.click(screen.getByRole('button', { name: /ERNIE 4\.5 Turbo VL/ }));
    expect(modelInput.value).toBe('ernie-4.5-turbo-vl');

    fireEvent.click(screen.getByRole('button', { name: /硅基流动 SiliconFlow/ }));
    expect(modelInput.value).toBe('Qwen/Qwen3-VL-32B-Instruct');
    expect(screen.queryByRole('button', { name: /GLM-4\.6V/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /阿里云通义千问（百炼）/ }));
    expect(modelInput.value).toBe('qwen3.5-plus');
    fireEvent.click(screen.getByRole('button', { name: /Qwen3 VL Plus/ }));
    expect(modelInput.value).toBe('qwen3-vl-plus');

    // 2. 切换至「本机订阅 CLI」tab，展示已检测 CLI 徽章，验证切换 CLI 保留已清空的模型草稿（Codex #13）
    fireEvent.click(cliTab);
    expect(cliTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: /本机订阅 CLI/ })).toBeTruthy();
    expect(screen.getByText('已安装 0.160.1')).toBeTruthy();
    expect(screen.getByText('已安装 1.2.0')).toBeTruthy();
    expect(screen.getAllByText('未检测到').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByLabelText(/API Key/)).toBeNull();

    // 切到 Antigravity CLI 后点「跟随默认」清空模型，再切到 Codex CLI 后切回 Antigravity CLI 必须保留空草稿不被默认覆盖
    fireEvent.click(screen.getByRole('button', { name: /Antigravity CLI/ }));
    const cliModelInput = screen.getByLabelText('指定模型（可选）') as HTMLInputElement;
    expect(cliModelInput.value).toBe('gemini-4-neon-high');
    fireEvent.click(screen.getByRole('button', { name: /跟随默认/ }));
    expect(cliModelInput.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /Codex CLI/ }));
    expect((screen.getByLabelText('指定模型（可选）') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /Antigravity CLI/ }));
    expect((screen.getByLabelText('指定模型（可选）') as HTMLInputElement).value).toBe('');

    // 切回 Codex CLI 并展开高级 CLI 参数：验证自定义路径输入框与并发上限（1–4）
    fireEvent.click(screen.getByRole('button', { name: /Codex CLI/ }));
    fireEvent.click(screen.getByRole('button', { name: /高级 CLI 参数/ }));
    const cliPathInput = screen.getByLabelText('自定义可执行文件路径（可选）') as HTMLInputElement;
    const concInput = screen.getByLabelText('并发数（1–4）') as HTMLInputElement;
    expect(concInput.max).toBe('4');
    fireEvent.change(cliPathInput, { target: { value: '/usr/local/bin/codex' } });
    fireEvent.change(concInput, { target: { value: '6' } });
    expect(concInput.value).toBe('4');

    fireEvent.click(screen.getByRole('button', { name: /保存并测试连接/ }));
    await waitFor(() => expect(saveAndTestAiSettings).toHaveBeenCalledTimes(1));
    const submitted = saveAndTestAiSettings.mock.calls[0]![0];
    expect(submitted).toMatchObject({
      protocol: 'cli_agent',
      baseUrl: 'cli://codex',
      model: '',
      concurrency: 4,
      cliExecutablePath: '/usr/local/bin/codex',
      runConnectionTest: true
    });
    expect(submitted.apiKey).toBeUndefined();
    expect((await screen.findAllByText(/连接测试通过/)).length).toBeGreaterThanOrEqual(1);
  });

  it('打开模型设置弹窗后异步 getAiSettings 返回最新 detectedClis 实时刷新本机 CLI 徽章', async () => {
    let resolveFreshSettings!: (res: Awaited<ReturnType<HealthDesktopV4Bridge['getAiSettings']>>) => void;
    const pendingSettings = new Promise<Awaited<ReturnType<HealthDesktopV4Bridge['getAiSettings']>>>((resolve) => {
      resolveFreshSettings = resolve;
    });

    installMockV4Bridge({
      detectedClis: [
        { id: 'codex', label: 'Codex CLI', installed: false, executablePath: null, version: null, diagnostic: null },
        { id: 'antigravity', label: 'Antigravity CLI', installed: false, executablePath: null, version: null, diagnostic: null }
      ],
      getAiSettingsImpl: () => pendingSettings
    });
    render(<AppV4 />);

    // 点击顶部设置按钮立即打开弹窗并异步拉取最新本机 CLI 检测状态
    fireEvent.click(await screen.findByRole('button', { name: /Google Gemini API/ }));
    expect(await screen.findByRole('dialog', { name: '模型连接设置' })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /本机订阅 CLI/ }));
    expect(screen.queryByText('已安装 0.160.1')).toBeNull();
    expect(screen.getAllByText('未检测到').length).toBeGreaterThanOrEqual(2);

    // 异步探测返回后，无需重开弹窗即刻展示最新已安装徽章
    resolveFreshSettings({
      ok: true,
      data: {
        configured: true,
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3.8-flash',
        assessModel: null,
        reviewModel: null,
        concurrency: 4,
        recipientLabel: 'Google Gemini API',
        hasStoredApiKey: true,
        consentedRecipient: null,
        lastTestOk: true,
        lastTestMessage: 'ok',
        lastTestLatencyMs: 90,
        cliExecutablePath: null,
        detectedClis: [
          { id: 'codex', label: 'Codex CLI', installed: true, executablePath: '/usr/local/bin/codex', version: '0.160.1', diagnostic: null },
          { id: 'antigravity', label: 'Antigravity CLI', installed: true, executablePath: '/usr/local/bin/agy', version: '1.2.0', diagnostic: null }
        ]
      }
    });

    expect(await screen.findByText('已安装 0.160.1')).toBeTruthy();
    expect(await screen.findByText('已安装 1.2.0')).toBeTruthy();
  });
});
