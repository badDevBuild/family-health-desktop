import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { healthAccountFingerprint } from '@core';
import type { RuntimeTurnRecovery } from '@contracts';
import { DEVICE_SLEEP_DIRECT_API_ABORTED, DEVICE_SLEEP_INTERRUPTED } from '../ai-runtime-policy.js';
import { buildAntigravitySafeEnv } from '../antigravity-runtime.js';
import { CodexRuntimeManager } from '../codex-runtime.js';
import { CodexTurnFailure } from '../codex-turn-failure.js';
import { ApiKeyVault } from './api-key-vault.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CodexRuntimeManager 双轨多兼容统一调度门面', () => {
  it('buildAntigravitySafeEnv 支持 Windows 必需环境变量白名单并自动兜底 HOME 与代理覆盖', () => {
    const winEnv = buildAntigravitySafeEnv(
      {
        SystemRoot: 'C:\\Windows',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        USERPROFILE: 'C:\\Users\\alice',
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        TEMP: 'C:\\Users\\alice\\AppData\\Local\\Temp',
        Path: 'C:\\Windows\\System32',
        ANTHROPIC_API_KEY: 'sk-ant-secret'
      },
      {
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem'
      }
    );

    expect(winEnv.SystemRoot).toBe('C:\\Windows');
    expect(winEnv.APPDATA).toBe('C:\\Users\\alice\\AppData\\Roaming');
    expect(winEnv.HOME).toBe('C:\\Users\\alice');
    expect(winEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(winEnv.NODE_EXTRA_CA_CERTS).toBe('C:\\certs\\corp.pem');
    expect(winEnv.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('Antigravity 仅存在二进制文件但无登录状态痕迹时，不再误报 connected；探针确认登录后才变为 connected', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-dual-agy-'));
    tempDirs.push(root);
    const agyBin = join(root, 'agy');
    const emptyHome = join(root, 'empty-home');
    writeFileSync(agyBin, '#!/bin/sh\n', { mode: 0o700 });

    let probeAuthed = false;
    const checkAuth = vi.fn(async () => probeAuthed);

    const manager = new CodexRuntimeManager({
      executable: null,
      runtimeVersion: null,
      codexHome: join(root, 'codex-home'),
      workingDirectory: join(root, 'work'),
      antigravityExecutable: agyBin,
      antigravityHomeDir: emptyHome,
      checkAntigravityAuth: checkAuth
    });

    // 仅有裸二进制文件、无登录痕迹：必须为 disconnected
    const initial = manager.getState('gemini-3.8-flash');
    expect(initial.status).toBe('disconnected');
    expect(initial.displayLabel).toContain('未登录');

    // 未登录刷新：探针返回 false，依然保持 disconnected
    const refreshedBefore = await manager.refreshAccount('gemini-3.8-flash');
    expect(checkAuth).toHaveBeenCalledTimes(1);
    expect(refreshedBefore.status).toBe('disconnected');

    // 用户在终端完成登录后再次刷新：探针返回 true，升级为 connected
    probeAuthed = true;
    const refreshedAfter = await manager.refreshAccount('gemini-3.8-flash');
    expect(checkAuth).toHaveBeenCalledTimes(2);
    expect(refreshedAfter.status).toBe('connected');
    manager.shutdown();
  });

  it('轨道 A (direct_api) 无需任何 CLI 即可加密保存密钥、测试连接并完成结构化轮次调度', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-dual-direct-'));
    tempDirs.push(root);
    const vault = new ApiKeyVault({
      storageDir: join(root, 'vault'),
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (s: string) => Buffer.from(s),
        decryptString: (b: Buffer) => b.toString('utf8')
      }
    });

    const apiPrefs = {
      connectionMode: 'direct_api' as const,
      apiProvider: 'openai_compatible' as const,
      apiPresetId: 'siliconflow',
      apiBaseUrl: 'https://api.siliconflow.cn/v1',
      modelId: 'Qwen/Qwen2.5-VL-72B-Instruct',
      extractionModel: 'Qwen/Qwen2.5-VL-32B-Instruct',
      reasoningEffort: 'high' as const
    };

    const directCalls: Array<{ model: string; hasKey: boolean }> = [];
    const manager = new CodexRuntimeManager({
      executable: null,
      runtimeVersion: null,
      codexHome: join(root, 'codex-home'),
      workingDirectory: join(root, 'work'),
      apiKeyVault: vault,
      getAiPreferences: () => apiPrefs,
      directApiTransport: async () => ({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          choices: [{ message: { content: '{"status":"ok"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        })
      }),
      runDirectApiTurn: async (input) => {
        directCalls.push({
          model: input.aiPreferences.modelId ?? '',
          hasKey: input.apiKey.startsWith('sk-sf-')
        });
        return {
          threadId: 'api-thread-1',
          turnId: 'api-turn-1',
          rawOutput: '{"summary":"指标平稳","optionalNote":null}',
          parsedOutput: { summary: '指标平稳', optionalNote: null },
          inputTokens: 88,
          outputTokens: 22,
          cachedInputTokens: 0
        };
      }
    });

    // 未保存密钥前为 disconnected
    expect(manager.getState(apiPrefs).status).toBe('disconnected');

    // 支持不落盘先测试临时输入的 API Key
    const probeRes = await manager.testConnection(apiPrefs, 'sk-sf-transient-test');
    expect(probeRes.ok).toBe(true);
    expect(probeRes.recipient).toBe('API (api.siliconflow.cn)');

    // 保存密钥后变为 connected，且同一通道切换提取模型保持相同授权指纹
    const savedState = manager.saveApiKey(apiPrefs, 'sk-sf-saved-real-key');
    expect(savedState.status).toBe('connected');
    const analysisFp = healthAccountFingerprint(savedState);
    const extractionPrefs = { ...apiPrefs, modelId: apiPrefs.extractionModel };
    expect(healthAccountFingerprint(manager.getState(extractionPrefs))).toBe(analysisFp);

    // 传入冻结指纹跑提取模型与分析模型均正常通过
    const turn = await manager.runStructuredTurn<{ summary: string; optionalNote?: string }>({
      prompt: '提取化验单',
      aiPreferences: extractionPrefs,
      expectedAccountFingerprint: analysisFp,
      outputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          optionalNote: { type: 'string' }
        },
        required: ['summary']
      }
    });

    expect(turn.output).toEqual({ summary: '指标平稳' });
    expect(turn.metrics.inputTokens).toBe(88);
    expect(directCalls).toEqual([{ model: 'Qwen/Qwen2.5-VL-32B-Instruct', hasKey: true }]);

    // 清空密钥后立即回到 disconnected
    const clearedState = manager.clearApiKey(apiPrefs);
    expect(clearedState.status).toBe('disconnected');
    manager.shutdown();
  });

  it('直连请求在途休眠时中止传输，唤醒时沿用原签名的剩余预算', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-direct-sleep-'));
    tempDirs.push(root);
    const vault = new ApiKeyVault({ storageDir: join(root, 'vault'), safeStorage: {
      isEncryptionAvailable: () => false, encryptString: Buffer.from, decryptString: bytes => bytes.toString('utf8')
    } });
    const aiPreferences = { connectionMode: 'direct_api' as const, apiProvider: 'openai_compatible' as const,
      apiBaseUrl: 'http://127.0.0.1:18000/v1', modelId: 'synthetic-model', reasoningEffort: 'medium' as const };
    let state: RuntimeTurnRecovery | null = null;
    let markStarted!: () => void;
    const sent = new Promise<void>(resolve => { markStarted = resolve; });
    let calls = 0;
    const manager = new CodexRuntimeManager({ executable: null, runtimeVersion: null, codexHome: join(root, 'home'),
      workingDirectory: root, apiKeyVault: vault, runDirectApiTurn: async ({ signal }) => {
        if (++calls === 1) {
          await new Promise<never>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            markStarted();
          });
        }
        return { threadId: 'api-synthetic-thread', turnId: 'api-synthetic-result', rawOutput: '{}', parsedOutput: {},
          inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
      } });
    try {
      manager.saveApiKey(aiPreferences, 'synthetic-local-test-key');
      const request = { aiPreferences, runScope: { jobId: 'original-job', attemptId: 'first-attempt' },
        prompt: '仅处理这一个合成原页', outputSchema: { type: 'object', properties: {} },
        recovery: { read: () => state, save: (value: RuntimeTurnRecovery) => { state = value; }, diagnostic: () => {} } };
      const result = expect(manager.runStructuredTurn(request)).rejects.toThrow(DEVICE_SLEEP_DIRECT_API_ABORTED);
      await sent;
      await manager.interruptActiveTurn({ jobId: 'original-job', reason: DEVICE_SLEEP_INTERRUPTED });
      await result;
      expect(state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'interrupted',
        clientAbortedForDeviceSleep: true, turnStarts: 1 });
      await expect(manager.runStructuredTurn({ ...request,
        runScope: { ...request.runScope, attemptId: 'wake-attempt' } })).resolves.toMatchObject({ output: {} });
      expect(calls).toBe(2);
      expect(state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'completed', turnStarts: 2 });
      expect(state).not.toHaveProperty('clientAbortedForDeviceSleep');
    } finally { manager.shutdown(); }
  });

  it('同批繁忙在真正发送前暂停同伴，只给本机未派发的请求保留原签名重试', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-direct-deferred-peer-'));
    tempDirs.push(root);
    const aiPreferences = { connectionMode: 'direct_api' as const, apiProvider: 'openai_compatible' as const,
      apiBaseUrl: 'http://127.0.0.1:18000/v1', modelId: 'synthetic-model', reasoningEffort: 'medium' as const };
    const directApiTransport = vi.fn(async () => ({ status: 200, headers: {}, bodyText: JSON.stringify({
      choices: [{ message: { content: '{}' } }]
    }) }));
    const manager = new CodexRuntimeManager({ executable: null, runtimeVersion: null, codexHome: join(root, 'home'),
      workingDirectory: root, apiKeyVault: new ApiKeyVault({ storageDir: join(root, 'vault'), safeStorage: null }), directApiTransport });
    try {
      manager.saveApiKey(aiPreferences, 'synthetic-local-test-key');
      let state: RuntimeTurnRecovery | null = null;
      let defer = true;
      const request = { aiPreferences, prompt: '仅处理这一份合成资料', outputSchema: { type: 'object', properties: {} },
        assertRequestAllowed: () => {
          if (defer && state?.phase === 'turn_starting') throw new Error('CODEX_REQUEST_DISPATCH_PAUSED');
        }, recovery: { read: () => state, save: (value: RuntimeTurnRecovery) => { state = value; }, diagnostic: () => {} } };
      await expect(manager.runStructuredTurn(request)).rejects.toThrow('CODEX_REQUEST_DISPATCH_PAUSED');
      expect(directApiTransport).not.toHaveBeenCalled();
      expect(state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'failed', turnStarts: 1,
        rejectedBeforeProcessing: true });
      defer = false;
      await expect(manager.runStructuredTurn(request)).resolves.toMatchObject({ output: {} });
      expect(directApiTransport).toHaveBeenCalledOnce();
      expect(state).toMatchObject({ phase: 'turn_terminal', terminalStatus: 'completed', turnStarts: 2 });
      expect(state).not.toHaveProperty('rejectedBeforeProcessing');
    } finally { manager.shutdown(); }
  });

  it('轨道 B (claude_code / gemini_cli) 统一通过 CodexRuntimeManager 执行结构化轮次并隔离 401 状态', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-dual-cli-'));
    tempDirs.push(root);
    let shouldFailAuth = false;

    const manager = new CodexRuntimeManager({
      executable: null,
      runtimeVersion: null,
      codexHome: join(root, 'codex-home'),
      workingDirectory: join(root, 'work'),
      runClaudeOrGeminiCliTurn: async (input) => {
        if (shouldFailAuth) {
          throw new CodexTurnFailure({
            code: 'CODEX_TURN_FAILED',
            serviceCode: 'authentication_error',
            httpStatus: 401
          });
        }
        return {
          threadId: `${input.provider}-thread`,
          turnId: `${input.provider}-turn`,
          rawOutput: '{"verdict":"pass"}',
          parsedOutput: { verdict: 'pass' },
          inputTokens: 50,
          outputTokens: 12,
          cachedInputTokens: 5
        };
      }
    });

    const claudePrefs = {
      connectionMode: 'cli_subscription' as const,
      cliProvider: 'claude_code' as const,
      modelId: 'sonnet',
      reasoningEffort: 'high' as const
    };
    const geminiPrefs = {
      connectionMode: 'cli_subscription' as const,
      cliProvider: 'gemini_cli' as const,
      modelId: 'gemini-2.5-pro',
      reasoningEffort: 'medium' as const
    };

    expect(manager.getState(claudePrefs).status).toBe('connected');
    expect(manager.getState(geminiPrefs).status).toBe('connected');

    const res = await manager.runStructuredTurn<{ verdict: string }>({
      prompt: '复核评估',
      aiPreferences: claudePrefs,
      outputSchema: {
        type: 'object',
        properties: { verdict: { type: 'string' } },
        required: ['verdict']
      }
    });
    expect(res.output).toEqual({ verdict: 'pass' });

    // Claude 触发 401 仅将 claude_code 标为 expired，不影响 gemini_cli
    shouldFailAuth = true;
    await expect(
      manager.runStructuredTurn({
        prompt: '复核评估',
        aiPreferences: claudePrefs,
        outputSchema: { type: 'object', properties: { verdict: { type: 'string' } } }
      })
    ).rejects.toThrow('CODEX_TURN_FAILED');

    expect(manager.getState(claudePrefs).status).toBe('expired');
    expect(manager.getState(geminiPrefs).status).toBe('connected');
    manager.shutdown();
  });
});
