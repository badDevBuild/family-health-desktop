import { createContext, useContext } from 'react';
import {
  type DynamicAiDataRecipient,
  type ExtendedAiPreferences
} from '../../../../../packages/contracts/src/ai-connection.js';

/**
 * 当前所选 AI 通道对应的健康资料真实接收方。
 * 所有授权确认弹窗、顶栏状态与连接说明文案都从这里读取，确保用户看到并确认的接收方与实际收到资料的服务方严格一致。
 */
export const AiRecipientContext = createContext<DynamicAiDataRecipient>('OpenAI/Codex');

export function useAiRecipient(): DynamicAiDataRecipient {
  return useContext(AiRecipientContext);
}

const KNOWN_API_HOST_LABELS: Readonly<Record<string, string>> = {
  'dashscope.aliyuncs.com': '阿里云百炼',
  'ark.cn-beijing.volces.com': '火山方舟',
  'api.siliconflow.cn': '硅基流动',
  'openrouter.ai': 'OpenRouter',
  localhost: '本机模型网关',
  '127.0.0.1': '本机模型网关',
  '::1': '本机模型网关'
};

/** 面向顶栏、授权弹窗与设置页的简短服务方名称，如实反映当前通道而不再统一叫成 Codex。 */
export function aiServiceShortLabel(recipient: DynamicAiDataRecipient): string {
  const normalized = recipient.trim();
  switch (normalized) {
    case 'OpenAI/Codex':
      return 'Codex';
    case 'Google/Antigravity':
      return 'Antigravity';
    case 'Anthropic/Claude':
      return 'Claude Code';
    case 'Google/Gemini CLI':
      return 'Gemini CLI';
    case 'OpenAI API':
      return 'OpenAI API';
    case 'Google/Gemini API':
      return 'Gemini API';
    case 'Anthropic API':
      return 'Claude API';
    default: {
      const customMatch = /^API \((.+)\)$/iu.exec(normalized);
      if (customMatch?.[1]) {
        const host = customMatch[1].trim().toLowerCase();
        return KNOWN_API_HOST_LABELS[host] ?? `API (${host})`;
      }
      return normalized || 'AI 服务';
    }
  }
}

/** 原件阅读所用模型的温和说明：优先展示用户实际选择的模型或独立提取模型，不再硬锁固定模型名。 */
export function readingModelLabel(
  recipient: DynamicAiDataRecipient,
  preferences?: Partial<ExtendedAiPreferences> | null
): string {
  const dedicatedExtractionModel = preferences?.extractionModel?.trim();
  const selectedModel = preferences?.model?.trim() || preferences?.modelId?.trim();
  const effectiveModel = dedicatedExtractionModel || selectedModel;
  if (effectiveModel) {
    return preferences?.reasoningEffort
      ? `${effectiveModel} / ${preferences.reasoningEffort}`
      : effectiveModel;
  }

  switch (recipient.trim()) {
    case 'Google/Antigravity':
      return '所选 Antigravity 模型';
    case 'Anthropic/Claude':
      return '所选 Claude Code 模型';
    case 'Google/Gemini CLI':
      return '所选 Gemini CLI 模型';
    case 'OpenAI/Codex':
      return '所选多模态模型';
    default:
      return '所选多模态视觉模型';
  }
}

/** 面向普通家庭用户的温和加密传输说明。 */
export function aiRecipientTransmissionNotice(recipient: DynamicAiDataRecipient): string {
  const shortLabel = aiServiceShortLabel(recipient);
  const fullRecipient = recipient.trim() || 'AI 服务';
  const targetText = shortLabel === fullRecipient ? shortLabel : `${shortLabel}（${fullRecipient}）`;
  return `报告原件与核实指标仅在您确认后通过加密通道发送至「${targetText}」完成读取与解读，家庭健康档案始终保存在本机。`;
}
