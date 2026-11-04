import { describe, expect, it } from 'vitest';
import type { HealthAction, MemberAssessmentCandidateV3, MemberEvidencePackageV3, MemberEvidenceRef } from '@contracts';
import { focusedReviewSourceContext } from './member-assessment-pipeline.js';
import { materializeWholeExcerptMemberCatalog } from './member-whole-excerpt-evidence.js';
import { inspectAssessmentReviewBoundary } from './assessment-review-boundary.js';
import { finalAggregateReplacementPreserved, prepareFinalAggregateRecovery } from './assessment-aggregate-recovery.js';
import { validateAssessmentCandidate } from './assessment-validation.js';
import { routeFocusedReview } from './clinical-review-router.js';

function source(id: string, quote: string): MemberEvidenceRef {
  return { id, kind: 'observation', observationId: `obs:${id}`, documentId: `doc:${id}`, sourceSpanId: `span:${id}`,
    eventId: null, knowledgeId: null, label: '合成检查', locator: null, quote };
}
function candidate(): MemberAssessmentCandidateV3 {
  return { schemaVersion: 3, personId: 'synthetic-person', inputSignature: 'a'.repeat(64), mode: 'full', requestedSystemIds: [],
    overview: { id: 'overview', headline: '检查概况', summary: '合成检查信息。', claimIds: ['claim'], actionIds: [], limitations: [] },
    systems: [], actions: [], questions: [], knowledgeSources: [], claims: [{
      id: 'claim', topicKey: 'synthetic-check', systemIds: [], kind: 'source_fact', title: '历次检查',
      text: '2020年2月3日筛查均正常；2021年3月4日检查明确记载正常。',
      diseaseName: null, diagnosticStatus: null, temporalStatus: 'historical', evidenceIds: ['old', 'new'],
      counterEvidenceIds: [], trendIds: [], knowledgeBasis: 'not_applicable', knowledgeSourceIds: [], criteriaBasis: null,
      rationale: '按各次实际记载理解。', materialUncertainty: null, consequenceLevel: 'routine'
    }] };
}
function narrowed() {
  const before = candidate(), after = structuredClone(before);
  after.claims[0]!.text = '2021年3月4日检查明确记载正常。'; after.claims[0]!.evidenceIds = ['new'];
  const catalog = [source('old', '2020-2-3 图例：正常/异常'), source('new', '2021-3-4 检查正常')];
  return { before, after, catalog };
}

describe('综合复核保留原始上下文和有据收窄', () => {
  it('最终总述可表达旧资料不能确定今天状态，但不能新增当前结论或未来期限', () => {
    const value = candidate();
    value.claims[0]!.text = '旧检查记有局部改变，后续情况未提供。';
    value.claims.push({ ...value.claims[0]!, id: 'second', topicKey: 'other', text: '保持已有日常记录。' });
    value.overview.claimIds.push('second');
    const recovery = prepareFinalAggregateRecovery(value,value,['overview']);
    const after = structuredClone(recovery.baseline);
    after.overview.summary = '不能据旧检查判断今天是否仍有这些改变，继续记录日常情况。';
    expect(finalAggregateReplacementPreserved(recovery,after,'overview',[],'2026-01-01')).toBe(true);
    for (const summary of ['今天仍有这些改变。', '明天安排复查。',
      '不能据旧检查判断今天是否仍有改变，但明天安排复查。', '不能判断昨天是否做过检查。']) {
      after.overview.summary=summary;
      expect(finalAggregateReplacementPreserved(recovery,after,'overview',[],'2026-01-01'),summary).toBe(false);
    }
  });
  it('有界撤回旧文档的完整日期概括，剩余正文逐字不变，允许进入正式P04替换', () => {
    const { before, after, catalog } = narrowed();
    expect(inspectAssessmentReviewBoundary(before, after, 'claim', catalog, '2026-01-01')).toEqual({ preserved: true, reasonCodes: [] });
    expect(before.claims[0]!.text).toContain('2020年');
  });
  it.each(['half-clause', 'condition', 'date-swap', 'measurement', 'keep-old-source', 'same-document', 'uncertainty', 'no-date-proof'])(
    '不能以删除历史概括为名改变其他含义：%s', (mode) => {
      const { before, after, catalog } = narrowed();
      if (mode === 'half-clause') after.claims[0]!.text = '筛查均正常；2021年3月4日检查明确记载正常。';
      if (mode === 'condition') before.claims[0]!.text = `如果${before.claims[0]!.text}`;
      if (mode === 'date-swap') after.claims[0]!.text = '2022年3月4日检查明确记载正常。';
      if (mode === 'measurement') before.claims[0]!.text = '2020年2月3日结果7 U/L；2021年3月4日检查明确记载正常。';
      if (mode === 'keep-old-source') after.claims[0]!.evidenceIds = ['old', 'new'];
      if (mode === 'same-document') catalog[0]!.documentId = catalog[1]!.documentId;
      if (mode === 'uncertainty') before.claims[0]!.materialUncertainty = '后续情况未知。';
      if (mode === 'no-date-proof') catalog[0]!.quote = '没有日期的合成图例';
      expect(inspectAssessmentReviewBoundary(before, after, 'claim', catalog, '2026-01-01').preserved).toBe(false);
    });
  it('复核同时获得已接纳部位和可信同摘录全文，不改短引文或借其他事实', () => {
    const ref = source('eye', 'Diff 1.50');
    const full = '<R> Diff 1.50\n<L> Diff 2.00';
    const owner = { id: ref.observationId!, personId: 'synthetic-person', documentId: ref.documentId!,
      sourceSpanId: ref.sourceSpanId!, evidence: [{ sourceSpanId: ref.sourceSpanId!, quote: ref.quote }], clinicalContext: null };
    const refs = materializeWholeExcerptMemberCatalog({ getTrustedDirectOriginalExcerptQuote: () => full },
      owner.personId, [owner], [ref]);
    expect(refs[0]).toMatchObject({ quote: ref.quote, excerptContext: { scope: 'same_source_excerpt', quote: full } });
    expect(ref).not.toHaveProperty('excerptContext');
    const facts: MemberEvidencePackageV3['facts'] = [{ observationId: owner.id, documentId: owner.documentId,
      originalName: '合成检查', modelStandardNameCandidate: null, rawValue: '1.50', valueKind: 'numeric', qualifier: 'eq',
      unit: 'D', referenceRange: null, clinicalDate: '2026-02-03', reportedAbnormalFlag: 'unknown', specimen: null,
      method: null, bodySite: '右眼', systemIds: [], evidenceIds: [ref.id], sourceKind: 'report', clinicalContext: null }];
    const pkg: MemberEvidencePackageV3 = { identity: { personId: owner.personId, source: 'user_profile', birthYear: null, genderContext: null },
      facts: [...facts, { ...facts[0]!, observationId: 'other', bodySite: '左眼', evidenceIds: ['other'] }],
      evidenceCatalog: refs, trends: [], personalContext: [], unresolvedScope: [], existingActions: [], knowledge: [], criteriaSets: [], partitionResults: [] };
    const value = candidate(); value.claims[0]!.evidenceIds = [ref.id];
    const context = focusedReviewSourceContext(value, ['claim'], pkg, '2026-04-05');
    expect(context.factContexts).toHaveLength(1);
    expect(context.factContexts[0]).toMatchObject({ observationId: owner.id, bodySite: '右眼', provenance: 'accepted_report_observation' });
    expect(context.evidenceCatalog[0]!.excerptContext?.quote).toBe(full);
    expect(context.evidenceCatalog[0]!.quote).toBe('Diff 1.50');
  });
  it('不匹配的短引文或无法证明可信原摘录时不补造上下文', () => {
    const ref = source('eye', '不在原摘录中的文字');
    const owner = { id: ref.observationId!, personId: 'synthetic-person', documentId: ref.documentId!,
      sourceSpanId: ref.sourceSpanId!, evidence: [], clinicalContext: null };
    for (const quote of [null, '另一段原摘录']) {
      expect(materializeWholeExcerptMemberCatalog({ getTrustedDirectOriginalExcerptQuote: () => quote },
        owner.personId, [owner], [ref])).toEqual([ref]);
    }
  });
  it('总述可归纳已定稿的补充剂建议，不因同义用药措辞阻断；叶子与状态仍冻结', () => {
    const value = candidate();
    value.claims.push({ ...value.claims[0]!, id: 'second', topicKey: 'another-topic', text: '先整理已有产品清单。' });
    value.overview.claimIds.push('second');
    value.claims[0]!.text = '不因检查波动自行增加补充剂。';
    const recovery = prepareFinalAggregateRecovery(value, value, ['overview']);
    const after = structuredClone(recovery.baseline);
    after.overview.summary = '先记录现有补充剂使用情况，避免自行加量。';
    expect(finalAggregateReplacementPreserved(recovery, after, 'overview', [], '2026-01-01')).toBe(true);
    after.claims[0]!.text = '改写原来的结论。';
    expect(finalAggregateReplacementPreserved(recovery, after, 'overview', [], '2026-01-01')).toBe(false);
  });
  it.each(['先核对已有补充剂，不自行加量。', '请停用示例药物。', '每天补充维生素D 1000 IU。'])(
    '不设置专门用药规则，但仍保留常规引用和数值边界：%s', (text) => {
      const value = candidate();
      const action: HealthAction = { id: 'habit', dedupeKey: 'supplements', systemIds: [], claimIds: [], kind: 'habit',
        lifestyleDomain: 'supplements', lifestyleBasis: 'general', title: '营养补充', why: '日常安排', firstStep: text,
        timing: null, timingBasis: 'none', reviewPlan: null, caution: null, urgency: 'routine', evidenceIds: [], knowledgeSourceIds: [] };
      value.actions = [action]; value.claims = []; value.overview.claimIds = []; value.overview.actionIds = ['habit'];
      const input = { personId: value.personId, inputSignature: value.inputSignature, mode: value.mode,
        requestedSystemIds: [], evidenceCatalog: [], trendIds: [], catalogKnowledgeIds: [], criteriaSets: [] };
      expect(validateAssessmentCandidate(value, input).issues).toEqual([]);
      expect(routeFocusedReview(value).targetIds).toEqual([]);
      const bad = structuredClone(value); bad.actions[0]!.evidenceIds = ['unknown'];
      expect(validateAssessmentCandidate(bad, input).issues).toContain('unknown_evidence:habit:unknown');
      const changed = structuredClone(value); changed.actions[0]!.firstStep = `${text}新增数值77 mg。`;
      expect(inspectAssessmentReviewBoundary(value, changed, 'habit', [], '2026-01-01').reasonCodes).toContain('numeric_fact_added');
    });
});
