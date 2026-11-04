import { describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import type { MemberAssessmentCandidateV3, MemberEvidenceRef } from '@contracts';
import { inspectAssessmentReviewBoundary, type ActionDependencyRebinding, type AssessmentDateEvidence, type AssessmentReviewBoundaryReason } from './assessment-review-boundary.js';
import { buildAssessmentEvidenceResolutions } from './assessment-evidence-resolution.js';

// 全部为脱敏合成节点，不读取家庭档案、数据库或模型。
function candidate(): MemberAssessmentCandidateV3 {
  return {
    schemaVersion: 3, personId: 'synthetic-person', inputSignature: '0'.repeat(64), mode: 'full',
    requestedSystemIds: ['digestive', 'endocrine_metabolic'],
    overview: { id: 'overview', headline: '既有检查结果', summary: '需要结合当前情况理解。',
      claimIds: ['claim:synthetic', 'claim:other'], actionIds: ['action:synthetic'], limitations: ['缺少当前资料。'] },
    systems: [{ id: 'system:digestive', systemId: 'digestive', status: 'monitor', headline: '消化检查结果',
      summary: '保留原报告中的信息。', claimIds: ['claim:synthetic', 'claim:other'], actionIds: ['action:synthetic'], limitations: [] }],
    claims: [{ id: 'claim:synthetic', topicKey: 'synthetic-topic', systemIds: ['digestive'],
      kind: 'diagnostic_assessment', title: '既有报告的诊断记录',
      text: '2024年2月3日原报告诊断为胃炎；该次指标为 4.2 mmol/L。',
      diseaseName: '胃炎', diagnosticStatus: 'documented', temporalStatus: 'historical',
      evidenceIds: ['source:first', 'source:second'], counterEvidenceIds: ['source:counter'], trendIds: ['trend:first', 'trend:second'],
      knowledgeBasis: 'catalog', knowledgeSourceIds: ['knowledge:first', 'knowledge:second'], criteriaBasis: null,
      rationale: '这些信息属于同次既有检查。', materialUncertainty: '尚不清楚当前情况。', consequenceLevel: 'important' }],
    actions: [{ id: 'action:synthetic', dedupeKey: 'synthetic-followup', systemIds: ['digestive'],
      claimIds: ['claim:synthetic', 'claim:other'], kind: 'habit', lifestyleDomain: 'diet', lifestyleBasis: 'personalized',
      title: '保持规律饮食', why: '结合原有资料关注日常感受。', firstStep: '选择容易坚持的规律用餐时间。',
      timing: null, timingBasis: 'none', reviewPlan: null, caution: '如有不适请咨询医生。', urgency: 'routine',
      evidenceIds: ['source:first', 'source:second'], knowledgeSourceIds: ['knowledge:first'] }],
    questions: [{ id: 'question:synthetic', question: '这次检查时是否有不适？', whyItMatters: '有助于理解既有结果。',
      relatedClaimIds: ['claim:synthetic', 'claim:other'], evidenceIds: ['source:first', 'source:second'] }],
    knowledgeSources: []
  };
}

function catalog(date = '2024-02-03'): MemberEvidenceRef[] {
  return ['source:first', 'source:second', 'source:counter'].map((id) => ({
    id, kind: 'source_span', documentId: 'synthetic-document', sourceSpanId: `span:${id}`, observationId: null,
    eventId: null, knowledgeId: null, label: '合成来源', locator: date, quote: `${date} 合成资料，仅供测试。`
  }));
}

function inspect(original: MemberAssessmentCandidateV3, reviewed: MemberAssessmentCandidateV3, targetId = 'claim:synthetic') {
  return inspectAssessmentReviewBoundary(original, reviewed, targetId, catalog(), '2026-10-16');
}

function expectRejected(original: MemberAssessmentCandidateV3, reviewed: MemberAssessmentCandidateV3,
  code: AssessmentReviewBoundaryReason, targetId = 'claim:synthetic') {
  const result = inspect(original, reviewed, targetId);
  expect(result.preserved).toBe(false);
  expect(result.reasonCodes).toContain(code);
}

describe('聚合已有依赖与否定重新计时', () => {
  it.each(['不从今天重新起算', '不能从今日重新计算', '上述复查安排不应从今天重新起算'])(
    '完整否定分句不是新期限：%s', (text) => {
      const original = candidate(), reviewed = structuredClone(original);
      reviewed.overview.summary += text + '。';
      expect(inspect(original, reviewed, 'overview')).toEqual({ preserved: true, reasonCodes: [] });
    });
  it.each(['从今天重新起算', '不是不从今天重新起算', '不从明天重新起算',
    '不从今天重新起算，三个月后复查', '不从今天重新起算而是下月复查', '不从今天重新起算两个月后复查',
    '今天不复查', '不从今天重新起算；2028-03-02复查'])(
    '肯定、双重否定、日期或新增期限仍拒绝：%s', (text) => {
      const original = candidate(), reviewed = structuredClone(original); reviewed.overview.summary += text;
      expect(inspect(original, reviewed, 'overview').preserved).toBe(false);
    });
  function fixture() {
    const original = candidate();
    original.overview.claimIds = ['claim:other'];
    original.claims.push({ ...original.claims[0]!, id: 'claim:other', topicKey: 'other', kind: 'interpretation',
      diseaseName: null, diagnosticStatus: null });
    return { original, reviewed: structuredClone(original) };
  }
  it('原行动已经引用且最终仍存活的主张可以在总述写明引用', () => {
    const { original, reviewed } = fixture(); reviewed.overview.claimIds.push('claim:synthetic');
    expect(inspect(original, reviewed, 'overview')).toEqual({ preserved: true, reasonCodes: [] });
  });
  it('已接纳事实的目录别名不重复摘录时，仍按事实ID和原文位置核查', () => {
    const { original, reviewed } = fixture(); reviewed.overview.claimIds.push('claim:synthetic');
    const sources = catalog().map(source => ({ ...source, kind: 'observation' as const, observationId: source.id, quote: null }));
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'overview', sources, '2026-10-16').preserved).toBe(true);
    sources[0]!.sourceSpanId = null;
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'overview', sources, '2026-10-16').preserved).toBe(false);
  });
  it.each(['new_leaf', 'held_leaf', 'changed_value', 'missing_source', 'duplicate_leaf', 'removed_action',
    'new_action_dependency', 'new_summary_number', 'stronger_diagnosis'] as const)('既有依赖不能绕过 %s', mode => {
    const { original, reviewed } = fixture(); reviewed.overview.claimIds.push('claim:synthetic');
    if (mode === 'new_leaf') original.claims.shift();
    if (mode === 'held_leaf') reviewed.claims.shift();
    if (mode === 'changed_value') reviewed.claims[0]!.text += '新的数值为999。';
    if (mode === 'missing_source') reviewed.claims[0]!.evidenceIds = ['missing'];
    if (mode === 'duplicate_leaf') reviewed.claims.push(structuredClone(reviewed.claims[0]!));
    if (mode === 'removed_action') reviewed.overview.actionIds = [];
    if (mode === 'new_action_dependency') original.actions[0]!.claimIds = ['claim:other'];
    if (mode === 'new_summary_number') reviewed.overview.summary += '指标为999。';
    if (mode === 'stronger_diagnosis') {
      original.claims[0]!.diagnosticStatus = 'possible'; reviewed.claims[0]!.diagnosticStatus = 'documented';
    }
    expect(inspect(original, reviewed, 'overview').preserved).toBe(false);
  });
});

describe('精确数值展示与有原文证明的窄来源修正', () => {
  it.each(['2019至2020年', '2019和2020年', '2019、2020年', '2019年以及2020年', '2019年'])(
    '原有来源支持的叙事年份 %s 不当作新增测量值', (years) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'interpretation', diseaseName: null, diagnosticStatus: null,
      text: '2018至2020年结果在各自参考范围内。', rationale: '仅按各次范围比较。' });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = `${years}结果在各自参考范围内。`;
    const sources: MemberEvidenceRef[] = ['source:first', 'source:second'].map((id, index) => ({
      id, kind: 'observation', observationId: id, documentId: id, sourceSpanId: id, eventId: null, knowledgeId: null,
      label: '合成来源', locator: `${2019 + index}-03-04 第1页`, quote: '合成项目结果。' }));
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').preserved).toBe(true);
  });
  it.each(['2031年结果在范围内。', '数值为2019 mmol/L。', '编号A2019和2020年。', '第2019年。',
    '数值1.2019和2020年。', '2019年13月4日结果。', '数值2E+2019和2020年。'])(
    '没有来源或不是独立日期的数字不因叙事年份豁免：%s', (text) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'interpretation', diseaseName: null, diagnosticStatus: null, text: '2020年结果在范围内。' });
    const reviewed = structuredClone(original); reviewed.claims[0]!.text = text;
    expect(inspect(original, reviewed).preserved).toBe(false);
  });
  it.each([['1.0', '1'], ['1.2300', '1.23'], ['-1.00', '-1'], ['2.00E+02', '2E+02']])(
    '相同来源、单位和比较符允许小数尾零 %s → %s，不改正式事实', (beforeValue, afterValue) => {
      const original = candidate();
      Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
        criteriaBasis: null, text: `本次测量为 <${beforeValue} mmol/L。` });
      const reviewed = structuredClone(original);
      reviewed.claims[0]!.text = `本次测量为 <${afterValue} mmol/L。`;
      expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
      expect(original.claims[0]!.text).toContain(beforeValue);
    });

  it.each(['本次测量为 <1.01 mmol/L。', '本次测量为 ≤1 mmol/L。', '本次测量为 <1 mg/L。',
    '本次测量为 <-1 mmol/L。', '本次测量为 <1000 umol/L。', '本次测量为 <1E+02 mmol/L。'])(
    '格式宽容不允许改变精度、比较符、单位、符号或换算：%s', (text) => {
      const original = candidate();
      Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
        criteriaBasis: null, text: '本次测量为 <1.00 mmol/L。' });
      const reviewed = structuredClone(original); reviewed.claims[0]!.text = text;
      expect(inspect(original, reviewed).preserved).toBe(false);
    });

  function proofFixture(kind: 'reference' | 'missing') {
    const original = candidate();
    const sources = catalog();
    sources[0]!.quote = '检测方式：合成方法，保留限定';
    sources.push({ ...sources[0]!, id: 'source:alias' });
    const reviewed = structuredClone(original);
    if (kind === 'reference') reviewed.claims[0]!.evidenceIds = ['source:alias', 'source:second'];
    else {
      original.claims[0]!.materialUncertainty = '检测方式未提供';
      reviewed.claims[0]!.materialUncertainty = sources[0]!.quote;
    }
    const proof = kind === 'reference'
      ? { kind: 'same_fact_reference' as const, fromEvidenceId: 'source:first', toEvidenceId: 'source:alias',
        sourceQuote: sources[0]!.quote! }
      : { kind: 'missing_information_resolved' as const, evidenceId: 'source:first',
        uncertaintyText: original.claims[0]!.materialUncertainty!, subject: '检测方式', sourceQuote: sources[0]!.quote! };
    const review = { schemaVersion: 1 as const, personId: original.personId, inputSignature: original.inputSignature,
      results: [{ targetId: original.claims[0]!.id, verdict: 'replace' as const, reason: '合成证明',
        replacement: { nodeType: 'claim' as const, value: reviewed.claims[0]! }, evidenceResolutionProofs: [proof] }] };
    return { original, reviewed, sources, review };
  }
  function verify(f: ReturnType<typeof proofFixture>, supplied = f.sources) {
    const grants = buildAssessmentEvidenceResolutions(f.original, f.reviewed, f.review,
      ['claim:synthetic'], supplied, f.sources);
    return inspectAssessmentReviewBoundary(f.original, f.reviewed, 'claim:synthetic', f.sources, '2026-10-16',
      [], [], [], grants, f.review.results.filter((result) => result.evidenceResolutionProofs.length > 0).map((result) => result.targetId));
  }

  it('同次明确核实、同一唯一位置的来源别名可补绑，默认仍不允许', () => {
    const f = proofFixture('reference');
    expect(inspectAssessmentReviewBoundary(f.original, f.reviewed, 'claim:synthetic', f.sources, '2026-10-16').reasonCodes)
      .toContain('support_expanded');
    expect(verify(f)).toEqual({ preserved: true, reasonCodes: [] });
  });
  it.each(['other_document', 'other_span', 'other_event', 'other_observation', 'counter', 'changed_text',
    'duplicate_source', 'unknown_source', 'not_supplied', 'stale_input', 'reason_only', 'duplicate_proof'] as const)(
    '%s不能借证明扩大依据或临床内容', (mutation) => {
      const f = proofFixture('reference'), alias = f.sources.at(-1)!;
      if (mutation === 'other_document') alias.documentId = 'other-document';
      if (mutation === 'other_span') alias.sourceSpanId = 'other-span';
      if (mutation === 'other_event') alias.eventId = 'other-event';
      if (mutation === 'other_observation') alias.observationId = 'other-observation';
      if (mutation === 'counter') f.original.claims[0]!.counterEvidenceIds.push(alias.id);
      if (mutation === 'changed_text') f.reviewed.claims[0]!.text += '另一临床结论。';
      if (mutation === 'duplicate_source') f.sources.push({ ...alias });
      if (mutation === 'unknown_source') f.sources.pop();
      if (mutation === 'stale_input') f.review.inputSignature = '9'.repeat(64);
      if (mutation === 'reason_only') f.review.results[0]!.evidenceResolutionProofs = [];
      if (mutation === 'duplicate_proof') f.review.results[0]!.evidenceResolutionProofs.push(f.review.results[0]!.evidenceResolutionProofs[0]!);
      expect(verify(f, mutation === 'not_supplied' ? f.sources.slice(0, -1) : f.sources).preserved).toBe(false);
    });

  it('纯缺资料断言只换成完整栏目原话，不判定该值明确、不授予置空', () => {
    const f = proofFixture('missing');
    expect(verify(f)).toEqual({ preserved: true, reasonCodes: [] });
    expect(f.reviewed.claims[0]!.materialUncertainty).toBe('检测方式：合成方法，保留限定');
    expect(f.reviewed.claims[0]!.rationale).toBe(f.original.claims[0]!.rationale);
  });
  it.each(['实际方法', '未说明', '无', '未见记录', '未知', '不确定', '', '尚未散瞳'])(
    '字段值“%s”只逐字保留，不根据非空或词语判断可以清空限制', (value) => {
      const f = proofFixture('missing');
      const proof = f.review.results[0]!.evidenceResolutionProofs[0]!;
      if (proof.kind !== 'missing_information_resolved') throw new Error('fixture');
      f.sources[0]!.quote = proof.sourceQuote = `检测方式：${value}`;
      f.reviewed.claims[0]!.materialUncertainty = proof.sourceQuote;
      expect(verify(f)).toEqual({ preserved: true, reasonCodes: [] });
      f.reviewed.claims[0]!.materialUncertainty = null;
      expect(verify(f).reasonCodes).toEqual(expect.arrayContaining(['uncertainty_removed', 'evidence_resolution_unproven']));
    });
  it.each(['同位素13C方法', '方法X13', '方法 27'])(
    '已锁定栏目原话中的方法数字“%s”不误当新增测量值', (method) => {
      const f = proofFixture('missing');
      const proof = f.review.results[0]!.evidenceResolutionProofs[0]!;
      if (proof.kind !== 'missing_information_resolved') throw new Error('fixture');
      f.sources[0]!.quote = proof.sourceQuote = `检测方式：${method}`;
      f.reviewed.claims[0]!.materialUncertainty = proof.sourceQuote;
      expect(verify(f)).toEqual({ preserved: true, reasonCodes: [] });
      // 同一真实来源有数字，也不能借栏目证明把测量值添到正文或解释。
      f.reviewed.claims[0]!.text += '另一测量为 27 mmol/L。';
      expect(verify(f).reasonCodes).toEqual(expect.arrayContaining(['evidence_resolution_unproven', 'numeric_fact_added']));
    });
  it('其他位置的相同数字不属于本目标已冻结的栏目来源', () => {
    const f = proofFixture('missing');
    const proof = f.review.results[0]!.evidenceResolutionProofs[0]!;
    if (proof.kind !== 'missing_information_resolved') throw new Error('fixture');
    const quote = '检测方式：方法 27';
    f.sources.push({ ...f.sources[0]!, id: 'source:elsewhere', sourceSpanId: 'another-position', quote });
    proof.evidenceId = 'source:elsewhere';
    proof.sourceQuote = quote;
    f.reviewed.claims[0]!.materialUncertainty = quote;
    expect(verify(f).reasonCodes).toEqual(expect.arrayContaining(['evidence_resolution_unproven', 'numeric_fact_added']));
  });
  it('栏目证明不豁免source_fact正文的原数值顺序或精确值', () => {
    const f = proofFixture('missing');
    for (const claim of [f.original.claims[0]!, f.reviewed.claims[0]!]) {
      Object.assign(claim, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null, criteriaBasis: null });
    }
    f.reviewed.claims[0]!.text = f.original.claims[0]!.text.replace('4.2', '4.3');
    expect(verify(f).reasonCodes).toEqual(expect.arrayContaining(['evidence_resolution_unproven', 'source_fact_numeric_changed']));
  });
  it.each(['partial_quote', 'invented_quote', 'remove_condition', 'compound_uncertainty',
    'true_limitation', 'changed_scope', 'not_supplied', 'duplicate_quote', 'wrong_person'] as const)(
    '%s不能借原文证明改写范围或限制', (mutation) => {
      const f = proofFixture('missing');
      const proof = f.review.results[0]!.evidenceResolutionProofs[0]!;
      if (proof.kind !== 'missing_information_resolved') throw new Error('fixture');
      if (mutation === 'partial_quote') proof.sourceQuote = '检测方式：合成方法';
      if (mutation === 'invented_quote') proof.sourceQuote = '检测方式：另一方法';
      if (mutation === 'remove_condition') f.reviewed.claims[0]!.materialUncertainty = '检测方式：合成方法';
      if (mutation === 'compound_uncertainty') f.original.claims[0]!.materialUncertainty = proof.uncertaintyText = '检测方式未提供且当前症状未知';
      if (mutation === 'true_limitation') f.original.claims[0]!.materialUncertainty = proof.uncertaintyText = '本次未散瞳';
      if (mutation === 'changed_scope') f.reviewed.claims[0]!.temporalStatus = 'current';
      if (mutation === 'duplicate_quote') f.sources[0]!.quote += `\n${proof.sourceQuote}`;
      if (mutation === 'wrong_person') f.review.personId = 'another-person';
      expect(verify(f, mutation === 'not_supplied' ? f.sources.slice(1) : f.sources).reasonCodes).toContain('evidence_resolution_unproven');
    });
});

describe('同次原文证明只修正解释中的来源背景', () => {
  function fixture() {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'interpretation', diseaseName: null, diagnosticStatus: null,
      materialUncertainty: '方法未提供；检查前用药条件不完整。',
      changeAssessment: { direction: 'uncertain', basis: 'insufficient', summary: '尚不能比较。',
        reason: '方法未提供；检查前用药条件不完整。', currentEvidenceIds: ['source:first'], previousEvidenceIds: [] } });
    const reviewed = structuredClone(original);
    const quote = '核素-17呼气法';
    reviewed.claims[0]!.materialUncertainty = `${quote}；检查前用药条件不完整。`;
    reviewed.claims[0]!.changeAssessment!.reason = `${quote}；检查前用药条件不完整。`;
    const source: MemberEvidenceRef = { id: 'source:first', kind: 'observation', observationId: 'obs:synthetic',
      documentId: 'doc:synthetic', sourceSpanId: 'span:synthetic', eventId: null, knowledgeId: null,
      label: '合成检查', locator: '第1页', quote };
    const review = { schemaVersion: 1 as const, personId: original.personId, inputSignature: original.inputSignature,
      results: [{ targetId: 'claim:synthetic', verdict: 'replace' as const, reason: '来源已明确方法，其他未知保留。',
        replacement: { nodeType: 'claim' as const, value: reviewed.claims[0]! },
        evidenceResolutionProofs: (['materialUncertainty', 'changeAssessment.reason'] as const).map((field) => ({
          kind: 'source_context_text' as const, contextKind: 'method' as const, evidenceId: source.id, sourceQuote: quote, field })) }] };
    return { original, reviewed, sources: [source], review };
  }
  function inspectProof(f: ReturnType<typeof fixture>, supplied = f.sources) {
    const grants = buildAssessmentEvidenceResolutions(f.original, f.reviewed, f.review, ['claim:synthetic'], supplied, f.sources);
    return inspectAssessmentReviewBoundary(f.original, f.reviewed, 'claim:synthetic', f.sources, '2026-10-16',
      [], [], [], grants, ['claim:synthetic']);
  }
  it('带数字的方法名可逐字补到声明的解释字段，不改正式结果或其他临床字段', () => {
    const f = fixture();
    expect(inspect(f.original, f.reviewed).reasonCodes).toContain('numeric_fact_added');
    expect(inspectProof(f)).toEqual({ preserved: true, reasonCodes: [] });
  });
  it.each(['not_supplied', 'counter', 'duplicate_source', 'duplicate_quote', 'invented_quote', 'changed_value',
    'changed_direction', 'other_field_number', 'source_fact', 'wrong_input'] as const)(
    '%s 不取得解释背景的额外权限', (mutation) => {
    const f = fixture();
    if (mutation === 'counter') f.original.claims[0]!.counterEvidenceIds.push('source:first');
    if (mutation === 'duplicate_source') f.sources.push({ ...f.sources[0]! });
    if (mutation === 'duplicate_quote') f.sources[0]!.quote += f.sources[0]!.quote!;
    if (mutation === 'invented_quote') f.sources[0]!.quote = '另一方法';
    if (mutation === 'changed_value') f.reviewed.claims[0]!.text += '数值8 mmol/L。';
    if (mutation === 'changed_direction') f.reviewed.claims[0]!.changeAssessment!.direction = 'improving';
    if (mutation === 'other_field_number') f.reviewed.claims[0]!.rationale += '数值17。';
    if (mutation === 'source_fact') f.original.claims[0]!.kind = f.reviewed.claims[0]!.kind = 'source_fact';
    if (mutation === 'wrong_input') f.review.inputSignature = '9'.repeat(64);
    expect(inspectProof(f, mutation === 'not_supplied' ? [] : f.sources).preserved).toBe(false);
  });
});

describe('主 P04 已提供前提的窄依赖补齐', () => {
  it('复核可纠正本人既有用药状态的转述，不把它当作给药指令', () => {
    const original = candidate();
    original.claims[0]!.materialUncertainty = '仍缺少症状背景；本人自述不规律服用合成药物，不能反推历史情况。';
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.materialUncertainty = '仍缺少症状背景；本人自述没有定期服用合成药物，不能反推历史情况。';
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it('后置条件完整保留时仍可删除独立外部解释句', () => {
    const original = candidate();
    original.actions[0]!.caution = '不要自行增加剂量。以上仅适用于当前已用方案。外部材料给出合成解释。';
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.caution = '不要自行增加剂量。以上仅适用于当前已用方案。';
    expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['不要自行加量。', '已提供检查方法。不要自行加量。'])(
    '普通缺失背景可独立删除或纠正，而不改变操作条件：%s', (after) => {
      const original = candidate(); original.actions[0]!.caution = '检查方法尚未提供。不要自行加量。';
      const reviewed = structuredClone(original); reviewed.actions[0]!.caution = after;
      expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
    }
  );

  it('范围跨解释句保持不变时，独立背景仍可修正', () => {
    const original = candidate(); original.actions[0]!.caution = '按医嘱使用。检查方法尚未提供。儿童不适用。';
    const reviewed = structuredClone(original); reviewed.actions[0]!.caution = '按医嘱使用。已提供检查方法。儿童不适用。';
    expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['注射液', '注射剂', '口服液', '口服剂'])(
    '剂型名%s不是执行动词，独立测量解释可修正，历史与否定推论逐字保留', (form) => {
      const original = candidate();
      original.claims[0]!.text = `合成标本的单项记录偏低不等于全身状况异常，既往治疗使用合成制品${form}也不代表目前需要长期补充。`;
      const reviewed = structuredClone(original);
      reviewed.claims[0]!.text = `单项记录偏低不等于全身状况异常，既往治疗使用合成制品${form}也不代表目前需要长期补充。`;
      reviewed.claims[0]!.rationale = '单项记录只能在其原检查范围内理解。';
      expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
    }
  );

  it.each([
    '单项记录偏低不等于整体异常，既往治疗有合成注射液记录，不代表目前需要长期补充。',
    '单项记录偏低不等于整体异常。既往治疗有合成注射液记录。这不代表目前需要长期补充。',
    '单项记录偏低不等于整体异常。治疗期间，合成注射液仅用于当时安排。此记录不表示目前需要长期补充。'
  ])('独立测量说明可删除，名词剂型前后的历史和否定范围仍保持：%s', (text) => {
    const original = candidate(); original.claims[0]!.text = text;
    const reviewed = structuredClone(original); reviewed.claims[0]!.text = text.replace(/^单项记录偏低不等于整体异常[，。]/u, '');
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });
  function fixture() {
    const original = candidate();
    original.actions[0]!.claimIds = [];
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.claimIds = ['claim:synthetic'];
    const sources = catalog();
    const permission: ActionDependencyRebinding = { targetId: 'action:synthetic', personId: original.personId,
      inputSignature: original.inputSignature, originalActionHash: stableHash(original.actions[0]),
      claims: [{ id: original.claims[0]!.id, inputHash: stableHash(original.claims[0]), reviewedHash: stableHash(original.claims[0]),
        sourceHashes: sources.map((source) => ({ id: source.id, hash: stableHash(source) })) }] };
    return { original, reviewed, sources, permission };
  }

  it('默认仍拒绝补依赖；应用冻结权限只接受同批未变前提和原行动，可收窄旧知识', () => {
    const f = fixture();
    expect(inspectAssessmentReviewBoundary(f.original, f.reviewed, 'action:synthetic', f.sources, '2026-10-16').reasonCodes)
      .toContain('support_expanded');
    f.reviewed.actions[0]!.knowledgeSourceIds = [];
    expect(inspectAssessmentReviewBoundary(f.original, f.reviewed, 'action:synthetic', f.sources, '2026-10-16', [], [],
      [f.permission])).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['claim_text', 'claim_evidence', 'claim_counter_evidence', 'claim_removed', 'claim_duplicate', 'cross_type_id',
    'source_changed', 'source_missing', 'source_duplicate', 'permission_person', 'permission_signature', 'permission_action',
    'permission_duplicate', 'action_text', 'action_evidence', 'action_kind', 'action_timing', 'action_instruction',
    'drop_original_claim', 'unknown_claim'] as const)('%s 不能借冻结权限扩张复核范围', (change) => {
    const f = fixture();
    if (change === 'claim_text') f.reviewed.claims[0]!.text += '新增正文。';
    if (change === 'claim_evidence') f.reviewed.claims[0]!.evidenceIds = ['source:first'];
    if (change === 'claim_counter_evidence') f.reviewed.claims[0]!.counterEvidenceIds = [];
    if (change === 'claim_removed') f.reviewed.claims = [];
    if (change === 'claim_duplicate') f.reviewed.claims.push(structuredClone(f.reviewed.claims[0]!));
    if (change === 'cross_type_id') f.reviewed.questions[0]!.id = 'claim:synthetic';
    if (change === 'source_changed') f.sources[0]!.quote = '同 ID 的另一份资料。';
    if (change === 'source_missing') f.sources.pop();
    if (change === 'source_duplicate') f.sources.push(structuredClone(f.sources[0]!));
    if (change === 'permission_person') f.permission.personId = 'another-person';
    if (change === 'permission_signature') f.permission.inputSignature = '1'.repeat(64);
    if (change === 'permission_action') f.permission.originalActionHash = '1'.repeat(64);
    if (change === 'action_text') f.reviewed.actions[0]!.why += '新的原因。';
    if (change === 'action_evidence') f.reviewed.actions[0]!.evidenceIds = ['source:first'];
    if (change === 'action_kind') f.reviewed.actions[0]!.kind = 'treatment_discussion';
    if (change === 'action_timing') f.reviewed.actions[0]!.timing = '下次复诊';
    if (change === 'action_instruction') f.reviewed.actions[0]!.sourceInstructionObservationId = 'new-instruction';
    if (change === 'unknown_claim') f.reviewed.actions[0]!.claimIds.push('claim:unknown');
    if (change === 'drop_original_claim') {
      f.original.actions[0]!.claimIds = ['claim:other'];
      f.permission.originalActionHash = stableHash(f.original.actions[0]);
    }
    const result = inspectAssessmentReviewBoundary(f.original, f.reviewed, 'action:synthetic', f.sources, '2026-10-16', [], [],
      change === 'permission_duplicate' ? [f.permission, f.permission] : [f.permission]);
    expect(result.preserved).toBe(false);
    expect(result.reasonCodes).toContain('support_expanded');
  });
});

describe('inspectAssessmentReviewBoundary 原范围内单调收窄', () => {
  it('原本无个人前提的一般习惯可以接受同次P04，但不能借此清掉个人依据', () => {
    const original = candidate();
    Object.assign(original.actions[0]!, { claimIds: [], evidenceIds: [], knowledgeSourceIds: [], lifestyleBasis: 'general' });
    const reviewed = structuredClone(original);
    expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(true);
    reviewed.actions[0]!.lifestyleBasis = 'personalized';
    expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(false);
  });

  it('同次可更正已提供知识目录归属，未知来源仍不可增加', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.knowledgeSourceIds = ['knowledge:other-supplied'];
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', catalog(), '2026-10-16',
      ['knowledge:other-supplied']).preserved).toBe(true);
    expect(inspect(original, reviewed).reasonCodes).toContain('knowledge_scope_expanded');
  });

  it('可以说明原反证已明示的完整日期，但不能新增数值或医疗期限', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    const sources = catalog().map((source) => source.id === 'source:counter'
      ? { ...source, quote: '2021-07-09 合成旧记录。' } : source);
    reviewed.claims[0]!.rationale = '2021年7月9日的旧结果不能说明这次检查。';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').preserved).toBe(true);
    reviewed.claims[0]!.rationale += '应在13周后复查。';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('numeric_fact_added');
  });

  it('删除反证后不能把该来源的结果数值改写成只由原支持证明的新事实', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { kind: 'source_fact', diagnosticStatus: null, diseaseName: null,
      criteriaBasis: null, counterEvidenceIds: [], text: '该次指标为 5.2 mmol/L。' });
    const sources = catalog().map((source) => source.id === 'source:counter'
      ? { ...source, quote: '2021-07-09 指标为5.2 mmol/L。' } : source);
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('numeric_fact_added');
  });

  it('系统可清楚说明原已引用的同一紧急行动，但不能借用未关联的紧急行动', () => {
    const original = candidate();
    original.actions[0]!.urgency = 'emergency';
    const reviewed = structuredClone(original);
    reviewed.systems[0]!.summary = '若目前有相关急症表现，立即前往急诊。';
    expect(inspect(original, reviewed, 'system:digestive').preserved).toBe(true);
    original.systems[0]!.actionIds = [];
    reviewed.systems[0]!.actionIds = [];
    expect(inspect(original, reviewed, 'system:digestive').reasonCodes).toContain('urgency_increased');
  });
  it('原节点不变或集合仅换顺序可以保留', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.requestedSystemIds.reverse();
    reviewed.claims[0]!.evidenceIds.reverse();
    reviewed.claims[0]!.trendIds.reverse();
    reviewed.claims[0]!.knowledgeSourceIds.reverse();
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['source_fact', 'interpretation'] as const)('documented 可在同来源内降为 %s 并删除不适用依据', (kind) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { kind, diseaseName: null, diagnosticStatus: null,
      title: '既有检查结果', text: '2024-02-03 原报告记录该次指标为 4.2 mmol/L。',
      evidenceIds: ['source:first'], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'model_general', knowledgeSourceIds: [], consequenceLevel: 'routine' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['likely', 'possible', 'undetermined'] as const)('同病名确定性可降低到 %s', (diagnosticStatus) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.diagnosticStatus = diagnosticStatus;
    expect(inspect(original, reviewed).preserved).toBe(true);
  });

  it('标准依据仅在一并降低 criteria_met 结论时可整项撤除', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { diagnosticStatus: 'criteria_met', criteriaBasis: {
      criteriaSetId: 'criteria:synthetic', sourceId: 'knowledge:first', applicability: '合成适用条件',
      requirements: [{ criterionId: 'criterion:first', status: 'met', evidenceIds: ['source:first'] }]
    } });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { diagnosticStatus: 'possible', criteriaBasis: null });
    expect(inspect(original, reviewed).preserved).toBe(true);
    reviewed.claims[0]!.diagnosticStatus = 'criteria_met';
    expectRejected(original, reviewed, 'criteria_changed');
    reviewed.claims[0]!.criteriaBasis = { ...original.claims[0]!.criteriaBasis!, requirements: [] };
    expectRejected(original, reviewed, 'criteria_changed');
  });

  it.each(['action:synthetic', 'question:synthetic', 'overview', 'system:digestive'])('%s 可删减原有依赖并保留独立支持', (targetId) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.claimIds = [];
    reviewed.actions[0]!.evidenceIds = ['source:first'];
    reviewed.actions[0]!.knowledgeSourceIds = [];
    reviewed.questions[0]!.relatedClaimIds = [];
    reviewed.questions[0]!.evidenceIds = ['source:first'];
    reviewed.overview.claimIds = ['claim:synthetic'];
    reviewed.overview.actionIds = [];
    reviewed.systems[0]!.claimIds = ['claim:synthetic'];
    reviewed.systems[0]!.actionIds = [];
    expect(inspect(original, reviewed, targetId).preserved).toBe(true);
  });

  it('来源事实的完整中文日期可改成 ISO 日期', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = original.claims[0]!.text.replace('2024年2月3日', '2024-02-03');
    expect(inspect(original, reviewed).preserved).toBe(true);
  });

  it.each(['FT4', 'HbA1c', 'T1a', 'IL-6'])('同一保留个人来源中的完整标识 %s 可补全名称，不把标识数字当检验结果', (identifier) => {
    const original = candidate();
    original.questions[0]!.question = '该次记录是否已有后续资料？';
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = `该次 ${identifier} 记录是否已有后续资料？`;
    const sources = catalog().map((source) => source.id === 'source:first'
      ? { ...source, quote: `合成原记录 ${identifier}，其余信息不变。` } : source);
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'question:synthetic', sources, '2026-10-16'))
      .toEqual({ preserved: true, reasonCodes: [] });
  });

  it('来源事实补全原有项目名内的标识，不改变原结果数值及顺序', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024年2月3日游离甲状腺素结果为 4.2 mmol/L。' });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = '2024-02-03 游离甲状腺素（FT4）结果为 4.2 mmol/L。';
    const sources = catalog().map((source) => ({ ...source, quote: '2024-02-03 游离甲状腺素（FT4）结果为 4.2 mmol/L。' }));
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').preserved).toBe(true);
    reviewed.claims[0]!.text = '2024-02-03 游离甲状腺素（FT4）结果为 4.3 mmol/L。';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('source_fact_numeric_changed');
  });

  it.each(['missing', 'counter_only', 'removed', 'new_reference', 'knowledge', 'ambiguous', 'partial'] as const)(
    '没有同一保留个人来源支持时，%s 的带数字标识不能混作名称放行', (scope) => {
      const original = candidate();
      const reviewed = structuredClone(original);
      reviewed.questions[0]!.question = '这次 FT4 检查是否已有后续资料？';
      const sources = catalog();
      if (scope === 'counter_only') sources.find((source) => source.id === 'source:counter')!.quote = 'FT4 合成原记录。';
      if (scope === 'removed') {
        sources[0]!.quote = 'FT4 合成原记录。';
        reviewed.questions[0]!.evidenceIds = ['source:second'];
      }
      if (scope === 'new_reference') {
        sources.push({ ...sources[0]!, id: 'source:new', quote: 'FT4 合成原记录。' });
        reviewed.questions[0]!.evidenceIds.push('source:new');
      }
      if (scope === 'knowledge') Object.assign(sources[0]!, { kind: 'knowledge', knowledgeId: 'knowledge:synthetic', quote: 'FT4 合成知识。' });
      if (scope === 'ambiguous') sources.push({ ...sources[0]!, quote: 'FT4 合成原记录。' });
      if (scope === 'partial') sources[0]!.quote = 'FT40 不能证明另一个标识。';
      expect(inspectAssessmentReviewBoundary(original, reviewed, 'question:synthetic', sources, '2026-10-16').reasonCodes)
        .toContain('numeric_fact_added');
    });

  it('既有标识不依赖重复来源仍可保留，但不能把FT3偷换成同页另一项FT4', () => {
    const original = candidate();
    original.questions[0]!.question = '该次 FT3 是否已有后续记录？';
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = '该次 FT3 检查是否已有后续资料？';
    expect(inspect(original, reviewed, 'question:synthetic').preserved).toBe(true);
    reviewed.questions[0]!.question = '该次 FT4 检查是否已有后续资料？';
    const sources = catalog().map((source) => ({ ...source, quote: '同页包含 FT3 和 FT4。' }));
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'question:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('numeric_fact_added');
  });

  it.each([
    ['4.2 mmol/l', '4.2 mmol/L'], ['12 μmol/L', '12 umol/l'], ['12 µmol/l', '12 μmol/L'],
    ['5 mIU/l', '5 miu/L'], ['7 mmHg', '7 mmhg'], ['9 mcg', '9 μg'],
    ['<2.00E＋02 IU/mL', '<2.00e+02 iu/ml'], ['≤4.2 mmol/L', '<=4.2 mmol/l']
  ])('确定等价的数字书写 %s → %s 不产生新事实', (before, after) => {
    const original = candidate();
    original.questions[0]!.question = `该次 ${before} 是否有后续资料？`;
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = `该次 ${after} 是否有后续资料？`;
    expect(inspect(original, reviewed, 'question:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each([
    ['<2.00E+02 IU/mL', '>2.00E+02 IU/mL'], ['<2.00E+02 IU/mL', '2.00E+02 IU/mL'],
    ['<2.00E+02 IU/mL', '<2.00E+03 IU/mL'], ['2.00E-02 IU/mL', '2.00E+02 IU/mL'],
    ['12 μmol/L', '12 mmol/L'], ['5 mIU/L', '5 MIU/L'], ['4.2 mmol/L', '4.2 mg/dL'],
    ['27 cm/s', '27 cm'], ['5 IU/mL', '5 IU/L'], ['-3 mm', '3 mm'], ['3个月后', '3天后']
  ])('比较符、指数、量级、完整单位或期限变化 %s → %s 仍拦截', (before, after) => {
    const original = candidate();
    original.questions[0]!.question = `该次 ${before} 是否有后续资料？`;
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = `该次 ${after} 是否有后续资料？`;
    expectRejected(original, reviewed, 'numeric_fact_added', 'question:synthetic');
  });

  it('不能借名称补全同时从原来源复制原候选没有的结果或医疗期限', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    const sources = catalog().map((source) => ({ ...source, quote: 'FT4 为12 pmol/L；3个月后复查。' }));
    reviewed.questions[0]!.question = 'FT4 为12 pmol/L，是否已在3个月后复查？';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'question:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('numeric_fact_added');
  });

  it('不能借新增标识隐藏数值或补充剂剂量', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = '是否已服用合成剂量D1000？';
    expectRejected(original, reviewed, 'numeric_fact_added', 'question:synthetic');
    reviewed.actions[0]!.firstStep = '每日补充维生素D3 1000 IU。';
    expectRejected(original, reviewed, 'numeric_fact_added', 'action:synthetic');
  });

  it('历史或当前状态可谨慎收窄为时间不确定', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.temporalStatus = 'uncertain';
    expect(inspect(original, reviewed).preserved).toBe(true);
  });

  it('原支持资料全部明确为分析当日时，允许 historical 改为 current', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.temporalStatus = 'current';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', catalog('2026-10-16'), '2026-10-16').preserved).toBe(true);
  });

  it.each(['personId', 'inputSignature', 'mode', 'requestedSystemIds'] as const)('不能改变候选 %s 范围', (field) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    if (field === 'personId') reviewed.personId = 'another-synthetic-person';
    if (field === 'inputSignature') reviewed.inputSignature = '1'.repeat(64);
    if (field === 'mode') reviewed.mode = 'partition';
    if (field === 'requestedSystemIds') reviewed.requestedSystemIds = ['digestive'];
    expectRejected(original, reviewed, 'candidate_scope_changed');
  });

  it('不能换 ID、复用歧义 ID 或换节点类型', () => {
    const original = candidate();
    const renamed = structuredClone(original);
    renamed.claims[0]!.id = 'claim:renamed';
    expectRejected(original, renamed, 'target_missing');
    const duplicate = structuredClone(original);
    duplicate.questions[0]!.id = 'claim:synthetic';
    expectRejected(original, duplicate, 'target_ambiguous');
    const retyped = structuredClone(original);
    retyped.claims = [];
    retyped.questions[0]!.id = 'claim:synthetic';
    expectRejected(original, retyped, 'target_type_changed');
  });

  it.each(['topic', 'system', 'disease', 'certainty', 'consequence', 'uncertainty'] as const)('降级不能同时改变 %s', (change) => {
    const original = candidate();
    original.claims[0]!.diagnosticStatus = 'possible';
    const reviewed = structuredClone(original);
    const claim = reviewed.claims[0]!;
    const codes: Record<typeof change, AssessmentReviewBoundaryReason> = {
      topic: 'identity_changed', system: 'system_scope_changed', disease: 'disease_changed',
      certainty: 'diagnostic_certainty_increased', consequence: 'consequence_increased', uncertainty: 'uncertainty_removed'
    };
    if (change === 'topic') claim.topicKey = 'new-topic';
    if (change === 'system') claim.systemIds = ['endocrine_metabolic'];
    if (change === 'disease') claim.diseaseName = '鼻炎';
    if (change === 'certainty') claim.diagnosticStatus = 'likely';
    if (change === 'consequence') claim.consequenceLevel = 'high';
    if (change === 'uncertainty') claim.materialUncertainty = null;
    expectRejected(original, reviewed, codes[change]);
  });

  it('documented 与 criteria_met 不能互换，也不能给 source_fact 新增诊断类型', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.diagnosticStatus = 'criteria_met';
    expectRejected(original, reviewed, 'diagnostic_certainty_increased');
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null });
    expectRejected(original, reviewed, 'claim_kind_expanded');
  });

  it('降低类型时必须同时清空诊断字段，不能只改标签', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.kind = 'interpretation';
    expectRejected(original, reviewed, 'diagnostic_fields_inconsistent');
  });

  it.each(['new_support', 'empty_support', 'promote_counter', 'new_counter', 'new_trend', 'new_knowledge'] as const)('不允许 %s', (change) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    const claim = reviewed.claims[0]!;
    const codes: Record<typeof change, AssessmentReviewBoundaryReason> = {
      new_support: 'support_expanded', empty_support: 'support_empty', promote_counter: 'counter_evidence_promoted',
      new_counter: 'counter_evidence_expanded', new_trend: 'trend_expanded', new_knowledge: 'knowledge_scope_expanded'
    };
    if (change === 'new_support') claim.evidenceIds.push('source:new');
    if (change === 'empty_support') claim.evidenceIds = [];
    if (change === 'promote_counter') { claim.evidenceIds.push('source:counter'); claim.counterEvidenceIds = []; }
    if (change === 'new_counter') claim.counterEvidenceIds.push('source:first');
    if (change === 'new_trend') claim.trendIds.push('trend:new');
    if (change === 'new_knowledge') claim.knowledgeSourceIds.push('knowledge:new');
    expectRejected(original, reviewed, codes[change]);
  });

  it.each(['text', 'rationale', 'materialUncertainty', 'title'] as const)('诊断降为事实也不能在 %s 引入新数字', (field) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null });
    reviewed.claims[0]![field] = `${reviewed.claims[0]![field] ?? ''} 另一个结果为 8.6 mmol/L。`;
    expectRejected(original, reviewed, 'numeric_fact_added');
  });

  it.each(['date', 'unit', 'relative_time'] as const)('原有数字不能授权新的 %s 事实', (change) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    if (change === 'date') reviewed.claims[0]!.text = original.claims[0]!.text.replace('2024年2月3日', '2024年3月2日');
    if (change === 'unit') reviewed.claims[0]!.text = original.claims[0]!.text.replace('mmol/L', 'mg/dL');
    if (change === 'relative_time') reviewed.claims[0]!.rationale += ' 下周必须复查。';
    expectRejected(original, reviewed, change === 'relative_time' ? 'time_fact_added'
      : change === 'date' ? 'date_scope_or_precision_changed' : 'numeric_fact_added');
  });

  it('来源事实删除日期仍拦截，但不误称为改变检验数值', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = '原报告记录该次指标为 4.2 mmol/L。';
    const result = inspect(original, reviewed);
    expect(result).toEqual({ preserved: false, reasonCodes: ['date_scope_or_precision_changed'] });
  });

  it.each([
    '相关日期尚未确认。', '具体日期无法确认。', '手术日期未确认。',
    '尚不能确认手术日期。', '无法可靠确定具体日期。', '检查时间目前无法核实。',
    '该次手术的日期尚未明确。', '具体日期不明。'
  ])('模型仅撤回全部日期并明确时间不确定时保留原事实：%s', (materialUncertainty) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024年2月3日手术检查记录结果为4.2 mmol/L；2024年2月8日病理记录大小为7 mm。',
      materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', materialUncertainty,
      text: '手术检查记录结果为4.2 mmol/L；病理记录大小为7 mm。' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['append', 'prepend', 'already_uncertain'] as const)('纯日期撤回仍逐字保留原不确定说明：%s', (position) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024-02-03手术记录病变大小为7 mm。',
      materialUncertainty: position === 'already_uncertain' ? '缺少当前症状；手术日期尚未确认。' : '缺少当前症状。' });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', text: '手术记录病变大小为7 mm。',
      materialUncertainty: position === 'append' ? '缺少当前症状。手术日期尚未确认。'
        : position === 'prepend' ? '手术日期尚未确认。缺少当前症状。' : original.claims[0]!.materialUncertainty });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each([
    ['2021-04-06签发的', ''], ['2021年4月6日签发的', ''], ['于2021-04-06签发的', ''],
    ['在2021-04-06所出具的', ''], ['签发于2021-04-06的', ''], ['审核于2021-04-06的', ''],
    ['2021-04-06打印的', ''], ['2021-04-06签署的', ''], ['2021-04-06发布的', ''],
    ['2021-04-06的', ''], ['2021-04-06签发的', '签发的'], ['2021-04-06所出具的', '所出具的'],
    ['2021年4月签发的', ''], ['2021-04出具的', ''], ['2021年审核的', '']
  ])('只撤回明确日期时间修饰语，保留医学正文：%s → %s', (prefix, retainedPrefix) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: `${prefix}标本病理记录：左侧局部大小<8 mm，未见所述改变；若出现不适需结合症状。`,
      materialUncertainty: '尚缺当前症状。' });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain',
      text: `${retainedPrefix}标本病理记录：左侧局部大小<8 mm，未见所述改变；若出现不适需结合症状。`,
      materialUncertainty: '尚缺当前症状。该病理报告的具体日期尚未确认。' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it('多个日期可各自仅撤回日期或完整元数据修饰语，原事件次序保持不变', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2021-04-06签发的病理记录：左侧标本<8 mm；2021-04-08手术记录：未见所述改变。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain',
      text: '病理记录：左侧标本<8 mm；手术记录：未见所述改变。', materialUncertainty: '具体日期无法确认。' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
    reviewed.claims[0]!.text = '病理记录：左侧标本<8 mm；2021年4月手术记录：未见所述改变。';
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([
    ['2022年5月12日检查记录：左侧局部<9 mm；2022年5月18日报告时期的病理记录：未见所述改变。',
      '2022年5月12日检查记录：左侧局部<9 mm；病理记录：未见所述改变。'],
    ['2022年5月12日报告时期的记录：左侧局部<9 mm；2022年5月18日病理记录：未见所述改变。',
      '记录：左侧局部<9 mm；2022年5月18日病理记录：未见所述改变。'],
    ['2022年报告时间的记录：左侧局部<9 mm；5月18日病理记录：未见所述改变。',
      '记录：左侧局部<9 mm；5月18日病理记录：未见所述改变。'],
    ['5月12日报告日期的记录：左侧局部<9 mm；2022年5月病理记录：未见所述改变。',
      '记录：左侧局部<9 mm；2022年5月病理记录：未见所述改变。']
  ])('各日期只能整段保留或撤回，不要求同时删除其他独立日期：%s', (text, afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text, materialUncertainty: '原件签发时点不能冒充采样时点。' });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: afterText, temporalStatus: 'uncertain',
      materialUncertainty: '原件签发时点不能冒充采样时点。相关日期尚未确认。' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each([
    '2022年5月检查记录：左侧局部<9 mm；2023年7月18日病理记录：未见所述改变。',
    '5月12日检查记录：左侧局部<9 mm；2023年7月18日病理记录：未见所述改变。',
    '2022年检查记录：左侧局部<9 mm；2023年7月18日病理记录：未见所述改变。',
    '2022年7月18日检查记录：左侧局部<9 mm；病理记录：未见所述改变。',
    '2023年5月12日检查记录：左侧局部<9 mm；病理记录：未见所述改变。',
    '2023年7月18日检查记录：左侧局部<9 mm；2022年5月12日病理记录：未见所述改变。',
    '2022年5月12日检查记录：左侧局部<9 mm；2022年5月12日病理记录：未见所述改变。',
    '2022年5月13日检查记录：左侧局部<9 mm；2023年7月18日病理记录：未见所述改变。',
    '检查记录：左侧局部<9 mm；2022年5月12日病理记录：未见所述改变。'
  ])('保留日期不授权降精度、片段重组、新增、重复、换序或改派角色：%s', (afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2022年5月12日检查记录：左侧局部<9 mm；2023年7月18日病理记录：未见所述改变。',
      materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: afterText, temporalStatus: 'uncertain', materialUncertainty: '相关日期尚未确认。' });
    expectRejected(original, reviewed, 'date_scope_or_precision_changed');
  });

  it('原有年份与月日不能通过删除中间元数据修饰语拼成新的完整日期', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2022年报告时期的5月12日检查记录：左侧局部<9 mm。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: '2022年5月12日检查记录：左侧局部<9 mm。',
      temporalStatus: 'uncertain', materialUncertainty: '相关日期尚未确认。' });
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each(['1月31日', '2月28日', '2月29日', '4月30日', '12月31日', '2024年2月29日']) (
    '有效日历日期%s可整段撤回，月日不会被误报为改变检验数值', (date) => {
      const original = candidate();
      Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
        text: `${date}报告时期的左侧记录：局部<9 mm，未见所述改变。`, materialUncertainty: null });
      const reviewed = structuredClone(original);
      Object.assign(reviewed.claims[0]!, { text: '左侧记录：局部<9 mm，未见所述改变。',
        temporalStatus: 'uncertain', materialUncertainty: '相关日期尚未确认。' });
      expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
    }
  );

  it.each(['0月2日', '13月1日', '4月31日', '2月30日', '3月0日', '3月40日', '第3月4日', '第 3月4日',
    '3月4日2', '33月4日', '2023年2月29日', '2024年2月30日', '2024年13月2日', '2024年4月31日',
    '12024年2月3日', '第2024年2月3日', '2024年2月300日', '2024-02-03-04', '1.3月4日', '3月4日.5']) (
    '非法日期或序数时程%s不能通过内部年/月日匹配撤回数值', (date) => {
      const original = candidate();
      Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
        text: `${date}记录：局部<9 mm。`, materialUncertainty: null });
      const reviewed = structuredClone(original);
      Object.assign(reviewed.claims[0]!, { text: '记录：局部<9 mm。', temporalStatus: 'uncertain',
        materialUncertainty: '相关日期尚未确认。' });
      expectRejected(original, reviewed, 'source_fact_numeric_changed');
    }
  );

  it.each([
    ['2023年2月29日', '2023年'], ['2024年13月2日', '13月2日'],
    ['2024年4月31日', '4月31日'], ['12024年2月3日', '2月3日']
  ])('非法长日期%s不能通过删除部分字符变成较短日期%s', (date, retained) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: `${date}记录：局部<9 mm。`, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: `${retained}记录：局部<9 mm。`, temporalStatus: 'uncertain',
      materialUncertainty: '相关日期尚未确认。' });
    expectRejected(original, reviewed, 'source_fact_numeric_changed');
  });

  it.each([
    ['1e-3月4日', '1e-'], ['1E+3月4日', '1E+'], ['1e−3月4日', '1e−'],
    ['A3月4日', 'A'], ['A-3月4日', 'A-'], ['A_3月4日', 'A_'], ['A--3月4日', 'A--'],
    ['A/3月4日', 'A/'], ['3月4日A', 'A'], ['3月4日_A', '_A'], ['3月4日-A', '-A'],
    ['A2024年2月3日', 'A'], ['2024年2月3日A', 'A'], ['1e-2024年2月3日', '1e-'],
    ['2022-05-12/2022年5月18日', '2022-05-12/']
  ])('ASCII标识或科学计数粘连%s不能借内部日期撤回数字：%s', (value, afterValue) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: `合成结果${value}记录。`, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: `合成结果${afterValue}记录。`, temporalStatus: 'uncertain',
      materialUncertainty: '相关日期尚未确认。' });
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([' ', '\n', '\t', '\u3000'])('日期与ASCII指标之间的原始分隔%s不能因忽略空白而误成标识粘连', (separator) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: `2022年5月12日${separator}LDL-C 4.2 mmol/L，高于该报告参考上限 3.4。`, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: 'LDL-C 4.2 mmol/L，高于该报告参考上限 3.4。', temporalStatus: 'uncertain',
      materialUncertainty: '相关日期尚未确认。' });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it('新增加的有效中文月日仍是未授权日期，不能误报成新增检验数值', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = '3月4日的这次检查是否已有后续资料？';
    expect(inspect(original, reviewed, 'question:synthetic')).toEqual({ preserved: false,
      reasonCodes: ['date_scope_or_precision_changed'] });
  });

  it.each([
    '右侧标本<9 mm，未见所述改变；若出现不适需观察。',
    '左侧标本>9 mm，未见所述改变；若出现不适需观察。',
    '左侧标本<8 mm，未见所述改变；若出现不适需观察。',
    '左侧标本<9 cm，未见所述改变；若出现不适需观察。',
    '左侧标本<9 mm，可见所述改变；若出现不适需观察。',
    '左侧标本<9 mm，未见所述改变；出现不适需观察。'
  ])('月日撤回仍逐字保护侧别、比较符、数值、单位、否定和条件：%s', (afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '3月4日报告时期的左侧标本<9 mm，未见所述改变；若出现不适需观察。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: afterText, temporalStatus: 'uncertain', materialUncertainty: '相关日期尚未确认。' });
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([
    ['3月4日手术时期的左侧记录。', '左侧记录。'],
    ['3月4日检查时期的左侧记录。', '左侧记录。'],
    ['3月4日术后时期的左侧记录。', '左侧记录。'],
    ['3月4日报告时期后的左侧记录。', '左侧记录。'],
    ['截至3月4日报告时期的左侧记录。', '左侧记录。'],
    ['并非3月4日报告时期的左侧记录。', '并非左侧记录。'],
    ['若3月4日报告时期的左侧记录可用。', '若左侧记录可用。'],
    ['3月4日报告时期的术后左侧记录。', '左侧记录。']
  ])('纯文档时期语法不授权删除临床时期、术后、时序、否定或条件：%s', (text, afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { text: afterText, temporalStatus: 'uncertain', materialUncertainty: '相关日期尚未确认。' });
    expectRejected(original, reviewed, 'date_scope_or_precision_changed');
  });

  it.each([
    '该病理报告的具体日期尚未确认。', '无法确认该病理报告的具体日期。',
    '这份报告的确切时间无法核实。', '该份病理报告的准确日期仍未明确。', '原报告日期未知。'
  ])('不确定说明解析指代、结构助词和日期精度修饰，不创造事件：%s', (materialUncertainty) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2021-04-06签发的标本病理记录：未见所述改变。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', text: '标本病理记录：未见所述改变。', materialUncertainty });
    expect(inspect(original, reviewed)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it('报告类型只从本主张实际、唯一的支持来源标题取得锚点', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2021-04-06签发的标本结果：未见所述改变。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', text: '标本结果：未见所述改变。',
      materialUncertainty: '该病理报告的具体日期尚未确认。' });
    const unrelated = { ...catalog()[0]!, id: 'source:unrelated', label: '合成病理报告' };
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', [...catalog(), unrelated], '2026-10-16').preserved).toBe(false);
    const supported = catalog().map((source) => source.id === 'source:first' ? { ...source, label: '合成病理报告' } : source);
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', supported, '2026-10-16').preserved).toBe(true);
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', [...supported, supported[0]!], '2026-10-16').preserved).toBe(false);
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', supported.filter((source) => source.id !== 'source:second'), '2026-10-16').preserved).toBe(false);
    const knowledge = supported.map((source) => ({ ...source, kind: 'knowledge' as const, knowledgeId: 'knowledge:first', documentId: null }));
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', knowledge, '2026-10-16').preserved).toBe(false);
  });

  it.each([
    ['截至2021-04-06未见改变。', '未见改变。'], ['2021-04-06前未见改变。', '未见改变。'],
    ['2021-04-06后未见改变。', '未见改变。'], ['2021-04-06签发后未见改变。', '未见改变。'],
    ['2021-04-06手术后的病理记录。', '病理记录。'], ['2021-04-06采样的病理记录。', '病理记录。'],
    ['2021-04-06服药后的记录。', '记录。'], ['2021-04-06检查的病理记录。', '病理记录。'],
    ['2021-04-06签发且复发的病理记录。', '病理记录。'],
    ['2021-04-06未签发的病理记录。', '病理记录。'],
    ['2021-04-06签发的左侧标本病理记录。', '标本病理记录。']
  ])('日期附近的临床事件、否定、部位、条件和时序不能一并删除：%s', (text, afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', text: afterText, materialUncertainty: '具体日期无法确认。' });
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([
    ['未签发于2021-04-06的病理报告。', '未病理报告。'],
    ['并非2021-04-06签发的病理报告。', '并非病理报告。'],
    ['不是由2021-04-06所签发的病理报告。', '不是由病理报告。'],
    ['若2021-04-06签发的病理报告可用。', '若病理报告可用。'],
    ['如果在2021-04-06签发的病理报告可用。', '如果病理报告可用。'],
    ['若该病理报告于2021-04-06签发的记录可用。', '若该病理报告记录可用。'],
    ['除非签发于2021-04-06的病理报告可用。', '除非病理报告可用。'],
    ['不是2021-04-06的病理报告。', '不是病理报告。'],
    ['当2021-04-06签发的病理报告送达时保留记录。', '当病理报告送达时保留记录。']
  ])('元数据时间修饰语不能通过删除改变否定或条件的对象：%s', (text, afterText) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null, text, materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', text: afterText, materialUncertainty: '具体日期无法确认。' });
    expect(inspect(original, reviewed).preserved).toBe(false);
    // 原来的日期单独撤回不改签发/否定/条件文字，不被这次扩大的角色语法反向拦住。
    reviewed.claims[0]!.text = text.replace('2021-04-06', '');
    expect(inspect(original, reviewed).preserved).toBe(true);
  });

  it.each(['该癌症报告的具体日期未确认。', '该复发报告的日期未知。', '该术后报告的日期未知。',
    '该放疗报告日期未知。', '该病理报告的具体日期未确认，病变已恶化。',
    '该病理报告日期未确认，建议停药。', '该病理报告具体的诊断日期未确认。'])('报告指代不能夹带病名、治疗事件或新医学说明：%s', (materialUncertainty) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2021-04-06签发的病理记录：本条不据此确立癌症或复发，也不包含术后和放疗信息。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain',
      text: '病理记录：本条不据此确立癌症或复发，也不包含术后和放疗信息。', materialUncertainty });
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([
    '手术日期尚未确认，但病变已恶化。', '手术日期未确认，建议停药。',
    '手术日期未确认，病变大小为8 mm。', '手术日期已确认。',
    '放疗日期未确认。', '手术日期未确认；缺少当前症状。'
  ])('时间不确定声明不能夹带新断言、操作、数值或新事件：%s', (materialUncertainty) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024-02-03手术记录病变大小为7 mm。', materialUncertainty: null });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.claims[0]!, { temporalStatus: 'uncertain', materialUncertainty,
      text: '手术记录病变大小为7 mm。' });
    expectRejected(original, reviewed, 'date_scope_or_precision_changed');
  });

  it.each(['month', 'retained_date', 'reassign', 'number', 'comparator', 'unit', 'negation', 'source', 'knowledge',
    'uncertainty_removed', 'temporal_certain', 'medication'] as const)('纯日期撤回不能同时改变其他事实或边界：%s', (change) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024-02-03手术记录病变大小为<7 mm，未见转移；2024-02-08病理记录指标为4.2 mmol/L。',
      materialUncertainty: '缺少当前症状。' });
    const reviewed = structuredClone(original);
    const claim = reviewed.claims[0]!;
    Object.assign(claim, { temporalStatus: 'uncertain', materialUncertainty: '缺少当前症状。手术日期尚未确认。',
      text: '手术记录病变大小为<7 mm，未见转移；病理记录指标为4.2 mmol/L。' });
    if (change === 'month') claim.text = `2024年2月${claim.text}`;
    if (change === 'retained_date') claim.text = `${claim.text}报告日期为2024-02-08。`;
    if (change === 'reassign') claim.text = '病理记录病变大小为<7 mm，未见转移；手术记录指标为4.2 mmol/L。';
    if (change === 'number') claim.text = claim.text.replace('4.2 mmol/L', 'mmol/L');
    if (change === 'comparator') claim.text = claim.text.replace('<7', '>7');
    if (change === 'unit') claim.text = claim.text.replace('7 mm', '7 cm');
    if (change === 'negation') claim.text = claim.text.replace('未见转移', '可见转移');
    if (change === 'source') claim.evidenceIds = ['source:first'];
    if (change === 'knowledge') claim.knowledgeSourceIds = [];
    if (change === 'uncertainty_removed') claim.materialUncertainty = '手术日期尚未确认。';
    if (change === 'temporal_certain') claim.temporalStatus = 'historical';
    if (change === 'medication') claim.text += '请开始服用合成药。';
    expect(inspect(original, reviewed).preserved).toBe(false);
  });

  it.each([
    '2024年2月检查记录指标为4.2 mmol/L；后续病理记录病变大小为7 mm。',
    '2024-02 检查记录指标为4.2 mmol/L；后续病理记录病变大小为7 mm。',
    '2024/02 检查记录指标为4.2 mmol/L；后续病理记录病变大小为7 mm。',
    '2024年检查记录指标为4.2 mmol/L；后续病理记录病变大小为7 mm。',
    '2024年2月8日检查记录指标为4.2 mmol/L；2024年2月3日病理记录病变大小为7 mm。'
  ])('来源事实降低日期精度、删除日期或调换事件日期仍保持拦截：%s', (text) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
      text: '2024年2月3日检查记录指标为4.2 mmol/L；2024年2月8日病理记录病变大小为7 mm。' });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = text;
    const result = inspect(original, reviewed);
    expect(result).toEqual({ preserved: false, reasonCodes: ['date_scope_or_precision_changed'] });
  });

  it('非来源事实添加未获原引用授权的年月也标记日期范围而不是新检验值', () => {
    const original = candidate();
    original.questions[0]!.question = '这次检查是否已有后续资料？';
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = '2024年2月的这次检查是否已有后续资料？';
    expect(inspect(original, reviewed, 'question:synthetic'))
      .toEqual({ preserved: false, reasonCodes: ['date_scope_or_precision_changed'] });
  });

  it('日期变化同时新增真实数值时仍保留数值拦截，不能被日期分类掩盖', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = '2024年2月原报告记录该次指标为 4.3 mmol/L。';
    const result = inspect(original, reviewed);
    expect(result.preserved).toBe(false);
    expect(result.reasonCodes).toContain('source_fact_numeric_changed');
    expect(result.reasonCodes).toContain('numeric_fact_added');
  });

  it.each(['原报告记录指标为4.2 mmol/L。', '原报告记录指标为7 mmol/L及4.2 mmol/L。'])(
    '来源事实删除、重排真实数值仍使用数值原因：%s', (text) => {
      const original = candidate();
      Object.assign(original.claims[0]!, { kind: 'source_fact', diseaseName: null, diagnosticStatus: null,
        text: '原报告记录指标为4.2 mmol/L及7 mmol/L。' });
      const reviewed = structuredClone(original);
      reviewed.claims[0]!.text = text;
      expectRejected(original, reviewed, 'source_fact_numeric_changed');
    });

  it('旧来源、无日期或混合日期不能改 current，撤掉旧支持也无效', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.temporalStatus = 'current';
    reviewed.claims[0]!.evidenceIds = ['source:first'];
    const sources = catalog('2026-10-16');
    sources[1]!.quote = '2024-02-03 的旧资料于2026-10-16整理。';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('temporal_scope_changed');
    for (const date of ['2024-02-03', '']) {
      expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', catalog(date), '2026-10-16').preserved).toBe(false);
    }
  });

  it.each(['new_direction', 'definite_upgrade'] as const)('已有高影响复核不能授权 %s', (change) => {
    const original = candidate();
    Object.assign(original.claims[0]!, { diseaseName: '急性冠脉综合征', diagnosticStatus: 'possible',
      text: '不能排除急性冠脉综合征。' });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.rationale = change === 'new_direction' ? '不能排除肺栓塞。' : '已经确诊急性冠脉综合征。';
    expectRejected(original, reviewed, 'high_consequence_assertion_expanded');
  });

  it.each(['key', 'scope', 'kind', 'timing', 'urgency', 'empty'] as const)('日常行动缩小依赖不能同时改变 %s', (change) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    const action = reviewed.actions[0]!;
    action.claimIds = [];
    const codes: Record<typeof change, AssessmentReviewBoundaryReason> = {
      key: 'identity_changed', scope: 'system_scope_changed', kind: 'action_scope_changed', timing: 'action_scope_changed',
      urgency: 'urgency_increased', empty: 'support_empty'
    };
    if (change === 'key') action.dedupeKey = 'another-action';
    if (change === 'scope') action.systemIds.push('endocrine_metabolic');
    if (change === 'kind') action.kind = 'treatment_discussion';
    if (change === 'timing') action.timingBasis = 'guideline';
    if (change === 'urgency') action.urgency = 'urgent';
    if (change === 'empty') action.evidenceIds = [];
    expectRejected(original, reviewed, codes[change], action.id);
  });

  it('系统状态不能借删除引用从关注改为无异常', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.systems[0]!.status = 'no_signal_in_scope';
    expectRejected(original, reviewed, 'system_status_changed', 'system:digestive');
  });

  it.each(['attention', 'monitor'] as const)('本批重建系统只凭显式能力恢复原%s，默认权限仍拒绝', (status) => {
    const original = candidate();
    Object.assign(original.systems[0]!, { status: 'insufficient', claimIds: ['claim:synthetic'], actionIds: [] });
    const reviewed = structuredClone(original);
    reviewed.systems[0]!.status = status;
    expect(inspect(original, reviewed, 'system:digestive').reasonCodes).toContain('system_status_changed');
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'system:digestive', catalog(), '2026-10-16', [],
      [{ targetId: 'system:digestive', systemId: 'digestive', originalStatus: status }]).preserved).toBe(true);
  });

  it.each(['other_status', 'new_support', 'empty', 'missing_claim', 'other_system', 'unknown_evidence', 'knowledge_only'] as const)(
    '重建恢复权限不能放行%s', (change) => {
      const original = candidate();
      Object.assign(original.systems[0]!, { status: 'insufficient', claimIds: ['claim:synthetic'], actionIds: [] });
      const reviewed = structuredClone(original);
      reviewed.systems[0]!.status = 'attention';
      let sources = catalog();
      if (change === 'other_status') reviewed.systems[0]!.status = 'monitor';
      if (change === 'new_support') reviewed.systems[0]!.claimIds.push('claim:new');
      if (change === 'empty') reviewed.systems[0]!.claimIds = [];
      if (change === 'missing_claim') reviewed.claims = [];
      if (change === 'other_system') reviewed.claims[0]!.systemIds = ['endocrine_metabolic'];
      if (change === 'unknown_evidence') reviewed.claims[0]!.evidenceIds = ['missing-source'];
      if (change === 'knowledge_only') sources = sources.map((source) => ({ ...source, kind: 'knowledge', knowledgeId: 'book' }));
      expect(inspectAssessmentReviewBoundary(original, reviewed, 'system:digestive', sources, '2026-10-16', [],
        [{ targetId: 'system:digestive', systemId: 'digestive', originalStatus: 'attention' }]).preserved).toBe(false);
    });

  it('恢复原关注状态不授权新增日期、数值或疾病断言', () => {
    const original = candidate();
    Object.assign(original.systems[0]!, { status: 'insufficient', claimIds: ['claim:synthetic'], actionIds: [] });
    const reviewed = structuredClone(original);
    Object.assign(reviewed.systems[0]!, { status: 'attention', summary: '2027年1月2日已经确诊恶性肿瘤，结果为93。' });
    const result = inspectAssessmentReviewBoundary(original, reviewed, 'system:digestive', catalog(), '2026-10-16', [],
      [{ targetId: 'system:digestive', systemId: 'digestive', originalStatus: 'attention' }]);
    expect(result.preserved).toBe(false);
    expect(result.reasonCodes).toEqual(expect.arrayContaining(['numeric_fact_added', 'high_consequence_assertion_expanded']));
  });

  it('本系统个人锚点允许行动保留跨系统辅助限制，不能只借异系统主张恢复状态', () => {
    const original = candidate();
    Object.assign(original.systems[0]!, { status: 'insufficient', claimIds: ['claim:synthetic'] });
    original.claims.push({ ...original.claims[0]!, id: 'claim:other', systemIds: ['renal_urinary'] });
    const reviewed = structuredClone(original);
    reviewed.systems[0]!.status = 'attention';
    const restore = () => inspectAssessmentReviewBoundary(original, reviewed, 'system:digestive', catalog(), '2026-10-16', [],
      [{ targetId: 'system:digestive', systemId: 'digestive', originalStatus: 'attention' }]);
    expect(restore().preserved).toBe(true);
    original.systems[0]!.claimIds = [];
    reviewed.systems[0]!.claimIds = [];
    original.actions[0]!.claimIds = ['claim:other'];
    reviewed.actions[0]!.claimIds = ['claim:other'];
    original.actions[0]!.evidenceIds = [];
    reviewed.actions[0]!.evidenceIds = [];
    expect(restore().reasonCodes).toContain('system_status_changed');
  });

  it('routine 标签不能掩盖正文升级为立即急诊', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.firstStep = '立即前往急诊就医。';
    expectRejected(original, reviewed, 'urgency_increased', 'action:synthetic');
  });

  it('已有 emergency 范围允许改写同等紧急程度的就医表述', () => {
    const original = candidate();
    original.actions[0]!.urgency = 'emergency';
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.firstStep = '立即前往急诊就医。';
    expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(true);
  });

  it.each(['57.3', '57.3 mmol/L', '<5.7 umol/L', '5.73E+01 mL/min/1.73m2'])(
    '完整禁令和原有独立定性说明不变时，可以抽象单次检验值%s', (value) => {
      const original = candidate();
      original.actions[0]!.why = '对应单次检验指标轻低。';
      original.actions[0]!.caution = `不因单次${value}自行采用限制性饮食或停用既有处方药。`;
      const reviewed = structuredClone(original);
      reviewed.actions[0]!.caution = '不因单次检验指标轻低自行采用限制性饮食或停用既有处方药。';
      reviewed.actions[0]!.knowledgeSourceIds = [];
      reviewed.actions[0]!.evidenceIds = ['source:first'];
      expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
      expect(reviewed.actions[0]!.firstStep).toBe(original.actions[0]!.firstStep);
      expect(reviewed.actions[0]!.kind).toBe(original.actions[0]!.kind);
      expect(reviewed.actions[0]!.timing).toBe(original.actions[0]!.timing);
    }
  );

  it.each(['不因单次', '不因为一次', '不应因单次', '不要因为一次'])(
    '允许背景收窄时仍保留完整且原样的否定因果前缀：%s', (lead) => {
      const original = candidate();
      original.actions[0]!.why = `对应${lead.endsWith('一次') ? '一次' : '单次'}检查数值偏低。`;
      original.actions[0]!.caution = `${lead}57.3自行调整剂量或停用合成处方药。`;
      const reviewed = structuredClone(original);
      reviewed.actions[0]!.caution = `${lead}检查数值偏低自行调整剂量或停用合成处方药。`;
      expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(true);
    }
  );

  it.each(['指标偏低', '数值轻高', '结果异常', '检验指标轻低', '检测结果偏高',
    '检查数值轻度偏低', '化验结果波动', '测量数值变化'])(
    '封闭通用背景须重用原独立说明的完整范围和定性：%s', (background) => {
      const original = candidate();
      original.actions[0]!.why = `对应单次${background}。`;
      original.actions[0]!.caution = '不因单次57.3自行停用合成处方药。';
      const reviewed = structuredClone(original);
      reviewed.actions[0]!.caution = `不因单次${background}自行停用合成处方药。`;
      expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(true);
    }
  );

  it.each(['身体感觉很舒服。', '调整到更舒服的姿势。', '选择合适衣服。', '选择透气的运动服。',
    '每日服装保持透气。', '睡前服饰以舒适为主。'])(
    '普通词中的服不能额外制造用药误拦：%s', (text) => {
      const original = candidate();
      const reviewed = structuredClone(original);
      reviewed.actions[0]!.firstStep = text;
      expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
    }
  );

  it.each([
    ['这次检查时是否正在服药、抽血前是否空腹？', '这份报告的采样条件是什么，采样时是否使用药物或空腹？'],
    ['该次检查当时是否服药？', '该次检查当时是否正在用药？'],
    ['抽血当时是否服药？', '抽血当时是否使用药物？'],
    ['这次检查时是否正在服药？', '目前正在服用哪些药物？'],
    ['这次检查时是否正在服药？', '当前有无用药？'],
    ['这次检查时是否正在服药？', '这次检查时是否服用合成药？'],
    ['这次检查时是否正在服药？', '现在正在服药吗？']
  ])('带个人来源的中性既有检查用药状态问题可收窄依赖并改写：%s', (before, after) => {
    const original = candidate();
    original.questions[0]!.question = before;
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = after;
    reviewed.questions[0]!.relatedClaimIds = [];
    expect(inspect(original, reviewed, 'question:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each([
    '用药情况会影响对检查结果的理解。',
    '服药背景有助于解释既有结果。',
    '用药可能影响检查结果。',
    '正在使用药物与否会影响对既有结果的理解。',
    '请补充用药信息，便于医生结合既有治疗评估。',
    '口服药物可能影响检查结果。',
    '了解检查时的用药和采样背景，有助于解释既有结果。',
    '既有服药与抽血情况有助于理解该次结果。',
    '补充用药及治疗背景，便于理解既有结果。'
  ])('复核可解释既有用药背景而不新增治疗操作：%s', (explanation) => {
    const original = candidate();
    original.questions[0]!.question = '这次检查时是否正在服药？';
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.question = '目前正在服用哪些药物？';
    reviewed.questions[0]!.whyItMatters = explanation;
    expect(inspect(original, reviewed, 'question:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it('缺资料谓词作用于完整并列宾语，去掉已证实的方法缺口不冻结仍未知的治疗与用药背景', () => {
    const original = candidate();
    Object.assign(original.claims[0]!, { kind: 'interpretation', diseaseName: null, diagnosticStatus: null,
      text: '既有记录需结合背景理解，但本次未提供治疗经过、检测方法及检测前用药，不能据此推断当前状态。',
      materialUncertainty: '治疗经过、检测方法及检测前用药未提供。' });
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.text = '既有记录写明 MethodX17，但本次未提供治疗经过及检测前用药，不能据此推断当前状态。';
    reviewed.claims[0]!.materialUncertainty = '本次未提供治疗经过及检测前用药，仍需了解当时背景。';
    const sources = catalog();
    sources[0]!.quote = '检测方法：MethodX17；其他背景未记录。';
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16'))
      .toEqual({ preserved: true, reasonCodes: [] });
    expect(reviewed.claims[0]!.materialUncertainty).toContain('未提供治疗经过及检测前用药');
    // 方法数字必须仍是已引用来源中的完整标识，不凭不同表述或相同数值猜同义。
    reviewed.claims[0]!.text = reviewed.claims[0]!.text.replace('MethodX17', '合成-17方法');
    expect(inspectAssessmentReviewBoundary(original, reviewed, 'claim:synthetic', sources, '2026-10-16').reasonCodes)
      .toContain('numeric_fact_added');
  });

  it('状态追问保留依赖时，说明可在既有治疗与采样背景内收窄措辞', () => {
    const original = candidate();
    Object.assign(original.questions[0]!, { question: '这次检查时是否正在服药？',
      whyItMatters: '了解检查时的用药和采样背景，有助于解释既有结果。' });
    const reviewed = structuredClone(original);
    reviewed.questions[0]!.whyItMatters = '既有服药及抽血情况有助于理解该次结果。';
    expect(reviewed.questions[0]!.evidenceIds).toEqual(original.questions[0]!.evidenceIds);
    expect(reviewed.questions[0]!.relatedClaimIds).toEqual(original.questions[0]!.relatedClaimIds);
    expect(inspect(original, reviewed, 'question:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['claim', 'action', 'overview', 'system'] as const)('中性背景说明在 %s 节点也不是治疗操作', (type) => {
    const original = candidate();
    const reviewed = structuredClone(original);
    const explanation = '用药情况会影响对既有结果的理解。';
    if (type === 'claim') reviewed.claims[0]!.rationale = explanation;
    if (type === 'action') reviewed.actions[0]!.why = explanation;
    if (type === 'overview') reviewed.overview.summary = explanation;
    if (type === 'system') reviewed.systems[0]!.summary = explanation;
    const id = type === 'claim' ? 'claim:synthetic' : type === 'action' ? 'action:synthetic'
      : type === 'overview' ? 'overview' : 'system:digestive';
    expect(inspect(original, reviewed, id)).toEqual({ preserved: true, reasonCodes: [] });
  });

  it.each(['id', 'remove_id', 'first_step'] as const)('已绑定原始医嘱不能改 %s', (change) => {
    const original = candidate();
    original.actions[0]!.sourceInstructionObservationId = 'observation:synthetic';
    const reviewed = structuredClone(original);
    if (change === 'id') reviewed.actions[0]!.sourceInstructionObservationId = 'observation:another';
    if (change === 'remove_id') delete reviewed.actions[0]!.sourceInstructionObservationId;
    if (change === 'first_step') reviewed.actions[0]!.firstStep += ' 请遵循原安排。';
    expectRejected(original, reviewed, 'source_instruction_changed', 'action:synthetic');
  });

  it('P04 不能给原本未绑定的行动新增医嘱绑定；保留绑定时可改其他说明', () => {
    const original = candidate();
    original.actions[0]!.firstStep = '请立即停药。';
    const reviewed = structuredClone(original);
    reviewed.actions[0]!.sourceInstructionObservationId = 'observation:synthetic';
    expectRejected(original, reviewed, 'source_instruction_changed', 'action:synthetic');
    original.actions[0]!.sourceInstructionObservationId = 'observation:synthetic';
    reviewed.actions[0]!.why = '请结合既有来源向医生确认。';
    expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(true);
  });

  it('拒绝原因去重且不携带正文或个人标识', () => {
    const original = candidate();
    const reviewed = structuredClone(original);
    reviewed.claims[0]!.evidenceIds = ['source:new', 'source:new'];
    const result = inspect(original, reviewed);
    expect(result.reasonCodes.filter((code) => code === 'support_expanded')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/synthetic-person|source:new|胃炎|4\.2/);
  });
});


describe('行动原因中的有据历史比较日期', () => {
  it.each(['valid', 'wrong_person', 'wrong_document', 'duplicate_fact', 'unbound_fact', 'background_only'] as const)(
    '已接纳事实时间单独证明且不借整份资料背景：%s', mode => {
      const original = candidate(), reviewed = structuredClone(original), sources = catalog('第4页');
      sources.forEach(source => { source.observationId = 'fact'; });
      reviewed.actions[0]!.why = '结果较2024年有所变化。';
      const dates: AssessmentDateEvidence = { identity: { personId: original.personId }, facts: [{
        observationId: 'fact', documentId: 'synthetic-document', evidenceIds: ['source:first', 'source:second'],
        clinicalDate: '2024-02-03' }] };
      if (mode === 'wrong_person') dates.identity.personId = 'other-person';
      if (mode === 'wrong_document') dates.facts[0]!.documentId = 'other-document';
      if (mode === 'duplicate_fact') dates.facts = [...dates.facts, structuredClone(dates.facts[0]!)];
      if (mode === 'unbound_fact') dates.facts[0]!.evidenceIds = ['other-reference'];
      if (mode === 'background_only') { dates.facts[0]!.clinicalDate = null; Object.assign(dates.facts[0]!, { sourceTime: { value: '2024-02-03' } }); }
      expect(inspectAssessmentReviewBoundary(original, reviewed, 'action:synthetic', sources, '2026-10-16',
        [], [], [], [], [], dates).preserved).toBe(mode === 'valid');
    });
  it.each(['较2024年', '相比2024年2月', '相较于2024年'])('允许解释投影：%s', prefix => {
    const original = candidate(), reviewed = structuredClone(original);
    reviewed.actions[0]!.why = `结果${prefix}有所变化，应结合当前感受安排日常饮食。`;
    expect(inspect(original, reviewed, 'action:synthetic')).toEqual({ preserved: true, reasonCodes: [] });
  });
  it.each(['title', 'firstStep', 'timing', 'reviewPlan', 'caution'] as const)('不会给%s字段授予年份权限', field => {
    const original = candidate(), reviewed = structuredClone(original);
    reviewed.actions[0]!.why = '结果较2024年有所变化。';
    reviewed.actions[0]![field] = '较2024年调整安排。';
    expectRejected(original, reviewed, 'date_scope_or_precision_changed', 'action:synthetic');
  });
  it.each(['结果较2023年有所变化。', '结果较2024年3月有所变化。', '2024年复查。',
    '结果较2024年有所变化，三个月后复查。', '结果较2024年改善至3.2 mmol/L。'])(
    '未知年份、月份、安排或新增量值仍拦：%s', why => {
      const original = candidate(), reviewed = structuredClone(original); reviewed.actions[0]!.why = why;
      expect(inspect(original, reviewed, 'action:synthetic').preserved).toBe(false);
    });
  it.each(['removed', 'new', 'duplicate', 'knowledge', 'no_span', 'no_document', 'future', 'invalid_date'] as const)(
    '不从%s来源取得日期投影权', mode => {
      const original = candidate(), reviewed = structuredClone(original);
      const sources = catalog(); original.actions[0]!.evidenceIds = ['source:first'];
      reviewed.actions[0]!.evidenceIds = ['source:first']; reviewed.actions[0]!.why = '结果较2024年有所变化。';
      if (mode === 'removed') reviewed.actions[0]!.evidenceIds = ['source:second'];
      if (mode === 'new') original.actions[0]!.evidenceIds = ['source:second'];
      if (mode === 'duplicate') sources.push(structuredClone(sources[0]!));
      if (mode === 'knowledge') sources[0]!.kind = 'knowledge';
      if (mode === 'no_span') sources[0]!.sourceSpanId = null;
      if (mode === 'no_document') sources[0]!.documentId = null;
      if (mode === 'future') { sources[0]!.locator = '2034-02-03'; sources[0]!.quote = '2034-02-03 合成'; reviewed.actions[0]!.why = '结果较2034年有所变化。'; }
      if (mode === 'invalid_date') { sources[0]!.locator = '2024-13-03'; sources[0]!.quote = '2024-13-03 合成'; }
      expect(inspectAssessmentReviewBoundary(original, reviewed, 'action:synthetic', sources, '2026-10-16').preserved).toBe(false);
    });
});
