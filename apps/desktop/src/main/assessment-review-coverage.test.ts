import { describe, expect, it } from 'vitest';
import type { ClinicalFocusedReviewV1, HealthClaim, MemberEvidencePackageV3, MemberEvidenceRef } from '@contracts';
import { stableHash } from '@core';
import { createCompleteFocusedReviewer, focusedReviewOutputSchema, FocusedReviewCoverageRecoveryError } from './assessment-review-coverage.js';
import { runCheckpointedAssessmentTurn } from './assessment-turn-checkpoint.js';
import { restoreCodexOptionalFields, toCodexOutputSchema } from './structured-output-schema.js';
import { expandReviewMaterial } from './assessment-review-transport.js';
import { FOCUSED_REVIEW_TARGET_FORMAT } from './assessment-review-edits.js';
import { comparisonAdditionId } from './assessment-comparison-continuity.js';

function inputFor(count = 3) {
  const targets = Array.from({ length: count }, (_, i) => `target-${i}`);
  return { request: { personId: 'synthetic-member', inputSignature: 'a'.repeat(64), targets },
    sourceContext: { evidence: [{ id: 'evidence-synthetic', quote: '合成来源。' }] },
    targetNodes: targets.map((id) => ({ id, node: { id, text: '合成原节点。' } })) };
}
function readRequest(prompt: string) {
  return JSON.parse(prompt.split('REVIEW_REQUEST=')[1]!.split('\n')[0]!);
}
function outputFor(request: ReturnType<typeof inputFor>['request']): ClinicalFocusedReviewV1 {
  return { schemaVersion: 1, personId: request.personId, inputSignature: request.inputSignature,
    results: request.targets.map((targetId) => ({ targetId, verdict: 'pass', reason: '合成核对。', replacement: null })) };
}

describe('重点复核回执完整性', () => {
  it.each(['bound-claim', 'claim-in-action-slot'] as const)('只使用实际随包附带的适当依赖（%s）', async mode => {
    const initial = inputFor(1);
    const id = initial.request.targets[0]!;
    const claim: HealthClaim = { id: 'visible-claim', topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成原句。', diseaseName: null, diagnosticStatus: null, temporalStatus: 'current',
      evidenceIds: [], counterEvidenceIds: [], trendIds: [], knowledgeBasis: 'model_general', knowledgeSourceIds: [],
      criteriaBasis: null, rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' };
    const system = { id, systemId: 'cardiovascular' as const, status: 'monitor' as const, headline: '合成系统。',
      summary: '合成解释。', claimIds: [claim.id], actionIds: [], limitations: [] };
    const sent: string[] = [];
    const reviewed = await createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      const recovering = Boolean(request.coverageRecovery);
      sent.push(recovering ? 'scoped' : 'initial');
      if (recovering) {
        expect(request.coverageRecovery.invalidDependencyTargetIds).toEqual([id]);
        expect(JSON.stringify(outputSchema)).toContain('"enum":["visible-claim"]');
        expect(JSON.stringify(outputSchema)).not.toContain('unseen-claim');
      }
      const output = outputFor(request);
      output.results[0] = { targetId: id, verdict: 'replace', reason: '合成核对。', replacement: { nodeType: 'system',
        value: { ...system, claimIds: [recovering ? claim.id : 'unseen-claim'],
          actionIds: recovering && mode === 'claim-in-action-slot' ? [claim.id] : [] } } };
      return { threadId: 'review', turnId: sent.at(-1)!, output };
    }, { compactContext: true, scopeSources: true })({ request: { ...initial.request, reviewPolicy: 'model_semantics_v1',
      heldReviewRecovery: { previousHolds: [{ targetId: id }] } }, sourceContext: { readOnlyClaims: [claim] },
      targetNodes: [{ id, node: system }] });
    expect(sent).toEqual(['initial', 'scoped']);
    if (mode === 'bound-claim') expect(reviewed.ok && reviewed.review.results[0]?.replacement?.value).toEqual(system);
    else expect(reviewed).toMatchObject({ ok: false, reason: 'focused_review_dependency_outside_input' });
  });

  it('旧的测量判定补核仅按原签名查收，没有回执时允许重构请求', async () => {
    const initial = inputFor(2);
    const input = { ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1',
      recordedResultBoundsRecovery: { fields: [{ targetId: 'target-0', field: 'summary' }] } } };
    const prior = { threadId: 'existing', turnId: 'measurements', output: outputFor(input.request) };
    const requests: string[] = [];
    const checkpoint: { response?: typeof prior; unknown: boolean } = { unknown: false };
    const review = createCompleteFocusedReviewer(async ({ prompt, resumeOnly }, protectPending) => {
      expect(resumeOnly).toBe(true);
      expect(protectPending).toBe(true);
      requests.push(prompt);
      if (checkpoint.unknown) throw new Error('CODEX_START_STATE_UNKNOWN');
      if (checkpoint.response) return checkpoint.response;
      throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    }, { compactContext: true, scopeSources: true });
    expect(await review(input, true)).toEqual({ ok: false, reason: 'focused_review_checkpoint_missing' });
    checkpoint.response = prior;
    const resumed = await review(input, true);
    expect(resumed.ok && resumed.receipts[0]?.response).toEqual(prior);
    expect(requests.at(-1)).toBe(requests[0]);
    checkpoint.unknown = true;
    await expect(review(input, true)).rejects.toThrow('CODEX_START_STATE_UNKNOWN');
  });

  it('前组正文修订后只重核使用该前提的节点，并沿用独立节点的真实回包', async () => {
    const initial = inputFor(4);
    const [premise, filler, dependent, independent] = initial.request.targets as [string, string, string, string];
    const claim: HealthClaim = { id: premise, topicKey: 'synthetic-premise', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成原判断。', diseaseName: null, diagnosticStatus: null,
      temporalStatus: 'current', evidenceIds: [], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null,
      rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' };
    const input = { ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1' }, targetNodes: [
      { id: premise, node: claim },
      { id: filler, node: { ...claim, id: filler, topicKey: 'filler' } },
      { id: dependent, node: { id: dependent, systemId: 'cardiovascular', status: 'monitor',
        headline: '合成标题', summary: '合成摘要。', claimIds: [premise], actionIds: [], limitations: [] } },
      { id: independent, node: { ...claim, id: independent, topicKey: 'independent' } }
    ] };
    const checkpoints = new Map<string, unknown>();
    const sends: string[][] = [];
    let text = '第一次核对的合成解释。';
    const run = () => createCompleteFocusedReviewer(async ({ prompt, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      sends.push(request.targets);
      const output = outputFor(request);
      if (request.targets.includes(premise)) {
        output.results[0] = { targetId: premise, verdict: 'replace', reason: '复核前提。',
          replacement: { nodeType: 'claim', value: { ...claim, text } } };
      }
      return { threadId: 'synthetic', turnId: String(sends.length), output };
    }, { maxOutputTargets: 2, groupCheckpoint: {
      read: key => checkpoints.get(key), save: (key, value) => { checkpoints.set(key, value); }
    } })(input);
    const before = await run();
    expect(before.ok).toBe(true);
    expect(sends).toEqual([[premise, filler], [dependent, independent]]);
    const firstGroup = checkpoints.keys().next().value!;
    checkpoints.delete(firstGroup);
    text = '恢复后核对的另一条合成解释。';
    const after = await run();
    expect(sends.slice(2)).toEqual([[premise, filler], [dependent]]);
    expect(after.ok && after.receipts.find(receipt => receipt.results.some(result => result.targetId === independent)))
      .toMatchObject({ response: { turnId: '2' }, requestedTargetIds: [dependent, independent] });
    expect(after.ok && after.receipts.find(receipt => receipt.results.some(result => result.targetId === dependent)))
      .toMatchObject({ response: { turnId: '4' }, requestedTargetIds: [dependent] });
    expect((await run()).ok).toBe(true);
    expect(sends).toHaveLength(4);
  });

  it('固定目标中系统补丁误用主张类型时，只补该系统及受影响依赖，保全同包有效回执', async () => {
    const initial = inputFor(2);
    const [claimId, systemId] = initial.request.targets as [string, string];
    const claim: HealthClaim = { id: claimId, topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成说明', diseaseName: null, diagnosticStatus: null, temporalStatus: 'current',
      evidenceIds: [], counterEvidenceIds: [], trendIds: [], knowledgeBasis: 'model_general', knowledgeSourceIds: [],
      criteriaBasis: null, rationale: '合成理由', materialUncertainty: null, consequenceLevel: 'routine' };
    const system = { id: systemId, systemId: 'cardiovascular', status: 'monitor', headline: '标题',
      summary: '合成系统说明', claimIds: [], actionIds: [], limitations: [] };
    const targetNodes = [{ id: claimId, node: claim }, { id: systemId, node: system }];
    const sends: string[][] = [];
    const review = createCompleteFocusedReviewer(async ({ prompt, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      sends.push(request.targets);
      const { results, ...header } = outputFor(request);
      if (sends.length === 1) Object.assign(results[1]!, { verdict: 'replace', replacement: {
        nodeType: 'claim', originalNodeHash: stableHash(system), edits: [{ field: 'text', value: '错绑节点' }]
      } });
      else expect(request.coverageRecovery.invalidFormatTargetIds).toEqual([systemId]);
      return { threadId: 'synthetic', turnId: String(sends.length), output: { ...header, wireFormat: FOCUSED_REVIEW_TARGET_FORMAT,
        resultsByTarget: Object.fromEntries(results.map(result => [result.targetId, result])) } };
    }, { scopeSources: true });
    // 该用例使用单个合法系统节点作为待补目标，另一个节点只需要核对原文。
    const result = await review({ ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1' }, targetNodes });
    expect(result.ok).toBe(true);
    expect(sends).toEqual([[claimId, systemId], [systemId]]);
    expect(result.ok && result.receipts.map(receipt => receipt.results.map(row => row.targetId))).toEqual([[claimId], [systemId]]);
  });
  it('新流程在发送第一组前发现后段整体容量不够，真实调用为零', async () => {
    const input = inputFor(10);
    input.targetNodes[9]!.node.text = '合成超长不可截断正文'.repeat(100);
    let calls = 0;
    const result = await createCompleteFocusedReviewer(async ({ prompt }) => {
      calls++; return { threadId: 'synthetic', turnId: 'one', output: outputFor(readRequest(prompt)) };
    }, { maxOutputNodeChars: 900 })({ ...input, request: { ...input.request, reviewPolicy: 'model_semantics_v1' } });
    expect(result).toEqual({ ok: false, reason: 'focused_review_preflight_component_capacity' });
    expect(calls).toBe(0);
  });

  it('新流程全部80目标各核一次，保留完整共同背景且不重发已完成目标', async () => {
    const input = inputFor(80); const seen: string[] = [];
    const sourceContext = { ...input.sourceContext, reportBackground: [{ text: '跨系统真实条件完整保留' }] };
    const result = await createCompleteFocusedReviewer(async ({ prompt, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt); seen.push(...request.targets);
      const material = expandReviewMaterial<{ sourceContext: { reportBackground: unknown } }>(JSON.parse(prompt.split('REVIEW_MATERIAL=')[1]!));
      expect(material.sourceContext.reportBackground).toEqual(sourceContext.reportBackground);
      return { threadId: `group-${seen.length}`, turnId: 'one', output: outputFor(request) };
    })({ ...input, sourceContext, request: { ...input.request, reviewPolicy: 'model_semantics_v1' } });
    expect(result.ok).toBe(true); expect(seen).toEqual(input.request.targets);
  });

  it('端点预算收紧时按目标拆未发送的组，旧完整回执仍可直接复用', async () => {
    const original = inputFor(2);
    original.targetNodes.forEach((node, index) => {
      node.node.text = (index ? '右侧' : '左侧').repeat(450);
    });
    const input = { ...original, request: { ...original.request, reviewPolicy: 'model_semantics_v1' } };
    let fullRequestTokens = 0;
    const combined = { threadId: 'existing', turnId: 'full', output: outputFor(original.request) };
    const previous = await createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      fullRequestTokens = Math.ceil((Buffer.byteLength(prompt) + Buffer.byteLength(JSON.stringify(outputSchema))) / 2.5);
      return combined;
    }, { compactContext: true })(input);
    expect(previous.ok).toBe(true);
    expect(fullRequestTokens).toBeGreaterThan(1);
    const tokenBudget = { maxInputTokens: fullRequestTokens - 1, maxOutputTokens: 4096 };
    const readOnly = await createCompleteFocusedReviewer(async ({ resumeOnly }) => {
      expect(resumeOnly).toBe(true);
      return combined;
    }, { compactContext: true, tokenBudget })(input);
    expect(readOnly.ok).toBe(true);
    const sent: string[][] = [];
    const split = await createCompleteFocusedReviewer(async ({ prompt, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      sent.push(request.targets);
      return { threadId: 'split', turnId: String(sent.length), output: outputFor(request) };
    }, { compactContext: true, tokenBudget })(input);
    expect(split.ok).toBe(true);
    expect(sent).toEqual(original.request.targets.map(id => [id]));
  });

  it('嵌套变化引用误用事实 ID 时只重审出错目标，保留同组有效回执', async () => {
    const initial = inputFor(2);
    const claim: HealthClaim = { id: initial.request.targets[0]!, topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
      temporalStatus: 'current', evidenceIds: ['evidence-allowed'], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null,
      rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' };
    const input = { request: { ...initial.request, reviewPolicy: 'model_semantics_v1' },
      sourceContext: { evidenceCatalog: [{ id: 'evidence-allowed', kind: 'observation', observationId: 'observation-wrong',
        eventId: null, documentId: null, sourceSpanId: null, knowledgeId: null, label: '合成证据', locator: null, quote: null }] },
      targetNodes: initial.request.targets.map(id => ({ id, node: { ...claim, id } })) };
    const sends: string[][] = [];
    const result = await createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      const output = outputFor(request);
      sends.push(request.targets);
      if (sends.length === 2) {
        expect(request.coverageRecovery.invalidEvidenceTargetIds).toEqual([claim.id]);
        expect(request.coverageRecovery.readOnlyDecisions.map(({ decision }: { decision: { targetId: string } }) =>
          decision.targetId)).toEqual([initial.request.targets[1]]);
        expect(JSON.stringify(outputSchema)).toContain('"enum":["evidence-allowed"]');
        expect(JSON.stringify(outputSchema)).not.toContain('observation-wrong');
      }
      output.results[0] = { targetId: claim.id, verdict: 'replace', reason: '合成比较。',
        replacement: { nodeType: 'claim', value: { ...claim, changeAssessment: {
          direction: 'first_record', basis: 'insufficient', summary: '合成摘要。', reason: '合成原因。',
          currentEvidenceIds: [sends.length === 1 ? 'observation-wrong' : 'evidence-allowed'], previousEvidenceIds: []
        } } } };
      return { threadId: `synthetic-${sends.length}`, turnId: 'one', output };
    })(input);
    expect(sends).toEqual([initial.request.targets, [claim.id]]);
    expect(result.ok && result.receipts.map(receipt => receipt.results.map(item => item.targetId)))
      .toEqual([[initial.request.targets[1]], [claim.id]]);
  });

  it.each(['corrected', 'outside-group', 'lost-target', 'wrong-signature'] as const)(
    '整组格式补发完成后只补核越界的两条叶子结论（%s）', async mode => {
      const initial = inputFor(8);
      const affected = initial.request.targets.slice(0, 2);
      const ref = (id: string, documentId: string) => ({ id, kind: 'observation', observationId: `observation-${id}`,
        eventId: null, documentId, sourceSpanId: null, knowledgeId: null, label: '合成证据', locator: null, quote: null });
      const claim: Omit<HealthClaim, 'id'> = { topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
        kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
        temporalStatus: 'current', evidenceIds: ['e-current', 'e-previous'], counterEvidenceIds: [], trendIds: [],
        knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null, rationale: '合成依据。',
        materialUncertainty: null, consequenceLevel: 'routine', changeAssessment: {
          direction: 'stable', basis: 'comparable_measurements', summary: '合成两期比较。', reason: '合成条件。',
          currentEvidenceIds: ['e-current'], previousEvidenceIds: ['e-previous']
        } };
      const input = { request: { ...initial.request, reviewPolicy: 'model_semantics_v1' },
        sourceContext: { evidenceCatalog: [ref('e-current', 'current-doc'), ref('e-previous', 'previous-doc'),
          ref('e-other-report', 'other-doc')],
        reportBackground: [{ documentId: 'other-doc', sourceRole: 'context', evidenceIds: ['e-other-report'] }] },
        targetNodes: initial.request.targets.map(id => ({ id, node: { ...claim, id } })) };
      const sent: string[][] = [];
      const cache = new Map<string, unknown>();
      const review = () => createCompleteFocusedReviewer(({ prompt, outputSchema, resumeOnly }) => {
        const signature = stableHash({ prompt, outputSchema });
        if (resumeOnly && !cache.has(signature)) return Promise.reject(new Error('CODEX_REVIEW_REPARTITION_REQUIRED'));
        return runCheckpointedAssessmentTurn({ signature, preserveStructuredFailure: true, read: () => cache.get(signature),
          save: state => { cache.set(signature, structuredClone(state)); }, assertActive: () => {}, run: async () => {
            const request = readRequest(prompt);
            sent.push(request.targets);
            const output = outputFor(request);
            if (!request.formatRecovery && !request.coverageRecovery) throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
            if (request.coverageRecovery) {
              expect(request.coverageRecovery.invalidEvidenceTargetIds).toEqual(affected);
              type ReadOnlyDecision = { decision: { targetId: string } };
              const material = expandReviewMaterial<typeof input & { readOnlyDecisions?: { coverageRecovery: ReadOnlyDecision[] } }>(
                JSON.parse(prompt.split('REVIEW_MATERIAL=')[1]!));
              const received: ReadOnlyDecision[] = material.readOnlyDecisions?.coverageRecovery ?? request.coverageRecovery.readOnlyDecisions;
              expect(received.map(({ decision }) => decision.targetId)).toEqual(initial.request.targets.slice(2));
              expect(material.sourceContext.evidenceCatalog.map(row => row.id)).toEqual(['e-current', 'e-previous']);
              expect(JSON.stringify(outputSchema)).not.toContain('e-other-report');
            }
            const previousEvidenceId = request.coverageRecovery && mode !== 'outside-group' ? 'e-previous' : 'e-other-report';
            for (const result of output.results.filter(row => affected.includes(row.targetId))) {
              result.verdict = 'replace';
              result.replacement = { nodeType: 'claim', value: { ...claim, id: result.targetId,
                changeAssessment: { ...claim.changeAssessment!, previousEvidenceIds: [previousEvidenceId] } } };
            }
            if (request.formatRecovery && mode === 'lost-target') output.results.pop();
            if (request.coverageRecovery && mode === 'wrong-signature') output.inputSignature = 'b'.repeat(64);
            return { threadId: 'review', turnId: String(sent.length), output };
          } });
      }, { compactContext: true, scopeSources: true })(input);

      const result = await review();
      expect(await review()).toEqual(result);
      expect(sent).toEqual([initial.request.targets, initial.request.targets, ...(mode === 'lost-target' ? [] : [affected])]);
      if (mode === 'corrected') {
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.receipts.map(receipt => receipt.results.map(row => row.targetId))).toEqual([initial.request.targets.slice(2), affected]);
        expect(result.receipts[0]!.response.output).toMatchObject({ results: expect.arrayContaining([
          expect.objectContaining({ targetId: affected[0], verdict: 'replace' })
        ]) });
        expect(result.review.results).toHaveLength(8);
      } else {
        expect(result).toEqual({ ok: false, reason: mode === 'wrong-signature'
          ? 'FOCUSED_REVIEW_SCOPE_MISMATCH' : 'focused_review_reference_outside_input' });
      }
    }
  );

  it.each(['archived', 'fresh', 'borrowed', 'missing-source', 'unchanged', 'changed', 'held', 'interrupted'] as const)(
    '普通复核带齐原两期出处，旧组按实际送出的出处验收并补核（%s）', async mode => {
      const initial = inputFor(8);
      const comparisonIds = initial.request.targets.slice(0, 3);
      const invalidIds = comparisonIds.slice(0, 2);
      const dependent = { id: initial.request.targets[7]!, systemId: 'cardiovascular' as const, status: 'monitor' as const,
        headline: '合成系统提示。', summary: '参考只读比较。', claimIds: [comparisonIds[2]!], actionIds: [], limitations: [] };
      const claim: Omit<HealthClaim, 'id'> = { topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
        kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
        temporalStatus: 'current', evidenceIds: ['e-current'], counterEvidenceIds: [], trendIds: [],
        knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null, rationale: '合成依据。',
        materialUncertainty: null, consequenceLevel: 'routine' };
      const change = { direction: 'stable', basis: 'comparable_measurements', summary: '合成两期比较。', reason: '合成条件。',
        currentEvidenceIds: ['e-current'], previousEvidenceIds: ['e-previous'] } satisfies NonNullable<HealthClaim['changeAssessment']>;
      const source = (id: string): MemberEvidenceRef => ({ id, kind: 'observation', observationId: `obs:${id}`,
        eventId: null, documentId: `doc:${id}`, sourceSpanId: `span:${id}`, knowledgeId: null,
        label: '合成出处', locator: null, quote: '合成原句。' });
      const [current, previous, unrelated] = ['e-current', 'e-previous', 'e-unrelated'].map(source) as [MemberEvidenceRef, MemberEvidenceRef, MemberEvidenceRef];
      const fact = (ref: MemberEvidenceRef, clinicalDate: string | null): MemberEvidencePackageV3['facts'][number] => ({
        observationId: ref.observationId!, documentId: ref.documentId!, clinicalDate, originalName: '合成项目',
        modelStandardNameCandidate: null, rawValue: '5', valueKind: 'numeric', unit: 'mm', qualifier: null,
        referenceRange: null, reportedAbnormalFlag: 'unknown', specimen: null, bodySite: null, method: '合成方法',
        systemIds: ['cardiovascular'], evidenceIds: [ref.id], sourceKind: 'report', clinicalContext: null
      });
      const facts = [fact(current, '2026-04-09'), fact(previous, null), fact(unrelated, '2026-01-12')];
      const evidence = { identity: { personId: initial.request.personId, birthYear: null, genderContext: null, source: 'user_profile' as const },
        evidenceCatalog: [current, previous, unrelated], facts };
      const input = { request: { ...initial.request, reviewPolicy: 'model_semantics_v1' },
        sourceContext: { evidenceCatalog: [current] }, targetNodes: initial.request.targets.map(id => ({ id,
          node: id === dependent.id ? dependent : { ...claim, id, ...(comparisonIds.includes(id) ? { changeAssessment: mode === 'missing-source' && id === comparisonIds[2]
            ? { ...change, previousEvidenceIds: ['e-missing'] } : change } : {}) } })) };
      const sent: string[][] = [], restored: string[] = [];
      const responses = new Map<string, { threadId: string; turnId: string; output: unknown }>();
      const review = () => createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
        const key = stableHash({ prompt, outputSchema });
        const saved = responses.get(key);
        if (saved) return saved;
        const request = readRequest(prompt);
        const material = expandReviewMaterial<{ sourceContext: { evidenceCatalog: MemberEvidenceRef[];
          factTimes: Array<{ observationId: string; clinicalDate: string | null }> } }>(JSON.parse(prompt.split('REVIEW_MATERIAL=')[1]!));
        const catalog = material.sourceContext.evidenceCatalog.map(ref => ref.id);
        const response = (output: unknown) => {
          const row = { threadId: 'synthetic', turnId: String(sent.length + restored.length), output };
          responses.set(key, row);
          return row;
        };
        if (resumeOnly) {
          if (mode === 'fresh' || !request.sourceScope || catalog.includes(previous.id) || request.coverageRecovery) {
            throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
          }
          restored.push(request.formatRecovery ? 'format-recovery' : 'original');
          if (!request.formatRecovery) throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
          const archived = outputFor(request);
          for (const row of archived.results.filter(row => invalidIds.includes(row.targetId))) {
            row.verdict = 'replace';
            row.replacement = { nodeType: 'claim', value: { ...claim, id: row.targetId,
              changeAssessment: { ...change, previousEvidenceIds: [unrelated.id] } } };
          }
          return response(archived);
        }
        // 缺失本人原始出处时保留拒绝，不构造定点发送或把它当作普通首轮。
        expect(mode).not.toBe('missing-source');
        sent.push(request.targets);
        if (request.coverageRecovery?.changedPremiseTargetIds) {
          expect(request.targets).toEqual([dependent.id]);
          expect(request.coverageRecovery.changedPremiseTargetIds).toContain(comparisonIds[2]);
          if (mode === 'interrupted' && sent.length === 2) throw new Error('CODEX_CONNECTION_FAILED');
          const scoped = outputFor(request);
          if (mode === 'held') scoped.results[0] = { ...scoped.results[0]!, verdict: 'replace',
            replacement: { nodeType: 'system', value: { ...dependent, summary: '部分资料暂无法判断。', claimIds: [] } } };
          return response(scoped);
        }
        expect(catalog).toEqual([current.id, previous.id]);
        expect(material.sourceContext.factTimes).toEqual([
          { observationId: current.observationId, documentId: current.documentId, clinicalDate: facts[0]!.clinicalDate },
          { observationId: previous.observationId, documentId: previous.documentId, clinicalDate: null }
        ]);
        if (mode === 'fresh') return response(outputFor(request));
        expect(request.coverageRecovery.invalidEvidenceTargetIds).toEqual(invalidIds);
        expect(request.coverageRecovery.comparisonSourceTargetIds).toEqual(comparisonIds);
        expect(Object.keys((outputSchema.properties as { resultsByTarget: { properties: object } }).resultsByTarget.properties)).toEqual(comparisonIds);
        const valid = outputFor(request);
        if (mode === 'unchanged') return response(valid);
        const judgment = { direction: 'uncertain', basis: 'insufficient', summary: '资料只能分别说明两期的测量。', reason: '合成日期信息有缺失。' };
        const patch = { nodeType: 'claim', originalNodeHash: stableHash(input.targetNodes[0]!.node),
          edits: [{ field: 'changeAssessment', value: { ...judgment,
            ...(mode === 'borrowed' ? { currentEvidenceIds: [current.id], previousEvidenceIds: [unrelated.id] } : {}) } }] };
        const dependentPremise = mode === 'held' ? { ...valid.results[2], verdict: 'hold' }
          : mode === 'changed' || mode === 'interrupted' ? { ...valid.results[2], verdict: 'replace',
            replacement: { ...patch, originalNodeHash: stableHash(input.targetNodes[2]!.node) } } : valid.results[2];
        return response({ ...valid, results: [{ ...valid.results[0], verdict: 'replace', replacement: patch },
          { ...valid.results[1], verdict: 'hold' }, dependentPremise] });
      }, { compactContext: true, scopeSources: true, comparisonEvidence: evidence })(input);

      if (mode === 'interrupted') await expect(review()).rejects.toMatchObject({ cause: new Error('CODEX_CONNECTION_FAILED') });
      const result = await review();
      const thirdRound = mode === 'changed' || mode === 'held' || mode === 'interrupted';
      expect(sent).toEqual(mode === 'missing-source' ? [] : [mode === 'fresh' ? initial.request.targets : comparisonIds,
        ...(thirdRound ? [[dependent.id]] : []), ...(mode === 'interrupted' ? [[dependent.id]] : [])]);
      expect(restored).toEqual(mode === 'fresh' ? [] : ['original', 'format-recovery', ...(mode === 'interrupted' ? ['original'] : [])]);
      if (mode === 'borrowed' || mode === 'missing-source') {
        expect(result).toEqual({ ok: false, reason: mode === 'borrowed' ? 'focused_review_schema_invalid' : 'focused_review_comparison_sources_incomplete' });
        return;
      }
      expect(result.ok).toBe(true);
      if (!result.ok || mode === 'fresh') return;
      expect(result.receipts.map(receipt => receipt.results.map(row => row.targetId))).toEqual([
        thirdRound ? initial.request.targets.slice(3, -1) : initial.request.targets.slice(3), comparisonIds,
        ...(thirdRound ? [[dependent.id]] : [])]);
      if (mode === 'held') expect(result.receipts[2]?.recheckedHeldPremiseIds).toEqual([comparisonIds[1], comparisonIds[2]]);
      if (mode === 'unchanged') {
        expect(result.review.results.every(row => row.verdict === 'pass')).toBe(true);
        return;
      }
      expect(result.review.results.find(row => row.targetId === comparisonIds[0])?.replacement?.value).toMatchObject({
        changeAssessment: { direction: 'uncertain', currentEvidenceIds: change.currentEvidenceIds, previousEvidenceIds: change.previousEvidenceIds }
      });
      expect(result.review.results.find(row => row.targetId === comparisonIds[1])?.verdict).toBe('hold');
    }
  );

  it.each(['delete', 'swap', 'borrow', 'alias', 'different-location', 'repeat-invalid', 'confirm-hold'] as const)(
    '两期比较只重审引用变动的目标和依赖，保留同组独立决定（%s）', async mode => {
      const initial = inputFor(3);
      const comparison = { topicKey: 'synthetic-topic', systemIds: ['cardiovascular' as const],
        currentObservationIds: ['obs-1', 'obs-2'], previousObservationIds: ['obs-3'] };
      const id = comparisonAdditionId(comparison);
      const claim: HealthClaim = { id, topicKey: comparison.topicKey, systemIds: comparison.systemIds,
        kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null, temporalStatus: 'current',
        evidenceIds: ['e-1', 'e-2', 'e-3'], counterEvidenceIds: [], trendIds: [],
        knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null, rationale: '合成依据。',
        materialUncertainty: null, consequenceLevel: 'routine', changeAssessment: {
          direction: 'stable', basis: 'comparable_measurements', summary: '合成比较。', reason: '合成条件。',
          currentEvidenceIds: ['e-1', 'e-2'], previousEvidenceIds: ['e-3']
        } };
      const dependentId = initial.request.targets[1]!;
      const independentId = initial.request.targets[2]!;
      const refs = [1, 2, 3, 4].map(index => ({ id: `e-${index}`, kind: 'observation', observationId: `obs-${index}`,
        documentId: 'synthetic-doc', sourceSpanId: `span-${index}`, eventId: null, knowledgeId: null,
        label: '合成检查', locator: null, quote: '合成来源。' }));
      refs.push({ ...refs[0]!, id: 'e-alias' });
      refs.push({ ...refs[0]!, id: 'e-different-location', sourceSpanId: 'different-span' });
      const input = { request: { ...initial.request, targets: [id, dependentId, independentId], reviewPolicy: 'model_semantics_v1' },
        sourceContext: { evidenceCatalog: refs }, targetNodes: [
          { id, node: claim },
          { id: dependentId, node: { id: dependentId, systemId: 'cardiovascular', status: 'monitor',
            headline: '标题', summary: '合成系统说明。', claimIds: [id], actionIds: [], limitations: [] } },
          { id: independentId, node: { ...claim, id: independentId, topicKey: 'another-topic',
            changeAssessment: undefined, evidenceIds: ['e-4'] } }
        ] };
      const sends: string[][] = [];
      const review = createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
        if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
        const request = readRequest(prompt);
        const output = outputFor(request);
        sends.push(request.targets);
        const replacement = structuredClone(claim);
        const change = replacement.changeAssessment!;
        if (sends.length === 1) {
          if (mode === 'swap') [change.currentEvidenceIds, change.previousEvidenceIds] = [change.previousEvidenceIds, change.currentEvidenceIds];
          else if (mode === 'borrow') {
            change.currentEvidenceIds = ['e-1', 'e-4'];
            replacement.evidenceIds.push('e-4');
          } else if (mode === 'alias' || mode === 'different-location') {
            const ref = mode === 'alias' ? 'e-alias' : 'e-different-location';
            change.currentEvidenceIds = ['e-2', ref];
            replacement.evidenceIds = [ref, 'e-2', 'e-3'];
          } else change.currentEvidenceIds = ['e-1'];
        } else {
          expect(request.coverageRecovery.comparisonSourceTargetIds).toEqual([id]);
          expect(request.coverageRecovery.readOnlyDecisions).toEqual([]);
          const fixed = (outputSchema as { properties: { resultsByTarget: { properties: Record<string, unknown> } } })
            .properties.resultsByTarget.properties[id];
          expect(JSON.stringify(fixed)).not.toContain('currentEvidenceIds');
          const { currentEvidenceIds: _current, previousEvidenceIds: _previous, ...judgment } = change;
          if (mode !== 'confirm-hold') {
            const edits = [{ field: 'changeAssessment', value: { ...judgment, direction: 'uncertain', basis: 'insufficient',
              ...(mode === 'repeat-invalid' ? { currentEvidenceIds: ['e-1'] } : {}) } }];
            return { threadId: 'synthetic', turnId: 'repair', output: { ...output, results: [
              { targetId: id, verdict: 'replace', reason: '合成两期复核。',
                replacement: { nodeType: 'claim', originalNodeHash: stableHash(claim), edits } },
              ...output.results.slice(1)
            ] } };
          }
        }
        const hold = mode === 'confirm-hold' && sends.length === 2;
        output.results[0] = { targetId: id, verdict: hold ? 'hold' : 'replace', reason: '合成两期复核。',
          replacement: hold ? null : { nodeType: 'claim', value: replacement } };
        return { threadId: 'synthetic', turnId: String(sends.length), output };
      }, { comparisonRequests: [comparison] });
      const outcome = await review(input);
      if (mode === 'alias') {
        expect(sends).toEqual([input.request.targets]);
        expect(outcome.ok).toBe(true);
        return;
      }
      expect(sends).toEqual([input.request.targets, [id, dependentId]]);
      if (mode === 'repeat-invalid') {
        expect(outcome).toEqual({ ok: false, reason: 'focused_review_schema_invalid' });
        return;
      }
      expect(outcome.ok && outcome.receipts.map(receipt => receipt.results.map(result => result.targetId)))
        .toEqual([[independentId], [id, dependentId]]);
      expect(outcome.ok && outcome.review.results.find(result => result.targetId === id)).toMatchObject(
        mode === 'confirm-hold' ? { verdict: 'hold', replacement: null } : { verdict: 'replace', replacement: {
          value: { changeAssessment: { direction: 'uncertain', currentEvidenceIds: ['e-1', 'e-2'], previousEvidenceIds: ['e-3'] } }
        } });
    });

  it.each([false, true])('P04 唯一一次局部补核前向依赖，重复越界=%s', async (repeatInvalidReference) => {
    const initial = inputFor(3);
    const [claimId, questionId, knowledgeId] = initial.request.targets as [string, string, string];
    const claim: HealthClaim = { id: claimId, topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
      temporalStatus: 'current', evidenceIds: ['evidence-allowed'], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null,
      rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' };
    const input = { request: { ...initial.request, reviewPolicy: 'model_semantics_v1' }, sourceContext: {
      evidenceCatalog: [{ id: 'evidence-allowed' }]
    }, targetNodes: [
      { id: claimId, node: claim },
      { id: questionId, node: { id: questionId, question: '合成问句', whyItMatters: '合成理由',
        relatedClaimIds: [], evidenceIds: [] } },
      { id: knowledgeId, node: { id: knowledgeId, title: '后组书目', organization: '合成机构',
        url: 'https://example.org/synthetic', origin: 'catalog', supports: '合成范围' } }
    ] };
    const sent: string[][] = [];
    const result = await createCompleteFocusedReviewer(async ({ prompt, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const request = readRequest(prompt);
      const output = outputFor(request);
      sent.push(request.targets);
      if (request.coverageRecovery) {
        expect(request.coverageRecovery.unreviewedDependencyTargetIds).toEqual([claimId]);
        expect(request.coverageRecovery.readOnlyDecisions.map(({ decision }: { decision: { targetId: string } }) =>
          decision.targetId)).toEqual([questionId]);
      }
      if (request.targets.includes(claimId) && (!request.coverageRecovery || repeatInvalidReference)) {
        output.results[0] = { targetId: claimId, verdict: 'replace', reason: '合成前向引用。',
          replacement: { nodeType: 'claim', value: { ...claim, knowledgeSourceIds: [knowledgeId] } } };
      }
      return { threadId: `group-${sent.length}`, turnId: 'one', output };
    }, { maxOutputTargets: 2 })(input);
    expect(sent).toEqual([[claimId, questionId], [claimId], ...(repeatInvalidReference ? [] : [[knowledgeId]])]);
    if (repeatInvalidReference) expect(result).toEqual({ ok: false, reason: 'focused_review_partition_dependency_changed' });
    else expect(result.ok && result.receipts.map(receipt => receipt.results.map(item => item.targetId)))
      .toEqual([[questionId], [claimId], [knowledgeId]]);
  });

  it('分组回包格式已知失败时只补发该组，重进可复用成功组和失败终态', async () => {
    const initial = inputFor(9);
    const input = { ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1' } };
    const cache = new Map<string, unknown>();
    const sends: Array<{ targets: string[]; retry: boolean }> = [];
    const review = () => createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const signature = stableHash({ prompt, outputSchema });
      return runCheckpointedAssessmentTurn({ signature, preserveStructuredFailure: true,
        read: () => cache.get(signature), save: (state) => { cache.set(signature, structuredClone(state)); },
        assertActive: () => {}, run: async () => {
          const request = readRequest(prompt);
          const retry = Boolean(request.formatRecovery);
          sends.push({ targets: request.targets, retry });
          if (request.partitionReview.groupIndex === 1 && !retry) throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
          return { threadId: `synthetic-${sends.length}`, turnId: 'one', output: outputFor(request) };
        } });
    })(input);
    expect((await review()).ok).toBe(true);
    expect((await review()).ok).toBe(true);
    expect(sends.map(send => send.retry)).toEqual([false, false, true]);
    expect([...sends[0]!.targets, ...sends[1]!.targets]).toEqual(initial.request.targets);
    expect(sends[2]!.targets).toEqual(sends[1]!.targets);
    expect([...cache.values()]).toContainEqual(expect.objectContaining({
      phase: 'structured_output_failed', failureCode: 'CODEX_STRUCTURED_OUTPUT_INVALID', response: null
    }));
  });

  it.each(['CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_CONTEXT_WINDOW_EXCEEDED'])(
    '确认容量失败 %s 后只拆失败组，重启复用失败终态及所有完整回执', async (failureCode) => {
      const initial = inputFor(5);
      const cache = new Map<string, unknown>();
      const sends: string[][] = [];
      const review = () => createCompleteFocusedReviewer(async ({ prompt, outputSchema, resumeOnly }) => {
        if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
        const signature = stableHash({ prompt, outputSchema });
        return runCheckpointedAssessmentTurn({ signature, preserveStructuredFailure: true, preserveContextLimit: true,
          read: () => cache.get(signature), save: state => { cache.set(signature, structuredClone(state)); },
          assertActive: () => {}, run: async () => {
            const request = readRequest(prompt);
            sends.push(request.targets);
            if (request.targets.join(',') === 'target-2,target-3') throw new Error(failureCode);
            return { threadId: 'synthetic', turnId: String(sends.length), output: outputFor(request) };
          } });
      }, { maxOutputTargets: 2 })({ ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1' } });
      const result = await review();
      expect(result.ok && result.review.results.map(result => result.targetId)).toEqual(initial.request.targets);
      expect(await review()).toEqual(result);
      expect(sends).toEqual([['target-0', 'target-1'], ['target-2', 'target-3'], ['target-2'], ['target-3'], ['target-4']]);
    });

  it('单个不可再分的复核目标超出输入容量时保留失败，不重复发送', async () => {
    const initial = inputFor(1);
    let sends = 0;
    const result = await createCompleteFocusedReviewer(async ({ resumeOnly }) => {
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      sends += 1;
      throw new Error('MEMBER_ASSESSMENT_INPUT_TOO_LARGE');
    })({ ...initial, request: { ...initial.request, reviewPolicy: 'model_semantics_v1' } });
    expect(result).toEqual({ ok: false, reason: 'focused_review_capacity_incomplete' });
    expect(sends).toBe(1);
  });

  it('结论与知识来源可一起复核，知识来源只允许确认或暂缓且不能改写', async () => {
    const initial = inputFor(2);
    const claim: HealthClaim = { id: initial.request.targets[0]!, topicKey: 'synthetic-topic', systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
      temporalStatus: 'current', evidenceIds: ['synthetic-evidence'], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'retrieved', knowledgeSourceIds: [initial.request.targets[1]!], criteriaBasis: null,
      rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' };
    const knowledge = { id: initial.request.targets[1]!, title: '合成官方资料', organization: '合成机构',
      url: 'https://example.org/synthetic', origin: 'retrieved', supports: '合成说明。' };
    const input = { ...initial, targetNodes: [{ id: claim.id, node: claim }, { id: knowledge.id, node: knowledge }] };
    let calls = 0;
    const result = await createCompleteFocusedReviewer(async ({ prompt, outputSchema }) => {
      calls++;
      const schema = toCodexOutputSchema(outputSchema) as {
        properties: { results: { items: { anyOf: Array<{ properties: Record<string, unknown> }> } } }
      };
      const branch = schema.properties.results.items.anyOf.find(item =>
        (item.properties.targetId as { const: string }).const === knowledge.id);
      expect(branch?.properties.verdict).toMatchObject({ enum: ['pass', 'hold'] });
      expect(branch?.properties.replacement).toEqual({ type: 'null' });
      return { threadId: 'synthetic', turnId: '1', output: outputFor(readRequest(prompt)) };
    })(input);
    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
    if (result.ok) expect(result.review.results.map(item => item.targetId)).toEqual(initial.request.targets);
  });

  it('真实59个结论的限定补丁契约与完整指南按容量分组，每个目标和指南尾部均被实际复核', async () => {
    const initial = inputFor(59);
    const node = (id: string): HealthClaim => ({ id, topicKey: id, systemIds: ['cardiovascular'],
      kind: 'interpretation', text: '合成解释。', diseaseName: null, diagnosticStatus: null,
      temporalStatus: 'current', evidenceIds: [`evidence:${id}`], counterEvidenceIds: [], trendIds: [],
      knowledgeBasis: 'model_general', knowledgeSourceIds: [], criteriaBasis: null,
      rationale: '合成依据。', materialUncertainty: null, consequenceLevel: 'routine' });
    const guideline = { id: 'synthetic-guideline', content: `${'a'.repeat(95_000)}尾部必要条件` };
    const input = { ...initial, sourceContext: { retrievedKnowledge: [guideline] },
      targetNodes: initial.request.targets.map(id => ({ id, node: node(id) })) };
    const seen: string[] = [];
    let calls = 0;
    const result = await createCompleteFocusedReviewer(async ({ prompt, outputSchema }) => {
      calls++;
      expect(prompt.length + JSON.stringify(outputSchema).length).toBeLessThanOrEqual(300_000);
      const context = prompt.includes('\nREVIEW_MATERIAL=')
        ? expandReviewMaterial<{ sourceContext: { retrievedKnowledge: unknown } }>(JSON.parse(prompt.split('\nREVIEW_MATERIAL=')[1]!)).sourceContext
        : JSON.parse(prompt.split('SOURCE_CONTEXT=')[1]!.split('\nTARGET_NODES=')[0]!);
      expect(context.retrievedKnowledge).toEqual([guideline]);
      const request = readRequest(prompt);
      seen.push(...request.targets);
      return { threadId: `group-${calls}`, turnId: 'synthetic', output: outputFor(request) };
    }, { maxRequestChars: 300_000 })(input);
    expect(result.ok).toBe(true);
    expect(calls).toBeGreaterThan(1);
    expect(seen).toEqual(initial.request.targets);
    expect(new Set(seen).size).toBe(59);
  });

  it('59个目标只返1个时精确补58，原回执与补核独立留证，保留完整来源', async () => {
    const input = inputFor(59);
    const requests: ReturnType<typeof readRequest>[] = [];
    const reviewer = createCompleteFocusedReviewer(async ({ prompt, allowWebSearch }) => {
      expect(allowWebSearch).toBe(false);
      const request = readRequest(prompt);
      requests.push(request);
      expect(JSON.parse(prompt.split('SOURCE_CONTEXT=')[1]!.split('\nTARGET_NODES=')[0]!)).toEqual(input.sourceContext);
      expect(JSON.parse(prompt.split('TARGET_NODES=')[1]!).map((item: { id: string }) => item.id)).toEqual(request.targets);
      const output = outputFor(request);
      if (requests.length === 1) output.results = output.results.slice(0, 1);
      return { threadId: `thread-${requests.length}`, turnId: `turn-${requests.length}`, output };
    }, { maxOutputTargets: 64 });
    const outcome = await reviewer(input);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(requests).toHaveLength(2);
    expect(requests[1].targets).toEqual(input.request.targets.slice(1));
    expect(outcome.review.results.map((result) => result.targetId)).toEqual(input.request.targets);
    expect(outcome.receipts.map((receipt) => [receipt.response.threadId, receipt.results.length]))
      .toEqual([['thread-1', 1], ['thread-2', 58]]);
    expect(requests[1].coverageRecovery.completedReceipt).toEqual({ threadId: 'thread-1', turnId: 'turn-1',
      outputHash: stableHash(outcome.receipts[0]!.response.output) });
  });

  it('补核冻结已有pass/hold/replace，缩窄替换权限，不重新评判已收到目标', async () => {
    const input = { ...inputFor(4), request: { ...inputFor(4).request,
      knowledgeOnlyTargetIds: ['target-0', 'target-3'],
      rebuiltSystemStatusRestorations: [{ targetId: 'target-1' }, { targetId: 'target-3' }],
      actionDependencyRebindings: [{ targetId: 'target-2' }, { targetId: 'target-3' }] } };
    const first = outputFor(input.request);
    first.results = first.results.slice(0, 3);
    first.results[1]!.verdict = 'hold';
    first.results[2] = { ...first.results[2]!, verdict: 'replace', replacement: { nodeType: 'question', value: {
      id: 'target-2', question: '是否有合成背景？', whyItMatters: '帮助理解。', relatedClaimIds: [], evidenceIds: []
    } } };
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      const request = readRequest(prompt);
      calls++;
      if (calls === 1) return { threadId: 'original', turnId: '1', output: first };
      expect(request.targets).toEqual(['target-3']);
      expect(request.knowledgeOnlyTargetIds).toEqual(['target-3']);
      expect(request.rebuiltSystemStatusRestorations).toEqual([{ targetId: 'target-3' }]);
      expect(request.actionDependencyRebindings).toEqual([{ targetId: 'target-3' }]);
      expect(request.coverageRecovery.readOnlyDecisions.map((item: { decision: unknown }) => item.decision)).toEqual(first.results);
      return { threadId: 'supplement', turnId: '2', output: outputFor(request) };
    })(input);
    expect(outcome.ok && outcome.review.results.slice(0, 3)).toEqual(first.results);
  });

  it.each(['duplicate', 'unknown', 'person', 'signature', 'schema'] as const)('首次%s错误立即拒绝，不能通过补核洗掉', async (mutation) => {
    const input = inputFor();
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async () => {
      calls++;
      const output = outputFor(input.request);
      if (mutation === 'duplicate') output.results[1] = output.results[0]!;
      if (mutation === 'unknown') output.results[0]!.targetId = 'outside';
      if (mutation === 'person') output.personId = 'other-member';
      if (mutation === 'signature') output.inputSignature = 'other-signature';
      return { threadId: 'test', turnId: '1', output: mutation === 'schema' ? {} : output };
    })(input);
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it.each(['missing', 'duplicate', 'unknown', 'completed', 'person', 'signature'] as const)('补核%s仍拒绝，不再请求第三次', async (mutation) => {
    const input = inputFor();
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      calls++;
      const output = outputFor(readRequest(prompt));
      if (calls === 1) output.results = output.results.slice(0, 1);
      else {
        if (mutation === 'missing') output.results = [];
        if (mutation === 'duplicate') output.results[1] = output.results[0]!;
        if (mutation === 'unknown') output.results[0]!.targetId = 'outside';
        if (mutation === 'completed') output.results[0]!.targetId = 'target-0';
        if (mutation === 'person') output.personId = 'other-member';
        if (mutation === 'signature') output.inputSignature = 'other-signature';
      }
      return { threadId: 'test', turnId: String(calls), output };
    })(input);
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(2);
    if (mutation === 'missing') expect(outcome).toEqual({ ok: false, reason: 'focused_review_coverage_incomplete' });
  });

  it('各复核阶段共享一次补核预算，重启从完整请求缓存重放后也不新增补核', async () => {
    let cache = new Map<string, unknown>();
    let sends = 0;
    const create = () => createCompleteFocusedReviewer(async ({ prompt, outputSchema }) => {
      const signature = stableHash({ prompt, outputSchema });
      return runCheckpointedAssessmentTurn({ signature, read: () => cache.get(signature),
        save: (state) => cache.set(signature, structuredClone(state)), assertActive: () => {}, run: async () => {
          sends++;
          const request = readRequest(prompt);
          const output = outputFor(request);
          if (!request.coverageRecovery) output.results = output.results.slice(0, 1);
          return { threadId: `thread-${sends}`, turnId: '1', output };
        } });
    });
    const firstStage = inputFor();
    const laterStage = { ...firstStage, request: { ...firstStage.request, recoveryMode: 'final_habit_premises' } };
    let reviewer = create();
    expect((await reviewer(firstStage)).ok).toBe(true);
    expect(await reviewer(laterStage)).toEqual({ ok: false, reason: 'focused_review_coverage_incomplete' });
    expect(sends).toBe(3);
    cache = new Map(JSON.parse(JSON.stringify([...cache])));
    reviewer = create();
    expect((await reviewer(firstStage)).ok).toBe(true);
    expect(await reviewer(laterStage)).toEqual({ ok: false, reason: 'focused_review_coverage_incomplete' });
    expect(sends).toBe(3);
  });

  it.each(['CODEX_CONNECTION_FAILED', 'JOB_CANCELLED', 'CONSENT_REVOKED'])('补核%s保留原异常，不降级为缺少医学支持', async (message) => {
    const cause = new Error(message);
    let calls = 0;
    try {
      await createCompleteFocusedReviewer(async ({ prompt }) => {
        if (++calls === 2) throw cause;
        const output = outputFor(readRequest(prompt));
        output.results = [];
        return { threadId: 'test', turnId: '1', output };
      })(inputFor());
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FocusedReviewCoverageRecoveryError);
      expect((error as Error).cause).toBe(cause);
    }
  });

  it('运行时schema转换保留精确条数、目标枚举、成员和输入，恢复可选字段不删除回执', () => {
    const input = inputFor(59);
    const schema = focusedReviewOutputSchema(input.request);
    const wire = toCodexOutputSchema(schema);
    const properties = wire.properties as Record<string, Record<string, unknown>>;
    expect(properties.personId).toMatchObject({ const: input.request.personId });
    expect(properties.inputSignature).toMatchObject({ const: input.request.inputSignature });
    expect(properties.results).toMatchObject({ minItems: 59, maxItems: 59,
      items: { properties: { targetId: { enum: input.request.targets } } } });
    const output = outputFor(input.request);
    const restored = restoreCodexOptionalFields({ ...output,
      results: output.results.map((result) => ({ ...result, evidenceResolutionProofs: null })) }, schema);
    expect(restored).toEqual(output);
  });
});
