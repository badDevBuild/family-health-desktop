import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { healthActionSchema, healthActionTextFields, type HealthAction, type MemberAssessmentCandidateV3 } from '@contracts';
import { validateAssessmentCandidate } from './assessment-validation.js';
import { inspectAssessmentReviewBoundary } from './assessment-review-boundary.js';
import { routeFocusedReview } from './clinical-review-router.js';
import { findProcessNarrativeIssues } from './assessment-content-quality.js';
import { restoreCodexOptionalFields, toCodexOutputSchema } from './structured-output-schema.js';

const action = (): HealthAction => ({
  id: 'habit', dedupeKey: 'movement', systemIds: [], claimIds: [], kind: 'habit',
  lifestyleDomain: 'activity', lifestyleBasis: 'general', title: '尝试舒适活动', why: '为日常体力留出练习机会。',
  firstStep: '可选择一次舒适步行，已有习惯则先保持。', timing: '本周可尝试', timingBasis: 'practical_trial',
  reviewPlan: '试行后回顾活动感受和次日恢复，再决定保持或调整。', caution: '若已有活动限制，遵循原安排。',
  urgency: 'routine', evidenceIds: [], knowledgeSourceIds: [],
  healthImprovement: {
    goal: '让日常活动更轻松', startingPoint: '资料没有记录活动量，可从自己舒适的活动开始。',
    focusRank: 1, priorityReason: '优先选择容易坚持的活动。',
    progression: { when: '能轻松完成、次日恢复良好且没有活动限制时', change: '可尝试略延长一次活动，其余先保持。' },
    adjustment: '出现明显不适时停止活动并就医。',
    reviewSignals: ['完成时的舒适度', '次日精力']
  }
});

const candidate = (a = action()): MemberAssessmentCandidateV3 => ({
  schemaVersion: 3, personId: 'synthetic', inputSignature: 'a'.repeat(64), mode: 'full', requestedSystemIds: [],
  overview: { id: 'overview', headline: '日常生活', summary: '可选择适合自己的活动。', claimIds: [], actionIds: [a.id], limitations: [] },
  systems: [], claims: [], actions: [a], questions: [], knowledgeSources: []
});
const input = { personId: 'synthetic', inputSignature: 'a'.repeat(64), mode: 'full' as const,
  requestedSystemIds: [], evidenceCatalog: [], trendIds: [], catalogKnowledgeIds: [], criteriaSets: [] };

describe('主动健康路线完整传递与边界', () => {
  it('正常或基础未知者可获得一般提升路线；无个人异常不成为阻断理由', () => {
    expect(validateAssessmentCandidate(candidate(), input).issues).toEqual([]);
    expect(routeFocusedReview(candidate()).reasons).toContain('health_improvement:habit');
    expect(routeFocusedReview(candidate()).targetIds).toContain('habit');
  });
  it('旧建议无新字段仍可读；结构化模型往返保留路线且不伪造完成状态', () => {
    const a = action(); const schema = z.toJSONSchema(healthActionSchema);
    const outputSchema = toCodexOutputSchema(schema);
    expect(JSON.stringify(outputSchema)).toContain('healthImprovement');
    expect(healthActionSchema.parse(restoreCodexOptionalFields(a, schema))).toEqual(a);
    const { healthImprovement: _plan, ...legacy } = a;
    expect(healthActionSchema.parse(legacy)).toEqual(legacy);
    expect(healthActionSchema.safeParse({ ...a, healthImprovement: { ...a.healthImprovement, completed: true } }).success).toBe(false);
    expect(healthActionSchema.safeParse({ ...a, healthImprovement: { ...a.healthImprovement, reviewSignals: [] } }).success).toBe(false);
  });
  it('复核可撤去不适合的进阶，保留当前行动与调整条件', () => {
    const before = candidate(); const after = structuredClone(before);
    after.actions[0]!.healthImprovement!.progression = null;
    expect(inspectAssessmentReviewBoundary(before, after, 'habit', [], '2026-01-01').preserved).toBe(true);
  });
  it.each(['condition', 'change', 'adjustment', 'rank', 'remove'] as const)('复核不能悄悄改变路线边界：%s', (mode) => {
    const before = candidate(); const after = structuredClone(before); const plan = after.actions[0]!.healthImprovement!;
    if (mode === 'condition') plan.progression!.when = '下周直接开始';
    if (mode === 'change') plan.progression!.change = '直接改为高强度训练';
    if (mode === 'adjustment') plan.adjustment = '无需减量';
    if (mode === 'rank') plan.focusRank = 2;
    if (mode === 'remove') delete after.actions[0]!.healthImprovement;
    expect(inspectAssessmentReviewBoundary(before, after, 'habit', [], '2026-01-01').reasonCodes).toContain('health_improvement_scope_changed');
  });
  it.each(['goal', 'startingPoint', 'priorityReason', 'progression.when', 'progression.change', 'adjustment', 'reviewSignals'])(
    '新字段保留医疗安排和过程文字检查，取消专门用药拦截：%s', (field) => {
      const a = action(); const plan = a.healthImprovement!;
      const setText = (text: string) => {
        if (field.startsWith('progression.')) plan.progression![field.endsWith('when') ? 'when' : 'change'] = text;
        else if (field === 'reviewSignals') plan.reviewSignals = [text];
        else plan[field as 'goal' | 'startingPoint' | 'priorityReason' | 'adjustment'] = text;
      };
      setText('建议自行停用阿司匹林。');
      expect(validateAssessmentCandidate(candidate(a), input).issues).not.toContain('direct_medication_change:habit');
      setText('每天服用维生素D 5000 IU。');
      expect(validateAssessmentCandidate(candidate(a), input).focusedReviewReasons).not.toContain('numeric_supplement_dose:habit');
      setText('每个月安排一次CT检查。');
      expect(validateAssessmentCandidate(candidate(a), input).issues).toContain('general_lifestyle_not_low_risk:habit');
      setText('经模型复核，建议已经通过。');
      expect(findProcessNarrativeIssues(candidate(a)).some((issue) => issue.startsWith('process_narrative:habit:healthImprovement.'))).toBe(true);
      expect(healthActionTextFields(a).some((item) => item.text.includes('经模型复核'))).toBe(true);
    });
  it('原医嘱不能改成提升路线；回顾不能为空，重点排序不能重复', () => {
    const a = action(); a.kind = 'documented_plan';
    expect(validateAssessmentCandidate(candidate(a), input).issues).toContain('health_improvement_scope:habit');
    const b = action(); b.reviewPlan = null;
    expect(validateAssessmentCandidate(candidate(b), input).issues).toContain('health_improvement_review_missing:habit');
    const c = candidate(); c.actions.push({ ...action(), id: 'other', dedupeKey: 'other' });
    expect(validateAssessmentCandidate(c, input).issues).toContain('health_improvement_duplicate_rank:other');
  });
});
