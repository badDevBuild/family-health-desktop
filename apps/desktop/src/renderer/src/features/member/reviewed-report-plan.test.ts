import { describe, expect, it } from 'vitest';
import { reviewedSourceInstructionEvidence, type HealthAction, type MemberAssessmentSnapshotV3 } from '@contracts';
import { reportPlanSource } from './member-content.js';

function fixture() {
  const parts = ['合成原安排：若不适持续，请携带原报告咨询。', '没有新不适时不必提前检查。'];
  const action: HealthAction = { id: 'action', dedupeKey: 'source', kind: 'documented_plan', systemIds: [], claimIds: [],
    sourceInstructionObservationId: 'observation', title: '原报告安排', why: '结合历史背景理解。', firstStep: parts.join(''),
    timing: null, timingBasis: 'none', reviewPlan: null, caution: null, urgency: 'routine',
    evidenceIds: ['page:1', 'page:2'], knowledgeSourceIds: [] };
  const refs = parts.map((quote, i) => ({ id: `page:${i + 1}`, kind: 'observation' as const, observationId: 'observation',
    documentId: 'document', sourceSpanId: `span:${i}`, eventId: `event:${i}`, knowledgeId: null,
    label: '合成报告', locator: `第${i + 1}页`, quote }));
  const snapshot: MemberAssessmentSnapshotV3 = { schemaVersion: 3, id: 'snapshot', status: 'current', personId: 'person',
    inputSignature: 'a'.repeat(64), mode: 'full', requestedSystemIds: [], factRevision: 1, contextRevision: 1,
    reviewScopeSignature: 'b'.repeat(64), generatedAt: '2026-01-01T00:00:00Z', promptVersion: 'synthetic',
    rulesVersion: 'synthetic', modelId: 'synthetic', reasoningEffort: 'medium', validationMode: 'local_and_focused_review',
    reviewedTargetIds: [action.id], heldTargetIds: [], evidenceCatalog: refs, actions: [action], claims: [], systems: [], questions: [],
    overview: { id: 'overview', headline: '合成总览', summary: '合成说明', claimIds: [], actionIds: [action.id], limitations: [] },
    knowledgeSources: [], knowledgeVerifications: [], limitations: [], processingPlan: { strategy: 'full', trigger: 'none', partitionCount: 0 },
    sourceInstructionCoverage: { version: 1, requests: [{ observationId: 'observation', documentId: 'document',
      firstStep: action.firstStep, timing: null, timingBasis: 'none', evidenceIds: [...action.evidenceIds] }],
    results: [{ observationId: 'observation', actionId: action.id, outcome: 'represented', reason: null }] } };
  const dates: Record<string, string> = { 'event:0': '2021-03-04', 'event:1': '2021-03-04' };
  return { action, snapshot, refs, dates };
}

describe('跨页原安排的页面分类', () => {
  it('两页完整原句和本次对账可显示历史医生安排，但不扩大采纳用的单页证明', () => {
    const f = fixture(), before = JSON.stringify(f);
    expect(reportPlanSource(f.action, f.refs, f.dates, f.snapshot)).toBe('2021-03-04 · 合成报告');
    expect(reviewedSourceInstructionEvidence(f.action, f.snapshot)).toEqual([]);
    expect(JSON.stringify(f)).toBe(before);
  });
  it.each(['missing_fragment', 'wrong_document', 'wrong_observation', 'duplicate_reference', 'missing_span', 'knowledge',
    'missing_date', 'different_date', 'changed_text', 'changed_timing', 'held', 'unreviewed', 'missing_result',
    'duplicate_result', 'duplicate_request', 'duplicate_node', 'wrong_action', 'local_only', 'missing_coverage'] as const)(
    '%s不能当作原医生安排', mode => {
      const f = fixture(); const passed = structuredClone(f.action); const coverage = f.snapshot.sourceInstructionCoverage!;
      if (mode === 'missing_fragment') f.refs[1]!.quote = '没有新不适时';
      if (mode === 'wrong_document') f.refs[1]!.documentId = 'other-document';
      if (mode === 'wrong_observation') f.refs[1]!.observationId = 'other-observation';
      if (mode === 'duplicate_reference') f.refs.push(structuredClone(f.refs[0]!));
      if (mode === 'missing_span') f.snapshot.evidenceCatalog[1]!.sourceSpanId = null;
      if (mode === 'knowledge') f.snapshot.evidenceCatalog[1]!.kind = 'knowledge';
      if (mode === 'missing_date') delete f.dates['event:1'];
      if (mode === 'different_date') f.dates['event:1'] = '2021-03-05';
      if (mode === 'changed_text') passed.firstStep = passed.firstStep.replace('不必', '应该');
      if (mode === 'changed_timing') { f.action.timing = '三个月'; passed.timing = '三个月'; }
      if (mode === 'held') f.snapshot.heldTargetIds = [passed.id];
      if (mode === 'unreviewed') f.snapshot.reviewedTargetIds = [];
      if (mode === 'missing_result') coverage.results = [];
      if (mode === 'duplicate_result') coverage.results.push(structuredClone(coverage.results[0]!));
      if (mode === 'duplicate_request') coverage.requests.push(structuredClone(coverage.requests[0]!));
      if (mode === 'duplicate_node') f.snapshot.actions.push(structuredClone(f.action));
      if (mode === 'wrong_action') coverage.results[0]!.actionId = 'other-action';
      if (mode === 'local_only') f.snapshot.validationMode = 'local_only';
      if (mode === 'missing_coverage') delete f.snapshot.sourceInstructionCoverage;
      expect(reportPlanSource(passed, f.refs, f.dates, f.snapshot)).toBeNull();
    });
});
