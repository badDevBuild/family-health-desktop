import { describe, expect, it } from 'vitest';
import type { ClinicalFocusedReviewV1, MemberAssessmentCandidateV3 } from '@contracts';
import {
  applyModelAssessmentReview,
  applyModelAssessmentReviewRecovery,
  assessmentSafetyHold,
  prepareModelAssessmentReviewRecovery,
  pruneUnboundModelAggregateReferences
} from './assessment-model-review.js';

function baseCandidate(): MemberAssessmentCandidateV3 {
  return {
    schemaVersion: 3,
    personId: 'person-1',
    inputSignature: 'sig-1',
    mode: 'full',
    requestedSystemIds: ['cardiovascular'],
    overview: {
      id: 'overview',
      headline: '血脂存在一项偏高记录，边缘推断待确认',
      summary: 'LDL-C 4.2 mmol/L 超出参考上限；另有一条边缘推测尚缺依据。',
      claimIds: ['claim-valid', 'claim-bad'],
      actionIds: ['action-valid', 'action-bad'],
      limitations: ['目前仅有单次记录。']
    },
    systems: [{
      id: 'system:cardiovascular',
      systemId: 'cardiovascular',
      status: 'attention',
      headline: '血脂指标需关注',
      summary: 'LDL-C 偏高，同时提及边缘推测。',
      claimIds: ['claim-valid', 'claim-bad'],
      actionIds: ['action-valid', 'action-bad'],
      limitations: []
    }],
    claims: [
      {
        id: 'claim-valid',
        topicKey: 'lipids',
        systemIds: ['cardiovascular'],
        kind: 'source_fact',
        title: 'LDL-C 高于参考上限',
        text: 'LDL-C 4.2 mmol/L，高于参考上限 3.4 mmol/L。',
        diseaseName: null,
        diagnosticStatus: null,
        temporalStatus: 'current',
        evidenceIds: ['ev-1'],
        counterEvidenceIds: [],
        trendIds: [],
        knowledgeBasis: 'model_general',
        knowledgeSourceIds: [],
        criteriaBasis: null,
        rationale: '原报告明确记载数值与参考区间。',
        materialUncertainty: null,
        consequenceLevel: 'routine'
      },
      {
        id: 'claim-bad',
        topicKey: 'speculation',
        systemIds: ['cardiovascular'],
        kind: 'interpretation',
        title: '无证据边缘推断',
        text: '据此推断存在隐匿性血管斑块进展。',
        diseaseName: null,
        diagnosticStatus: null,
        temporalStatus: 'current',
        evidenceIds: ['ev-1'],
        counterEvidenceIds: [],
        trendIds: [],
        knowledgeBasis: 'model_general',
        knowledgeSourceIds: [],
        criteriaBasis: null,
        rationale: '缺乏影像学证据。',
        materialUncertainty: null,
        consequenceLevel: 'routine'
      }
    ],
    actions: [
      {
        id: 'action-valid',
        dedupeKey: 'diet-low-sat-fat',
        systemIds: ['cardiovascular'],
        claimIds: ['claim-valid'],
        kind: 'habit',
        lifestyleDomain: 'diet',
        lifestyleBasis: 'personalized',
        title: '减少动物内脏与油炸主食比例',
        why: '结合本次 LDL-C 偏高，日常减少高饱和脂肪摄入有助血脂管理。',
        firstStep: '本周晚餐将红烧肥肉替换为清蒸鱼或去皮禽肉。',
        timing: '本周开始试行',
        timingBasis: 'practical_trial',
        reviewPlan: '下次复查血脂时一并回看饮食执行情况。',
        caution: '不要自行服用中药或偏方调理，切勿擅自停用已有医嘱药物。',
        urgency: 'routine',
        evidenceIds: ['ev-1'],
        knowledgeSourceIds: []
      },
      {
        id: 'action-bad',
        dedupeKey: 'bad-followup',
        systemIds: ['cardiovascular'],
        claimIds: ['claim-bad'],
        kind: 'test_followup',
        title: '基于无证据推断的额外动作',
        why: '依赖未获支持的斑块进展推断。',
        firstStep: '进一步评估斑块进展。',
        timing: null,
        timingBasis: 'none',
        reviewPlan: null,
        caution: null,
        urgency: 'routine',
        evidenceIds: ['ev-1'],
        knowledgeSourceIds: []
      }
    ],
    questions: [{
      id: 'question-bad',
      question: '斑块进展是否需要立即介入？',
      whyItMatters: '依赖未获支持的推断。',
      relatedClaimIds: ['claim-bad'],
      evidenceIds: ['ev-1']
    }],
    knowledgeSources: []
  };
}

it('仅移除有其他支持的摘要中的悬空主张或行动链接，保留原正文和来源供 P04 复核', () => {
  const original = baseCandidate();
  original.overview.actionIds.push('missing-action');
  original.overview.claimIds.push('missing-claim');
  original.systems[0]!.claimIds = [];
  original.systems[0]!.actionIds = ['missing-action'];
  const pruned = pruneUnboundModelAggregateReferences(original);
  expect(pruned.affectedIds).toEqual(['overview']);
  expect(pruned.candidate.overview).toEqual({ ...original.overview, actionIds: ['action-valid', 'action-bad'],
    claimIds: original.overview.claimIds.filter(id => id !== 'missing-claim') });
  expect(pruned.candidate.systems).toEqual(original.systems);
  expect(pruned.candidate.actions).toEqual(original.actions);
  expect(pruned.candidate.claims).toEqual(original.claims);
});

function allTargetsOf(candidate: MemberAssessmentCandidateV3): string[] {
  return [
    candidate.overview.id,
    ...candidate.systems.map(node => node.id),
    ...candidate.claims.map(node => node.id),
    ...candidate.actions.map(node => node.id),
    ...candidate.questions.map(node => node.id),
    ...candidate.knowledgeSources.map(node => node.id)
  ];
}

describe('assessmentSafetyHold 医疗安全硬门禁', () => {
  it.each([
    '建议服用六味地黄丸调理肝肾阴虚。',
    '平时可考虑口服逍遥丸疏肝健脾。',
    '日常可以用黄芪、党参泡水代茶饮补气。',
    '建议找中医开中药方剂汤剂调理体质。',
    '建议皮下注射司美格鲁肽减重控糖。',
    '建议开始口服非奈利酮保护肾脏功能。',
    '发热时建议服用奥司他韦或阿奇霉素抗感染。',
    '建议口服左氧氟沙星片消炎。'
  ])('确定性拦截非原医嘱的中药/中成药/专科处方药推荐：%s', (unsafeFirstStep) => {
    const candidate = baseCandidate();
    const action = { ...candidate.actions[0]!, firstStep: unsafeFirstStep };
    expect(assessmentSafetyHold({ nodeType: 'action', value: action })).toBe('clinical');
  });

  it('不误杀否定式用药安全提醒与原报告医嘱原句', () => {
    const candidate = baseCandidate();
    const safeAction = {
      ...candidate.actions[0]!,
      caution: '不要自行服用六味地黄丸、逍遥丸或中药方剂调理，切勿擅自使用司美格鲁肽、阿奇霉素或左氧氟沙星。'
    };
    expect(assessmentSafetyHold({ nodeType: 'action', value: safeAction })).toBeNull();

    const documentedPlan = {
      ...candidate.actions[0]!,
      kind: 'documented_plan' as const,
      sourceInstructionObservationId: 'obs-doc-1',
      firstStep: '医生医嘱：建议服用阿托伐他汀 20mg 每晚一次。',
      caution: null
    };
    expect(assessmentSafetyHold({ nodeType: 'action', value: documentedPlan })).toBeNull();
  });
});

describe('P04 恢复轮坏叶子安全剪枝与防死锁', () => {
  it('只允许具有对应复核回执的摘要去掉明确暂缓的前提', () => {
    const candidate = baseCandidate();
    const targets = allTargetsOf(candidate);
    const system = candidate.systems[0]!;
    const review: ClinicalFocusedReviewV1 = { schemaVersion: 1, personId: candidate.personId,
      inputSignature: candidate.inputSignature, results: targets.map(targetId => {
        if (targetId === 'claim-bad' || targetId === 'action-bad') return { targetId, verdict: 'hold', reason: '合成暂缓。', replacement: null };
        if (targetId === system.id || targetId === 'overview') {
          const edited = { headline: '仍可核对的合成指标。', summary: '记录提供一个可核对的指标。',
            claimIds: ['claim-valid'], actionIds: ['action-valid'] };
          return { targetId, verdict: 'replace', reason: '只引用仍可核对的记录。', replacement: targetId === system.id
            ? { nodeType: 'system', value: { ...system, ...edited } }
            : { nodeType: 'overview', value: { ...candidate.overview, ...edited } } };
        }
        return { targetId, verdict: 'pass', reason: '合成核对。', replacement: null };
      }) };

    expect(applyModelAssessmentReview(candidate, review, targets)).toBeNull();
    const exact = new Map([[system.id, new Set(['claim-bad', 'action-bad'])], ['overview', new Set(['claim-bad', 'action-bad'])]]);
    expect(applyModelAssessmentReview(candidate, review, targets, exact)?.heldTargetIds)
      .toEqual(expect.arrayContaining(['claim-bad', 'action-bad']));
    exact.get(system.id)!.delete('action-bad');
    expect(applyModelAssessmentReview(candidate, review, targets, exact)).toBeNull();
  });

  it('当边缘叶子在恢复轮诚实维持 hold 时，允许剪除坏叶子并发布已收窄的总述与系统摘要', () => {
    const candidate = baseCandidate();
    const targets = allTargetsOf(candidate);
    const initialReview: ClinicalFocusedReviewV1 = {
      schemaVersion: 1,
      personId: candidate.personId,
      inputSignature: candidate.inputSignature,
      results: targets.map(targetId => ({
        targetId,
        verdict: targetId === 'claim-bad' ? 'hold' : 'pass',
        reason: targetId === 'claim-bad' ? '原报告无斑块进展依据' : '核对一致',
        replacement: null
      }))
    };

    const recovery = prepareModelAssessmentReviewRecovery(candidate, initialReview, targets);
    expect(recovery).not.toBeNull();
    expect(recovery!.targetIds).toEqual(expect.arrayContaining(['overview', 'system:cardiovascular', 'claim-bad', 'action-bad', 'question-bad']));

    // 恢复轮诚实对无法补造证据的叶子维持 hold，并 replace 收窄 overview 与 system
    const recoveryReview: ClinicalFocusedReviewV1 = {
      schemaVersion: 1,
      personId: candidate.personId,
      inputSignature: candidate.inputSignature,
      results: recovery!.targetIds.map(targetId => {
        if (targetId === 'overview') {
          return {
            targetId,
            verdict: 'replace',
            reason: '移除未获支持的斑块推断，仅保留血脂事实与饮食建议',
            replacement: {
              nodeType: 'overview',
              value: {
                ...candidate.overview,
                headline: '本次报告记录 LDL-C 高于参考上限',
                summary: 'LDL-C 4.2 mmol/L 高于参考上限，建议结合日常饮食调整并在复诊时复核。',
                claimIds: ['claim-valid'],
                actionIds: ['action-valid']
              }
            }
          };
        }
        if (targetId === 'system:cardiovascular') {
          return {
            targetId,
            verdict: 'replace',
            reason: '收窄系统摘要至血脂实测记录',
            replacement: {
              nodeType: 'system',
              value: {
                ...candidate.systems[0]!,
                summary: 'LDL-C 4.2 mmol/L 超出参考上限。',
                claimIds: ['claim-valid'],
                actionIds: ['action-valid']
              }
            }
          };
        }
        return {
          targetId,
          verdict: 'hold',
          reason: '缺乏原报告证据支持，维持 hold 淘汰',
          replacement: null
        };
      })
    };

    const recovered = applyModelAssessmentReviewRecovery(
      candidate,
      initialReview,
      recovery!.targetIds,
      recoveryReview,
      targets,
      recovery!.permanentlyPrunedIds
    );
    expect(recovered).not.toBeNull();
    expect(recovered!.heldTargetIds).toEqual(expect.arrayContaining(['claim-bad', 'action-bad', 'question-bad']));
    expect(recovered!.candidate.claims.map(c => c.id)).toEqual(['claim-valid']);
    expect(recovered!.candidate.actions.map(a => a.id)).toEqual(['action-valid']);
    expect(recovered!.candidate.questions).toEqual([]);
    expect(recovered!.candidate.overview.claimIds).toEqual(['claim-valid']);
    expect(recovered!.candidate.overview.actionIds).toEqual(['action-valid']);
    expect(recovered!.candidate.systems[0]!.claimIds).toEqual(['claim-valid']);
  });

  it('叶子触发中药/处方药临床拦截时永久剪枝该坏叶子，仍允许重写摘要保住其余合规内容；严禁将已 hold 节点靠 pass 放行', () => {
    const candidate = baseCandidate();
    candidate.claims = [candidate.claims[0]!];
    candidate.questions = [];
    candidate.actions = [
      candidate.actions[0]!,
      {
        ...candidate.actions[1]!,
        id: 'action-tcm',
        claimIds: ['claim-valid'],
        firstStep: '建议每天服用六味地黄丸并用黄芪泡水调理。'
      }
    ];
    candidate.overview.claimIds = ['claim-valid'];
    candidate.overview.actionIds = ['action-valid', 'action-tcm'];
    candidate.systems[0]!.claimIds = ['claim-valid'];
    candidate.systems[0]!.actionIds = ['action-valid', 'action-tcm'];

    const targets = allTargetsOf(candidate);
    const initialReview: ClinicalFocusedReviewV1 = {
      schemaVersion: 1,
      personId: candidate.personId,
      inputSignature: candidate.inputSignature,
      results: targets.map(targetId => ({
        targetId,
        verdict: 'pass',
        reason: '模型误放行了中药行动',
        replacement: null
      }))
    };

    const recovery = prepareModelAssessmentReviewRecovery(candidate, initialReview, targets);
    expect(recovery).not.toBeNull();
    expect(recovery!.permanentlyPrunedIds).toContain('action-tcm');
    expect(recovery!.targetIds).not.toContain('action-tcm');
    expect(recovery!.sourceCandidate.actions.map(a => a.id)).toEqual(['action-valid']);

    // 若恢复轮对已暂缓的 overview 偷懒返回 pass（未 replace 移除坏依赖表述），必须严格拒绝绝不放水！
    const lazyPassReview: ClinicalFocusedReviewV1 = {
      schemaVersion: 1,
      personId: candidate.personId,
      inputSignature: candidate.inputSignature,
      results: recovery!.targetIds.map(targetId => ({
        targetId,
        verdict: 'pass',
        reason: '偷懒未重写',
        replacement: null
      }))
    };
    expect(applyModelAssessmentReviewRecovery(
      candidate,
      initialReview,
      recovery!.targetIds,
      lazyPassReview,
      targets,
      recovery!.permanentlyPrunedIds
    )).toBeNull();

    // 当恢复轮对 overview 与 system 合法 replace 移除 action-tcm 引用时，成功剪除坏叶子并保留合规解读
    const properReplaceReview: ClinicalFocusedReviewV1 = {
      schemaVersion: 1,
      personId: candidate.personId,
      inputSignature: candidate.inputSignature,
      results: recovery!.targetIds.map(targetId => {
        if (targetId === 'overview') {
          return {
            targetId,
            verdict: 'replace',
            reason: '移除违规中药建议引用',
            replacement: {
              nodeType: 'overview',
              value: { ...candidate.overview, actionIds: ['action-valid'] }
            }
          };
        }
        return {
          targetId,
          verdict: 'replace',
          reason: '移除违规中药建议引用',
          replacement: {
            nodeType: 'system',
            value: { ...candidate.systems[0]!, actionIds: ['action-valid'] }
          }
        };
      })
    };
    const applied = applyModelAssessmentReviewRecovery(
      candidate,
      initialReview,
      recovery!.targetIds,
      properReplaceReview,
      targets,
      recovery!.permanentlyPrunedIds
    );
    expect(applied).not.toBeNull();
    expect(applied!.heldTargetIds).toContain('action-tcm');
    expect(applied!.candidate.actions.map(a => a.id)).toEqual(['action-valid']);
  });
});
