export interface ModelTokenLimits {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  schemaAlsoInPrompt?: boolean;
  estimateReviewInputBytes?: (input: RequestInput) => number | undefined;
}

export const APP_MAX_CONTEXT_TOKENS = 200_000;
export const FALLBACK_CONTEXT_TOKENS = 64_000;

type RequestStage = 'P01' | 'P02' | 'P03' | 'P04';

const outputReserve: Record<RequestStage, number> = {
  P01: 24_576, P02: 32_768, P03: 16_384, P04: 16_384
};

export interface RequestTokenBudget {
  maxInputTokens: number;
  maxOutputTokens: number;
  schemaAlsoInPrompt?: boolean;
  estimateReviewInputBytes?: ModelTokenLimits['estimateReviewInputBytes'];
}

export function requestTokenBudget(limits: ModelTokenLimits, stage: RequestStage): RequestTokenBudget {
  const context = Math.min(APP_MAX_CONTEXT_TOKENS, limits.contextWindow
    ?? (limits.maxInputTokens ? APP_MAX_CONTEXT_TOKENS : FALLBACK_CONTEXT_TOKENS));
  const maxOutputTokens = Math.max(1, Math.min(outputReserve[stage], limits.maxOutputTokens ?? Infinity, Math.floor(context / 3)));
  const overhead = Math.min(4096, Math.ceil(context * 0.05));
  return { maxOutputTokens, maxInputTokens: Math.max(0,
    Math.min(context - maxOutputTokens - overhead, limits.maxInputTokens ?? Infinity)),
    ...(limits.schemaAlsoInPrompt ? { schemaAlsoInPrompt: true } : {}),
    ...(limits.estimateReviewInputBytes ? { estimateReviewInputBytes: limits.estimateReviewInputBytes } : {}) };
}

type RequestInput = { prompt: string; outputSchema: Record<string, unknown> };

export function requestFitsTokenBudget(budget: RequestTokenBudget, input: RequestInput,
  images: ReadonlyArray<{ width: number; height: number }> = []): boolean {
  // 用 UTF-8 估算中文和混合 JSON，依据实际传输选中的复核请求计量。
  const bytes = budget.estimateReviewInputBytes?.(input) ?? (Buffer.byteLength(input.prompt, 'utf8')
    + (budget.schemaAlsoInPrompt ? 2 : 1) * Buffer.byteLength(JSON.stringify(input.outputSchema), 'utf8'));
  const visual = images.reduce((total, image) => total + Math.ceil(image.width / 28) * Math.ceil(image.height / 28), 0);
  return Math.ceil(bytes / 2.5) + visual <= budget.maxInputTokens;
}
