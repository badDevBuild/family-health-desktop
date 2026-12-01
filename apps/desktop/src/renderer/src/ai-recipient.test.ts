import { describe, expect, it } from 'vitest';
import {
  aiRecipientTransmissionNotice,
  aiServiceShortLabel,
  readingModelLabel
} from './ai-recipient.js';

describe('ai-recipient 动态服务方展示辅助函数', () => {
  it('区分各订阅 CLI、官方直连 API 与国内常用大模型网关短名称，不再将非 Codex 通道叫成 Codex', () => {
    expect(aiServiceShortLabel('OpenAI/Codex')).toBe('Codex');
    expect(aiServiceShortLabel('Google/Antigravity')).toBe('Antigravity');
    expect(aiServiceShortLabel('Anthropic/Claude')).toBe('Claude Code');
    expect(aiServiceShortLabel('Google/Gemini CLI')).toBe('Gemini CLI');
    expect(aiServiceShortLabel('OpenAI API')).toBe('OpenAI API');
    expect(aiServiceShortLabel('Google/Gemini API')).toBe('Gemini API');
    expect(aiServiceShortLabel('Anthropic API')).toBe('Claude API');
    expect(aiServiceShortLabel('API (dashscope.aliyuncs.com)')).toBe('阿里云百炼');
    expect(aiServiceShortLabel('API (ark.cn-beijing.volces.com)')).toBe('火山方舟');
    expect(aiServiceShortLabel('API (api.siliconflow.cn)')).toBe('硅基流动');
    expect(aiServiceShortLabel('API (openrouter.ai)')).toBe('OpenRouter');
    expect(aiServiceShortLabel('API (localhost)')).toBe('本机模型网关');
    expect(aiServiceShortLabel('API (gateway.hospital.example.org)')).toBe('API (gateway.hospital.example.org)');
  });

  it('readingModelLabel 优先展示独立提取模型或用户所选主模型，无偏好入参时返回温和通用标签', () => {
    expect(readingModelLabel('Google/Antigravity')).toBe('所选 Antigravity 模型');
    expect(readingModelLabel('Anthropic/Claude')).toBe('所选 Claude Code 模型');
    expect(readingModelLabel('OpenAI/Codex')).toBe('所选多模态模型');
    expect(readingModelLabel('API (dashscope.aliyuncs.com)')).toBe('所选多模态视觉模型');

    expect(
      readingModelLabel('API (dashscope.aliyuncs.com)', {
        modelId: 'qwen-vl-max-latest',
        reasoningEffort: 'high'
      })
    ).toBe('qwen-vl-max-latest / high');

    expect(
      readingModelLabel('OpenAI API', {
        modelId: 'gpt-4.1',
        extractionModel: 'gpt-4o',
        reasoningEffort: 'medium'
      })
    ).toBe('gpt-4o / medium');
  });

  it('生成清晰温和的数据接收方传输说明', () => {
    const notice = aiRecipientTransmissionNotice('API (dashscope.aliyuncs.com)');
    expect(notice).toContain('阿里云百炼（API (dashscope.aliyuncs.com)）');
    expect(notice).toContain('保存在本机');
  });
});
