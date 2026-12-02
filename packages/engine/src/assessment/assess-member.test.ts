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
          sourceRefs: ['D1#p1', 'D1#p999', 'N1#p1', 'N1']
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
    // 越界 D1#p999 与带页码的 N1#p1 必须剥离
    expect(guarded.draft.systems[0]!.sourceRefs).toEqual(['D1#p1', 'N1']);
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

    // 2) 修订成功时即使模型又把 removeIds 里的条目带回来，也必须在最终稿强制删除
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
});
