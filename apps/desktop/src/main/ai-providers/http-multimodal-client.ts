import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { extname } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  resolveAiDataRecipient,
  resolveDefaultApiBaseUrl,
  resolveEffectiveModelId,
  type AiApiProvider,
  type AiConnectionTestResult,
  type ExtendedAiPreferences
} from '../../../../../packages/contracts/src/ai-connection.js';
import { CodexTurnFailure } from '../codex-turn-failure.js';
import { toCodexOutputSchema } from '../structured-output-schema.js';
import type { ModelTokenLimits } from '../ai-request-budget.js';
import { restoreAssessmentSystemBraces } from './assessment-draft-json.js';

export interface HttpJsonRequest {
  url: string;
  method: 'POST' | 'GET';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  proxyUrl?: string | null | undefined;
}

export interface HttpJsonResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
}

export type JsonHttpTransport = (request: HttpJsonRequest) => Promise<HttpJsonResponse>;

export interface DirectApiTurnInput {
  prompt: string;
  imagePaths?: readonly string[] | undefined;
  outputSchema: Record<string, unknown>;
  maxOutputTokens?: number | undefined;
  useNativeOutputSchema?: boolean | undefined;
  reviewResponseSchema?: Record<string, unknown> | undefined;
  aiPreferences: ExtendedAiPreferences;
  apiKey: string;
  allowWebSearch?: boolean | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  beforeDispatch?: (() => void) | undefined;
  resolveSystemProxy?: ((targetUrl: string) => Promise<string | null>) | undefined;
  transport?: JsonHttpTransport | undefined;
}

export interface DirectApiTurnResult {
  threadId: string;
  turnId: string;
  rawOutput: string;
  parsedOutput: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

interface EncodedImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64: string;
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function detectImageMimeType(bytes: Buffer, filePath: string): EncodedImage['mimeType'] {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function encodeImages(imagePaths: readonly string[] | undefined): EncodedImage[] {
  if (!imagePaths || imagePaths.length === 0) return [];
  return imagePaths.map((imgPath) => {
    if (!existsSync(imgPath)) {
      throw new CodexTurnFailure({ code: 'CODEX_TURN_FAILED', serviceCode: 'missing_local_image' });
    }
    const bytes = readFileSync(imgPath);
    return {
      mimeType: detectImageMimeType(bytes, imgPath),
      base64: bytes.toString('base64')
    };
  });
}

function parsePacProxyString(pacResult: string | null | undefined): string | null {
  if (!pacResult) return null;
  const parts = pacResult
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (/^DIRECT$/iu.test(part)) return null;
    const proxyMatch = /^(?:PROXY|HTTP)\s+([^\s;]+)$/iu.exec(part);
    if (proxyMatch?.[1]) {
      const hostPort = proxyMatch[1];
      return /^https?:\/\//iu.test(hostPort) ? hostPort : `http://${hostPort}`;
    }
    const httpsMatch = /^HTTPS\s+([^\s;]+)$/iu.exec(part);
    if (httpsMatch?.[1]) {
      const hostPort = httpsMatch[1];
      return /^https?:\/\//iu.test(hostPort) ? hostPort : `https://${hostPort}`;
    }
  }
  return null;
}

function matchesNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  const lowerHost = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(lowerHost)) return true;
  if (!noProxyRaw) return false;
  const rules = noProxyRaw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of rules) {
    if (rule === '*') return true;
    const cleanRule = rule.replace(/:\d+$/u, '');
    if (lowerHost === cleanRule) return true;
    const suffix = cleanRule.startsWith('.') ? cleanRule : `.${cleanRule}`;
    if (lowerHost.endsWith(suffix)) return true;
  }
  return false;
}

export async function resolveEffectiveProxyUrl(
  targetUrl: string,
  resolveSystemProxy?: (url: string) => Promise<string | null>,
  sourceEnv: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return null;
  }
  if (LOOPBACK_HOSTS.has(parsedTarget.hostname.toLowerCase())) {
    return null;
  }
  if (resolveSystemProxy) {
    try {
      const pac = await resolveSystemProxy(targetUrl);
      const fromPac = parsePacProxyString(pac);
      if (fromPac) return fromPac;
    } catch {
      // 系统代理解析失败时继续检查环境变量代理
    }
  }
  if (matchesNoProxy(parsedTarget.hostname, sourceEnv.NO_PROXY ?? sourceEnv.no_proxy)) {
    return null;
  }
  const envCandidate =
    parsedTarget.protocol === 'https:'
      ? sourceEnv.HTTPS_PROXY ??
        sourceEnv.https_proxy ??
        sourceEnv.HTTP_PROXY ??
        sourceEnv.http_proxy ??
        sourceEnv.ALL_PROXY ??
        sourceEnv.all_proxy
      : sourceEnv.HTTP_PROXY ?? sourceEnv.http_proxy ?? sourceEnv.ALL_PROXY ?? sourceEnv.all_proxy;

  if (!envCandidate || !/^https?:\/\//iu.test(envCandidate.trim())) {
    return null;
  }
  return envCandidate.trim();
}

function assertAllowedEndpointUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CodexTurnFailure({ code: 'CODEX_TURN_FAILED', serviceCode: 'invalid_endpoint_url' });
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new CodexTurnFailure({ code: 'CODEX_TURN_FAILED', serviceCode: 'insecure_endpoint_url' });
  }
  return parsed;
}

export const defaultNodeHttpTransport: JsonHttpTransport = (request) =>
  new Promise<HttpJsonResponse>((resolve, reject) => {
    const target = assertAllowedEndpointUrl(request.url);
    if (request.signal?.aborted) {
      const reason = request.signal.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
      return;
    }

    const agent =
      target.protocol === 'https:' && request.proxyUrl ? new HttpsProxyAgent(request.proxyUrl) : undefined;
    const lib = target.protocol === 'https:' ? https : http;
    const bodyBuffer = request.body !== undefined ? Buffer.from(request.body, 'utf8') : undefined;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...request.headers,
      ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.byteLength) } : {})
    };

    let settled = false;
    const req = lib.request(
      target,
      {
        method: request.method,
        headers,
        ...(agent ? { agent } : {})
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            settled = true;
            cleanup();
            req.destroy();
            reject(new CodexTurnFailure({ code: 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED' }));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8')
          });
        });

        res.on('error', () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new CodexTurnFailure({ code: 'CODEX_CONNECTION_FAILED' }));
        });
      }
    );

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(new Error('CODEX_TURN_TIMEOUT'));
    }, request.timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      const reason = request.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    };

    request.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CodexTurnFailure({ code: 'CODEX_CONNECTION_FAILED' }));
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });

/** 从可能包含 Markdown 代码围栏或前后说明文字的文本中严格提取首个完整 JSON 对象。 */
export function extractStrictJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('CODEX_STRUCTURED_OUTPUT_MISSING');
  }

  const parseCandidate = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return isJsonRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = parseCandidate(trimmed);
  if (direct) return direct;

  const fencedMatch = /```(?:json)?\s*([\s\S]*?)\s*```/iu.exec(trimmed);
  if (fencedMatch?.[1]) {
    const fencedParsed = parseCandidate(fencedMatch[1].trim());
    if (fencedParsed) return fencedParsed;
  }

  const firstBrace = trimmed.indexOf('{');
  if (firstBrace >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let idx = firstBrace; idx < trimmed.length; idx += 1) {
      const ch = trimmed[idx]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const balanced = parseCandidate(trimmed.slice(firstBrace, idx + 1));
          if (balanced) return balanced;
          break;
        }
      }
    }
  }

  throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
}

function classifyHttpError(
  status: number,
  bodyText: string,
  threadId: string,
  turnId: string,
  compatibleGateway = false
): CodexTurnFailure {
  const snippet = bodyText.slice(0, 2_000);
  if (status === 401 || status === 403 || /invalid[_\s-]*api[_\s-]*key|unauthenticated|authentication[_\s-]*error|API_KEY_INVALID/iu.test(snippet)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_TURN_FAILED',
      serviceCode: 'authentication_error',
      httpStatus: status === 403 ? 403 : 401
    });
  }
  if (/context[_\s-]*length|context[_\s-]*window|prompt\s+is\s+too\s+long|maximum\s+context\s+length|input\s+is\s+too\s+long/iu.test(snippet)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_CONTEXT_WINDOW_EXCEEDED',
      serviceCode: 'context_window_exceeded',
      httpStatus: status
    });
  }
  if (
    status === 429 &&
    /insufficient[_\s-]*quota|billing|credit[_\s-]*balance|exceeded\s+your\s+current\s+quota|arrears/iu.test(snippet)
  ) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_QUOTA_EXHAUSTED',
      serviceCode: 'quota_exceeded',
      httpStatus: 429
    });
  }
  if (status === 429 || /rate[_\s-]*limit|RESOURCE_EXHAUSTED|too[_\s-]*many[_\s-]*requests/iu.test(snippet)) {
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_RATE_LIMITED',
      serviceCode: 'rate_limit_exceeded',
      httpStatus: 429
    });
  }
  if (status === 502 || status === 503 || status === 504 || status === 529 || /overloaded|at\s+capacity|service\s+unavailable/iu.test(snippet)) {
    let queueTimedOut = false;
    if (status === 503 && compatibleGateway) {
      try {
        const envelope: unknown = JSON.parse(bodyText);
        queueTimedOut = isJsonRecord(envelope) && isJsonRecord(envelope.error) && envelope.error.type === 'gateway_queue_timeout';
      } catch { /* 没有网关明确的排队回执，保留普通繁忙分类。 */ }
    }
    return new CodexTurnFailure({
      threadId,
      turnId,
      code: 'CODEX_MODEL_BUSY',
      serviceCode: queueTimedOut ? 'gateway_queue_timeout' : 'server_overloaded',
      httpStatus: status || 503
    });
  }
  return new CodexTurnFailure({
    threadId,
    turnId,
    code: 'CODEX_TURN_FAILED',
    httpStatus: status
  });
}

function buildSchemaSystemInstruction(schema: Record<string, unknown>): string {
  return [
    '你是一个严谨的结构化医学资料分析引擎。',
    '请仅输出一个严格符合下方 JSON Schema 的合法 JSON 对象，严禁输出 Markdown 代码块以外的任何寒暄、前缀或额外文字；所有必填字段均不可缺失：',
    JSON.stringify(schema)
  ].join('\n');
}

const GEMINI_SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'maxItems',
  'minItems',
  'properties',
  'required',
  'anyOf'
]);
const GEMINI_SUPPORTED_FORMATS = new Set(['enum', 'date-time']);

/** 将标准 JSON Schema 清洗为 Gemini v1beta OpenAPI responseSchema 子集。 */
export function sanitizeGeminiResponseSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const visit = (node: unknown, depth: number): unknown => {
    if (depth > 18) return { type: 'OBJECT' };
    if (Array.isArray(node)) return node.map((item) => visit(item, depth + 1));
    if (!isJsonRecord(node)) return node;

    if ('const' in node) {
      const val = node.const;
      if (typeof val === 'string' && val.length > 0) {
        return { type: 'STRING', enum: [val] };
      }
      if (typeof val === 'number') {
        return { type: Number.isInteger(val) ? 'INTEGER' : 'NUMBER' };
      }
      if (typeof val === 'boolean') {
        return { type: 'BOOLEAN' };
      }
    }

    const out: Record<string, unknown> = {};
    let nullable = node.nullable === true;

    if (Array.isArray(node.type)) {
      const nonNull = node.type.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (node.type.includes('null')) nullable = true;
      if (nonNull.length === 1) {
        out.type = nonNull[0]!.toUpperCase();
      } else if (nonNull.length > 1) {
        return {
          anyOf: nonNull.map((t) => ({ type: t.toUpperCase() })),
          ...(nullable ? { nullable: true } : {})
        };
      }
    } else if (typeof node.type === 'string') {
      if (node.type === 'null') {
        return { type: 'STRING', nullable: true };
      }
      out.type = node.type.toUpperCase();
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'const') continue;
      const mappedKey = key === 'oneOf' ? 'anyOf' : key;
      if (!GEMINI_SUPPORTED_SCHEMA_KEYS.has(mappedKey)) continue;
      if (mappedKey === 'format') {
        if (typeof value === 'string' && GEMINI_SUPPORTED_FORMATS.has(value)) {
          out.format = value;
        }
        continue;
      }
      if (mappedKey === 'enum' && Array.isArray(value)) {
        const filtered = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
        if (value.includes(null)) nullable = true;
        if (filtered.length > 0) {
          out.type = 'STRING';
          out.enum = filtered;
        }
        continue;
      }
      if (mappedKey === 'properties' && isJsonRecord(value)) {
        const cleanProps: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value)) {
          cleanProps[propName] = visit(propSchema, depth + 1);
        }
        out.properties = cleanProps;
        if (!out.type) out.type = 'OBJECT';
        continue;
      }
      if (mappedKey === 'required' && Array.isArray(value)) {
        const validProps = isJsonRecord(node.properties) ? new Set(Object.keys(node.properties)) : null;
        const reqList = value.filter(
          (item): item is string => typeof item === 'string' && (!validProps || validProps.has(item))
        );
        if (reqList.length > 0) out.required = reqList;
        continue;
      }
      if (mappedKey === 'anyOf' && Array.isArray(value)) {
        const branches = value.filter((b) => !(isJsonRecord(b) && b.type === 'null'));
        if (branches.length < value.length) nullable = true;
        if (branches.length === 1) {
          const single = visit(branches[0], depth + 1);
          if (isJsonRecord(single)) {
            return nullable ? { ...single, nullable: true } : single;
          }
        } else if (branches.length > 1) {
          out.anyOf = branches.map((b) => visit(b, depth + 1));
        }
        continue;
      }
      out[mappedKey] = visit(value, depth + 1);
    }

    if (nullable) {
      out.nullable = true;
    }
    return out;
  };

  const cleaned = visit(schema, 0);
  return isJsonRecord(cleaned) ? cleaned : { type: 'OBJECT' };
}

function normalizeOpenAiEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

function normalizeGeminiEndpoint(baseUrl: string, modelId: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (!/\/v1(?:beta)?$/iu.test(trimmed) && trimmed === 'https://generativelanguage.googleapis.com') {
    trimmed = `${trimmed}/v1beta`;
  }
  const cleanModel = modelId.trim().replace(/^models\//iu, '');
  return `${trimmed}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

function normalizeAnthropicEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.endsWith('/messages')) return trimmed;
  if (trimmed === 'https://api.anthropic.com') return `${trimmed}/v1/messages`;
  return `${trimmed}/messages`;
}

export async function readDirectApiModelLimits(options: Pick<DirectApiTurnInput,
  'aiPreferences' | 'apiKey' | 'resolveSystemProxy' | 'transport'>): Promise<ModelTokenLimits> {
  const { aiPreferences, apiKey } = options;
  const provider = aiPreferences.apiProvider ?? 'openai';
  const base = aiPreferences.apiBaseUrl?.trim() || resolveDefaultApiBaseUrl(provider, aiPreferences.apiPresetId);
  const modelId = resolveEffectiveModelId(aiPreferences);
  if (!base || !apiKey.trim()) return {};
  try {
    const url = provider === 'gemini' ? normalizeGeminiEndpoint(base, modelId).replace(/:generateContent$/u, '')
      : provider === 'anthropic' ? normalizeAnthropicEndpoint(base).replace(/\/messages$/u, `/models/${encodeURIComponent(modelId)}`)
        : normalizeOpenAiEndpoint(base).replace(/\/chat\/completions$/u, '/models');
    assertAllowedEndpointUrl(url);
    const headers: Record<string, string> = provider === 'gemini' ? { 'x-goog-api-key': apiKey }
      : provider === 'anthropic' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : { Authorization: `Bearer ${apiKey}` };
    const response = await (options.transport ?? defaultNodeHttpTransport)({ url, method: 'GET', headers,
      timeoutMs: 3500, proxyUrl: await resolveEffectiveProxyUrl(url, options.resolveSystemProxy) });
    if (response.status < 200 || response.status >= 300) return {};
    const payload: unknown = JSON.parse(response.bodyText);
    if (!isJsonRecord(payload)) return {};
    const model = provider === 'gemini'
      ? (payload.name === `models/${modelId.replace(/^models\//iu, '')}` || payload.baseModelId === modelId ? payload : null)
      : provider === 'anthropic' ? payload
        : (Array.isArray(payload.data) ? payload.data.find((item: unknown) => isJsonRecord(item) && item.id === modelId) : null);
    if (!isJsonRecord(model)) return {};
    const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
    const contextWindow = tokenCount(model.context_window) ?? tokenCount(model.max_model_len);
    const maxInputTokens = tokenCount(provider === 'gemini' ? model.inputTokenLimit : model.max_input_tokens);
    const maxOutputTokens = tokenCount(provider === 'gemini' ? model.outputTokenLimit
      : provider === 'anthropic' ? model.max_tokens : model.max_output_tokens);
    return { ...(contextWindow ? { contextWindow } : {}), ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}) };
  } catch {
    // 兼容网关可能没有模型目录，继续使用本地预算与容量错误恢复。
    return {};
  }
}

function extractOpenAiMessageText(payload: Record<string, unknown>): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const firstChoice = choices[0];
  if (!isJsonRecord(firstChoice)) return '';
  if (firstChoice.finish_reason === 'length') {
    throw new CodexTurnFailure({ code: 'CODEX_OUTPUT_LIMIT_EXCEEDED' });
  }
  const message = firstChoice.message;
  if (!isJsonRecord(message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (isJsonRecord(part) && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function isSchemaOrFormatUnsupportedStatus400(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (/context[_\s-]*length|maximum\s+context|invalid[_\s-]*api[_\s-]*key|quota|insufficient/iu.test(bodyText)) {
    return false;
  }
  return true;
}

function canDowngradeJsonFormat(response: HttpJsonResponse, reviewSchema?: Record<string, unknown>): boolean {
  if (!isSchemaOrFormatUnsupportedStatus400(response.status, response.bodyText)) return false;
  if (!reviewSchema) return true;
  const { code, serviceCode } = classifyHttpError(response.status, response.bodyText, '', '').details;
  if (code !== 'CODEX_TURN_FAILED' || serviceCode) return false;
  // 新复核适配只在服务方明确拒绝输出格式时重发，其他 400/422 保留原失败。
  return /response[\s_-]*(?:json[\s_-]*)?(?:schema|format)|generation_config\.response|invalid[_\s-]*json[_\s-]*schema|output[_\s-]*schema|json[_\s-]*(?:schema|object)|模式不受支持|输出格式不受支持/iu.test(response.bodyText.slice(0, 2_000));
}

async function runOpenAiCompatibleTurn(params: {
  endpointUrl: string;
  apiKey: string;
  modelId: string;
  provider: AiApiProvider;
  prompt: string;
  images: EncodedImage[];
  outputSchema: Record<string, unknown>;
  maxOutputTokens?: number | undefined;
  useNativeOutputSchema?: boolean | undefined;
  reviewResponseSchema?: Record<string, unknown> | undefined;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  proxyUrl: string | null;
  transport: JsonHttpTransport;
  threadId: string;
  turnId: string;
}): Promise<DirectApiTurnResult> {
  const userContent =
    params.images.length > 0
      ? [
          { type: 'text', text: params.prompt },
          ...params.images.map((img) => ({
            type: 'image_url',
            image_url: {
              url: `data:${img.mimeType};base64,${img.base64}`,
              detail: 'high'
            }
          }))
        ]
      : params.prompt;

  // 兼容网关的原件初读可以省略可选字段，避免让模型逐条回传重复的填充 null。
  const strictSchema = params.reviewResponseSchema ?? (params.useNativeOutputSchema && params.provider === 'openai_compatible'
    ? params.outputSchema : toCodexOutputSchema(params.outputSchema));
  const schemaSystemInstruction = buildSchemaSystemInstruction(params.outputSchema);
  // 回环网关上的这个模型用已验收的结构化生成参数，格式降级时也沿用。
  const generationOptions = params.provider === 'openai_compatible'
    && params.modelId === 'Qwen3.6-35B-A3B-oQ6-fp16-mtp'
    && LOOPBACK_HOSTS.has(new URL(params.endpointUrl).hostname.toLowerCase())
    ? { chat_template_kwargs: { enable_thinking: false }, temperature: 0.1 }
    : {};

  const attempts: Array<{
    mode: 'json_schema' | 'json_object' | 'prompt_only';
    body: Record<string, unknown>;
  }> = [
    {
      mode: 'json_schema',
      body: {
        model: params.modelId,
        messages: [
          { role: 'system', content: '请严格按照给定的 JSON Schema 返回结构化结果，精炼准确，不要输出无关铺陈。' },
          { role: 'user', content: userContent }
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'health_structured_output',
            strict: true,
            schema: strictSchema
          }
        }
      }
    },
    {
      mode: 'json_object',
      body: {
        model: params.modelId,
        messages: [
          { role: 'system', content: schemaSystemInstruction },
          { role: 'user', content: userContent }
        ],
        response_format: { type: 'json_object' }
      }
    },
    {
      mode: 'prompt_only',
      body: {
        model: params.modelId,
        messages: [
          { role: 'system', content: schemaSystemInstruction },
          { role: 'user', content: userContent }
        ]
      }
    }
  ];

  let lastResponse: HttpJsonResponse | null = null;
  for (let idx = 0; idx < attempts.length; idx += 1) {
    const attempt = attempts[idx]!;
    const response = await params.transport({
      url: params.endpointUrl,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ...attempt.body, ...(params.maxOutputTokens === undefined ? {} :
        params.provider === 'openai' ? { max_completion_tokens: params.maxOutputTokens } : { max_tokens: params.maxOutputTokens }),
        ...generationOptions }),
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      proxyUrl: params.proxyUrl
    });
    lastResponse = response;

    if (response.status >= 200 && response.status < 300) {
      let envelope: Record<string, unknown>;
      try {
        const parsed = JSON.parse(response.bodyText) as unknown;
        if (!isJsonRecord(parsed)) throw new Error('INVALID_ENVELOPE');
        envelope = parsed;
      } catch {
        throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
      }
      const messageText = extractOpenAiMessageText(envelope);
      let parsedOutput: Record<string, unknown>;
      try {
        parsedOutput = extractStrictJsonObject(messageText);
      } catch (error) {
        const choices = envelope.choices;
        const requestIsAssessment = params.provider === 'openai_compatible' && params.images.length === 0
          && /^ASSESSMENT_REQUEST=/mu.test(params.prompt) && /^MEMBER_EVIDENCE_PACKAGE=/mu.test(params.prompt);
        if (!requestIsAssessment || !Array.isArray(choices) || choices.length !== 1 || !isJsonRecord(choices[0])
          || choices[0].finish_reason !== 'stop' || !isJsonRecord(choices[0].message)
          || typeof choices[0].message.content !== 'string') throw error;
        const restored = restoreAssessmentSystemBraces(messageText);
        if (!restored) throw new CodexTurnFailure({ code: 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID',
          threadId: params.threadId, turnId: params.turnId, httpStatus: response.status });
        parsedOutput = restored;
      }
      const usage = isJsonRecord(envelope.usage) ? envelope.usage : null;
      const inputTokens =
        typeof usage?.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)
          ? usage.prompt_tokens
          : null;
      const outputTokens =
        typeof usage?.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
          ? usage.completion_tokens
          : null;
      const promptDetails = isJsonRecord(usage?.prompt_tokens_details) ? usage.prompt_tokens_details : null;
      const cachedInputTokens =
        typeof promptDetails?.cached_tokens === 'number' && Number.isFinite(promptDetails.cached_tokens)
          ? promptDetails.cached_tokens
          : inputTokens !== null && outputTokens !== null
            ? 0
            : null;

      return {
        threadId: params.threadId,
        turnId: params.turnId,
        rawOutput: JSON.stringify(parsedOutput),
        parsedOutput,
        inputTokens,
        outputTokens,
        cachedInputTokens
      };
    }

    const canFallback = idx < attempts.length - 1 && canDowngradeJsonFormat(response, params.reviewResponseSchema);
    if (!canFallback) {
      throw classifyHttpError(response.status, response.bodyText, params.threadId, params.turnId,
        params.provider === 'openai_compatible');
    }
  }

  throw classifyHttpError(
    lastResponse?.status ?? 500,
    lastResponse?.bodyText ?? '',
    params.threadId,
    params.turnId
  );
}

async function runGeminiNativeTurn(params: {
  endpointUrl: string;
  apiKey: string;
  prompt: string;
  images: EncodedImage[];
  outputSchema: Record<string, unknown>;
  reviewResponseSchema?: Record<string, unknown> | undefined;
  maxOutputTokens?: number | undefined;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  proxyUrl: string | null;
  transport: JsonHttpTransport;
  threadId: string;
  turnId: string;
}): Promise<DirectApiTurnResult> {
  const schemaPromptSuffix = `\n\n【结构化 JSON 输出要求】\n请严格按照以下 JSON Schema 输出单个合法 JSON 对象：\n${JSON.stringify(params.outputSchema)}`;
  const imageParts = params.images.map((img) => ({
    inlineData: {
      mimeType: img.mimeType,
      data: img.base64
    }
  }));

  const generationConfigs: Array<Record<string, unknown>> = [
    {
      responseMimeType: 'application/json',
      ...(params.reviewResponseSchema ? { responseJsonSchema: params.reviewResponseSchema }
        : { responseSchema: sanitizeGeminiResponseSchema(params.outputSchema) })
    },
    {
      responseMimeType: 'application/json'
    }
  ];

  let lastResponse: HttpJsonResponse | null = null;
  for (let idx = 0; idx < generationConfigs.length; idx += 1) {
    const prompt = params.reviewResponseSchema && idx === 0 ? params.prompt : params.prompt + schemaPromptSuffix;
    const response = await params.transport({
      url: params.endpointUrl,
      method: 'POST',
      headers: {
        'x-goog-api-key': params.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }, ...imageParts] }],
        generationConfig: { ...generationConfigs[idx], ...(params.maxOutputTokens === undefined ? {} : { maxOutputTokens: params.maxOutputTokens }) }
      }),
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      proxyUrl: params.proxyUrl
    });
    lastResponse = response;

    if (response.status >= 200 && response.status < 300) {
      let envelope: Record<string, unknown>;
      try {
        const parsed = JSON.parse(response.bodyText) as unknown;
        if (!isJsonRecord(parsed)) throw new Error('INVALID_ENVELOPE');
        envelope = parsed;
      } catch {
        throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
      }
      const candidates = Array.isArray(envelope.candidates) ? envelope.candidates : [];
      const first = candidates[0];
      if (!isJsonRecord(first)) {
        throw new Error('CODEX_STRUCTURED_OUTPUT_MISSING');
      }
      if (first.finishReason === 'MAX_TOKENS') {
        throw new CodexTurnFailure({
          threadId: params.threadId,
          turnId: params.turnId,
          code: 'CODEX_OUTPUT_LIMIT_EXCEEDED'
        });
      }
      const content = isJsonRecord(first.content) ? first.content : null;
      const resParts = Array.isArray(content?.parts) ? content.parts : [];
      const combinedText = resParts
        .map((part) => (isJsonRecord(part) && typeof part.text === 'string' ? part.text : ''))
        .join('');
      const parsedOutput = extractStrictJsonObject(combinedText);
      const usage = isJsonRecord(envelope.usageMetadata) ? envelope.usageMetadata : null;
      const inputTokens =
        typeof usage?.promptTokenCount === 'number' && Number.isFinite(usage.promptTokenCount)
          ? usage.promptTokenCount
          : null;
      const outputTokens =
        typeof usage?.candidatesTokenCount === 'number' && Number.isFinite(usage.candidatesTokenCount)
          ? usage.candidatesTokenCount
          : null;
      const cachedInputTokens =
        typeof usage?.cachedContentTokenCount === 'number' && Number.isFinite(usage.cachedContentTokenCount)
          ? usage.cachedContentTokenCount
          : inputTokens !== null && outputTokens !== null
            ? 0
            : null;

      return {
        threadId: params.threadId,
        turnId: params.turnId,
        rawOutput: JSON.stringify(parsedOutput),
        parsedOutput,
        inputTokens,
        outputTokens,
        cachedInputTokens
      };
    }

    const canFallback = idx === 0 && canDowngradeJsonFormat(response, params.reviewResponseSchema);
    if (!canFallback) {
      throw classifyHttpError(response.status, response.bodyText, params.threadId, params.turnId);
    }
  }

  throw classifyHttpError(
    lastResponse?.status ?? 500,
    lastResponse?.bodyText ?? '',
    params.threadId,
    params.turnId
  );
}

async function runAnthropicNativeTurn(params: {
  endpointUrl: string;
  apiKey: string;
  modelId: string;
  prompt: string;
  images: EncodedImage[];
  outputSchema: Record<string, unknown>;
  maxOutputTokens?: number | undefined;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  proxyUrl: string | null;
  transport: JsonHttpTransport;
  threadId: string;
  turnId: string;
}): Promise<DirectApiTurnResult> {
  const userBlocks: Array<Record<string, unknown>> = [
    ...params.images.map((img) => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data: img.base64
      }
    })),
    { type: 'text', text: params.prompt }
  ];

  const inputSchema: Record<string, unknown> = {
    ...params.outputSchema,
    type: 'object'
  };
  delete inputSchema.$schema;

  const attempts: Array<Record<string, unknown>> = [
    {
      model: params.modelId,
      max_tokens: params.maxOutputTokens ?? 16_384,
      system: '请通过 record_structured_output 工具严格提交符合 JSON Schema 的结构化结果，内容精炼准确。',
      messages: [{ role: 'user', content: userBlocks }],
      tools: [
        {
          name: 'record_structured_output',
          description: '提交符合 Schema 约束的结构化 JSON 结果',
          input_schema: inputSchema
        }
      ],
      tool_choice: { type: 'tool', name: 'record_structured_output' }
    },
    {
      model: params.modelId,
      max_tokens: params.maxOutputTokens ?? 8_192,
      system: buildSchemaSystemInstruction(params.outputSchema),
      messages: [{ role: 'user', content: userBlocks }]
    }
  ];

  let lastResponse: HttpJsonResponse | null = null;
  for (let idx = 0; idx < attempts.length; idx += 1) {
    const response = await params.transport({
      url: params.endpointUrl,
      method: 'POST',
      headers: {
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(attempts[idx]),
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      proxyUrl: params.proxyUrl
    });
    lastResponse = response;

    if (response.status >= 200 && response.status < 300) {
      let envelope: Record<string, unknown>;
      try {
        const parsed = JSON.parse(response.bodyText) as unknown;
        if (!isJsonRecord(parsed)) throw new Error('INVALID_ENVELOPE');
        envelope = parsed;
      } catch {
        throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
      }
      if (envelope.stop_reason === 'max_tokens') {
        throw new CodexTurnFailure({
          threadId: params.threadId,
          turnId: params.turnId,
          code: 'CODEX_OUTPUT_LIMIT_EXCEEDED'
        });
      }
      const blocks = Array.isArray(envelope.content) ? envelope.content : [];
      const toolBlock = blocks.find(
        (b): b is { type: 'tool_use'; input: Record<string, unknown> } =>
          isJsonRecord(b) && b.type === 'tool_use' && isJsonRecord(b.input)
      );
      const parsedOutput = toolBlock
        ? toolBlock.input
        : extractStrictJsonObject(
            blocks
              .map((b) => (isJsonRecord(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
              .join('')
          );

      const usage = isJsonRecord(envelope.usage) ? envelope.usage : null;
      const inputTokens =
        typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
          ? usage.input_tokens
          : null;
      const outputTokens =
        typeof usage?.output_tokens === 'number' && Number.isFinite(usage.output_tokens)
          ? usage.output_tokens
          : null;
      const cachedInputTokens =
        typeof usage?.cache_read_input_tokens === 'number' && Number.isFinite(usage.cache_read_input_tokens)
          ? usage.cache_read_input_tokens
          : inputTokens !== null && outputTokens !== null
            ? 0
            : null;

      return {
        threadId: params.threadId,
        turnId: params.turnId,
        rawOutput: JSON.stringify(parsedOutput),
        parsedOutput,
        inputTokens,
        outputTokens,
        cachedInputTokens
      };
    }

    const canFallback = idx === 0 && isSchemaOrFormatUnsupportedStatus400(response.status, response.bodyText);
    if (!canFallback) {
      throw classifyHttpError(response.status, response.bodyText, params.threadId, params.turnId);
    }
  }

  throw classifyHttpError(
    lastResponse?.status ?? 500,
    lastResponse?.bodyText ?? '',
    params.threadId,
    params.turnId
  );
}

export async function runDirectMultimodalTurn(input: DirectApiTurnInput): Promise<DirectApiTurnResult> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    throw new CodexTurnFailure({
      code: 'CODEX_TURN_FAILED',
      serviceCode: 'authentication_error',
      httpStatus: 401
    });
  }

  const provider: AiApiProvider = input.aiPreferences.apiProvider ?? 'openai';
  const modelId = resolveEffectiveModelId(input.aiPreferences);
  const rawBaseUrl =
    input.aiPreferences.apiBaseUrl?.trim() ||
    resolveDefaultApiBaseUrl(provider, input.aiPreferences.apiPresetId);
  if (!rawBaseUrl) {
    throw new CodexTurnFailure({ code: 'CODEX_TURN_FAILED', serviceCode: 'missing_api_base_url' });
  }

  const threadId = `api-thread-${randomUUID()}`;
  const turnId = `api-turn-${randomUUID()}`;
  const timeoutMs = input.timeoutMs ?? 180_000;
  const send = input.transport ?? defaultNodeHttpTransport;
  const transport: JsonHttpTransport = (request) => {
    input.signal?.throwIfAborted();
    input.beforeDispatch?.();
    return send(request);
  };
  const images = encodeImages(input.imagePaths);

  const endpointUrl =
    provider === 'gemini'
      ? normalizeGeminiEndpoint(rawBaseUrl, modelId)
      : provider === 'anthropic'
        ? normalizeAnthropicEndpoint(rawBaseUrl)
        : normalizeOpenAiEndpoint(rawBaseUrl);

  assertAllowedEndpointUrl(endpointUrl);
  const proxyUrl = await resolveEffectiveProxyUrl(endpointUrl, input.resolveSystemProxy);

  if (provider === 'gemini') {
    return runGeminiNativeTurn({
      endpointUrl,
      apiKey,
      prompt: input.prompt,
      images,
      outputSchema: input.outputSchema,
      reviewResponseSchema: input.reviewResponseSchema,
      maxOutputTokens: input.maxOutputTokens,
      timeoutMs,
      signal: input.signal,
      proxyUrl,
      transport,
      threadId,
      turnId
    });
  }

  if (provider === 'anthropic') {
    return runAnthropicNativeTurn({
      endpointUrl,
      apiKey,
      modelId,
      prompt: input.prompt,
      images,
      outputSchema: input.outputSchema,
      maxOutputTokens: input.maxOutputTokens,
      timeoutMs,
      signal: input.signal,
      proxyUrl,
      transport,
      threadId,
      turnId
    });
  }

  return runOpenAiCompatibleTurn({
    endpointUrl,
    apiKey,
    modelId,
    provider,
    prompt: input.prompt,
    images,
    outputSchema: input.outputSchema,
    maxOutputTokens: input.maxOutputTokens,
    useNativeOutputSchema: input.useNativeOutputSchema,
    reviewResponseSchema: input.reviewResponseSchema,
    timeoutMs,
    signal: input.signal,
    proxyUrl,
    transport,
    threadId,
    turnId
  });
}

/** 面向普通用户的零隐私连通性探针，校验接口地址、密钥与模型名称是否可用。 */
export async function testDirectApiConnection(options: {
  preferences: ExtendedAiPreferences;
  apiKey: string;
  timeoutMs?: number | undefined;
  resolveSystemProxy?: ((targetUrl: string) => Promise<string | null>) | undefined;
  transport?: JsonHttpTransport | undefined;
}): Promise<AiConnectionTestResult> {
  const startedAt = Date.now();
  const recipient = resolveAiDataRecipient({
    ...options.preferences,
    connectionMode: 'direct_api'
  });
  const modelId = resolveEffectiveModelId(options.preferences);

  if (!options.apiKey.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      recipient,
      modelId,
      message: '请先填写 API 密钥后再测试连接。',
      errorCode: 'API_KEY_REQUIRED'
    };
  }

  try {
    const result = await runDirectMultimodalTurn({
      prompt: '连通性自检（不含任何个人资料）：请返回 {"status":"ok"}。',
      outputSchema: {
        type: 'object',
        properties: { status: { type: 'string' } },
        required: ['status'],
        additionalProperties: false
      },
      aiPreferences: { ...options.preferences, connectionMode: 'direct_api' },
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs ?? 25_000,
      resolveSystemProxy: options.resolveSystemProxy,
      transport: options.transport
    });

    const okField = isJsonRecord(result.parsedOutput) && typeof result.parsedOutput.status === 'string';
    return {
      ok: okField,
      latencyMs: Math.max(1, Date.now() - startedAt),
      recipient,
      modelId,
      message: okField
        ? `连接成功！已连通 ${recipient}（模型：${modelId}）。`
        : '接口已响应，但返回格式不完整，请确认所选模型支持对话生成。'
    };
  } catch (error) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (error instanceof CodexTurnFailure) {
      if (error.details.httpStatus === 401 || error.details.httpStatus === 403) {
        return {
          ok: false,
          latencyMs,
          recipient,
          modelId,
          message: '密钥验证未通过（401/403），请检查 API Key 是否复制完整且未过期。',
          errorCode: 'AUTH_INVALID'
        };
      }
      if (error.details.code === 'CODEX_QUOTA_EXHAUSTED') {
        return {
          ok: false,
          latencyMs,
          recipient,
          modelId,
          message: '该账户 API 余额或免费额度已用完，请充值或更换服务方。',
          errorCode: 'QUOTA_EXHAUSTED'
        };
      }
      if (error.details.code === 'CODEX_RATE_LIMITED') {
        return {
          ok: false,
          latencyMs,
          recipient,
          modelId,
          message: '接口暂时触发频率限制（429），密钥有效，请稍等片刻再试。',
          errorCode: 'RATE_LIMITED'
        };
      }
      if (error.details.code === 'CODEX_CONNECTION_FAILED') {
        return {
          ok: false,
          latencyMs,
          recipient,
          modelId,
          message: '无法连接服务器，请检查网络连接、接口地址或系统代理设置。',
          errorCode: 'NETWORK_ERROR'
        };
      }
      return {
        ok: false,
        latencyMs,
        recipient,
        modelId,
        message: `调用未成功（HTTP ${error.details.httpStatus ?? '错误'}），请核对模型名称「${modelId}」在该平台是否存在。`,
        errorCode: error.details.code
      };
    }
    const rawCode = error instanceof Error ? error.message : 'UNKNOWN_ERROR';
    return {
      ok: false,
      latencyMs,
      recipient,
      modelId,
      message:
        rawCode === 'CODEX_TURN_TIMEOUT'
          ? '连接响应超时，请检查网络或代理是否畅通。'
          : '连接测试未通过，请核对接口地址与模型名称。',
      errorCode: rawCode
    };
  }
}
