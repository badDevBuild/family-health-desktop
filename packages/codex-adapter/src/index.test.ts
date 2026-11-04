import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CodexRpcClient, redactSensitiveLog, type JsonRpcTransport } from './index.js';

function createHarness() {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  let terminated = false;
  const transport: JsonRpcTransport = {
    input: toServer,
    output: fromServer,
    terminate: () => { terminated = true; }
  };
  const client = new CodexRpcClient(transport, { requestTimeoutMs: 100 });
  return { client, toServer, fromServer, terminated: () => terminated };
}

describe('Codex RPC framing', () => {
  it('小帧后同chunk的超长尾帧及时关闭，关闭后忽略迟到数据', async () => {
    const toServer = new PassThrough(), fromServer = new PassThrough();
    let terminated = 0;
    const client = new CodexRpcClient({ input: toServer, output: fromServer, terminate: () => { terminated += 1; } }, { maxFrameBytes: 64 });
    const closed: Error[] = [], messages: unknown[] = [];
    client.on('closed', error => closed.push(error));
    client.on('notification', event => messages.push(event));
    fromServer.write('{"method":"small"}\n' + 'x'.repeat(65));
    fromServer.write('{"method":"late"}\n');
    expect(closed.map(error => error.message)).toEqual(['CODEX_RPC_FRAME_TOO_LARGE']);
    expect(terminated).toBe(1);
    expect(messages).toHaveLength(1);
    await expect(client.request('thread/read', {})).rejects.toThrow('CODEX_RPC_CLOSED');
  });
  it('正式initialize允许推理摘要活动信号，但继续禁收原始推理正文', async () => {
    const harness = createHarness(); const pending = harness.client.initialize();
    const request = JSON.parse((harness.toServer.read()?.toString() ?? '').trim());
    expect(request.params.capabilities.optOutNotificationMethods).toContain('item/reasoning/textDelta');
    expect(request.params.capabilities.optOutNotificationMethods).not.toContain('item/reasoning/summaryTextDelta');
    expect(request.params.capabilities.optOutNotificationMethods).toContain('item/reasoning/summaryPartAdded');
    harness.fromServer.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
    await pending; harness.client.shutdown();
  });

  it('能把拆分的响应帧关联到请求', async () => {
    const harness = createHarness();
    const request = harness.client.request<{ ok: boolean }>('account/read', {});
    const written = harness.toServer.read()?.toString() ?? '';
    const id = JSON.parse(written.trim()).id;
    const response = JSON.stringify({ id, result: { ok: true } });
    harness.fromServer.write(response.slice(0, 6));
    harness.fromServer.write(`${response.slice(6)}\n`);
    await expect(request).resolves.toEqual({ ok: true });
  });

  it('默认拒绝服务端工具与权限请求', async () => {
    const harness = createHarness();
    harness.fromServer.write(`${JSON.stringify({ id: 77, method: 'item/commandExecution/requestApproval', params: {} })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    const reply = JSON.parse((harness.toServer.read()?.toString() ?? '').trim());
    expect(reply.id).toBe(77);
    expect(reply.error.message).toBe('REQUEST_DENIED_BY_HEALTH_APP');
  });

  it('拒绝没有换行且超过预算的 RPC 帧', async () => {
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    let terminated = false;
    const client = new CodexRpcClient({
      input: toServer,
      output: fromServer,
      terminate: () => { terminated = true; }
    }, { maxFrameBytes: 32 });
    const protocolErrors: Error[] = [];
    client.on('protocolError', (error) => protocolErrors.push(error));
    fromServer.write('x'.repeat(33));
    await new Promise((resolve) => setImmediate(resolve));
    expect(protocolErrors[0]?.message).toBe('CODEX_RPC_FRAME_TOO_LARGE');
    expect(terminated).toBe(true);
  });

  it('日志脱敏认证信息', () => {
    expect(redactSensitiveLog('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi');
  });

  it('App Server 的 error 重连通知不会触发 Node 未处理异常', async () => {
    const harness = createHarness();
    const notifications: unknown[] = [];
    const serverErrors: unknown[] = [];
    harness.client.on('notification', (value) => notifications.push(value));
    harness.client.on('serverError', (value) => serverErrors.push(value));
    const payload = { error: { message: 'Reconnecting... 2/5' }, willRetry: true };
    harness.fromServer.write(`${JSON.stringify({ method: 'error', params: payload })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifications).toEqual([{ method: 'error', params: payload }]);
    expect(serverErrors).toEqual([payload]);
  });
});
