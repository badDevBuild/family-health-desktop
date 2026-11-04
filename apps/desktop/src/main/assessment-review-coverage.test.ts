import { describe, expect, it } from 'vitest';
import type { ClinicalFocusedReviewV1, HealthClaim } from '@contracts';
import { stableHash } from '@core';
import { createCompleteFocusedReviewer, focusedReviewOutputSchema, FocusedReviewCoverageRecoveryError } from './assessment-review-coverage.js';
import { runCheckpointedAssessmentTurn } from './assessment-turn-checkpoint.js';
import { restoreCodexOptionalFields, toCodexOutputSchema } from './structured-output-schema.js';
import { expandReviewMaterial } from './assessment-review-transport.js';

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
