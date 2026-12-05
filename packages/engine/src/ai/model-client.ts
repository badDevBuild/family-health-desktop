import type { z } from 'zod';

/** 统一 7 类模型错误码（所有 HTTP API 与 CLI 驱动均归一到此枚举） */
export type ModelErrorCode =
  | 'rate_limited'       // HTTP 429 / RESOURCE_EXHAUSTED（可重试，尊重 Retry-After）
  | 'server_busy'        // HTTP 502/503/504/529 / overloaded（可重试，指数退避）
  | 'timeout'            // 连接/首字(TTFB)/流式空闲/总时长超时（可重试或触发拆页）
  | 'auth_failed'        // HTTP 401/403 密钥失效或未登录（不可重试）
  | 'context_too_large'  // 输入超上下文窗口 / HTTP 413（不重发原包，通知上层拆页/裁剪）
  | 'invalid_output'     // 非 JSON、拒答或连续两次 Zod 校验失败
  | 'fatal';             // 400 参数非法、URL/协议非法、本地图片缺失（不可重试）

export class ModelError extends Error {
  readonly code: ModelErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
  readonly safeMessage: string;
  readonly httpCallsMade?: number;

  constructor(params: {
    code: ModelErrorCode;
    retryable: boolean;
    safeMessage: string;
    retryAfterMs?: number;
    httpStatus?: number;
    httpCallsMade?: number;
    cause?: unknown;
  }) {
    super(params.safeMessage, { cause: params.cause });
    this.name = 'ModelError';
    this.code = params.code;
    this.retryable = params.retryable;
    this.safeMessage = params.safeMessage;
    if (params.retryAfterMs !== undefined) this.retryAfterMs = params.retryAfterMs;
    if (params.httpStatus !== undefined) this.httpStatus = params.httpStatus;
    if (params.httpCallsMade !== undefined) this.httpCallsMade = params.httpCallsMade;
  }
}

export interface ModelImageInput {
  path: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  pageNumber?: number;
}

export interface ModelTimeouts {
  ttfbMs?: number;
  idleMs?: number;
  totalMs?: number;
}

export interface StructuredRequest<T> {
  purpose: 'extract' | 'assess' | 'review' | 'normalize' | 'chat_note';
  systemPrompt: string;
  userPrompt: string;
  images?: readonly ModelImageInput[];
  schema: z.ZodType<T>;
  modelOverride?: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeouts?: ModelTimeouts;
  signal?: AbortSignal;
  beforeSend?: () => void;
  onProgress?: (event: { receivedBytes: number; elapsedMs: number }) => void;
}

export interface StructuredResponse<T> {
  data: T;
  modelId: string;
  latencyMs: number;
  httpCallsMade: number;
  usage?: {
    inputTokens: number | null;
    outputTokens: number | null;
  };
}

export interface ConnectionCheckResult {
  ok: boolean;
  latencyMs: number;
  recipient: string;
  modelId: string;
  message: string;
  errorCode?: ModelErrorCode;
}

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: readonly ModelImageInput[];
}

export interface ChatStreamRequest {
  systemPrompt: string;
  messages: readonly ChatTurnMessage[];
  modelOverride?: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeouts?: ModelTimeouts;
  signal?: AbortSignal;
  onDelta?: (deltaText: string) => void;
  onProgress?: (event: { receivedBytes: number; elapsedMs: number }) => void;
}

export interface ChatStreamResponse {
  text: string;
  modelId: string;
  latencyMs: number;
  httpCallsMade: number;
  usage?: {
    inputTokens: number | null;
    outputTokens: number | null;
  };
}

export interface ModelClient {
  readonly channelKey: string;
  readonly recipient: string;
  readonly modelId?: string;
  readonly defaultConcurrency: number;
  generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>>;
  streamChat?(req: ChatStreamRequest): Promise<ChatStreamResponse>;
  checkConnection(signal?: AbortSignal): Promise<ConnectionCheckResult>;
}
