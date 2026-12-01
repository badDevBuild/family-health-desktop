import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import type { ProxyEnvOverrides } from '@codex';
import { resolveAntigravityCliModel, type AiPreferences } from '@contracts';
import {
  hasLocalCliAuthTrace,
  probeCliSubscriptionStatus,
  resolveCliExecutable,
  spawnCrossPlatformCli,
  type CliDiscoveryOptions
} from './ai-providers/cli-subscription-adapter.js';
import { HEALTH_MODEL_TURN_TIMEOUT_MS } from './ai-runtime-policy.js';
import {
  compactReviewMaterial,
  compactReviewMaterialV2,
  expandReviewMaterial,
  type PrefixReviewTransport,
  type ReviewTransport
} from './assessment-review-transport.js';
import { CodexTurnFailure } from './codex-turn-failure.js';
import {
  expandMemberEvidence,
  SHARED_MEMBER_EVIDENCE_TRANSPORT_VERSION,
  type CompactMemberEvidence
} from './member-evidence-transport.js';

export const DEFAULT_ANTIGRAVITY_EXECUTABLE = join(homedir(), '.local', 'bin', 'agy');
const SUPPORTED_STRING_FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 将 JSON Schema 适配为 Antigravity / Gemini function_declarations 兼容格式：
 * 1. 移除非标准 format；將 oneOf 转为 anyOf；
 * 2. 严禁在 enum 数组中包含 null（Gemini 会将 null 视为空字符串 enum 报错 400 INVALID_ARGUMENT）。
 */
export function toAntigravityOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const adapt = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map((item) => adapt(item));
    if (!isJsonRecord(node)) return node;

    const adapted: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(node)) {
      if (key === 'format' && typeof child === 'string' && !SUPPORTED_STRING_FORMATS.has(child)) continue;
      if (key === 'const') {
        if (typeof child === 'string' && child.length > 0) {
          adapted.type = 'string';
          adapted.enum = [child];
        } else if (typeof child === 'number') {
          adapted.type = Number.isInteger(child) ? 'integer' : 'number';
          adapted.minimum = child;
          adapted.maximum = child;
        } else if (typeof child === 'boolean') {
          adapted.type = 'boolean';
        }
        continue;
      }
      const targetKey = key === 'oneOf' ? 'anyOf' : key;
      adapted[targetKey] = adapt(child);
    }

    if (Array.isArray(adapted.enum) && adapted.enum.includes(null)) {
      const nonNullEnum = adapted.enum.filter((item) => item !== null && item !== '');
      const baseType = Array.isArray(adapted.type)
        ? adapted.type.filter((t) => t !== 'null')
        : adapted.type;
      const cleanBranch: Record<string, unknown> = {
        ...adapted,
        enum: nonNullEnum,
        type: Array.isArray(baseType) && baseType.length === 1 ? baseType[0] : baseType
      };
      return { anyOf: [cleanBranch, { type: 'null' }] };
    }

    return adapted;
  };
  const top = adapt(schema) as Record<string, unknown>;
  if (isJsonRecord(top.properties) && isJsonRecord(top.properties.resultsByTarget)) {
    const rbt = top.properties.resultsByTarget;
    if (isJsonRecord(rbt.properties)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(rbt.properties)) {
        const safeKey = propKey.replace(/:/g, '_COLON_');
        if (safeKey !== propKey && isJsonRecord(propVal) && isJsonRecord(propVal.properties) && isJsonRecord(propVal.properties.targetId)) {
          propVal.properties.targetId = {
            ...propVal.properties.targetId,
            type: 'string',
            enum: [propKey, safeKey]
          };
        }
        nextProps[safeKey] = propVal;
      }
      rbt.properties = nextProps;
    }
    if (Array.isArray(rbt.required)) {
      rbt.required = rbt.required.map((item) => (typeof item === 'string' ? item.replace(/:/g, '_COLON_') : item));
    }
  }
  return top;
}

export interface AntigravityCliTurnInput {
  executable: string;
  workingDirectory: string;
  prompt: string;
  imagePaths?: readonly string[];
  outputSchema: Record<string, unknown>;
  aiPreferences: AiPreferences;
  allowWebSearch?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  proxyEnv?: ProxyEnvOverrides;
}

export interface AntigravityCliTurnResult {
  threadId: string;
  turnId: string;
  rawOutput: string;
  parsedOutput: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

interface AntigravityCliEnvelope {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  structured_output?: unknown;
  error?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    cache_read_tokens?: unknown;
    total_tokens?: unknown;
  } | null;
}

export function resolveAntigravityExecutable(
  explicitPath?: string | null,
  discoveryOptions?: CliDiscoveryOptions
): string | null {
  if (explicitPath !== undefined) {
    return explicitPath && (discoveryOptions?.fileExists ?? existsSync)(explicitPath) ? explicitPath : null;
  }
  const detected = resolveCliExecutable('antigravity', discoveryOptions);
  if (detected) return detected;
  return (discoveryOptions?.fileExists ?? existsSync)(DEFAULT_ANTIGRAVITY_EXECUTABLE)
    ? DEFAULT_ANTIGRAVITY_EXECUTABLE
    : null;
}

export function hasAntigravityLocalAuth(options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}): boolean {
  return hasLocalCliAuthTrace('antigravity', options);
}

export async function probeAntigravityCliAuth(
  executable: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    workingDirectory?: string;
    proxyEnv?: ProxyEnvOverrides;
    runCommandProbe?: boolean;
  } = {}
): Promise<boolean> {
  const status = await probeCliSubscriptionStatus('antigravity', {
    explicitExecutable: executable,
    ...options
  });
  return status.authenticated;
}

const MAX_INLINE_PROMPT_UTF8_BYTES = 165_000;
const INLINE_HEAD_UTF8_BYTES = 140_000;
const OVERFLOW_CHUNK_UTF8_BYTES = 38_000;

function optimizeAntigravityPromptPayload(prompt: string): string {
  let nextPrompt = prompt;

  // 1. P03 补齐请求（SOURCE_INSTRUCTION_REQUEST / COMPARISON_REQUEST）：仅保留 targets 关联事实，避免携带整包 900KB 冗余事实被 CLI 截断
  const evidenceMarker = '\nMEMBER_EVIDENCE_PACKAGE=';
  const evidenceIdx = nextPrompt.lastIndexOf(evidenceMarker);
  if (evidenceIdx >= 0) {
    const prefix = nextPrompt.slice(0, evidenceIdx);
    const rawJson = nextPrompt.slice(evidenceIdx + evidenceMarker.length).trim();
    const isSourceInstRepair = prefix.includes('\nSOURCE_INSTRUCTION_REQUEST=');
    const isComparisonRepair = prefix.includes('\nCOMPARISON_REQUEST=');
    if (isSourceInstRepair || isComparisonRepair) {
      try {
        const reqMarker = isSourceInstRepair ? '\nSOURCE_INSTRUCTION_REQUEST=' : '\nCOMPARISON_REQUEST=';
        const reqIdx = prefix.lastIndexOf(reqMarker);
        const reqJson = prefix.slice(reqIdx + reqMarker.length).trim();
        const reqObj = JSON.parse(reqJson) as {
          targets?: Array<{
            observationId?: string;
            currentObservationIds?: string[];
            previousObservationIds?: string[];
          }>;
        };
        const targetObsIds = new Set<string>();
        for (const t of reqObj.targets ?? []) {
          if (typeof t.observationId === 'string') targetObsIds.add(t.observationId);
          for (const id of t.currentObservationIds ?? []) targetObsIds.add(id);
          for (const id of t.previousObservationIds ?? []) targetObsIds.add(id);
        }
        const parsedPkg = JSON.parse(rawJson) as CompactMemberEvidence;
        if (targetObsIds.size > 0 && parsedPkg && typeof parsedPkg === 'object') {
          const expanded = expandMemberEvidence<Record<string, unknown>>(parsedPkg);
          if (Array.isArray(expanded.facts)) {
            const filteredFacts = expanded.facts.filter(
              (f) => isJsonRecord(f) && typeof f.observationId === 'string' && targetObsIds.has(f.observationId)
            );
            if (filteredFacts.length > 0) {
              expanded.facts = filteredFacts;
              if (Array.isArray(expanded.systemGroups)) {
                expanded.systemGroups = expanded.systemGroups
                  .map((g) =>
                    isJsonRecord(g) && Array.isArray(g.observationIds)
                      ? { ...g, observationIds: g.observationIds.filter((id) => typeof id === 'string' && targetObsIds.has(id)) }
                      : g
                  )
                  .filter((g) => isJsonRecord(g) && Array.isArray(g.observationIds) && g.observationIds.length > 0);
              }
              expanded.trends = [];
              const reencoded = {
                ...compactReviewMaterial(expanded),
                format: SHARED_MEMBER_EVIDENCE_TRANSPORT_VERSION
              };
              return `${prefix}${evidenceMarker}${JSON.stringify(reencoded)}`;
            }
          }
        }
      } catch {
        // 解析失败保留原样
      }
    } else if (Buffer.byteLength(nextPrompt, 'utf8') > MAX_INLINE_PROMPT_UTF8_BYTES) {
      // 2. P02 综合评估请求：若使用 v1 表格超过 165KB，自动无损升级为 v2 共享字典格式
      try {
        const parsedPkg = JSON.parse(rawJson) as CompactMemberEvidence;
        if (parsedPkg && parsedPkg.format === 'member-evidence-table-v1') {
          const expanded = expandMemberEvidence<Record<string, unknown>>(parsedPkg);
          const v2Pkg = {
            ...compactReviewMaterial(expanded),
            format: SHARED_MEMBER_EVIDENCE_TRANSPORT_VERSION
          };
          const v2Json = JSON.stringify(v2Pkg);
          if (Buffer.byteLength(v2Json, 'utf8') < Buffer.byteLength(rawJson, 'utf8')) {
            nextPrompt = `${prefix}${evidenceMarker}${v2Json}`;
          }
        }
      } catch {
        // 解析失败保留原样
      }
    }
  }

  // 3. P04 复核请求（REVIEW_MATERIAL）：若超过 165KB，过滤 acceptedReports 中未被当前分组 evidenceCatalog 引用的长 ID
  const reviewMarker = '\nREVIEW_MATERIAL=';
  const reviewIdx = nextPrompt.lastIndexOf(reviewMarker);
  if (reviewIdx >= 0 && Buffer.byteLength(nextPrompt, 'utf8') > MAX_INLINE_PROMPT_UTF8_BYTES) {
    const prefix = nextPrompt.slice(0, reviewIdx);
    const rawJson = nextPrompt.slice(reviewIdx + reviewMarker.length).trim();
    try {
      const parsedRm = JSON.parse(rawJson) as ReviewTransport | PrefixReviewTransport;
      if (
        parsedRm &&
        (parsedRm.format === 'assessment-review-table-v1' || parsedRm.format === 'assessment-review-table-v2')
      ) {
        const expanded = expandReviewMaterial<{ sourceContext?: Record<string, unknown>; targetNodes?: unknown }>(parsedRm);
        const sc = expanded.sourceContext;
        if (isJsonRecord(sc)) {
          const availEv = new Set(
            Array.isArray(sc.evidenceCatalog)
              ? sc.evidenceCatalog.flatMap((e) => (isJsonRecord(e) && typeof e.id === 'string' ? [e.id] : []))
              : []
          );
          const availObs = new Set(
            Array.isArray(sc.factContexts)
              ? sc.factContexts.flatMap((f) => (isJsonRecord(f) && typeof f.observationId === 'string' ? [f.observationId] : []))
              : []
          );
          if (isJsonRecord(sc.unresolvedScope) && Array.isArray(sc.unresolvedScope.acceptedReports)) {
            sc.unresolvedScope.acceptedReports = sc.unresolvedScope.acceptedReports.map((rep) => {
              if (!isJsonRecord(rep) || !Array.isArray(rep.acceptedItems)) return rep;
              return {
                ...rep,
                acceptedItems: rep.acceptedItems.map((item, idx) => {
                  if (!isJsonRecord(item)) return item;
                  return {
                    observationId:
                      typeof item.observationId === 'string' && availObs.has(item.observationId)
                        ? item.observationId
                        : `item:${idx}`,
                    originalName: item.originalName,
                    evidenceIds: Array.isArray(item.evidenceIds)
                      ? item.evidenceIds.filter((id) => typeof id === 'string' && availEv.has(id))
                      : []
                  };
                })
              };
            });
          }
          const reencoded = compactReviewMaterialV2(expanded);
          const nextJson = JSON.stringify(reencoded);
          if (Buffer.byteLength(nextJson, 'utf8') < Buffer.byteLength(rawJson, 'utf8')) {
            nextPrompt = `${prefix}${reviewMarker}${nextJson}`;
          }
        }
      }
    } catch {
      // 解析失败保留原样
    }
  }

  return nextPrompt;
}

function splitPromptByUtf8Bytes(text: string, maxHeadBytes: number, maxChunkBytes: number): {
  head: string;
  overflowChunks: string[];
} {
  if (Buffer.byteLength(text, 'utf8') <= MAX_INLINE_PROMPT_UTF8_BYTES) {
    return { head: text, overflowChunks: [] };
  }
  const buf = Buffer.from(text, 'utf8');
  let splitOffset = Math.min(maxHeadBytes, buf.length);
  while (splitOffset > 0 && (buf[splitOffset]! & 0b1100_0000) === 0b1000_0000) {
    splitOffset -= 1;
  }
  const head = buf.subarray(0, splitOffset).toString('utf8');
  const overflowChunks: string[] = [];
  let cursor = splitOffset;
  while (cursor < buf.length) {
    let end = Math.min(cursor + maxChunkBytes, buf.length);
    while (end < buf.length && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
      end -= 1;
    }
    const rawSlice = buf.subarray(cursor, end).toString('utf8');
    // 将长单行每 400 字符换行一次，确保总行数 <= 300 行且不触发 read_file 单行或行数上限
    const wrappedLines: string[] = [];
    for (let i = 0; i < rawSlice.length; i += 400) {
      wrappedLines.push(rawSlice.slice(i, i + 400));
    }
    overflowChunks.push(wrappedLines.join('\n'));
    cursor = end;
  }
  return { head, overflowChunks };
}

export function buildAntigravityPrompt(
  prompt: string,
  imagePaths?: readonly string[],
  allowWebSearch = false
): string {
  const optimizedPrompt = optimizeAntigravityPromptPayload(prompt);
  const rules: string[] = [
    '【Antigravity CLI 结构化执行规范】',
    '- 严禁创建、修改或删除任何本地文件（包括严禁创建 implementation_plan.md、task.md 或任何临时文件）。',
    '- 请严格按照给定的 JSON Schema 返回结构化结果（可使用系统内置的结构化输出机制）；所有解释性文本、理由（reason/rationale/summary）务必精炼紧凑、直击要点，严禁冗长铺陈，防止超出单次输出 Token 上限。',
    '- 内部思考（Thinking）预算强约束：严禁在思考过程中逐条复述输入原文或在思考中起草完整 JSON 草稿；思考过程必须高度精炼（仅抓关键判断要点），将 Output Token 预算留给最终结构化 JSON 输出，防止触发 Output Token Limit 截断。'
  ];
  if (imagePaths && imagePaths.length > 0) {
    rules.push(
      `- 本次任务提供 ${imagePaths.length} 张报告原页图片文件。上文若提及“不调用工具”，在本运行时中特指不调用联网或写文件工具；你必须使用只读文件读取工具（如 view_file / read_file）按下列 imageIndex 顺序查看对应的原页图片文件（严禁列出目录或读取其他任何路径）：`,
      ...imagePaths.map((imgPath, index) => `  [imageIndex=${index}] ${imgPath}`)
    );
  } else if (!allowWebSearch) {
    rules.push('- 除系统内置的结构化输出提交外，本轮严禁调用任何文件读写、终端命令或网页搜索工具。');
  } else {
    rules.push('- 本轮仅在核实通用医学常识确有必要时可使用去标识化网页搜索，严禁调用任何写文件或终端命令工具。');
  }
  if (optimizedPrompt.includes('\nREVIEW_MATERIAL=')) {
    rules.push(
      '- 【重要：JSON 属性名冒号转义规则】：因底层工具调用语法限制，resultsByTarget 对象的属性名（key）严禁包含冒号 ":"！当目标的 targetId 含有冒号 ":" 时（如 "system:cardiovascular"、"claim:liver_health"、"action:diet"），在 resultsByTarget 的属性名（key）中必须严格按 JSON Schema 将 ":" 写为 "_COLON_"（例如属性名写为 "system_COLON_cardiovascular"）。'
    );
  }
  return `${rules.join('\n')}\n\n${optimizedPrompt}`;
}

function safeThreadId(raw: unknown): string {
  return typeof raw === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/u.test(raw)
    ? raw
    : `agy-thread-${randomUUID()}`;
}

function classifyAntigravityFailure(
  combinedDiagnosticText: string,
  threadId?: string,
  turnId?: string
): CodexTurnFailure {
  const receiptBase = {
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {})
  };
  if (/context[_\s-]*window|input\s+too\s+large|prompt\s+is\s+too\s+long/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_CONTEXT_WINDOW_EXCEEDED', serviceCode: 'context_window_exceeded' });
  }
  if (/invalid[_\s-]*json[_\s-]*schema/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_OUTPUT_SCHEMA_INVALID', serviceCode: 'invalid_json_schema' });
  }
  if (/insufficient[_\s-]*quota|quota[_\s-]*exceeded|usage[_\s-]*limit[_\s-]*(?:exceeded|reached)|credit[_\s-]*balance[_\s-]*exhausted/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_QUOTA_EXHAUSTED', serviceCode: 'quota_exceeded', httpStatus: 429 });
  }
  if (/RESOURCE_EXHAUSTED|rate[_\s-]*limit|too[_\s-]*many[_\s-]*requests|\b429\b/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_RATE_LIMITED', serviceCode: 'rate_limit_exceeded', httpStatus: 429 });
  }
  if (/server[_\s-]*overloaded|model[_\s-]*at[_\s-]*capacity|capacity[_\s-]*exceeded|\b503\b/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_MODEL_BUSY', serviceCode: 'server_overloaded', httpStatus: 503 });
  }
  if (/unauthenticated|authentication[_\s-]*error|invalid[_\s-]*api[_\s-]*key|not\s+logged\s+in/iu.test(combinedDiagnosticText)) {
    return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_TURN_FAILED', serviceCode: 'authentication_error', httpStatus: 401 });
  }
  return new CodexTurnFailure({ ...receiptBase, code: 'CODEX_TURN_FAILED' });
}

function extractEnvelopeObject(candidate: unknown): AntigravityCliEnvelope | null {
  if (!isJsonRecord(candidate)) return null;
  if (candidate.event === 'result' && isJsonRecord(candidate.result)) {
    return candidate.result as AntigravityCliEnvelope;
  }
  if ('status' in candidate || 'structured_output' in candidate || 'response' in candidate) {
    return candidate as AntigravityCliEnvelope;
  }
  return null;
}

function parseAntigravityEnvelope(stdout: string): AntigravityCliEnvelope | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const direct = extractEnvelopeObject(parsed);
    if (direct) return direct;
  } catch {
    // 多行 NDJSON 流式输出按倒序查找 result envelope
  }
  const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const extracted = extractEnvelopeObject(parsed);
      if (extracted) return extracted;
    } catch {
      // 继续向前查找最后一个合法的 JSON envelope 行
    }
  }
  return null;
}

const ANTIGRAVITY_ENV_ALLOWLIST = [
  'HOME', 'PATH', 'Path', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'TERM',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH',
  'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'AGY_ACCOUNT'
] as const;

export function buildAntigravitySafeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  proxyEnv?: ProxyEnvOverrides
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = { NO_COLOR: '1' };
  for (const key of ANTIGRAVITY_ENV_ALLOWLIST) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      safe[key] = value;
    }
  }
  if (!safe.HOME) {
    safe.HOME = sourceEnv.USERPROFILE || homedir();
  }
  if (proxyEnv) {
    if (proxyEnv.HTTPS_PROXY) safe.HTTPS_PROXY = proxyEnv.HTTPS_PROXY;
    if (proxyEnv.HTTP_PROXY) safe.HTTP_PROXY = proxyEnv.HTTP_PROXY;
    if (proxyEnv.ALL_PROXY) safe.ALL_PROXY = proxyEnv.ALL_PROXY;
    if (proxyEnv.NO_PROXY) safe.NO_PROXY = proxyEnv.NO_PROXY;
    if (proxyEnv.SSL_CERT_FILE) safe.SSL_CERT_FILE = proxyEnv.SSL_CERT_FILE;
    if (proxyEnv.NODE_EXTRA_CA_CERTS) safe.NODE_EXTRA_CA_CERTS = proxyEnv.NODE_EXTRA_CA_CERTS;
  }
  return safe;
}

function removeBrainConversation(conversationId: string | null | undefined): void {
  if (typeof conversationId !== 'string' || !/^[a-f0-9-]{16,64}$/iu.test(conversationId)) return;
  try {
    const convDir = join(homedir(), '.gemini', 'antigravity-cli', 'brain', conversationId);
    if (existsSync(convDir)) {
      rmSync(convDir, { recursive: true, force: true });
    }
  } catch {
    // 忽略清理异常
  }
}

const claimedBrainConversationIds = new Set<string>();

function tryExtractFinishFromBrainTranscript(
  turnId: string,
  effectivePrintPrompt: string,
  spawnStartedAtMs: number,
  lockedConversationId: { current: string | null },
  immediate = false
): AntigravityCliTurnResult | null {
  try {
    const brainRoot = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
    if (!existsSync(brainRoot)) return null;
    const headAnchor = effectivePrintPrompt.slice(0, Math.min(200, effectivePrintPrompt.length));
    const tailAnchor = effectivePrintPrompt.slice(Math.max(0, effectivePrintPrompt.length - 120));

    const candidates = lockedConversationId.current
      ? [lockedConversationId.current]
      : readdirSync(brainRoot).filter((name) => !claimedBrainConversationIds.has(name));

    for (const dirName of candidates) {
      const tfPath = join(brainRoot, dirName, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!existsSync(tfPath)) continue;
      const stat = statSync(tfPath);
      if (stat.mtimeMs < spawnStartedAtMs - 2_000) continue;
      const rawContent = readFileSync(tfPath, 'utf8');
      if (!lockedConversationId.current) {
        if (!rawContent.includes(headAnchor) || !rawContent.includes(tailAnchor)) continue;
        lockedConversationId.current = dirName;
        claimedBrainConversationIds.add(dirName);
      }
      if (!rawContent.includes('"name":"finish"')) continue;
      if (!immediate && !rawContent.includes('Task is complete. Summarize what you did')) continue;
      if (!immediate && Date.now() - stat.mtimeMs < 2_500) continue;

      const lines = rawContent
        .trim()
        .split('\n')
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((item): item is Record<string, unknown> => item !== null);

      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const step = lines[i]!;
        if (!Array.isArray(step.tool_calls)) continue;
        const finishCall = step.tool_calls.find(
          (tc): tc is { name: string; args: Record<string, unknown> } =>
            isJsonRecord(tc) && tc.name === 'finish' && isJsonRecord(tc.args)
        );
        if (!finishCall) continue;
        const normalized = normalizeAntigravityOutput(structuredClone(finishCall.args));
        const inputTokens =
          typeof step.input_tokens === 'number' && Number.isFinite(step.input_tokens) ? step.input_tokens : null;
        const outputTokens =
          typeof step.output_tokens === 'number' && Number.isFinite(step.output_tokens) ? step.output_tokens : null;
        const cachedInputTokens =
          typeof step.cache_read_tokens === 'number' && Number.isFinite(step.cache_read_tokens)
            ? step.cache_read_tokens
            : inputTokens !== null && outputTokens !== null
              ? 0
              : null;
        return {
          threadId: safeThreadId(dirName),
          turnId,
          rawOutput: JSON.stringify(normalized),
          parsedOutput: normalized,
          inputTokens,
          outputTokens,
          cachedInputTokens
        };
      }
    }
  } catch {
    // 忽略日志扫描异常
  }
  return null;
}

function extractJsonTextFromResponse(responseText: string): string {
  const trimmed = responseText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export function normalizeAntigravityOutput(parsed: Record<string, unknown>): Record<string, unknown> {
  if ('resultsByTarget' in parsed || parsed.wireFormat === 'focused-review-targets-v1') {
    parsed.schemaVersion = 1;
    if (isJsonRecord(parsed.resultsByTarget)) {
      const restored: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.resultsByTarget)) {
        const realKey = k.replace(/_COLON_/g, ':');
        if (isJsonRecord(v)) {
          v.targetId = realKey;
        }
        restored[realKey] = v;
      }
      parsed.resultsByTarget = restored;
    }
  }
  if (isJsonRecord(parsed.overview) && typeof parsed.overview.headline === 'string') {
    parsed.overview.id = 'overview';
  }
  if (Array.isArray(parsed.systems)) {
    for (const sys of parsed.systems) {
      if (isJsonRecord(sys) && typeof sys.systemId === 'string') {
        sys.id = `system:${sys.systemId}`;
      }
    }
  }
  if (Array.isArray(parsed.actions)) {
    for (const act of parsed.actions) {
      if (isJsonRecord(act) && isJsonRecord(act.healthImprovement) && typeof act.healthImprovement.progression === 'string') {
        act.healthImprovement.progression = null;
      }
    }
  }
  return parsed;
}

function tryExtractValidJsonFromEnvelope(envelope: AntigravityCliEnvelope | null): {
  rawOutput: string;
  parsedOutput: Record<string, unknown>;
} | null {
  if (!envelope) return null;
  if (isJsonRecord(envelope.structured_output)) {
    const normalized = normalizeAntigravityOutput(structuredClone(envelope.structured_output));
    return {
      rawOutput: JSON.stringify(normalized),
      parsedOutput: normalized
    };
  }
  if (typeof envelope.response === 'string' && envelope.response.trim().length > 0) {
    const candidateText = extractJsonTextFromResponse(envelope.response);
    try {
      const parsed = JSON.parse(candidateText) as unknown;
      if (isJsonRecord(parsed)) {
        const normalized = normalizeAntigravityOutput(parsed);
        return {
          rawOutput: JSON.stringify(normalized),
          parsedOutput: normalized
        };
      }
    } catch {
      // 被截断或非 JSON 文本，返回 null 交由错误分类与重试处理
    }
  }
  return null;
}

function isTransientAntigravityError(diagnosticText: string): boolean {
  return /UNAVAILABLE|\b503\b|No\s+capacity\s+available|stream\s+was\s+interrupted|stream\s+idle\s+timeout|Malformed\s+function\s+call/iu.test(
    diagnosticText
  );
}

async function runSingleAntigravityCliTurn(input: AntigravityCliTurnInput): Promise<AntigravityCliTurnResult> {
  if (!input.executable || !existsSync(input.executable)) {
    throw new Error('CODEX_RUNTIME_UNAVAILABLE');
  }
  const turnId = `agy-turn-${randomUUID()}`;
  const turnTempDir = join(input.workingDirectory, turnId);
  mkdirSync(turnTempDir, { recursive: true, mode: 0o700 });

  const { cliModel, cliEffort } = resolveAntigravityCliModel(
    input.aiPreferences.modelId,
    input.aiPreferences.reasoningEffort
  );
  const timeoutMs = input.timeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS;
  const timeoutSeconds = Math.max(30, Math.ceil(timeoutMs / 1000));
  const normalizedSchema = toAntigravityOutputSchema(input.outputSchema);
  const schemaPath = join(turnTempDir, 'schema.json');
  writeFileSync(schemaPath, JSON.stringify(normalizedSchema), { encoding: 'utf8', mode: 0o600 });

  const stagedImagePaths: string[] = [];
  for (let idx = 0; idx < (input.imagePaths ?? []).length; idx += 1) {
    const rawImgPath = input.imagePaths![idx]!;
    if (existsSync(rawImgPath)) {
      const stagedPath = join(turnTempDir, `page-${idx}${extname(rawImgPath) || '.png'}`);
      copyFileSync(rawImgPath, stagedPath);
      stagedImagePaths.push(stagedPath);
    } else {
      stagedImagePaths.push(rawImgPath);
    }
  }

  const fullPrompt = buildAntigravityPrompt(
    input.prompt,
    stagedImagePaths.length > 0 ? stagedImagePaths : input.imagePaths,
    input.allowWebSearch === true
  );
  const { head, overflowChunks } = splitPromptByUtf8Bytes(
    fullPrompt,
    INLINE_HEAD_UTF8_BYTES,
    OVERFLOW_CHUNK_UTF8_BYTES
  );
  const overflowFilePaths: string[] = [];
  let effectivePrintPrompt = head;
  if (overflowChunks.length > 0) {
    for (let idx = 0; idx < overflowChunks.length; idx += 1) {
      const filePath = join(turnTempDir, `overflow-${idx + 1}.txt`);
      writeFileSync(filePath, overflowChunks[idx]!, { encoding: 'utf8', mode: 0o600 });
      overflowFilePaths.push(filePath);
    }
    const overflowNotice = [
      '',
      '【重要：输入载荷溢出分片接续说明】',
      `因完整输入超过 CLI 单条消息内联上限，紧接上文末尾的剩余 JSON 字符已无损保存在以下 ${overflowFilePaths.length} 个只读分片文件中（每个文件均 <= 38KB、<= 300 行，单次 read_file 即可完整读取）：`,
      ...overflowFilePaths.map((p, idx) => `  [overflowPart=${idx + 1}] ${p}`),
      '请先并行调用 read_file 读取上述全部只读分片文件（将文件内的纯为防单行过长而插入的换行符去掉后，按顺序直接拼接在上文末尾），还原完整 JSON 输入后再输出最终结构化结果；若未能完整读取全部分片，涉及的目标应判为 hold，不得在缺少输入时判 pass。'
    ].join('\n');
    effectivePrintPrompt = `${head.replace(
      '除系统内置的结构化输出提交外，本轮严禁调用任何文件读写、终端命令或网页搜索工具。',
      '除系统内置的结构化输出提交及读取文末列出的只读溢出分片文件（read_file）外，本轮严禁调用任何写文件、终端命令或网页搜索工具。'
    )}${overflowNotice}`;
  }

  const args: string[] = [
    '--model', cliModel,
    '--effort', cliEffort,
    '--sandbox',
    '--disable-slash-commands',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--json-schema', schemaPath,
    '--print-timeout', `${timeoutSeconds}s`
  ];
  if (stagedImagePaths.length > 0 || overflowFilePaths.length > 0) {
    args.push('--add-dir', turnTempDir);
  }

  return new Promise<AntigravityCliTurnResult>((resolve, reject) => {
    const removeTurnWorkspace = () => {
      try {
        rmSync(turnTempDir, { recursive: true, force: true });
      } catch {
        // 忽略已删除目录
      }
    };
    if (input.signal?.aborted) {
      removeTurnWorkspace();
      const reason = input.signal.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
      return;
    }

    const child = spawnCrossPlatformCli({
      executable: input.executable,
      args,
      cwd: turnTempDir,
      env: buildAntigravitySafeEnv(process.env, input.proxyEnv)
    });

    const stdinPayload = `${JSON.stringify({
      event: 'user',
      message: { role: 'user', content: effectivePrintPrompt }
    })}\n`;
    child.stdin?.on('error', () => {
      // 忽略子进程提前关闭 stdin
    });
    child.stdin?.end(stdinPayload, 'utf8');

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    const spawnStartedAtMs = Date.now();
    const lockedConversationId: { current: string | null } = { current: null };

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略已退出进程
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出进程
        }
      }, 2_000);
      forceKillTimer.unref?.();
    };

    const cleanup = (extraConversationId?: string | null) => {
      clearTimeout(wallClockTimer);
      if (finishPollTimer) {
        clearInterval(finishPollTimer);
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      input.signal?.removeEventListener('abort', onAbort);
      removeTurnWorkspace();
      removeBrainConversation(lockedConversationId.current);
      if (extraConversationId) {
        removeBrainConversation(extraConversationId);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      const reason = input.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('CODEX_TURN_INTERRUPTED'));
    };

    const wallClockTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      settled = true;
      cleanup();
      terminateChild();
      reject(new Error('CODEX_TURN_TIMEOUT'));
    }, timeoutMs + 5_000);

    const finishPollTimer =
      input.executable === DEFAULT_ANTIGRAVITY_EXECUTABLE
        ? setInterval(() => {
            if (settled) return;
            const extracted = tryExtractFinishFromBrainTranscript(
              turnId,
              effectivePrintPrompt,
              spawnStartedAtMs,
              lockedConversationId,
              false
            );
            if (extracted) {
              settled = true;
              cleanup(extracted.threadId);
              terminateChild();
              resolve(extracted);
            }
          }, 2_000)
        : null;
    finishPollTimer?.unref?.();

    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      if (!lockedConversationId.current) {
        const text = chunk.toString('utf8');
        const match = /"event"\s*:\s*"init"[^\n]*?"conversation_id"\s*:\s*"([a-f0-9-]{16,64})"/iu.exec(text);
        if (match?.[1]) {
          lockedConversationId.current = match[1];
          claimedBrainConversationIds.add(match[1]);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CodexTurnFailure({ code: 'CODEX_RUNTIME_EXITED', turnId }));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timedOut) {
        cleanup();
        reject(new Error('CODEX_TURN_TIMEOUT'));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const envelope = parseAntigravityEnvelope(stdout);
      const rawConvId = typeof envelope?.conversation_id === 'string' ? envelope.conversation_id : null;
      const threadId = safeThreadId(rawConvId ?? lockedConversationId.current);
      const usage = envelope?.usage;
      const inputTokens = typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
        ? usage.input_tokens : null;
      const outputTokens = typeof usage?.output_tokens === 'number' && Number.isFinite(usage.output_tokens)
        ? usage.output_tokens : null;
      const cachedInputTokens = typeof usage?.cache_read_tokens === 'number' && Number.isFinite(usage.cache_read_tokens)
        ? usage.cache_read_tokens
        : (inputTokens !== null && outputTokens !== null ? 0 : null);

      if (code !== 0 || !envelope || envelope.status !== 'SUCCESS') {
        const salvaged = tryExtractValidJsonFromEnvelope(envelope);
        if (salvaged) {
          cleanup(rawConvId);
          resolve({
            threadId,
            turnId,
            rawOutput: salvaged.rawOutput,
            parsedOutput: salvaged.parsedOutput,
            inputTokens,
            outputTokens,
            cachedInputTokens
          });
          return;
        }
        if (input.executable === DEFAULT_ANTIGRAVITY_EXECUTABLE) {
          const transcriptSalvaged = tryExtractFinishFromBrainTranscript(
            turnId,
            effectivePrintPrompt,
            spawnStartedAtMs,
            lockedConversationId,
            true
          );
          if (transcriptSalvaged) {
            cleanup(rawConvId);
            resolve(transcriptSalvaged);
            return;
          }
        }
        cleanup(rawConvId);
        const diagnosticText = `${stderr}\n${typeof envelope?.error === 'string' ? envelope.error : JSON.stringify(envelope?.error ?? '')}`;
        if (process.env.FAMILY_HEALTH_DEBUG_AGY === '1') {
          console.error('[AGY_DEBUG_FAILURE]', { code, stderr: stderr.slice(0, 1000), error: envelope?.error, stdoutHead: stdout.slice(0, 500) });
        }
        if (isTransientAntigravityError(diagnosticText)) {
          const transientErr = classifyAntigravityFailure(diagnosticText, threadId, turnId);
          (transientErr as Error & { isTransientAgy?: boolean }).isTransientAgy = true;
          reject(transientErr);
          return;
        }
        if (/timed?\s*out|deadline\s*exceeded/iu.test(diagnosticText)) {
          reject(new Error('CODEX_TURN_TIMEOUT'));
          return;
        }
        reject(classifyAntigravityFailure(diagnosticText, threadId, turnId));
        return;
      }

      const totalTokens = typeof usage?.total_tokens === 'number' ? usage.total_tokens : null;
      if (totalTokens !== null && totalTokens <= 0) {
        cleanup(rawConvId);
        reject(new CodexTurnFailure({ threadId, turnId, code: 'CODEX_TURN_FAILED' }));
        return;
      }

      const extracted = tryExtractValidJsonFromEnvelope(envelope);
      cleanup(rawConvId);
      if (!extracted) {
        if (typeof envelope.response === 'string' && envelope.response.trim().length > 0) {
          reject(new Error('CODEX_STRUCTURED_OUTPUT_INVALID'));
        } else {
          reject(new Error('CODEX_STRUCTURED_OUTPUT_MISSING'));
        }
        return;
      }

      resolve({
        threadId,
        turnId,
        rawOutput: extracted.rawOutput,
        parsedOutput: extracted.parsedOutput,
        inputTokens,
        outputTokens,
        cachedInputTokens
      });
    });
  });
}

export async function runAntigravityCliTurn(input: AntigravityCliTurnInput): Promise<AntigravityCliTurnResult> {
  const maxRetries = 2;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await runSingleAntigravityCliTurn(input);
    } catch (error) {
      const isTransient = Boolean((error as { isTransientAgy?: boolean })?.isTransientAgy);
      if (!isTransient || attempt >= maxRetries || input.signal?.aborted) {
        throw error;
      }
      const backoffMs = (attempt + 1) * 6_000;
      await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw new Error('CODEX_TURN_FAILED');
}
