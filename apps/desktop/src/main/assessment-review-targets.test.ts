import { describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import { createCompleteFocusedReviewer, focusedReviewOutputSchema } from './assessment-review-coverage.js';
import { FOCUSED_REVIEW_TARGET_FORMAT, materializeFocusedReviewEdits, focusedReviewPatchBinding } from './assessment-review-edits.js';
import { toCodexOutputSchema } from './structured-output-schema.js';

const inputFor = (count: number) => {
  const targets = Array.from({ length: count }, (_, i) => `question-${i}`);
  return { request: { personId: 'synthetic-member', inputSignature: 'a'.repeat(64), targets },
    sourceContext: { identity: { personId: 'synthetic-member' }, familyContext: '完整家庭背景',
      retrievedKnowledge: [{ content: '完整来源及尾部条件' }] },
    targetNodes: targets.map(id => ({ id, node: { id, question: '合成待问事项', whyItMatters: '合成条件', relatedClaimIds: [], evidenceIds: [] } })) };
};
const readRequest = (prompt: string) => JSON.parse(prompt.split('REVIEW_REQUEST=')[1]!.split('\n')[0]!);
const legacyOutput = (request: ReturnType<typeof inputFor>['request']) => ({
  schemaVersion: 1, personId: request.personId, inputSignature: request.inputSignature,
  results: request.targets.map(targetId => ({ targetId, verdict: 'pass', reason: '合成核查', replacement: null }))
});
const wireOutput = (request: ReturnType<typeof inputFor>['request']) => {
  const { results, ...header } = legacyOutput(request);
  return { ...header, wireFormat: FOCUSED_REVIEW_TARGET_FORMAT,
    resultsByTarget: Object.fromEntries(results.map(result => [result.targetId, result])) };
};

describe('固定目标的P04传输', () => {
  it('每个目标使用独立且必填的契约，保留原引用权限和目标身份', () => {
    const input = inputFor(8);
    const wire = toCodexOutputSchema(focusedReviewOutputSchema(input.request, input, true)) as {
      properties: { resultsByTarget: { required: string[]; additionalProperties: boolean;
        properties: Record<string, { properties: { targetId: { const: string } } }> } }
    };
    const byTarget = wire.properties.resultsByTarget;
    expect(byTarget.required).toEqual(input.request.targets);
    expect(byTarget.additionalProperties).toBe(false);
    for (const id of input.request.targets) expect(byTarget.properties[id]!.properties.targetId.const).toBe(id);
    expect(materializeFocusedReviewEdits(wireOutput(input.request), input.targetNodes)).toEqual(legacyOutput(input.request));
  });

  it('只展开实际回包字段，保留原节点未改的条件及原始补丁审计', () => {
    const input = inputFor(1), original = input.targetNodes[0]!;
    const raw = wireOutput(input.request);
    const replacement = { nodeType: 'question', originalNodeHash: stableHash(original.node),
      edits: [{ field: 'question', value: '合成修正问句' }] };
    const output = { ...raw, resultsByTarget: { [original.id]: {
      ...raw.resultsByTarget[original.id], verdict: 'replace', replacement } } };
    const expanded = materializeFocusedReviewEdits(output, input.targetNodes);
    expect(expanded?.results[0]?.replacement?.value).toEqual({ ...original.node, question: '合成修正问句' });
    expect(focusedReviewPatchBinding(output, original.id)).toMatchObject({ fields: ['question'], patchHash: stableHash(replacement) });
    expect(materializeFocusedReviewEdits({ ...output, resultsByTarget: { wrong: output.resultsByTarget[original.id] } }, input.targetNodes)).toBeNull();
  });

  it('已有各组原始回包复用，失败组先核实，再用新格式；重入不重复发送', async () => {
    const input = inputFor(61);
    const saved = new Map<string, { threadId: string; turnId: string; output: unknown }>();
    let historicalGroups = 0;
    await expect(createCompleteFocusedReviewer(async turn => {
      const request = readRequest(turn.prompt);
      if (request.targets.length > 8) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      if (++historicalGroups === 8) throw new Error('CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED');
      const result = { threadId: `old-${historicalGroups}`, turnId: 'saved', output: legacyOutput(request) };
      saved.set(stableHash({ prompt: turn.prompt, outputSchema: turn.outputSchema }), result);
      return result;
    })(input)).rejects.toThrow('FOCUSED_REVIEW_COVERAGE_RECOVERY_INTERRUPTED');
    const oldHashes = new Map([...saved].map(([key, result]) => [key, stableHash(result)]));
    const sent: string[][] = [], probed: string[][] = [];
    const run = async (turn: { prompt: string; outputSchema: Record<string, unknown>; resumeOnly?: boolean }) => {
      const key = stableHash({ prompt: turn.prompt, outputSchema: turn.outputSchema });
      if (saved.has(key)) return saved.get(key)!;
      const request = readRequest(turn.prompt);
      if (turn.resumeOnly) { probed.push(request.targets); throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED'); }
      expect(turn.prompt).toContain('固定目标回包');
      expect(probed.some(ids => stableHash(ids) === stableHash(request.targets))).toBe(true);
      sent.push(request.targets);
      const result = { threadId: 'new-only', turnId: 'complete', output: wireOutput(request) };
      saved.set(key, result);
      return result;
    };
    const outcome = await createCompleteFocusedReviewer(run)(input);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw Error(outcome.reason);
    expect(sent).toEqual([input.request.targets.slice(56)]);
    expect(outcome.review.results.map(item => item.targetId)).toEqual(input.request.targets);
    expect(outcome.receipts.slice(0, 7).map(item => item.response.threadId)).toEqual(Array.from({ length: 7 }, (_, i) => `old-${i + 1}`));
    for (const [key, hash] of oldHashes) expect(stableHash(saved.get(key))).toBe(hash);
    expect((await createCompleteFocusedReviewer(run)(input)).ok).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it.each(['CODEX_START_STATE_UNKNOWN', 'CODEX_QUOTA_EXHAUSTED', 'ASSESSMENT_CHECKPOINT_INVALID'])(
    '%s不得通过新格式绕过，也不能发替代请求', async code => {
      let starts = 0;
      await expect(createCompleteFocusedReviewer(async turn => {
        if (!turn.resumeOnly) starts++;
        throw new Error(code);
      })(inputFor(2))).rejects.toThrow(code);
      expect(starts).toBe(0);
    });

  it.each(['missing', 'extra', 'crossed'] as const)('新回包%s目标不能假装全量成功', async mutation => {
    const input = inputFor(2);
    const result = await createCompleteFocusedReviewer(async turn => {
      if (turn.resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      const raw = wireOutput(input.request);
      if (mutation === 'missing') delete raw.resultsByTarget[input.request.targets[1]!];
      if (mutation === 'extra') raw.resultsByTarget.extra = { ...raw.resultsByTarget[input.request.targets[0]!]!, targetId: 'extra' };
      if (mutation === 'crossed') raw.resultsByTarget[input.request.targets[0]!]!.targetId = input.request.targets[1]!;
      return { threadId: 'synthetic', turnId: 'invalid', output: raw };
    })(input);
    expect(result.ok).toBe(false);
  });
});
