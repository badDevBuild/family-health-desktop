import { describe, expect, it } from 'vitest';
import { type MemberAssessmentSnapshotV3, type MemberEvidencePackageV3, type HealthClaim,
  type MemberAssessmentCandidateV3 } from '@contracts';
import { buildComparisonRequests, appendComparisonClaims, comparisonAdditionId,
  comparisonAdditionSchema, comparisonCompletionEvidence, comparisonCompletionWire, missingComparisonRequests } from './assessment-comparison-continuity.js';
import { AssessmentReviewAuditCollector } from './assessment-review-audit.js';
import { createMemberAnalysisTransport } from './member-analysis-package.js';
import { expandMemberEvidence } from './member-evidence-transport.js';
import { buildMemberSystemPartitions } from './member-assessment-partition.js';
import { stableHash } from '@core';

function fixture() {
  const pkg: MemberEvidencePackageV3 = { identity: { personId: 'synthetic-person', birthYear: null, genderContext: null, source: 'user_profile' },
    facts: ['current', 'previous'].map((id, i) => ({ observationId: `observation-${id}-synthetic-long`,
      originalName: '合成检查', modelStandardNameCandidate: null, rawValue: '合成结果', valueKind: 'text',
      qualifier: null, unit: null, referenceRange: null, clinicalDate: i ? '2025-01-02' : '2026-02-03',
      reportedAbnormalFlag: 'unknown', specimen: null, method: '合成方法', bodySite: '右侧', documentId: `doc-${id}`,
      systemIds: ['cardiovascular'], evidenceIds: [`evidence-${id}-synthetic-long`], sourceKind: 'report' })),
    evidenceCatalog: [], trends: [], personalContext: [], unresolvedScope: [], existingActions: [], knowledge: [], criteriaSets: [], partitionResults: [] };
  pkg.evidenceCatalog = pkg.facts.map((fact) => ({ id: fact.evidenceIds[0]!, kind: 'observation', observationId: fact.observationId,
    documentId: fact.documentId, sourceSpanId: `span-${fact.documentId}`, eventId: null, knowledgeId: null,
    label: '合成检查', locator: null, quote: '合成来源。' }));
  const claim: HealthClaim = { id: 'prior-claim', topicKey: 'synthetic-comparison', systemIds: ['cardiovascular'],
    kind: 'interpretation', text: '不能复用的旧解释正文。', diseaseName: null, diagnosticStatus: null,
    temporalStatus: 'current', evidenceIds: pkg.evidenceCatalog.map((ref) => ref.id), counterEvidenceIds: [], trendIds: [],
    knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null, rationale: '旧理由不能当证据。',
    materialUncertainty: null, consequenceLevel: 'routine', changeAssessment: { direction: 'uncertain', basis: 'insufficient',
      summary: '需要重新判断。', reason: '需核实条件。', currentEvidenceIds: [pkg.evidenceCatalog[0]!.id],
      previousEvidenceIds: [pkg.evidenceCatalog[1]!.id] } };
  const candidate: MemberAssessmentCandidateV3 = { schemaVersion: 3, personId: pkg.identity.personId, inputSignature: 'a'.repeat(64),
    mode: 'full', requestedSystemIds: ['cardiovascular'], overview: { id: 'overview', headline: '当前概况',
      summary: '其他正确解释。', claimIds: [], actionIds: [], limitations: [] },
    systems: [{ id: 'system:cardiovascular', systemId: 'cardiovascular', status: 'monitor', headline: '系统概况',
      summary: '其他正确解释。', claimIds: [], actionIds: [], limitations: [] }],
    claims: [], actions: [], questions: [], knowledgeSources: [] };
  const snapshot: MemberAssessmentSnapshotV3 = { ...candidate, id: 'old-snapshot', status: 'stale', generatedAt: '2026-02-04T00:00:00Z',
    claims: [claim], factRevision: 1, contextRevision: 0, reviewScopeSignature: 'b'.repeat(64), promptVersion: 'old', rulesVersion: 'old',
    modelId: 'synthetic-model', reasoningEffort: 'medium', validationMode: 'local_and_focused_review', reviewedTargetIds: [], heldTargetIds: [],
    limitations: [], evidenceCatalog: pkg.evidenceCatalog, processingPlan: { strategy: 'full', trigger: 'none', partitionCount: 0 },
    knowledgeVerifications: [] };
  return { pkg, claim, candidate, snapshot };
}

describe('比较主题接续只投影来源位置', () => {
  it('按确切主题绑定两期真实引用，只接纳完整且明确的变化判断', () => {
    const { pkg, candidate, snapshot } = fixture();
    const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    const wire = comparisonCompletionWire(candidate.personId, candidate.inputSignature, requests, pkg);
    const target = comparisonAdditionId(requests[0]!);
    const result = { title: '两次原检对照', text: '已有两次记录，检查条件仍待核实。', rationale: '以两次实际报告的内容为准。',
      materialUncertainty: '缺必要的检查条件。', consequenceLevel: 'routine', temporalStatus: 'current',
      changeAssessment: { direction: 'uncertain', basis: 'insufficient', summary: '当前不能判断方向。', reason: '两次检查条件尚未对齐。' } };
    const decoded = wire.decode({ byTarget: { [target]: result } });
    expect(decoded?.claims[0]?.changeAssessment).toEqual({ ...result.changeAssessment,
      currentEvidenceIds: pkg.facts[0]!.evidenceIds, previousEvidenceIds: pkg.facts[1]!.evidenceIds });
    expect(appendComparisonClaims(candidate, decoded!.claims, requests, pkg)?.claims).toEqual(decoded?.claims);
    expect(wire.decode({ byTarget: { wrong: result } })).toBeNull();
    expect(wire.decode({ byTarget: { [target]: { ...result, changeAssessment: undefined } } })).toBeNull();
    expect(wire.decode({ byTarget: { [target]: { ...result, evidenceIds: ['foreign'] } } })).toBeNull();
  });
  it('补比较保留两期原文、日期和条件，同份报告的其他结果也不进入补写包', () => {
    const { pkg, snapshot } = fixture();
    const [current, previous] = pkg.facts;
    current!.clinicalContext = { version: 1, status: 'complete', conditions: [{ sourceSpanId: 'condition', quote: '未散瞳' }] };
    current!.sourceTime = { scope: 'document', value: '2026-02-04', precision: 'day', basis: 'report', role: 'report_issued',
      evidence: [{ sourceSpanId: 'issued', quote: '报告日期：2026-02-04' }] };
    const source = pkg.evidenceCatalog[0]!;
    const context = [{ ...source, id: 'condition-source', observationId: null, kind: 'source_span' as const, sourceSpanId: 'condition', quote: '未散瞳' },
      { ...source, id: 'date-source', observationId: null, kind: 'source_span' as const, sourceSpanId: 'issued', quote: '报告日期：2026-02-04' }];
    pkg.evidenceCatalog.push(...context);
    const unrelated = { ...current!, observationId: 'unrelated', evidenceIds: ['unrelated-evidence'] };
    pkg.facts.push(unrelated);
    pkg.evidenceCatalog.push({ ...source, id: 'unrelated-evidence', observationId: unrelated.observationId, quote: '无关检查结果' });
    const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    const scoped = comparisonCompletionEvidence(pkg, requests);
    expect(scoped.facts).toEqual([current, previous]);
    expect(scoped.evidenceCatalog).toEqual(pkg.evidenceCatalog.slice(0, -1));
    expect(pkg.facts).toHaveLength(3);
  });
  it('从已发布及有真实审计的未发布主题生成相同请求，不发送旧正文或方向', () => {
    const { pkg, snapshot, claim } = fixture();
    const expected = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    const collector = new AssessmentReviewAuditCollector(snapshot.personId, snapshot.inputSignature, snapshot,
      { stage: 'p02', threadId: 'p02', turnId: 'initial', output: { claims: [claim] } });
    collector.record(snapshot, 'p04', { stage: 'p04', threadId: 'p04', turnId: 'review', output: { result: 'hold' } },
      [{ targetId: claim.id, verdict: 'hold', reason: '合成待核实原因。', replacement: null }]);
    snapshot.reviewAuditRecords = collector.finalize({ heldTargetIds: [claim.id], rebuiltNodeIds: [], evidenceCatalog: pkg.evidenceCatalog });
    snapshot.claims = [];
    const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    expect(requests).toEqual(expected);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toMatch(/旧解释|旧理由|uncertain|待核实/);
    snapshot.reviewAuditRecords.records[0]!.original.value.id = 'changed';
    expect(buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot])).toEqual([]);
  });
  it.each(['foreign-person', 'removed-fact', 'wrong-document', 'same-record', 'no-date', 'reversed-date'])(
    '错人、撤权、来源或时间不明不能推算成两期比较：%s', (mode) => {
      const { pkg, snapshot } = fixture();
      if (mode === 'foreign-person') snapshot.personId = 'foreign-person';
      if (mode === 'removed-fact') pkg.facts.pop();
      if (mode === 'wrong-document') snapshot.evidenceCatalog = snapshot.evidenceCatalog.map((ref) => ({ ...ref, documentId: 'foreign-document' }));
      if (mode === 'same-record') snapshot.claims[0]!.changeAssessment!.previousEvidenceIds = snapshot.claims[0]!.changeAssessment!.currentEvidenceIds;
      if (mode === 'no-date') pkg.facts[1]!.clinicalDate = null;
      if (mode === 'reversed-date') pkg.facts[1]!.clinicalDate = '2027-02-03';
      expect(buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot])).toEqual([]);
    });
  it('请求随快照保留且顺序稳定；分区不携带分区外事实，别名往返不改事实内容', () => {
    const { pkg, snapshot } = fixture();
    pkg.comparisonRequests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    snapshot.comparisonRequests = pkg.comparisonRequests;
    snapshot.claims = [];
    expect(buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot])).toEqual(pkg.comparisonRequests);
    const transport = createMemberAnalysisTransport(pkg);
    expect(expandMemberEvidence<MemberEvidencePackageV3>(transport.packet, transport.referenceIds).comparisonRequests).toEqual(pkg.comparisonRequests);
    const partitions = buildMemberSystemPartitions(pkg, ['cardiovascular', 'digestive']);
    expect(partitions[0]!.evidencePackage.comparisonRequests).toEqual(pkg.comparisonRequests);
    expect(partitions[1]!.evidencePackage.comparisonRequests).toEqual([]);
  });
  it('不逐版累积旧已发布主题别名；前一版只读取未发布主题的有据审计', () => {
    const { pkg, snapshot } = fixture();
    const latest = structuredClone(snapshot);
    latest.claims[0]!.topicKey = 'current-topic-key';
    const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [latest, snapshot]);
    expect(requests.map((item) => item.topicKey)).toEqual(['current-topic-key']);
  });
  it('只补缺失主题，新节点绑定两侧全部事实及独立回包；已有正文和字段保持不变', () => {
    const { pkg, snapshot, candidate, claim } = fixture();
    const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
    const original = structuredClone(candidate);
    const added = { ...claim, id: comparisonAdditionId(requests[0]!), text: '新的模型解释。' };
    const combined = appendComparisonClaims(candidate, [added], requests, pkg)!;
    expect(combined).not.toBeNull();
    expect(combined.overview).toEqual(original.overview);
    expect(combined.actions).toEqual(original.actions);
    expect(combined.systems[0]!.summary).toEqual(original.systems[0]!.summary);
    expect(combined.systems[0]!.claimIds).toEqual([added.id]);
    expect(candidate).toEqual(original);
    expect(missingComparisonRequests(combined, requests, pkg.evidenceCatalog)).toEqual([]);
    const incomplete = structuredClone(combined);
    incomplete.claims[0]!.changeAssessment!.previousEvidenceIds = [];
    expect(missingComparisonRequests(incomplete, requests, pkg.evidenceCatalog)).toEqual(requests);
    const collector = new AssessmentReviewAuditCollector(candidate.personId, candidate.inputSignature, candidate,
      { stage: 'p02', threadId: 'p02', turnId: 'initial', output: original });
    const output = { personId: candidate.personId, inputSignature: candidate.inputSignature, claims: [added] };
    collector.registerGenerated(combined, [added.id], { stage: 'p03', threadId: 'addition', turnId: 'one', output });
    const audit = collector.finalize({ heldTargetIds: [added.id], rebuiltNodeIds: [], evidenceCatalog: pkg.evidenceCatalog });
    expect(audit.records[0]!.receipt).toEqual({ stage: 'p03', threadId: 'addition', turnId: 'one', outputHash: stableHash(output) });
    expect(audit.records[0]!.modelDecision).toBeNull();
    expect(comparisonAdditionSchema(candidate.personId, candidate.inputSignature, 1).safeParse(output).success).toBe(true);
    expect(comparisonAdditionSchema('foreign', candidate.inputSignature, 1).safeParse(output).success).toBe(false);
  });
  it.each(['other-topic', 'other-id', 'duplicate', 'missing-side', 'swapped', 'foreign-evidence', 'other-system'])(
    '补写不能扩大目标或伪装覆盖：%s', (mode) => {
      const { pkg, snapshot, candidate, claim } = fixture();
      const requests = buildComparisonRequests(pkg.identity.personId, pkg.facts, [snapshot]);
      const added = structuredClone(claim); added.id = comparisonAdditionId(requests[0]!);
      if (mode === 'other-topic') added.topicKey = 'unrequested';
      if (mode === 'other-id') added.id = 'unrequested';
      if (mode === 'missing-side') added.changeAssessment!.previousEvidenceIds = [];
      if (mode === 'swapped') added.changeAssessment!.previousEvidenceIds = added.changeAssessment!.currentEvidenceIds;
      if (mode === 'foreign-evidence') added.evidenceIds.push('foreign');
      if (mode === 'other-system') added.systemIds = ['digestive'];
      expect(appendComparisonClaims(candidate, mode === 'duplicate' ? [added, added] : [added], requests, pkg)).toBeNull();
    });
});
