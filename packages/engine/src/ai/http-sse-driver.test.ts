import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildProtocolEndpoint,
  buildProtocolPayload,
  clampMaxOutputTokens,
  classifyHttpFailure,
  DirectHttpModelClient,
  extractServerMaxOutputTokens,
  resolveProviderCapabilities
} from './http-sse-driver.js';
import { ModelError } from './model-client.js';

function createSseResponse(chunks: readonly string[], contentType = 'text/event-stream'): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': contentType }
  });
}

describe('DirectHttpModelClient & 4 种多模态 SSE / 非流式协议', () => {
  const SimpleSchema = z.object({ ok: z.boolean(), value: z.number() });

  it('正确构造 4 种协议的 Endpoint（含 Gemini models/ 前缀归一化与 Responses store:false）且拒绝不安全远端 HTTP', () => {
    expect(buildProtocolEndpoint({ protocol: 'openai_compatible', baseUrl: 'https://example.com/v1/', model: 'gpt-4o' })).toBe('https://example.com/v1/chat/completions');
    expect(buildProtocolEndpoint({ protocol: 'openai_responses', baseUrl: 'https://example.com/v1', model: 'gpt-4o' })).toBe('https://example.com/v1/responses');
    expect(buildProtocolEndpoint({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'models/gemini-2.5-flash' }))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(buildProtocolEndpoint({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet' })).toBe('https://api.anthropic.com/v1/messages');

    // 公网非加密 HTTP 必须拒绝；本机回环、局域网与 Tailnet 私网允许
    expect(() => new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'http://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o'
    })).toThrow(ModelError);
    expect(buildProtocolEndpoint({ protocol: 'openai_compatible', baseUrl: 'http://127.0.0.1:8045/v1', model: 'gpt-4o' }))
      .toBe('http://127.0.0.1:8045/v1/chat/completions');
    expect(buildProtocolEndpoint({ protocol: 'openai_compatible', baseUrl: 'http://100.113.138.23:18000/v1', model: 'Qwen3.6-35B-A3B-oQ6-fp16-mtp' }))
      .toBe('http://100.113.138.23:18000/v1/chat/completions');
    expect(buildProtocolEndpoint({ protocol: 'openai_compatible', baseUrl: 'http://192.168.1.10:11434/v1', model: 'qwen' }))
      .toBe('http://192.168.1.10:11434/v1/chat/completions');

    // Responses 显式 store: false，推理模型切 max_completion_tokens
    const respPayload = buildProtocolPayload({
      protocol: 'openai_responses',
      apiKey: 'secret-key',
      model: 'gpt-4o',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 4096,
      temperature: 0.1
    });
    expect(respPayload.body.store).toBe(false);

    const reasoningPayload = buildProtocolPayload({
      protocol: 'openai_compatible',
      apiKey: 'secret-key',
      model: 'o3-mini',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 4096,
      temperature: 0.1
    });
    expect(reasoningPayload.body).toHaveProperty('max_completion_tokens', 4096);
    expect(reasoningPayload.body).not.toHaveProperty('max_tokens');
    expect(reasoningPayload.body).not.toHaveProperty('temperature');
  });

  it('精确解析多行 SSE 事件、跳过 Gemini thought 思考块并容忍 Markdown 围栏', async () => {
    const geminiClient = new DirectHttpModelClient({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIzaTestSecret1234567890',
      model: 'gemini-2.5-flash',
      fetchImpl: async (_url, init) => {
        expect(init?.redirect).toBe('error');
        return createSseResponse([
          // 思考块（thought: true）必须跳过，且验证多行 data: 组帧
          'data: {"candidates":[{"content":{"parts":[{"text":"思考过程{broken","thought":true},',
          '\ndata: {"text":"```json\\n{\\"ok\\":true,\\"value\\":42}\\n```"}]}}]}\n\n'
        ]);
      }
    });

    const res = await geminiClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: SimpleSchema
    });
    expect(res.data).toEqual({ ok: true, value: 42 });
    expect(res.httpCallsMade).toBe(1);
  });

  it('支持 4 协议非流式 application/json 响应解包，并拦截 HTTP 200 内嵌 error', async () => {
    const anthropicClient = new DirectHttpModelClient({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      model: 'claude-test',
      fetchImpl: async () => new Response(JSON.stringify({
        type: 'message',
        content: [{ type: 'text', text: '{"ok":true,"value":99}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 6 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    const okRes = await anthropicClient.generateStructured({
      purpose: 'extract',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: SimpleSchema
    });
    expect(okRes.data).toEqual({ ok: true, value: 99 });

    // HTTP 200 内嵌限流 error 必须分类为 rate_limited 而非 invalid_output
    const proxy200ErrClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-secret-999',
      model: 'gpt-4o',
      fetchImpl: async () => new Response(JSON.stringify({
        error: { type: 'rate_limit_error', message: 'rate limit sk-secret-999' }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    await expect(
      proxy200ErrClient.generateStructured({ purpose: 'extract', systemPrompt: 'sys', userPrompt: 'usr', schema: SimpleSchema })
    ).rejects.toMatchObject({ code: 'rate_limited', retryable: true, httpCallsMade: 1 });
  });

  it('正确分类 429 Retry-After、无头时保留 undefined、Anthropic error.type 且不泄露上游原文/密钥', () => {
    const h429 = new Headers({ 'retry-after': '12', 'x-request-id': 'req_abc_123' });
    const err429 = classifyHttpFailure(429, 'rate limit exceeded sk-abcdef1234567890 secret patient data', h429);
    expect(err429.code).toBe('rate_limited');
    expect(err429.retryable).toBe(true);
    expect(err429.retryAfterMs).toBe(12_000);
    expect(err429.safeMessage).toContain('req_abc_123');
    expect(err429.safeMessage).not.toContain('sk-abcdef');
    expect(err429.safeMessage).not.toContain('secret patient data');

    // 无 Retry-After 头时必须为 undefined 以让调度器做指数退避
    const err429NoHeader = classifyHttpFailure(429, 'rate limit', new Headers());
    expect(err429NoHeader.retryAfterMs).toBeUndefined();

    const errAuth = classifyHttpFailure(400, JSON.stringify({
      error: { type: 'authentication_error', message: 'invalid x-api-key sk-ant-secret' }
    }), new Headers());
    expect(errAuth.code).toBe('auth_failed');
    expect(errAuth.retryable).toBe(false);
    expect(errAuth.safeMessage).not.toContain('sk-ant-secret');
  });

  it('覆盖首字、流式空闲与总时长三段超时', async () => {
    const idleClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test-123',
      model: 'gpt-4o',
      fetchImpl: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{"}}]}\n\n'));
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          }
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
    });

    await expect(
      idleClient.generateStructured({
        purpose: 'extract',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: SimpleSchema,
        timeouts: { ttfbMs: 500, idleMs: 40, totalMs: 1_000 }
      })
    ).rejects.toMatchObject({ code: 'timeout', retryable: true, httpCallsMade: 1 });

    const ttfbClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test-123',
      model: 'gpt-4o',
      fetchImpl: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('ttfb aborted')));
        })
    });
    await expect(
      ttfbClient.generateStructured({
        purpose: 'extract',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: SimpleSchema,
        timeouts: { ttfbMs: 35, idleMs: 500, totalMs: 1_000 }
      })
    ).rejects.toMatchObject({ code: 'timeout', retryable: true, httpCallsMade: 1 });
  });

  it('JSON 校验失败时自动触发 1 次纠错重试并准确计入 httpCallsMade=2', async () => {
    let callCount = 0;
    const client = new DirectHttpModelClient({
      protocol: 'anthropic',
      baseUrl: 'https://mock.local',
      apiKey: 'sk-ant-test',
      model: 'claude-test',
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return createSseResponse([
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{broken json"}}\n\n'
          ]);
        }
        return createSseResponse([
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"ok\\":true,\\"value\\":7}"}}\n\n'
        ]);
      }
    });

    const res = await client.generateStructured({
      purpose: 'extract',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: SimpleSchema
    });
    expect(callCount).toBe(2);
    expect(res.httpCallsMade).toBe(2);
    expect(res.data).toEqual({ ok: true, value: 7 });
  });

  it('Responses response.incomplete / Chat length 截断时单次即抛 context_too_large，不盲重发', async () => {
    let callCount = 0;
    const responsesClient = new DirectHttpModelClient({
      protocol: 'openai_responses',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o',
      fetchImpl: async () => {
        callCount += 1;
        return createSseResponse([
          'data: {"type":"response.output_text.delta","delta":"{\\"ok\\":true"}\n\n',
          'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n'
        ]);
      }
    });

    await expect(
      responsesClient.generateStructured({
        purpose: 'extract',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({ code: 'context_too_large', retryable: false, httpCallsMade: 1 });
    expect(callCount).toBe(1);
  });

  it('本地 oMLX prefill memory guard 错误流式回包归类为 context_too_large 而非 server_busy', async () => {
    const omlxClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'http://100.113.138.23:18000/v1',
      apiKey: 'local',
      model: 'Jundot/Qwen3.8-27B-oQ6e-mtp',
      fetchImpl: async () => createSseResponse([
        'data: {"error":{"message":"oMLX prefill memory guard rejected this prompt: Prefill would require ~27.22 GB peak, reduce context length."}}\n\n'
      ])
    });

    await expect(
      omlxClient.generateStructured({
        purpose: 'assess',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({ code: 'context_too_large', retryable: false, httpCallsMade: 1 });
  });

  it('带查询参数与锚点的 baseUrl 正确构造 pathname、剔除 #frag 且通过 channelKey 隔离不同端点', () => {
    expect(
      buildProtocolEndpoint({
        protocol: 'openai_compatible',
        baseUrl: 'https://gw.example/v1/?tenant=a#frag',
        model: 'gpt-4o'
      })
    ).toBe('https://gw.example/v1/chat/completions?tenant=a');

    expect(
      buildProtocolEndpoint({
        protocol: 'openai_responses',
        baseUrl: 'https://gw.example/v1?tenant=a#sec',
        model: 'gpt-4o'
      })
    ).toBe('https://gw.example/v1/responses?tenant=a');

    expect(
      buildProtocolEndpoint({
        protocol: 'anthropic',
        baseUrl: 'https://gw.example/proxy?tenant=a#sec',
        model: 'claude-sonnet-4'
      })
    ).toBe('https://gw.example/proxy/v1/messages?tenant=a');

    expect(
      buildProtocolEndpoint({
        protocol: 'gemini',
        baseUrl: 'https://gw.example/v1beta?tenant=a#frag',
        model: 'models/gemini-2.5-flash'
      })
    ).toBe('https://gw.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?tenant=a&alt=sse');

    // URL 内嵌密钥或 userinfo 必须被拦截，且 channelKey 对查询串做摘要隔离不落明文
    expect(() =>
      buildProtocolEndpoint({
        protocol: 'gemini',
        baseUrl: 'https://gw.example/v1beta?key=secret-abc#frag',
        model: 'models/gemini-2.5-flash'
      })
    ).toThrow('API Key');
    expect(() =>
      new DirectHttpModelClient({
        protocol: 'openai_compatible',
        baseUrl: 'https://user:pass@gw.example/v1',
        apiKey: 'k1',
        model: 'model-a'
      })
    ).toThrow('API Key');
    expect(() =>
      buildProtocolEndpoint({
        protocol: 'openai_compatible',
        baseUrl: 'https://gw.example/v1?api_key=leak-123&token=t-456',
        model: 'gpt-4o'
      })
    ).toThrow('API Key');

    const clientA = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://gw-a.example/v1?tenant=secret-tenant-tag',
      apiKey: 'k1',
      model: 'model-a'
    });
    expect(clientA.channelKey).not.toContain('secret-tenant-tag');
    const clientB = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://gw-b.example/v1?tenant=1',
      apiKey: 'k2',
      model: 'model-a'
    });
    expect(clientA.channelKey).not.toBe(clientB.channelKey);

    // 同一端点仅更换 API Key 时，channelKey 必须变化以隔离缓存且绝不泄露明文密钥
    const clientSameHostOtherKey = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://gw-a.example/v1?tenant=secret-tenant-tag',
      apiKey: 'secret-token-other-999',
      model: 'model-a'
    });
    expect(clientA.channelKey).not.toBe(clientSameHostOtherKey.channelKey);
    expect(clientSameHostOtherKey.channelKey).not.toContain('secret-token-other-999');
  });

  it('resolveProviderCapabilities 与 clampMaxOutputTokens 准确覆盖各主流厂商上限与能力差异', () => {
    const cases: ReadonlyArray<{
      protocol: 'openai_compatible' | 'openai_responses' | 'gemini' | 'anthropic';
      baseUrl: string;
      model: string;
      expectedMax: number;
    }> = [
      { protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', expectedMax: 32_768 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner', expectedMax: 32_768 },
      { protocol: 'openai_compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-max', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-plus', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-vl-plus', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-72B-Instruct', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.5-plus', expectedMax: 32_768 },
      { protocol: 'openai_compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-plus-0111', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5v', expectedMax: 16_384 },
      { protocol: 'openai_compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6v', expectedMax: 16_384 },
      { protocol: 'openai_compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6v-flash', expectedMax: 16_384 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k-vision-preview', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5', expectedMax: 32_768 },
      { protocol: 'openai_compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-1-5-vision-pro-32k-250115', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-vision-250815', expectedMax: 16_384 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-vision', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-vision', expectedMax: 8_192 },
      { protocol: 'openai_compatible', baseUrl: 'https://qianfan.baidubce.com/v2', model: 'ernie-4.5-vl-28b-a3b', expectedMax: 8_192 },
      { protocol: 'openai_responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', expectedMax: 16_384 },
      { protocol: 'openai_responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', expectedMax: 16_384 },
      { protocol: 'openai_responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', expectedMax: 32_768 },
      { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet-20241022', expectedMax: 8_192 },
      { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-6', expectedMax: 32_768 },
      { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', expectedMax: 32_768 },
      { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash', expectedMax: 32_768 },
      { protocol: 'openai_compatible', baseUrl: 'https://api.minimax.io/v1', model: 'MiniMax-M3.1-Flash', expectedMax: 32_768 },
      // 本地 Ollama 预设中未命中前缀规则的模型也遵循预设上限
      { protocol: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'gemma3:12b', expectedMax: 8_192 }
    ];

    for (const c of cases) {
      const caps = resolveProviderCapabilities(c.protocol, c.baseUrl, c.model);
      expect(caps.maxOutputTokens).toBe(c.expectedMax);
      expect(clampMaxOutputTokens(32_768, caps)).toBe(c.expectedMax);
      expect(clampMaxOutputTokens(2_048, caps)).toBe(2_048);
    }
  });

  it('openai_compatible 纯文本发送字符串 content，多模态带图发送数组，且按厂商精确控制 detail/stream_options/response_format/temperature/x-title', () => {
    const sampleImg = [{ mimeType: 'image/png', base64: 'AAAA' }];

    // 1. DeepSeek 纯文本：user content 必须是纯字符串，max_tokens 钳位到 8192，且自动补充 JSON 提示字样
    const deepseekText = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-deepseek',
      model: 'deepseek-chat',
      systemPrompt: '只返回结构化结果',
      userPrompt: '解析以下内容',
      encodedImages: [],
      maxOutputTokens: 32_768,
      temperature: 0.1
    });
    const dsMessages = deepseekText.body.messages as Array<{ role: string; content: unknown }>;
    expect(dsMessages[1]?.content).toBe('解析以下内容');
    expect(dsMessages[0]?.content).toContain('JSON');
    expect(deepseekText.body.max_tokens).toBe(8_192);
    expect(deepseekText.body.response_format).toEqual({ type: 'json_object' });
    expect(deepseekText.body.stream_options).toEqual({ include_usage: true });

    // 2. deepseek-reasoner 与 kimi-k2.5：省略 temperature；deepseek-reasoner 同时省略 response_format
    const dsReasoner = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-deepseek',
      model: 'deepseek-reasoner',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 32_768,
      temperature: 0.2
    });
    expect(dsReasoner.body).not.toHaveProperty('temperature');
    expect(dsReasoner.body).not.toHaveProperty('response_format');
    expect(dsReasoner.body.max_tokens).toBe(32_768);

    const kimiPayload = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-mock-kimi',
      model: 'kimi-k2.5',
      systemPrompt: 'return JSON',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 32_768,
      temperature: 0.3
    });
    expect(kimiPayload.body).not.toHaveProperty('temperature');
    expect(kimiPayload.body.max_tokens).toBe(32_768);

    // 3. 智谱 GLM-4V 带图调用：省略 stream_options、response_format、image_url.detail，temperature 钳位到 [0.05, 0.95]，max_tokens 钳位 8192
    const zhipuVision = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'sk-mock-zhipu',
      model: 'glm-4v-plus-0111',
      systemPrompt: '提取体检项目',
      userPrompt: '看图提取',
      encodedImages: sampleImg,
      maxOutputTokens: 32_768,
      temperature: 0
    });
    expect(zhipuVision.body.max_tokens).toBe(8_192);
    expect(zhipuVision.body.temperature).toBe(0.05);
    expect(zhipuVision.body).not.toHaveProperty('stream_options');
    expect(zhipuVision.body).not.toHaveProperty('response_format');
    const zhipuUserParts = (zhipuVision.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
    expect(Array.isArray(zhipuUserParts)).toBe(true);
    expect(zhipuUserParts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA' });

    // 4. MiniMax（含 minixxi.com 域名）：temperature 上限钳位 0.95，省略 stream_options 与 detail
    const minimaxPayload = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.minixxi.com/v1',
      apiKey: 'sk-mock-minimax',
      model: 'MiniMax-M3.1-Flash',
      systemPrompt: '输出 JSON',
      userPrompt: '看图',
      encodedImages: sampleImg,
      maxOutputTokens: 32_768,
      temperature: 1.5
    });
    expect(minimaxPayload.body.temperature).toBe(0.95);
    expect(minimaxPayload.body).not.toHaveProperty('stream_options');
    const mmParts = (minimaxPayload.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
    expect(mmParts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA' });

    // 5. 百度千帆（baidubce.com / baiduqianfan.ai）与腾讯混元：省略 stream_options、detail 及带图 response_format
    for (const [baseUrl, model] of [
      ['https://qianfan.baidubce.com/v2', 'ernie-4.5-vl-28b-a3b'],
      ['https://api.baiduqianfan.ai/v2', 'ernie-4.5-vl-28b-a3b'],
      ['https://api.hunyuan.cloud.tencent.com/v1', 'hunyuan-vision']
    ] as const) {
      const payload = buildProtocolPayload({
        protocol: 'openai_compatible',
        baseUrl,
        apiKey: 'sk-mock-cn',
        model,
        systemPrompt: '输出 JSON',
        userPrompt: '读图',
        encodedImages: sampleImg,
        maxOutputTokens: 32_768,
        temperature: 0.1
      });
      expect(payload.body.max_tokens).toBe(8_192);
      expect(payload.body).not.toHaveProperty('stream_options');
      expect(payload.body).not.toHaveProperty('response_format');
      const parts = (payload.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
      expect(parts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA' });
    }

    // 6. OpenRouter 与 DashScope Qwen3.5：保留 detail:'high' 与 stream_options；OpenRouter 附带 x-title 请求头
    const openrouterPayload = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-mock',
      model: 'qwen/qwen3.5-plus',
      systemPrompt: '输出 JSON',
      userPrompt: '读图',
      encodedImages: sampleImg,
      maxOutputTokens: 32_768,
      temperature: 0.1
    });
    expect(openrouterPayload.headers['x-title']).toBe('Family Health Desktop');
    expect(openrouterPayload.body.stream_options).toEqual({ include_usage: true });
    expect(openrouterPayload.body.response_format).toEqual({ type: 'json_object' });
    const orParts = (openrouterPayload.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
    expect(orParts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA', detail: 'high' });

    // 7. DashScope qwen-vl-max 带图自动省略 response_format，但保留 detail:'high'
    const qwenVlPayload = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-mock-qwen',
      model: 'qwen-vl-max',
      systemPrompt: '输出 JSON',
      userPrompt: '读图',
      encodedImages: sampleImg,
      maxOutputTokens: 32_768,
      temperature: 0.1
    });
    expect(qwenVlPayload.body.max_tokens).toBe(8_192);
    expect(qwenVlPayload.body).not.toHaveProperty('response_format');
    const qwenParts = (qwenVlPayload.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
    expect(qwenParts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA', detail: 'high' });
  });

  it('HTTP 400/422 提示不支持可选参数时自动降级并仅重试 1 次，且绝不泄露上游原文或密钥', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-secret-xyz',
      model: 'deepseek-flash',
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentBodies.push(parsed);
        if (sentBodies.length === 1) {
          return new Response(JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: 'unsupported fields: response_format, stream_options, temperature and max_tokens exceeds limit'
            }
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":18}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });

    const res = await client.generateStructured({
      purpose: 'extract',
      systemPrompt: '提取 JSON',
      userPrompt: '测试降级',
      schema: SimpleSchema,
      maxOutputTokens: 32_768,
      temperature: 0.2
    });
    expect(res.data).toEqual({ ok: true, value: 18 });
    expect(res.httpCallsMade).toBe(2);
    expect(sentBodies).toHaveLength(2);
    // 第一次带有完整可选字段，第二次全部降级剥除且 max_tokens 降至 8192
    expect(sentBodies[0]).toHaveProperty('response_format');
    expect(sentBodies[0]).toHaveProperty('stream_options');
    expect(sentBodies[0]).toHaveProperty('temperature', 0.2);
    expect(sentBodies[0]).toHaveProperty('max_tokens', 32_768);
    expect(sentBodies[1]).not.toHaveProperty('response_format');
    expect(sentBodies[1]).not.toHaveProperty('stream_options');
    expect(sentBodies[1]).not.toHaveProperty('temperature');
    expect(sentBodies[1]).toHaveProperty('max_tokens', 8_192);

    // 验证带图片时 image_url.detail 触发 422 也能自动剥除重试 1 次
    const tempDir = await mkdtemp(join(tmpdir(), 'fh-http-compat-'));
    try {
      const imgPath = join(tempDir, 'page.png');
      await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const detailBodies: Array<Record<string, unknown>> = [];
      const detailClient = new DirectHttpModelClient({
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-mock-detail',
        model: 'gpt-4o',
        fetchImpl: async (_url, init) => {
          detailBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (detailBodies.length === 1) {
            return new Response(JSON.stringify({
              error: { message: 'unknown field: image_url.detail' }
            }), { status: 422, headers: { 'content-type': 'application/json' } });
          }
          return createSseResponse([
            'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":5}"},"finish_reason":"stop"}]}\n\n'
          ]);
        }
      });
      const detailRes = await detailClient.generateStructured({
        purpose: 'extract',
        systemPrompt: '返回 JSON',
        userPrompt: '看图',
        images: [{ path: imgPath, mimeType: 'image/png' }],
        schema: SimpleSchema
      });
      expect(detailRes.httpCallsMade).toBe(2);
      const firstImgPart = ((detailBodies[0]?.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>)[1];
      const secondImgPart = ((detailBodies[1]?.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>)[1];
      expect(firstImgPart?.image_url).toHaveProperty('detail', 'high');
      expect(secondImgPart?.image_url).not.toHaveProperty('detail');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }

    // 连续 400 仅重试 1 次（总计 2 次调用），且对外 safeMessage 绝不泄露上游原文或密钥
    let failCount = 0;
    const alwaysFailClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-leak-guard',
      model: 'deepseek-flash',
      fetchImpl: async () => {
        failCount += 1;
        return new Response(JSON.stringify({
          error: { message: 'unsupported response_format for key sk-mock-leak-guard raw-upstream-msg' }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    });
    const caught = await alwaysFailClient.generateStructured({
      purpose: 'extract',
      systemPrompt: '返回 JSON',
      userPrompt: '测试失败上限',
      schema: SimpleSchema
    }).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(ModelError);
    expect(failCount).toBe(2);
    expect((caught as ModelError).httpCallsMade).toBe(2);
    expect((caught as ModelError).safeMessage).not.toContain('sk-mock-leak-guard');
    expect((caught as ModelError).safeMessage).not.toContain('raw-upstream-msg');
  });

  it('纯文本模型误传图片错误被精确分类为中文提示且不做无效重试', async () => {
    const expectedSafeMsg =
      '当前所选模型不支持图片输入，请在模型设置中切换为多模态视觉模型（如 gemini-3.8-flash、gpt-5-mini、qwen3.5-plus、deepseek-flash 等）';

    const samples = [
      JSON.stringify({ error: { type: 'invalid_request_error', message: 'Failed to deserialize: unknown variant `image_url`, expected `text`' } }),
      JSON.stringify({ error: { message: 'This model does not support image input.' } }),
      JSON.stringify({ error: { message: 'deepseek-chat is not a vision model' } }),
      JSON.stringify({ error: { message: 'Model does not support multimodal requests' } }),
      'Bad Request: image_url is not supported for this deployment',
      'Bad Request: vision is not supported',
      'Bad Request: multimodal input rejected'
    ];

    for (const body of samples) {
      const err = classifyHttpFailure(400, body, new Headers());
      expect(err.code).toBe('fatal');
      expect(err.retryable).toBe(false);
      expect(err.safeMessage).toBe(expectedSafeMsg);
    }

    // 端到端通过 DirectHttpModelClient 调用时，不得触发参数降级重试（仅调用 1 次）
    let calls = 0;
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-ds',
      model: 'deepseek-chat',
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'unknown variant `image_url`, expected `text` (response_format)'
          }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    });
    await expect(
      client.generateStructured({
        purpose: 'extract',
        systemPrompt: '提取 JSON',
        userPrompt: '测试图片误传',
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'fatal',
      retryable: false,
      httpCallsMade: 1,
      safeMessage: expectedSafeMsg
    });
    expect(calls).toBe(1);
  });

  it('checkConnection 使用 2048 输出上限（受 clampMaxOutputTokens 约束）且发送纯文本字符串', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-ping',
      model: 'deepseek-reasoner',
      fetchImpl: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });

    const check = await client.checkConnection();
    expect(check.ok).toBe(true);
    expect(capturedBodies).toHaveLength(1);
    const body = capturedBodies[0];
    expect(body?.['max_tokens']).toBe(2_048);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('response_format');
    const msgs = body?.['messages'] as Array<{ role: string; content: unknown }>;
    expect(typeof msgs[1]?.content).toBe('string');
  });

  it('已知纯文本模型带图调用在读取本地图片与发起 fetch 之前直接拦截，不外发体检原图', async () => {
    const expectedPreflightMsg =
      '当前所选模型为纯文本模型，不支持读取图片，请在模型设置中切换为多模态视觉模型（如 gemini-3.8-flash、gpt-5-mini、qwen3.5-plus、deepseek-flash 等）';

    let fetchCalls = 0;
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-preflight',
      model: 'deepseek-chat',
      fetchImpl: async () => {
        fetchCalls += 1;
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":1}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });

    // 传入不存在的路径也能证明在 encodeImagesBase64 读取文件之前即已拦截，且 fetch 零调用
    await expect(
      client.generateStructured({
        purpose: 'extract',
        systemPrompt: '提取 JSON',
        userPrompt: '读图',
        images: [{ path: '/Users/example/nonexistent-page.png', mimeType: 'image/png' }],
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'fatal',
      retryable: false,
      httpCallsMade: 0,
      safeMessage: expectedPreflightMsg
    });
    expect(fetchCalls).toBe(0);

    // modelOverride 指向纯文本模型同样在发包前拦截
    const visionDefaultClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-mock-qwen',
      model: 'qwen3.5-plus',
      fetchImpl: async () => {
        fetchCalls += 1;
        return createSseResponse([]);
      }
    });
    await expect(
      visionDefaultClient.generateStructured({
        purpose: 'extract',
        modelOverride: 'qwen-plus',
        systemPrompt: '提取 JSON',
        userPrompt: '读图',
        images: [{ path: '/Users/example/nonexistent-page-2.png', mimeType: 'image/png' }],
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'fatal',
      retryable: false,
      httpCallsMade: 0,
      safeMessage: expectedPreflightMsg
    });
    expect(fetchCalls).toBe(0);

    // 同一纯文本模型无图片时正常放行（例如综合分析或连通性测试）
    const textOnlyRes = await client.generateStructured({
      purpose: 'assess',
      systemPrompt: '返回 JSON',
      userPrompt: '纯文本分析',
      schema: SimpleSchema
    });
    expect(textOnlyRes.data).toEqual({ ok: true, value: 1 });
    expect(fetchCalls).toBe(1);
  });

  it('multimodal 报错匹配已收紧：仅拒绝多模态能力时命中视觉错误，普通参数报错不误伤且仍可自动降级重试', async () => {
    const visionErrMsg =
      '当前所选模型不支持图片输入，请在模型设置中切换为多模态视觉模型（如 gemini-3.8-flash、gpt-5-mini、qwen3.5-plus、deepseek-flash 等）';

    // 明确的拒绝多模态提示依然命中视觉不支持分类
    for (const body of [
      JSON.stringify({ error: { message: 'This model is not multimodal' } }),
      JSON.stringify({ error: { message: 'multimodal requests are not supported' } }),
      JSON.stringify({ error: { message: 'unsupported multimodal content' } }),
      JSON.stringify({ error: { message: 'model does not support vision' } })
    ]) {
      const err = classifyHttpFailure(400, body, new Headers());
      expect(err.code).toBe('fatal');
      expect(err.safeMessage).toBe(visionErrMsg);
    }

    // 仅偶然提及 multimodal 的普通 400/422 参数错误不得误判为不支持图片
    const benignErr = classifyHttpFailure(
      400,
      JSON.stringify({ error: { message: 'multimodal model does not support response_format' } }),
      new Headers()
    );
    expect(benignErr.safeMessage).not.toContain('不支持图片输入');

    // 且此类提及 multimodal 的参数报错仍能正常触发 1 次参数降级重试并成功
    const sentBodies: Array<Record<string, unknown>> = [];
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-mm-degrade',
      model: 'deepseek-flash',
      fetchImpl: async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (sentBodies.length === 1) {
          return new Response(JSON.stringify({
            error: { message: 'multimodal endpoint rejected max_tokens: 32768 and response_format' }
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":66}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });

    const res = await client.generateStructured({
      purpose: 'extract',
      systemPrompt: '输出 JSON',
      userPrompt: '测试不误伤',
      maxOutputTokens: 32_768,
      schema: SimpleSchema
    });
    expect(res.data).toEqual({ ok: true, value: 66 });
    expect(res.httpCallsMade).toBe(2);
    expect(sentBodies[1]).not.toHaveProperty('response_format');
    expect(sentBodies[1]).toHaveProperty('max_tokens', 8_192);
  });

  it('Claude 5.x 首包即省略 temperature，Claude 4.x/3.x 仍保留 temperature', () => {
    for (const model of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5']) {
      const caps = resolveProviderCapabilities('anthropic', 'https://api.anthropic.com', model);
      expect(caps.supportsTemperature).toBe(false);
      const payload = buildProtocolPayload({
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-mock',
        model,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        encodedImages: [],
        maxOutputTokens: 16_384,
        temperature: 0.1
      });
      expect(payload.body).not.toHaveProperty('temperature');
    }

    // OpenRouter 聚合的 anthropic/claude-sonnet-5.5 同样首包省略 temperature
    const orClaude5 = buildProtocolPayload({
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-mock',
      model: 'anthropic/claude-sonnet-5.5',
      systemPrompt: '输出 JSON',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 16_384,
      temperature: 0.1
    });
    expect(orClaude5.body).not.toHaveProperty('temperature');

    // Claude 4.x 与 3.x 继续保留 temperature
    const claude4 = buildProtocolPayload({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-mock',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      encodedImages: [],
      maxOutputTokens: 16_384,
      temperature: 0.1
    });
    expect(claude4.body).toHaveProperty('temperature', 0.1);
  });

  it('HTTP 413 与 context_too_large 优先于模态不支持判定，且含 multimodal 的 422 可选参数报错正常触发降级重试', async () => {
    // HTTP 413（无论 JSON 或纯文本）即使正文含 multimodal/does not support multimodal 也必须归类为 context_too_large
    const err413Json = classifyHttpFailure(
      413,
      JSON.stringify({ error: { message: 'Request too large: multimodal input rejected' } }),
      new Headers()
    );
    expect(err413Json.code).toBe('context_too_large');

    const err413Text = classifyHttpFailure(
      413,
      '413 Payload Too Large: multimodal image exceeds limit',
      new Headers()
    );
    expect(err413Text.code).toBe('context_too_large');

    const errCtxExceeded = classifyHttpFailure(
      400,
      JSON.stringify({ error: { code: 'context_length_exceeded', message: 'multimodal input rejected: too many tokens' } }),
      new Headers()
    );
    expect(errCtxExceeded.code).toBe('context_too_large');

    const errCtxTooLargeCode = classifyHttpFailure(
      400,
      JSON.stringify({ error: { code: 'context_too_large', message: 'input exceeds model context' } }),
      new Headers()
    );
    expect(errCtxTooLargeCode.code).toBe('context_too_large');

    // 400 显式 context_length_exceeded 且同时提及 max_tokens 时，严禁参数降级重试（仅发 1 次请求）
    let ctxCalls = 0;
    const ctxClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-ctx',
      model: 'deepseek-flash',
      fetchImpl: async () => {
        ctxCalls += 1;
        return new Response(JSON.stringify({
          error: {
            code: 'context_length_exceeded',
            message: 'This model maximum context length is 8192 tokens; please reduce max_tokens or prompt'
          }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    });
    await expect(
      ctxClient.generateStructured({
        purpose: 'extract',
        systemPrompt: '输出 JSON',
        userPrompt: '测试显式上下文超限优先',
        maxOutputTokens: 32_768,
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'context_too_large',
      retryable: false,
      httpCallsMade: 1
    });
    expect(ctxCalls).toBe(1);

    // 422 明确提示可选参数 response_format 在 multimodal 请求下不支持时，不误判为 fatal，正常走 1 次参数降级
    const sentBodies: Array<Record<string, unknown>> = [];
    const client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-422-mm',
      model: 'deepseek-flash',
      fetchImpl: async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (sentBodies.length === 1) {
          return new Response(JSON.stringify({
            error: { message: 'multimodal input does not support response_format' }
          }), { status: 422, headers: { 'content-type': 'application/json' } });
        }
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":42}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });
    const res = await client.generateStructured({
      purpose: 'extract',
      systemPrompt: '输出 JSON',
      userPrompt: '测试 422 多模态可选参数降级',
      schema: SimpleSchema
    });
    expect(res.data).toEqual({ ok: true, value: 42 });
    expect(res.httpCallsMade).toBe(2);
    expect(sentBodies[0]).toHaveProperty('response_format');
    expect(sentBodies[1]).not.toHaveProperty('response_format');
  });

  it('extractServerMaxOutputTokens 精准解析服务端明示上限，并支持 Gemini maxOutputTokens 与首包 8192 对半降级', async () => {
    expect(extractServerMaxOutputTokens('Valid range of max_tokens is [1, 4096]')).toBe(4_096);
    expect(extractServerMaxOutputTokens('max_tokens must be <= 4096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('max_tokens must be at most 4096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('maxOutputTokens cannot exceed 4096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('Invalid request: maximum output tokens is 4,096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('max_tokens=16384 exceeds the maximum allowed value of 4096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('参数 max_tokens 超限，不能超过 4096')).toBe(4_096);
    expect(extractServerMaxOutputTokens('max_tokens must be <= 64')).toBe(64);
    expect(extractServerMaxOutputTokens('max_tokens must be <= 128000')).toBe(65_536);
    expect(extractServerMaxOutputTokens('max_tokens: 8192 is invalid')).toBeNull();

    // 0. 服务端明示输出上限小于 256（如 <= 64）时，直接抛 fatal 且仅发 1 次请求，不盲目抬高重发
    let tinyCapCalls = 0;
    const tinyCapClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-tiny',
      model: 'deepseek-flash',
      fetchImpl: async () => {
        tinyCapCalls += 1;
        return new Response(JSON.stringify({
          error: { message: 'max_tokens must be <= 64' }
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    });
    await expect(
      tinyCapClient.generateStructured({
        purpose: 'extract',
        systemPrompt: '输出 JSON',
        userPrompt: '测试过小上限终止',
        maxOutputTokens: 32_768,
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({
      code: 'fatal',
      retryable: false,
      httpCallsMade: 1,
      safeMessage: '当前模型允许的输出上限过小，无法完成结构化报告整理'
    });
    expect(tinyCapCalls).toBe(1);

    // 1. Gemini maxOutputTokens 报错含明示上限 4096 时，精准降至 4096 并重试 1 次
    const geminiBodies: Array<Record<string, unknown>> = [];
    const geminiClient = new DirectHttpModelClient({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaMockGeminiKey',
      model: 'gemini-4-carbon',
      fetchImpl: async (_url, init) => {
        geminiBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (geminiBodies.length === 1) {
          return new Response(JSON.stringify({
            error: { message: 'Invalid value for generationConfig.maxOutputTokens: cannot exceed 4096' }
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return createSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"{\\"ok\\":true,\\"value\\":12}"}]},"finishReason":"STOP"}]}\n\n'
        ]);
      }
    });
    const geminiRes = await geminiClient.generateStructured({
      purpose: 'extract',
      systemPrompt: '输出 JSON',
      userPrompt: '测试 Gemini 上限降级',
      maxOutputTokens: 32_768,
      schema: SimpleSchema
    });
    expect(geminiRes.data).toEqual({ ok: true, value: 12 });
    expect(geminiRes.httpCallsMade).toBe(2);
    expect((geminiBodies[0]?.generationConfig as Record<string, unknown>)?.maxOutputTokens).toBe(32_768);
    expect((geminiBodies[1]?.generationConfig as Record<string, unknown>)?.maxOutputTokens).toBe(4_096);

    // 2. 首包已是 8192 且服务端未明示具体数字时，自动对半降至 4096 并重试 1 次
    const halfBodies: Array<Record<string, unknown>> = [];
    const halfClient = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-mock-qwen',
      model: 'qwen3-vl-plus',
      fetchImpl: async (_url, init) => {
        halfBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (halfBodies.length === 1) {
          return new Response(JSON.stringify({
            error: { message: 'max_tokens is too large for this model' }
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true,\\"value\\":24}"},"finish_reason":"stop"}]}\n\n'
        ]);
      }
    });
    const halfRes = await halfClient.generateStructured({
      purpose: 'extract',
      systemPrompt: '输出 JSON',
      userPrompt: '测试 8192 对半降级',
      maxOutputTokens: 32_768,
      schema: SimpleSchema
    });
    expect(halfRes.data).toEqual({ ok: true, value: 24 });
    expect(halfRes.httpCallsMade).toBe(2);
    expect(halfBodies[0]?.max_tokens).toBe(8_192);
    expect(halfBodies[1]?.max_tokens).toBe(4_096);
  });

  it('同步适配腾讯 TokenHub 域名与新 catalog 模型（hy4-flash/hy4/deepseek-v4-pro/Qwen3-VL/ernie-4.5-turbo-vl/gemini-4-carbon）', async () => {
    const sampleImg = [{ mimeType: 'image/png', base64: 'AAAA' }];

    // 腾讯 TokenHub 主域名与国际域名均归属 hunyuan，省略 stream_options 与 detail
    for (const [baseUrl, model, expectedMax] of [
      ['https://tokenhub.tencentmaas.com/v1', 'hy4-flash', 16_384],
      ['https://tokenhub-intl.tencentmaas.com/v1', 'hy4', 16_384]
    ] as const) {
      const caps = resolveProviderCapabilities('openai_compatible', baseUrl, model);
      expect(caps.providerId).toBe('hunyuan');
      expect(caps.maxOutputTokens).toBe(expectedMax);
      expect(caps.supportsStreamOptions).toBe(false);
      expect(caps.supportsImageDetail).toBe(false);

      const payload = buildProtocolPayload({
        protocol: 'openai_compatible',
        baseUrl,
        apiKey: 'sk-mock-tokenhub',
        model,
        systemPrompt: '输出 JSON',
        userPrompt: '读图',
        encodedImages: sampleImg,
        maxOutputTokens: 32_768,
        temperature: 0.1
      });
      expect(payload.body.max_tokens).toBe(expectedMax);
      expect(payload.body).not.toHaveProperty('stream_options');
      expect(payload.body.response_format).toEqual({ type: 'json_object' });
      const parts = (payload.body.messages as Array<{ content: unknown }>)[1]?.content as Array<Record<string, unknown>>;
      expect(parts[1]?.image_url).toEqual({ url: 'data:image/png;base64,AAAA' });
    }

    // 新 catalog 其余模型上限核对
    expect(resolveProviderCapabilities('openai_compatible', 'https://api.deepseek.com/v1', 'deepseek-v4-pro').maxOutputTokens).toBe(32_768);
    expect(resolveProviderCapabilities('openai_compatible', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen3-VL-32B-Instruct').maxOutputTokens).toBe(8_192);
    expect(resolveProviderCapabilities('openai_compatible', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen3-VL-8B-Instruct').maxOutputTokens).toBe(8_192);
    expect(resolveProviderCapabilities('openai_compatible', 'https://qianfan.baidubce.com/v2', 'ernie-4.5-turbo-vl').maxOutputTokens).toBe(8_192);
    expect(resolveProviderCapabilities('gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-4-carbon').maxOutputTokens).toBe(32_768);

    // deepseek-v4-pro 属于纯文本推理模型，带图调用同样在前置阶段直接拦截（0 次 fetch）
    let fetchCalls = 0;
    const dsV4Client = new DirectHttpModelClient({
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-mock-dsv4',
      model: 'deepseek-v4-pro',
      fetchImpl: async () => {
        fetchCalls += 1;
        return createSseResponse([]);
      }
    });
    await expect(
      dsV4Client.generateStructured({
        purpose: 'extract',
        systemPrompt: '提取 JSON',
        userPrompt: '读图',
        images: [{ path: '/Users/example/nonexistent-v4.png', mimeType: 'image/png' }],
        schema: SimpleSchema
      })
    ).rejects.toMatchObject({ code: 'fatal', retryable: false, httpCallsMade: 0 });
    expect(fetchCalls).toBe(0);
  });
});
