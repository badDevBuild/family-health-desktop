import { describe, expect, it } from 'vitest';
import {
  AI_API_PRESETS,
  compatibleAiDataRecipientForModel,
  extendedAiDataRecipientSchema,
  extendedAiPreferencesSchema,
  extendedJobRetryInputSchema,
  isSupportedMultimodalExtractionModel,
  resolveAiDataRecipient,
  resolveEffectiveCliProvider,
  resolveEffectiveConnectionMode,
  resolveVaultProviderKey,
  stripSecretFromAiConnectionInput
} from './ai-connection.js';

describe('双轨多兼容 AI 连接契约 (ai-connection)', () => {
  it('100% 向后兼容旧版 aiPreferencesSchema 快照，并严禁普通偏好携带明文 apiKey', () => {
    const legacy = extendedAiPreferencesSchema.parse({
      modelId: 'gpt-6.1-sol',
      reasoningEffort: 'medium'
    });
    expect(legacy).toEqual({
      modelId: 'gpt-6.1-sol',
      reasoningEffort: 'medium'
    });
    expect(resolveEffectiveConnectionMode(legacy)).toBe('cli_subscription');
    expect(resolveEffectiveCliProvider(legacy)).toBe('codex');

    // 普通偏好快照中若混入明文 apiKey，必须被 .strict() 立即拦截
    expect(() =>
      extendedAiPreferencesSchema.parse({
        modelId: 'gpt-4.1',
        reasoningEffort: 'medium',
        connectionMode: 'direct_api',
        apiProvider: 'openai',
        apiKey: 'sk-secret-must-be-rejected'
      })
    ).toThrow();
  });

  it('stripSecretFromAiConnectionInput 安全剥离一次性明文 apiKey，返回干净快照与密钥指令', () => {
    const { preferences, apiKeyAction } = stripSecretFromAiConnectionInput({
      connectionMode: 'direct_api',
      apiProvider: 'openai_compatible',
      apiPresetId: 'bailian',
      apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      modelId: 'qwen-vl-max-latest',
      model: 'qwen-vl-max-latest',
      extractionModel: 'qwen-vl-plus-latest',
      reasoningEffort: 'high',
      apiKey: '  sk-bailian-test-123  '
    });

    expect('apiKey' in preferences).toBe(false);
    expect(preferences.modelId).toBe('qwen-vl-max-latest');
    expect(preferences.extractionModel).toBe('qwen-vl-plus-latest');
    expect(apiKeyAction).toEqual({ kind: 'set', apiKey: 'sk-bailian-test-123' });

    const cleared = stripSecretFromAiConnectionInput({
      modelId: 'gpt-4.1',
      reasoningEffort: 'medium',
      connectionMode: 'direct_api',
      apiProvider: 'openai',
      apiKey: ''
    });
    expect(cleared.apiKeyAction).toEqual({ kind: 'clear' });

    const kept = stripSecretFromAiConnectionInput({
      modelId: 'gpt-4.1',
      reasoningEffort: 'medium',
      connectionMode: 'direct_api',
      apiProvider: 'openai'
    });
    expect(kept.apiKeyAction).toEqual({ kind: 'keep' });
  });

  it('内置常用国内外多模态 API 预设，远程 URL 强制 HTTPS，仅允许 localhost 使用 HTTP', () => {
    const presetIds = AI_API_PRESETS.map((preset) => preset.id);
    expect(presetIds).toEqual(
      expect.arrayContaining(['openai', 'gemini', 'anthropic', 'bailian', 'ark', 'siliconflow', 'openrouter', 'custom_openai'])
    );

    expect(() =>
      extendedAiPreferencesSchema.parse({
        connectionMode: 'direct_api',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'http://insecure.remote-gateway.example.com/v1',
        modelId: 'custom-vl',
        reasoningEffort: 'medium'
      })
    ).toThrow();

    expect(
      extendedAiPreferencesSchema.parse({
        connectionMode: 'direct_api',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'http://127.0.0.1:11434/v1',
        modelId: 'qwen2.5-vl:7b',
        reasoningEffort: 'medium'
      }).apiBaseUrl
    ).toBe('http://127.0.0.1:11434/v1');
  });

  it('resolveAiDataRecipient 精准解析双轨各通道数据接收方并兼容旧版字符串调用', () => {
    expect(compatibleAiDataRecipientForModel('gpt-6.1-sol')).toBe('OpenAI/Codex');
    expect(compatibleAiDataRecipientForModel('gemini-3.8-flash')).toBe('Google/Antigravity');

    expect(resolveAiDataRecipient({ modelId: 'sonnet', reasoningEffort: 'high', cliProvider: 'claude_code' })).toBe(
      'Anthropic/Claude'
    );
    expect(resolveAiDataRecipient({ modelId: 'gemini-2.5-pro', reasoningEffort: 'high', cliProvider: 'gemini_cli' })).toBe(
      'Google/Gemini CLI'
    );
    expect(
      resolveAiDataRecipient({
        connectionMode: 'direct_api',
        apiProvider: 'openai',
        modelId: 'gpt-4.1',
        reasoningEffort: 'medium'
      })
    ).toBe('OpenAI API');
    expect(
      resolveAiDataRecipient({
        connectionMode: 'direct_api',
        apiProvider: 'gemini',
        modelId: 'gemini-2.5-pro',
        reasoningEffort: 'high'
      })
    ).toBe('Google/Gemini API');
    expect(
      resolveAiDataRecipient({
        connectionMode: 'direct_api',
        apiProvider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'high'
      })
    ).toBe('Anthropic API');
    expect(
      resolveAiDataRecipient({
        connectionMode: 'direct_api',
        apiProvider: 'openai_compatible',
        apiBaseUrl: 'https://api.siliconflow.cn/v1',
        modelId: 'Qwen/Qwen2.5-VL-72B-Instruct',
        reasoningEffort: 'medium'
      })
    ).toBe('API (api.siliconflow.cn)');

    // 校验器接受合法动态接收方，但拒绝未授权任意文本
    expect(extendedAiDataRecipientSchema.safeParse('API (dashscope.aliyuncs.com)').success).toBe(true);
    expect(extendedAiDataRecipientSchema.safeParse('unapproved-recipient').success).toBe(false);
  });

  it('开放自由输入多模态模型并支持接收方重授权重试入参', () => {
    expect(isSupportedMultimodalExtractionModel('gpt-4.1', 'high')).toBe(true);
    expect(isSupportedMultimodalExtractionModel('qwen-vl-max-2026-11', 'medium')).toBe(true);
    expect(isSupportedMultimodalExtractionModel('bad model name', 'medium')).toBe(false);
    expect(isSupportedMultimodalExtractionModel('local-ocr', 'medium')).toBe(false);

    expect(resolveVaultProviderKey({ apiProvider: 'openai' })).toBe('preset:openai');
    expect(resolveVaultProviderKey({ apiProvider: 'openai_compatible', apiPresetId: 'siliconflow' })).toBe('preset:siliconflow');
    expect(
      resolveVaultProviderKey({
        apiProvider: 'openai_compatible',
        apiPresetId: 'custom_openai',
        apiBaseUrl: 'https://gateway.example.org/v1'
      })
    ).toBe('host:gateway.example.org');

    const retryParsed = extendedJobRetryInputSchema.parse({
      jobId: 'job-1',
      confirmedDataRecipient: 'Google/Gemini API',
      consentVersion: 1
    });
    expect(retryParsed.confirmedDataRecipient).toBe('Google/Gemini API');
  });
});
