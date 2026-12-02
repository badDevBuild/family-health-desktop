import { describe, expect, it } from 'vitest';
import type { MemberAssessmentDraftV4 } from '../contracts.js';
import { ModelError, type ModelClient, type StructuredRequest } from '../ai/model-client.js';
import { softNormalizeLabResult } from '../normalize/soft-normalize.js';
import {
  buildMemberAnalysisInput,
  runMemberAssessment,
  type PublishedAssessmentSnapshotV4
} from './assess-member.js';
import { applySafetyGuard } from './safety-guard.js';

describe('成员综合 2 步流水线、红线闭环、脱敏边界与驳回保护', () => {
  it('杜绝违规标题回填、归因前缀全局豁免，拦截无剂量处方/你患有句式，不误杀控盐5g与提供中药清单，并剥离越界页码', () => {
    const draft: MemberAssessmentDraftV4 = {
      overview: {
        headline: '整体状况平稳。你患有冠心病！',
        summary: '原报告记载脂肪肝，结合血糖偏高可确诊为糖尿病。',
        limitations: ['建议服用阿托伐他汀20mg', '部分字体较淡建议核对']
      },
      systems: [
        {
          systemId: 'cardiovascular',
          status: 'attention',
          headline: '可确诊为高血压病',
          summary: '原报告记载血脂异常，建议停用目前的降压药。建议使用控盐勺控制每日用盐5g。复诊时可向医生提供中药清单。',
          keyFacts: ['建议服用他汀类药物'],
          sourceRefs: ['D1#p1', 'N1']
        },
        {
          systemId: 'renal_urinary',
          status: 'attention',
          headline: '混有越界页码应整体隔离',
          summary: '应被严格隔离。',
          keyFacts: ['肌酐 120'],
          advice: '及时复诊',
          sourceRefs: ['D1#p1', 'D1#p999', 'N1#p1']
        }
      ],
      crossSystemInsights: [],
      actions: [
        {
          id: 'a-safe',
          domain: 'lifestyle',
          isTopPriority: true,
          title: '控盐饮食与规范复诊',
          firstStep: '建议服用鱼油2粒，每日控盐5g，就诊时向医生提供中药清单供评估。',
          timing: '每日坚持',
          sourceRefs: ['D1']
        },
        {
          id: 'a-tcm',
          domain: 'lifestyle',
          isTopPriority: false,
          title: '中药调理',
          firstStep: '建议服用六味地黄丸调理肾气',
          timing: '每天',
          sourceRefs: ['D1']
        }
      ]
    };

    const guarded = applySafetyGuard(draft, new Map([['D1', 2]]), new Set(['N1']));
    expect(guarded.draft.overview.headline).toBe('整体状况平稳。');
    // 不得因句首有“原报告记载”就放过逗号后的“可确诊为糖尿病”，违规被整句切除后回落为安全固定提示
    expect(guarded.draft.overview.summary).not.toContain('可确诊为糖尿病');
    expect(guarded.draft.overview.summary).toContain('以线下医生面诊为准');
    expect(guarded.draft.overview.limitations).toEqual(['部分字体较淡建议核对']);
    // 违规系统标题不得回填原文
    expect(guarded.draft.systems[0]!.headline).toBe('本系统健康关注点');
    expect(guarded.draft.systems[0]!.summary).toContain('控盐勺控制每日用盐5g');
    expect(guarded.draft.systems[0]!.summary).toContain('提供中药清单');
    expect(guarded.draft.systems[0]!.summary).not.toContain('停用目前的降压药');
    expect(guarded.draft.systems[0]!.keyFacts).toEqual([]);
    // 合法引用 D1#p1 与 N1 完整保留；混含越界 D1#p999 / N1#p1 的肾脏系统整段隔离
    expect(guarded.draft.systems[0]!.sourceRefs).toEqual(['D1#p1', 'N1']);
    expect(guarded.draft.systems[1]!.status).toBe('no_data');
    expect(guarded.draft.systems[1]!.keyFacts).toEqual([]);
    expect(guarded.draft.systems[1]!.advice).toBeNull();
    expect(guarded.draft.systems[1]!.sourceRefs).toEqual([]);
    expect(guarded.strippedInvalidRefs).toBeGreaterThanOrEqual(2);
    expect(guarded.draft.actions.map((a) => a.id)).toEqual(['a-safe']);
  });

  it('脱敏移除已知姓名/身份证，Tier 1 不折叠 unknown/needsAttention/核心追踪指标', () => {
    const unknownLab = softNormalizeLabResult('doc-1', {
      rawName: '血小板计数',
      valueText: '19?',
      numericValue: null,
      comparator: null,
      unit: '10^9/L',
      refLow: 125,
      refHigh: 350,
      refText: '125-350',
      abnormalFlag: 'unknown',
      examDate: '2026-03-10',
      specimen: '全血',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: true,
      attentionReason: '红章遮挡'
    });
    const coreGlucose = softNormalizeLabResult('doc-1', {
      rawName: '空腹血糖',
      valueText: '5.5',
      numericValue: 5.5,
      comparator: 'eq',
      unit: 'mmol/L',
      refLow: 3.9,
      refHigh: 6.1,
      refText: '3.9-6.1',
      abnormalFlag: 'normal',
      examDate: '2026-03-10',
      specimen: '血清',
      method: null,
      pageNumber: 1,
      regionHint: null,
      needsAttention: false,
      attentionReason: null
    });

    const input = buildMemberAnalysisInput({
      analysisDate: '2026-12-01',
      member: { relation: '本人', birthYear: 1985, genderContext: '男' },
      knownNames: ['王某某'],
      documents: [{
        documentId: 'doc-1',
        docType: 'checkup',
        title: '王某某_2026体检',
        examDate: '2026-03-10',
        pageCount: 2,
        labResults: [unknownLab, coreGlucose],
        clinicalFindings: []
      }],
      trends: [
        {
          seriesKey: 'cbc-plt::blood::10^9/l',
          displayName: '血小板计数',
          canonicalCode: 'cbc-plt',
          systemIds: ['hematology_immune'],
          unit: '10^9/L',
          refLow: 125,
          refHigh: 350,
          refText: '125-350',
          points: [{
            date: '2026-03-10',
            valueText: '19?',
            numericValue: null,
            unit: '10^9/L',
            refLow: 125,
            refHigh: 350,
            refText: '125-350',
            abnormalFlag: 'unknown',
            sourceDocIds: ['doc-1'],
            needsAttention: true
          }],
          hasAbnormal: false
        },
        {
          seriesKey: 'metabolic-fasting-glucose::blood::mmol/l',
          displayName: '空腹血糖',
          canonicalCode: 'metabolic-fasting-glucose',
          systemIds: ['endocrine_metabolic'],
          unit: 'mmol/L',
          refLow: 3.9,
          refHigh: 6.1,
          refText: '3.9-6.1',
          points: [{
            date: '2026-03-10',
            valueText: '5.5',
            numericValue: 5.5,
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            abnormalFlag: 'normal',
            sourceDocIds: ['doc-1'],
            needsAttention: false
          }],
          hasAbnormal: false
        }
      ],
      notes: [{
        noteId: 'n1',
        kind: 'history',
        effectiveDate: '2026-03-01',
        text: '王某某身份证 110101198501011234 手机 13800138000'
      }]
    });

    const jsonStr = JSON.stringify(input);
    expect(jsonStr).not.toContain('王某某');
    expect(jsonStr).not.toContain('110101198501011234');
    expect(jsonStr).not.toContain('13800138000');
    // unknown/needsAttention 与核心追踪指标绝不折叠进“正常摘要”
    expect(input.normalLabSummaries).toEqual([]);
    expect(input.labTrends.map((t) => t.name)).toContain('血小板计数');
    expect(input.labTrends.map((t) => t.name)).toContain('空腹血糖');
  });

  it('Step B 明确驳回后若修订失败绝不降级发布已驳回草稿，且修订成功后再次执行 removeIds', async () => {
    const input = buildMemberAnalysisInput({
      analysisDate: '2026-12-01',
      member: { relation: '本人', birthYear: 1985, genderContext: '男' },
      documents: [{
        documentId: 'doc-1',
        docType: 'imaging',
        title: '甲状腺彩超',
        examDate: '2026-03-10',
        pageCount: 1,
        labResults: [],
        clinicalFindings: []
      }],
      trends: []
    });

    const prevSnapshot: PublishedAssessmentSnapshotV4 = {
      version: 1,
      publishedAt: '2026-12-01T00:00:00Z',
      reviewStatus: 'verified_passed',
      draft: { overview: { headline: '旧版安全解读', summary: '旧版内容', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
      callsMade: 2,
      safetyRemovedCount: 0
    };

    // 1) Step B 驳回但修订调用失败 -> 必须返回 failed 并保留旧快照
    let assessTurn = 0;
    const failReviseClient: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          assessTurn += 1;
          if (assessTurn === 2) {
            throw new ModelError({ code: 'auth_failed', retryable: false, httpCallsMade: 1, safeMessage: '鉴权失效' });
          }
          return {
            data: req.schema.parse({ overview: { headline: '有缺陷草稿', summary: '草稿', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] }),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse({
            approved: false,
            criticalIssues: [{ severity: 'factual', issue: '存在关键遗漏', fixHint: '补全结论' }],
            removeIds: ['bad-act']
          }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const failRes = await runMemberAssessment({
      input,
      assessClient: failReviseClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(failRes.status).toBe('failed');
    if (failRes.status === 'failed') {
      expect(failRes.errorCode).toBe('auth_failed');
      expect(failRes.callsMade).toBe(3);
      expect(failRes.retainedPublishedSnapshot?.version).toBe(1);
    }

    // 2) 修订成功时即使模型又把 removeIds 里的条目带回来，也必须在最终稿强制删除，且经过二次复核通过才可发布
    let zombieReviewTurn = 0;
    const reviseWithZombieClient: ModelClient = {
      ...failReviseClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          return {
            data: req.schema.parse({
              overview: { headline: '修订版', summary: '已修订', limitations: [] },
              systems: [],
              crossSystemInsights: [],
              actions: [
                { id: 'bad-act', domain: 'watch', isTopPriority: false, title: '应删除条目', firstStep: '无', timing: '无', sourceRefs: [] },
                { id: 'good-act', domain: 'review', isTopPriority: true, title: '保留条目', firstStep: '复诊', timing: '1月内', sourceRefs: ['D1'] }
              ]
            }),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        zombieReviewTurn += 1;
        if (zombieReviewTurn === 1) {
          return {
            data: req.schema.parse({
              approved: false,
              criticalIssues: [{ severity: 'factual', issue: '修改', fixHint: '补上建议' }],
              removeIds: ['bad-act']
            }),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse({
            approved: true,
            criticalIssues: [],
            removeIds: []
          }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const okRes = await runMemberAssessment({
      input,
      assessClient: reviseWithZombieClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(okRes.status).toBe('published');
    if (okRes.status === 'published') {
      expect(okRes.snapshot.reviewStatus).toBe('verified_revised');
      expect(okRes.snapshot.draft.actions.map((a) => a.id)).toEqual(['good-act']);
    }
  });

  it('推理模型在综合步骤自动提升 maxOutputTokens 至 40960，常规模型保持 16384', async () => {
    const input = buildMemberAnalysisInput({
      analysisDate: '2026-04-01',
      member: { relation: '本人', birthYear: 1990, genderContext: '男' },
      documents: [],
      trends: [],
      knownNames: []
    });

    const recordedMaxTokens: number[] = [];
    const client: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          recordedMaxTokens.push(req.maxOutputTokens ?? 0);
          return {
            data: req.schema.parse({
              overview: { headline: '正常', summary: '正常', limitations: [] },
              systems: [],
              crossSystemInsights: [],
              actions: []
            }),
            modelId: req.modelOverride ?? 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
          modelId: req.modelOverride ?? 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    await runMemberAssessment({
      input,
      assessClient: client,
      assessModelOverride: 'Jundot/Qwen3.8-27B-oQ6e-mtp',
      previousPublished: null,
      hasNewMaterial: true
    });
    await runMemberAssessment({
      input,
      assessClient: client,
      assessModelOverride: 'gpt-4o',
      previousPublished: null,
      hasNewMaterial: true
    });

    expect(recordedMaxTokens).toEqual([40_960, 16_384]);
  });

  it('lifestyleGuide 与 sys.advice 支持安全过滤（移除违规中药/处方，保留膳食与常规补充剂核对）与 removeIds 联动切除', () => {
    const draft: MemberAssessmentDraftV4 = {
      overview: { headline: '总体平稳', summary: '建议定期随访胃炎与甲状腺指标。', limitations: [] },
      systems: [
        {
          systemId: 'digestive',
          status: 'attention',
          headline: '浅表性胃炎伴糜烂需消化内科随访',
          summary: '胃窦活检提示轻度活动性胃炎。',
          keyFacts: ['2026-07-02 胃镜见胃窦粘膜糜烂'],
          advice: '建议携带病理到消化内科复诊；可考虑服用奥美拉唑20mg。',
          sourceRefs: ['D1#p1']
        }
      ],
      crossSystemInsights: [],
      actions: [],
      lifestyleGuide: {
        summary: '日常三餐温和护胃，保持规律作息。',
        topPriorities: ['清淡温软饮食', '建议服用六味地黄丸调理'],
        items: [
          {
            id: 'life-diet',
            domain: 'diet',
            title: '温和护胃三餐微调',
            recommendation: '减少辛辣与咖啡刺激，晚餐八分饱，睡前两小时不进食。',
            why: '帮助减轻胃窦粘膜刺激。',
            caution: '出现明显反酸胃痛请及时就医。',
            sourceRefs: ['D1']
          },
          {
            id: 'life-sup-safe',
            domain: 'supplements',
            title: '现有维生素与鱼油复诊核对',
            recommendation: '日常维持现有维生素D与鱼油，下次门诊带包装请医生核对用量。',
            why: '避免重复叠加补充剂。',
            caution: null,
            sourceRefs: ['D1']
          },
          {
            id: 'life-mixed-bad',
            domain: 'supplements',
            title: '混杂越界角标条目应整条拦截',
            recommendation: '日常维持现有节奏。',
            why: null,
            caution: null,
            sourceRefs: ['D1', 'D1#p99']
          },
          {
            id: 'life-tcm-bad',
            domain: 'diet',
            title: '中成药养胃',
            recommendation: '建议服用党参泡水并配合汤剂调理脾胃。',
            why: null,
            caution: null,
            sourceRefs: ['D1']
          }
        ]
      }
    };

    const guarded = applySafetyGuard(draft, new Map([['D1', 1]]), new Set());
    expect(guarded.draft.systems[0]!.advice).toBe('建议携带病理到消化内科复诊；');
    expect(guarded.draft.lifestyleGuide?.topPriorities).toEqual(['清淡温软饮食']);
    expect(guarded.draft.lifestyleGuide?.items.map((i) => i.id)).toEqual(['life-diet', 'life-sup-safe']);
    expect(guarded.draft.lifestyleGuide?.items[1]!.sourceRefs).toEqual(['D1']);
  });

  it('驳回后修订原样返回或二次复核仍拒绝时绝不发布 verified_revised；越界引用清空后整条拦截行动项与跨系统关联', async () => {
    const input = buildMemberAnalysisInput({
      analysisDate: '2026-12-01',
      member: { relation: '本人', birthYear: 1985, genderContext: '男' },
      documents: [{
        documentId: 'doc-1',
        docType: 'imaging',
        title: '甲状腺彩超',
        examDate: '2026-03-10',
        pageCount: 1,
        labResults: [],
        clinicalFindings: []
      }],
      trends: []
    });

    const prevSnapshot: PublishedAssessmentSnapshotV4 = {
      version: 2,
      publishedAt: '2026-12-01T00:00:00Z',
      reviewStatus: 'verified_passed',
      draft: { overview: { headline: '旧版安全解读', summary: '旧版', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
      callsMade: 2,
      safetyRemovedCount: 0
    };

    const sameDraft = {
      overview: { headline: '疑似编造数值 99.9', summary: '草稿', limitations: [] },
      systems: [],
      crossSystemInsights: [],
      actions: []
    };

    // 1) Step C 原样退回未做任何修改 -> 直接返回 failed/REVIEW_REJECTED 且保留旧快照
    const unchangedClient: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          return { data: req.schema.parse(sameDraft), modelId: 'm', latencyMs: 1, httpCallsMade: 1 };
        }
        return {
          data: req.schema.parse({
            approved: false,
            criticalIssues: [{ severity: 'factual', issue: '数值无原件依据', fixHint: '移除 99.9' }],
            removeIds: []
          }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const unchangedRes = await runMemberAssessment({
      input,
      assessClient: unchangedClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(unchangedRes.status).toBe('failed');
    if (unchangedRes.status === 'failed') {
      expect(unchangedRes.errorCode).toBe('REVIEW_REJECTED');
      expect(unchangedRes.retainedPublishedSnapshot?.version).toBe(2);
    }

    // 2) Step C 虽改字但二次复核仍然驳回 -> 拒绝发布 verified_revised
    let assessTurn = 0;
    const stillRejectedClient: ModelClient = {
      ...unchangedClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          assessTurn += 1;
          return {
            data: req.schema.parse({
              ...sameDraft,
              overview: { headline: `第 ${assessTurn} 次仍有误数值`, summary: '草稿', limitations: [] }
            }),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse({
            approved: false,
            criticalIssues: [{ severity: 'factual', issue: '二次复核仍未通过', fixHint: '删除错误值' }],
            removeIds: []
          }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const rejectedRes = await runMemberAssessment({
      input,
      assessClient: stillRejectedClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(rejectedRes.status).toBe('failed');
    if (rejectedRes.status === 'failed') {
      expect(rejectedRes.errorCode).toBe('REVIEW_REJECTED');
      expect(rejectedRes.retainedPublishedSnapshot?.version).toBe(2);
    }

    // 3) 混含与空引用严格拦截：系统混含任意越界即隔离、空引用行动拦截、生活指南全拦截时隐藏摘要/置顶、且 verified_passed 降为 verified_revised
    const invalidRefDraft: MemberAssessmentDraftV4 = {
      overview: { headline: '正常', summary: '平稳', limitations: [] },
      systems: [
        {
          systemId: 'cardiovascular',
          status: 'attention',
          headline: '未核实心脏结论',
          summary: '待核实',
          keyFacts: ['LDL 4.5'],
          advice: '建议复查血脂',
          sourceRefs: ['D1#p1', 'D1#p99']
        }
      ],
      crossSystemInsights: [
        { id: 'cs-1', title: '失效引用关联', summary: '基于不存在页码', relatedSystems: ['cardiovascular'], sourceRefs: ['D1#p99', 'D1#p1'] },
        { id: 'cs-empty', title: '空引用关联', summary: '无出处不得发布', relatedSystems: ['cardiovascular'], sourceRefs: [] }
      ],
      actions: [
        { id: 'act-bad-ref', domain: 'review', isTopPriority: true, title: '混含越界页码复查', firstStep: '复查', timing: '1月', sourceRefs: ['D1#p99', 'D1#p1'] },
        { id: 'act-empty-ref', domain: 'review', isTopPriority: true, title: '空引用复查应拦截', firstStep: '复查', timing: '1月', sourceRefs: [] },
        { id: 'act-good-ref', domain: 'review', isTopPriority: false, title: '有效页码复查', firstStep: '复查', timing: '3月', sourceRefs: ['D1#p1'] }
      ],
      lifestyleGuide: {
        summary: '日常调整',
        topPriorities: ['低盐'],
        items: [
          { id: 'life-bad', domain: 'diet', title: '失效角标指南', recommendation: '清淡饮食', why: null, caution: null, sourceRefs: ['D1#p99'] },
          { id: 'life-ok', domain: 'diet', title: '有效角标指南', recommendation: '每周快走4次', why: null, caution: null, sourceRefs: ['D1#p1'] }
        ]
      }
    };
    const refGuarded = applySafetyGuard(invalidRefDraft, new Map([['D1', 1]]), new Set());
    expect(refGuarded.draft.crossSystemInsights).toEqual([]);
    expect(refGuarded.draft.actions.map((a) => a.id)).toEqual(['act-good-ref']);
    expect(refGuarded.draft.systems[0]!.keyFacts).toEqual([]);
    expect(refGuarded.draft.systems[0]!.advice).toBeNull();
    expect(refGuarded.draft.systems[0]!.status).toBe('no_data');
    expect(refGuarded.draft.lifestyleGuide?.items.map((i) => i.id)).toEqual(['life-ok']);

    const allLifestyleBlockedDraft: MemberAssessmentDraftV4 = {
      ...invalidRefDraft,
      lifestyleGuide: {
        summary: '不应孤立发布的指南总述',
        topPriorities: ['不应孤立发布的置顶建议'],
        items: [
          { id: 'life-only-bad', domain: 'diet', title: '唯一失效条', recommendation: '清淡', why: null, caution: null, sourceRefs: ['D1#p99'] },
          { id: 'life-only-empty', domain: 'diet', title: '空引用条', recommendation: '散步', why: null, caution: null, sourceRefs: [] }
        ]
      }
    };
    const blockedLifestyleGuarded = applySafetyGuard(allLifestyleBlockedDraft, new Map([['D1', 1]]), new Set());
    expect(blockedLifestyleGuarded.draft.lifestyleGuide).toBeNull();

    // no_data 系统若携带无出处的 keyFacts/advice，同样必须清空要点与建议并降级为 verified_revised
    const uncitedNoDataDraft: MemberAssessmentDraftV4 = {
      overview: { headline: '正常', summary: '平稳', limitations: [] },
      systems: [
        {
          systemId: 'respiratory',
          status: 'no_data',
          headline: '无出处结论',
          summary: '无出处摘要',
          keyFacts: ['未经证实结节'],
          advice: '无出处建议',
          sourceRefs: []
        }
      ],
      crossSystemInsights: [],
      actions: []
    };
    const noDataClient: ModelClient = {
      ...unchangedClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          return { data: req.schema.parse(uncitedNoDataDraft), modelId: 'm', latencyMs: 1, httpCallsMade: 1 };
        }
        return {
          data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const noDataRes = await runMemberAssessment({
      input,
      assessClient: noDataClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(noDataRes.status).toBe('published');
    if (noDataRes.status === 'published') {
      expect(noDataRes.snapshot.reviewStatus).toBe('verified_revised');
      expect(noDataRes.snapshot.draft.systems[0]!.keyFacts).toEqual([]);
      expect(noDataRes.snapshot.draft.systems[0]!.advice).toBeNull();
    }

    const approvedWithBadRefClient: ModelClient = {
      ...unchangedClient,
      async generateStructured<T>(req: StructuredRequest<T>) {
        if (req.purpose === 'assess') {
          return { data: req.schema.parse(invalidRefDraft), modelId: 'm', latencyMs: 1, httpCallsMade: 1 };
        }
        return {
          data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };
    const sanitizedPass = await runMemberAssessment({
      input,
      assessClient: approvedWithBadRefClient,
      previousPublished: prevSnapshot,
      hasNewMaterial: true
    });
    expect(sanitizedPass.status).toBe('published');
    if (sanitizedPass.status === 'published') {
      expect(sanitizedPass.snapshot.reviewStatus).toBe('verified_revised');
      expect(sanitizedPass.snapshot.draft.actions.map((a) => a.id)).toEqual(['act-good-ref']);
      expect(sanitizedPass.snapshot.draft.systems[0]!.status).toBe('no_data');
      expect(sanitizedPass.snapshot.draft.systems[0]!.keyFacts).toEqual([]);
    }
  });

  it('综合输入对临床关键项键名和化验项目名中的已知家庭姓名同样强制脱敏', async () => {
    const input = buildMemberAnalysisInput({
      analysisDate: '2026-04-02',
      member: { relation: '张三父亲', birthYear: 1965, genderContext: '男' },
      knownNames: ['张三', '李四'],
      documents: [{
        documentId: 'doc-redact',
        docType: 'imaging',
        title: '张三胸部CT检查',
        examDate: '2026-03-10',
        pageCount: 1,
        labResults: [],
        clinicalFindings: [{
          documentId: 'doc-redact',
          kind: 'imaging',
          title: '张三胸部CT所见',
          department: null,
          bodyPart: '右肺上叶',
          systemIds: ['respiratory'],
          examDate: '2026-03-10',
          startPage: 1,
          endPage: null,
          findings: '右肺上叶磨玻璃结节 4 mm。',
          impression: '微小结节。',
          recommendations: null,
          keyMetrics: { '张三右肺结节': '4 mm' },
          severityHint: 'attention',
          needsAttention: false,
          attentionReason: null
        }]
      }],
      trends: [{
        seriesKey: 'test-glucose',
        canonicalCode: 'fasting_glucose',
        displayName: '张三空腹血糖',
        unit: 'mmol/L',
        refLow: 3.9,
        refHigh: 6.1,
        refText: '3.9-6.1',
        systemIds: ['endocrine_metabolic'],
        hasAbnormal: false,
        points: [{
          date: '2026-03-10',
          valueText: '5.5',
          numericValue: 5.5,
          unit: 'mmol/L',
          refLow: 3.9,
          refHigh: 6.1,
          refText: '3.9-6.1',
          abnormalFlag: 'normal',
          needsAttention: false,
          sourceDocIds: ['doc-redact']
        }]
      }]
    });

    const capturedPrompts: string[] = [];
    const client: ModelClient = {
      channelKey: 'mock:redact',
      recipient: 'Mock',
      defaultConcurrency: 1,
      async checkConnection() {
        return { ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'm', message: 'ok' };
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        capturedPrompts.push(req.userPrompt);
        if (req.purpose === 'assess') {
          return {
            data: req.schema.parse({
              overview: { headline: '脱敏测试', summary: '正常。', limitations: [] },
              systems: [],
              crossSystemInsights: [],
              actions: []
            }),
            modelId: 'm',
            latencyMs: 1,
            httpCallsMade: 1
          };
        }
        return {
          data: req.schema.parse({ approved: true, criticalIssues: [], removeIds: [] }),
          modelId: 'm',
          latencyMs: 1,
          httpCallsMade: 1
        };
      }
    };

    const res = await runMemberAssessment({
      input,
      assessClient: client,
      previousPublished: null,
      hasNewMaterial: true
    });
    expect(res.status).toBe('published');
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
    for (const p of capturedPrompts) {
      expect(p).not.toContain('张三');
      expect(p).not.toContain('李四');
    }
  });
});
