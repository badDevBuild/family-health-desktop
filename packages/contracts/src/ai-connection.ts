import { z } from 'zod';

export const aiReasoningEffortValues = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const aiConnectionReasoningEffortSchema = z.enum(aiReasoningEffortValues);
export type AiConnectionReasoningEffort = z.infer<typeof aiConnectionReasoningEffortSchema>;

export const aiConnectionModeValues = ['cli_subscription', 'direct_api'] as const;
export const aiConnectionModeSchema = z.enum(aiConnectionModeValues);
export type AiConnectionMode = z.infer<typeof aiConnectionModeSchema>;

export const aiApiProviderValues = ['openai', 'openai_compatible', 'gemini', 'anthropic'] as const;
export const aiApiProviderSchema = z.enum(aiApiProviderValues);
export type AiApiProvider = z.infer<typeof aiApiProviderSchema>;

export const aiCliProviderValues = ['codex', 'claude_code', 'gemini_cli', 'antigravity'] as const;
export const aiCliProviderSchema = z.enum(aiCliProviderValues);
export type AiCliProvider = z.infer<typeof aiCliProviderSchema>;

const LOOPBACK_HTTP_PATTERN = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/|$)/iu;

/** 远程医疗资料传输强制使用 HTTPS；仅本机回环模型网关允许 HTTP。 */
export const apiBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .url('请输入合法的接口地址（例如 https://api.openai.com/v1）')
  .refine(
    (value) => value.startsWith('https://') || LOOPBACK_HTTP_PATTERN.test(value),
    '远程 API 接口必须使用 HTTPS 加密传输（仅 localhost/127.0.0.1 允许 HTTP）'
  );

export const modelIdStringSchema = z
  .string()
  .trim()
  .min(1, '模型名称不能为空')
  .max(160, '模型名称过长')
  .refine((value) => !/\s/u.test(value), '模型 ID 不能包含空格或换行');

export const apiContextWindowTokensSchema = z.number().int().min(4096).max(200_000);

export interface AiApiPreset {
  id: string;
  label: string;
  provider: AiApiProvider;
  defaultBaseUrl: string;
  recommendedModels: readonly { id: string; label: string; note: string }[];
  description: string;
  keyPlaceholder: string;
  isDomestic: boolean;
}

export const AI_API_PRESETS: readonly AiApiPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI 官方',
    provider: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    recommendedModels: [
      { id: 'gpt-4.1', label: 'GPT-4.1', note: '多模态均衡旗舰，适合体检单直读与综合解读' },
      { id: 'gpt-4o', label: 'GPT-4o', note: '成熟多模态模型，响应快' },
      { id: 'o4-mini', label: 'o4-mini', note: '高性价比多模态推理模型' }
    ],
    description: '连接 OpenAI 官方平台 API，支持原件图片直读与结构化分析。',
    keyPlaceholder: 'sk-...',
    isDomestic: false
  },
  {
    id: 'gemini',
    label: 'Google Gemini 官方',
    provider: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    recommendedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: '长文档与多页化验单识别能力强' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: '速度快、成本低，支持多图输入' }
    ],
    description: '连接 Google AI Studio / Gemini 官方接口，擅长多页扫描件阅读。',
    keyPlaceholder: 'AIza...',
    isDomestic: false
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude 官方',
    provider: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    recommendedModels: [
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', note: '结构化提取稳健，文字表达温和清晰' },
      { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', note: '深度跨系统综合分析' }
    ],
    description: '连接 Anthropic 官方 Messages 接口，表达细致温和。',
    keyPlaceholder: 'sk-ant-...',
    isDomestic: false
  },
  {
    id: 'bailian',
    label: '阿里云百炼（通义千问）',
    provider: 'openai_compatible',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    recommendedModels: [
      { id: 'qwen-vl-max-latest', label: 'Qwen-VL-Max', note: '国内直连免代理，中文化验单识别佳' },
      { id: 'qwen-vl-plus-latest', label: 'Qwen-VL-Plus', note: '响应迅速，适合日常体检报告' }
    ],
    description: '国内网络直连，兼容 OpenAI 接口协议，务必选择带视觉（VL）能力的模型。',
    keyPlaceholder: 'sk-...',
    isDomestic: true
  },
  {
    id: 'ark',
    label: '火山方舟（豆包大模型）',
    provider: 'openai_compatible',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    recommendedModels: [
      { id: 'doubao-1-5-vision-pro-32k-250115', label: 'Doubao 1.5 Vision Pro', note: '国内直连，支持高分辨率报告图' },
      { id: 'doubao-seed-1-6-250615', label: 'Doubao Seed 1.6', note: '多模态深度推理（也可填接入点 ep-...）' }
    ],
    description: '字节跳动火山方舟平台，国内直连，可填写模型名或推理接入点 ID（ep-...）。',
    keyPlaceholder: '火山方舟 API Key',
    isDomestic: true
  },
  {
    id: 'siliconflow',
    label: '硅基流动（SiliconFlow）',
    provider: 'openai_compatible',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    recommendedModels: [
      { id: 'Qwen/Qwen2.5-VL-72B-Instruct', label: 'Qwen2.5-VL-72B', note: '开源旗舰视觉大模型，国内直连' },
      { id: 'Qwen/Qwen2.5-VL-32B-Instruct', label: 'Qwen2.5-VL-32B', note: '均衡快速多模态模型' }
    ],
    description: '国内聚合推理平台，直连稳定，请选择支持图片输入的 VL 视觉模型。',
    keyPlaceholder: 'sk-...',
    isDomestic: true
  },
  {
    id: 'openrouter',
    label: 'OpenRouter 聚合路由',
    provider: 'openai_compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    recommendedModels: [
      { id: 'openai/gpt-4.1', label: 'OpenAI GPT-4.1', note: '通过 OpenRouter 调用 GPT-4.1' },
      { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', note: '通过 OpenRouter 调用 Gemini 2.5 Pro' },
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', note: '通过 OpenRouter 调用 Claude' }
    ],
    description: '一个密钥统一调用多家海外多模态大模型。',
    keyPlaceholder: 'sk-or-v1-...',
    isDomestic: false
  },
  {
    id: 'custom_openai',
    label: '自定义 OpenAI 兼容接口',
    provider: 'openai_compatible',
    defaultBaseUrl: '',
    recommendedModels: [],
    description: '连接自建网关、企业内部接口或本机多模态服务（需支持图片输入）。',
    keyPlaceholder: 'API Key',
    isDomestic: false
  }
];

export interface CliProviderRecommendedModel {
  id: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: AiConnectionReasoningEffort;
}

export const CLAUDE_CODE_MODEL_OPTIONS: readonly CliProviderRecommendedModel[] = [
  {
    id: 'sonnet',
    displayName: 'Claude Sonnet（推荐）',
    description: 'Claude Code 订阅默认主力多模态模型，兼顾速度与准确度',
    defaultReasoningEffort: 'high'
  },
  {
    id: 'opus',
    displayName: 'Claude Opus',
    description: 'Claude Code 旗舰深度分析模型，适合多份报告跨期综合',
    defaultReasoningEffort: 'high'
  }
];

export const GEMINI_CLI_MODEL_OPTIONS: readonly CliProviderRecommendedModel[] = [
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro（推荐）',
    description: '官方 Gemini CLI 旗舰多模态模型，适合复杂化验单提取与综合',
    defaultReasoningEffort: 'high'
  },
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    description: '官方 Gemini CLI 快速多模态模型，响应轻快',
    defaultReasoningEffort: 'medium'
  }
];

export const CLI_RECOMMENDED_MODELS: Readonly<
  Record<'claude_code' | 'gemini_cli', readonly CliProviderRecommendedModel[]>
> = {
  claude_code: CLAUDE_CODE_MODEL_OPTIONS,
  gemini_cli: GEMINI_CLI_MODEL_OPTIONS
};

const ANTIGRAVITY_FAMILIES = new Set([
  'gemini-3.8-flash',
  'gemini-4-argon',
  'claude-sonnet-5-5',
  'claude-opus-5-5'
]);
const ANTIGRAVITY_PATTERN = /^(gemini-3\.8-flash|gemini-4-argon|claude-sonnet-5-5|claude-opus-5-5)-(low|medium|high)$/u;

export function isLegacyAntigravityModel(modelId: string | null | undefined): boolean {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  return ANTIGRAVITY_FAMILIES.has(trimmed) || ANTIGRAVITY_PATTERN.test(trimmed);
}

/**
 * 双轨兼容 AI 偏好快照契约：
 * - 100% 向后兼容旧版 `{ modelId, reasoningEffort, webSearchEnabled }`；
 * - 严禁包含明文 `apiKey`（`.strict()` 会直接拦截任何误混入的密钥字段）。
 */
export const extendedAiPreferencesSchema = z
  .object({
    modelId: modelIdStringSchema,
    /** 可选同义模型字段，方便直连配置传入，读取时与 modelId 保持一致。 */
    model: modelIdStringSchema.optional(),
    reasoningEffort: aiConnectionReasoningEffortSchema,
    webSearchEnabled: z.boolean().optional(),
    connectionMode: aiConnectionModeSchema.optional(),
    apiProvider: aiApiProviderSchema.optional(),
    apiPresetId: z.string().trim().min(1).max(80).optional(),
    apiBaseUrl: apiBaseUrlSchema.optional(),
    apiContextWindowTokens: apiContextWindowTokensSchema.optional(),
    /** 可选独立原件提取模型；未填时直接使用用户所选主模型，不再硬编码锁死。 */
    extractionModel: modelIdStringSchema.optional(),
    /** 仅标记本机安全密钥库中是否已存有对应密钥，绝不回传明文。 */
    hasApiKey: z.boolean().optional(),
    cliProvider: aiCliProviderSchema.optional()
  })
  .strict();

export type ExtendedAiPreferences = z.infer<typeof extendedAiPreferencesSchema>;

/** 安全写入入参：仅在用户保存连接设置时允许一次性传入或清空 `apiKey`。 */
export const updateAiConnectionInputSchema = extendedAiPreferencesSchema
  .extend({
    apiKey: z.string().max(512).nullable().optional()
  })
  .strict();

export type UpdateAiConnectionInput = z.infer<typeof updateAiConnectionInputSchema>;

export type ApiKeyWriteAction =
  | { kind: 'keep' }
  | { kind: 'set'; apiKey: string }
  | { kind: 'clear' };

/** 剥离写入入参中的一次性明文密钥，生成可安全落盘和回传前端的纯偏好快照。 */
export function stripSecretFromAiConnectionInput(rawInput: UpdateAiConnectionInput): {
  preferences: ExtendedAiPreferences;
  apiKeyAction: ApiKeyWriteAction;
} {
  const parsed = updateAiConnectionInputSchema.parse(rawInput);
  const { apiKey, ...rest } = parsed;
  const effectiveModelId = (rest.model ?? rest.modelId).trim();
  const normalizedBase: ExtendedAiPreferences = {
    ...rest,
    modelId: effectiveModelId,
    ...(rest.model !== undefined ? { model: effectiveModelId } : {})
  };
  let apiKeyAction: ApiKeyWriteAction = { kind: 'keep' };
  if (apiKey === null) {
    apiKeyAction = { kind: 'clear' };
  } else if (typeof apiKey === 'string') {
    const trimmedKey = apiKey.trim();
    apiKeyAction = trimmedKey.length > 0 ? { kind: 'set', apiKey: trimmedKey } : { kind: 'clear' };
  }
  return { preferences: extendedAiPreferencesSchema.parse(normalizedBase), apiKeyAction };
}

export function resolveEffectiveConnectionMode(
  preferences: Partial<ExtendedAiPreferences> | null | undefined
): AiConnectionMode {
  if (!preferences) return 'cli_subscription';
  if (preferences.connectionMode === 'direct_api') return 'direct_api';
  if (preferences.connectionMode === 'cli_subscription') return 'cli_subscription';
  if (preferences.apiProvider) return 'direct_api';
  return 'cli_subscription';
}

export function resolveEffectiveCliProvider(
  preferences: Partial<ExtendedAiPreferences> | null | undefined
): AiCliProvider {
  if (preferences?.cliProvider) return preferences.cliProvider;
  const modelId = preferences?.model ?? preferences?.modelId;
  if (isLegacyAntigravityModel(modelId)) return 'antigravity';
  return 'codex';
}

export function resolveEffectiveModelId(
  preferences: Pick<ExtendedAiPreferences, 'modelId'> & { model?: string | undefined }
): string {
  const candidate = preferences.model?.trim() || preferences.modelId.trim();
  return candidate;
}

export function resolveDefaultApiBaseUrl(provider: AiApiProvider, presetId?: string): string {
  if (presetId) {
    const matched = AI_API_PRESETS.find((preset) => preset.id === presetId);
    if (matched && matched.defaultBaseUrl) return matched.defaultBaseUrl;
  }
  switch (provider) {
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
    case 'anthropic':
      return 'https://api.anthropic.com/v1';
    case 'openai_compatible':
      return '';
  }
}

function tryExtractHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
    return host || null;
  } catch {
    return null;
  }
}

/** 计算密钥库存储槽位键：不同预设/域名独立存 Key，切换通道时无需反复重填。 */
export function resolveVaultProviderKey(
  preferences: Partial<Pick<ExtendedAiPreferences, 'apiProvider' | 'apiPresetId' | 'apiBaseUrl'>>
): string {
  const provider = preferences.apiProvider ?? 'openai';
  if (preferences.apiPresetId && preferences.apiPresetId !== 'custom_openai') {
    return `preset:${preferences.apiPresetId}`;
  }
  const host = tryExtractHostname(preferences.apiBaseUrl);
  if (provider === 'openai' && (!host || host === 'api.openai.com')) return 'preset:openai';
  if (provider === 'gemini' && (!host || host === 'generativelanguage.googleapis.com')) return 'preset:gemini';
  if (provider === 'anthropic' && (!host || host === 'api.anthropic.com')) return 'preset:anthropic';
  if (host) return `host:${host}`;
  return `provider:${provider}`;
}

export const STANDARD_AI_DATA_RECIPIENTS = [
  'OpenAI/Codex',
  'Google/Antigravity',
  'Anthropic/Claude',
  'Google/Gemini CLI',
  'OpenAI API',
  'Google/Gemini API',
  'Anthropic API'
] as const;

const STANDARD_RECIPIENT_SET = new Set<string>(STANDARD_AI_DATA_RECIPIENTS);
const CUSTOM_API_RECIPIENT_PATTERN =
  /^API \((?:localhost|127\.0\.0\.1|::1|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\)$/iu;

export function isValidAiDataRecipient(value: string): boolean {
  return STANDARD_RECIPIENT_SET.has(value) || CUSTOM_API_RECIPIENT_PATTERN.test(value);
}

export const extendedAiDataRecipientSchema = z
  .string()
  .min(1)
  .max(160)
  .refine(isValidAiDataRecipient, '未受支持的数据接收方标识');

export type DynamicAiDataRecipient = string;

/**
 * 动态解析当前 AI 配置对应的真实健康数据接收方：
 * - 既兼容传入完整 `ExtendedAiPreferences` 对象，也兼容旧调用传入 `modelId` 字符串。
 */
export function resolveAiDataRecipient(
  input: Partial<ExtendedAiPreferences> | string | null | undefined
): string {
  if (typeof input === 'string' || input === null || input === undefined) {
    return isLegacyAntigravityModel(input) ? 'Google/Antigravity' : 'OpenAI/Codex';
  }
  const mode = resolveEffectiveConnectionMode(input);
  if (mode === 'direct_api') {
    const provider = input.apiProvider ?? 'openai';
    const effectiveUrl = input.apiBaseUrl?.trim() || resolveDefaultApiBaseUrl(provider, input.apiPresetId);
    const host = tryExtractHostname(effectiveUrl);
    if (provider === 'openai' && (!host || host === 'api.openai.com')) {
      return 'OpenAI API';
    }
    if (provider === 'gemini' && (!host || host === 'generativelanguage.googleapis.com')) {
      return 'Google/Gemini API';
    }
    if (provider === 'anthropic' && (!host || host === 'api.anthropic.com')) {
      return 'Anthropic API';
    }
    if (host && isValidAiDataRecipient(`API (${host})`)) {
      return `API (${host})`;
    }
    return provider === 'gemini'
      ? 'Google/Gemini API'
      : provider === 'anthropic'
        ? 'Anthropic API'
        : 'OpenAI API';
  }

  const cliProvider = resolveEffectiveCliProvider(input);
  switch (cliProvider) {
    case 'antigravity':
      return 'Google/Antigravity';
    case 'claude_code':
      return 'Anthropic/Claude';
    case 'gemini_cli':
      return 'Google/Gemini CLI';
    case 'codex':
    default:
      return 'OpenAI/Codex';
  }
}

export function compatibleAiDataRecipientForModel(modelId: string | null | undefined): string {
  return resolveAiDataRecipient(modelId);
}

const DISALLOWED_LEGACY_NON_VISION_MODELS = new Set([
  'local-ocr',
  'legacy-ocr',
  'rule-only',
  'synthetic-other-model',
  'unknown-model'
]);

/**
 * 开放多模态模型原件直读校验：
 * 支持用户自由配置的任意合法多模态模型 ID（不再写死固定枚举拒绝新模型）。
 */
export function isSupportedMultimodalExtractionModel(
  modelId: string | null | undefined,
  reasoningEffort?: string | null
): boolean {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.length > 160 || /\s/u.test(trimmed)) return false;
  if (DISALLOWED_LEGACY_NON_VISION_MODELS.has(trimmed.toLowerCase())) return false;
  if (reasoningEffort !== undefined && reasoningEffort !== null) {
    return aiConnectionReasoningEffortSchema.safeParse(reasoningEffort).success;
  }
  return true;
}

export const extendedAccountProviderSchema = z.enum([
  'codex',
  'antigravity',
  'claude_code',
  'gemini_cli',
  'direct_api'
]);
export type ExtendedAccountProvider = z.infer<typeof extendedAccountProviderSchema>;

export const extendedJobRetryInputSchema = z
  .object({
    jobId: z.string().min(1).max(120),
    unknownRequestRecovery: z
      .object({
        attemptId: z.string().min(1).max(120)
      })
      .strict()
      .optional(),
    /** 当任务因切换 AI 服务导致接收方变更停在 waiting_user 时，显式确认新接收方并续跑。 */
    confirmedDataRecipient: extendedAiDataRecipientSchema.optional(),
    consentVersion: z.literal(1).optional()
  })
  .strict();

export type ExtendedJobRetryInput = z.infer<typeof extendedJobRetryInputSchema>;

export const saveAiApiKeyInputSchema = z
  .object({
    providerKey: z.string().trim().min(1).max(120),
    apiKey: z.string().trim().min(1).max(512)
  })
  .strict();

export type SaveAiApiKeyInput = z.infer<typeof saveAiApiKeyInputSchema>;

export const clearAiApiKeyInputSchema = z
  .object({
    providerKey: z.string().trim().min(1).max(120)
  })
  .strict();

export type ClearAiApiKeyInput = z.infer<typeof clearAiApiKeyInputSchema>;

export const testAiConnectionInputSchema = z
  .object({
    preferences: extendedAiPreferencesSchema,
    /** 用户在输入框刚填写但尚未保存的临时 API Key，仅用于当次连通性探针，不落盘。 */
    transientApiKey: z.string().trim().min(1).max(512).optional()
  })
  .strict();

export type TestAiConnectionInput = z.infer<typeof testAiConnectionInputSchema>;

export const aiConnectionTestResultSchema = z
  .object({
    ok: z.boolean(),
    latencyMs: z.number().int().nonnegative(),
    recipient: extendedAiDataRecipientSchema,
    modelId: z.string().min(1),
    message: z.string().min(1),
    errorCode: z.string().min(1).optional()
  })
  .strict();

export type AiConnectionTestResult = z.infer<typeof aiConnectionTestResultSchema>;

export const cliProviderStatusSchema = z
  .object({
    provider: aiCliProviderSchema,
    label: z.string().min(1),
    executableName: z.string().min(1),
    installed: z.boolean(),
    authenticated: z.boolean(),
    displayLabel: z.string().nullable(),
    statusHint: z.string().min(1)
  })
  .strict();

export type CliProviderStatus = z.infer<typeof cliProviderStatusSchema>;

const processNowIdSchema = z.string().min(1).max(120);

/** 扩展版手动处理入参契约：完整保留问题页、仅综合与日期纠错范围约束，同时支持双轨动态数据接收方。 */
export const extendedProcessNowInputSchema = z
  .object({
    consentVersion: z.literal(1),
    confirmedDataRecipient: extendedAiDataRecipientSchema,
    documentIds: z.array(processNowIdSchema).min(1).max(100).optional(),
    readingScope: z.literal('unresolved_pages').optional(),
    supplementPages: z
      .array(
        z
          .object({
            documentId: processNowIdSchema,
            pageNumbers: z
              .array(z.number().int().min(1).max(1_500))
              .min(1)
              .max(1_500)
              .refine((pages) => new Set(pages).size === pages.length, '补读页码不能重复')
          })
          .strict()
      )
      .min(1)
      .max(100)
      .optional(),
    assessmentPersonId: processNowIdSchema.refine((value) => !/\s/u.test(value), '成员标识不能包含空白').optional(),
    expectedAssessmentDataRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    purpose: z.literal('date_correction').optional(),
    dateCorrectionDocumentId: processNowIdSchema.optional(),
    expectedDateCorrectionDataRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
  })
  .strict()
  .refine(
    (input) =>
      input.readingScope === undefined ||
      (input.documentIds !== undefined && input.assessmentPersonId === undefined && input.purpose === undefined),
    {
      message: '问题页补读只适用于明确选中的报告',
      path: ['readingScope']
    }
  )
  .refine(
    (input) =>
      input.supplementPages === undefined ||
      (input.readingScope === 'unresolved_pages' &&
        new Set(input.supplementPages.map((item) => item.documentId)).size === input.supplementPages.length &&
        input.supplementPages.every((item) => input.documentIds?.includes(item.documentId))),
    {
      message: '补读页码必须对应本次明确选中的问题报告',
      path: ['supplementPages']
    }
  )
  .refine((input) => (input.assessmentPersonId === undefined) === (input.expectedAssessmentDataRevision === undefined), {
    message: '指定成员综合必须同时提交已确认的资料版本',
    path: ['expectedAssessmentDataRevision']
  })
  .refine(
    (input) =>
      input.documentIds === undefined ||
      (input.assessmentPersonId === undefined && input.expectedAssessmentDataRevision === undefined),
    {
      message: '指定报告与仅指定成员综合不能同时使用',
      path: ['assessmentPersonId']
    }
  )
  .refine(
    (input) =>
      input.purpose === 'date_correction'
        ? input.dateCorrectionDocumentId !== undefined &&
          input.expectedDateCorrectionDataRevision !== undefined &&
          input.documentIds === undefined &&
          input.assessmentPersonId === undefined
        : input.dateCorrectionDocumentId === undefined && input.expectedDateCorrectionDataRevision === undefined,
    {
      message: '日期纠错必须明确确认单份报告与当前资料版本，且不能混用其他任务用途',
      path: ['dateCorrectionDocumentId']
    }
  );

export type ExtendedProcessNowInput = z.infer<typeof extendedProcessNowInputSchema>;
