// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HealthDesktopV4Bridge,
  V4BootstrapPayload,
  V4ChatMessageView,
  V4ChatStreamEventPayload,
  V4ChatThreadSummary,
  V4DetectedCliView,
  V4EventPayloadMap,
  V4MemberOverview
} from '@contracts';
import { AppV4 } from './AppV4.js';
import { getDesktopV4Bridge } from './bridge.js';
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

  const chatListeners = new Set<(payload: V4EventPayloadMap['chatStreamEvent']) => void>();
  let mockThreads: V4ChatThreadSummary[] = [
    {
      id: 'chat-m1-init',
      memberId: 'm1',
      title: '测试成员甲既有咨询',
      messageCount: 2,
      lastPreview: '之前咨询过血脂趋势',
      createdAt: '2026-03-18T10:00:00Z',
      updatedAt: '2026-03-18T10:01:00Z'
    },
    ...(options?.twoMembers
      ? [{
        id: 'chat-m2-init',
        memberId: 'm2',
        title: '测试成员乙历史咨询',
        messageCount: 1,
        lastPreview: '配偶的专属饮食问答',
        createdAt: '2026-03-18T11:00:00Z',
        updatedAt: '2026-03-18T11:01:00Z'
      }]
      : [])
  ];
  let mockMessages: V4ChatMessageView[] = [
    {
      id: 'cm-m1-u1',
      threadId: 'chat-m1-init',
      memberId: 'm1',
      role: 'user',
      content: '以前问过一次血脂',
      attachments: [],
      citations: [],
      modelId: null,
      status: 'completed',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: '2026-03-18T10:00:00Z'
    },
    {
      id: 'cm-m1-a1',
      threadId: 'chat-m1-init',
      memberId: 'm1',
      role: 'assistant',
      content: '成员甲的血脂参考说明[D1#p1]',
      attachments: [],
      citations: [{
        ref: 'D1#p1',
        targetType: 'document_page',
        documentId: 'doc-1',
        pageNumber: 1,
        label: '2026-03-18 血脂化验 第1页'
      }],
      modelId: 'gemini-3.8-flash',
      status: 'completed',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: '2026-03-18T10:01:00Z'
    },
    ...(options?.twoMembers
      ? [{
        id: 'cm-m2-u1',
        threadId: 'chat-m2-init',
        memberId: 'm2',
        role: 'user' as const,
        content: '配偶的专属营养问题',
        attachments: [],
        citations: [],
        modelId: null,
        status: 'completed' as const,
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: false,
        createdAt: '2026-03-18T11:00:00Z'
      }]
      : [])
  ];

  const listChatThreads = vi.fn(async (memberId: string) => ({
    ok: true as const,
    data: mockThreads.filter((t) => t.memberId === memberId)
  }));
  const getChatThread = vi.fn(async (input: { memberId: string; threadId: string }) => {
    const thread = mockThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
    if (!thread) {
      return { ok: false as const, error: { code: 'THREAD_NOT_FOUND', message: '未找到会话', retryable: false } };
    }
    return {
      ok: true as const,
      data: { thread, messages: mockMessages.filter((m) => m.threadId === input.threadId), isStreaming: false }
    };
  });
  const createChatThread = vi.fn(async (input: { memberId: string; title?: string }) => {
    const now = new Date().toISOString();
    const created: V4ChatThreadSummary = {
      id: `chat-new-${Date.now()}`,
      memberId: input.memberId,
      title: input.title ?? '新健康咨询',
      messageCount: 0,
      lastPreview: null,
      createdAt: now,
      updatedAt: now
    };
    mockThreads = [created, ...mockThreads];
    return { ok: true as const, data: created };
  });
  const deleteChatThread = vi.fn(async (input: { memberId: string; threadId: string }) => {
    const owns = mockThreads.some((t) => t.id === input.threadId && t.memberId === input.memberId);
    if (!owns) {
      return { ok: true as const, data: { deleted: false } };
    }
    mockThreads = mockThreads.filter((t) => t.id !== input.threadId);
    mockMessages = mockMessages.filter((m) => m.threadId !== input.threadId);
    return { ok: true as const, data: { deleted: true } };
  });
  const sendChatMessage = vi.fn<HealthDesktopV4Bridge['sendChatMessage']>(async (input) => {
    const targetThread = input.threadId
      ? mockThreads.find((t) => t.id === input.threadId) ?? mockThreads[0]!
      : mockThreads.find((t) => t.memberId === input.memberId)!;
    const now = new Date().toISOString();
    const uMsg: V4ChatMessageView = {
      id: `u-${Date.now()}`,
      threadId: targetThread.id,
      memberId: input.memberId,
      role: 'user',
      content: input.text,
      attachments: [],
      citations: [],
      modelId: null,
      status: 'completed',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: now
    };
    const aMsg: V4ChatMessageView = {
      id: `a-${Date.now()}`,
      threadId: targetThread.id,
      memberId: input.memberId,
      role: 'assistant',
      content: '',
      attachments: [],
      citations: [],
      modelId: 'gemini-3.8-flash',
      status: 'streaming',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: now
    };
    mockMessages = [...mockMessages, uMsg, aMsg];
    setTimeout(() => {
      const completed: V4ChatMessageView = {
        ...aMsg,
        content: '建议先对照报告页码确认血脂数值变化[D1#p1]，再调整日常饮食。',
        citations: [{
          ref: 'D1#p1',
          targetType: 'document_page',
          documentId: 'doc-1',
          pageNumber: 1,
          label: '2026-03-18 血脂化验 第1页'
        }],
        status: 'completed'
      };
      mockMessages = mockMessages.map((m) => (m.id === completed.id ? completed : m));
      for (const l of chatListeners) {
        l({
          memberId: input.memberId,
          threadId: targetThread.id,
          messageId: completed.id,
          phase: 'completed',
          message: completed
        });
      }
    }, 10);
    return {
      ok: true as const,
      data: { thread: targetThread, userMessage: uMsg, assistantMessage: aMsg }
    };
  });

  const abortChatStream = vi.fn(async (_input: { memberId: string; threadId: string }) => ({
    ok: true as const,
    data: { aborted: false }
  }));
  const getChatAttachment = vi.fn(async (input: { memberId: string; threadId: string; attachmentId: string }) => ({
    ok: true as const,
    data: {
      attachmentId: input.attachmentId,
      mimeType: 'image/jpeg' as const,
      dataUrl: 'data:image/jpeg;base64,FULLRESMOCK'
    }
  }));
  const extractChatNotes = vi.fn(async (input: { memberId: string; threadId: string }) => ({
    ok: true as const,
    data: {
      memberId: input.memberId,
      threadId: input.threadId,
      modelId: 'gemini-3.8-flash',
      items: [
        {
          kind: '症状与习惯' as const,
          effectiveDate: '2026-03-18',
          content: '近两周熬夜加班后偶发晨起头晕，晚餐饮食偏咸'
        },
        {
          kind: '居家自测' as const,
          effectiveDate: '2026-03-18',
          content: '居家自测静息血压 136/86 mmHg'
        }
      ] as Array<{ kind: '症状与习惯' | '居家自测' | '当前用药' | '既往史' | '过敏史'; effectiveDate: string; content: string }>,
      reasonIfEmpty: null as string | null
    }
  }));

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
    listChatThreads,
    getChatThread,
    createChatThread,
    deleteChatThread,
    sendChatMessage,
    abortChatStream,
    getChatAttachment,
    pickChatImages: vi.fn(async () => ({ ok: true as const, data: [] })),
    extractChatNotes,
    onDocumentUpdated: () => () => {},
    onJobUpdated: () => () => {},
    onAssessmentUpdated: () => () => {},
    onChatStreamEvent: (listener) => {
      chatListeners.add(listener);
      return () => chatListeners.delete(listener);
    }
  };

  return {
    updateFact,
    processAll,
    saveAndTestAiSettings,
    deleteNote,
    saveNote,
    reassignDocument,
    sendChatMessage,
    extractChatNotes,
    getChatAttachment,
    emitChatStreamEvent: (payload: V4ChatStreamEventPayload) => {
      for (const l of chatListeners) l(payload);
    }
  };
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

  it('AI 健康助手右侧抽屉支持流式问答、证据跳转原图、大模型提炼个人状态记入记录及切成员严格隔离会话与草稿', async () => {
    const { saveNote, sendChatMessage, extractChatNotes } = installMockV4Bridge({ twoMembers: true });
    render(<AppV4 />);

    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    // 1. 打开右侧 AI 健康助手并确认自动展示成员甲的既有咨询记录、传图上限 10 张及全屏展开/退出能力
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText(/以前问过一次血脂/)).toBeTruthy();
    expect(screen.getByText(/成员甲的血脂参考说明/)).toBeTruthy();
    expect(screen.getByText('传图 (0/10)')).toBeTruthy();

    const chatPanel = document.querySelector('.v4-chat-panel');
    expect(chatPanel?.classList.contains('is-fullscreen')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '展开全屏' }));
    expect(chatPanel?.classList.contains('is-fullscreen')).toBe(true);
    expect(screen.getByRole('button', { name: '退出全屏' }).getAttribute('aria-pressed')).toBe('true');

    // Esc 退出全屏，再展开后点击退出按钮也可恢复侧边栏
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(chatPanel?.classList.contains('is-fullscreen')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '展开全屏' }));
    expect(chatPanel?.classList.contains('is-fullscreen')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }));
    expect(chatPanel?.classList.contains('is-fullscreen')).toBe(false);

    // 2. 在成员甲输入框暂存草稿后切换至成员乙：展示成员乙专属历史且草稿严格隔离
    const m1Input = screen.getByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    fireEvent.change(m1Input, { target: { value: '成员甲未发送草稿' } });

    fireEvent.click(screen.getByRole('button', { name: /测试成员乙/ }));
    expect(await screen.findByText(/配偶的专属营养问题/)).toBeTruthy();
    expect(screen.queryByText(/以前问过一次血脂/)).toBeNull();
    const m2Input = screen.getByLabelText('向 测试成员乙 的健康助手提问') as HTMLTextAreaElement;
    expect(m2Input.value).toBe('');

    // 切回成员甲：草稿完整保留，发送后流式返回结果并可点击 [D1#p1] 跳转原图与一键记入记录
    fireEvent.click(screen.getByRole('button', { name: /测试成员甲/ }));
    const m1InputBack = await screen.findByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    expect(m1InputBack.value).toBe('成员甲未发送草稿');

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/建议先对照报告页码确认血脂数值变化/)).toBeTruthy();

    // 点击“记入个人记录”先请求大模型提炼个人状态，弹出确认框并支持勾选/修改后再写入 member_notes
    const saveNoteBtns = screen.getAllByRole('button', { name: /记入个人记录/ });
    fireEvent.click(saveNoteBtns[saveNoteBtns.length - 1]!);
    await waitFor(() => expect(extractChatNotes).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('dialog', { name: '确认记入个人记录' })).toBeTruthy();
    expect(screen.getByText('确认记入 测试成员甲 的个人记录')).toBeTruthy();
    expect(saveNote).not.toHaveBeenCalled();

    // 候选默认不勾选，须由用户手动勾选确认后才允许保存，避免未经确认误写健康记录
    expect((screen.getByRole('button', { name: '确认记入（已选 0 条）' }) as HTMLButtonElement).disabled).toBe(true);
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkboxes[0]!);
    const textareas = screen.getAllByLabelText('提炼记录内容') as HTMLTextAreaElement[];
    fireEvent.change(textareas[0]!, { target: { value: '近两周熬夜后偶有晨起头晕，晚餐口味偏咸' } });

    fireEvent.click(screen.getByRole('button', { name: '确认记入（已选 1 条）' }));
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));
    expect(saveNote).toHaveBeenCalledWith({
      memberId: 'm1',
      kind: '症状与习惯',
      effectiveDate: '2026-03-18',
      content: '近两周熬夜后偶有晨起头晕，晚餐口味偏咸'
    });
    expect(screen.getAllByText('已记入记录').length).toBeGreaterThanOrEqual(1);

    // 若补充新消息且大模型判定未发现新个人状态，不写入记录并展示温和提示
    extractChatNotes.mockResolvedValueOnce({
      ok: true,
      data: {
        memberId: 'm1',
        threadId: 'chat-m1-init',
        modelId: 'gemini-3.8-flash',
        items: [],
        reasonIfEmpty: '这段对话未发现需要新增的个人近期状态或习惯信息'
      }
    });
    const m1InputMore = screen.getByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    fireEvent.change(m1InputMore, { target: { value: '谢谢' } });
    const secondSendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(m1InputMore.value).toBe('谢谢');
    expect(secondSendBtn.disabled).toBe(false);
    fireEvent.click(secondSendBtn);
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(2));
    const headerExtractBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: '从本次对话提炼个人记录' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(headerExtractBtn);
    await waitFor(() => expect(extractChatNotes).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('这段对话未发现需要新增的个人近期状态或习惯信息')).toBeTruthy();
    expect(saveNote).toHaveBeenCalledTimes(1);

    // 点击 [D1#p1] 角标打开原图对照抽屉（弹窗层浮于对话面板之上）；点击越界页码仅提示不打开
    const citeButtons = screen.getAllByRole('button', { name: 'D1#p1' });
    fireEvent.click(citeButtons[citeButtons.length - 1]!);
    expect(await screen.findByRole('dialog', { name: '原图对照与微调' })).toBeTruthy();
  });

  it('回归：乱序流事件合并、切成员作废提炼弹窗、部分保存保留失败编辑项、[N1] 笔记高亮与按需读大图', async () => {
    const { saveNote, sendChatMessage, extractChatNotes, getChatAttachment, emitChatStreamEvent } = installMockV4Bridge({ twoMembers: true });
    const origGetChatThread = window.healthDesktopV4!.getChatThread;
    window.healthDesktopV4!.getChatThread = vi.fn(async (input) => {
      const base = await origGetChatThread(input);
      if (base.ok && input.threadId === 'chat-m1-init') {
        return {
          ok: true as const,
          data: {
            ...base.data,
            messages: [
              ...base.data.messages.slice(0, 1),
              {
                ...base.data.messages[1]!,
                content: '结合您的早起自测血压[N1]继续稳住作息。',
                attachments: [{
                  id: 'att-hist-1',
                  displayName: 'bp-photo.jpg',
                  mimeType: 'image/jpeg' as const,
                  dataUrl: 'data:image/jpeg;base64,THUMBMOCK'
                }],
                citations: [{
                  ref: 'N1',
                  targetType: 'note' as const,
                  noteId: 'note-init-1',
                  label: '居家自测：早晨空腹血压 122/78'
                }]
              }
            ]
          }
        };
      }
      return base;
    });

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    try {
      render(<AppV4 />);
      expect(await screen.findByText('整体基本平稳')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
      expect(await screen.findByText(/结合您的早起自测血压/)).toBeTruthy();

      // 1. 全屏时 .sidebar 和 .app-main 设置 inert，按需点击缩略图加载高清大图
      fireEvent.click(screen.getByRole('button', { name: '展开全屏' }));
      expect((document.querySelector('.sidebar') as HTMLElement | null)?.inert).toBe(true);
      expect((document.querySelector('.app-main') as HTMLElement | null)?.inert).toBe(true);

      fireEvent.click(document.querySelector<HTMLButtonElement>('.v4-chat-thumb-btn')!);
      await waitFor(() => expect(getChatAttachment).toHaveBeenCalledWith({
        memberId: 'm1',
        threadId: 'chat-m1-init',
        attachmentId: 'att-hist-1'
      }));
      const lightbox = await screen.findByRole('dialog', { name: 'bp-photo.jpg' });
      await waitFor(() => {
        expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,FULLRESMOCK');
      });
      fireEvent.click(screen.getByRole('button', { name: '关闭大图预览' }));

      // 2. 桌面宽屏下点击 [N1] 引用退出全屏、切至个人补充记录标签并高亮对应笔记卡片
      fireEvent.click(screen.getByRole('button', { name: 'N1' }));
      expect(document.querySelector('.v4-chat-panel')?.classList.contains('is-fullscreen')).toBe(false);
    expect(await screen.findByText('早晨空腹血压 122/78')).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelector('.v4-note-highlight')?.textContent).toContain('早晨空腹血压 122/78');
    });

    // 3. 乱序流式事件（delta 与 completed 先于 sendChatMessage ACK 到达）不丢字、不重复气泡
    sendChatMessage.mockImplementationOnce(async (input) => {
      const uMsg: V4ChatMessageView = {
        id: 'u-ooo-1',
        threadId: 'chat-m1-init',
        memberId: input.memberId,
        role: 'user',
        content: input.text,
        attachments: [],
        citations: [],
        modelId: null,
        status: 'completed',
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: false,
        createdAt: new Date().toISOString()
      };
      const aMsg: V4ChatMessageView = {
        id: 'a-ooo-1',
        threadId: 'chat-m1-init',
        memberId: input.memberId,
        role: 'assistant',
        content: '',
        attachments: [],
        citations: [],
        modelId: 'gemini-3.8-flash',
        status: 'streaming',
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: false,
        createdAt: new Date().toISOString()
      };
      emitChatStreamEvent({
        memberId: input.memberId,
        threadId: 'chat-m1-init',
        messageId: 'a-ooo-1',
        phase: 'delta',
        deltaText: '乱序先行段'
      });
      emitChatStreamEvent({
        memberId: input.memberId,
        threadId: 'chat-m1-init',
        messageId: 'a-ooo-1',
        phase: 'completed',
        message: { ...aMsg, content: '乱序终态完整回答', status: 'completed' }
      });
      return {
        ok: true as const,
        data: {
          thread: {
            id: 'chat-m1-init',
            memberId: 'm1',
            title: '血脂管理咨询',
            messageCount: 4,
            lastPreview: '乱序终态完整回答',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          userMessage: uMsg,
          assistantMessage: aMsg
        }
      };
    });
    const m1Input = screen.getByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    fireEvent.change(m1Input, { target: { value: '乱序问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('乱序终态完整回答')).toBeTruthy();
    expect(screen.getAllByText('乱序终态完整回答')).toHaveLength(1);

    // 4. 手动勾选两条待存记录，确认保存时第 2 条抛异常时仅保留失败项及编辑文本，重试仅补存第 2 条
    const extractBtn = screen.getByRole('button', { name: '从本次对话提炼个人记录' });
    fireEvent.click(extractBtn);
    expect(await screen.findByRole('dialog', { name: '确认记入个人记录' })).toBeTruthy();
    const modalCheckboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    fireEvent.click(modalCheckboxes[0]!);
    fireEvent.click(modalCheckboxes[1]!);
    const noteInputs = screen.getAllByLabelText('提炼记录内容') as HTMLTextAreaElement[];
    fireEvent.change(noteInputs[1]!, { target: { value: '居家静息血压 136/86 mmHg（手动微调）' } });

    saveNote
      .mockResolvedValueOnce({
        ok: true as const,
        data: {
          id: 'note-ok-1',
          memberId: 'm1',
          kind: '症状与习惯',
          effectiveDate: '2026-03-18',
          content: '近两周熬夜加班后偶发晨起头晕，晚餐饮食偏咸',
          createdAt: '2026-03-18'
        }
      })
      .mockRejectedValueOnce(new Error('写入第2条异常'));

    fireEvent.click(screen.getByRole('button', { name: '确认记入（已选 2 条）' }));
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(2));
    // 弹窗仍然存在，且仅剩第 2 条未保存的微调项
    expect(screen.getByRole('dialog', { name: '确认记入个人记录' })).toBeTruthy();
    const remainingTextareas = screen.getAllByLabelText('提炼记录内容') as HTMLTextAreaElement[];
    expect(remainingTextareas).toHaveLength(1);
    expect(remainingTextareas[0]!.value).toBe('居家静息血压 136/86 mmHg（手动微调）');

    // 重试只补存失败的第 2 条后关闭弹窗
    fireEvent.click(screen.getByRole('button', { name: '确认记入（已选 1 条）' }));
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认记入个人记录' })).toBeNull());

    // 5. 提炼请求进行中关闭抽屉并重开、或切换成员，旧提炼结果落地后绝不串台弹出
    let resolveDeferredClose!: (val: Awaited<ReturnType<typeof extractChatNotes>>) => void;
    extractChatNotes.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveDeferredClose = resolve;
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '从本次对话提炼个人记录' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭健康对话助手' }));
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    resolveDeferredClose({
      ok: true as const,
      data: {
        memberId: 'm1',
        threadId: 'chat-m1-init',
        modelId: 'gemini-3.8-flash',
        items: [{ kind: '既往史', effectiveDate: '2026-03-18', content: '关闭期间过期的提炼结果' }],
        reasonIfEmpty: null
      }
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认记入个人记录' })).toBeNull());

    let resolveDeferredExtract!: (val: Awaited<ReturnType<typeof extractChatNotes>>) => void;
    extractChatNotes.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveDeferredExtract = resolve;
      })
    );
    fireEvent.click(await screen.findByRole('button', { name: '从本次对话提炼个人记录' }));
    fireEvent.click(screen.getByRole('button', { name: /测试成员乙/ }));
    expect(await screen.findByText(/配偶的专属营养问题/)).toBeTruthy();
    resolveDeferredExtract({
      ok: true as const,
      data: {
        memberId: 'm1',
        threadId: 'chat-m1-init',
        modelId: 'gemini-3.8-flash',
        items: [{ kind: '既往史', effectiveDate: '2026-03-18', content: '不应在成员乙名下弹窗' }],
        reasonIfEmpty: null
      }
    });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认记入个人记录' })).toBeNull());
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });

  it('回归：同意弹窗作用域交错不误执行、越界页码拦截与原图灯箱 Tab 焦点闭环', async () => {
    const { processAll, sendChatMessage } = installMockV4Bridge();
    const origGetChatThread = window.healthDesktopV4!.getChatThread;
    window.healthDesktopV4!.getChatThread = vi.fn(async (input) => {
      const base = await origGetChatThread(input);
      if (base.ok && input.threadId === 'chat-m1-init') {
        return {
          ok: true as const,
          data: {
            ...base.data,
            messages: [
              ...base.data.messages.slice(0, 1),
              {
                ...base.data.messages[1]!,
                content: '参考越界页[D1#p99]。',
                attachments: [{
                  id: 'att-lb-1',
                  displayName: 'lb-photo.jpg',
                  mimeType: 'image/jpeg' as const,
                  dataUrl: 'data:image/jpeg;base64,THUMBMOCK'
                }],
                citations: [{
                  ref: 'D1#p99',
                  targetType: 'document_page' as const,
                  documentId: 'doc-1',
                  pageNumber: 99,
                  label: '越界页面'
                }]
              }
            ]
          }
        };
      }
      return base;
    });

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText(/参考越界页/)).toBeTruthy();

    // 1. 点击越界页码 [D1#p99] 仅提示越界，不打开原图对照抽屉
    fireEvent.click(screen.getByRole('button', { name: 'D1#p99' }));
    expect(await screen.findByText(/超出档案实际页数/)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '原图对照与微调' })).toBeNull();

    // 2. 打开原图灯箱后，按 Tab 不会跳出灯箱关闭按钮之外
    fireEvent.click(document.querySelector<HTMLButtonElement>('.v4-chat-thumb-btn')!);
    const lightbox = await screen.findByRole('dialog', { name: 'lb-photo.jpg' });
    const closeLbBtn = lightbox.querySelector<HTMLButtonElement>('button[aria-label="关闭大图预览"]')!;
    closeLbBtn.focus();
    const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeLbBtn);
    fireEvent.click(closeLbBtn);

    // 3. documents 与 chat 同意弹窗交错返回（无需先点取消）：先触发在途 processAll，再触发 chat 弹框，
    //    随后 processAll 返回 CONSENT_REQUIRED 覆盖弹窗文案，确认后只触发 processAll，绝不误执行旧 chat 回调
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    let resolveDelayedProcess!: (val: Awaited<ReturnType<typeof processAll>>) => void;
    processAll.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveDelayedProcess = resolve;
      })
    );
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    fireEvent.click(await screen.findByRole('button', { name: /整理全部待处理/ }));

    sendChatMessage.mockResolvedValueOnce({
      ok: false as const,
      error: {
        code: 'CONSENT_REQUIRED',
        message: '需要聊天知情同意',
        retryable: false,
        recipientLabel: 'Google Gemini API',
        endpointUrl: 'https://generativelanguage.googleapis.com/v1beta',
        endpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta',
        consentScope: 'chat'
      }
    });
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    const chatInput = await screen.findByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    fireEvent.change(chatInput, { target: { value: '需要同意的提问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('确认健康对话助手的数据发送方式')).toBeTruthy();

    resolveDelayedProcess({
      ok: false,
      error: {
        code: 'CONSENT_REQUIRED',
        message: '需要报告整理知情同意',
        retryable: false,
        recipientLabel: 'Google Gemini API',
        endpointUrl: 'https://generativelanguage.googleapis.com/v1beta',
        endpointKey: 'v4:gemini:https://generativelanguage.googleapis.com/v1beta'
      }
    });
    expect(await screen.findByText('确认本次报告解读方式')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /知情并开始整理/ }));
    await waitFor(() => expect(processAll).toHaveBeenCalledTimes(2));
    expect(sendChatMessage).toHaveBeenCalledTimes(1);
  });

  it('Round-3 回归：先到流片段与详情合并无丢失，9 个并发流全结束后空闲缓存立即压回 8 条以内', async () => {
    const { emitChatStreamEvent, sendChatMessage } = installMockV4Bridge();
    const baseGetChatThread = window.healthDesktopV4!.getChatThread;
    let detailFetchCountForT0 = 0;
    let createSeq = 0;
    window.healthDesktopV4!.createChatThread = vi.fn(async (input) => {
      createSeq += 1;
      return {
        ok: true as const,
        data: {
          id: `th-${createSeq}`,
          memberId: input.memberId,
          title: `新会话 ${createSeq}`,
          messageCount: 0,
          lastPreview: null,
          createdAt: '2026-03-18T10:05:00Z',
          updatedAt: '2026-03-18T10:05:00Z'
        }
      };
    });

    let releaseFirstDetail!: (val: Awaited<ReturnType<typeof baseGetChatThread>>) => void;
    window.healthDesktopV4!.getChatThread = vi.fn(async (input) => {
      if (input.threadId === 'th-0') {
        detailFetchCountForT0 += 1;
        if (detailFetchCountForT0 === 1) {
          return new Promise<Awaited<ReturnType<typeof baseGetChatThread>>>((resolve) => {
            releaseFirstDetail = resolve;
          });
        }
        return {
          ok: true as const,
          data: {
            thread: {
              id: 'th-0',
              memberId: 'm1',
              title: '线程 th-0',
              messageCount: 2,
              lastPreview: '回答 th-0',
              createdAt: '2026-03-18T10:00:00Z',
              updatedAt: '2026-03-18T10:01:00Z'
            },
            messages: [
              {
                id: 'u-0',
                threadId: 'th-0',
                memberId: 'm1',
                role: 'user' as const,
                content: '问题 th-0',
                attachments: [],
                citations: [],
                modelId: null,
                status: 'completed' as const,
                errorMessage: null,
                safetyFlagged: false,
                safetyNotice: null,
                redFlagDetected: false,
                createdAt: '2026-03-18T10:00:00Z'
              },
              {
                id: 'a-0',
                threadId: 'th-0',
                memberId: 'm1',
                role: 'assistant' as const,
                content: '回答 th-0',
                attachments: [],
                citations: [],
                modelId: 'gemini-3.8-flash',
                status: 'completed' as const,
                errorMessage: null,
                safetyFlagged: false,
                safetyNotice: null,
                redFlagDetected: false,
                createdAt: '2026-03-18T10:00:01Z'
              }
            ],
            isStreaming: false
          }
        };
      }
      return baseGetChatThread(input);
    });
    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [{
        id: 'th-0',
        memberId: 'm1',
        title: '线程 th-0',
        messageCount: 2,
        lastPreview: '',
        createdAt: '2026-03-18T10:00:00Z',
        updatedAt: '2026-03-18T10:00:00Z'
      }]
    }));

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    await waitFor(() => expect(window.healthDesktopV4!.getChatThread).toHaveBeenCalledWith({ memberId: 'm1', threadId: 'th-0' }));

    // 1. 同一批更新内先推 delta，再立刻返回空 streaming 详情，首段必须完整保留并与后续 delta 拼接
    await act(async () => {
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 'th-0',
        messageId: 'a-0',
        phase: 'delta',
        deltaText: '首段先到。'
      });
      releaseFirstDetail({
        ok: true,
        data: {
          thread: {
            id: 'th-0',
            memberId: 'm1',
            title: '线程 th-0',
            messageCount: 2,
            lastPreview: '',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:00:00Z'
          },
          messages: [
            {
              id: 'u-0',
              threadId: 'th-0',
              memberId: 'm1',
              role: 'user',
              content: '问题 th-0',
              attachments: [],
              citations: [],
              modelId: null,
              status: 'completed',
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:00:00Z'
            },
            {
              id: 'a-0',
              threadId: 'th-0',
              memberId: 'm1',
              role: 'assistant',
              content: '',
              attachments: [],
              citations: [],
              modelId: 'gemini-3.8-flash',
              status: 'streaming',
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:00:01Z'
            }
          ],
          isStreaming: true
        }
      });
    });
    expect(await screen.findByText('首段先到。')).toBeTruthy();

    act(() => {
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 'th-0',
        messageId: 'a-0',
        phase: 'delta',
        deltaText: '尾段续接。'
      });
    });
    expect(await screen.findByText('首段先到。尾段续接。')).toBeTruthy();

    // 2. 连开 9 个新并发生成流并全部完成，空闲线程总数必须立刻收敛回 <= 8（最旧 th-0 被淘汰，切回 th-0 会重新请求详情）
    const createdStreams: Array<{ threadId: string; msgId: string }> = [];
    for (let i = 1; i <= 9; i += 1) {
      const tid = `th-${i}`;
      const mid = `a-${i}`;
      createdStreams.push({ threadId: tid, msgId: mid });
      sendChatMessage.mockResolvedValueOnce({
        ok: true as const,
        data: {
          thread: {
            id: tid,
            memberId: 'm1',
            title: `新会话 ${i}`,
            messageCount: 2,
            lastPreview: '',
            createdAt: '2026-03-18T10:05:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          userMessage: {
            id: `u-${i}`,
            threadId: tid,
            memberId: 'm1',
            role: 'user' as const,
            content: `提问 ${i}`,
            attachments: [],
            citations: [],
            modelId: null,
            status: 'completed' as const,
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:00Z'
          },
          assistantMessage: {
            id: mid,
            threadId: tid,
            memberId: 'm1',
            role: 'assistant' as const,
            content: '',
            attachments: [],
            citations: [],
            modelId: 'gemini-3.8-flash',
            status: 'streaming' as const,
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:01Z'
          }
        }
      });

      fireEvent.click(screen.getByRole('button', { name: '开启新对话' }));
      await waitFor(() => expect(window.healthDesktopV4!.createChatThread).toHaveBeenCalledTimes(i));
      const inputBox = await screen.findByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
      fireEvent.change(inputBox, { target: { value: `提问 ${i}` } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(i));
    }

    act(() => {
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 'th-0',
        messageId: 'a-0',
        phase: 'completed',
        message: {
          id: 'a-0',
          threadId: 'th-0',
          memberId: 'm1',
          role: 'assistant',
          content: '首段先到。尾段续接。',
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'completed',
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:00:01Z'
        }
      });
      for (const s of createdStreams) {
        emitChatStreamEvent({
          memberId: 'm1',
          threadId: s.threadId,
          messageId: s.msgId,
          phase: 'completed',
          message: {
            id: s.msgId,
            threadId: s.threadId,
            memberId: 'm1',
            role: 'assistant',
            content: `完成 ${s.threadId}`,
            attachments: [],
            citations: [],
            modelId: 'gemini-3.8-flash',
            status: 'completed',
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:01Z'
          }
        });
      }
    });

    await waitFor(() => expect(screen.getByText('完成 th-9')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^线程 th-0/ }));
    await waitFor(() => expect(detailFetchCountForT0).toBe(2));
  });

  it('Round-5 回归：新挂载窗口连续收到 9 个未加载线程完成事件时 terminal 缓存仍受 MAX_CACHED_THREADS 约束', async () => {
    const { emitChatStreamEvent } = installMockV4Bridge();
    const bgIds = Array.from({ length: 9 }, (_, i) => `bg-${i + 1}`);

    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [
        {
          id: 'bg-init',
          memberId: 'm1',
          title: '当前激活会话',
          messageCount: 1,
          lastPreview: '当前内容',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:10:00Z'
        },
        ...bgIds.map((id, idx) => ({
          id,
          memberId: 'm1',
          title: `后台线程 ${id}`,
          messageCount: 2,
          lastPreview: '',
          createdAt: `2026-03-18T10:00:0${idx}Z`,
          updatedAt: `2026-03-18T10:00:0${idx}Z`
        }))
      ]
    }));

    window.healthDesktopV4!.getChatThread = vi.fn(async ({ threadId }) => ({
      ok: true as const,
      data: {
        thread: {
          id: threadId,
          memberId: 'm1',
          title: threadId === 'bg-init' ? '当前激活会话' : `后台线程 ${threadId}`,
          messageCount: 1,
          lastPreview: '',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:00:00Z'
        },
        messages: [{
          id: `msg-${threadId}`,
          threadId,
          memberId: 'm1',
          role: 'assistant' as const,
          content: threadId === 'bg-init' ? '初始会话内容' : `旧快照 ${threadId}`,
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'streaming' as const,
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:00:01Z'
        }],
        isStreaming: false
      }
    }));

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText('初始会话内容')).toBeTruthy();

    // 连续推送 9 个未加载线程的 completed 事件（不曾点击打开它们）
    act(() => {
      for (const id of bgIds) {
        emitChatStreamEvent({
          memberId: 'm1',
          threadId: id,
          messageId: `msg-${id}`,
          phase: 'completed',
          message: {
            id: `msg-${id}`,
            threadId: id,
            memberId: 'm1',
            role: 'assistant',
            content: `终态缓存 ${id}`,
            attachments: [],
            citations: [],
            modelId: 'gemini-3.8-flash',
            status: 'completed',
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:00Z'
          }
        });
      }
    });

    // 最早的 bg-1 已被淘汰，加载时显示旧快照而非终态；第 9 个 bg-9 仍在 8 条上限内，加载时被终态覆盖
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^后台线程 bg-1/ }));
    expect(await screen.findByText('旧快照 bg-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^后台线程 bg-9/ }));
    expect(await screen.findByText('终态缓存 bg-9')).toBeTruthy();
  });

  it('Round-6 回归：pendingDeltas 严格受 MAX_CACHED_THREADS(8) 上限约束且按真 LRU 顺序淘汰', async () => {
    const { emitChatStreamEvent } = installMockV4Bridge();
    const pdIds = Array.from({ length: 9 }, (_, i) => `pd-${i + 1}`);

    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [
        {
          id: 'pd-init',
          memberId: 'm1',
          title: '初始会话',
          messageCount: 1,
          lastPreview: '初始消息',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:10:00Z'
        },
        ...pdIds.map((id, idx) => ({
          id,
          memberId: 'm1',
          title: `未加载线程 ${id}`,
          messageCount: 1,
          lastPreview: '',
          createdAt: `2026-03-18T10:00:0${idx}Z`,
          updatedAt: `2026-03-18T10:00:0${idx}Z`
        }))
      ]
    }));

    window.healthDesktopV4!.getChatThread = vi.fn(async ({ threadId }) => ({
      ok: true as const,
      data: {
        thread: {
          id: threadId,
          memberId: 'm1',
          title: threadId === 'pd-init' ? '初始会话' : `未加载线程 ${threadId}`,
          messageCount: 1,
          lastPreview: '',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:00:00Z'
        },
        messages: [{
          id: `pmsg-${threadId}`,
          threadId,
          memberId: 'm1',
          role: 'assistant' as const,
          content: threadId === 'pd-init' ? '初始面板内容' : '',
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'streaming' as const,
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:00:01Z'
        }],
        isStreaming: threadId !== 'pd-init'
      }
    }));

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText('初始面板内容')).toBeTruthy();

    // 依次写入 8 个未加载线程的首段 delta，再二次更新第 1 条 pd-1 刷新其 LRU 时间戳，随后写入第 9 条 pd-9
    act(() => {
      for (let i = 1; i <= 8; i += 1) {
        emitChatStreamEvent({
          memberId: 'm1',
          threadId: `pd-${i}`,
          messageId: `pmsg-pd-${i}`,
          phase: 'delta',
          deltaText: `先行-${i}。`
        });
      }
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 'pd-1',
        messageId: 'pmsg-pd-1',
        phase: 'delta',
        deltaText: '续接-1。'
      });
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 'pd-9',
        messageId: 'pmsg-pd-9',
        phase: 'delta',
        deltaText: '先行-9。'
      });
    });

    // pd-2 成为最久未更新项，应已被淘汰；pd-1 与 pd-9 均仍保留在 8 条缓存内
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^未加载线程 pd-2/ }));
    await waitFor(() => expect(window.healthDesktopV4!.getChatThread).toHaveBeenCalledWith({ memberId: 'm1', threadId: 'pd-2' }));
    expect(screen.queryByText('先行-2。')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^未加载线程 pd-1/ }));
    expect(await screen.findByText('先行-1。续接-1。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^未加载线程 pd-9/ }));
    expect(await screen.findByText('先行-9。')).toBeTruthy();
  });

  it('Round-7 回归：pendingDeltas 优先保留当前激活及流式线程绝不被冷后台挤出，预览桥多成员同毫秒建会话不撞 ID', async () => {
    const { emitChatStreamEvent, sendChatMessage } = installMockV4Bridge();
    const activeIds = Array.from({ length: 7 }, (_, i) => `st-${i + 1}`);
    let stSeq = 0;

    window.healthDesktopV4!.createChatThread = vi.fn(async (input) => {
      stSeq += 1;
      return {
        ok: true as const,
        data: {
          id: `st-${stSeq}`,
          memberId: input.memberId,
          title: `流式线程 st-${stSeq}`,
          messageCount: 0,
          lastPreview: null,
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:00:00Z'
        }
      };
    });

    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [
        {
          id: 'cur-active',
          memberId: 'm1',
          title: '激活主线程',
          messageCount: 1,
          lastPreview: '主线程',
          createdAt: '2026-03-18T10:10:00Z',
          updatedAt: '2026-03-18T10:10:00Z'
        },
        {
          id: 'cold-new',
          memberId: 'm1',
          title: '冷后台线程',
          messageCount: 1,
          lastPreview: '',
          createdAt: '2026-03-18T09:50:00Z',
          updatedAt: '2026-03-18T09:50:00Z'
        }
      ]
    }));

    window.healthDesktopV4!.getChatThread = vi.fn(async ({ threadId }) => ({
      ok: true as const,
      data: {
        thread: {
          id: threadId,
          memberId: 'm1',
          title: threadId === 'cur-active' ? '激活主线程' : (threadId === 'cold-new' ? '冷后台线程' : `流式线程 ${threadId}`),
          messageCount: 1,
          lastPreview: '',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:00:00Z'
        },
        messages: [{
          id: `msg-${threadId}`,
          threadId,
          memberId: 'm1',
          role: 'assistant' as const,
          content: threadId === 'cur-active' ? '激活首条' : '',
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'streaming' as const,
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:00:01Z'
        }],
        isStreaming: false
      }
    }));

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    // 连建并触发 7 个进行中流式线程 st-1..st-7
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText('激活首条')).toBeTruthy();

    for (let i = 0; i < 7; i += 1) {
      const tid = activeIds[i]!;
      sendChatMessage.mockResolvedValueOnce({
        ok: true as const,
        data: {
          thread: {
            id: tid,
            memberId: 'm1',
            title: `流式线程 ${tid}`,
            messageCount: 2,
            lastPreview: '',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          userMessage: {
            id: `u-${tid}`,
            threadId: tid,
            memberId: 'm1',
            role: 'user' as const,
            content: '发问',
            attachments: [],
            citations: [],
            modelId: null,
            status: 'completed' as const,
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:00Z'
          },
          assistantMessage: {
            id: `a-${tid}`,
            threadId: tid,
            memberId: 'm1',
            role: 'assistant' as const,
            content: '',
            attachments: [],
            citations: [],
            modelId: 'gemini-3.8-flash',
            status: 'streaming' as const,
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:01Z'
          }
        }
      });
      fireEvent.click(screen.getByRole('button', { name: '开启新对话' }));
      await waitFor(() => expect(window.healthDesktopV4!.createChatThread).toHaveBeenCalledTimes(i + 1));
      const inputBox = await screen.findByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
      fireEvent.change(inputBox, { target: { value: '发问' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(i + 1));
    }

    // 切回 cur-active 并向未加载 msgId 推入 7 个流式 thread 的 delta + cur-active 的 delta（占满 8 槽），再推第 9 条冷后台 delta
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^激活主线程/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /历史对话/ }) || true).toBeTruthy());
    act(() => {
      for (const tid of activeIds) {
        emitChatStreamEvent({ memberId: 'm1', threadId: tid, messageId: `p-st-${tid}`, phase: 'delta', deltaText: `流-${tid}` });
      }
      emitChatStreamEvent({ memberId: 'm1', threadId: 'cur-active', messageId: 'p-cur-active', phase: 'delta', deltaText: '主线程保护段' });
      emitChatStreamEvent({ memberId: 'm1', threadId: 'cold-new', messageId: 'p-cold-new', phase: 'delta', deltaText: '冷后台段' });
    });

    // 冷后台第 9 项应在超限时优先自淘汰，激活线程未受挤压
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^冷后台线程/ }));
    await waitFor(() => expect(window.healthDesktopV4!.getChatThread).toHaveBeenCalledWith({ memberId: 'm1', threadId: 'cold-new' }));
    expect(screen.queryByText('冷后台段')).toBeNull();

    // 验证浏览器预览桥同毫秒跨成员建会话不撞 ID、删其一不影响另一成员
    delete window.healthDesktopV4;
    const previewBridge = getDesktopV4Bridge();
    const bootstrapRes = await previewBridge.bootstrap();
    expect(bootstrapRes.ok).toBe(true);
    if (bootstrapRes.ok && bootstrapRes.data.members.length >= 2) {
      const mA = bootstrapRes.data.members[0]!.id;
      const mB = bootstrapRes.data.members[1]!.id;
      const tA = await previewBridge.createChatThread({ memberId: mA, title: '成员A同毫秒会话' });
      const tB = await previewBridge.createChatThread({ memberId: mB, title: '成员B同毫秒会话' });
      expect(tA.ok && tB.ok).toBe(true);
      if (tA.ok && tB.ok) {
        expect(tA.data.id).not.toBe(tB.data.id);
        await previewBridge.deleteChatThread({ memberId: mA, threadId: tA.data.id });
        const listB = await previewBridge.listChatThreads(mB);
        expect(listB.ok && listB.data.some((t) => t.id === tB.data.id)).toBe(true);

        // 并发发送同一线程应返回 CHAT_STREAM_BUSY 而不覆盖已有流式定时器，且无文档成员 citations 为空
        const c1 = await previewBridge.sendChatMessage({ memberId: mB, threadId: tB.data.id, text: '第一条预览提问' });
        if (!c1.ok && c1.error.code === 'CONSENT_REQUIRED') {
          const accepted = await previewBridge.sendChatMessage({
            memberId: mB,
            threadId: tB.data.id,
            text: '第一条预览提问',
            consentAcceptedRecipient: c1.error.recipientLabel,
            consentAcceptedEndpointKey: c1.error.endpointKey
          });
          expect(accepted.ok).toBe(true);
        }
        const concurrentBusy = await previewBridge.sendChatMessage({
          memberId: mB,
          threadId: tB.data.id,
          text: '并发冲突提问'
        });
        expect(concurrentBusy).toMatchObject({ ok: false, error: { code: 'CHAT_STREAM_BUSY' } });
        const aborted = await previewBridge.abortChatStream({ memberId: mB, threadId: tB.data.id });
        expect(aborted).toEqual({ ok: true, data: { aborted: true } });
        const detailB = await previewBridge.getChatThread({ memberId: mB, threadId: tB.data.id });
        expect(detailB.ok && detailB.data.messages.some((m) => m.status === 'aborted')).toBe(true);
      }
    }
  });

  it('Round-9 回归：终态缓存读命中刷新同级 LRU 次序，且预览桥完成回调重查最新文档归属', async () => {
    // 1. P1-12 / P1-15：同级（tier 1 已加载冷线程）读命中必须刷新 terminalMsgByIdRef 次序
    const { emitChatStreamEvent, sendChatMessage } = installMockV4Bridge();
    const coldIds = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'];

    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [
        {
          id: 'cur-main',
          memberId: 'm1',
          title: '主会话 cur-main',
          messageCount: 1,
          lastPreview: '主内容',
          createdAt: '2026-03-18T10:10:00Z',
          updatedAt: '2026-03-18T10:10:00Z'
        },
        ...coldIds.map((id, idx) => ({
          id,
          memberId: 'm1',
          title: `同级线程 ${id}`,
          messageCount: 1,
          lastPreview: '',
          createdAt: `2026-03-18T10:00:0${idx}Z`,
          updatedAt: `2026-03-18T10:00:0${idx}Z`
        }))
      ]
    }));

    window.healthDesktopV4!.getChatThread = vi.fn(async ({ threadId }) => ({
      ok: true as const,
      data: {
        thread: {
          id: threadId,
          memberId: 'm1',
          title: threadId === 'cur-main' ? '主会话 cur-main' : `同级线程 ${threadId}`,
          messageCount: 1,
          lastPreview: '',
          createdAt: '2026-03-18T10:00:00Z',
          updatedAt: '2026-03-18T10:00:00Z'
        },
        messages: [{
          id: `init-${threadId}`,
          threadId,
          memberId: 'm1',
          role: 'assistant' as const,
          content: threadId === 'cur-main' ? '主会话初始回复' : `同级初始 ${threadId}`,
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'completed' as const,
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:00:01Z'
        }],
        isStreaming: false
      }
    }));

    let resolveSlowAck!: (v: Awaited<ReturnType<NonNullable<typeof window.healthDesktopV4>['sendChatMessage']>>) => void;
    sendChatMessage.mockImplementationOnce(async () => await new Promise((resolve) => {
      resolveSlowAck = resolve;
    }));

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText('主会话初始回复')).toBeTruthy();

    // 依次预加载 t1..t7（与 cur-main 共 8 个已加载会话）
    for (const id of coldIds) {
      fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^同级线程 ${id}`) }));
      expect(await screen.findByText(`同级初始 ${id}`)).toBeTruthy();
    }

    // 在 t1 上发起一次延迟 ACK 的发送（a-t1-slow），再切回主会话 cur-main 使 t1..t7 全处于 tier 1
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^同级线程 t1/ }));
    const inputBox = await screen.findByLabelText('向 测试成员甲 的健康助手提问') as HTMLTextAreaElement;
    fireEvent.change(inputBox, { target: { value: '慢ACK提问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^主会话 cur-main/ }));
    expect(await screen.findByText('主会话初始回复')).toBeTruthy();

    // 占满 8 条同级 tier-1 终态缓存，其中 a-t1-slow 最早写入
    act(() => {
      const makeDoneMsg = (id: string, threadId: string, content: string) => ({
        id,
        threadId,
        memberId: 'm1',
        role: 'assistant' as const,
        content,
        attachments: [],
        citations: [],
        modelId: 'gemini-3.8-flash',
        status: 'completed' as const,
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: false,
        createdAt: '2026-03-18T10:05:00Z'
      });
      emitChatStreamEvent({ memberId: 'm1', threadId: 't1', messageId: 'a-t1-slow', phase: 'completed', message: makeDoneMsg('a-t1-slow', 't1', 't1慢ACK终态内容') });
      for (const tid of ['t2', 't3', 't4', 't5', 't6', 't7']) {
        emitChatStreamEvent({ memberId: 'm1', threadId: tid, messageId: `msg-${tid}`, phase: 'completed', message: makeDoneMsg(`msg-${tid}`, tid, `终态 ${tid}`) });
      }
      emitChatStreamEvent({ memberId: 'm1', threadId: 't7', messageId: 'msg-t7-extra', phase: 'completed', message: makeDoneMsg('msg-t7-extra', 't7', '终态 t7-extra') });
    });

    // 读命中一次 t1（应刷新 a-t1-slow 的同级 LRU 位次），再切回主会话并推入第 9 条同级 tier-1 终态
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^同级线程 t1/ }));
    expect(await screen.findByText('同级初始 t1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^主会话 cur-main/ }));
    expect(await screen.findByText('主会话初始回复')).toBeTruthy();

    act(() => {
      emitChatStreamEvent({
        memberId: 'm1',
        threadId: 't6',
        messageId: 'msg-t6-extra',
        phase: 'completed',
        message: {
          id: 'msg-t6-extra',
          threadId: 't6',
          memberId: 'm1',
          role: 'assistant',
          content: '第9条同级终态',
          attachments: [],
          citations: [],
          modelId: 'gemini-3.8-flash',
          status: 'completed',
          errorMessage: null,
          safetyFlagged: false,
          safetyNotice: null,
          redFlagDetected: false,
          createdAt: '2026-03-18T10:06:00Z'
        }
      });
    });

    // 此时迟到的 sendChatMessage ACK 返回旧 streaming 快照：a-t1-slow 若被正确刷新则不会被挤出，直接展示终态内容
    await act(async () => {
      resolveSlowAck({
        ok: true,
        data: {
          thread: {
            id: 't1',
            memberId: 'm1',
            title: '同级线程 t1',
            messageCount: 3,
            lastPreview: '慢ACK提问',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          userMessage: {
            id: 'u-t1-slow',
            threadId: 't1',
            memberId: 'm1',
            role: 'user',
            content: '慢ACK提问',
            attachments: [],
            citations: [],
            modelId: null,
            status: 'completed',
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:04:59Z'
          },
          assistantMessage: {
            id: 'a-t1-slow',
            threadId: 't1',
            memberId: 'm1',
            role: 'assistant',
            content: '',
            attachments: [],
            citations: [],
            modelId: 'gemini-3.8-flash',
            status: 'streaming',
            errorMessage: null,
            safetyFlagged: false,
            safetyNotice: null,
            redFlagDetected: false,
            createdAt: '2026-03-18T10:05:00Z'
          }
        }
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '查看历史对话' }));
    fireEvent.click(await screen.findByRole('button', { name: /^同级线程 t1/ }));
    expect(await screen.findByText('t1慢ACK终态内容')).toBeTruthy();

    // 2. P2-10：浏览器预览桥在发送后、60ms 完成前改归文档，完成回调不得继续引用已改归的文档
    delete window.healthDesktopV4;
    const previewBridge = getDesktopV4Bridge();
    const boot = await previewBridge.bootstrap();
    expect(boot.ok).toBe(true);
    if (boot.ok && boot.data.members.length >= 2) {
      const mA = boot.data.members[0]!.id;
      const mB = boot.data.members[1]!.id;
      const queue = await previewBridge.listDocuments(mA);
      expect(queue.ok).toBe(true);
      const docOfA = queue.ok ? queue.data.documents.find((d) => d.memberId === mA && !d.excluded) : undefined;
      expect(docOfA).toBeTruthy();
      const events: Array<Parameters<Parameters<typeof previewBridge.onChatStreamEvent>[0]>[0]> = [];
      const off = previewBridge.onChatStreamEvent((ev) => events.push(ev));
      try {
        let sent = await previewBridge.sendChatMessage({ memberId: mA, text: '测试文档改归竞态' });
        if (!sent.ok && sent.error.code === 'CONSENT_REQUIRED') {
          sent = await previewBridge.sendChatMessage({
            memberId: mA,
            text: '测试文档改归竞态',
            consentAcceptedRecipient: sent.error.recipientLabel,
            consentAcceptedEndpointKey: sent.error.endpointKey
          });
        }
        expect(sent.ok).toBe(true);
        if (docOfA) {
          await previewBridge.reassignDocument({ documentId: docOfA.id, newMemberId: mB });
        }
        await waitFor(() => expect(events.some((e) => e.phase === 'completed')).toBe(true));
        const completedEv = events.find((e) => e.phase === 'completed');
        if (docOfA) {
          expect(completedEv?.message?.citations.some((c) => c.documentId === docOfA.id)).toBe(false);
        }

        // Round-11 P2-10：发送后、完成前按同成员 ID 修改姓名，members 不出现重复 ID 且完成消息使用最新姓名
        const eventsRename: Array<Parameters<Parameters<typeof previewBridge.onChatStreamEvent>[0]>[0]> = [];
        const offRename = previewBridge.onChatStreamEvent((ev) => eventsRename.push(ev));
        try {
          const sentRename = await previewBridge.sendChatMessage({ memberId: mB, text: '改名前发送' });
          expect(sentRename.ok).toBe(true);
          const savedRename = await previewBridge.saveMember({ id: mB, displayName: '更新后新成员名', relation: '家人' });
          expect(savedRename.ok).toBe(true);
          const listAfterSave = await previewBridge.listMembers();
          expect(listAfterSave.ok).toBe(true);
          if (listAfterSave.ok) {
            expect(listAfterSave.data.filter((m) => m.id === mB)).toHaveLength(1);
          }
          await waitFor(() => expect(eventsRename.some((e) => e.phase === 'completed')).toBe(true));
          const renameCompleted = eventsRename.find((e) => e.phase === 'completed');
          expect(renameCompleted?.message?.content).toContain('更新后新成员名');
        } finally {
          offRename();
        }
      } finally {
        off();
      }
    }
  });

  it('Round-12 回归：同窗口已缓存较长含引用旧回复时，文档改归/排除后重开旧会话强制替换遮罩短文本并清除引用按钮', async () => {
    installMockV4Bridge();
    const docListeners = new Set<(p: { documentId: string; memberId: string | null; status: 'ready' }) => void>();
    window.healthDesktopV4!.onDocumentUpdated = (listener) => {
      docListeners.add(listener);
      return () => docListeners.delete(listener);
    };

    let contentPhase: 'raw1' | 'raw2' | 'masked' = 'raw1';
    window.healthDesktopV4!.listChatThreads = vi.fn(async () => ({
      ok: true as const,
      data: [{
        id: 'r12-th',
        memberId: 'm1',
        title: '同窗旧报告会话',
        messageCount: 2,
        lastPreview: contentPhase === 'masked' ? '（此条历史回答引用资料已移出档案）' : '包含 R12SecretMarker 的超长报告结论正文',
        createdAt: '2026-03-18T10:00:00Z',
        updatedAt: '2026-03-18T10:05:00Z'
      }]
    }));
    const getChatThreadMock = vi.fn(async () => {
      return {
        ok: true as const,
        data: {
          thread: {
            id: 'r12-th',
            memberId: 'm1',
            title: '同窗旧报告会话',
            messageCount: 2,
            lastPreview: contentPhase === 'masked' ? '（此条历史回答引用资料已移出档案）' : '包含 R12SecretMarker 的超长报告结论正文',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          messages: [
            {
              id: 'r12-u1',
              threadId: 'r12-th',
              memberId: 'm1',
              role: 'user' as const,
              content: '看报告',
              attachments: [],
              citations: [],
              modelId: null,
              status: 'completed' as const,
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:00:00Z'
            },
            {
              id: 'r12-a1',
              threadId: 'r12-th',
              memberId: 'm1',
              role: 'assistant' as const,
              content: contentPhase === 'masked'
                ? '（此条历史回答曾引用现已失效或移出当前档案的资料，原内容已自动隐藏，请结合当前有效档案重新提问）'
                : contentPhase === 'raw2'
                  ? '包含 R12SecretMarkerTwo 的另一段较长完整回答正文，长度远超遮罩短文本[D1#p1]。'
                  : '包含 R12SecretMarker 的非常长且带原报告数值的完整回答正文，长度故意远超后续遮罩短文本[D1#p1]。',
              ...(contentPhase === 'masked' ? { contentMasked: true } : {}),
              attachments: [],
              citations: contentPhase === 'masked'
                ? []
                : [{
                  ref: 'D1#p1',
                  targetType: 'document_page' as const,
                  documentId: 'doc-1',
                  pageNumber: 1,
                  label: '血脂化验单 第1页'
                }],
              modelId: 'gemini-3.8-flash',
              status: 'completed' as const,
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:01:00Z'
            }
          ],
          isStreaming: false
        }
      };
    });
    window.healthDesktopV4!.getChatThread = getChatThreadMock;

    let docExcluded = false;
    const origListDocs = window.healthDesktopV4!.listDocuments;
    window.healthDesktopV4!.listDocuments = vi.fn(async (memberIdArg) => {
      const res = await origListDocs(memberIdArg);
      if (!res.ok) return res;
      return {
        ok: true as const,
        data: {
          ...res.data,
          documents: res.data.documents.map((d) => (d.id === 'doc-1' ? { ...d, excluded: docExcluded } : d))
        }
      };
    });

    render(<AppV4 />);
    expect(await screen.findByText('整体基本平稳')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(await screen.findByText(/R12SecretMarker/, undefined, { timeout: 3_000 })).toBeTruthy();
    const citeBtn = screen.getByRole('button', { name: /血脂化验单 第1页/ });
    expect(citeBtn).toBeTruthy();

    // 从聊天角标打开原图抽屉后排除该文档，抽屉应自动关闭且不得继续滞留原图
    fireEvent.click(citeBtn);
    expect(await screen.findByRole('dialog', { name: '原图对照与微调' }, { timeout: 3_000 })).toBeTruthy();

    // 模拟抽屉打开期间同窗口改归/排除，立即替换较短遮罩文本、关闭原图抽屉且旧引用按钮完全消失
    docExcluded = true;
    contentPhase = 'masked';
    act(() => {
      for (const l of docListeners) l({ documentId: 'doc-1', memberId: 'm1', status: 'ready' });
    });
    expect(await screen.findByText(/原内容已自动隐藏/, undefined, { timeout: 3_000 })).toBeTruthy();
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '原图对照与微调' })).toBeNull();
    }, { timeout: 3_000 });
    expect(screen.queryByText(/R12SecretMarker/)).toBeNull();
    expect(screen.queryByRole('button', { name: /血脂化验单 第1页/ })).toBeNull();

    // 迟到的旧详情响应不得覆盖文档变更后的最新遮罩结果
    docExcluded = false;
    contentPhase = 'raw2';
    let releaseStaleSlow: (() => void) | null = null;
    getChatThreadMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseStaleSlow = resolve;
      });
      return {
        ok: true as const,
        data: {
          thread: {
            id: 'r12-th',
            memberId: 'm1',
            title: '同窗旧报告会话',
            messageCount: 2,
            lastPreview: '包含 R12SecretMarkerTwo 的旧详情预览',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          messages: [
            {
              id: 'r12-a1',
              threadId: 'r12-th',
              memberId: 'm1',
              role: 'assistant' as const,
              content: '包含 R12SecretMarkerTwo 的迟到旧详情正文[D1#p1]。',
              attachments: [],
              citations: [{
                ref: 'D1#p1',
                targetType: 'document_page' as const,
                documentId: 'doc-1',
                pageNumber: 1,
                label: '血脂化验单 第1页'
              }],
              modelId: 'gemini-3.8-flash',
              status: 'completed' as const,
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:01:00Z'
            }
          ],
          isStreaming: false
        }
      };
    });
    act(() => {
      for (const l of docListeners) l({ documentId: 'doc-1', memberId: 'm1', status: 'ready' });
    });
    await vi.waitFor(() => {
      expect(releaseStaleSlow).toBeTruthy();
    }, { timeout: 3_000 });
    docExcluded = true;
    contentPhase = 'masked';
    act(() => {
      for (const l of docListeners) l({ documentId: 'doc-1', memberId: 'm1', status: 'ready' });
    });
    expect(await screen.findByText(/原内容已自动隐藏/, undefined, { timeout: 3_000 })).toBeTruthy();
    await act(async () => {
      (releaseStaleSlow as (() => void) | null)?.();
      await Promise.resolve();
    });
    expect(screen.queryByText(/R12SecretMarkerTwo/)).toBeNull();
    expect(screen.queryByRole('button', { name: /血脂化验单 第1页/ })).toBeNull();

    // 重新载入未遮罩缓存后关闭抽屉，再触发 documentUpdated；重开瞬间不得闪现旧结论
    docExcluded = false;
    contentPhase = 'raw2';
    act(() => {
      for (const l of docListeners) l({ documentId: 'doc-1', memberId: 'm1', status: 'ready' });
    });
    expect(await screen.findByText(/R12SecretMarkerTwo/, undefined, { timeout: 3_000 })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '关闭健康对话助手' }));
    await Promise.resolve();
    const callsBeforeClosedUpdate = getChatThreadMock.mock.calls.length;
    contentPhase = 'masked';
    let releaseReload: (() => void) | null = null;
    getChatThreadMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseReload = resolve;
      });
      return {
        ok: true as const,
        data: {
          thread: {
            id: 'r12-th',
            memberId: 'm1',
            title: '同窗旧报告会话',
            messageCount: 2,
            lastPreview: '（此条历史回答引用资料已移出档案）',
            createdAt: '2026-03-18T10:00:00Z',
            updatedAt: '2026-03-18T10:05:00Z'
          },
          messages: [
            {
              id: 'r12-a1',
              threadId: 'r12-th',
              memberId: 'm1',
              role: 'assistant' as const,
              content: '（此条历史回答曾引用现已失效或移出当前档案的资料，原内容已自动隐藏，请结合当前有效档案重新提问）',
              contentMasked: true,
              attachments: [],
              citations: [],
              modelId: 'gemini-3.8-flash',
              status: 'completed' as const,
              errorMessage: null,
              safetyFlagged: false,
              safetyNotice: null,
              redFlagDetected: false,
              createdAt: '2026-03-18T10:01:00Z'
            }
          ],
          isStreaming: false
        }
      };
    });

    act(() => {
      for (const l of docListeners) l({ documentId: 'doc-1', memberId: 'm1', status: 'ready' });
    });
    expect(getChatThreadMock.mock.calls.length).toBe(callsBeforeClosedUpdate);

    fireEvent.click(screen.getByRole('button', { name: /打开或收起 AI 健康助手/ }));
    expect(screen.queryByText(/R12SecretMarkerTwo/)).toBeNull();
    await vi.waitFor(() => {
      expect(releaseReload).toBeTruthy();
    }, { timeout: 3_000 });
    expect(screen.queryByText(/R12SecretMarkerTwo/)).toBeNull();
    act(() => {
      (releaseReload as (() => void) | null)?.();
    });
    expect(await screen.findByText(/原内容已自动隐藏/, undefined, { timeout: 3_000 })).toBeTruthy();
    expect(screen.queryByText(/R12SecretMarkerTwo/)).toBeNull();
  });
});
