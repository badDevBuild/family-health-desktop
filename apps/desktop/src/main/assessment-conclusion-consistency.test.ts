import { describe, expect, it } from 'vitest';
import type { MemberAssessmentCandidateV3, ClinicalFocusedReviewV1 } from '@contracts';
import { assessmentConclusionConsistencyTargets, buildConclusionConsistencyContext } from './assessment-conclusion-consistency.js';
import { projectReviewGroup, type ReviewInput } from './assessment-review-partition.js';
import { buildP04Prompt } from './prompts/lean.js';

const changingClaim = { id: 'change', kind: 'interpretation', text: '合成数值下降，健康意义仍取决于主动性和体力。',
  materialUncertainty: null, changeAssessment: { direction: 'improving', reason: '只描述数值方向。' } };
const diet = { id: 'habit', kind: 'habit', why: '合成变化的意义。', claimIds: ['change'],
  healthImprovement: { priorityReason: '需和完整解释一致。' } };
const overview = { id: 'overview', headline: '合成总述', summary: '依赖行动的总述。', claimIds: [], actionIds: ['habit'] };

describe('变化解释与上层结论的条件对账', () => {
  it('传播到直接系统、行动、问题及经行动依赖的整体，不把无关主题拉进来', () => {
    const candidate = { overview, systems: [{ id: 'system', claimIds: ['change'], actionIds: [] }],
      claims: [changingClaim, { id: 'unrelated', kind: 'interpretation' }], actions: [diet,
        { id: 'unrelated-habit', claimIds: ['unrelated'] }],
      questions: [{ id: 'question', relatedClaimIds: ['change'] }] } as unknown as MemberAssessmentCandidateV3;
    expect(assessmentConclusionConsistencyTargets(candidate)).toEqual(['overview', 'system', 'change', 'habit', 'question']);
    expect(candidate.claims[0]).toEqual(changingClaim);
  });

  it('materialUncertainty为空时仍读取完整解释，并覆盖饮食收益理由和经行动的前提', () => {
    const context = buildConclusionConsistencyContext({ readOnlyClaims: [changingClaim], readOnlyActions: [diet] },
      [{ id: overview.id, node: overview }, { id: diet.id, node: diet }]);
    expect(context.targets.find(target => target.targetId === overview.id)).toMatchObject({
      interpretationClaimIds: ['change'], supportingActionIds: ['habit'], unresolvedIds: [] });
    expect(context.targets.find(target => target.targetId === diet.id)?.fields).toContain('healthImprovement.priorityReason');
  });

  it('分组后根据真实replace后的前提对账，旧方向标签不能替最终条件背书', () => {
    const input: ReviewInput = { request: { personId: 'synthetic', inputSignature: 'a'.repeat(64), targets: ['change', 'habit'] },
      sourceContext: { readOnlyClaims: [changingClaim] },
      targetNodes: [{ id: 'change', node: changingClaim }, { id: 'habit', node: diet }] };
    const corrected = { ...changingClaim, changeAssessment: { direction: 'uncertain', reason: '健康方向条件未定。' } };
    const decision = { targetId: 'change', verdict: 'replace', reason: '合成范围收窄',
      replacement: { nodeType: 'claim', value: corrected } } as unknown as ClinicalFocusedReviewV1['results'][number];
    const group = projectReviewGroup(input, ['habit'], [decision], 1);
    const prompt = buildP04Prompt(group.request, group.sourceContext, group.targetNodes);
    const request = JSON.parse(prompt.split('REVIEW_REQUEST=')[1]!.split('\n')[0]!);
    const source = JSON.parse(prompt.split('SOURCE_CONTEXT=')[1]!.split('\n')[0]!);
    expect(source.readOnlyClaims).toEqual([corrected]);
    expect(request.conclusionConsistency.targets).toHaveLength(1);
    expect(request.conclusionConsistency.targets[0]).toMatchObject({ targetId: 'habit', interpretationClaimIds: ['change'], unresolvedIds: [] });
    expect(prompt).toContain(corrected.text);
    expect(prompt).toContain('不能只看direction');
  });

  it('缺失、同ID冲突及已hold前提不能通过静默取首项获得条件证明', () => {
    const context = buildConclusionConsistencyContext({ readOnlyClaims: [changingClaim],
      readOnlyNodes: [{ id: 'change', node: { ...changingClaim, text: '冲突的合成正文。' } }] }, [{ id: 'habit', node: diet }]);
    expect(context.targets[0]?.unresolvedIds).toEqual(['change']);
    const absent = buildConclusionConsistencyContext({}, [{ id: 'habit', node: diet }]);
    expect(absent.targets[0]?.unresolvedIds).toEqual(['change']);
  });

  it('原医生安排只增加背景对账，不改原句期限、不添加来源或循环依赖', () => {
    const plan = { ...diet, id: 'original-plan', kind: 'documented_plan', sourceInstructionObservationId: 'synthetic-observation',
      firstStep: '按原医嘱有条件复查。', timing: '原期限', timingBasis: 'documented' };
    const before = JSON.stringify(plan);
    const input = { readOnlyClaims: [changingClaim] };
    const review = buildConclusionConsistencyContext(input, [{ id: plan.id, node: plan }]);
    expect(review.targets[0]?.interpretationClaimIds).toEqual(['change']);
    expect(JSON.stringify(plan)).toBe(before);
    expect(review.targets[0]?.fields).not.toContain('firstStep');
    expect(review.targets[0]?.fields).not.toContain('timing');
  });
});
