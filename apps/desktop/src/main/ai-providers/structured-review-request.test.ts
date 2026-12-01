import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stableHash, healthAccountFingerprint } from '@core';
import type { DirectOriginalReadingRepair } from '@contracts';
import type { AiApiProvider, ExtendedAiPreferences } from '../../../../../packages/contracts/src/ai-connection.js';
import { requestFitsTokenBudget, requestTokenBudget } from '../ai-request-budget.js';
import { focusedReviewOutputSchema } from '../assessment-review-coverage.js';
import { focusedReviewEditBindings, materializeFocusedReviewEdits } from '../assessment-review-edits.js';
import { FOCUSED_REVIEW_SOURCE_SCOPE } from '../assessment-review-partition.js';
import { CodexRuntimeManager } from '../codex-runtime.js';
import { compactFixedReviewItemSchemas, decodeDirectOriginalRepair, directOriginalFixedReviewWire, DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE,
  encodeDirectOriginalRepair } from '../direct-original-wire.js';
import { buildP04Prompt } from '../prompts/lean.js';
import { buildDirectOriginalRepairPrompt } from '../prompts/direct-original.js';
import { ApiKeyVault } from './api-key-vault.js';
import type { HttpJsonResponse, JsonHttpTransport } from './http-multimodal-client.js';
import { prepareDirectApiRequest } from './structured-review-request.js';

type JsonRecord = Record<string, unknown>;
type RequestBody = { generationConfig?: { responseJsonSchema?: JsonRecord; responseSchema?: JsonRecord;
  responseMimeType?: string; maxOutputTokens?: number };
  contents?: Array<{ parts: Array<{ text?: string; inlineData?: unknown }> }>;
  messages?: Array<{ content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
  response_format?: { type: string; json_schema?: { strict: boolean; schema: JsonRecord } };
  max_tokens?: number; max_completion_tokens?: number };
const providers = ['gemini', 'openai', 'openai_compatible'] as const;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function runtime(provider: AiApiProvider, transport: JsonHttpTransport) {
  const root = mkdtempSync(join(tmpdir(), 'fh-structured-review-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const aiPreferences = { connectionMode: 'direct_api', apiProvider: provider, modelId: 'synthetic-model',
    ...(provider === 'openai_compatible' ? { apiBaseUrl: 'https://example.test/v1' } : {}),
    reasoningEffort: 'medium' } satisfies ExtendedAiPreferences;
  const manager = new CodexRuntimeManager({
    executable: null, runtimeVersion: null, codexHome: join(root, 'home'), workingDirectory: root,
    apiKeyVault: new ApiKeyVault({ storageDir: join(root, 'vault'), safeStorage: null }),
    directApiTransport: transport
  });
  cleanups.push(() => manager.shutdown());
  const expectedAccountFingerprint = healthAccountFingerprint(manager.saveApiKey(aiPreferences, 'synthetic-test-key'));
  return { manager, root, aiPreferences, expectedAccountFingerprint };
}

function success(provider: AiApiProvider, output: unknown): HttpJsonResponse {
  const text = JSON.stringify(output);
  return { status: 200, headers: {}, bodyText: JSON.stringify(provider === 'gemini'
    ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 83, candidatesTokenCount: 24 } }
    : { choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 83, completion_tokens: 24 } }) };
}

function reviewTurn(ids = ['question-1', 'question-2']) {
  const evidenceId = 'synthetic-original-reference-for-review';
  const targetNodes = ids.map(id => ({ id, node: { id,
    question: '合成问题', whyItMatters: '检查文字保留原条件', relatedClaimIds: [], evidenceIds: [evidenceId] } }));
  const request = { personId: 'synthetic-member', inputSignature: 'a'.repeat(64),
    targets: targetNodes.map(row => row.id), reviewPolicy: 'model_semantics_v1', sourceScope: FOCUSED_REVIEW_SOURCE_SCOPE };
  const sourceContext = { evidenceCatalog: [{
    id: evidenceId, kind: 'observation', observationId: 'synthetic-observation', eventId: null,
    documentId: null, sourceSpanId: null, knowledgeId: null, label: '检查条件', locator: null, quote: '合成原句 Synthetic quote'
  }] };
  const prompt = '本次输出 wireFormat="focused-review-targets-v1"；results 数组改为 resultsByTarget 对象。每个请求目标必须且只能出现在自己的同名属性中，targetId 与属性名一致。\n'
    + buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes, true);
  const input = { prompt, outputSchema: focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }, true) };
  return { input, targetNodes, request, evidenceId };
}

function originalTurn() {
  const page = 'synthetic-page';
  const value: DirectOriginalReadingRepair = { schemaVersion: 1, documentId: 'synthetic-document',
    originalReadingHash: 'c'.repeat(64), results: [{
      targetId: page, action: 'replace',
      replacement: { nodeType: 'page', value: { sourceSpanId: page, status: 'partial', newCandidates: [],
        newExcerpts: [{ localKey: 'e_new', pageSourceSpanId: page, quote: '原页摘录 Synthetic quote',
          role: 'context', clarity: 'clear' }] } }
    }, { targetId: 'e_unchanged', action: 'unchanged', replacement: null }] };
  const request = { documentId: value.documentId, originalReadingHash: value.originalReadingHash,
    allowedPageSourceSpanIds: [page], targets: [{ targetId: page, nodeType: 'page' as const },
      { targetId: 'e_unchanged', nodeType: 'excerpt' as const }] };
  const input = { prompt: buildDirectOriginalRepairPrompt(request, {}, [])
    + '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE, outputSchema: directOriginalFixedReviewWire(request, page) };
  const { payload, ...envelope } = encodeDirectOriginalRepair(value);
  const results = payload.rs as Array<{ ta: string; rp: { nt: string; va: JsonRecord } | null }>;
  const byTarget = Object.fromEntries(results.map(({ ta, rp }) => {
    if (rp?.nt === 'page') delete rp.va.s;
    return [ta, rp];
  }));
  return { input, value, page, reply: { ...envelope, payload: { sv: payload.sv, byTarget } } };
}

function reviewSchema(body: RequestBody, provider: AiApiProvider) {
  if (provider === 'gemini') {
    expect(body.generationConfig?.responseSchema).toBeUndefined();
    expect(body.contents?.[0]?.parts[0]?.text).not.toContain('【结构化 JSON 输出要求】');
    return body.generationConfig?.responseJsonSchema;
  }
  expect(body.response_format?.type).toBe('json_schema');
  expect(body.response_format?.json_schema?.strict).toBe(true);
  return body.response_format?.json_schema?.schema;
}

describe('直连 API 精简复核传输', () => {
  it('OpenAI strict 保留与 Schema 关键字同名的目标键', async () => {
    const { input, request, targetNodes } = reviewTurn(['oneOf', 'anyOf', 'format']);
    const transport = vi.fn<JsonHttpTransport>(async req => {
      const schema = reviewSchema(JSON.parse(req.body!), 'openai');
      const byTarget = (schema?.properties as { resultsByTarget: { properties: JsonRecord; required: string[] } }).resultsByTarget;
      expect(Object.keys(byTarget.properties)).toEqual(request.targets);
      expect(byTarget.required).toEqual(request.targets);
      return success('openai', { resultsByTarget: Object.fromEntries(request.targets.map(id => [id,
        { verdict: 'pass', reason: '合成通过', replacement: null, evidenceResolutionProofs: null }])) });
    });
    const { manager, aiPreferences } = runtime('openai', transport);
    const result = await manager.runStructuredTurn({ ...input, aiPreferences });
    expect(materializeFocusedReviewEdits(result.output, targetNodes)?.results.map(row => row.targetId)).toEqual(request.targets);
  });

  it.each(providers)('%s 使用同一 P04 目标和出处，保留中英文及空替换', async provider => {
    const { input, targetNodes, request, evidenceId } = reviewTurn();
    const raw = { resultsByTarget: {
      'question-1': { verdict: 'replace', reason: '复核明确', replacement: { nodeType: 'question',
        edits: [{ field: 'question', value: '这项复查完成了吗？' }, { field: 'evidenceIds', value: ['ev:1'] }] } },
      'question-2': { verdict: 'hold', reason: 'The record is incomplete.', replacement: null }
    } };
    if (provider === 'openai') for (const decision of Object.values(raw.resultsByTarget)) {
      Object.assign(decision, { evidenceResolutionProofs: null });
    }
    const transport = vi.fn<JsonHttpTransport>(async req => {
      const body: RequestBody = JSON.parse(req.body!);
      const schema = reviewSchema(body, provider);
      const targets = (schema?.properties as JsonRecord)?.resultsByTarget;
      expect(targets).toMatchObject({ additionalProperties: false, required: request.targets });
      const defsKey = provider === 'openai_compatible' ? 'definitions' : '$defs';
      expect(schema?.[defsKey]).toHaveProperty('healthReviewEvidenceId.enum', ['ev:1']);
      expect(JSON.stringify(schema)).not.toMatch(/originalNodeHash|inputSignature|targetId/u);
      expect(JSON.stringify(body)).toContain('合成原句 Synthetic quote');
      expect(JSON.stringify(body)).not.toContain(stableHash(targetNodes[0]!.node));
      expect(body.generationConfig?.maxOutputTokens ?? body.max_completion_tokens ?? body.max_tokens).toBe(1300);
      return success(provider, raw);
    });
    const { manager, aiPreferences, expectedAccountFingerprint } = runtime(provider, transport);
    const onCompletedResponse = vi.fn();
    const result = await manager.runStructuredTurn({ ...input, aiPreferences, expectedAccountFingerprint,
      maxOutputTokens: 1300, onCompletedResponse });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(onCompletedResponse).toHaveBeenCalledWith(expect.objectContaining({ rawOutput: JSON.stringify(raw) }));
    expect(result.metrics).toMatchObject({ inputTokens: 83, outputTokens: 24 });
    expect(materializeFocusedReviewEdits(result.output, targetNodes)).toEqual({
      schemaVersion: 1, personId: request.personId, inputSignature: request.inputSignature, results: [{
        targetId: 'question-1', verdict: 'replace', reason: '复核明确', replacement: { nodeType: 'question',
          value: { ...targetNodes[0]!.node, question: '这项复查完成了吗？', evidenceIds: [evidenceId] } }
      }, { targetId: 'question-2', verdict: 'hold', reason: 'The record is incomplete.', replacement: null }]
    });
  });

  it.each(providers)('%s P03 固定目标的原页图片、真实来源和确定修正往返一致', async provider => {
    const { input, value, page, reply } = originalTurn();
    const transport = vi.fn<JsonHttpTransport>(async req => {
      const body: RequestBody = JSON.parse(req.body!);
      const schema = reviewSchema(body, provider);
      const payload = (schema?.properties as JsonRecord).payload as { properties: JsonRecord };
      expect(payload.properties.byTarget).toMatchObject({ additionalProperties: false, required: [page, 'e_unchanged'] });
      expect(payload.properties).not.toHaveProperty('d');
      expect(payload.properties).not.toHaveProperty('oh');
      const byTarget = (payload.properties.byTarget as { properties: JsonRecord }).properties;
      const defsKey = provider === 'openai_compatible' ? 'definitions' : '$defs';
      expect(byTarget.e_unchanged).toEqual({ $ref: `#/${defsKey}/directOriginalReviewDecision` });
      expect(byTarget[page]).toHaveProperty('properties.va.properties.nx.minItems', 1);
      expect(byTarget[page]).not.toHaveProperty('properties.va.properties.s');
      const refs = Object.keys(schema?.[defsKey] as JsonRecord).filter(id => /^directOriginalReviewItem\d+$/u.test(id));
      expect(refs.length).toBeGreaterThan(0);
      expect(refs.every(id => JSON.stringify(schema).includes(`${defsKey}/${id}`))).toBe(true);
      expect(JSON.stringify(body)).toContain('iVBORw0KGgo=');
      return success(provider, reply);
    });
    const { manager, root, aiPreferences } = runtime(provider, transport);
    const imagePath = join(root, 'synthetic-page.png');
    writeFileSync(imagePath, Buffer.from('iVBORw0KGgo=', 'base64'));
    const result = await manager.runStructuredTurn({ ...input, outputSchema: compactFixedReviewItemSchemas(input.outputSchema),
      aiPreferences, imagePaths: [imagePath] });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(decodeDirectOriginalRepair(result.output)).toEqual(value);
  });

  it.each(providers)('%s P03 明确拒绝结构化约束后用同一目标和紧凑 Schema 作 JSON 模式恢复', async provider => {
    const { input, value, page, reply } = originalTurn();
    const transport = vi.fn<JsonHttpTransport>(async request => {
      const body: RequestBody = JSON.parse(request.body!);
      if (transport.mock.calls.length === 1) {
        expect(JSON.stringify(reviewSchema(body, provider))).toMatch(/directOriginalReviewItem\d+/u);
        const message = provider === 'gemini' ? 'generation_config.response_json_schema is not supported' : 'Invalid schema for response_format';
        return { status: 400, headers: {}, bodyText: JSON.stringify({ error: { message } }) };
      }
      const formatGuide = provider === 'gemini' ? body.contents?.[0]?.parts[0]?.text : body.messages?.[0]?.content;
      expect(typeof formatGuide).toBe('string');
      const schema = JSON.parse((formatGuide as string).split('\n').at(-1)!);
      expect(schema.properties.payload.properties.byTarget.required).toEqual([page, 'e_unchanged']);
      expect(JSON.stringify(schema)).toMatch(/#\/definitions\/directOriginalReviewItem\d+/u);
      if (provider === 'gemini') expect(body.generationConfig).toEqual({ responseMimeType: 'application/json', maxOutputTokens: 900 });
      else expect(body.response_format).toEqual({ type: 'json_object' });
      expect(JSON.stringify(body)).toContain('iVBORw0KGgo=');
      return success(provider, reply);
    });
    const { manager, root, aiPreferences } = runtime(provider, transport);
    const imagePath = join(root, 'synthetic-page.png');
    writeFileSync(imagePath, Buffer.from('iVBORw0KGgo=', 'base64'));
    const result = await manager.runStructuredTurn({ ...input, outputSchema: compactFixedReviewItemSchemas(input.outputSchema),
      aiPreferences, imagePaths: [imagePath], maxOutputTokens: 900 });
    expect(decodeDirectOriginalRepair(result.output)).toEqual(value);
    expect(transport).toHaveBeenCalledTimes(2);
    const [first, second] = transport.mock.calls.map(([request]) => request);
    expect(second).toMatchObject({ url: first!.url, headers: first!.headers });
  });

  it.each(providers)('%s 把 200 中的越界键和缺字段留给本地门禁，不补造回执', async provider => {
    const { input, targetNodes } = reviewTurn();
    const pass = { verdict: 'pass', reason: '合成通过', replacement: null };
    const replies = [
      { resultsByTarget: { 'question-1': pass, 'question-2': pass, unexpected: pass } },
      { resultsByTarget: { 'question-1': { verdict: 'pass', reason: '缺少必填 replacement' }, 'question-2': pass } },
      { resultsByTarget: { 'question-1': { ...pass, targetId: 'question-2' }, 'question-2': pass } }
    ];
    const transport = vi.fn<JsonHttpTransport>(async () => success(provider, replies.shift()));
    const { manager, aiPreferences } = runtime(provider, transport);
    for (let index = 0; index < 3; index++) {
      const result = await manager.runStructuredTurn({ ...input, aiPreferences });
      expect(materializeFocusedReviewEdits(result.output, targetNodes)).toBeNull();
    }
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each(providers)('%s 丢失的 HTTP 回包不触发格式降级', async provider => {
    const { input } = reviewTurn();
    const transport = vi.fn<JsonHttpTransport>(async () => { throw new Error('SYNTHETIC_LOST_RESPONSE'); });
    const { manager, aiPreferences } = runtime(provider, transport);
    const onCompletedResponse = vi.fn();
    await expect(manager.runStructuredTurn({ ...input, aiPreferences, onCompletedResponse })).rejects.toThrow('SYNTHETIC_LOST_RESPONSE');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(onCompletedResponse).not.toHaveBeenCalled();
  });

  it.each(['gemini', 'openai'] as const)('%s 明确拒绝 Schema 后，同接收方改用紧凑 JSON 模式', async provider => {
    const { input, targetNodes } = reviewTurn();
    const pass = { verdict: 'pass', reason: '合成通过', replacement: null };
    const transport = vi.fn<JsonHttpTransport>(async request => {
      const body: RequestBody = JSON.parse(request.body!);
      if (transport.mock.calls.length === 1) {
        expect(reviewSchema(body, provider)).toBeDefined();
        const message = provider === 'gemini' ? 'generation_config.response_json_schema is not supported' : 'Invalid schema for response_format';
        return { status: 400, headers: {}, bodyText: JSON.stringify({ error: { message } }) };
      }
      expect(JSON.stringify(body)).toContain('healthReviewEvidenceId');
      expect(body.generationConfig?.responseJsonSchema).toBeUndefined();
      if (provider === 'openai') expect(body.response_format?.type).toBe('json_object');
      expect(body.generationConfig?.maxOutputTokens ?? body.max_completion_tokens).toBe(1700);
      return success(provider, { resultsByTarget: { 'question-1': pass, 'question-2': pass } });
    });
    const { manager, aiPreferences } = runtime(provider, transport);
    const result = await manager.runStructuredTurn({ ...input, aiPreferences, maxOutputTokens: 1700 });
    expect(materializeFocusedReviewEdits(result.output, targetNodes)?.results).toHaveLength(2);
    const [first, second] = transport.mock.calls.map(([request]) => request);
    expect(second).toMatchObject({ url: first!.url, headers: first!.headers });
  });

  it('没有明确格式拒绝或中途撤销授权时不再次发送', async () => {
    const { input } = reviewTurn();
    const ordinaryError = vi.fn<JsonHttpTransport>(async () => ({
      status: 400, headers: {}, bodyText: '{"error":{"message":"Incorrect model configuration"}}'
    }));
    const ordinary = runtime('gemini', ordinaryError);
    await expect(ordinary.manager.runStructuredTurn({ ...input, aiPreferences: ordinary.aiPreferences })).rejects.toThrow('CODEX_TURN_FAILED');
    expect(ordinaryError).toHaveBeenCalledTimes(1);

    let granted = true;
    const revokedTransport = vi.fn<JsonHttpTransport>(async () => {
      granted = false;
      return { status: 400, headers: {}, bodyText: '{"error":{"message":"Invalid schema for response_format"}}' };
    });
    const revoked = runtime('openai', revokedTransport);
    await expect(revoked.manager.runStructuredTurn({ ...input, aiPreferences: revoked.aiPreferences,
      assertExecutionActive: () => { if (!granted) throw new Error('SYNTHETIC_CONSENT_REVOKED'); }
    })).rejects.toThrow('SYNTHETIC_CONSENT_REVOKED');
    expect(revokedTransport).toHaveBeenCalledTimes(1);
  });

  it('未知引用退回原请求，Gemini 预算按实际复核输入且预留独立输出', async () => {
    const { input } = reviewTurn();
    const broken = structuredClone(input);
    Object.assign(broken.outputSchema, { definitions: { dangling: { $ref: '#/definitions/nonexistent' } } });
    expect(prepareDirectApiRequest('gemini', broken).prompt).toBe(broken.prompt);
    expect(prepareDirectApiRequest('openai', broken).prompt).toBe(broken.prompt);
    expect(prepareDirectApiRequest('anthropic', input).prompt).toBe(input.prompt);
    const projected = prepareDirectApiRequest('gemini', input);
    const wireBytes = Buffer.byteLength(projected.prompt) + Math.max(Buffer.byteLength(JSON.stringify(projected.outputSchema)),
      Buffer.byteLength(JSON.stringify(projected.reviewResponseSchema!)));
    const maxInputTokens = Math.ceil(wireBytes / 2.5);

    const transport = vi.fn<JsonHttpTransport>(async req => {
      expect(req.method).toBe('GET');
      expect(req.body).toBeUndefined();
      return { status: 200, headers: {}, bodyText: JSON.stringify({
        name: 'models/synthetic-model', inputTokenLimit: maxInputTokens, outputTokenLimit: 220
      }) };
    });
    const { manager, aiPreferences } = runtime('gemini', transport);
    const limits = await manager.getModelTokenLimits(aiPreferences);
    const budget = requestTokenBudget({ ...limits, schemaAlsoInPrompt: true }, 'P04');
    expect(budget).toMatchObject({ maxInputTokens, maxOutputTokens: 220 });
    expect(requestFitsTokenBudget(budget, input)).toBe(true);
    expect(requestFitsTokenBudget({ maxInputTokens, maxOutputTokens: 220, schemaAlsoInPrompt: true }, input)).toBe(false);
    expect(requestFitsTokenBudget(budget, input, [{ width: 28, height: 28 }])).toBe(false);
  });
});
