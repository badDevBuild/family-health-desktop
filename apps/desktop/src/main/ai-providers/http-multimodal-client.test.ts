import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexTurnFailure } from '../codex-turn-failure.js';
import { requestFitsTokenBudget, requestTokenBudget } from '../ai-request-budget.js';
import {
  extractStrictJsonObject,
  readDirectApiModelLimits,
  resolveEffectiveProxyUrl,
  runDirectMultimodalTurn,
  sanitizeGeminiResponseSchema,
  testDirectApiConnection,
  type HttpJsonRequest,
  type JsonHttpTransport
} from './http-multimodal-client.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticImages(): { pngPath: string; jpgPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fh-http-mm-'));
  tempDirs.push(dir);
  const pngPath = join(dir, 'page-1.png');
  const jpgPath = join(dir, 'page-2.jpg');
  // 标准 PNG 魔数与 JPEG 魔数
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]));
  writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
  return { pngPath, jpgPath };
}

const sampleSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    count: { type: 'integer' }
  },
  required: ['summary', 'count'],
  additionalProperties: false
};

const localQwenModel = 'Qwen3.6-35B-A3B-oQ6-fp16-mtp';

describe('已结束的综合草稿回包', () => {
  const assessmentPrompt = 'ASSESSMENT_REQUEST={}\nMEMBER_EVIDENCE_PACKAGE={}';
  const systems = [
    { systemId: 'first', score: 1.25, limitations: ['原文里的 " 引号和 ]}, { 保留'] },
    { systemId: 'second', limitations: [] },
    { systemId: 'third', limitations: ['保留原引用 e_37'] }
  ];
  const expected = { personId: 'member_a', inputSignature: 'a'.repeat(64), systems, claims: [{ evidenceIds: ['e_37'] }] };
  const source = JSON.stringify(expected);
  const malformed = source.replace(']},{"systemId":"second"', '],{"systemId":"second"')
    .replace('":[]},{"systemId":"third"', '":[] ,\r\n{"systemId":"third"');
  const request = (content: string, finishReason: string | undefined = 'stop', prompt = assessmentPrompt) => {
    const sent: HttpJsonRequest[] = [];
    const result = runDirectMultimodalTurn({ prompt, outputSchema: sampleSchema, apiKey: 'unit-test',
      aiPreferences: { connectionMode: 'direct_api' as const, apiProvider: 'openai_compatible' as const,
        apiBaseUrl: 'http://127.0.0.1:18000/v1', modelId: localQwenModel, reasoningEffort: 'medium' as const },
      transport: async input => {
        sent.push(input);
        return { status: 200, headers: {}, bodyText: JSON.stringify({ choices: [{
          finish_reason: finishReason, message: { content }
        }] }) };
      }
    });
    return { result, sent };
  };

  it('只插入缺失的系统右括号，每个数字、文字和出处均保留且只发送一次', async () => {
    expect(() => JSON.parse(malformed)).toThrow();
    const { result, sent } = request(malformed);
    await expect(result).resolves.toMatchObject({ parsedOutput: expected });
    expect(sent).toHaveLength(1);
  });

  it.each([
    [malformed.replace('"systemId":"first"', '"systemId":"first","system\\u0049d":"foreign"'), 'stop', assessmentPrompt, 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID'],
    [malformed.replace('"first",', '"first"'), 'stop', assessmentPrompt, 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID'],
    [malformed.slice(0, -1), 'stop', assessmentPrompt, 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID'],
    [malformed.replaceAll('limitations', 'evidenceIds'), 'stop', assessmentPrompt, 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID'],
    [malformed, 'tool_calls', assessmentPrompt, 'CODEX_STRUCTURED_OUTPUT_INVALID'],
    [malformed, 'length', assessmentPrompt, 'CODEX_OUTPUT_LIMIT_EXCEEDED'],
    [malformed, 'stop', 'ORIGINAL_SOURCE_PACKAGE={}', 'CODEX_STRUCTURED_OUTPUT_INVALID']
  ])('拒绝完整性不足、键冲突和其他结构的回包 %#', async (content, finishReason, prompt, expectedFailure) => {
    const { result, sent } = request(content, finishReason, prompt);
    await expect(result).rejects.toThrow(expectedFailure);
    expect(sent).toHaveLength(1);
  });
});

describe('HTTP 多模态直连引擎 (http-multimodal-client)', () => {
  it.each([
    [503, 'openai_compatible', 'gateway_queue_timeout', 'gateway_queue_timeout'],
    [503, 'openai_compatible', 'server_overloaded', 'server_overloaded'],
    [504, 'openai_compatible', 'gateway_queue_timeout', 'server_overloaded'],
    [503, 'openai', 'gateway_queue_timeout', 'server_overloaded'],
    [503, 'gemini', 'gateway_queue_timeout', 'server_overloaded']
  ] as const)('仅兼容网关明确的排队回执可标记未处理（HTTP %i，%s，%s）', async (status, apiProvider, type, serviceCode) => {
    const transport = vi.fn(async () => ({ status, headers: {}, bodyText: JSON.stringify({ error: { type } }) }));
    await expect(runDirectMultimodalTurn({
      prompt: '合成请求', outputSchema: sampleSchema, apiKey: 'unit-test',
      aiPreferences: { connectionMode: 'direct_api', apiProvider,
        apiBaseUrl: 'http://127.0.0.1:18000/v1', modelId: 'test-model', reasoningEffort: 'medium' }, transport
    })).rejects.toMatchObject({ details: { code: 'CODEX_MODEL_BUSY', serviceCode, httpStatus: status } });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('按所选模型的额度规划输入和输出，目录缺少额度时使用保守预算', async () => {
    const limits = await readDirectApiModelLimits({
      aiPreferences: { connectionMode: 'direct_api', apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://api.example.com/v1/chat/completions', modelId: 'small-model', reasoningEffort: 'medium' },
      apiKey: 'local-test',
      transport: async (request) => {
        expect(request).toMatchObject({ method: 'GET', url: 'https://api.example.com/v1/models' });
        expect(request.body).toBeUndefined();
        return { status: 200, headers: {}, bodyText: JSON.stringify({ data: [
          { id: 'large-model', context_window: 1_000_000 },
          { id: 'small-model', context_window: 32_768, max_output_tokens: 8_192 }
        ] }) };
      }
    });
    expect(limits).toEqual({ contextWindow: 32_768, maxOutputTokens: 8_192 });
    const small = requestTokenBudget(limits, 'P03');
    expect(small.maxOutputTokens).toBe(8_192);
    const input = { prompt: '原'.repeat(12_000), outputSchema: sampleSchema };
    const page = { width: 2100, height: 2800 };
    expect(requestFitsTokenBudget(small, input, [page])).toBe(true);
    expect(requestFitsTokenBudget(small, input, [page, page])).toBe(false);
    expect(requestTokenBudget({ contextWindow: 1_000_000 }, 'P02').maxInputTokens).toBe(163_136);
    expect(requestTokenBudget({}, 'P02').maxInputTokens).toBe(39_467);
  });

  it('OpenAI 兼容端点报 400 不支持 json_schema 时，自动降级为 json_object + Schema 提示并严格提取 JSON', async () => {
    const { pngPath, jpgPath } = createSyntheticImages();
    const capturedRequests: HttpJsonRequest[] = [];

    const transport: JsonHttpTransport = async (req) => {
      capturedRequests.push(req);
      const parsedBody = JSON.parse(req.body ?? '{}') as {
        response_format?: { type?: string };
        messages?: Array<{ role: string; content: unknown }>;
      };
      if (parsedBody.response_format?.type === 'json_schema') {
        return {
          status: 400,
          headers: {},
          bodyText: JSON.stringify({ error: { message: 'response_format json_schema is not supported by this model' } })
        };
      }
      return {
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '```json\n{"summary":"两页报告读取正常","count":2}\n```'
              }
            }
          ],
          usage: {
            prompt_tokens: 310,
            completion_tokens: 28,
            prompt_tokens_details: { cached_tokens: 64 }
          }
        })
      };
    };

    const result = await runDirectMultimodalTurn({
      prompt: '请提取两张图片概要',
      imagePaths: [pngPath, jpgPath],
      outputSchema: { ...sampleSchema, properties: { ...sampleSchema.properties, note: { type: 'string' } } },
      useNativeOutputSchema: true,
      aiPreferences: {
        connectionMode: 'direct_api',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://api.siliconflow.cn/v1',
        modelId: 'Qwen/Qwen2.5-VL-72B-Instruct',
        reasoningEffort: 'medium'
      },
      apiKey: 'sk-silicon-test',
      maxOutputTokens: 4096,
      transport
    });

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]!.url).toBe('https://api.siliconflow.cn/v1/chat/completions');
    const firstBody = JSON.parse(capturedRequests[0]!.body!) as {
      response_format: { type: string };
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(firstBody.response_format.type).toBe('json_schema');
    expect(firstBody).toHaveProperty('response_format.json_schema.schema.required', sampleSchema.required);
    const userContent = firstBody.messages[1]!.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(userContent[1]!.image_url?.url).toMatch(/^data:image\/png;base64,/);
    expect(userContent[2]!.image_url?.url).toMatch(/^data:image\/jpeg;base64,/);

    const secondBody = JSON.parse(capturedRequests[1]!.body!) as { response_format: { type: string } };
    expect(secondBody.response_format.type).toBe('json_object');
    expect(firstBody).toHaveProperty('max_tokens', 4096);
    expect(secondBody).toHaveProperty('max_tokens', 4096);

    expect(result.parsedOutput).toEqual({ summary: '两页报告读取正常', count: 2 });
    expect(result.inputTokens).toBe(310);
    expect(result.outputTokens).toBe(28);
    expect(result.cachedInputTokens).toBe(64);
  });

  it.each([
    'http://127.0.0.1:17823/v1',
    'http://[::1]:24199/v1',
    'https://localhost:19435/v1'
  ])('回环兼容端点 %s 上的指定 Qwen 在三种结构化格式中使用相同参数', async (apiBaseUrl) => {
    const requests: Array<{ response_format?: { type: string }; max_tokens?: number }> = [];
    const output = { summary: '合成结果', count: 1 };
    const result = await runDirectMultimodalTurn({
      prompt: '生成合成结构化结果',
      outputSchema: sampleSchema,
      apiKey: 'local-test',
      maxOutputTokens: 4_096,
      aiPreferences: { connectionMode: 'direct_api', apiProvider: 'openai_compatible', apiBaseUrl,
        modelId: localQwenModel, reasoningEffort: 'medium' },
      transport: async request => {
        expect(request.url).toBe(`${apiBaseUrl}/chat/completions`);
        requests.push(JSON.parse(request.body!));
        if (requests.length < 3) return { status: requests.length === 1 ? 400 : 422, headers: {},
          bodyText: JSON.stringify({ error: { message: 'response_format unsupported' } }) };
        return { status: 200, headers: {}, bodyText: JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }]
        }) };
      }
    });

    expect(requests.map(request => request.response_format?.type ?? 'prompt_only'))
      .toEqual(['json_schema', 'json_object', 'prompt_only']);
    for (const request of requests) {
      expect(request).toMatchObject({
        model: localQwenModel, max_tokens: 4_096, chat_template_kwargs: { enable_thinking: false }, temperature: 0.1
      });
    }
    expect(result.parsedOutput).toEqual(output);
  });

  it.each([
    { apiProvider: 'openai_compatible', modelId: 'Qwen3.6-35B-A3B-other', apiBaseUrl: 'http://localhost:18804/v1' },
    { apiProvider: 'openai', modelId: localQwenModel, apiBaseUrl: 'http://127.0.0.1:18804/v1' },
    { apiProvider: 'openai_compatible', modelId: localQwenModel, apiBaseUrl: 'https://localhost.example.test/v1' }
  ] as const)('连接 $apiProvider、$modelId 和 $apiBaseUrl 时沿用端点默认采样参数', async ai => {
    let calls = 0;
    await runDirectMultimodalTurn({
      prompt: '生成合成结构化结果',
      outputSchema: sampleSchema,
      apiKey: 'local-test',
      aiPreferences: { connectionMode: 'direct_api', reasoningEffort: 'medium', ...ai },
      transport: async request => {
        calls++;
        const body = JSON.parse(request.body!);
        expect(body).not.toHaveProperty('chat_template_kwargs');
        expect(body).not.toHaveProperty('temperature');
        return { status: 200, headers: {}, bodyText: JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"summary":"合成结果","count":1}' } }]
        }) };
      }
    });
    expect(calls).toBe(1);
  });

  it('拒绝远程明文端点上的指定 Qwen', async () => {
    await expect(runDirectMultimodalTurn({
      prompt: '生成合成结构化结果', outputSchema: sampleSchema, apiKey: 'local-test',
      aiPreferences: { connectionMode: 'direct_api', apiProvider: 'openai_compatible',
        apiBaseUrl: 'http://example.test/v1', modelId: localQwenModel, reasoningEffort: 'medium' },
      transport: async () => { throw new Error('UNEXPECTED_TRANSPORT'); }
    })).rejects.toMatchObject({ details: { code: 'CODEX_TURN_FAILED' } });
  });

  it('Gemini 原生 REST 携带 inlineData 图像与 responseMimeType 并清洗不支持的 Schema 关键字', async () => {
    const { pngPath } = createSyntheticImages();
    let capturedReq: HttpJsonRequest | null = null;

    const cleaned = sanitizeGeminiResponseSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { const: 'ok' },
        note: { type: ['string', 'null'], format: 'custom-unsupported' }
      },
      required: ['status', 'note']
    });
    expect('additionalProperties' in cleaned).toBe(false);
    expect('$schema' in cleaned).toBe(false);

    const result = await runDirectMultimodalTurn({
      prompt: '读取图片',
      imagePaths: [pngPath],
      outputSchema: sampleSchema,
      aiPreferences: {
        connectionMode: 'direct_api',
        apiProvider: 'gemini',
        modelId: 'gemini-2.5-pro',
        reasoningEffort: 'high'
      },
      apiKey: 'AIzaSyGeminiTestKey1234567890',
      transport: async (req) => {
        capturedReq = req;
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ text: '{"summary":"Gemini 原生成功","count":1}' }]
                }
              }
            ],
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 20,
              cachedContentTokenCount: 0
            }
          })
        };
      }
    });

    expect(capturedReq).not.toBeNull();
    expect(capturedReq!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent'
    );
    expect(capturedReq!.headers['x-goog-api-key']).toBe('AIzaSyGeminiTestKey1234567890');
    const body = JSON.parse(capturedReq!.body!) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: { responseMimeType: string };
    };
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.contents[0]!.parts[1]).toHaveProperty('inlineData.mimeType', 'image/png');
    expect(result.parsedOutput).toEqual({ summary: 'Gemini 原生成功', count: 1 });
  });

  it('Anthropic 原生 REST 传递 base64 image block 并从 tool_use 提取结构化结果', async () => {
    const { jpgPath } = createSyntheticImages();
    let capturedReq: HttpJsonRequest | null = null;

    const result = await runDirectMultimodalTurn({
      prompt: '分析 JPEG 化验单',
      imagePaths: [jpgPath],
      outputSchema: sampleSchema,
      aiPreferences: {
        connectionMode: 'direct_api',
        apiProvider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high'
      },
      apiKey: 'sk-ant-test-key',
      transport: async (req) => {
        capturedReq = req;
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_01',
                name: 'record_structured_output',
                input: { summary: 'Anthropic 结构化提取完成', count: 1 }
              }
            ],
            usage: {
              input_tokens: 180,
              output_tokens: 35,
              cache_read_input_tokens: 12
            }
          })
        };
      }
    });

    expect(capturedReq!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(capturedReq!.headers['x-api-key']).toBe('sk-ant-test-key');
    const body = JSON.parse(capturedReq!.body!) as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(body.messages[0]!.content[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg' }
    });
    expect(result.parsedOutput).toEqual({ summary: 'Anthropic 结构化提取完成', count: 1 });
    expect(result.cachedInputTokens).toBe(12);
  });

  it('系统代理 PAC 与环境变量 NO_PROXY 解析准确，错误码分类符合运行时恢复契约', async () => {
    expect(
      await resolveEffectiveProxyUrl(
        'https://api.openai.com/v1/chat/completions',
        async () => 'PROXY 127.0.0.1:7890; DIRECT',
        {}
      )
    ).toBe('http://127.0.0.1:7890');

    expect(
      await resolveEffectiveProxyUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', undefined, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '.aliyuncs.com,localhost'
      })
    ).toBeNull();

    expect(extractStrictJsonObject('好的，结果如下：\n{"a":{"b":"}"},"ok":true}\n谢谢')).toEqual({
      a: { b: '}' },
      ok: true
    });

    await expect(
      runDirectMultimodalTurn({
        prompt: 'test',
        outputSchema: sampleSchema,
        aiPreferences: {
          connectionMode: 'direct_api',
          apiProvider: 'openai',
          modelId: 'gpt-4.1',
          reasoningEffort: 'medium'
        },
        apiKey: 'sk-expired',
        transport: async () => ({
          status: 401,
          headers: {},
          bodyText: '{"error":{"message":"Incorrect API key provided"}}'
        })
      })
    ).rejects.toThrow(CodexTurnFailure);

    const probeFail = await testDirectApiConnection({
      preferences: {
        connectionMode: 'direct_api',
        apiProvider: 'openai',
        modelId: 'gpt-4.1',
        reasoningEffort: 'medium'
      },
      apiKey: 'sk-bad',
      transport: async () => ({
        status: 401,
        headers: {},
        bodyText: '{"error":{"message":"Invalid API key"}}'
      })
    });
    expect(probeFail.ok).toBe(false);
    expect(probeFail.errorCode).toBe('AUTH_INVALID');

    const probeOk = await testDirectApiConnection({
      preferences: {
        connectionMode: 'direct_api',
        apiProvider: 'openai',
        modelId: 'gpt-4.1',
        reasoningEffort: 'medium'
      },
      apiKey: 'sk-valid',
      transport: async () => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"status":"ok"}' } }]
        })
      })
    });
    expect(probeOk.ok).toBe(true);
    expect(probeOk.recipient).toBe('OpenAI API');
  });
});
