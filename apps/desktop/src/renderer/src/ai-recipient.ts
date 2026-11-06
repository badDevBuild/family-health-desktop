import { createContext, useContext } from 'react';
import type { AiDataRecipient } from '@contracts';

/**
 * 当前所选模型对应的健康资料接收方。
 * 所有授权与说明文案都从这里读取，确保用户看到并确认的接收方就是实际收到资料的服务方。
 */
export const AiRecipientContext = createContext<AiDataRecipient>('OpenAI/Codex');

export function useAiRecipient(): AiDataRecipient {
  return useContext(AiRecipientContext);
}

/** 原件阅读所用模型的说明：Codex 路径固定 GPT-6.1-Sol，Antigravity 路径沿用所选模型。 */
export function readingModelLabel(recipient: AiDataRecipient): string {
  return recipient === 'Google/Antigravity' ? '所选 Antigravity 模型' : 'GPT-6.1-Sol / medium';
}

/** 面向顶栏、连接弹窗与设置页的简短服务方名称。 */
export function aiServiceShortLabel(recipient: AiDataRecipient): 'Antigravity' | 'Codex' {
  return recipient === 'Google/Antigravity' ? 'Antigravity' : 'Codex';
}
