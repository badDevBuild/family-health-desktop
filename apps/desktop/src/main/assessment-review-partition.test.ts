import { describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import type { ClinicalFocusedReviewV1 } from '@contracts';
import { createCompleteFocusedReviewer, FocusedReviewCoverageRecoveryError } from './assessment-review-coverage.js';
import { orderedReviewComponents, projectReviewGroup, scopeReviewGroupSources, type ReviewInput } from './assessment-review-partition.js';
import { expandReviewMaterial } from './assessment-review-transport.js';
import { runCheckpointedAssessmentTurn } from './assessment-turn-checkpoint.js';

function fixture(): ReviewInput {
  const nodes = [
    { id: 'overview', node: { id: 'overview', claimIds: ['claim-a', 'claim-b'], actionIds: ['action'], evidenceIds: ['ea', 'eb'] } },
    { id: 'action', node: { id: 'action', claimIds: ['claim-a', 'claim-b'], evidenceIds: ['ea', 'eb'] } },
    { id: 'claim-a', node: { id: 'claim-a', text: '合成第一系统解释', evidenceIds: ['ea'] } },
    { id: 'claim-b', node: { id: 'claim-b', text: '合成第二系统解释', evidenceIds: ['eb'] } }
  ];
  return { request: { personId: 'synthetic-person', inputSignature: 'a'.repeat(64), targets: nodes.map((item) => item.id) },
    targetNodes: nodes, sourceContext: { evidenceCatalog: [
      { id: 'ea', observationId: 'oa', quote: '合成来源甲'.repeat(6_000) },
      { id: 'eb', observationId: 'ob', quote: '合成来源乙'.repeat(6_000) }
    ], factTimes: [{ observationId: 'oa', role: 'examined' }, { observationId: 'ob', role: 'reported' }],
    factContexts: [{ observationId: 'oa', bodySite: 'left' }, { observationId: 'ob', bodySite: 'right' }],
    reportBackground: [{ quote: '共同条件', evidenceIds: [] }], knowledge: [], criteriaSets: [] } };
}
function parse(prompt: string) {
  const request = JSON.parse(prompt.split('REVIEW_REQUEST=')[1]!.split('\n')[0]!);
  const material = prompt.includes('REVIEW_MATERIAL=')
    ? expandReviewMaterial<{ sourceContext: Record<string, unknown>; targetNodes: Array<{ id: string; node: unknown }> }>(
      JSON.parse(prompt.split('REVIEW_MATERIAL=')[1]!))
    : { sourceContext: JSON.parse(prompt.split('SOURCE_CONTEXT=')[1]!.split('\nTARGET_NODES=')[0]!),
      targetNodes: JSON.parse(prompt.split('TARGET_NODES=')[1]!) };
  return { request, ...material };
}
const output = (request: ReviewInput['request']): ClinicalFocusedReviewV1 => ({ schemaVersion: 1,
  personId: request.personId, inputSignature: request.inputSignature,
  results: request.targets.map((targetId) => ({ targetId, verdict: 'pass', reason: '合成复核', replacement: null })) });

function separatedFixture() {
  const input = fixture();
  for (let i = 0; i < 4; i++) {
    const id = `separate-${i}`;
    input.request.targets.splice(3, 0, id);
    input.targetNodes.push({ id, node: { id, evidenceIds: [id] } });
    (input.sourceContext as { evidenceCatalog: unknown[] }).evidenceCatalog.push({ id, observationId: id,
      quote: `独立完整来源${i}`.repeat(6_000) });
  }
  return input;
}

describe('复核容量与跨系统依赖', () => {
  it('启用来源收窄后仍先复用旧的固定目标回包，已审组不再次发送', async () => {
    const input = fixture();
    input.request.reviewPolicy = 'model_semantics_v1';
    const cached = new Map<string, { threadId: string; turnId: string; output: ClinicalFocusedReviewV1 }>();
    let sends = 0;
    const review = (scopeSources: boolean) => createCompleteFocusedReviewer(async ({ resumeOnly, ...modelInput }) => {
      const signature = stableHash(modelInput);
      const saved = cached.get(signature);
      if (saved) return saved;
      if (resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      sends++;
      const response = { threadId: 'old-group', turnId: String(sends), output: output(parse(modelInput.prompt).request) };
      cached.set(signature, response);
      return response;
    }, { compactContext: true, scopeSources, maxOutputTargets: 2 })(input);
    const original = await review(false);
    expect(original.ok).toBe(true);
    expect(sends).toBe(2);
    expect(await review(true)).toEqual(original);
    expect(sends).toBe(2);
  });
  it('本组保留关联报告、前组反证、身份和全批待核目录，整份总述保留全部报告背景', () => {
    const targetNodes = [{ id: 'action', node: { id: 'action', evidenceIds: ['first'] } }];
    const request = { personId: 'synthetic-person', inputSignature: 'a'.repeat(64), targets: ['action'] };
    const refs = [
      { id: 'first', documentId: 'a', quote: '原文甲' },
      { id: 'counter', documentId: 'b', quote: '反证乙' },
      { id: 'a-bg', documentId: 'a', quote: '原有检查条件甲' },
      { id: 'b-bg', documentId: 'b', quote: '原有检查条件乙' },
      { id: 'other-bg', documentId: 'c', quote: '仅适用于第三份原件' },
      { id: 'demographic', documentId: 'c', quote: '年龄：42岁' }
    ];
    const sourceContext = {
      evidenceCatalog: refs,
      readOnlyNodes: [{ id: 'claim', node: { counterEvidenceIds: ['counter'] } }],
      factTimes: [{ observationId: 'obs-b', sourceTime: { value: '2025-01-15', role: 'report_issued' } }],
      factContexts: [{ observationId: 'obs-b', method: '原检查方法', clinicalContext: { conditions: [{ quote: '带条件' }] } }],
      reportBackground: refs.slice(2).map(ref => ({ documentId: ref.documentId, quote: ref.quote, sourceRole: 'context', evidenceIds: [ref.id] })),
      unresolvedScope: { scopes: [{ documentId: 'c', affectedItemNames: ['待核项'] }], acceptedReports: [] }
    };
    const result = scopeReviewGroupSources({ request, sourceContext, targetNodes }).sourceContext as typeof sourceContext;
    expect(result).toEqual({ ...sourceContext, evidenceCatalog: refs.filter(ref => ref.id !== 'other-bg'),
      reportBackground: sourceContext.reportBackground.filter(row => !row.evidenceIds.includes('other-bg')) });
    expect(scopeReviewGroupSources({ request: { ...request, targets: ['overview'] }, sourceContext, targetNodes }).sourceContext).toEqual(sourceContext);
  });
  it('输入很小但目标过多仍分组，完整保留跨系统前提和回执，已完成组跨进程复用', async () => {
    const input = fixture();
    input.sourceContext = { evidenceCatalog: [{ id: 'ea', observationId: 'oa', quote: '来源甲' },
      { id: 'eb', observationId: 'ob', quote: '来源乙' }], reportBackground: [{ quote: '共同完整条件' }] };
    let cache = new Map<string, unknown>(); const sent: string[][] = []; let readonlyProbes = 0;
    const make = () => createCompleteFocusedReviewer(async turn => {
      const { resumeOnly, ...modelInput } = turn;
      const signature = stableHash(modelInput);
      return runCheckpointedAssessmentTurn({ signature, ...(resumeOnly ? { resumeOnly } : {}),
        read: () => cache.get(signature), save: state => { cache.set(signature, state); }, assertActive: () => {},
        run: async () => {
          if (resumeOnly) { readonlyProbes++; throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED'); }
          const parsed = parse(turn.prompt); sent.push(parsed.request.targets);
          if (parsed.request.targets.includes('action')) {
            expect((parsed.sourceContext.evidenceCatalog as Array<{ id: string }>).map(ref => ref.id)).toEqual(['ea', 'eb']);
            expect(parsed.request.partitionReview.readOnlyDecisions).toHaveLength(2);
          }
          expect(parsed.sourceContext.reportBackground).toEqual([{ quote: '共同完整条件' }]);
          return { threadId: `group-${sent.length}`, turnId: 'done', output: output(parsed.request) };
        } });
    }, { maxOutputTargets: 2 });
    const first = await make()(input);
    expect(first.ok).toBe(true); expect(sent).toEqual([['claim-a', 'claim-b'], ['action', 'overview']]);
    cache = new Map(JSON.parse(JSON.stringify([...cache])));
    expect(await make()(input)).toEqual(first);
    // 每次先核实原整组及两个旧分组签名；新格式已完成回包仍直接复用。
    expect(sent).toHaveLength(2); expect(readonlyProbes).toBe(6);
  });
  it('旧整组已有完整回包时只复用，不因新输出分组重新复核', async () => {
    let actual = 0;
    const input = fixture();
    const result = await createCompleteFocusedReviewer(async turn => {
      expect(turn.resumeOnly).toBe(true); actual++;
      return { threadId: 'old-thread', turnId: 'old-turn', output: output(parse(turn.prompt).request) };
    }, { maxOutputTargets: 2 })(input);
    expect(result.ok).toBe(true); expect(actual).toBe(1);
    if (result.ok) expect(result.receipts[0]!.response.threadId).toBe('old-thread');
  });
  it('无恢复授权的未知旧请求停止，单个强连通组过大也不拆开或偷偷重发', async () => {
    await expect(createCompleteFocusedReviewer(async () => { throw new Error('CODEX_START_STATE_UNKNOWN'); },
      { maxOutputTargets: 1 })(fixture())).rejects.toMatchObject({ cause: new Error('CODEX_START_STATE_UNKNOWN') });
    const input = fixture();
    input.targetNodes[2]!.node = { id: 'claim-a', relatedClaimIds: ['claim-b'] };
    input.targetNodes[3]!.node = { id: 'claim-b', relatedClaimIds: ['claim-a'] };
    let sends = 0;
    const result = await createCompleteFocusedReviewer(async turn => {
      if (!turn.resumeOnly) sends++;
      throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    }, { maxOutputTargets: 1 })(input);
    expect(result).toEqual({ ok: false, reason: 'focused_review_capacity_incomplete' });
    expect(sends).toBe(0);
  });
  it('前提先于行动和总述，跨系统允许补边与循环均参与完整顺序', () => {
    const input = fixture();
    expect(orderedReviewComponents(input)).toEqual([['claim-a'], ['claim-b'], ['action'], ['overview']]);
    input.targetNodes[2]!.node = { id: 'claim-a', relatedClaimIds: ['claim-b'] };
    input.request.actionDependencyRebindings = [{ targetId: 'claim-b', allowedClaimIds: ['claim-a'] }];
    expect(orderedReviewComponents(input)).toEqual([['claim-a', 'claim-b'], ['action'], ['overview']]);
  });

  it('局部分组包含完整引用和反证，后组读取前组替换后的前提，保留所有共同条件', () => {
    const input = fixture();
    const replacement = { id: 'claim-a', question: '合成新前提', whyItMatters: '合成说明', relatedClaimIds: [], evidenceIds: ['ea'] };
    const decision: ClinicalFocusedReviewV1['results'][number] = { targetId: 'claim-a', verdict: 'replace', reason: '合成',
      replacement: { nodeType: 'question', value: replacement } };
    const group = projectReviewGroup(input, ['action'], [decision], 1);
    expect(group.request.targets).toEqual(['action']);
    expect(group.sourceContext).toMatchObject({ evidenceCatalog: (input.sourceContext as Record<string, unknown>).evidenceCatalog,
      readOnlyNodes: expect.arrayContaining([{ id: 'claim-a', node: replacement }]),
      reportBackground: [{ quote: '共同条件', evidenceIds: [] }] });
    const single = projectReviewGroup(input, ['claim-a'], [], 0);
    expect((single.sourceContext as { evidenceCatalog: unknown[] }).evidenceCatalog).toHaveLength(1);
  });

  it('大请求分组完整覆盖，回执分别保留，跨进程重放不重新发送', async () => {
    const input = fixture();
    // 行动的两侧来源必须同时存在，预算允许它完整读取；额外独立目标触发分组。
    for (let i = 0; i < 8; i++) {
      const id = `independent-${i}`;
      input.request.targets.push(id);
      input.targetNodes.push({ id, node: { id, evidenceIds: [id] } });
      (input.sourceContext as { evidenceCatalog: unknown[] }).evidenceCatalog.push({ id, observationId: id, quote: `合成独立${i}`.repeat(6_000) });
    }
    const requested: string[][] = [];
    let cache = new Map<string, unknown>();
    const create = () => createCompleteFocusedReviewer(async (turn) => {
      expect(turn.prompt.length + JSON.stringify(turn.outputSchema).length).toBeLessThanOrEqual(120_000);
      const signature = stableHash(turn);
      return runCheckpointedAssessmentTurn({ signature, read: () => cache.get(signature), save: (state) => cache.set(signature, state),
        assertActive: () => {}, run: async () => {
          const { request, sourceContext } = parse(turn.prompt);
          requested.push(request.targets);
          if (request.targets.includes('action')) expect((sourceContext.evidenceCatalog as Array<{ id: string }>).map(x => x.id))
            .toEqual(expect.arrayContaining(['ea', 'eb']));
          return { threadId: `thread-${requested.length}`, turnId: '1', output: output(request) };
        } });
    }, { maxRequestChars: 120_000 });
    const first = await create()(input);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.reason);
    expect(requested.length).toBeGreaterThan(1);
    expect(first.review.results.map(x => x.targetId).sort()).toEqual([...input.request.targets].sort());
    expect(first.receipts).toHaveLength(requested.length);
    const calls = requested.length;
    cache = new Map(JSON.parse(JSON.stringify([...cache])));
    expect(await create()(input)).toEqual(first);
    expect(requested).toHaveLength(calls);
  });

  it('单个完整前提仍过大时明确停止，不截断来源或发送探针', async () => {
    const input = fixture();
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async () => { calls++; throw new Error('UNEXPECTED_SEND'); },
      { maxRequestChars: 40_000 })(input);
    expect(outcome).toEqual({ ok: false, reason: 'focused_review_capacity_incomplete' });
    expect(calls).toBe(0);
  });

  it.each(['replace', 'hold'] as const)('前组%s后的真实前提传给跨系统行动，旧值不能复活', async (verdict) => {
    const input = separatedFixture();
    let priorSeen = false, actionChecked = false;
    const replacement = { id: 'claim-a', question: '合成修正后的前提', whyItMatters: '完整保留条件',
      relatedClaimIds: [], evidenceIds: ['ea'] };
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      const parsed = parse(prompt), response = output(parsed.request);
      if (parsed.request.targets.includes('claim-a')) {
        expect(parsed.request.targets).not.toContain('action');
        priorSeen = true;
        response.results = response.results.map((result) => result.targetId === 'claim-a'
          ? { ...result, verdict, replacement: verdict === 'hold' ? null : { nodeType: 'question', value: replacement } }
          : result);
      }
      if (parsed.request.targets.includes('action')) {
        expect(priorSeen).toBe(true);
        actionChecked = true;
        const prior = parsed.request.partitionReview.readOnlyDecisions.find((entry: { decision: { targetId: string } }) =>
          entry.decision.targetId === 'claim-a');
        expect(prior.decision.verdict).toBe(verdict);
        const nodes = parsed.sourceContext.readOnlyNodes as Array<{ id: string; node: unknown }>;
        if (verdict === 'replace') expect(nodes.find((node) => node.id === 'claim-a')?.node).toEqual(replacement);
        else expect(nodes.map((node) => node.id)).not.toContain('claim-a');
        expect((parsed.sourceContext.evidenceCatalog as Array<{ id: string }>).map((source) => source.id))
          .toEqual(expect.arrayContaining(['ea', 'eb']));
      }
      return { threadId: 'group', turnId: String(actionChecked), output: response };
    }, { maxRequestChars: 120_000 })(input);
    expect(outcome.ok).toBe(true);
    expect(actionChecked).toBe(true);
  });

  it.each(['CODEX_CONNECTION_FAILED', 'JOB_CANCELLED', 'CONSENT_REVOKED'])('后续分组%s立即停下，不返回可发布部分结果', async (message) => {
    const cause = new Error(message);
    let calls = 0;
    await expect(createCompleteFocusedReviewer(async ({ prompt }) => {
      if (++calls === 2) throw cause;
      return { threadId: 'group', turnId: '1', output: output(parse(prompt).request) };
    }, { maxRequestChars: 120_000 })(separatedFixture())).rejects.toMatchObject({
      name: 'Error', message: new FocusedReviewCoverageRecoveryError(cause).message, cause
    });
    expect(calls).toBe(2);
  });

  it('分组共享一次缺回执补核预算，第二组再次缺回执时拒绝，不继续补核', async () => {
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      calls++;
      const { request } = parse(prompt), response = output(request);
      if (!request.coverageRecovery) response.results = [];
      return { threadId: 'group', turnId: String(calls), output: response };
    }, { maxRequestChars: 120_000 })(separatedFixture());
    expect(outcome).toEqual({ ok: false, reason: 'focused_review_coverage_incomplete' });
    expect(calls).toBe(3);
  });

  it('达到分组上限保留未完成状态，不返回局部成功', async () => {
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      calls++;
      return { threadId: 'group', turnId: '1', output: output(parse(prompt).request) };
    }, { maxRequestChars: 120_000, maxPartitionGroups: 1 })(separatedFixture());
    expect(outcome).toEqual({ ok: false, reason: 'focused_review_partition_budget_exhausted' });
    expect(calls).toBe(1);
  });

  it('先组替换不能引入尚未核对的后组前提，即使后组之后可能pass也不能提前背书', async () => {
    let calls = 0;
    const outcome = await createCompleteFocusedReviewer(async ({ prompt }) => {
      calls++;
      const { request } = parse(prompt), response = output(request);
      response.results = response.results.map((result) => result.targetId === 'claim-a' ? {
        ...result, verdict: 'replace', replacement: { nodeType: 'question', value: {
          id: 'claim-a', question: '合成问句', whyItMatters: '合成说明', relatedClaimIds: ['claim-b'], evidenceIds: ['ea']
        } }
      } : result);
      return { threadId: 'group', turnId: '1', output: response };
    }, { maxRequestChars: 120_000 })(separatedFixture());
    expect(outcome).toEqual({ ok: false, reason: 'focused_review_partition_dependency_changed' });
    expect(calls).toBe(1);
  });

  it('输入目标缺失、重复或空节点在容量规划前拒绝，不向模型发送', async () => {
    for (const mutate of [
      (input: ReviewInput) => { input.request.targets.push(input.request.targets[0]!); },
      (input: ReviewInput) => { input.targetNodes.pop(); },
      (input: ReviewInput) => { input.targetNodes[0]!.node = null; }
    ]) {
      const input = separatedFixture();
      mutate(input);
      expect(await createCompleteFocusedReviewer(async () => { throw new Error('UNEXPECTED_SEND'); },
        { maxRequestChars: 120_000 })(input)).toEqual({ ok: false, reason: 'FOCUSED_REVIEW_COVERAGE_MISMATCH' });
    }
  });
});
