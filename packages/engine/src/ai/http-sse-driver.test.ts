import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildProtocolEndpoint,
  buildProtocolPayload,
  classifyHttpFailure,
  DirectHttpModelClient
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
});
