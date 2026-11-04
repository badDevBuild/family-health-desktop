import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexRpcClient } from '@codex';
import { stableHash } from '@core';
import type { RuntimeTurnRecovery, RuntimeRecoveryDiagnostic } from '@contracts';
import { CodexRuntimeManager } from './codex-runtime.js';
import { HEALTH_STARTUP_RECEIPT_GRACE_MS, HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT } from './ai-runtime-policy.js';
import { STRUCTURED_OUTPUT_MAX_WHITESPACE } from './codex-output-budget.js';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const operation of cleanup.splice(0)) operation(); vi.useRealTimers(); });
const input = { prompt: '仅供合成恢复测试', aiPreferences: { modelId: 'gpt-6.1-sol', reasoningEffort: 'medium' as const },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'health-startup-recovery-'));
  const executable = join(dir,'fake-codex'); writeFileSync(executable,'synthetic');
  const toServer = new PassThrough(); const fromServer = new PassThrough();
  const client = new CodexRpcClient({ input: toServer, output: fromServer, terminate() {} }, { requestTimeoutMs: 10 });
  const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  let state: RuntimeTurnRecovery | null = null; const diagnostics: RuntimeRecoveryDiagnostic[] = [];
  const reply = (id: number, result: unknown) => fromServer.write(`${JSON.stringify({ id, result })}\n`);
  const notify = (method: string, params: unknown) => fromServer.write(`${JSON.stringify({ method, params })}\n`);
  const pendingStarts: number[] = []; const pendingTurns: number[] = [];
  const finalTurn = { id: 'owned-turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: '{"ok":true}' }], error: null };
  const controls = { delayThread: false, delayTurn: false, earlyTurn: false, autoComplete: true, completeOnInterrupt: false,
    completeDuringRead: false, readTurns: [] as Array<typeof finalTurn>, accountEmail: 'synthetic@example.com' };
  toServer.on('data', chunk => {
    for (const line of String(chunk).trim().split('\n')) {
      const request = JSON.parse(line); if (!request.id) continue;
      requests.push(request);
      if (request.method === 'account/read') reply(request.id, { account: { type: 'chatgpt', email: controls.accountEmail, planType: 'plus' }, requiresOpenaiAuth: true });
      else if (request.method === 'thread/start') {
        if (controls.delayThread) pendingStarts.push(request.id); else reply(request.id,{ thread: { id: 'owned-thread' } });
      } else if (request.method === 'turn/start') {
        pendingTurns.push(request.id);
        if (controls.earlyTurn) notify('turn/started',{ threadId: 'owned-thread', turn: { id: 'owned-turn', status: 'inProgress' } });
        if (!controls.delayTurn) reply(request.id,{ turn: { id: 'owned-turn' } });
        if (controls.autoComplete) queueMicrotask(() => notify('turn/completed',{ threadId: 'owned-thread', turn: finalTurn }));
      } else if (request.method === 'thread/read') {
        reply(request.id,{ thread: { id: 'owned-thread', turns: controls.readTurns } });
        if (controls.completeDuringRead) notify('turn/completed', { threadId: 'owned-thread', turn: finalTurn });
      }
      else if (request.method === 'turn/interrupt' && controls.completeOnInterrupt) {
        notify('turn/completed', { threadId: 'owned-thread', turn: { ...finalTurn, status: 'interrupted', items: [] } });
        reply(request.id, {});
      } else reply(request.id,{});
    }
  });
  const manager = new CodexRuntimeManager({ executable, runtimeVersion: 'synthetic', codexHome: join(dir,'runtime'),
    workingDirectory: dir, startupRequestTimeoutMs: 10, createClient: () => client });
  const recovery = { read: () => state, save: (value: RuntimeTurnRecovery) => { state = structuredClone(value); },
    diagnostic: (value: RuntimeRecoveryDiagnostic) => { diagnostics.push(value); },
    lateReceipt: (threadId: string, turnId: string) => {
      if (state?.phase === 'turn_starting' && state.threadId === threadId) state = { ...state, phase: 'turn_running', turnId };
    } };
  const run = (resumeOnly?: boolean, onCompletedResponse?: (response: { threadId: string; turnId: string; rawOutput: string }) => void) => manager.runStructuredTurn({ ...input, recovery, ...(resumeOnly === undefined ? {} : { resumeOnly }),
    ...(onCompletedResponse ? { onCompletedResponse } : {}),
    expectedAccountFingerprint: stableHash({ provider: 'codex-chatgpt', displayLabel: controls.accountEmail }) });
  cleanup.push(() => { manager.shutdown(); client.shutdown(); rmSync(dir,{ recursive: true, force: true }); });
  return { manager, client, controls, requests, pendingStarts, pendingTurns, reply, notify, finalTurn, recovery, run,
    diagnostics, get state() { return state; } };
}

describe('模型启动未知状态的安全续接', () => {
  it.each([' { "ok": true }\n', '{broken'])(
    '在JSON解析之前逐字交付真实终态原文：%s', async rawOutput => {
      const f = setup(); f.finalTurn.items[0]!.text = rawOutput;
      const received: unknown[] = [];
      const pending = f.run(false, response => {
        expect(f.state?.terminalStatus).toBe('completed'); received.push(response);
      });
      if (rawOutput === '{broken') await expect(pending).rejects.toThrow('CODEX_STRUCTURED_OUTPUT_INVALID');
      else await expect(pending).resolves.toMatchObject({ output: { ok: true } });
      expect(received).toEqual([{ threadId: 'owned-thread', turnId: 'owned-turn', rawOutput }]);
      expect(JSON.stringify(f.requests)).not.toContain('onCompletedResponse');
    });
  it('原文落盘失败阻止继续发布，保留已完成远端身份', async () => {
    const f = setup();
    await expect(f.run(false, () => { throw Error('SYNTHETIC_ARCHIVE_WRITE_FAILED'); }))
      .rejects.toThrow('SYNTHETIC_ARCHIVE_WRITE_FAILED');
    expect(f.state).toMatchObject({ terminalStatus: 'completed', threadId: 'owned-thread', turnId: 'owned-turn' });
  });
  it('异常空白只核实和中断所属轮次，保留真实终态与固定原因，不发新turn', async () => {
    const f = setup(); f.controls.autoComplete = false; f.controls.completeOnInterrupt = true;
    const pending = f.run().catch(error => error);
    await new Promise(resolve => setImmediate(resolve));
    f.notify('item/agentMessage/delta', { threadId: 'other-thread', turnId: 'other-turn', itemId: 'a', delta: ' '.repeat(STRUCTURED_OUTPUT_MAX_WHITESPACE + 1) });
    expect(f.requests.some(request => request.method === 'turn/interrupt')).toBe(false);
    f.notify('item/agentMessage/delta', { threadId: 'owned-thread', turnId: 'owned-turn', itemId: 'a', delta: ' '.repeat(STRUCTURED_OUTPUT_MAX_WHITESPACE + 1) });
    expect((await pending).message).toBe('CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'interrupted', turnStarts: 1 });
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.requests.find(request => request.method === 'turn/interrupt')?.params).toEqual({ threadId: 'owned-thread', turnId: 'owned-turn' });
    expect(f.diagnostics.filter(event => event.kind === 'structured_output_limit')).toEqual([expect.objectContaining({
      threadId: 'owned-thread', turnId: 'owned-turn', failureCode: 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED',
      outputLimit: { reason: 'consecutive_whitespace', observed: STRUCTURED_OUTPUT_MAX_WHITESPACE + 1,
        limit: STRUCTURED_OUTPUT_MAX_WHITESPACE }
    })]);
  });
  it('空白保护触发后原请求已有完整结果，先读取并保留完整结果', async () => {
    const f = setup(); f.controls.autoComplete = false;
    const pending = f.run(); await new Promise(resolve => setImmediate(resolve));
    f.controls.readTurns = [f.finalTurn];
    f.notify('item/agentMessage/delta', { threadId: 'owned-thread', turnId: 'owned-turn', itemId: 'a', delta: ' '.repeat(STRUCTURED_OUTPUT_MAX_WHITESPACE + 1) });
    await expect(pending).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.some(request => request.method === 'turn/interrupt')).toBe(false);
    expect(f.state?.terminalStatus).toBe('completed');
  });
  it('协议关闭及时结束等待且保留原因，不把未知轮次伪造为失败', async () => {
    const f = setup(); f.controls.autoComplete = false;
    const pending = f.run().catch(error => error); await new Promise(resolve => setImmediate(resolve));
    f.client.fail(new Error('CODEX_RPC_FRAME_TOO_LARGE'));
    expect((await pending).message).toBe('CODEX_RPC_FRAME_TOO_LARGE');
    expect(f.state).toMatchObject({ phase: 'turn_running', terminalStatus: null });
    expect(f.requests.some(request => request.method === 'turn/interrupt')).toBe(false);
  });
  it('仅恢复模式不发新请求；先读未知旧请求，有明确授权才为重分组保留superseded记录', async () => {
    const f = setup();
    await expect(f.run(true)).rejects.toThrow('CODEX_REVIEW_REPARTITION_REQUIRED');
    expect(f.requests.some(r => ['thread/start', 'turn/start'].includes(r.method))).toBe(false);
    const state: RuntimeTurnRecovery = { version: 1, phase: 'turn_running', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 8, connectionRecoveryStartedAt: new Date().toISOString() };
    f.recovery.save(state);
    await expect(f.run(true)).rejects.toThrow('CODEX_START_STATE_UNKNOWN');
    expect(f.state).toEqual(state);
    f.recovery.save({ ...state, phase: 'retry_authorized' });
    await expect(f.run(true)).rejects.toThrow('CODEX_REVIEW_REPARTITION_REQUIRED');
    expect(f.state).toEqual({ ...state, phase: 'superseded' });
    expect(f.diagnostics.at(-1)?.kind).toBe('state_superseded');
    expect(f.requests.filter(r => r.method === 'thread/read')).toHaveLength(2);
    expect(f.requests.some(r => ['thread/start', 'turn/start'].includes(r.method))).toBe(false);
    await expect(f.run()).rejects.toThrow('CODEX_REVIEW_REPARTITION_REQUIRED');
  });
  it.each(['completed', 'interrupted', 'failed'])('仅恢复先读取原%s终态，无新发送', async status => {
    const f = setup();
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 8, connectionRecoveryStartedAt: new Date().toISOString() });
    f.controls.readTurns = [{ ...f.finalTurn, status }];
    if (status === 'completed') await expect(f.run(true)).resolves.toMatchObject({ output: { ok: true } });
    else await expect(f.run(true)).rejects.toThrow('CODEX_REVIEW_REPARTITION_REQUIRED');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: status });
    expect(f.requests.some(r => ['thread/start', 'turn/start', 'turn/interrupt'].includes(r.method))).toBe(false);
  });
  it('输出上限不累计为连接重试，保留真实中断终态及固定输出原因', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.autoComplete = false; f.controls.completeOnInterrupt = true;
    const result = f.run().catch(error => error); await vi.advanceTimersByTimeAsync(0);
    f.notify('error', { threadId: 'owned-thread', turnId: 'owned-turn', willRetry: true,
      error: { message: 'Reconnecting... 1/5', codexErrorInfo: 'responseStreamDisconnected',
        additionalDetails: 'stream disconnected before completion: Incomplete response returned, reason: max_output_tokens' } });
    expect((await result).details).toMatchObject({ code: 'CODEX_OUTPUT_LIMIT_EXCEEDED', serviceCode: 'max_output_tokens' });
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'interrupted', connectionErrorCount: 0 });
  });
  it('仅恢复旧预算耗尽的运行请求，先核实真实中断后才允许重分组', async () => {
    const f = setup(); f.controls.completeOnInterrupt = true;
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 8, connectionRecoveryStartedAt: new Date().toISOString() });
    f.controls.readTurns = [{ ...f.finalTurn, status: 'inProgress', items: [] }];
    await expect(f.run(true)).rejects.toThrow('CODEX_REVIEW_REPARTITION_REQUIRED');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'interrupted', connectionErrorCount: 8 });
    expect(f.requests.filter(r => r.method === 'turn/interrupt')).toHaveLength(1);
    expect(f.requests.some(r => ['thread/start', 'turn/start'].includes(r.method))).toBe(false);
  });
  it('仅恢复查询发现真实429仍报告服务限制，不能当作可重分组信号', async () => {
    const f = setup();
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 8, connectionRecoveryStartedAt: new Date().toISOString() });
    f.controls.readTurns = [{ ...f.finalTurn, status: 'failed', items: [],
      error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } } as unknown as typeof f.finalTurn];
    await expect(f.run(true)).rejects.toThrow('CODEX_REQUEST_LIMITED_UNKNOWN');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'failed' });
    expect(f.requests.some(r => ['thread/start', 'turn/start'].includes(r.method))).toBe(false);
  });
  it.each([false, true])('连接预算耗尽后已完成回包优先于旧预算，包括查询期间完成：%s', async (duringRead) => {
    vi.useFakeTimers(); const f = setup();
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date(Date.now() - 86_400_000).toISOString(),
      terminalStatus: null, connectionErrorCount: 8, connectionRecoveryStartedAt: new Date(Date.now() - 600_000).toISOString() });
    f.controls.readTurns = [{ ...f.finalTurn, status: duringRead ? 'inProgress' : 'completed' }];
    f.controls.completeDuringRead = duringRead;
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'completed', turnStarts: 1, connectionErrorCount: 8 });
    expect(f.requests.filter(r => ['turn/start', 'turn/interrupt'].includes(r.method))).toHaveLength(0);
  });
  it('到达连接上限先核实原请求，已完成结果直接复用', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.autoComplete = false;
    const result = f.run(); await vi.advanceTimersByTimeAsync(0);
    f.controls.readTurns = [f.finalTurn];
    for (let i = 0; i < 8; i++) f.notify('error', { threadId: 'owned-thread', turnId: 'owned-turn', willRetry: true,
      error: { codexErrorInfo: 'responseStreamDisconnected' } });
    await expect(result).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(r => r.method === 'turn/interrupt')).toHaveLength(0);
    expect(f.state?.terminalStatus).toBe('completed');
  });
  it('本地中断继续接收真实终态，保留连接失败原因和服务中断状态', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.autoComplete = false; f.controls.completeOnInterrupt = true;
    const result = f.run().catch(error => error.message); await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 8; i++) f.notify('error', { threadId: 'owned-thread', turnId: 'owned-turn', willRetry: true,
      error: { codexErrorInfo: 'responseStreamDisconnected' } });
    expect(await result).toBe('CODEX_CONNECTION_FAILED');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'interrupted', connectionErrorCount: 8 });
  });
  it.each([false, true])('明确不再重试的失败回执持久化终态，包括启动回执前到达：%s', async (early) => {
    vi.useFakeTimers(); const f = setup(); f.controls.autoComplete = false; f.controls.delayTurn = early;
    const result = f.run().catch(error => error.message); await vi.advanceTimersByTimeAsync(0);
    f.notify('error', { threadId: 'owned-thread', turnId: 'owned-turn', willRetry: false,
      error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } });
    if (early) f.reply(f.pendingTurns[0]!, { turn: { id: 'owned-turn' } });
    expect(await result).toBe('CODEX_REQUEST_LIMITED_UNKNOWN');
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'failed', threadStarts: 1, turnStarts: 1 });
    f.controls.delayTurn = false; f.controls.autoComplete = true;
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.state).toMatchObject({ threadStarts: 2, turnStarts: 2 });
    expect(f.requests.filter(request => request.method === 'thread/read')).toHaveLength(0);
  });
  it.each([false, true])('确认恢复仍先查询原请求；有完整结果只复用，没有才有限重发：%s', async (completed) => {
    const f = setup();
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 0, connectionRecoveryStartedAt: null });
    if (completed) f.controls.readTurns = [f.finalTurn];
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'thread/read')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(completed ? 0 : 1);
    expect(f.state?.turnStarts).toBe(completed ? 1 : 2);
  });
  it('普通重试不把未知状态当未发送；确认也不能重置耗尽的预算', async () => {
    const f = setup();
    const old: RuntimeTurnRecovery = { version: 1, phase: 'turn_running', threadStarts: 3, turnStarts: 3,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 0, connectionRecoveryStartedAt: null };
    f.recovery.save(old);
    await expect(f.run()).rejects.toThrow('CODEX_START_STATE_UNKNOWN');
    f.recovery.save({ ...old, phase: 'retry_authorized' });
    await expect(f.run()).rejects.toThrow('CODEX_START_RECOVERY_EXHAUSTED');
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(0);
  });
  it.each([false, true])('确认后原轮次仍在运行时不重发，查询同刻终态也不丢失：%s', async (duringRead) => {
    vi.useFakeTimers(); const f = setup();
    f.recovery.save({ version: 1, phase: 'retry_authorized', threadStarts: 1, turnStarts: 1,
      threadId: 'owned-thread', turnId: 'owned-turn', turnStartedAt: new Date().toISOString(), terminalStatus: null,
      connectionErrorCount: 0, connectionRecoveryStartedAt: null });
    f.controls.readTurns = [{ ...f.finalTurn, status: 'inProgress', items: [] }];
    f.controls.completeDuringRead = duringRead;
    const result = f.run(); await vi.advanceTimersByTimeAsync(0);
    if (!duringRead) f.notify('turn/completed', { threadId: 'owned-thread', turn: f.finalTurn });
    await expect(result).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(0);
    expect(f.state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'completed', turnStarts: 1 });
  });
  it('thread/start晚回执沿同一请求继续，只有一次资料发送', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayThread = true;
    const result = f.run(); await vi.advanceTimersByTimeAsync(11);
    expect(f.state?.phase).toBe('thread_starting');
    f.reply(f.pendingStarts[0]!, { thread: { id: 'owned-thread' } });
    await expect(result).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'thread/start')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.state?.phase).toBe('turn_terminal');
    expect(f.diagnostics.some(event => event.kind === 'startup_waiting_late_reply')).toBe(true);
  });
  it('正式早到turn事件替代缺失启动回执，完整终态照常接纳', async () => {
    const f = setup(); f.controls.delayTurn = true; f.controls.earlyTurn = true;
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.diagnostics.some(event => event.kind === 'startup_event_receipt')).toBe(true);
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'turn/interrupt')).toHaveLength(0);
  });
  it('已接受但启动回执未知时，只读取原轮次完整结果，不重新发送', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayTurn = true; f.controls.autoComplete = false;
    const first = f.run().catch(error => error.message);
    await vi.advanceTimersByTimeAsync(10 + HEALTH_STARTUP_RECEIPT_GRACE_MS);
    expect(await first).toBe('CODEX_RPC_TIMEOUT:turn/start');
    expect(f.state?.phase).toBe('turn_starting');
    f.controls.readTurns = [f.finalTurn];
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'thread/start')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'thread/read')).toHaveLength(1);
    expect(f.state?.terminalStatus).toBe('completed');
  });
  it('回执仍不可核实，不把空历史或失效ephemeral当作可以盲重发', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayTurn = true; f.controls.autoComplete = false;
    const first = f.run().catch(error => error.message);
    await vi.advanceTimersByTimeAsync(10 + HEALTH_STARTUP_RECEIPT_GRACE_MS); await first;
    await expect(f.run()).rejects.toThrow('CODEX_START_STATE_UNKNOWN');
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.state?.turnStarts).toBe(1);
  });
  it('隔天恢复已完成回包不因原绝对等待期限失效，也不重新发送', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayTurn = true; f.controls.autoComplete = false;
    const first = f.run().catch(error => error.message);
    await vi.advanceTimersByTimeAsync(10 + HEALTH_STARTUP_RECEIPT_GRACE_MS); await first;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    f.controls.readTurns = [f.finalTurn];
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(f.requests.filter(request => request.method === 'turn/interrupt')).toHaveLength(0);
  });
  it('硬超时后的有效启动回执保留为恢复线索，不自动中断未取消的工作', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayTurn = true; f.controls.autoComplete = false;
    const first = f.run().catch(error => error.message);
    await vi.advanceTimersByTimeAsync(10 + HEALTH_STARTUP_RECEIPT_GRACE_MS); await first;
    f.reply(f.pendingTurns[0]!, { turn: { id: 'owned-turn' } });
    expect(f.state).toMatchObject({ phase: 'turn_running', turnId: 'owned-turn' });
    expect(f.requests.filter(request => request.method === 'turn/interrupt')).toHaveLength(0);
    f.controls.readTurns = [f.finalTurn];
    await expect(f.run()).resolves.toMatchObject({ output: { ok: true } });
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(1);
  });
  it('只有空线程启动失败可有限重试，预算跨调用不清零', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.delayThread = true;
    for (let index = 0; index < 3; index += 1) {
      const result = f.run().catch(error => error.message);
      await vi.advanceTimersByTimeAsync(10 + HEALTH_STARTUP_RECEIPT_GRACE_MS);
      expect(await result).toBe('CODEX_RPC_TIMEOUT:thread/start');
    }
    await expect(f.run()).rejects.toThrow('CODEX_START_RECOVERY_EXHAUSTED');
    expect(f.requests.filter(request => request.method === 'thread/start')).toHaveLength(3);
    expect(f.requests.filter(request => request.method === 'turn/start')).toHaveLength(0);
  });
  it('断线后内容恢复只重置连续时间，不清掉整轮错误预算和无正文回执', async () => {
    vi.useFakeTimers(); const f = setup(); f.controls.autoComplete = false;
    const result = f.run().catch(error => error.message); await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT; index += 1) {
      f.notify('error',{ threadId: 'owned-thread', turnId: 'owned-turn', willRetry: true,
        error: { codexErrorInfo: 'responseStreamDisconnected', message: '合成私密日志不应落库' } });
      if (index < HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT - 1) f.notify('item/agentMessage/delta', {
        threadId: 'owned-thread', turnId: 'owned-turn', itemId: 'message', delta: '合成敏感正文' });
    }
    expect(await result).toBe('CODEX_CONNECTION_FAILED');
    expect(f.state?.connectionErrorCount).toBe(8);
    expect(JSON.stringify([f.state,f.diagnostics])).not.toMatch(/合成敏感正文|合成私密日志/);
  });
});
