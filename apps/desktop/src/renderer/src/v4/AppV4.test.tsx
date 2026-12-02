// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HealthDesktopV4Bridge, V4BootstrapPayload, V4MemberOverview } from '@contracts';
import { AppV4 } from './AppV4.js';

afterEach(() => {
  cleanup();
  delete window.healthDesktopV4;
});

function installMockV4Bridge() {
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
      }
    ],
    labResults: [
      {
        id: 'lab-1',
        documentId: 'doc-1',
        memberId: 'm1',
        rawName: '低密度脂蛋白胆固醇',
        canonicalCode: 'ldl',
        displayName: '低密度脂蛋白胆固醇',
        systemId: 'cardiovascular',
        valueText: '4.1?',
        numericValue: null,
        unit: 'mmol/L',
        normalizedValue: null,
        normalizedUnit: 'mmol/L',
        convertedFromUnit: null,
        refLow: null,
        refHigh: 3.4,
        refText: '< 3.4',
        abnormalFlag: 'high',
        examDate: '2026-03-18',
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
    notes: [],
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
    if (!input?.consentAcceptedRecipient) {
      return {
        ok: false,
        error: { code: 'CONSENT_REQUIRED', message: '需要知情同意', retryable: false, recipientLabel: 'Google Gemini API' }
      };
    }
    return { ok: true, data: { started: true, queuedCount: 1, resumedAuthCount: 0, requeuedFailedCount: 0 } };
  });

  const bootstrapPayload: V4BootstrapPayload = {
    platform: 'darwin',
    appVersion: '0.1.0-v4',
    members: [overview.member],
    activeMemberId: 'm1',
    aiSettings: {
      configured: true,
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      assessModel: null,
      reviewModel: null,
      concurrency: 4,
      recipientLabel: 'Google Gemini API',
      hasStoredApiKey: true,
      consentedRecipient: null,
      lastTestOk: true,
      lastTestMessage: 'ok',
      lastTestLatencyMs: 90
    },
    queueStats: {
      totalCount: 1,
      queuedCount: 0,
      runningCount: 0,
      needsMemberCount: 0,
      needsAttentionCount: 1,
      failedCount: 0,
      readyCount: 1,
      isProcessing: false
    },
    legacyMigratedCount: 0
  };

  window.healthDesktopV4 = {
    bootstrap: vi.fn(async () => ({ ok: true as const, data: bootstrapPayload })),
    listMembers: vi.fn(async () => ({ ok: true as const, data: [overview.member] })),
    saveMember: vi.fn(async () => ({ ok: true as const, data: overview.member })),
    archiveMember: vi.fn(async (memberId) => ({ ok: true as const, data: { memberId } })),
    getMemberOverview: vi.fn(async () => ({ ok: true as const, data: overview })),
    saveNote: vi.fn(async () => ({ ok: true as const, data: { id: 'n1', memberId: 'm1', kind: '自测', effectiveDate: null, content: 'x', createdAt: '2026-04-01' } })),
    deleteNote: vi.fn(async () => ({ ok: true as const, data: { deleted: true } })),
    listDocuments: vi.fn(async () => ({
      ok: true as const,
      data: {
        documents: [{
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
        }],
        stats: bootstrapPayload.queueStats
      }
    })),
    pickAndImportDocuments: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    importPaths: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    importDroppedFiles: vi.fn(async () => ({ ok: true as const, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } })),
    reassignDocument: vi.fn(async () => ({ ok: true as const, data: { reusedChunks: true, status: 'ready' as const } })),
    setDocumentExcluded: vi.fn(async (documentId, excluded) => ({ ok: true as const, data: { documentId, excluded } })),
    deleteDocument: vi.fn(async () => ({ ok: true as const, data: { deleted: true } })),
    getPagePreview: vi.fn(async () => ({
      ok: true as const,
      data: { documentId: 'doc-1', pageNumber: 1, totalPages: 1, pageNumbers: [1], dataUrl: 'data:image/png;base64,AA==', nativeText: null }
    })),
    updateFact,
    updateAction: vi.fn(async () => ({ ok: true as const, data: { ...overview.actions[0]!, status: 'completed' as const } })),
    processAll,
    getAiSettings: vi.fn(async () => ({ ok: true as const, data: bootstrapPayload.aiSettings })),
    saveAndTestAiSettings: vi.fn(async () => ({ ok: true as const, data: bootstrapPayload.aiSettings })),
    onDocumentUpdated: () => () => {},
    onJobUpdated: () => () => {},
    onAssessmentUpdated: () => () => {}
  };

  return { updateFact, processAll };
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
    fireEvent.click(screen.getByRole('button', { name: /检验指标与趋势/ }));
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
    const valInput = await screen.findByLabelText('检查结果');
    fireEvent.change(valInput, { target: { value: '4.12' } });
    fireEvent.click(screen.getByRole('button', { name: /保存并标记已核对/ }));
    await waitFor(() => expect(updateFact).toHaveBeenCalledTimes(1));

    // 切到“资料与整理”，点击整理全部待处理触发知情同意轻弹窗
    fireEvent.click(screen.getByRole('button', { name: /资料与整理/ }));
    fireEvent.click(await screen.findByRole('button', { name: /整理全部待处理/ }));
    expect(await screen.findByText('确认本次报告解读方式')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /知情并开始整理/ }));
    await waitFor(() => expect(processAll).toHaveBeenLastCalledWith({ consentAcceptedRecipient: 'Google Gemini API' }));

    // 切回“健康总览”，验证精细人体插画图谱、趋势标尺图与身体系统钻取、检查时间轴及日常生活指南四标签
    fireEvent.click(screen.getByRole('button', { name: /健康总览/ }));
    expect(await screen.findByLabelText('交互式人体器官健康图谱')).toBeTruthy();
    expect(screen.getByAltText('人体器官分布温润水彩示意图')).toBeTruthy();
    expect(screen.getByRole('button', { name: /心血管.*点击查看详情/ })).toBeTruthy();
    expect(screen.getByText('关键指标走势一眼看')).toBeTruthy();
    const digestiveCardBtn = await screen.findByRole('button', { name: /慢性浅表性胃炎伴糜烂/ });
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
});
