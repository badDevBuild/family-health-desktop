import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { findHttpProviderPreset, hasUrlEmbeddedCredential, isKnownTextOnlyModel } from '@contracts';
import { z } from 'zod';
import { parseStructuredJson } from '../contracts.js';
import {
  ModelError,
  type ChatStreamRequest,
  type ChatStreamResponse,
  type ChatTurnMessage,
  type ConnectionCheckResult,
  type ModelClient,
  type ModelImageInput,
  type ModelTimeouts,
  type StructuredRequest,
  type StructuredResponse
} from './model-client.js';

export const DIRECT_API_PROTOCOLS = [
  'openai_compatible',
  'openai_responses',
  'gemini',
  'anthropic'
] as const;
export type DirectApiProtocol = (typeof DIRECT_API_PROTOCOLS)[number];

export interface DirectHttpClientConfig {
  protocol: DirectApiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  recipient?: string;
  defaultConcurrency?: number;
  defaultTimeouts?: ModelTimeouts;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TTFB_MS = 90_000;
const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_TOTAL_MS = 480_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{4,64}$/;
const TRUNCATION_REASONS = new Set(['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens']);

function assertValidProtocol(protocol: string): asserts protocol is DirectApiProtocol {
  if (!(DIRECT_API_PROTOCOLS as readonly string[]).includes(protocol)) {
    throw new ModelError({
      code: 'fatal',
      retryable: false,
      safeMessage: `不支持的接口协议配置：${protocol}`
    });
  }
}

function isPrivateLanOrTailnetHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.local')) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4Match) return false;
  const octets = ipv4Match.slice(1).map((s) => Number.parseInt(s, 10));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  // 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, Tailscale/CGNAT 100.64.0.0/10
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 仅允许 HTTPS 远端，或本机回环 / RFC1918 私网 / Tailscale 组网地址 HTTP（防止向公网明文外发或 URL 内嵌凭据） */
export { hasUrlEmbeddedCredential };

export function assertSafeApiBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ModelError({
      code: 'fatal',
      retryable: false,
      safeMessage: '模型接口地址格式无效，请检查 Base URL'
    });
  }
  if (hasUrlEmbeddedCredential(parsed)) {
    throw new ModelError({
      code: 'fatal',
      retryable: false,
      safeMessage: '请勿在接口地址（Base URL）中携带 key/token 或账号密码，请改填在下方 API Key 输入框中'
    });
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isPrivateLanOrTailnetHost(host))) {
    return parsed;
  }
  throw new ModelError({
    code: 'fatal',
    retryable: false,
    safeMessage: '公网模型接口必须使用 HTTPS 加密连接（仅本机及局域网/Tailnet 私网允许 HTTP）'
  });
}

const DEFAULT_CAPABILITY_MAX_OUTPUT_TOKENS = 32_768;
const DEGRADED_MAX_OUTPUT_TOKENS = 8_192;
const VISION_UNSUPPORTED_SAFE_MESSAGE =
  '当前所选模型不支持图片输入，请在模型设置中切换为多模态视觉模型（如 gemini-3.8-flash、gpt-5-mini、qwen3.5-plus、deepseek-flash 等）';
const TEXT_ONLY_MODEL_PREFLIGHT_SAFE_MESSAGE =
  '当前所选模型为纯文本模型，不支持读取图片，请在模型设置中切换为多模态视觉模型（如 gemini-3.8-flash、gpt-5-mini、qwen3.5-plus、deepseek-flash 等）';

/** 多厂商接口协议与模型能力画像 */
export interface ProviderCapabilities {
  /** 命中的内置 HTTP 厂商预设 ID（未命中时为 null） */
  providerId: string | null;
  /** 模型输出 token 上限（综合内置预设与模型前缀规则） */
  maxOutputTokens: number;
  /** openai_compatible 协议下是否使用 max_completion_tokens */
  useMaxCompletionTokens: boolean;
  /** 是否支持发送 temperature 参数 */
  supportsTemperature: boolean;
  /** 可选 temperature 合法区间（如 MiniMax / 智谱要求 [0.05, 0.95]） */
  temperatureRange: { min: number; max: number } | null;
  /** 纯文本请求是否支持 response_format: { type: 'json_object' } */
  supportsJsonObject: boolean;
  /** 带图片请求是否支持同时开启 response_format: { type: 'json_object' } */
  supportsVisionJsonObject: boolean;
  /** 流式请求是否支持 stream_options: { include_usage: true } */
  supportsStreamOptions: boolean;
  /** 多模态图片项是否支持附加 detail: 'high' */
  supportsImageDetail: boolean;
  /** 厂商要求的附加请求头（如 OpenRouter 的 x-title） */
  extraHeaders: Readonly<Record<string, string>>;
}

/** 400/422 参数兼容降级标志 */
export interface PayloadDegradationOptions {
  omitResponseFormat?: boolean;
  omitStreamOptions?: boolean;
  omitTemperature?: boolean;
  omitImageDetail?: boolean;
  maxOutputTokensCap?: number;
}

function normalizeGeminiModelName(rawModel: string): string {
  return rawModel.trim().replace(/^models\//i, '');
}

function normalizeShortModelName(rawModel: string): string {
  const lower = rawModel.trim().toLowerCase();
  return lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isOpenAiReasoningModel(model: string): boolean {
  const shortLower = normalizeShortModelName(model);
  return /^(?:o1|o3|o4)(?:[-_./]|$)|^gpt-5/.test(shortLower);
}

/** 按模型前缀推导输出 token 上限（兜底自定义代理或未收录变体） */
function resolveModelMaxOutputTokensByPrefix(shortLower: string): number | undefined {
  if (/^deepseek-chat(?:$|[-_.])/.test(shortLower)) return 8_192;
  if (/^deepseek-(?:flash|reasoner|v4-pro)(?:$|[-_.])/.test(shortLower)) return 32_768;

  if (shortLower.startsWith('qwen3.5')) return 32_768;
  if (/^qwen(?:-vl-(?:max|plus)(?:$|[-_.])|3-vl(?:$|[-_:])|2\.5-?vl(?:$|[-_:]))/.test(shortLower)) {
    return 8_192;
  }

  if (shortLower.startsWith('glm-4v')) return 8_192;
  if (/^glm-4\.[56]v(?:$|[-_.])/.test(shortLower)) return 16_384;

  if (shortLower.startsWith('moonshot-v1-')) return 8_192;
  if (shortLower.startsWith('kimi-k2.5')) return 32_768;

  if (shortLower.startsWith('doubao-1-5-vision-')) return 8_192;
  if (shortLower.startsWith('doubao-seed-1-6-')) return 16_384;

  if (/^hy4(?:$|[-_.])/.test(shortLower)) return 16_384;
  if (
    /^hy3(?:$|[-_.])/.test(shortLower)
    || shortLower.startsWith('hunyuan-vision')
    || shortLower.startsWith('hunyuan-turbos-vision')
    || shortLower.startsWith('ernie-')
  ) {
    return 8_192;
  }

  if (shortLower.startsWith('gpt-4o') || shortLower.startsWith('gpt-4.1')) return 16_384;
  if (shortLower.startsWith('gpt-5')) return 32_768;

  if (shortLower.startsWith('claude-3-')) return 8_192;
  if (/^claude-[a-z0-9]+-(?:4|5)(?:$|[-.])/.test(shortLower) || /^claude-(?:4|5)(?:$|[-.])/.test(shortLower)) {
    return 32_768;
  }

  if (shortLower.startsWith('gemini-') || shortLower.startsWith('minimax-m3')) return 32_768;

  return undefined;
}

/** 按模型能力上限钳位输出 token，防止传入过高上限触发厂商 400 拒收 */
export function clampMaxOutputTokens(
  requested: number,
  limitOrCapabilities: number | Pick<ProviderCapabilities, 'maxOutputTokens'>
): number {
  const limit = typeof limitOrCapabilities === 'number'
    ? limitOrCapabilities
    : limitOrCapabilities.maxOutputTokens;
  const safeRequested = Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : DEFAULT_MAX_OUTPUT_TOKENS;
  const safeLimit = Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : DEFAULT_CAPABILITY_MAX_OUTPUT_TOKENS;
  return Math.max(1, Math.min(safeRequested, safeLimit));
}

/** 综合协议、端点域名、内置厂商预设与模型名解析多厂商兼容能力 */
export function resolveProviderCapabilities(
  protocol: DirectApiProtocol,
  baseUrl: string,
  model: string
): ProviderCapabilities {
  assertValidProtocol(protocol);
  const trimmedUrl = baseUrl.trim();
  let host = '';
  if (trimmedUrl) {
    try {
      host = new URL(trimmedUrl).hostname.toLowerCase();
    } catch {
      host = '';
    }
  }

  const preset = trimmedUrl ? findHttpProviderPreset(protocol, trimmedUrl) : null;
  const rawLower = model.trim().toLowerCase();
  const shortLower = normalizeShortModelName(model);

  const isZhipu = preset?.id === 'zhipu' || hostMatchesDomain(host, 'bigmodel.cn') || hostMatchesDomain(host, 'z.ai');
  const isMiniMax =
    preset?.id === 'minimax'
    || hostMatchesDomain(host, 'minimax.io')
    || hostMatchesDomain(host, 'minimaxi.com')
    || hostMatchesDomain(host, 'minixxi.com')
    || hostMatchesDomain(host, 'minimax.chat');
  const isQianfan =
    preset?.id === 'qianfan'
    || hostMatchesDomain(host, 'baidubce.com')
    || hostMatchesDomain(host, 'baiduqianfan.ai');
  const isHunyuan =
    preset?.id === 'hunyuan'
    || hostMatchesDomain(host, 'tokenhub.tencentmaas.com')
    || hostMatchesDomain(host, 'tokenhub-intl.tencentmaas.com')
    || hostMatchesDomain(host, 'hunyuan.cloud.tencent.com');
  const isOpenRouter = preset?.id === 'openrouter' || hostMatchesDomain(host, 'openrouter.ai');
  const isOpenAi = preset?.id === 'openai' || hostMatchesDomain(host, 'openai.com');
  const isDeepSeek = preset?.id === 'deepseek' || hostMatchesDomain(host, 'deepseek.com');
  const isSiliconFlow =
    preset?.id === 'siliconflow'
    || hostMatchesDomain(host, 'siliconflow.cn')
    || hostMatchesDomain(host, 'siliconflow.com');
  const isDashScope =
    preset?.id === 'qwen'
    || (hostMatchesDomain(host, 'aliyuncs.com') && host.includes('dashscope'));
  const isVolcengine =
    preset?.id === 'doubao'
    || hostMatchesDomain(host, 'volces.com')
    || hostMatchesDomain(host, 'bytepluses.com');

  // 先查 @contracts 厂商模型预设，再按模型前缀钳位
  let presetLimit: number | undefined;
  if (preset) {
    const matchedPresetModel = preset.models.find((m) => {
      const presetModelLower = m.id.toLowerCase();
      const presetModelShort = normalizeShortModelName(m.id);
      return presetModelLower === rawLower || presetModelShort === shortLower;
    });
    if (typeof matchedPresetModel?.maxOutputTokens === 'number' && matchedPresetModel.maxOutputTokens > 0) {
      presetLimit = matchedPresetModel.maxOutputTokens;
    }
  }
  const prefixLimit = resolveModelMaxOutputTokensByPrefix(shortLower);
  const maxOutputTokens =
    presetLimit !== undefined && prefixLimit !== undefined
      ? Math.min(presetLimit, prefixLimit)
      : (presetLimit ?? prefixLimit ?? DEFAULT_CAPABILITY_MAX_OUTPUT_TOKENS);

  const openAiReasoning = isOpenAiReasoningModel(shortLower);
  const isDeepSeekReasoner = /^deepseek-reasoner(?:$|[-_.])/.test(shortLower);
  const isKimiK2 = shortLower.startsWith('kimi-k2');
  const isClaude5 = /^claude-(?:sonnet|haiku|opus)-5(?:[-._]|$)/i.test(shortLower);

  const supportsTemperature = !(openAiReasoning || isDeepSeekReasoner || isKimiK2 || isClaude5);
  const temperatureRange = isMiniMax || isZhipu ? { min: 0.05, max: 0.95 } : null;

  const isKnownNoVisionJsonObject =
    isDeepSeekReasoner
    || shortLower.startsWith('glm-4v')
    || /^glm-4\.[56]v(?:$|[-_.])/.test(shortLower)
    || /^qwen(?:-vl-|2\.5-?vl|3-vl)/.test(shortLower)
    || /^hy3(?:$|[-_.])/.test(shortLower)
    || shortLower.startsWith('hunyuan-vision')
    || shortLower.startsWith('hunyuan-turbos-vision')
    || shortLower.startsWith('ernie-')
    || /^moonshot-v1-.*vision/.test(shortLower);

  const supportsJsonObject = protocol !== 'anthropic' && !isDeepSeekReasoner;
  const supportsVisionJsonObject = supportsJsonObject && !isKnownNoVisionJsonObject;

  const supportsStreamOptions =
    protocol === 'openai_compatible'
    && !(isZhipu || isQianfan || isMiniMax || isHunyuan);

  const supportsImageDetail =
    protocol === 'openai_responses'
      ? !(isZhipu || isMiniMax || isQianfan || isHunyuan)
      : protocol === 'openai_compatible'
        ? (isOpenAi || isDeepSeek || isOpenRouter || isSiliconFlow || isDashScope || isVolcengine)
        : false;

  const extraHeaders: Record<string, string> = isOpenRouter
    ? { 'x-title': 'Family Health Desktop' }
    : {};

  return {
    providerId: preset?.id ?? null,
    maxOutputTokens,
    useMaxCompletionTokens: protocol === 'openai_compatible' && openAiReasoning,
    supportsTemperature,
    temperatureRange,
    supportsJsonObject,
    supportsVisionJsonObject,
    supportsStreamOptions,
    supportsImageDetail,
    extraHeaders
  };
}

function extractDetailSearchTarget(bodyText: string, lower: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      if (parsed.error && typeof parsed.error === 'object') {
        return JSON.stringify(parsed.error).toLowerCase();
      }
      if ('detail' in parsed) {
        // 避免把 FastAPI/Pydantic 顶层 "detail" 键名误判为 image_url.detail 参数报错
        return JSON.stringify(parsed.detail).toLowerCase();
      }
    }
  } catch {
    // 非 JSON 响应体直接按原始小写文本匹配
  }
  return lower;
}

function mentionsDegradableOptionalParam(lowerText: string, detailSearchTarget = lowerText): boolean {
  return (
    lowerText.includes('response_format')
    || lowerText.includes('json_object')
    || lowerText.includes('responsemimetype')
    || lowerText.includes('stream_options')
    || lowerText.includes('include_usage')
    || /\btemperature\b/.test(lowerText)
    || /\bdetail\b|image_url\.detail/.test(detailSearchTarget)
    || lowerText.includes('max_tokens')
    || lowerText.includes('max_output_tokens')
    || lowerText.includes('maxoutputtokens')
    || lowerText.includes('max_completion_tokens')
  );
}

/** 从服务端 400/422 报错文本中解析明示的输出 token 上限（保留 >= 1 的真实上限，上限封顶 65536） */
export function extractServerMaxOutputTokens(errText: string): number | null {
  const patterns: readonly RegExp[] = [
    // range [1, 4096] / valid range (0, 8192] / between 1 and 4096
    /(?:range|between)[^0-9]{0,20}\d+\s*(?:,|to|and|-)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    /\[\s*\d+\s*,\s*(\d{1,3}(?:,\d{3})+|\d{1,7})\s*\]/,
    // <= 4096 / less than or equal to 4096
    /(?:<=|less than or equal to|not greater than)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    // at most 4096 / cannot exceed 4096 / up to 4096
    /(?:at most|cannot exceed|can not exceed|must not exceed|should not exceed|may not exceed|up to)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    // exceeds maximum (allowed) (output tokens) (of/is/:) 4096
    /exceeds?\s+(?:the\s+)?(?:maximum|max|limit)[\w\s:]{0,28}?(?:of|is|:)?\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    // maximum (allowed/output tokens/value/limit) is 4096 / max output tokens: 4096
    /\bmaximum(?:\s+(?:allowed|supported))?(?:\s+(?:output\s+tokens?|tokens?|value|limit))?(?:\s+(?:of|for)\s+[a-z0-9_]+)?\s*(?:is|are|=|:)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    /\bmax\s+(?:allowed\s+|supported\s+)?(?:output\s+tokens?|tokens?|value|limit)(?:\s+(?:of|for)\s+[a-z0-9_]+)?\s*(?:is|are|=|:)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/i,
    // 中文常见提示：不能超过 4096 / 最大值为 4096 / 上限: 4096
    /(?:不能超过|不得超过|不得大于|不超过|上限为?|最大值为?)\s*[:：]?\s*(\d{1,3}(?:,\d{3})+|\d{1,7})/
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(errText);
    const rawNum = match?.[1];
    if (!rawNum) continue;
    const parsed = Number.parseInt(rawNum.replaceAll(',', ''), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.min(65_536, parsed);
    }
  }
  return null;
}

/** 识别显式上下文超限报错（优先级高于任何 400/422 可选参数降级重试） */
function isExplicitContextTooLargeError(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      const errCode = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
      if (errCode === 'context_length_exceeded' || errCode === 'context_too_large') {
        return true;
      }
    }
  } catch {
    // 非 JSON 响应体继续按关键字判断
  }
  return (
    lower.includes('context_length_exceeded')
    || lower.includes('context_too_large')
    || lower.includes('context_length')
    || lower.includes('maximum context')
    || lower.includes('prompt is too long')
    || lower.includes('too many tokens')
    || lower.includes('memory guard')
    || lower.includes('reduce context length')
  );
}

/** 检测上游报错是否属于纯文本模型误传图片/不支持多模态输入（避免误伤可选参数报错） */
function isVisionUnsupportedMessage(lowerText: string, detailSearchTarget = lowerText): boolean {
  if (
    /unknown variant [`'"]?image_url[`'"]?/.test(lowerText)
    || lowerText.includes('does not support image')
    || lowerText.includes('does not support vision')
    || lowerText.includes('not a vision')
    || lowerText.includes('image_url is not supported')
    || lowerText.includes('vision is not supported')
  ) {
    return true;
  }
  // 若报错明确指向当前请求的可选参数不兼容，即使文中出现 multimodal 也交给参数降级处理
  if (mentionsDegradableOptionalParam(lowerText, detailSearchTarget)) {
    return false;
  }
  return (
    lowerText.includes('does not support multimodal')
    || /multimodal(?:\s+(?:inputs?|contents?|requests?|messages?|mode))?\s+(?:is\s+|are\s+)?(?:not\s+supported|unsupported|not\s+allowed|disabled|rejected)/.test(lowerText)
    || /(?:not\s+(?:a\s+)?multimodal|unsupported\s+multimodal|no\s+multimodal)/.test(lowerText)
  );
}

/** 构造各协议实际请求 URL（基于 URL.pathname 拼接并清除哈希锚点，绝不含密钥于日志字符串中） */
export function buildProtocolEndpoint(
  config: Pick<DirectHttpClientConfig, 'protocol' | 'baseUrl' | 'model'>,
  modelOverride?: string
): string {
  assertValidProtocol(config.protocol);
  const parsed = assertSafeApiBaseUrl(config.baseUrl);
  parsed.hash = '';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const rawModel = modelOverride?.trim() || config.model;
  switch (config.protocol) {
    case 'openai_compatible':
      parsed.pathname = cleanPath.endsWith('/chat/completions')
        ? cleanPath
        : `${cleanPath}/chat/completions`;
      return parsed.toString();
    case 'openai_responses':
      parsed.pathname = cleanPath.endsWith('/responses')
        ? cleanPath
        : `${cleanPath}/responses`;
      return parsed.toString();
    case 'gemini': {
      const rootPath = cleanPath.includes('/v1beta') || cleanPath.includes('/v1')
        ? cleanPath
        : `${cleanPath}/v1beta`;
      const modelName = normalizeGeminiModelName(rawModel);
      parsed.pathname = `${rootPath}/models/${encodeURIComponent(modelName)}:streamGenerateContent`;
      parsed.searchParams.set('alt', 'sse');
      return parsed.toString();
    }
    case 'anthropic':
      parsed.pathname = cleanPath.endsWith('/messages')
        ? cleanPath
        : cleanPath.endsWith('/v1')
          ? `${cleanPath}/messages`
          : `${cleanPath}/v1/messages`;
      return parsed.toString();
  }
}

/** 解析 Retry-After 或 x-ratelimit-reset 为毫秒（仅当响应头明确携带时才返回） */
export function parseRetryAfterMs(headers: Headers): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1_000), 120_000);
    }
    const targetMs = Date.parse(retryAfter);
    if (Number.isFinite(targetMs)) {
      const diff = targetMs - Date.now();
      if (diff > 0) return Math.min(diff, 120_000);
    }
  }
  const reset = headers.get('x-ratelimit-reset')?.trim();
  if (reset) {
    const num = Number(reset);
    if (Number.isFinite(num) && num > 0 && num < 3_600) {
      return Math.round(num * 1_000);
    }
  }
  return undefined;
}

function extractSafeRequestId(headers?: Headers): string {
  if (!headers) return '';
  const raw = headers.get('x-request-id') ?? headers.get('request-id') ?? '';
  const trimmed = raw.trim();
  return REQUEST_ID_RE.test(trimmed) ? ` [req:${trimmed}]` : '';
}

function classifyProviderErrorPayload(
  errObj: Record<string, unknown>,
  httpStatus?: number,
  headers?: Headers
): ModelError {
  const errType = typeof errObj.type === 'string' ? errObj.type.toLowerCase() : '';
  const errCode = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  const msg = typeof errObj.message === 'string' ? errObj.message.toLowerCase() : '';
  const retryAfterMs = headers ? parseRetryAfterMs(headers) : undefined;
  const reqSuffix = extractSafeRequestId(headers);

  if (
    errType === 'authentication_error'
    || errType === 'permission_error'
    || errCode === 'invalid_api_key'
    || httpStatus === 401
    || httpStatus === 403
  ) {
    return new ModelError({
      code: 'auth_failed',
      retryable: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      safeMessage: `模型接口鉴权失败，请检查 API Key 与权限配置${reqSuffix}`
    });
  }

  if (
    errType === 'rate_limit_error'
    || errCode === 'rate_limit_exceeded'
    || httpStatus === 429
    || msg.includes('resource_exhausted')
    || msg.includes('rate_limit')
    || msg.includes('rate limit')
  ) {
    return new ModelError({
      code: 'rate_limited',
      retryable: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      safeMessage: `模型请求触发限流，将自动退避重试${reqSuffix}`
    });
  }

  if (
    httpStatus === 413
    || errCode === 'context_length_exceeded'
    || errCode === 'context_too_large'
    || (errType === 'invalid_request_error' && (msg.includes('token') || msg.includes('context') || msg.includes('too large')))
    || msg.includes('context_length')
    || msg.includes('context_too_large')
    || msg.includes('maximum context')
    || msg.includes('too many tokens')
    || msg.includes('prompt is too long')
    || msg.includes('memory guard')
    || msg.includes('reduce context length')
  ) {
    return new ModelError({
      code: 'context_too_large',
      retryable: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      safeMessage: `单次输入超出模型上下文或请求体上限${reqSuffix}`
    });
  }

  if (isVisionUnsupportedMessage(`${errType} ${errCode} ${msg}`)) {
    return new ModelError({
      code: 'fatal',
      retryable: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      safeMessage: `${VISION_UNSUPPORTED_SAFE_MESSAGE}${reqSuffix}`
    });
  }

  if (
    errType === 'overloaded_error'
    || errType === 'api_error'
    || httpStatus === 502
    || httpStatus === 503
    || httpStatus === 504
    || httpStatus === 529
    || msg.includes('overloaded')
  ) {
    return new ModelError({
      code: 'server_busy',
      retryable: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      safeMessage: `模型服务暂时繁忙，将自动重试${reqSuffix}`
    });
  }

  if (errType === 'invalid_request_error' || httpStatus === 400 || httpStatus === 404 || httpStatus === 422) {
    return new ModelError({
      code: 'fatal',
      retryable: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      safeMessage: `模型请求参数不被当前接口接受（HTTP ${httpStatus ?? 400}）${reqSuffix}`
    });
  }

  return new ModelError({
    code: 'server_busy',
    retryable: true,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    safeMessage: `模型服务返回临时异常，可自动重试${reqSuffix}`
  });
}

/** 根据 HTTP 状态码与正文分类错误（绝不把上游原文或密钥拼入 safeMessage） */
export function classifyHttpFailure(status: number, bodyText: string, headers: Headers): ModelError {
  const reqSuffix = extractSafeRequestId(headers);
  let parsedErrObj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (parsed && typeof parsed.error === 'object' && parsed.error !== null) {
      parsedErrObj = parsed.error as Record<string, unknown>;
    }
  } catch {
    // 非 JSON 错误体按状态码与安全关键字分类
  }

  if (parsedErrObj) {
    return classifyProviderErrorPayload(parsedErrObj, status, headers);
  }

  const lower = bodyText.toLowerCase();
  const retryAfterMs = parseRetryAfterMs(headers);

  if (status === 401 || status === 403) {
    return new ModelError({
      code: 'auth_failed',
      retryable: false,
      httpStatus: status,
      safeMessage: `模型接口鉴权失败（HTTP ${status}），请检查 API Key 与权限配置${reqSuffix}`
    });
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('rate_limit') || lower.includes('rate limit')) {
    return new ModelError({
      code: 'rate_limited',
      retryable: true,
      httpStatus: status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      safeMessage: `模型请求触发限流（HTTP ${status}），将自动退避重试${reqSuffix}`
    });
  }
  if (
    status === 413
    || lower.includes('context_length')
    || lower.includes('context_too_large')
    || lower.includes('maximum context')
    || lower.includes('too many tokens')
    || lower.includes('prompt is too long')
  ) {
    return new ModelError({
      code: 'context_too_large',
      retryable: false,
      httpStatus: status,
      safeMessage: `单次输入超出模型上下文或请求体上限（HTTP ${status}）${reqSuffix}`
    });
  }
  const detailSearchTarget = extractDetailSearchTarget(bodyText, lower);
  if (isVisionUnsupportedMessage(lower, detailSearchTarget)) {
    return new ModelError({
      code: 'fatal',
      retryable: false,
      httpStatus: status,
      safeMessage: `${VISION_UNSUPPORTED_SAFE_MESSAGE}${reqSuffix}`
    });
  }
  if (status === 502 || status === 503 || status === 504 || status === 529 || lower.includes('overloaded')) {
    return new ModelError({
      code: 'server_busy',
      retryable: true,
      httpStatus: status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      safeMessage: `模型服务暂时繁忙（HTTP ${status}），将自动重试${reqSuffix}`
    });
  }
  if (status === 408) {
    return new ModelError({
      code: 'timeout',
      retryable: true,
      httpStatus: status,
      safeMessage: `模型服务端请求超时（HTTP 408）${reqSuffix}`
    });
  }
  return new ModelError({
    code: 'fatal',
    retryable: false,
    httpStatus: status,
    safeMessage: `模型接口返回异常（HTTP ${status}）${reqSuffix}`
  });
}

async function encodeImagesBase64(images: readonly ModelImageInput[] | undefined): Promise<Array<{ mimeType: string; base64: string }>> {
  if (!images || images.length === 0) return [];
  const encoded: Array<{ mimeType: string; base64: string }> = [];
  for (const image of images) {
    try {
      const buf = await readFile(image.path);
      encoded.push({ mimeType: image.mimeType, base64: buf.toString('base64') });
    } catch (error) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        safeMessage: '无法读取待发送的本地页面图片，请确认文件未被移动或删除',
        cause: error
      });
    }
  }
  return encoded;
}

function ensureJsonKeywordInSystemPrompt(systemPrompt: string, userPrompt: string): string {
  if (/json/i.test(systemPrompt) || /json/i.test(userPrompt)) {
    return systemPrompt;
  }
  return `${systemPrompt}\n\n请只输出合法 JSON 对象。`;
}

/** 构造各协议的请求 Headers 与 JSON Body */
export function buildProtocolPayload(params: {
  protocol: DirectApiProtocol;
  baseUrl?: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  encodedImages: ReadonlyArray<{ mimeType: string; base64: string }>;
  maxOutputTokens: number;
  temperature: number;
  capabilities?: ProviderCapabilities;
  degradation?: PayloadDegradationOptions;
}): { headers: Record<string, string>; body: Record<string, unknown> } {
  const {
    protocol,
    baseUrl = '',
    apiKey,
    model,
    systemPrompt,
    userPrompt,
    encodedImages,
    maxOutputTokens,
    temperature,
    degradation
  } = params;
  assertValidProtocol(protocol);

  const capabilities = params.capabilities ?? resolveProviderCapabilities(protocol, baseUrl, model);
  let effectiveMaxOutputTokens = clampMaxOutputTokens(maxOutputTokens, capabilities);
  if (degradation?.maxOutputTokensCap !== undefined) {
    effectiveMaxOutputTokens = clampMaxOutputTokens(effectiveMaxOutputTokens, degradation.maxOutputTokensCap);
  }

  const includeTemperature = capabilities.supportsTemperature && !degradation?.omitTemperature;
  const clampedTemperature = capabilities.temperatureRange
    ? Math.min(capabilities.temperatureRange.max, Math.max(capabilities.temperatureRange.min, temperature))
    : temperature;

  if (protocol === 'openai_compatible') {
    const hasImages = encodedImages.length > 0;
    const includeImageDetail = capabilities.supportsImageDetail && !degradation?.omitImageDetail;
    const includeStreamOptions = capabilities.supportsStreamOptions && !degradation?.omitStreamOptions;
    const includeResponseFormat =
      (hasImages ? capabilities.supportsVisionJsonObject : capabilities.supportsJsonObject)
      && !degradation?.omitResponseFormat;
    const effectiveSystemPrompt = includeResponseFormat
      ? ensureJsonKeywordInSystemPrompt(systemPrompt, userPrompt)
      : systemPrompt;

    let userContent: string | Array<Record<string, unknown>>;
    if (!hasImages) {
      userContent = userPrompt;
    } else {
      const contentParts: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }];
      for (const img of encodedImages) {
        const dataUrl = `data:${img.mimeType};base64,${img.base64}`;
        contentParts.push({
          type: 'image_url',
          image_url: includeImageDetail ? { url: dataUrl, detail: 'high' } : { url: dataUrl }
        });
      }
      userContent = contentParts;
    }

    return {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...capabilities.extraHeaders
      },
      body: {
        model,
        stream: true,
        ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(capabilities.useMaxCompletionTokens
          ? { max_completion_tokens: effectiveMaxOutputTokens }
          : { max_tokens: effectiveMaxOutputTokens }),
        ...(includeTemperature ? { temperature: clampedTemperature } : {}),
        ...(includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: effectiveSystemPrompt },
          { role: 'user', content: userContent }
        ]
      }
    };
  }

  if (protocol === 'openai_responses') {
    const hasImages = encodedImages.length > 0;
    const includeImageDetail = capabilities.supportsImageDetail && !degradation?.omitImageDetail;
    const includeResponseFormat =
      (hasImages ? capabilities.supportsVisionJsonObject : capabilities.supportsJsonObject)
      && !degradation?.omitResponseFormat;
    const effectiveSystemPrompt = includeResponseFormat
      ? ensureJsonKeywordInSystemPrompt(systemPrompt, userPrompt)
      : systemPrompt;
    const content: Array<Record<string, unknown>> = [{ type: 'input_text', text: userPrompt }];
    for (const img of encodedImages) {
      content.push({
        type: 'input_image',
        image_url: `data:${img.mimeType};base64,${img.base64}`,
        ...(includeImageDetail ? { detail: 'high' } : {})
      });
    }
    return {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...capabilities.extraHeaders
      },
      body: {
        model,
        stream: true,
        store: false,
        instructions: effectiveSystemPrompt,
        max_output_tokens: effectiveMaxOutputTokens,
        ...(includeResponseFormat ? { text: { format: { type: 'json_object' } } } : {}),
        input: [{ role: 'user', content }]
      }
    };
  }

  if (protocol === 'gemini') {
    const parts: Array<Record<string, unknown>> = [{ text: userPrompt }];
    for (const img of encodedImages) {
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
    }
    return {
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
        ...capabilities.extraHeaders
      },
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          ...(includeTemperature ? { temperature: clampedTemperature } : {}),
          maxOutputTokens: effectiveMaxOutputTokens,
          ...(!degradation?.omitResponseFormat ? { responseMimeType: 'application/json' } : {})
        }
      }
    };
  }

  // anthropic
  const content: Array<Record<string, unknown>> = [];
  for (const img of encodedImages) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
    });
  }
  content.push({ type: 'text', text: userPrompt });
  return {
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      ...capabilities.extraHeaders
    },
    body: {
      model,
      stream: true,
      max_tokens: effectiveMaxOutputTokens,
      ...(includeTemperature ? { temperature: clampedTemperature } : {}),
      system: `${systemPrompt}\n\n请只输出合法 JSON 对象，不要包含额外说明。`,
      messages: [{ role: 'user', content }]
    }
  };
}

/** 构造自由文本多轮对话的各协议 Headers 与 JSON Body（支持纯文本与多模态附带图片，绝不注入 JSON 约束） */
export function buildChatProtocolPayload(params: {
  protocol: DirectApiProtocol;
  baseUrl?: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  turns: ReadonlyArray<{
    role: 'user' | 'assistant';
    content: string;
    encodedImages: ReadonlyArray<{ mimeType: string; base64: string }>;
  }>;
  maxOutputTokens: number;
  temperature: number;
  capabilities?: ProviderCapabilities;
  degradation?: PayloadDegradationOptions;
}): { headers: Record<string, string>; body: Record<string, unknown> } {
  const {
    protocol,
    baseUrl = '',
    apiKey,
    model,
    systemPrompt,
    turns,
    maxOutputTokens,
    temperature,
    degradation
  } = params;
  assertValidProtocol(protocol);

  const capabilities = params.capabilities ?? resolveProviderCapabilities(protocol, baseUrl, model);
  let effectiveMaxOutputTokens = clampMaxOutputTokens(maxOutputTokens, capabilities);
  if (degradation?.maxOutputTokensCap !== undefined) {
    effectiveMaxOutputTokens = clampMaxOutputTokens(effectiveMaxOutputTokens, degradation.maxOutputTokensCap);
  }

  const includeTemperature = capabilities.supportsTemperature && !degradation?.omitTemperature;
  const clampedTemperature = capabilities.temperatureRange
    ? Math.min(capabilities.temperatureRange.max, Math.max(capabilities.temperatureRange.min, temperature))
    : temperature;
  const includeImageDetail = capabilities.supportsImageDetail && !degradation?.omitImageDetail;

  if (protocol === 'openai_compatible') {
    const includeStreamOptions = capabilities.supportsStreamOptions && !degradation?.omitStreamOptions;
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];
    for (const turn of turns) {
      if (turn.role === 'user' && turn.encodedImages.length > 0) {
        const parts: Array<Record<string, unknown>> = [
          { type: 'text', text: turn.content.trim() || '请结合附带图片与我的健康档案为我解答。' }
        ];
        for (const img of turn.encodedImages) {
          const dataUrl = `data:${img.mimeType};base64,${img.base64}`;
          parts.push({
            type: 'image_url',
            image_url: includeImageDetail ? { url: dataUrl, detail: 'high' } : { url: dataUrl }
          });
        }
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({ role: turn.role, content: turn.content });
      }
    }

    return {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...capabilities.extraHeaders
      },
      body: {
        model,
        stream: true,
        ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(capabilities.useMaxCompletionTokens
          ? { max_completion_tokens: effectiveMaxOutputTokens }
          : { max_tokens: effectiveMaxOutputTokens }),
        ...(includeTemperature ? { temperature: clampedTemperature } : {}),
        messages
      }
    };
  }

  if (protocol === 'openai_responses') {
    const input = turns.map((turn) => {
      if (turn.role === 'assistant') {
        return {
          role: 'assistant',
          content: turn.content
        };
      }
      const parts: Array<Record<string, unknown>> = [
        { type: 'input_text', text: turn.content.trim() || (turn.encodedImages.length > 0 ? '请结合附带图片与我的健康档案为我解答。' : '') }
      ];
      for (const img of turn.encodedImages) {
        parts.push({
          type: 'input_image',
          image_url: `data:${img.mimeType};base64,${img.base64}`,
          ...(includeImageDetail ? { detail: 'high' } : {})
        });
      }
      return { role: 'user', content: parts };
    });

    return {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...capabilities.extraHeaders
      },
      body: {
        model,
        stream: true,
        store: false,
        instructions: systemPrompt,
        max_output_tokens: effectiveMaxOutputTokens,
        input
      }
    };
  }

  if (protocol === 'gemini') {
    const contents = turns.map((turn) => {
      const parts: Array<Record<string, unknown>> = [];
      const textValue = turn.content.trim() || (turn.role === 'user' && turn.encodedImages.length > 0 ? '请结合附带图片与我的健康档案为我解答。' : '');
      if (textValue) {
        parts.push({ text: textValue });
      }
      if (turn.role === 'user') {
        for (const img of turn.encodedImages) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
        }
      }
      return {
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts
      };
    });

    return {
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
        ...capabilities.extraHeaders
      },
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: {
          ...(includeTemperature ? { temperature: clampedTemperature } : {}),
          maxOutputTokens: effectiveMaxOutputTokens
        }
      }
    };
  }

  // anthropic
  const messages = turns.map((turn) => {
    if (turn.role === 'user' && turn.encodedImages.length > 0) {
      const content: Array<Record<string, unknown>> = [];
      for (const img of turn.encodedImages) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
        });
      }
      content.push({
        type: 'text',
        text: turn.content.trim() || '请结合附带图片与我的健康档案为我解答。'
      });
      return { role: 'user', content };
    }
    return { role: turn.role, content: turn.content };
  });

  return {
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      ...capabilities.extraHeaders
    },
    body: {
      model,
      stream: true,
      max_tokens: effectiveMaxOutputTokens,
      ...(includeTemperature ? { temperature: clampedTemperature } : {}),
      system: systemPrompt,
      messages
    }
  };
}

type ParameterDegradationDecision =
  | { kind: 'degrade'; next: PayloadDegradationOptions }
  | { kind: 'fatal_output_cap_too_small' }
  | null;

/** 检测 HTTP 400/422 响应体是否因可选参数不兼容导致，并返回降级后的参数标志或过小上限终止信号 */
function computeParameterDegradation(params: {
  bodyText: string;
  protocol: DirectApiProtocol;
  capabilities: ProviderCapabilities;
  currentDegradation: PayloadDegradationOptions;
  hasImages: boolean;
  requestedMaxOutputTokens: number;
  chatMode?: boolean;
}): ParameterDegradationDecision {
  const { bodyText, protocol, capabilities, currentDegradation, hasImages, requestedMaxOutputTokens, chatMode } = params;
  const lower = bodyText.toLowerCase();
  const detailSearchTarget = extractDetailSearchTarget(bodyText, lower);

  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      const errType = typeof errObj.type === 'string' ? errObj.type.toLowerCase() : '';
      const errCode = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
      if (errType === 'authentication_error' || errType === 'permission_error' || errCode === 'invalid_api_key') {
        return null;
      }
    }
  } catch {
    // 非 JSON 响应体继续按文本关键词匹配
  }

  // 视觉模型不匹配直接终止，不做参数降级重试（若指向可选参数则正常放行降级）
  if (isVisionUnsupportedMessage(lower, detailSearchTarget)) {
    return null;
  }

  const sentResponseFormat =
    chatMode
      ? false
      : protocol === 'anthropic'
        ? false
        : protocol === 'gemini'
          ? !currentDegradation.omitResponseFormat
          : (hasImages ? capabilities.supportsVisionJsonObject : capabilities.supportsJsonObject)
            && !currentDegradation.omitResponseFormat;
  const sentStreamOptions =
    protocol === 'openai_compatible'
    && capabilities.supportsStreamOptions
    && !currentDegradation.omitStreamOptions;
  const sentTemperature =
    protocol !== 'openai_responses'
    && capabilities.supportsTemperature
    && !currentDegradation.omitTemperature;
  const sentImageDetail =
    (protocol === 'openai_compatible' || protocol === 'openai_responses')
    && hasImages
    && capabilities.supportsImageDetail
    && !currentDegradation.omitImageDetail;

  let sentMaxOutputTokens = clampMaxOutputTokens(requestedMaxOutputTokens, capabilities);
  if (currentDegradation.maxOutputTokensCap !== undefined) {
    sentMaxOutputTokens = clampMaxOutputTokens(sentMaxOutputTokens, currentDegradation.maxOutputTokensCap);
  }

  const mentionsResponseFormat =
    lower.includes('response_format') || lower.includes('json_object') || lower.includes('responsemimetype');
  const mentionsStreamOptions = lower.includes('stream_options') || lower.includes('include_usage');
  const mentionsTemperature = /\btemperature\b/.test(lower);
  const mentionsDetail = /\bdetail\b|image_url\.detail/.test(detailSearchTarget);
  const mentionsMaxTokens =
    lower.includes('max_tokens')
    || lower.includes('max_output_tokens')
    || lower.includes('maxoutputtokens')
    || lower.includes('max_completion_tokens');

  const next: PayloadDegradationOptions = { ...currentDegradation };
  let changed = false;

  if (mentionsResponseFormat && sentResponseFormat) {
    next.omitResponseFormat = true;
    changed = true;
  }
  if (mentionsStreamOptions && sentStreamOptions) {
    next.omitStreamOptions = true;
    changed = true;
  }
  if (mentionsTemperature && sentTemperature) {
    next.omitTemperature = true;
    changed = true;
  }
  if (mentionsDetail && sentImageDetail) {
    next.omitImageDetail = true;
    changed = true;
  }
  if (mentionsMaxTokens) {
    const serverCap = extractServerMaxOutputTokens(bodyText);
    if (serverCap !== null && serverCap < 256) {
      // 服务端明示输出上限小于 256，无法承载结构化报告，直接终止不再盲目抬高重发
      return { kind: 'fatal_output_cap_too_small' };
    }
    const loweredCap = serverCap !== null
      ? Math.min(serverCap, Math.max(256, sentMaxOutputTokens - 1))
      : (sentMaxOutputTokens > DEGRADED_MAX_OUTPUT_TOKENS
        ? DEGRADED_MAX_OUTPUT_TOKENS
        : Math.max(2_048, Math.floor(sentMaxOutputTokens / 2)));
    if (loweredCap < sentMaxOutputTokens) {
      next.maxOutputTokensCap = loweredCap;
      changed = true;
    }
  }

  return changed ? { kind: 'degrade', next } : null;
}

interface ParsedProtocolResult {
  text: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  sawTerminalEvent?: boolean;
}

/** 统一检查 Gemini parts（显式跳过 thought: true 思考段落） */
function extractGeminiPartsText(parts: readonly unknown[]): string {
  let out = '';
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const obj = part as Record<string, unknown>;
    if (obj.thought === true) continue;
    if (typeof obj.text === 'string') out += obj.text;
  }
  return out;
}

/** 从单条完整 SSE 事件载荷中抽取增量文本、终态与用量 */
export function extractSseDelta(
  protocol: DirectApiProtocol,
  payload: Record<string, unknown>,
  alreadyHasText = false
): {
  deltaText: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
} {
  let deltaText = '';
  let finishReason: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;

  if (payload.error && typeof payload.error === 'object') {
    throw classifyProviderErrorPayload(payload.error as Record<string, unknown>);
  }

  if (protocol === 'openai_compatible') {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const delta = first?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.content === 'string') deltaText = delta.content;
    if (typeof first?.finish_reason === 'string' && first.finish_reason.trim()) {
      finishReason = first.finish_reason.trim();
    }
    const usage = payload.usage as Record<string, unknown> | undefined;
    if (typeof usage?.prompt_tokens === 'number') inputTokens = usage.prompt_tokens;
    if (typeof usage?.completion_tokens === 'number') outputTokens = usage.completion_tokens;
    return { deltaText, finishReason, inputTokens, outputTokens };
  }

  if (protocol === 'openai_responses') {
    const eventType = typeof payload.type === 'string' ? payload.type : '';
    if (eventType === 'response.output_text.delta' && typeof payload.delta === 'string') {
      deltaText = payload.delta;
    } else if (eventType === 'response.output_text.done' && typeof payload.text === 'string' && !alreadyHasText) {
      deltaText = payload.text;
    } else if (eventType === 'error') {
      const errObj = (payload.error && typeof payload.error === 'object' ? payload.error : payload) as Record<string, unknown>;
      throw classifyProviderErrorPayload(errObj);
    } else if (eventType === 'response.failed') {
      const resp = payload.response as Record<string, unknown> | undefined;
      const respErr = resp?.error as Record<string, unknown> | undefined;
      if (respErr) throw classifyProviderErrorPayload(respErr);
      throw new ModelError({ code: 'server_busy', retryable: true, safeMessage: '模型流式生成意外失败，可自动重试' });
    } else if (eventType === 'response.incomplete') {
      const resp = payload.response as Record<string, unknown> | undefined;
      const details = resp?.incomplete_details as Record<string, unknown> | undefined;
      const rawReason = typeof details?.reason === 'string' ? details.reason.trim() : '';
      finishReason = rawReason || 'incomplete_unknown';
    } else if (eventType === 'response.cancelled') {
      finishReason = 'cancelled';
    } else if (eventType === 'response.in_progress' || eventType === 'response.created' || eventType === 'response.queued') {
      const resp = payload.response as Record<string, unknown> | undefined;
      const status = typeof resp?.status === 'string' ? resp.status.trim() : '';
      finishReason = status || 'in_progress';
    } else if (eventType === 'response.completed') {
      const resp = payload.response as Record<string, unknown> | undefined;
      const status = typeof resp?.status === 'string' ? resp.status.trim() : '';
      finishReason = status || 'completed';
      const usage = resp?.usage as Record<string, unknown> | undefined;
      if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
      if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
    }
    return { deltaText, finishReason, inputTokens, outputTokens };
  }

  if (protocol === 'gemini') {
    const promptFeedback = payload.promptFeedback as Record<string, unknown> | undefined;
    if (typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason) {
      throw new ModelError({
        code: 'invalid_output',
        retryable: false,
        safeMessage: `模型安全过滤拦截了本次生成（${promptFeedback.blockReason}）`
      });
    }
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    deltaText = extractGeminiPartsText(parts);
    if (typeof first?.finishReason === 'string' && first.finishReason.trim()) {
      finishReason = first.finishReason.trim();
    }
    const usage = payload.usageMetadata as Record<string, unknown> | undefined;
    if (typeof usage?.promptTokenCount === 'number') inputTokens = usage.promptTokenCount;
    if (typeof usage?.candidatesTokenCount === 'number') outputTokens = usage.candidatesTokenCount;
    return { deltaText, finishReason, inputTokens, outputTokens };
  }

  // anthropic
  if (payload.type === 'error') {
    const errObj = (payload.error && typeof payload.error === 'object' ? payload.error : payload) as Record<string, unknown>;
    throw classifyProviderErrorPayload(errObj);
  }
  if (payload.type === 'content_block_delta') {
    const delta = payload.delta as Record<string, unknown> | undefined;
    if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
      deltaText = delta.text;
    }
  } else if (payload.type === 'message_delta') {
    const delta = payload.delta as Record<string, unknown> | undefined;
    if (typeof delta?.stop_reason === 'string' && delta.stop_reason.trim()) {
      finishReason = delta.stop_reason.trim();
    }
    const usage = payload.usage as Record<string, unknown> | undefined;
    if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
  } else if (payload.type === 'message_start') {
    const message = payload.message as Record<string, unknown> | undefined;
    const usage = message?.usage as Record<string, unknown> | undefined;
    if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
  }
  return { deltaText, finishReason, inputTokens, outputTokens };
}

/** 统一解析 4 种协议的非流式 JSON 响应，并拦截 HTTP 200 内嵌 error */
export function extractNonStreamingResponse(
  protocol: DirectApiProtocol,
  rawJson: string,
  headers?: Headers
): ParsedProtocolResult {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    throw new ModelError({
      code: 'invalid_output',
      retryable: true,
      safeMessage: '模型非流式响应并非合法 JSON 格式，请重试'
    });
  }

  const normalizedObj: Record<string, unknown> | null = Array.isArray(raw)
    ? (protocol === 'gemini' && raw.length > 0
      ? null
      : (raw[0] && typeof raw[0] === 'object' ? (raw[0] as Record<string, unknown>) : null))
    : (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null);

  if (normalizedObj?.error && typeof normalizedObj.error === 'object') {
    throw classifyProviderErrorPayload(normalizedObj.error as Record<string, unknown>, 200, headers);
  }

  if (protocol === 'openai_compatible' && normalizedObj) {
    const choices = Array.isArray(normalizedObj.choices) ? normalizedObj.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const msg = first?.message as Record<string, unknown> | undefined;
    const text = typeof msg?.content === 'string' ? msg.content : '';
    const finishReason = typeof first?.finish_reason === 'string' && first.finish_reason.trim()
      ? first.finish_reason.trim()
      : null;
    const usage = normalizedObj.usage as Record<string, unknown> | undefined;
    return {
      text,
      finishReason,
      inputTokens: typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      outputTokens: typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : null,
      sawTerminalEvent: true
    };
  }

  if (protocol === 'openai_responses' && normalizedObj) {
    if (normalizedObj.status === 'failed' && normalizedObj.error && typeof normalizedObj.error === 'object') {
      throw classifyProviderErrorPayload(normalizedObj.error as Record<string, unknown>, 200, headers);
    }
    let text = typeof normalizedObj.output_text === 'string' ? normalizedObj.output_text : '';
    if (!text && Array.isArray(normalizedObj.output)) {
      for (const item of normalizedObj.output) {
        if (!item || typeof item !== 'object') continue;
        const content = (item as Record<string, unknown>).content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'output_text' && typeof (block as Record<string, unknown>).text === 'string') {
            text += (block as Record<string, unknown>).text as string;
          } else if (block && typeof block === 'object' && (block as Record<string, unknown>).type === undefined && typeof (block as Record<string, unknown>).text === 'string') {
            text += (block as Record<string, unknown>).text as string;
          }
        }
      }
    }
    const respStatus = typeof normalizedObj.status === 'string' ? normalizedObj.status : null;
    const details = normalizedObj.incomplete_details as Record<string, unknown> | undefined;
    const rawIncompleteReason = typeof details?.reason === 'string' && details.reason.trim()
      ? details.reason.trim()
      : null;
    const finishReason = respStatus === 'incomplete'
      ? (rawIncompleteReason ?? 'incomplete_unknown')
      : (respStatus === 'completed' ? 'stop' : respStatus);
    const isKnownIncompleteTerminal = respStatus === 'incomplete'
      && rawIncompleteReason !== null
      && (TRUNCATION_REASONS.has(rawIncompleteReason)
        || rawIncompleteReason === 'content_filter'
        || rawIncompleteReason === 'refusal');
    const usage = normalizedObj.usage as Record<string, unknown> | undefined;
    return {
      text,
      finishReason,
      inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : null,
      outputTokens: typeof usage?.output_tokens === 'number' ? usage.output_tokens : null,
      sawTerminalEvent: respStatus === 'completed' || isKnownIncompleteTerminal
    };
  }

  if (protocol === 'gemini') {
    const chunks = Array.isArray(raw) ? raw : [raw];
    let text = '';
    let finishReason: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue;
      const obj = chunk as Record<string, unknown>;
      if (obj.error && typeof obj.error === 'object') {
        throw classifyProviderErrorPayload(obj.error as Record<string, unknown>, 200, headers);
      }
      const delta = extractSseDelta('gemini', obj, text.length > 0);
      if (delta.deltaText) text += delta.deltaText;
      if (delta.finishReason?.trim()) finishReason = delta.finishReason.trim();
      if (delta.inputTokens !== null) inputTokens = delta.inputTokens;
      if (delta.outputTokens !== null) outputTokens = delta.outputTokens;
    }
    return { text, finishReason, inputTokens, outputTokens, sawTerminalEvent: Boolean(finishReason?.trim()) };
  }

  // anthropic
  if (protocol === 'anthropic' && normalizedObj) {
    const blocks = Array.isArray(normalizedObj.content) ? normalizedObj.content : [];
    const text = blocks
      .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text'))
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .join('');
    const finishReason = typeof normalizedObj.stop_reason === 'string' && normalizedObj.stop_reason.trim()
      ? normalizedObj.stop_reason.trim()
      : null;
    const usage = normalizedObj.usage as Record<string, unknown> | undefined;
    return {
      text,
      finishReason,
      inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : null,
      outputTokens: typeof usage?.output_tokens === 'number' ? usage.output_tokens : null,
      sawTerminalEvent: Boolean(finishReason)
    };
  }

  return { text: '', finishReason: null, inputTokens: null, outputTokens: null, sawTerminalEvent: true };
}

/** 按 SSE 规范空行组帧并合并多行 data: 字段，含 EOF flush */
export async function consumeSseStream(params: {
  protocol: DirectApiProtocol;
  body: ReadableStream<Uint8Array>;
  idleMs: number;
  abortController: AbortController;
  onTimeout: (reason: 'idle') => void;
  onProgress?: (bytes: number) => void;
  onDelta?: (deltaText: string) => void;
}): Promise<ParsedProtocolResult> {
  const reader = params.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let finishReason: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let receivedBytes = 0;
  let sawTerminalEvent = false;
  let stickyIncompleteReason: string | null = null;
  let sawInvalidStopReason = false;

  const processEventBlock = (block: string) => {
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const dataStr = dataLines.join('\n').trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      if (params.protocol === 'openai_compatible' && !stickyIncompleteReason) {
        sawTerminalEvent = true;
      }
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      throw new ModelError({
        code: 'invalid_output',
        retryable: true,
        safeMessage: '模型流式响应出现损坏数据帧，请重试'
      });
    }
    if (params.protocol === 'anthropic' && parsed.type === 'message_delta') {
      const rawDelta = parsed.delta as Record<string, unknown> | undefined;
      if (
        rawDelta
        && 'stop_reason' in rawDelta
        && (rawDelta.stop_reason === null || (typeof rawDelta.stop_reason === 'string' && !rawDelta.stop_reason.trim()))
      ) {
        sawInvalidStopReason = true;
      }
    }
    const delta = extractSseDelta(params.protocol, parsed, text.length > 0);
    if (params.protocol === 'anthropic' && delta.finishReason) {
      sawInvalidStopReason = false;
    }
    if (
      !stickyIncompleteReason
      && !sawInvalidStopReason
      && (
        (params.protocol === 'anthropic' && parsed.type === 'message_stop')
        || (params.protocol === 'openai_responses' && parsed.type === 'response.completed' && (!delta.finishReason || delta.finishReason === 'completed'))
      )
    ) {
      sawTerminalEvent = true;
    }
    if (delta.deltaText) {
      text += delta.deltaText;
      params.onDelta?.(delta.deltaText);
    }
    if (parsed.type === 'response.incomplete') {
      const reason = delta.finishReason?.trim() || 'incomplete_unknown';
      stickyIncompleteReason = reason;
      finishReason = reason;
      const isKnownIncomplete = TRUNCATION_REASONS.has(reason)
        || reason === 'content_filter'
        || reason === 'refusal';
      if (isKnownIncomplete) {
        sawTerminalEvent = true;
      }
    } else if (delta.finishReason && !stickyIncompleteReason) {
      finishReason = delta.finishReason;
      if (
        params.protocol === 'openai_compatible'
        || params.protocol === 'gemini'
        || (params.protocol === 'openai_responses' && parsed.type === 'response.completed' && (delta.finishReason === 'completed' || delta.finishReason === 'stop'))
      ) {
        sawTerminalEvent = true;
      }
    }
    if (delta.inputTokens !== null) inputTokens = delta.inputTokens;
    if (delta.outputTokens !== null) outputTokens = delta.outputTokens;
  };

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      params.onTimeout('idle');
      params.abortController.abort();
    }, params.idleMs);
  };

  resetIdleTimer();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      resetIdleTimer();
      receivedBytes += value.byteLength;
      params.onProgress?.(receivedBytes);
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        if (block.trim()) processEventBlock(block);
      }
    }
    if (buffer.trim()) {
      processEventBlock(buffer);
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    reader.releaseLock();
  }

  return { text, finishReason, inputTokens, outputTokens, sawTerminalEvent };
}

export class DirectHttpModelClient implements ModelClient {
  readonly channelKey: string;
  readonly recipient: string;
  readonly modelId: string;
  readonly defaultConcurrency: number;
  private readonly config: DirectHttpClientConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: DirectHttpClientConfig) {
    assertValidProtocol(config.protocol);
    const parsedBase = assertSafeApiBaseUrl(config.baseUrl);
    const normPath = parsedBase.pathname.replace(/\/+$/, '') || '/';
    const searchPart = parsedBase.search
      ? `:q=${createHash('sha256').update(parsedBase.search).digest('hex').slice(0, 12)}`
      : '';
    const keyFingerprint = createHash('sha256').update(config.apiKey.trim()).digest('hex').slice(0, 12);
    this.config = config;
    this.channelKey = `direct_api:${config.protocol}:${parsedBase.origin.toLowerCase()}${normPath}${searchPart}:k=${keyFingerprint}`;
    this.recipient = config.recipient ?? `Direct API (${config.protocol})`;
    this.modelId = config.model.trim();
    this.defaultConcurrency = config.defaultConcurrency ?? 4;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    const startAt = Date.now();
    const modelId = req.modelOverride?.trim() || this.config.model;
    // 在读取/编码本地图片与发起任何 fetch 之前拦截已知纯文本模型，避免将体检原图外发给不会用图的模型
    if ((req.images?.length ?? 0) > 0 && isKnownTextOnlyModel(modelId)) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        httpCallsMade: 0,
        safeMessage: TEXT_ONLY_MODEL_PREFLIGHT_SAFE_MESSAGE
      });
    }
    req.beforeSend?.();
    const encodedImages = await encodeImagesBase64(req.images);
    const capabilities = resolveProviderCapabilities(this.config.protocol, this.config.baseUrl, modelId);
    const requestedMaxOutputTokens = req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    let httpCallsMade = 0;
    let hasDegradedParams = false;
    let activeDegradation: PayloadDegradationOptions = {};

    const executeAttempt = async (
      userPrompt: string
    ): Promise<{ kind: 'ok'; value: ParsedProtocolResult } | { kind: 'retry_degraded' }> => {
      const controller = new AbortController();
      let timeoutKind: 'ttfb' | 'idle' | 'total' | null = null;

      const onExternalAbort = () => controller.abort();
      if (req.signal) {
        if (req.signal.aborted) {
          throw new ModelError({ code: 'fatal', retryable: false, safeMessage: '请求已被上层取消', httpCallsMade });
        }
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const ttfbMs = req.timeouts?.ttfbMs ?? this.config.defaultTimeouts?.ttfbMs ?? DEFAULT_TTFB_MS;
      const idleMs = req.timeouts?.idleMs ?? this.config.defaultTimeouts?.idleMs ?? DEFAULT_IDLE_MS;
      const totalMs = req.timeouts?.totalMs ?? this.config.defaultTimeouts?.totalMs ?? DEFAULT_TOTAL_MS;

      const ttfbTimer = setTimeout(() => {
        timeoutKind = 'ttfb';
        controller.abort();
      }, ttfbMs);
      const totalTimer = setTimeout(() => {
        timeoutKind = 'total';
        controller.abort();
      }, totalMs);

      try {
        const endpoint = buildProtocolEndpoint(this.config, modelId);
        const { headers, body } = buildProtocolPayload({
          protocol: this.config.protocol,
          baseUrl: this.config.baseUrl,
          apiKey: this.config.apiKey,
          model: modelId,
          systemPrompt: req.systemPrompt,
          userPrompt,
          encodedImages,
          maxOutputTokens: requestedMaxOutputTokens,
          temperature: req.temperature ?? 0.1,
          capabilities,
          degradation: activeDegradation
        });
        // 在最终发送前门禁之前完成 JSON 序列化，确保租约校验与 fetch 之间零 JS 序列化窗口
        const serializedBody = JSON.stringify(body);
        const fetchInit: RequestInit = {
          method: 'POST',
          headers,
          body: serializedBody,
          redirect: 'error',
          signal: controller.signal
        };

        if (req.signal?.aborted) {
          throw new ModelError({ code: 'fatal', retryable: false, safeMessage: '请求已被上层取消', httpCallsMade });
        }
        req.beforeSend?.();

        httpCallsMade += 1;
        const response = await this.fetchImpl(endpoint, fetchInit);
        clearTimeout(ttfbTimer);

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          // 显式上下文超限优先于任何 400/422 可选参数降级，直接抛 context_too_large 严禁第 2 次重试
          if ((response.status === 400 || response.status === 422) && !isExplicitContextTooLargeError(errText) && !hasDegradedParams) {
            const decision = computeParameterDegradation({
              bodyText: errText,
              protocol: this.config.protocol,
              capabilities,
              currentDegradation: activeDegradation,
              hasImages: encodedImages.length > 0,
              requestedMaxOutputTokens
            });
            if (decision?.kind === 'fatal_output_cap_too_small') {
              throw new ModelError({
                code: 'fatal',
                retryable: false,
                httpStatus: response.status,
                httpCallsMade,
                safeMessage: '当前模型允许的输出上限过小，无法完成结构化报告整理'
              });
            }
            if (decision?.kind === 'degrade') {
              hasDegradedParams = true;
              activeDegradation = decision.next;
              return { kind: 'retry_degraded' };
            }
          }

          const classified = classifyHttpFailure(response.status, errText, response.headers);
          throw new ModelError({
            code: classified.code,
            retryable: classified.retryable,
            safeMessage: classified.safeMessage,
            httpCallsMade,
            ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
            ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {})
          });
        }

        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!response.body || contentType.includes('application/json')) {
          const jsonText = await response.text();
          return { kind: 'ok', value: extractNonStreamingResponse(this.config.protocol, jsonText, response.headers) };
        }

        const streamed = await consumeSseStream({
          protocol: this.config.protocol,
          body: response.body,
          idleMs,
          abortController: controller,
          onTimeout: (reason) => {
            timeoutKind = reason;
          },
          onProgress: (receivedBytes) => {
            req.onProgress?.({ receivedBytes, elapsedMs: Date.now() - startAt });
          }
        });
        return { kind: 'ok', value: streamed };
      } catch (error) {
        if (error instanceof ModelError) {
          if (error.httpCallsMade === httpCallsMade) throw error;
          throw new ModelError({
            code: error.code,
            retryable: error.retryable,
            safeMessage: error.safeMessage,
            httpCallsMade,
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
            ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            cause: error
          });
        }
        if (req.signal?.aborted || (error instanceof Error && error.message.startsWith('WORKER_LEASE_LOST'))) {
          throw new ModelError({ code: 'fatal', retryable: false, safeMessage: '请求已被取消', httpCallsMade, cause: error });
        }
        if (timeoutKind === 'ttfb' || timeoutKind === 'idle' || timeoutKind === 'total') {
          const label = timeoutKind === 'ttfb' ? '首字响应超时' : timeoutKind === 'idle' ? '流式响应中断超时' : '单次调用总时长超时';
          throw new ModelError({
            code: 'timeout',
            retryable: true,
            safeMessage: `模型调用${label}，可重试或自动拆小页组`,
            httpCallsMade,
            cause: error
          });
        }
        throw new ModelError({
          code: 'server_busy',
          retryable: true,
          safeMessage: '连接模型接口时发生网络波动，将自动重试',
          httpCallsMade,
          cause: error
        });
      } finally {
        clearTimeout(ttfbTimer);
        clearTimeout(totalTimer);
        req.signal?.removeEventListener('abort', onExternalAbort);
      }
    };

    const runOnce = async (userPrompt: string): Promise<ParsedProtocolResult> => {
      while (true) {
        const attempt = await executeAttempt(userPrompt);
        if (attempt.kind === 'ok') {
          return attempt.value;
        }
      }
    };

    const assertNotTruncated = (pass: ParsedProtocolResult) => {
      if (pass.finishReason && TRUNCATION_REASONS.has(pass.finishReason)) {
        throw new ModelError({
          code: 'context_too_large',
          retryable: false,
          safeMessage: '模型输出因达到单次长度上限被截断，需自动拆小页组后重读',
          httpCallsMade
        });
      }
      if (
        pass.finishReason === 'SAFETY'
        || pass.finishReason === 'RECITATION'
        || pass.finishReason === 'content_filter'
        || pass.finishReason === 'refusal'
        || pass.finishReason === 'PROHIBITED_CONTENT'
        || pass.finishReason === 'BLOCKLIST'
        || pass.finishReason === 'SPII'
      ) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: false,
          safeMessage: `模型响应因安全策略终止（${pass.finishReason}）`,
          httpCallsMade
        });
      }
      if (pass.sawTerminalEvent === false) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: true,
          safeMessage: '模型输出未收到正常结束信号，请重试',
          httpCallsMade
        });
      }
      if (
        this.config.protocol === 'openai_responses'
        && pass.finishReason
        && pass.finishReason !== 'stop'
        && pass.finishReason !== 'completed'
      ) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: true,
          safeMessage: `模型响应未正常完成（${pass.finishReason}），请重试`,
          httpCallsMade
        });
      }
    };

    const firstPass = await runOnce(req.userPrompt);
    assertNotTruncated(firstPass);

    try {
      const data = parseStructuredJson(firstPass.text, req.schema);
      return {
        data,
        modelId,
        latencyMs: Date.now() - startAt,
        httpCallsMade,
        usage: { inputTokens: firstPass.inputTokens, outputTokens: firstPass.outputTokens }
      };
    } catch (parseErr) {
      const errMsg = parseErr instanceof Error ? parseErr.message.slice(0, 160) : 'JSON 格式不符合约定';
      const repairPrompt = `${req.userPrompt}\n\n[格式修正提示] 上一次输出未能通过结构化校验（${errMsg}）。请严格只输出一个完整合法的 JSON 对象，不要夹带 Markdown、思考标签或注释。`;
      const secondPass = await runOnce(repairPrompt);
      assertNotTruncated(secondPass);
      try {
        const data = parseStructuredJson(secondPass.text, req.schema);
        return {
          data,
          modelId,
          latencyMs: Date.now() - startAt,
          httpCallsMade,
          usage: {
            inputTokens: secondPass.inputTokens ?? firstPass.inputTokens,
            outputTokens: secondPass.outputTokens ?? firstPass.outputTokens
          }
        };
      } catch (secondErr) {
        throw new ModelError({
          code: 'invalid_output',
          retryable: false,
          safeMessage: '模型连续两次未返回符合结构的 JSON 数据',
          httpCallsMade,
          cause: secondErr
        });
      }
    }
  }

  async streamChat(req: ChatStreamRequest): Promise<ChatStreamResponse> {
    const startAt = Date.now();
    const modelId = req.modelOverride?.trim() || this.config.model;
    const totalImagesCount = req.messages.reduce((sum, turn) => sum + (turn.images?.length ?? 0), 0);
    if (totalImagesCount > 0 && isKnownTextOnlyModel(modelId)) {
      throw new ModelError({
        code: 'fatal',
        retryable: false,
        httpCallsMade: 0,
        safeMessage: TEXT_ONLY_MODEL_PREFLIGHT_SAFE_MESSAGE
      });
    }

    const encodedTurns: Array<{
      role: ChatTurnMessage['role'];
      content: string;
      encodedImages: Array<{ mimeType: string; base64: string }>;
    }> = [];
    for (const turn of req.messages) {
      const encodedImages = await encodeImagesBase64(turn.images);
      encodedTurns.push({
        role: turn.role,
        content: turn.content,
        encodedImages
      });
    }

    const capabilities = resolveProviderCapabilities(this.config.protocol, this.config.baseUrl, modelId);
    const requestedMaxOutputTokens = req.maxOutputTokens ?? 4_096;
    let httpCallsMade = 0;
    let hasDegradedParams = false;
    let activeDegradation: PayloadDegradationOptions = {};

    const executeAttempt = async (): Promise<
      { kind: 'ok'; value: ParsedProtocolResult; deferredNonStreamDelta: string | null } | { kind: 'retry_degraded' }
    > => {
      const controller = new AbortController();
      let timeoutKind: 'ttfb' | 'idle' | 'total' | null = null;

      const onExternalAbort = () => controller.abort();
      if (req.signal) {
        if (req.signal.aborted) {
          throw new ModelError({ code: 'fatal', retryable: false, safeMessage: '对话生成已停止', httpCallsMade });
        }
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const ttfbMs = req.timeouts?.ttfbMs ?? this.config.defaultTimeouts?.ttfbMs ?? DEFAULT_TTFB_MS;
      const idleMs = req.timeouts?.idleMs ?? this.config.defaultTimeouts?.idleMs ?? DEFAULT_IDLE_MS;
      const totalMs = req.timeouts?.totalMs ?? this.config.defaultTimeouts?.totalMs ?? DEFAULT_TOTAL_MS;

      const ttfbTimer = setTimeout(() => {
        timeoutKind = 'ttfb';
        controller.abort();
      }, ttfbMs);
      const totalTimer = setTimeout(() => {
        timeoutKind = 'total';
        controller.abort();
      }, totalMs);

      try {
        const endpoint = buildProtocolEndpoint(this.config, modelId);
        const { headers, body } = buildChatProtocolPayload({
          protocol: this.config.protocol,
          baseUrl: this.config.baseUrl,
          apiKey: this.config.apiKey,
          model: modelId,
          systemPrompt: req.systemPrompt,
          turns: encodedTurns,
          maxOutputTokens: requestedMaxOutputTokens,
          temperature: req.temperature ?? 0.3,
          capabilities,
          degradation: activeDegradation
        });
        const fetchInit: RequestInit = {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal
        };

        httpCallsMade += 1;
        const response = await this.fetchImpl(endpoint, fetchInit);
        clearTimeout(ttfbTimer);

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          if ((response.status === 400 || response.status === 422) && !isExplicitContextTooLargeError(errText) && !hasDegradedParams) {
            const decision = computeParameterDegradation({
              bodyText: errText,
              protocol: this.config.protocol,
              capabilities,
              currentDegradation: activeDegradation,
              hasImages: totalImagesCount > 0,
              requestedMaxOutputTokens,
              chatMode: true
            });
            if (decision?.kind === 'fatal_output_cap_too_small') {
              throw new ModelError({
                code: 'fatal',
                retryable: false,
                httpStatus: response.status,
                httpCallsMade,
                safeMessage: '当前模型允许的输出上限过小，无法完成回复'
              });
            }
            if (decision?.kind === 'degrade') {
              hasDegradedParams = true;
              activeDegradation = decision.next;
              return { kind: 'retry_degraded' };
            }
          }

          const classified = classifyHttpFailure(response.status, errText, response.headers);
          throw new ModelError({
            code: classified.code,
            retryable: classified.retryable,
            safeMessage: classified.safeMessage,
            httpCallsMade,
            ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
            ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {})
          });
        }

        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!response.body || contentType.includes('application/json')) {
          const jsonText = await response.text();
          const parsed = extractNonStreamingResponse(this.config.protocol, jsonText, response.headers);
          return { kind: 'ok', value: parsed, deferredNonStreamDelta: parsed.text };
        }

        const streamed = await consumeSseStream({
          protocol: this.config.protocol,
          body: response.body,
          idleMs,
          abortController: controller,
          onTimeout: (reason) => {
            timeoutKind = reason;
          },
          onProgress: (receivedBytes) => {
            req.onProgress?.({ receivedBytes, elapsedMs: Date.now() - startAt });
          },
          ...(req.onDelta ? { onDelta: req.onDelta } : {})
        });
        return { kind: 'ok', value: streamed, deferredNonStreamDelta: null };
      } catch (error) {
        if (error instanceof ModelError) {
          if (error.httpCallsMade === httpCallsMade) throw error;
          throw new ModelError({
            code: error.code,
            retryable: error.retryable,
            safeMessage: error.safeMessage,
            httpCallsMade,
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
            ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            cause: error
          });
        }
        if (req.signal?.aborted) {
          throw new ModelError({ code: 'fatal', retryable: false, safeMessage: '对话生成已停止', httpCallsMade, cause: error });
        }
        if (timeoutKind === 'ttfb' || timeoutKind === 'idle' || timeoutKind === 'total') {
          const label = timeoutKind === 'ttfb' ? '首字响应超时' : timeoutKind === 'idle' ? '流式响应中断超时' : '单次调用总时长超时';
          throw new ModelError({
            code: 'timeout',
            retryable: true,
            safeMessage: `模型调用${label}，请稍后重试`,
            httpCallsMade,
            cause: error
          });
        }
        throw new ModelError({
          code: 'server_busy',
          retryable: true,
          safeMessage: '连接模型接口时发生网络波动，请稍后重试',
          httpCallsMade,
          cause: error
        });
      } finally {
        clearTimeout(ttfbTimer);
        clearTimeout(totalTimer);
        req.signal?.removeEventListener('abort', onExternalAbort);
      }
    };

    let result: ParsedProtocolResult;
    let deferredNonStreamDelta: string | null;
    while (true) {
      const attempt = await executeAttempt();
      if (attempt.kind === 'ok') {
        result = attempt.value;
        deferredNonStreamDelta = attempt.deferredNonStreamDelta;
        break;
      }
    }

    if (result.finishReason && TRUNCATION_REASONS.has(result.finishReason)) {
      throw new ModelError({
        code: 'invalid_output',
        retryable: true,
        safeMessage: `模型回答因达到输出长度上限被截断（${result.finishReason}），请分段提问或重试`,
        httpCallsMade
      });
    }
    if (
      result.finishReason === 'SAFETY'
      || result.finishReason === 'RECITATION'
      || result.finishReason === 'content_filter'
      || result.finishReason === 'refusal'
      || result.finishReason === 'PROHIBITED_CONTENT'
      || result.finishReason === 'BLOCKLIST'
      || result.finishReason === 'SPII'
    ) {
      throw new ModelError({
        code: 'invalid_output',
        retryable: false,
        safeMessage: `模型响应因安全策略终止（${result.finishReason}）`,
        httpCallsMade
      });
    }
    if (!result.sawTerminalEvent) {
      throw new ModelError({
        code: 'server_busy',
        retryable: true,
        safeMessage: '模型流式回答未正常结束（连接提前中断），请重新发送尝试',
        httpCallsMade
      });
    }
    if (
      this.config.protocol === 'openai_responses'
      && result.finishReason
      && result.finishReason !== 'stop'
      && result.finishReason !== 'completed'
    ) {
      throw new ModelError({
        code: 'invalid_output',
        retryable: true,
        safeMessage: `模型响应未正常完成（${result.finishReason}），请重试`,
        httpCallsMade
      });
    }
    if (!result.text.trim()) {
      throw new ModelError({
        code: 'invalid_output',
        retryable: true,
        safeMessage: '模型返回了空内容，未产生有效回答，请重试',
        httpCallsMade
      });
    }
    if (deferredNonStreamDelta) {
      req.onDelta?.(deferredNonStreamDelta);
    }

    return {
      text: result.text,
      modelId,
      latencyMs: Date.now() - startAt,
      httpCallsMade,
      usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens }
    };
  }

  async checkConnection(signal?: AbortSignal): Promise<ConnectionCheckResult> {
    const startAt = Date.now();
    const PingSchema = z.object({ ok: z.boolean() });
    try {
      const capabilities = resolveProviderCapabilities(this.config.protocol, this.config.baseUrl, this.config.model);
      const res = await this.generateStructured({
        purpose: 'review',
        systemPrompt: '你是一个连通性测试助手，请只返回 {"ok": true}。',
        userPrompt: '返回 {"ok": true}',
        schema: PingSchema,
        maxOutputTokens: clampMaxOutputTokens(2_048, capabilities),
        timeouts: { ttfbMs: 25_000, idleMs: 15_000, totalMs: 30_000 },
        ...(signal ? { signal } : {})
      });
      return {
        ok: res.data.ok,
        latencyMs: Date.now() - startAt,
        recipient: this.recipient,
        modelId: res.modelId,
        message: '模型接口连通且可正常返回结构化 JSON'
      };
    } catch (error) {
      const modelError = error instanceof ModelError ? error : null;
      return {
        ok: false,
        latencyMs: Date.now() - startAt,
        recipient: this.recipient,
        modelId: this.config.model,
        message: modelError?.safeMessage ?? '连接测试失败',
        ...(modelError ? { errorCode: modelError.code } : {})
      };
    }
  }
}
