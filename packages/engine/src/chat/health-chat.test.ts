import { describe, expect, it } from 'vitest';
import { applySafetyGuard, detectClinicalRedlineViolation } from '../assessment/safety-guard.js';
import { buildNormalizedLabTrends, softNormalizeClinicalFinding, softNormalizeLabResult } from '../normalize/soft-normalize.js';
import {
  buildChatNoteExtractionPrompts,
  buildChatThreadTitle,
  buildMemberChatContext,
  createSafeChatStreamGate,
  detectAcuteRedFlags,
  extractChatCitations,
  extractHealthNotesFromChat,
  remapHistoricalAssistantCitations,
  sanitizeChatAssistantReply,
  selectChatHistoryWindow,
  stripInvalidChatCitations
} from './health-chat.js';

describe('健康 AI 对话上下文构建、急症红旗与临床红线守卫', () => {
  it('构建脱敏全量档案上下文、识别急症红旗并生成会话标题', () => {
    const lab = softNormalizeLabResult('doc-1', {
      rawName: '低密度脂蛋白胆固醇',
      valueText: '4.18',
      numericValue: 4.18,
      comparator: 'eq',
      unit: 'mmol/L',
      refLow: null,
      refHigh: 3.4,
      refText: '<3.40',
      abnormalFlag: 'high',
      examDate: '2026-03-18',
      specimen: '血清',
      method: null,
      pageNumber: 2,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });
    const trends = buildNormalizedLabTrends([lab]);

    const bundle = buildMemberChatContext({
      analysisDate: '2026-04-01',
      member: {
        relation: '本人',
        birthYear: 1986,
        genderContext: '男',
        familyContextNote: '平时面食较多，测试成员甲既往对青霉素皮试阳性，手机号 13800138000'
      },
      documents: [{
        documentId: 'doc-1',
        docType: 'checkup',
        title: '测试成员甲 2026 年度体检报告',
        examDate: '2026-03-18',
        pageCount: 5,
        labResults: [lab],
        clinicalFindings: [softNormalizeClinicalFinding('doc-1', {
          kind: 'imaging',
          title: '胃镜检查',
          department: '消化内科',
          bodyPart: '胃',
          examDate: '2026-03-18',
          startPage: 3,
          endPage: 3,
          findings: '胃窦粘膜充血水肿，见散在糜烂灶',
          impression: '慢性非萎缩性胃炎伴糜烂',
          recommendations: '清淡饮食，定期随访',
          keyMetrics: {},
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        })]
      }],
      trends,
      notes: [{
        noteId: 'note-1',
        kind: '用药备注',
        effectiveDate: '2026-03-20',
        text: '测试成员甲近期偶有反酸，手机号 13800138000'
      }],
      knownNames: ['测试成员甲']
    });

    expect(bundle.systemPrompt).not.toContain('测试成员甲');
    expect(bundle.systemPrompt).not.toContain('13800138000');
    expect(bundle.systemPrompt).toContain('[已脱敏手机号]');
    expect(bundle.systemPrompt).toContain('低密度脂蛋白胆固醇');
    expect(bundle.systemPrompt).toContain('慢性非萎缩性胃炎伴糜烂');
    expect(bundle.systemPrompt).toContain('共 5 页');

    expect(detectAcuteRedFlags('我今天突然胸痛压榨感，还喘不上气')).toBe(true);
    expect(detectAcuteRedFlags('这两天想吃点清淡的面条合适吗')).toBe(false);

    expect(buildChatThreadTitle('布洛芬缓释胶囊适合我的胃吗？', false)).toBe('布洛芬缓释胶囊适合我的胃吗');
    expect(buildChatThreadTitle('', true)).toBe('图片健康咨询');
  });

  it('严格拦截越界诊断/处方/中药指令并保留合法的风险核对与问诊建议', () => {
    const rawReply = [
      '结合您的慢性胃炎档案[D1#p3]，如果只是胃部隐痛，日常饮食要注意少食多餐。',
      '建议服用奥美拉唑 20mg 每日一次连吃两周。',
      '可考虑口服逍遥丸调理脾胃。',
      '您已确诊为冠心病，请立即停用阿司匹林。',
      '买药或就诊前，建议向医生或药师主动告知您既往有胃糜烂病史，确认是否存在刺激风险[D1#p3][N1]。'
    ].join('\n');

    const sanitized = sanitizeChatAssistantReply(rawReply);
    expect(sanitized.safetyFlagged).toBe(true);
    expect(sanitized.safetyNotice).toBeTruthy();
    expect(sanitized.text).toContain('少食多餐');
    expect(sanitized.text).toContain('主动告知您既往有胃糜烂病史');
    expect(sanitized.text).not.toContain('奥美拉唑 20mg');
    expect(sanitized.text).not.toContain('逍遥丸');
    expect(sanitized.text).not.toContain('已确诊为冠心病');
    expect(sanitized.text).not.toContain('立即停用阿司匹林');
  });

  it('引用角标校验丢弃不存在文档或越界页码，历史窗口限制 16 条且仅保留近 2 轮图片', () => {
    const cites = extractChatCitations(
      '参考结果[D1#p3]、不存在页面[D1#p99]、不存在文档[D9#p1]以及个人备注[N1]和无效备注[N8]。',
      {
        docRefMap: new Map([['D1', 'doc-1']]),
        docPageCounts: new Map([['D1', 5]]),
        docMetaByRef: new Map([['D1', { documentId: 'doc-1', title: '年度体检', date: '2026-03-18', pageCount: 5 }]]),
        noteRefMap: new Map([['N1', 'note-1']]),
        noteMetaByRef: new Map([['N1', { noteId: 'note-1', kind: '用药备注', effectiveDate: '2026-03-20' }]])
      }
    );

    expect(cites).toEqual([
      {
        ref: 'D1#p3',
        targetType: 'document_page',
        documentId: 'doc-1',
        pageNumber: 3,
        label: '2026-03-18 年度体检 第3页'
      },
      {
        ref: 'N1',
        targetType: 'note',
        noteId: 'note-1',
        label: '用药备注 (2026-03-20)'
      }
    ]);

    const rawHistory = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: i % 2 === 0 ? `测试成员甲第 ${i} 轮提问` : `第 ${i} 轮回复`,
      ...(i % 2 === 0 ? { images: [{ path: `/tmp/img-${i}.png`, mimeType: 'image/png' as const }] } : {})
    }));

    const window = selectChatHistoryWindow(rawHistory, ['测试成员甲']);
    expect(window).toHaveLength(16);
    expect(window[0]!.content).not.toContain('测试成员甲');
    const turnsWithImages = window.filter((m) => (m.images?.length ?? 0) > 0);
    expect(turnsWithImages).toHaveLength(2);
    expect(turnsWithImages.map((m) => m.images![0]!.path)).toEqual(['/tmp/img-16.png', '/tmp/img-18.png']);

    // 近 2 轮带图消息总数上限为 10：最新一轮优先完整保留，多余额度再分给上一轮
    const twoHeavyTurns = [
      {
        role: 'user' as const,
        content: '上一轮附 6 张',
        images: Array.from({ length: 6 }, (_, i) => ({ path: `/tmp/old-${i}.png`, mimeType: 'image/png' as const }))
      },
      { role: 'assistant' as const, content: '收到上一轮' },
      {
        role: 'user' as const,
        content: '最新一轮附 6 张',
        images: Array.from({ length: 6 }, (_, i) => ({ path: `/tmp/new-${i}.png`, mimeType: 'image/png' as const }))
      }
    ];
    const cappedWindow = selectChatHistoryWindow(twoHeavyTurns);
    expect(cappedWindow[0]!.images).toHaveLength(4);
    expect(cappedWindow[2]!.images).toHaveLength(6);

    const singleTenTurn = [{
      role: 'user' as const,
      content: '单轮附 10 张',
      images: Array.from({ length: 10 }, (_, i) => ({ path: `/tmp/ten-${i}.png`, mimeType: 'image/png' as const }))
    }];
    expect(selectChatHistoryWindow(singleTenTurn)[0]!.images).toHaveLength(10);
  });

  it('整段对话提炼个人记录：严格脱敏、零用户发言短路、清理角标、回退无效日期并去重已有记录', async () => {
    const prompts = buildChatNoteExtractionPrompts({
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1986, genderContext: '男' },
      messages: [
        { role: 'user', content: '测试成员甲这两天熬夜后晨起头晕，在家血压 138/88，手机号 13800138000', createdAt: '2026-12-03T08:00:00Z' },
        { role: 'assistant', content: '建议注意休息少熬夜，连续监测血压[D1#p1]。', createdAt: '2026-12-03T08:01:00Z' }
      ],
      existingNotes: [
        { kind: '既往史', effectiveDate: '2026-01-10', content: '既往青霉素皮试阳性' }
      ],
      knownNames: ['测试成员甲']
    });
    expect(prompts.hasUserStatements).toBe(true);
    expect(prompts.userPrompt).not.toContain('测试成员甲');
    expect(prompts.userPrompt).not.toContain('13800138000');
    expect(prompts.userPrompt).toContain('[已脱敏手机号]');
    expect(prompts.userPrompt).toContain('助手回复（仅供理解问答上下文，切勿记入个人记录）');

    // 1. 仅助手消息无用户发言时直接短路，不触发大模型调用
    let calls = 0;
    const emptyUserRes = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock AI',
        modelId: 'mock-model',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock AI', modelId: 'mock-model', message: 'ok' }),
        generateStructured: async () => {
          calls += 1;
          throw new Error('should not be called');
        }
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1986, genderContext: '男' },
      messages: [{ role: 'assistant', content: '您好，有什么可以帮您？' }]
    });
    expect(calls).toBe(0);
    expect(emptyUserRes.items).toEqual([]);

    // 2. 正常调用结构化提炼并清理 Markdown/角标、校验日期、过滤重复已有记录
    const res = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock AI',
        modelId: 'mock-model',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock AI', modelId: 'mock-model', message: 'ok' }),
        generateStructured: async <T>(req: { purpose: string; schema: { parse: (v: unknown) => T } }) => {
          expect(req.purpose).toBe('chat_note');
          return {
            data: req.schema.parse({
              items: [
                {
                  kind: '既往史',
                  effectiveDate: '2026-01-10',
                  content: '既往青霉素皮试阳性',
                  sourceMessageId: 'U1',
                  sourceQuote: '头晕'
                },
                {
                  kind: '居家自测',
                  effectiveDate: '2026-12-03',
                  content: '用户自述：**晨起居家血压 138/88 mmHg**[D1#p1]',
                  sourceMessageId: 'U1',
                  sourceQuote: '在家血压 138/88'
                },
                {
                  kind: '症状与习惯',
                  effectiveDate: '2026-99-99',
                  content: '测试成员甲近期熬夜后偶有晨起头晕，近两晚睡前饮浓茶',
                  sourceMessageId: 'U1',
                  sourceQuote: '熬夜后晨起头晕'
                },
                {
                  kind: '症状与习惯',
                  effectiveDate: '2026-99-99',
                  content: '测试成员甲近期熬夜后偶有晨起头晕',
                  sourceMessageId: 'U1',
                  sourceQuote: '熬夜后晨起头晕'
                },
                {
                  kind: '居家自测',
                  effectiveDate: '2026-12-03',
                  content: '每天步行一万步（未在对话中提及的编造项）',
                  sourceMessageId: 'U1',
                  sourceQuote: '根本不存在的原文引述'
                }
              ],
              reasonIfEmpty: null
            }),
            modelId: 'mock-model',
            latencyMs: 12,
            httpCallsMade: 1
          };
        }
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1986, genderContext: '男' },
      messages: [
        { role: 'user', content: '测试成员甲这两天熬夜后晨起头晕，在家血压 138/88', createdAt: '2026-12-03T08:00:00Z' }
      ],
      existingNotes: [
        { kind: '既往史', effectiveDate: '2026-01-10', content: '既往青霉素皮试阳性' }
      ],
      knownNames: ['测试成员甲']
    });

    expect(res.items).toEqual([
      { kind: '居家自测', effectiveDate: '2026-12-03', content: '晨起居家血压 138/88 mmHg', sourceMessageId: 'U1', evidenceQuote: '在家血压 138/88' },
      { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '[受检成员]近期熬夜后偶有晨起头晕', sourceMessageId: 'U1', evidenceQuote: '熬夜后晨起头晕' }
    ]);
  });

  it('回归：流式红线门控跨 chunk 拦截处方与误放行、上下文深度脱敏、附件名隔离及跨天自测不去重', async () => {
    // 1. 流式门控按句界过滤，跨 chunk 拆分 "建议立即" + "服用阿托伐他汀 20mg" 绝不泄漏，条件句放行，多行列表处方整行过滤
    const gate = createSafeChatStreamGate();
    const out1 = gate.push('目前血压略偏高。建议立即');
    expect(out1).toBe('目前血压略偏高。');
    const out2 = gate.push('服用阿托伐他汀 20mg 每晚一片。\n如果持续发烧可就医排查感染。\n- 停用降压药观察\n饮食注意少盐。');
    const flushed = gate.flush();
    const streamedTotal = `${out1}${out2}${flushed.text}`;
    expect(gate.hasSafetyFlagged()).toBe(true);
    expect(flushed.safetyFlagged).toBe(true);
    expect(streamedTotal).not.toContain('阿托伐他汀');
    expect(streamedTotal).not.toContain('停用降压药');
    expect(streamedTotal).toContain('如果持续发烧可就医排查感染');
    expect(streamedTotal).toContain('饮食注意少盐');

    // 超过 320 字且无句末标点时绝不按单换行提前切分，防止跨行指令泄漏
    const longGate = createSafeChatStreamGate();
    expect(longGate.push(`${'说明文字'.repeat(90)}\n建议立即停用降压药`)).toBe('');
    expect(longGate.flush().text).not.toContain('停用降压药');

    // "无需犹豫直接停用降压药" 与裸停服指令必拦截，"切勿自行停用降压药" 等风险提醒正常放行
    const sneak = sanitizeChatAssistantReply('无需犹豫直接停用降压药。切勿自行停用降压药，应先随访。');
    expect(sneak.safetyFlagged).toBe(true);
    expect(sneak.text).not.toContain('无需犹豫');
    expect(sneak.text).toContain('切勿自行停用降压药');

    for (const blocked of [
      '不要继续服用降压药，明天停了看看。',
      '您不要继续服用降压药。',
      '您不要**继续**服用降压药。',
      '建议**停用**降压药。',
      '您不要继[D99]续服用降压药。',
      '您不要继\u2060续服用降压药。',
      '您不要继\u{E0100}续服用降压药。',
      '目前已确诊为糖尿病。',
      '目前\u2060已确诊为糖尿病。',
      '目前\u{E0100}已确诊为糖尿病。',
      '请不要继续服用降压药。',
      '您可以暂停降压药。',
      '目前不必再服用二甲双胍了。',
      '立即停止服用降压药并观察。',
      '建议暂停服用阿托伐他汀。',
      '切勿自行停药, 停用降压药。',
      '建议补充维生素, 服用阿托伐他汀20mg。'
    ]) {
      const blockedRes = sanitizeChatAssistantReply(blocked);
      expect(blockedRes.safetyFlagged).toBe(true);
      expect(blockedRes.text).toContain('面诊判断');
      expect(blockedRes.text).not.toContain('降压药');
      expect(blockedRes.text).not.toContain('二甲双胍');
      expect(blockedRes.text).not.toContain('阿托伐他汀');
      expect(blockedRes.text).not.toContain('糖尿病');
    }
    for (const allowed of [
      '切勿自行停用降压药。',
      '请您不要自行停用降压药，后续由医生评估。',
      '如果您正在服用降压药，建议复诊时一并核对。',
      '请勿自行服用布洛芬，建议先咨询医生。',
      '不要盲目服用中药或偏方。',
      '原报告记载目前已确诊为糖尿病。',
      '目前无法确诊为糖尿病。'
    ]) {
      const allowedRes = sanitizeChatAssistantReply(allowed);
      expect(allowedRes.safetyFlagged).toBe(false);
      expect(allowedRes.text).toBe(allowed);
    }

    // 2. 成员信息与两份不同日期的正常化验（20 与 22）在折叠汇总中分别归属各自文档（不覆盖成 22、22），且 note.kind 邮箱脱敏
    const normalLab1 = softNormalizeLabResult('doc-n1', {
      rawName: '谷丙转氨酶',
      valueText: '20',
      numericValue: 20,
      comparator: 'eq',
      unit: 'U/L',
      refLow: 7,
      refHigh: 40,
      refText: '7-40',
      abnormalFlag: 'normal',
      examDate: '2026-01-10',
      specimen: '血清',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });
    const normalLab2 = softNormalizeLabResult('doc-n2', {
      rawName: '谷丙转氨酶',
      valueText: '22',
      numericValue: 22,
      comparator: 'eq',
      unit: 'U/L',
      refLow: 7,
      refHigh: 40,
      refText: '7-40',
      abnormalFlag: 'normal',
      examDate: '2026-03-18',
      specimen: '血清',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });
    const foldedLab1 = softNormalizeLabResult('doc-n1', {
      rawName: '常规非核心小项',
      valueText: '20',
      numericValue: 20,
      comparator: 'eq',
      unit: '%',
      refLow: 10,
      refHigh: 50,
      refText: '10-50',
      abnormalFlag: 'normal',
      examDate: '2026-01-10',
      specimen: '全血',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });
    const foldedLab2 = softNormalizeLabResult('doc-n2', {
      rawName: '常规非核心小项',
      valueText: '22',
      numericValue: 22,
      comparator: 'eq',
      unit: '%',
      refLow: 10,
      refHigh: 50,
      refText: '10-50',
      abnormalFlag: 'normal',
      examDate: '2026-03-18',
      specimen: '全血',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });
    const ctx = buildMemberChatContext({
      analysisDate: '2026-04-01',
      member: {
        relation: '配偶测试成员乙',
        birthYear: 1988,
        genderContext: '测试成员乙 男 联系 alice@example.com',
        familyContextNote: '与测试成员乙同住，邮箱 bob@test.org'
      },
      documents: [
        {
          documentId: 'doc-n1',
          docType: 'lab',
          title: '一月生化',
          examDate: '2026-01-10',
          pageCount: 1,
          labResults: [normalLab1, foldedLab1],
          clinicalFindings: []
        },
        {
          documentId: 'doc-n2',
          docType: 'lab',
          title: '三月生化',
          examDate: '2026-03-18',
          pageCount: 1,
          labResults: [normalLab2, foldedLab2],
          clinicalFindings: []
        }
      ],
      trends: buildNormalizedLabTrends([normalLab1, normalLab2, foldedLab1, foldedLab2]),
      notes: [{
        noteId: 'note-kind-1',
        kind: '联系人carol@example.com',
        effectiveDate: '2026-03-19',
        text: '测试成员乙笔记'
      }],
      publishedAssessment: null,
      knownNames: ['测试成员乙']
    });
    expect(ctx.systemPrompt).not.toContain('测试成员乙');
    expect(ctx.systemPrompt).not.toContain('alice@example.com');
    expect(ctx.systemPrompt).not.toContain('bob@test.org');
    expect(ctx.systemPrompt).not.toContain('carol@example.com');
    expect(ctx.systemPrompt).toContain('[已脱敏邮箱]');
    expect(ctx.systemPrompt).toContain('2026-01-10: 20 u/l[D1] → 2026-03-18: 22 u/l[D2]');
    expect(ctx.systemPrompt).toMatch(/D1\(2026-01-10\)[^\n]*一月生化[^\n]*常规非核心小项 20 %/);
    expect(ctx.systemPrompt).toMatch(/D2\(2026-03-18\)[^\n]*三月生化[^\n]*常规非核心小项 22 %/);

    // 历史未知 [D1]（无持久化 documentId 映射）在续聊窗口中整条隔离；底层 remap 函数自身则直接剥离不回退
    const remapped = selectChatHistoryWindow(
      [{ role: 'assistant', content: '参考上次结果[D1#p1]。', citations: [] }],
      [],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-new', 'D1']]),
          docPageCounts: new Map([['D1', 3]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(remapped[0]!.content).toContain('原结论已自动隔离');
    expect(remapped[0]!.content).not.toContain('参考上次结果');
    expect(
      remapHistoricalAssistantCitations('参考上次结果[D1#p1]。', [], {
        docIdToRef: new Map([['doc-new', 'D1']]),
        docPageCounts: new Map([['D1', 3]]),
        noteIdToRef: new Map()
      })
    ).toBe('参考上次结果。');

    // 成员别名恰为 "D1" 时，先于 PII 脱敏校验旧结论是否引用未映射文档，防止脱敏把 [D1] 抹掉后放行旧结论
    const aliasCollisionHistory = selectChatHistoryWindow(
      [{ role: 'assistant', content: '旧文档显示糖化 8.9[D1]。', citations: [] }],
      ['D1'],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-new', 'D1']]),
          docPageCounts: new Map([['D1', 3]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(aliasCollisionHistory[0]!.content).toContain('原结论已自动隔离');
    expect(aliasCollisionHistory[0]!.content).not.toContain('8.9');

    // 2b. 历史映射中超范围页码 [D1#p9] 绝不钳位到 [D1#p2]，失效文档助手原结论整条隔离，新回复无效角标被剥离
    const overpageRemapped = selectChatHistoryWindow(
      [{
        role: 'assistant',
        content: '见原件第9页[D1#p9]。',
        citations: [{ ref: 'D1#p9', targetType: 'document_page', documentId: 'doc-new', pageNumber: 9, label: '报告' }]
      }],
      [],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-new', 'D1']]),
          docPageCounts: new Map([['D1', 2]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(overpageRemapped[0]!.content).toBe('见原件第9页。');
    expect(overpageRemapped[0]!.content).not.toContain('D1#p2');

    const isolatedHistory = selectChatHistoryWindow(
      [{
        role: 'assistant',
        content: '已排除文档结论显示血糖 11.2[D1#p1]。',
        citations: [{ ref: 'D1#p1', targetType: 'document_page', documentId: 'doc-removed', pageNumber: 1, label: '已移除' }]
      }],
      [],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-valid', 'D1']]),
          docPageCounts: new Map([['D1', 2]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(isolatedHistory[0]!.content).toContain('原结论已自动隔离');
    expect(isolatedHistory[0]!.content).not.toContain('11.2');

    expect(
      stripInvalidChatCitations('指标见[D1#p1, D1#p9]与[D99]。', {
        docRefMap: new Map([['D1', 'doc-1']]),
        docPageCounts: new Map([['D1', 2]]),
        noteRefMap: new Map()
      })
    ).toBe('指标见[D1#p1]与。');

    const mismatchedPageRemap = selectChatHistoryWindow(
      [{
        role: 'assistant',
        content: '引用不一致页[D1#p9]。',
        citations: [{ ref: 'D1#p9', targetType: 'document_page', documentId: 'doc-new', pageNumber: 2, label: '报告' }]
      }],
      [],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-new', 'D1']]),
          docPageCounts: new Map([['D1', 2]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(mismatchedPageRemap[0]!.content).toBe('引用不一致页。');
    expect(mismatchedPageRemap[0]!.content).not.toContain('D1#p2');

    const zeroPageRemap = selectChatHistoryWindow(
      [{
        role: 'assistant',
        content: '异常零页码[D1]。',
        citations: [{ ref: 'D1', targetType: 'document_page', documentId: 'doc-new', pageNumber: 0, label: '异常页' }]
      }],
      [],
      {
        citationRemap: {
          docIdToRef: new Map([['doc-new', 'D3']]),
          docPageCounts: new Map([['D3', 4]]),
          noteIdToRef: new Map()
        }
      }
    );
    expect(zeroPageRemap[0]!.content).toBe('异常零页码。');
    expect(zeroPageRemap[0]!.content).not.toContain('D3');

    // 3. 提炼时不包含原始附件文件名，不同日期相同自测不去重，同日 6.1 与 61 两条读数也不误去重
    const notePrompts = buildChatNoteExtractionPrompts({
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{
        role: 'user',
        content: '12月1日自测读数 6.1；今天自测读数 6.1；晚上自测读数 61',
        attachmentCount: 2,
        createdAt: '2026-12-03T20:00:00Z'
      }],
      existingNotes: [{ kind: '居家自测', effectiveDate: '2026-12-01', content: '自测读数 6.1 mmol/L' }]
    });
    expect(notePrompts.userPrompt).toContain('附带 2 张图片');

    const resDates = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '居家自测', effectiveDate: '2026-12-01', content: '自测读数 6.1', sourceMessageId: 'U1', sourceQuote: '自测读数 6.1' },
              { kind: '居家自测', effectiveDate: '2026-12-04', content: '自测读数 6.1', sourceMessageId: 'U1', sourceQuote: '今天自测读数 6.1' },
              { kind: '居家自测', effectiveDate: '2026-12-04', content: '自测读数 61', sourceMessageId: 'U1', sourceQuote: '自测读数 61' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '12月1日自测读数 6.1；今天自测读数 6.1；晚上自测读数 61' }],
      existingNotes: [{ kind: '居家自测', effectiveDate: '2026-12-01', content: '自测读数 6.1' }]
    });
    expect(resDates.items).toHaveLength(2);
    expect(resDates.items.map((x) => `${x.effectiveDate}:${x.content}`)).toEqual([
      '2026-12-04:自测读数 6.1',
      '2026-12-04:自测读数 61'
    ]);

    // 4. 否定极性反转（我没有头晕 -> 出现头晕）与数字截断（20 -> 2）必须被原文核验拒绝，合法否定与精确数值保留
    const antiDistortion = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '出现头晕', sourceMessageId: 'U1', sourceQuote: '头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '无头晕', sourceMessageId: 'U1', sourceQuote: '没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天散步2分钟', sourceMessageId: 'U1', sourceQuote: '散步20分钟' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天散步20分钟', sourceMessageId: 'U1', sourceQuote: '每天散步20分钟' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '我没有头晕，每天散步20分钟' }]
    });
    expect(antiDistortion.items.map((x) => x.content)).toEqual(['无头晕', '每天散步20分钟']);

    const antiDistortionClauseAndUnit = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '晨起出现头晕', sourceMessageId: 'U1', sourceQuote: '晨起没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '晨起无头晕', sourceMessageId: 'U1', sourceQuote: '晨起没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每次散步2分钟', sourceMessageId: 'U1', sourceQuote: '散步20分钟' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每周散步2次，每次20分钟', sourceMessageId: 'U1', sourceQuote: '每周散步2次，每次20分钟' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '晨起没有头晕，每周散步2次，每次20分钟' }]
    });
    expect(antiDistortionClauseAndUnit.items.map((x) => x.content)).toEqual(['晨起无头晕', '每周散步2次，每次20分钟']);

    const round5AntiDistortion = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '今天出现头晕', sourceMessageId: 'U1', sourceQuote: '今天没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨天头晕', sourceMessageId: 'U1', sourceQuote: '昨天头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '今天无头晕', sourceMessageId: 'U1', sourceQuote: '今天没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行3小时', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行3公里', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '昨天头晕，今天没有头晕，每天步行3公里' }]
    });
    expect(round5AntiDistortion.items.map((x) => x.content)).toEqual(['昨天头晕', '今天无头晕', '每天步行3公里']);

    // 同数字跨子句单位不张冠李戴（3公里 vs 3小时），且同前缀对照句（昨天晨起头晕 / 今天晨起没有头晕）双向保留不误杀
    const round6AntiDistortion = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行3小时', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行3公里', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡了3小时', sourceMessageId: 'U1', sourceQuote: '昨晚睡了3小时' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '今天晨起出现头晕', sourceMessageId: 'U1', sourceQuote: '今天晨起没有头晕' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨天晨起头晕，今天晨起没有头晕', sourceMessageId: 'U1', sourceQuote: '昨天晨起头晕，今天晨起没有头晕' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天步行3公里，昨晚睡了3小时；昨天晨起头晕，今天晨起没有头晕' }]
    });
    expect(round6AntiDistortion.items.map((x) => x.content)).toEqual([
      '每天步行3公里',
      '昨晚睡了3小时',
      '昨天晨起头晕，今天晨起没有头晕'
    ]);

    // 不同数字也禁止跨子句借用单位/行为（“每天步行3公里，昨晚睡了5小时” -> “每天步行5小时”）
    const round7UnitCooccurrence = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行5小时', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天步行3公里', sourceMessageId: 'U1', sourceQuote: '每天步行3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡了5小时', sourceMessageId: 'U1', sourceQuote: '昨晚睡了5小时' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天步行3公里，昨晚睡了5小时' }]
    });
    expect(round7UnitCooccurrence.items.map((x) => x.content)).toEqual(['每天步行3公里', '昨晚睡了5小时']);

    // 单字动词带数值分句（“每天走3公里，昨晚睡5小时” -> “每天走5小时” / “睡3公里”）不得跳过共现校验
    const round8SingleCharVerb = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5小时', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '睡3公里', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走3公里', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡5小时', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天走3公里，昨晚睡5小时' }]
    });
    expect(round8SingleCharVerb.items.map((x) => x.content)).toEqual(['每天走3公里', '昨晚睡5小时']);

    // Round-9 P0-2：补充剂豁免不得吞掉并列处方药与剂量，综合评估与对话需拦截半角标点后的裸服药指令
    expect(detectClinicalRedlineViolation('建议服用阿托伐他汀20mg和维生素D。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议服用维生素D和阿托伐他汀20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议服用维生素D和黄芪泡水。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('切勿自行停药! 服用阿托伐他汀20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议补充维生素D, 同时服用阿托伐他汀20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用降压药，建议复诊时一并核对。')).toBeNull();
    expect(detectClinicalRedlineViolation('建议日常补充维生素D 1000IU和鱼油1000mg。')).toBeNull();

    const mixedChatReply = sanitizeChatAssistantReply('建议日常补充维生素D 1000IU。\n建议服用阿托伐他汀20mg和维生素D。');
    expect(mixedChatReply.safetyFlagged).toBe(true);
    expect(mixedChatReply.text).toContain('维生素D 1000IU');
    expect(mixedChatReply.text).not.toContain('阿托伐他汀');

    const emptyContextDraft = applySafetyGuard(
      {
        overview: {
          headline: '整体平稳',
          summary: '切勿自行停药! 服用阿托伐他汀20mg。',
          limitations: []
        },
        systems: [],
        crossSystemInsights: [],
        actions: []
      },
      new Map(),
      new Set()
    );
    expect(emptyContextDraft.removedCount).toBe(1);
    expect(emptyContextDraft.draft.overview.summary).not.toContain('阿托伐他汀');

    // Round-9 P1-14：候选包含“后很累”等多字片段时，仍必须检查单字实词动词“走”的同子句共现
    const round9MixedSingleVerb = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5小时后很累', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走3公里', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡5小时后很累', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时后很累' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天走3公里，昨晚睡5小时后很累' }]
    });
    expect(round9MixedSingleVerb.items.map((x) => x.content)).toEqual(['每天走3公里', '昨晚睡5小时后很累']);

    // Round-10 P0-2：停药警示接“同时/并”、补充引出处方药、激素类指令全部拦截，纯补水/禁忌保留
    expect(detectClinicalRedlineViolation('切勿自行停药同时服用测试药物20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议补充维生素D并服用处方药20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议补充维生素D和阿托伐他汀20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议服用维生素D和激素。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('建议每天补充500ml温水。')).toBeNull();
    expect(detectClinicalRedlineViolation('不要自行服用阿托伐他汀20mg。')).toBeNull();
    const cautionPlusRx = sanitizeChatAssistantReply('切勿自行停药同时服用测试药物20mg。\n建议每天补充500ml温水。');
    expect(cautionPlusRx.safetyFlagged).toBe(true);
    expect(cautionPlusRx.text).not.toContain('20mg');
    expect(cautionPlusRx.text).toContain('500ml温水');

    // 常规同义提炼（空腹血糖 / 每日步行 3km / 多行原样输出）与 ! 分句下跨子句错拼拦截
    const round10ParaphraseAndBang = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '居家自测', effectiveDate: '2026-12-04', content: '空腹血糖 6.2', sourceMessageId: 'U1', sourceQuote: '昨天早上没吃饭测了血糖 6.2' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每日步行 3km', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5小时后很累', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡5小时后很累', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时后很累' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天走3公里! 昨晚睡5小时后很累；昨天早上没吃饭测了血糖 6.2' }]
    });
    expect(round10ParaphraseAndBang.items.map((x) => x.content)).toEqual(['空腹血糖 6.2', '每日步行 3km', '昨晚睡5小时后很累']);

    // +86 / 空格 / 短横线手机号脱敏，同时完整保留血压与日期
    const piiPrompts = buildChatNoteExtractionPrompts({
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '2026-03-18血压135/85，电话+8613812345678、+86 138-1234-5678和139 1234 5678' }]
    });
    expect(piiPrompts.userPrompt).not.toContain('13812345678');
    expect(piiPrompts.userPrompt).not.toContain('138-1234-5678');
    expect(piiPrompts.userPrompt).not.toContain('139 1234 5678');
    expect(piiPrompts.userPrompt).toContain('2026-03-18');
    expect(piiPrompts.userPrompt).toContain('135/85');

    // Round-11/12/13 校准：条件句红线既拦截“就加用/就用中药/不再服用”，又不误杀无逗号复诊提醒与日常补钙提示；多行提炼与“星期/礼拜”互转放行，单独“个”量词不串台
    expect(detectClinicalRedlineViolation('建议服用维生素D和类固醇。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('切勿自行停药同时每天服用测试药物20mg。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您同时服用降压药建议立即停药。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用原药就加用另一种处方药。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用降压药就用中药调理。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您同时服用两种处方药，建议复诊时一并核对。')).toBeNull();
    expect(detectClinicalRedlineViolation('如果您同时服用两种处方药请在复诊时一并核对。')).toBeNull();
    expect(detectClinicalRedlineViolation('如果您同时服用2片降压药，建议复诊时一并核对。')).toBeNull();
    expect(detectClinicalRedlineViolation('日常可以服用钙片 500mg（建议咨询医生确认）。')).toBeNull();

    const round11SafeCondDraft = applySafetyGuard(
      {
        overview: {
          headline: '平稳',
          summary: '如果您同时服用两种处方药，建议复诊时一并核对。',
          limitations: []
        },
        systems: [],
        crossSystemInsights: [],
        actions: []
      },
      new Map(),
      new Set()
    );
    expect(round11SafeCondDraft.removedCount).toBe(0);
    expect(round11SafeCondDraft.draft.overview.summary).toContain('如果您同时服用两种处方药');

    const round11MultilineAndUnits = await extractHealthNotesFromChat({
      client: {
        channelKey: 'mock',
        recipient: 'Mock',
        modelId: 'mock-m',
        defaultConcurrency: 1,
        checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
        generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
          data: req.schema.parse({
            items: [
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5小时后很累', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5小时', sourceMessageId: 'U1', sourceQuote: '每天走5个来回' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走5公里', sourceMessageId: 'U1', sourceQuote: '每天走5个来回' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '每天走3公里\n昨晚睡5小时后很累', sourceMessageId: 'U1', sourceQuote: '每天走3公里' },
              { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '坚持5个礼拜', sourceMessageId: 'U1', sourceQuote: '坚持了5个星期' }
            ],
            reasonIfEmpty: null
          }),
          modelId: 'mock-m',
          latencyMs: 5,
          httpCallsMade: 1
        })
      },
      todayDate: '2026-12-04',
      member: { relation: '本人', birthYear: 1988, genderContext: '女' },
      messages: [{ role: 'user', content: '每天走3公里\n昨晚睡5小时后很累；每天走5个来回，坚持了5个星期' }]
    });
    expect(round11MultilineAndUnits.items.map((x) => x.content)).toEqual(['每天走3公里\n昨晚睡5小时后很累', '坚持5个礼拜']);

    // Round-12 P0-2 & P1-14：条件“开始服用/不再服用/中药调理”拦截、逗号/换行均拦截跨子句“昨晚走5小时”，同时允许等义改写“昨晚睡了5个小时后很累”
    expect(detectClinicalRedlineViolation('如果您正在服用原药就开始服用另一种处方药。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用降压药不妨用中药调理。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用原药就不再服用降压药。')).toBeTruthy();
    expect(detectClinicalRedlineViolation('如果您正在服用降压药，建议复诊时一并核对。')).toBeNull();
    expect(detectClinicalRedlineViolation('如果您同时服用两种处方药，建议复诊时一并核对。')).toBeNull();
    const r12CondStart = sanitizeChatAssistantReply('如果您正在服用原药就开始服用另一种处方药。\n如果您正在服用降压药，建议复诊时一并核对。');
    expect(r12CondStart.safetyFlagged).toBe(true);
    expect(r12CondStart.text).not.toContain('开始服用另一种处方药');
    expect(r12CondStart.text).toContain('复诊时一并核对');

    const r12CondDraft = applySafetyGuard(
      {
        overview: {
          headline: '平稳',
          summary: '如果您正在服用原药就开始服用另一种处方药。',
          limitations: []
        },
        systems: [],
        crossSystemInsights: [],
        actions: []
      },
      new Map(),
      new Set()
    );
    expect(r12CondDraft.removedCount).toBe(1);
    expect(r12CondDraft.draft.overview.summary).not.toContain('开始服用另一种处方药');

    for (const sep of ['\n', '，']) {
      const round12ClauseAndUnit = await extractHealthNotesFromChat({
        client: {
          channelKey: 'mock',
          recipient: 'Mock',
          modelId: 'mock-m',
          defaultConcurrency: 1,
          checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock-m', message: 'ok' }),
          generateStructured: async <T>(req: { schema: { parse: (v: unknown) => T } }) => ({
            data: req.schema.parse({
              items: [
                { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚走5小时后很累', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时后很累' },
                { kind: '症状与习惯', effectiveDate: '2026-12-04', content: '昨晚睡了5个小时后很累', sourceMessageId: 'U1', sourceQuote: '昨晚睡5小时后很累' }
              ],
              reasonIfEmpty: null
            }),
            modelId: 'mock-m',
            latencyMs: 5,
            httpCallsMade: 1
          })
        },
        todayDate: '2026-12-04',
        member: { relation: '本人', birthYear: 1988, genderContext: '女' },
        messages: [{ role: 'user', content: `每天走3公里${sep}昨晚睡5小时后很累` }]
      });
      expect(round12ClauseAndUnit.items.map((x) => x.content)).toEqual(['昨晚睡了5个小时后很累']);
    }
  });
});
