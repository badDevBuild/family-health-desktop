import {
  DEFAULT_RECOMMENDED_MODEL,
  inferProviderRecipientLabel,
  parseCliProviderFromBaseUrl,
  type HealthDesktopV4Bridge,
  type V4ActionItemView,
  type V4AiSettingsView,
  type V4ChatAttachmentView,
  type V4ChatMessageView,
  type V4ChatThreadSummary,
  type V4ClinicalFindingView,
  type V4DocumentListItem,
  type V4EventPayloadMap,
  type V4LabResultView,
  type V4MemberNoteView,
  type V4MemberSummary
} from '@contracts';

/** 脱离 Electron 时的纯浏览器预览适配器（供本地视觉自检与开发预览使用） */
function createPreviewImageUrl(docTitle: string): string {
  if (typeof document === 'undefined') {
    return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  }
  const canvas = document.createElement('canvas');
  canvas.width = 760;
  canvas.height = 980;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, 760, 980);
    ctx.strokeStyle = '#E8E5E0';
    ctx.lineWidth = 3;
    ctx.strokeRect(24, 24, 712, 932);
    ctx.fillStyle = '#2C2824';
    ctx.font = 'bold 26px sans-serif';
    ctx.fillText('示例医院检验报告单（预览样张）', 52, 84);
    ctx.font = '18px sans-serif';
    ctx.fillStyle = '#5C5650';
    ctx.fillText(`资料标题：${docTitle}`, 52, 128);
    ctx.fillText('检查日期：2026-03-18   受检成员：示范成员', 52, 162);
    ctx.strokeStyle = '#E8E5E0';
    ctx.beginPath();
    ctx.moveTo(52, 188);
    ctx.lineTo(708, 188);
    ctx.stroke();

    const rows = [
      ['低密度脂蛋白胆固醇 (LDL-C)', '4.18 ↑', 'mmol/L', '< 3.40'],
      ['空腹血糖 (GLU)', '5.35', 'mmol/L', '3.90 - 6.10'],
      ['总胆固醇 (TC)', '5.82 ↑', 'mmol/L', '< 5.20'],
      ['丙氨酸氨基转移酶 (ALT)', '24', 'U/L', '9 - 50']
    ];
    rows.forEach((row, idx) => {
      const y = 240 + idx * 54;
      ctx.fillStyle = idx === 0 || idx === 2 ? '#FDF4E3' : '#FAFAF8';
      ctx.fillRect(52, y - 28, 656, 40);
      ctx.fillStyle = '#2C2824';
      ctx.fillText(row[0]!, 64, y);
      ctx.fillStyle = idx === 0 || idx === 2 ? '#C75C3A' : '#2B7A55';
      ctx.fillText(row[1]!, 380, y);
      ctx.fillStyle = '#5C5650';
      ctx.fillText(`${row[2]}   参考 ${row[3]}`, 480, y);
    });
  }
  return canvas.toDataURL('image/png');
}

function createPreviewBridge(): HealthDesktopV4Bridge {
  let members: V4MemberSummary[] = [
    {
      id: 'm-demo-1',
      displayName: '示例成员甲',
      relation: '本人',
      birthYear: 1989,
      genderContext: '男',
      aliases: [],
      familyContextNote: '饮食偏面食，规律快走',
      dataVersion: 3,
      documentCount: 3,
      attentionCount: 2,
      hasPublishedAssessment: true,
      assessmentOutdated: true
    },
    {
      id: 'm-demo-2',
      displayName: '示例成员乙',
      relation: '家人',
      birthYear: 1962,
      genderContext: '女',
      aliases: [],
      familyContextNote: null,
      dataVersion: 1,
      documentCount: 0,
      attentionCount: 0,
      hasPublishedAssessment: false,
      assessmentOutdated: false
    }
  ];

  let labs: V4LabResultView[] = [
    {
      id: 'lab-1',
      documentId: 'doc-demo-1',
      memberId: 'm-demo-1',
      rawName: '低密度脂蛋白胆固醇',
      canonicalCode: 'loinc-like-ldl-c',
      displayName: '低密度脂蛋白胆固醇',
      systemId: 'cardiovascular',
      valueText: '4.18?',
      numericValue: 4.18,
      unit: 'mmol/L',
      normalizedValue: 4.18,
      normalizedUnit: 'mmol/L',
      convertedFromUnit: null,
      refLow: null,
      refHigh: 3.4,
      refText: '< 3.40',
      abnormalFlag: 'high',
      examDate: '2026-03-18',
      specimen: '血清',
      pageNumber: 1,
      regionHint: '第1页血脂栏第1行（数字末位反光建议核对）',
      needsAttention: true,
      attentionReason: '数字末位有轻度反光，建议对照原图确认是否为 4.18',
      userEdited: false
    },
    {
      id: 'lab-2',
      documentId: 'doc-demo-1',
      memberId: 'm-demo-1',
      rawName: '空腹血糖',
      canonicalCode: 'metabolic-fasting-glucose',
      displayName: '空腹血糖',
      systemId: 'endocrine_metabolic',
      valueText: '5.35',
      numericValue: 5.35,
      unit: 'mmol/L',
      normalizedValue: 5.35,
      normalizedUnit: 'mmol/L',
      convertedFromUnit: null,
      refLow: 3.9,
      refHigh: 6.1,
      refText: '3.90 - 6.10',
      abnormalFlag: 'normal',
      examDate: '2026-03-18',
      specimen: '血清',
      pageNumber: 1,
      regionHint: '第1页血糖栏',
      needsAttention: false,
      attentionReason: null,
      userEdited: false
    }
  ];

  let findings: V4ClinicalFindingView[] = [
    {
      id: 'find-1',
      documentId: 'doc-demo-2',
      memberId: 'm-demo-1',
      kind: 'imaging',
      title: '甲状腺及颈部淋巴结彩超',
      department: '超声医学科',
      bodyPart: '甲状腺',
      systemId: 'endocrine_metabolic',
      examDate: '2026-03-18',
      startPage: 1,
      endPage: 1,
      findings: '甲状腺右叶可见一 4×3mm 低回声小结节，边界清晰，纵横比小于1，未见明显钙化及异常血流信号。',
      impression: '甲状腺右叶微小结节（TI-RADS 3类）',
      recommendations: '建议 6～12 个月复查甲状腺超声，期间有颈部不适随时就诊。',
      keyMetrics: { '最大径': '4×3 mm', '分类': 'TI-RADS 3类' },
      severityHint: 'attention',
      needsAttention: false,
      attentionReason: null,
      userEdited: false
    }
  ];

  let notes: V4MemberNoteView[] = [
    {
      id: 'note-1',
      memberId: 'm-demo-1',
      kind: '居家自测',
      effectiveDate: '2026-03-25',
      content: '晨起静息血压两次测量约 126/80 mmHg',
      createdAt: '2026-03-25T08:00:00Z'
    }
  ];

  let actions: V4ActionItemView[] = [
    {
      id: 'act-1',
      memberId: 'm-demo-1',
      domain: 'review',
      isTopPriority: true,
      title: '心内科或全科复诊确认血脂趋势',
      firstStep: '携带近两次血脂化验单咨询医生，评估低密度脂蛋白变化趋势',
      timing: '建议 1 个月内',
      department: '心内科',
      caution: null,
      sourceRefs: ['D1#p1'],
      status: 'open',
      userScheduleText: null
    },
    {
      id: 'act-2',
      memberId: 'm-demo-1',
      domain: 'lifestyle',
      isTopPriority: false,
      title: '保持规律有氧快走与清淡饮食',
      firstStep: '每周安排 4 次 30～40 分钟快走，适当减少精制主食比例',
      timing: '日常坚持',
      department: null,
      caution: null,
      sourceRefs: ['D1#p1'],
      status: 'open',
      userScheduleText: null
    }
  ];

  let docs: V4DocumentListItem[] = [
    {
      id: 'doc-demo-1',
      memberId: 'm-demo-1',
      displayName: '血脂与血糖化验单.pdf',
      pageCount: 1,
      docType: 'lab',
      title: '生化全套化验单',
      organization: '示范中心医院',
      examDate: '2026-03-18',
      reportedSubjectName: '示例成员甲',
      status: 'ready_with_attention',
      excluded: false,
      errorCode: null,
      errorMessage: null,
      nonMedicalReason: null,
      jobStatus: 'succeeded',
      openAttentionCount: 1,
      suggestedMemberId: null,
      attentionReason: '低密度脂蛋白数值末位反光建议核对',
      createdAt: '2026-03-18T10:00:00Z',
      updatedAt: '2026-03-18T10:05:00Z'
    },
    {
      id: 'doc-demo-2',
      memberId: 'm-demo-1',
      displayName: '甲状腺彩超报告.png',
      pageCount: 1,
      docType: 'imaging',
      title: '甲状腺彩超',
      organization: '示范中心医院',
      examDate: '2026-03-18',
      reportedSubjectName: '示例成员甲',
      status: 'ready',
      excluded: false,
      errorCode: null,
      errorMessage: null,
      nonMedicalReason: null,
      jobStatus: 'succeeded',
      openAttentionCount: 0,
      suggestedMemberId: null,
      attentionReason: null,
      createdAt: '2026-03-18T11:00:00Z',
      updatedAt: '2026-03-18T11:03:00Z'
    },
    {
      id: 'doc-demo-3',
      memberId: 'm-demo-1',
      displayName: '另一份待确认归属化验单.jpg',
      pageCount: 1,
      docType: 'lab',
      title: '肝功生化复查单',
      organization: '示范中心医院',
      examDate: '2026-03-19',
      reportedSubjectName: '示例成员乙',
      status: 'needs_member',
      excluded: false,
      errorCode: null,
      errorMessage: null,
      nonMedicalReason: null,
      jobStatus: 'succeeded',
      openAttentionCount: 1,
      suggestedMemberId: 'm-demo-2',
      attentionReason: '报告姓名与当前成员不一致，疑似属于“示例成员乙”',
      createdAt: '2026-03-19T09:00:00Z',
      updatedAt: '2026-03-19T09:01:00Z'
    }
  ];

  let aiSettings: V4AiSettingsView = {
    configured: true,
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: DEFAULT_RECOMMENDED_MODEL,
    assessModel: null,
    reviewModel: null,
    concurrency: 4,
    recipientLabel: 'Google Gemini API',
    hasStoredApiKey: true,
    consentedRecipient: null,
    lastTestOk: true,
    lastTestMessage: '预览模式已就绪',
    lastTestLatencyMs: 120,
    cliExecutablePath: null,
    detectedClis: [
      {
        id: 'codex',
        label: 'Codex CLI',
        installed: true,
        executablePath: '/usr/local/bin/codex',
        version: '0.118.0',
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
        installed: true,
        executablePath: '/usr/local/bin/claude',
        version: '2.1.0',
        diagnostic: null
      },
      {
        id: 'gemini',
        label: 'Gemini CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      },
      {
        id: 'qwen',
        label: 'Qwen Code CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      },
      {
        id: 'kimi',
        label: 'Kimi CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      },
      {
        id: 'opencode',
        label: 'OpenCode CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      },
      {
        id: 'iflow',
        label: 'iFlow CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      },
      {
        id: 'codebuddy',
        label: 'CodeBuddy CLI',
        installed: false,
        executablePath: null,
        version: null,
        diagnostic: null
      }
    ]
  };

  let consentedEndpointKey: string | null = null;

  const extractOpenCodeProviders = (settings: {
    model?: string | null;
    assessModel?: string | null;
    reviewModel?: string | null;
  }): string[] => {
    const providers = new Set<string>();
    for (const raw of [settings.model, settings.assessModel, settings.reviewModel]) {
      const trimmed = raw?.trim() ?? '';
      const slashIdx = trimmed.indexOf('/');
      if (slashIdx > 0) {
        const provider = trimmed.slice(0, slashIdx).trim().toLowerCase();
        if (provider) providers.add(provider);
      }
    }
    return [...providers].sort();
  };

  const computeConsentEndpointKey = (settings: {
    protocol: V4AiSettingsView['protocol'];
    baseUrl: string;
    model?: string | null;
    assessModel?: string | null;
    reviewModel?: string | null;
    cliExecutablePath?: string | null;
  }): string => {
    const trimmedUrl = settings.baseUrl.trim();
    if (settings.protocol === 'cli_agent' || /^cli:\/\//i.test(trimmedUrl)) {
      const cliId = parseCliProviderFromBaseUrl(trimmedUrl);
      const baseKey = cliId
        ? `v4:cli_agent:cli://${cliId}`
        : `v4:cli_agent:${trimmedUrl.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()}`;
      const suffixes: string[] = [];
      const trimmedExecPath = (settings.cliExecutablePath ?? '').trim();
      if (trimmedExecPath) {
        suffixes.push(`exec=${trimmedExecPath.replace(/\\/g, '/')}`);
      }
      if (cliId === 'opencode') {
        const providers = extractOpenCodeProviders(settings);
        if (providers.length > 0) {
          suffixes.push(`provider=${providers.join(',')}`);
        }
      }
      return suffixes.length > 0 ? `${baseKey}|${suffixes.join('|')}` : baseKey;
    }
    try {
      const parsed = new URL(trimmedUrl);
      const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
      return `v4:${settings.protocol}:${parsed.origin.toLowerCase()}${pathname}${parsed.search || ''}`;
    } catch {
      const noHash = trimmedUrl.replace(/#.*$/, '');
      const qIdx = noHash.indexOf('?');
      const pathPart = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).replace(/\/+$/, '').toLowerCase();
      const searchPart = qIdx >= 0 ? noHash.slice(qIdx) : '';
      return `v4:${settings.protocol}:${pathPart}${searchPart}`;
    }
  };

  const docListeners = new Set<(p: V4EventPayloadMap['documentUpdated']) => void>();
  const chatListeners = new Set<(p: V4EventPayloadMap['chatStreamEvent']) => void>();
  let nextPreviewIdSeq = 0;
  const nextPreviewId = (prefix: string) => `${prefix}-${Date.now()}-${++nextPreviewIdSeq}`;

  let chatThreads: V4ChatThreadSummary[] = [
    {
      id: 'chat-demo-1',
      memberId: 'm-demo-1',
      title: '体检血脂与饮食建议咨询',
      messageCount: 2,
      lastPreview: '结合您 2026-03-18 的体检记录，低密度脂蛋白胆固醇 4.18 mmol/L 略高于参考上限…',
      createdAt: '2026-03-19T09:00:00Z',
      updatedAt: '2026-03-19T09:01:00Z'
    }
  ];
  let chatMessages: V4ChatMessageView[] = [
    {
      id: 'cmsg-demo-1',
      threadId: 'chat-demo-1',
      memberId: 'm-demo-1',
      role: 'user',
      content: '这次体检报告里最需要注意什么？',
      attachments: [],
      citations: [],
      modelId: null,
      status: 'completed',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: '2026-03-19T09:00:00Z'
    },
    {
      id: 'cmsg-demo-2',
      threadId: 'chat-demo-1',
      memberId: 'm-demo-1',
      role: 'assistant',
      content: '结合您 2026-03-18 的体检记录，最值得留意的是**血脂（低密度脂蛋白胆固醇 4.18 mmol/L）**[D1#p1]。\n\n- **原因与趋势**：近三次体检呈温和上升（3.50 → 3.82 → 4.18）。\n- **日常建议**：主食适量减半并增加深色蔬菜与豆制品，保持规律快走。',
      attachments: [],
      citations: [
        {
          ref: 'D1#p1',
          targetType: 'document_page',
          documentId: 'doc-demo-1',
          pageNumber: 1,
          label: '2026-03-18 年度全面体检报告 第1页'
        }
      ],
      modelId: DEFAULT_RECOMMENDED_MODEL,
      status: 'completed',
      errorMessage: null,
      safetyFlagged: false,
      safetyNotice: null,
      redFlagDetected: false,
      createdAt: '2026-03-19T09:01:00Z'
    }
  ];
  const activeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const buildStats = () => ({
    totalCount: docs.length,
    queuedCount: docs.filter((d) => d.status === 'queued' || d.status === 'unassigned').length,
    runningCount: docs.filter((d) => d.status === 'extracting').length,
    needsMemberCount: docs.filter((d) => d.status === 'needs_member').length,
    needsAttentionCount: docs.filter((d) => d.status === 'ready_with_attention').length,
    failedCount: docs.filter((d) => d.status === 'failed').length,
    readyCount: docs.filter((d) => d.status === 'ready' || d.status === 'ready_with_attention' || d.status === 'non_medical').length,
    isProcessing: false
  });

  return {
    async bootstrap() {
      return {
        ok: true,
        data: {
          platform: 'darwin',
          appVersion: '0.1.0-v4',
          members,
          activeMemberId: members[0]?.id ?? null,
          aiSettings,
          queueStats: buildStats(),
          legacyMigratedCount: 0
        }
      };
    },
    async listMembers() {
      return { ok: true, data: members };
    },
    async saveMember(input) {
      if (input.id) {
        const existing = members.find((m) => m.id === input.id);
        if (existing) {
          const updated: V4MemberSummary = {
            ...existing,
            displayName: input.displayName,
            relation: input.relation ?? existing.relation,
            birthYear: input.birthYear !== undefined ? input.birthYear : existing.birthYear,
            genderContext: input.genderContext !== undefined ? input.genderContext : existing.genderContext,
            aliases: input.aliases ?? existing.aliases,
            familyContextNote: input.familyContextNote !== undefined ? input.familyContextNote : existing.familyContextNote
          };
          members = members.map((m) => (m.id === input.id ? updated : m));
          return { ok: true, data: updated };
        }
      }
      const created: V4MemberSummary = {
        id: input.id ?? nextPreviewId('m'),
        displayName: input.displayName,
        relation: input.relation ?? '家人',
        birthYear: input.birthYear ?? null,
        genderContext: input.genderContext ?? null,
        aliases: input.aliases ?? [],
        familyContextNote: input.familyContextNote ?? null,
        dataVersion: 1,
        documentCount: 0,
        attentionCount: 0,
        hasPublishedAssessment: false,
        assessmentOutdated: false
      };
      members = [...members, created];
      return { ok: true, data: created };
    },
    async archiveMember(memberId) {
      members = members.filter((m) => m.id !== memberId);
      return { ok: true, data: { memberId } };
    },
    async getMemberOverview(memberId) {
      const member = members.find((m) => m.id === memberId) ?? members[0]!;
      const memberLabs = labs.filter((l) => l.memberId === member.id);
      const memberFindings = findings.filter((f) => f.memberId === member.id);
      const memberAttentions = memberLabs
        .filter((l) => l.needsAttention)
        .map((l) => ({
          id: `att-${l.id}`,
          memberId: member.id,
          documentId: l.documentId,
          itemType: 'lab_result' as const,
          targetId: l.id,
          pageNumber: l.pageNumber,
          regionHint: l.regionHint,
          title: l.rawName,
          reason: l.attentionReason ?? '建议核对',
          suggestedMemberId: null,
          status: 'open' as const
        }));
      return {
        ok: true,
        data: {
          member,
          publishedAssessment: member.hasPublishedAssessment
            ? {
              id: 'snap-demo',
              version: 1,
              basedOnDataVersion: 2,
              currentDataVersion: member.dataVersion,
              isOutdated: member.assessmentOutdated,
              reviewStatus: 'verified_passed',
              modelId: DEFAULT_RECOMMENDED_MODEL,
              publishedAt: '2026-03-18T12:00:00Z',
              safetyRemovedCount: 0,
              overview: {
                headline: '整体代谢基本平稳，血脂与甲状腺建议按期跟进',
                summary: '空腹血糖保持在理想范围内；低密度脂蛋白胆固醇近三次呈现轻度上升，结合甲状腺微小结节的常规随访建议，可在下次就诊时一并与医生沟通。',
                limitations: ['部分数值末位存在反光，已标为待核对项以供对照原图确认']
              },
              systems: [
                {
                  systemId: 'cardiovascular',
                  status: 'attention',
                  headline: '血脂指标呈温和上升，值得近期关注',
                  summary: '低密度脂蛋白胆固醇 4.18 mmol/L 高于参考上限 3.40 mmol/L，近三年呈上升态势，建议带着记录咨询心内科医生。',
                  keyFacts: ['低密度脂蛋白胆固醇 4.18 mmol/L（参考 < 3.40）'],
                  sourceRefs: ['D1#p1']
                },
                {
                  systemId: 'endocrine_metabolic',
                  status: 'normal',
                  headline: '空腹血糖平稳，甲状腺微小结节按期复查',
                  summary: '空腹血糖 5.35 mmol/L 位于正常区间；甲状腺右叶 4×3mm 小结节属常规随访级别。',
                  keyFacts: ['空腹血糖 5.35 mmol/L（正常）', '甲状腺彩超 TI-RADS 3类'],
                  sourceRefs: ['D1#p1', 'D2#p1']
                }
              ],
              crossSystemInsights: [
                {
                  id: 'ci-1',
                  title: '血脂上升与居家血压趋势可一并评估',
                  summary: '结合近期轻度偏高的血脂数值与居家血压测量，就诊时一并带给医生参考会更有帮助。',
                  relatedSystems: ['cardiovascular', 'endocrine_metabolic'],
                  sourceRefs: ['D1#p1', 'N1']
                }
              ]
            }
            : null,
          assessmentJobStatus: null,
          assessmentJobError: null,
          labResults: memberLabs,
          labTrends: [
            {
              seriesKey: 'ldl',
              displayName: '低密度脂蛋白胆固醇',
              canonicalCode: 'loinc-like-ldl-c',
              systemIds: ['cardiovascular'],
              unit: 'mmol/L',
              refLow: null,
              refHigh: 3.4,
              refText: '< 3.40',
              hasAbnormal: true,
              points: [
                { date: '2024-03-15', valueText: '3.50', numericValue: 3.5, unit: 'mmol/L', refLow: null, refHigh: 3.4, refText: '<3.4', abnormalFlag: 'high', sourceDocIds: ['old-1'], needsAttention: false },
                { date: '2025-03-12', valueText: '3.82', numericValue: 3.82, unit: 'mmol/L', refLow: null, refHigh: 3.4, refText: '<3.4', abnormalFlag: 'high', sourceDocIds: ['old-2'], needsAttention: false },
                { date: '2026-03-18', valueText: memberLabs[0]?.valueText ?? '4.18?', numericValue: memberLabs[0]?.numericValue ?? 4.18, unit: 'mmol/L', refLow: null, refHigh: 3.4, refText: '<3.4', abnormalFlag: memberLabs[0]?.abnormalFlag ?? 'high', sourceDocIds: ['doc-demo-1'], needsAttention: memberLabs[0]?.needsAttention ?? false }
              ]
            }
          ],
          clinicalFindings: memberFindings,
          notes: notes.filter((n) => n.memberId === member.id),
          actions: actions.filter((a) => a.memberId === member.id),
          openAttentions: memberAttentions
        }
      };
    },
    async saveNote(input) {
      const item: V4MemberNoteView = {
        id: `note-${Date.now()}`,
        memberId: input.memberId,
        kind: input.kind ?? 'self_note',
        effectiveDate: input.effectiveDate ?? null,
        content: input.content,
        createdAt: new Date().toISOString()
      };
      notes = [item, ...notes];
      return { ok: true, data: item };
    },
    async deleteNote(noteId) {
      notes = notes.filter((n) => n.id !== noteId);
      return { ok: true, data: { deleted: true } };
    },
    async listDocuments(memberId) {
      const filtered = memberId ? docs.filter((d) => d.memberId === memberId) : docs;
      return { ok: true, data: { documents: filtered, stats: buildStats() } };
    },
    async pickAndImportDocuments() {
      return { ok: true, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } };
    },
    async importPaths() {
      return { ok: true, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } };
    },
    async importDroppedFiles() {
      return { ok: true, data: { importedCount: 0, deduplicatedCount: 0, rejected: [], startedProcessing: false } };
    },
    async reassignDocument(input) {
      docs = docs.map((d) => (d.id === input.documentId
        ? { ...d, memberId: input.newMemberId, status: 'ready', openAttentionCount: 0, attentionReason: null }
        : d));
      for (const l of docListeners) l({ documentId: input.documentId, memberId: input.newMemberId, status: 'ready' });
      return { ok: true, data: { reusedChunks: true, status: 'ready' } };
    },
    async setDocumentExcluded(documentId, excluded) {
      let target: (typeof docs)[number] | undefined;
      docs = docs.map((d) => {
        if (d.id === documentId) {
          target = { ...d, excluded };
          return target;
        }
        return d;
      });
      if (target) {
        for (const l of docListeners) l({ documentId, memberId: target.memberId, status: target.status });
      }
      return { ok: true, data: { documentId, excluded } };
    },
    async deleteDocument(documentId) {
      const target = docs.find((d) => d.id === documentId);
      docs = docs.filter((d) => d.id !== documentId);
      if (target) {
        for (const l of docListeners) l({ documentId, memberId: target.memberId, status: 'failed' });
      }
      return { ok: true, data: { deleted: true } };
    },
    async getPagePreview(documentId, pageNumber = 1, expectedMemberId) {
      const doc = docs.find((d) => d.id === documentId);
      if (!doc || (expectedMemberId && (doc.memberId !== expectedMemberId || doc.excluded))) {
        return {
          ok: false,
          error: { code: 'DOC_NOT_FOUND', message: '该参考资料已移除或改归其他成员档案', retryable: false }
        };
      }
      return {
        ok: true,
        data: {
          documentId,
          pageNumber,
          totalPages: 1,
          pageNumbers: [1],
          dataUrl: createPreviewImageUrl(doc?.title ?? doc?.displayName ?? '报告样张'),
          nativeText: null
        }
      };
    },
    async updateFact(input) {
      if (input.delete) {
        if (input.kind === 'lab_result') {
          labs = labs.filter((l) => l.id !== input.id);
        } else {
          findings = findings.filter((f) => f.id !== input.id);
        }
        return { ok: true, data: { updated: true } };
      }
      if (input.kind === 'lab_result') {
        labs = labs.map((l) => (l.id === input.id
          ? {
            ...l,
            rawName: input.rawName ?? l.rawName,
            valueText: input.valueText ?? l.valueText,
            numericValue: input.numericValue !== undefined ? input.numericValue : l.numericValue,
            abnormalFlag: input.abnormalFlag ?? l.abnormalFlag,
            needsAttention: false,
            attentionReason: null,
            userEdited: true
          }
          : l));
        docs = docs.map((d) => (d.id === 'doc-demo-1' ? { ...d, status: 'ready', openAttentionCount: 0 } : d));
      } else {
        findings = findings.map((f) => (f.id === input.id ? { ...f, needsAttention: false, userEdited: true } : f));
      }
      return { ok: true, data: { updated: true } };
    },
    async updateAction(input) {
      actions = actions.map((a) => (a.id === input.actionId
        ? {
          ...a,
          status: input.status ?? a.status,
          userScheduleText: input.userScheduleText !== undefined ? input.userScheduleText : a.userScheduleText
        }
        : a));
      return { ok: true, data: actions.find((a) => a.id === input.actionId)! };
    },
    async processAll(input) {
      const expectedEndpointKey = computeConsentEndpointKey(aiSettings);
      const expectedRecipient = aiSettings.recipientLabel;
      if (
        input?.consentAcceptedRecipient === expectedRecipient
        && input?.consentAcceptedEndpointKey === expectedEndpointKey
      ) {
        aiSettings = { ...aiSettings, consentedRecipient: expectedRecipient };
        consentedEndpointKey = expectedEndpointKey;
      }
      if (
        !aiSettings.consentedRecipient
        || aiSettings.consentedRecipient !== expectedRecipient
        || !consentedEndpointKey
        || consentedEndpointKey !== expectedEndpointKey
      ) {
        return {
          ok: false,
          error: {
            code: 'CONSENT_REQUIRED',
            message: `即将向“${aiSettings.recipientLabel}”发送资料进行解读，请先确认知情同意`,
            retryable: false,
            recipientLabel: aiSettings.recipientLabel,
            endpointUrl: aiSettings.baseUrl,
            endpointKey: expectedEndpointKey
          }
        };
      }
      members = members.map((m) => ({ ...m, assessmentOutdated: false }));
      return { ok: true, data: { started: true, queuedCount: 0, resumedAuthCount: 0, requeuedFailedCount: 0 } };
    },
    async getAiSettings() {
      return { ok: true, data: aiSettings };
    },
    async saveAndTestAiSettings(input) {
      const prevEndpointKey = computeConsentEndpointKey(aiSettings);
      const prevRecipient = aiSettings.recipientLabel;
      const nextCliPath = input.protocol === 'cli_agent' ? (input.cliExecutablePath?.trim() || null) : null;
      const nextRecipient = (input.recipientLabel?.trim() || inferProviderRecipientLabel(input.protocol, input.baseUrl)).trim();
      const nextEndpointKey = computeConsentEndpointKey({
        protocol: input.protocol,
        baseUrl: input.baseUrl,
        model: input.model,
        assessModel: input.assessModel ?? null,
        reviewModel: input.reviewModel ?? null,
        cliExecutablePath: nextCliPath
      });
      const sameEndpoint = prevEndpointKey === nextEndpointKey;
      const consentInvalidated = !sameEndpoint || nextRecipient !== prevRecipient;
      if (consentInvalidated) {
        consentedEndpointKey = null;
      }
      aiSettings = {
        ...aiSettings,
        configured: true,
        protocol: input.protocol,
        baseUrl: input.baseUrl,
        model: input.model,
        assessModel: input.assessModel ?? null,
        reviewModel: input.reviewModel ?? null,
        concurrency: input.concurrency,
        recipientLabel: nextRecipient,
        hasStoredApiKey: input.protocol === 'cli_agent'
          ? false
          : (input.clearStoredKey ? false : Boolean(input.apiKey || (sameEndpoint && aiSettings.hasStoredApiKey))),
        consentedRecipient: consentInvalidated ? null : aiSettings.consentedRecipient,
        cliExecutablePath: nextCliPath,
        lastTestOk: true,
        lastTestMessage: '连通测试成功',
        lastTestLatencyMs: 85
      };
      return { ok: true, data: aiSettings };
    },
    async listChatThreads(memberId) {
      const list = chatThreads
        .filter((t) => t.memberId === memberId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { ok: true, data: list };
    },
    async getChatThread(input) {
      const thread = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
      if (!thread) {
        return {
          ok: false,
          error: { code: 'THREAD_NOT_FOUND', message: '未找到对应的健康咨询对话', retryable: false }
        };
      }
      return {
        ok: true,
        data: {
          thread,
          messages: chatMessages.filter((m) => m.threadId === input.threadId && m.memberId === input.memberId),
          isStreaming: activeTimers.has(`${input.memberId}:${input.threadId}`)
        }
      };
    },
    async createChatThread(input) {
      const now = new Date().toISOString();
      const created: V4ChatThreadSummary = {
        id: nextPreviewId('chat'),
        memberId: input.memberId,
        title: input.title?.trim() || '新健康咨询',
        messageCount: 0,
        lastPreview: null,
        createdAt: now,
        updatedAt: now
      };
      chatThreads = [created, ...chatThreads];
      return { ok: true, data: created };
    },
    async deleteChatThread(input) {
      const existing = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
      if (!existing) {
        return { ok: true, data: { deleted: false } };
      }
      const timerKey = `${input.memberId}:${input.threadId}`;
      const timer = activeTimers.get(timerKey);
      if (timer) {
        clearTimeout(timer);
        activeTimers.delete(timerKey);
      }
      chatThreads = chatThreads.filter((t) => !(t.id === input.threadId && t.memberId === input.memberId));
      chatMessages = chatMessages.filter((m) => !(m.threadId === input.threadId && m.memberId === input.memberId));
      return { ok: true, data: { deleted: true } };
    },
    async sendChatMessage(input) {
      const expectedEndpointKey = computeConsentEndpointKey(aiSettings);
      const expectedRecipient = aiSettings.recipientLabel;
      if (
        input.consentAcceptedRecipient === expectedRecipient
        && input.consentAcceptedEndpointKey === expectedEndpointKey
      ) {
        aiSettings = { ...aiSettings, consentedRecipient: expectedRecipient };
        consentedEndpointKey = expectedEndpointKey;
      }
      if (
        !aiSettings.consentedRecipient
        || aiSettings.consentedRecipient !== expectedRecipient
        || !consentedEndpointKey
        || consentedEndpointKey !== expectedEndpointKey
      ) {
        return {
          ok: false,
          error: {
            code: 'CONSENT_REQUIRED',
            message: `即将向“${aiSettings.recipientLabel}”发送脱敏健康档案进行问答，请先确认知情同意`,
            retryable: false,
            recipientLabel: aiSettings.recipientLabel,
            endpointUrl: aiSettings.baseUrl,
            endpointKey: expectedEndpointKey
          }
        };
      }

      const member = members.find((m) => m.id === input.memberId);
      if (!member) {
        return { ok: false, error: { code: 'MEMBER_NOT_FOUND', message: '未找到成员', retryable: false } };
      }

      const now = new Date().toISOString();
      let thread: V4ChatThreadSummary | undefined;
      if (input.threadId) {
        thread = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
        if (!thread) {
          return { ok: false, error: { code: 'THREAD_NOT_FOUND', message: '当前对话不属于所选成员或已被删除', retryable: false } };
        }
        if (activeTimers.has(`${input.memberId}:${thread.id}`)) {
          return { ok: false, error: { code: 'CHAT_STREAM_BUSY', message: '上一条回复仍在生成中，请稍候或先点击停止生成', retryable: false } };
        }
      }
      if (!thread) {
        const clean = input.text.trim();
        thread = {
          id: nextPreviewId('chat'),
          memberId: input.memberId,
          title: clean ? (clean.length > 16 ? `${clean.slice(0, 16)}…` : clean) : '图片健康咨询',
          messageCount: 0,
          lastPreview: null,
          createdAt: now,
          updatedAt: now
        };
        chatThreads = [thread, ...chatThreads];
      }

      const attachments: V4ChatAttachmentView[] = (input.attachments ?? []).map((att, idx) => ({
        id: `${nextPreviewId('att')}-${idx}`,
        displayName: att.displayName ?? `图片-${idx + 1}.png`,
        mimeType: 'image/png',
        dataUrl: att.dataUrl
      }));

      const userMessage: V4ChatMessageView = {
        id: `${nextPreviewId('cmsg')}-u`,
        threadId: thread.id,
        memberId: input.memberId,
        role: 'user',
        content: input.text,
        attachments,
        citations: [],
        modelId: null,
        status: 'completed',
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: /胸痛|呼吸困难|晕厥|呕血|黑便/.test(input.text),
        createdAt: now
      };
      const assistantMessage: V4ChatMessageView = {
        id: `${nextPreviewId('cmsg')}-a`,
        threadId: thread.id,
        memberId: input.memberId,
        role: 'assistant',
        content: '',
        attachments: [],
        citations: [],
        modelId: aiSettings.model,
        status: 'streaming',
        errorMessage: null,
        safetyFlagged: false,
        safetyNotice: null,
        redFlagDetected: userMessage.redFlagDetected,
        createdAt: now
      };

      chatMessages = [...chatMessages, userMessage, assistantMessage];
      const nextCount = chatMessages.filter((m) => m.threadId === thread!.id && m.memberId === input.memberId).length;
      const updatedThread: V4ChatThreadSummary = {
        ...thread,
        title: thread.title === '新健康咨询' && input.text.trim() ? input.text.trim().slice(0, 16) : thread.title,
        messageCount: nextCount,
        lastPreview: input.text.trim() || '图片健康咨询',
        updatedAt: now
      };
      chatThreads = chatThreads.map((t) => (t.id === updatedThread.id && t.memberId === input.memberId ? updatedThread : t));

      const tid = updatedThread.id;
      const timerKey = `${input.memberId}:${tid}`;
      const timer = setTimeout(() => {
        activeTimers.delete(timerKey);
        const liveMember = members.find((m) => m.id === input.memberId);
        const liveThread = chatThreads.find((t) => t.id === tid && t.memberId === input.memberId);
        if (!liveMember || !liveThread) {
          return;
        }
        const liveDoc = docs.find(
          (d) => d.memberId === input.memberId && !d.excluded && (d.status === 'ready' || d.status === 'ready_with_attention')
        );
        const replyBody = liveDoc
          ? `已结合**${liveMember.displayName}（${liveMember.relation}）**的近期检查档案为您整理[D1#p1]：\n\n1. **结合当前情况**：建议持续关注血脂与血压变化，用药或进补前请核对说明书中的肝肾及胃肠注意事项。\n2. **就医准备**：如症状持续或加重要及时前往线下门诊，将近期指标单带给医生核对。`
          : `当前暂未导入**${liveMember.displayName}（${liveMember.relation}）**的体检报告或检验记录。\n\n以下为一般性健康与就医参考建议：建议注意休息与清淡饮食，如有明显不适或用药疑问请及时咨询线下医生或药师。`;

        const completed: V4ChatMessageView = {
          ...assistantMessage,
          content: replyBody,
          citations: liveDoc
            ? [{
              ref: 'D1#p1',
              targetType: 'document_page',
              documentId: liveDoc.id,
              pageNumber: 1,
              label: `${liveDoc.examDate ?? '近期'} ${liveDoc.title} 第1页`
            }]
            : [],
          status: 'completed'
        };
        chatMessages = chatMessages.map((m) => (m.id === completed.id ? completed : m));
        chatThreads = chatThreads.map((t) => (t.id === tid && t.memberId === input.memberId
          ? { ...t, lastPreview: replyBody.slice(0, 40), updatedAt: new Date().toISOString() }
          : t));
        for (const l of chatListeners) {
          l({
            memberId: input.memberId,
            threadId: tid,
            messageId: completed.id,
            phase: 'completed',
            message: completed,
            threadTitle: liveThread.title
          });
        }
      }, 60);
      activeTimers.set(timerKey, timer);

      return {
        ok: true,
        data: {
          thread: updatedThread,
          userMessage,
          assistantMessage
        }
      };
    },
    async abortChatStream(input) {
      const thread = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
      if (!thread) {
        return { ok: true, data: { aborted: false } };
      }
      const timerKey = `${input.memberId}:${input.threadId}`;
      const timer = activeTimers.get(timerKey);
      if (!timer) {
        return { ok: true, data: { aborted: false } };
      }
      clearTimeout(timer);
      activeTimers.delete(timerKey);
      const targetMsg = chatMessages.find(
        (m) => m.threadId === input.threadId && m.memberId === input.memberId && m.role === 'assistant' && m.status === 'streaming'
      );
      if (targetMsg) {
        const abortedMsg: V4ChatMessageView = {
          ...targetMsg,
          status: 'aborted',
          errorMessage: '已停止本次生成'
        };
        chatMessages = chatMessages.map((m) => (m.id === abortedMsg.id ? abortedMsg : m));
        for (const l of chatListeners) {
          l({
            memberId: input.memberId,
            threadId: input.threadId,
            messageId: abortedMsg.id,
            phase: 'aborted',
            message: abortedMsg
          });
        }
      }
      return { ok: true, data: { aborted: true } };
    },
    async pickChatImages() {
      return {
        ok: true,
        data: [{
          displayName: '示例提问图片.png',
          mimeType: 'image/png',
          dataUrl: createPreviewImageUrl('提问附图示例')
        }]
      };
    },
    async getChatAttachment(input) {
      const thread = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
      if (!thread) {
        return { ok: false, error: { code: 'THREAD_NOT_FOUND', message: '未找到会话', retryable: false } };
      }
      for (const msg of chatMessages) {
        if (msg.threadId !== input.threadId || msg.memberId !== input.memberId) continue;
        const found = msg.attachments.find((a) => a.id === input.attachmentId);
        if (found?.dataUrl) {
          return {
            ok: true,
            data: {
              attachmentId: found.id,
              mimeType: found.mimeType,
              dataUrl: found.dataUrl
            }
          };
        }
      }
      return { ok: false, error: { code: 'ATTACHMENT_NOT_FOUND', message: '未找到图片附件', retryable: false } };
    },
    async extractChatNotes(input) {
      const thread = chatThreads.find((t) => t.id === input.threadId && t.memberId === input.memberId);
      if (!thread) {
        return { ok: false, error: { code: 'THREAD_NOT_FOUND', message: '当前对话不属于所选成员或已被删除', retryable: false } };
      }
      const threadMsgs = chatMessages.filter(
        (m) => m.threadId === input.threadId && m.memberId === input.memberId && m.role === 'user'
      );
      const today = new Date().toISOString().slice(0, 10);
      if (threadMsgs.length === 0) {
        return {
          ok: true,
          data: {
            memberId: input.memberId,
            threadId: input.threadId,
            modelId: aiSettings.model,
            items: [],
            reasonIfEmpty: '当前对话还没有成员本人的状态或习惯描述，暂无需记入个人记录。'
          }
        };
      }
      const combinedUserText = threadMsgs.map((m) => m.content.trim()).filter(Boolean).join('；');
      const summary = combinedUserText.length > 180 ? `${combinedUserText.slice(0, 180)}…` : combinedUserText;
      return {
        ok: true,
        data: {
          memberId: input.memberId,
          threadId: input.threadId,
          modelId: aiSettings.model,
          items: summary
            ? [{ kind: '症状与习惯', effectiveDate: today, content: `对话提炼个人情况：${summary}` }]
            : [],
          reasonIfEmpty: summary ? null : '当前对话未发现需要新增的个人近期状态或习惯信息。'
        }
      };
    },
    onDocumentUpdated(listener) {
      docListeners.add(listener);
      return () => docListeners.delete(listener);
    },
    onJobUpdated() {
      return () => {};
    },
    onAssessmentUpdated() {
      return () => {};
    },
    onChatStreamEvent(listener) {
      chatListeners.add(listener);
      return () => chatListeners.delete(listener);
    }
  };
}

let cachedPreviewBridge: HealthDesktopV4Bridge | null = null;

export function getDesktopV4Bridge(): HealthDesktopV4Bridge {
  if (typeof window !== 'undefined' && window.healthDesktopV4) {
    return window.healthDesktopV4;
  }
  if (!cachedPreviewBridge) {
    cachedPreviewBridge = createPreviewBridge();
  }
  return cachedPreviewBridge;
}
