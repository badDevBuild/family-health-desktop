import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ANTIGRAVITY_MODEL_OPTIONS, aiModelOptionSchema, aiReasoningEffortSchema, isAntigravityModelId, runtimeTurnRecoverySchema,
  type RuntimeTurnRecovery, type RuntimeRecoveryDiagnostic, type AccountState, type AiModelOption } from '@contracts';
import { spawnCodexAppServer, type CodexRpcClient, type ProxyEnvOverrides, type RpcRecoveryOptions } from '@codex';
import { healthAccountFingerprint, stableHash } from '@core';
import {
  CLI_RECOMMENDED_MODELS,
  resolveAiDataRecipient,
  resolveDefaultApiBaseUrl,
  resolveEffectiveCliProvider,
  resolveEffectiveConnectionMode,
  resolveEffectiveModelId,
  resolveVaultProviderKey,
  type AiApiProvider,
  type AiCliProvider,
  type AiConnectionTestResult,
  type CliProviderRecommendedModel,
  type CliProviderStatus,
  type ExtendedAiPreferences
} from '../../../../packages/contracts/src/ai-connection.js';
import {
  ApiKeyVault,
  hasLocalCliAuthTrace,
  probeCliSubscriptionStatus,
  readDirectApiModelLimits,
  resolveCliExecutable,
  runCliSubscriptionTurn,
  runDirectMultimodalTurn,
  testDirectApiConnection,
  type CliSubscriptionTurnInput,
  type CliSubscriptionTurnResult,
  type DirectApiTurnInput,
  type DirectApiTurnResult,
  type JsonHttpTransport
} from './ai-providers/index.js';
import { createHealthThreadStartParams } from './codex-thread-config.js';
import { DEVICE_SLEEP_BEFORE_SEND, DEVICE_SLEEP_DIRECT_API_ABORTED, DEVICE_SLEEP_INTERRUPTED,
  HEALTH_MODEL_TURN_MAX_DURATION_MS, HEALTH_MODEL_TURN_TIMEOUT_MS,
  HEALTH_CONNECTION_RECOVERY_TIMEOUT_MS, HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT, HEALTH_STARTUP_RECEIPT_GRACE_MS } from './ai-runtime-policy.js';
import { restoreCodexOptionalFields, toCodexOutputSchema } from './structured-output-schema.js';
import { CodexTurnFailure, createCodexTurnFailure, getCodexTurnFailureDetails, isGatewayQueueRejection } from './codex-turn-failure.js';
import { StructuredOutputBudget } from './codex-output-budget.js';
import type { ModelTokenLimits } from './ai-request-budget.js';
import { estimateDirectApiReviewInputBytes, prepareDirectApiRequest } from './ai-providers/structured-review-request.js';
import { recordRuntimeLifecycle, safeRuntimeCloseCode } from './codex-runtime-diagnostics.js';
import { FairModelTurnScheduler, MAX_MODEL_TURN_CONCURRENCY, type ModelTurnRelease } from './model-turn-scheduler.js';
import {
  hasAntigravityLocalAuth,
  probeAntigravityCliAuth,
  resolveAntigravityExecutable,
  runAntigravityCliTurn,
  type AntigravityCliTurnInput,
  type AntigravityCliTurnResult
} from './antigravity-runtime.js';
import type { ReasoningTextDeltaNotification } from '../../../../schemas/codex/0.145.0/ts/v2/ReasoningTextDeltaNotification.js';
import type { ReasoningSummaryTextDeltaNotification } from '../../../../schemas/codex/0.145.0/ts/v2/ReasoningSummaryTextDeltaNotification.js';

type ResolvedRuntimeChannel =
  | {
      kind: 'direct_api';
      channelKey: string;
      apiProvider: AiApiProvider;
      baseUrl: string;
      modelId: string;
      vaultKey: string;
      preferences: ExtendedAiPreferences;
    }
  | {
      kind: 'cli';
      channelKey: AiCliProvider;
      cliProvider: AiCliProvider;
      modelId?: string;
    };

interface RuntimeClient extends EventEmitter {
  initialize(): Promise<unknown>;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  requestWithRecovery?<T = unknown>(method: string, params: unknown, recovery: RpcRecoveryOptions, timeoutMs?: number): Promise<T>;
  shutdown(): void;
}

export interface RuntimeOptions {
  executable: string | null;
  runtimeVersion: string | null;
  codexHome: string;
  workingDirectory: string;
  now?: () => Date;
  requestTimeoutMs?: number;
  startupRequestTimeoutMs?: number;
  createClient?: (options: { executable: string; codexHome: string; cwd: string; proxyEnv?: ProxyEnvOverrides }) => RuntimeClient;
  /** 可选官方 Antigravity CLI (agy) 路径与执行器，启用后支持 Gemini/Claude 全链路模型。 */
  antigravityExecutable?: string | null;
  antigravityEnabled?: boolean;
  antigravityHomeDir?: string;
  checkAntigravityAuth?: (executable: string) => Promise<boolean>;
  runAntigravityTurn?: (input: AntigravityCliTurnInput) => Promise<AntigravityCliTurnResult>;
  /** 双轨多兼容扩展：加密密钥库、默认偏好读取器、代理与自定义 CLI/API 执行器 */
  apiKeyVault?: ApiKeyVault;
  getAiPreferences?: () => ExtendedAiPreferences;
  claudeExecutable?: string | null;
  geminiExecutable?: string | null;
  cliHomeDir?: string;
  proxyEnv?: ProxyEnvOverrides | (() => ProxyEnvOverrides | undefined);
  resolveSystemProxy?: (targetUrl: string) => Promise<string | null>;
  directApiTransport?: JsonHttpTransport;
  runDirectApiTurn?: (input: DirectApiTurnInput) => Promise<DirectApiTurnResult>;
  runClaudeOrGeminiCliTurn?: (input: CliSubscriptionTurnInput) => Promise<CliSubscriptionTurnResult>;
  /** 可降低上限用于受限设备/隔离测试；生产默认自动从 4 路逐步提升到 10 路。 */
  maximumConcurrentTurns?: number;
}

interface AccountReadResponse {
  account: null | { type: 'apiKey' } | { type: 'chatgpt'; email: string | null; planType: string } | { type: 'amazonBedrock'; usesCodexManagedCredentials: boolean };
  requiresOpenaiAuth: boolean;
}

interface RateWindow {
  usedPercent: number;
  resetsAt: number | null;
}

interface RateLimitResponse {
  rateLimits?: { primary?: RateWindow | null; secondary?: RateWindow | null } | null;
}

interface LoginResponse {
  type: 'apiKey' | 'chatgpt' | 'chatgptDeviceCode' | 'chatgptAuthTokens' | 'amazonBedrock';
  loginId?: string;
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
}

interface TurnItem {
  id?: string;
  type: string;
  text?: string;
  phase?: string | null;
  action?: { type?: string } | null;
}

interface TurnCompleted {
  threadId: string;
  turn: { id: string; status: string; items: TurnItem[]; error: unknown };
}

interface ItemLifecycleNotification {
  threadId: string;
  turnId: string;
  item: TurnItem;
}

interface AgentMessageDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

// 与仓库 v2/ErrorNotification 字段对齐；原始 error 仅交给安全错误分类，不持久化。
interface ErrorNotification { threadId: string; turnId: string; willRetry: boolean; error: unknown }

interface CompletedTurnCapture {
  notification: TurnCompleted;
  completedMessages: TurnItem[];
  streamedMessages: TurnItem[];
  completedWebSearchItems: TurnItem[];
  tokenUsage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
  interruptionFailure: Error | null;
}

interface ActiveStructuredRun {
  channelKey: string;
  modelId: string;
  client: RuntimeClient | null;
  threadId: string | null;
  turn: { threadId: string; turnId: string } | null;
  fingerprint: string | null;
  interruptPromise: Promise<void> | null;
  scope: StructuredTurnScope | null;
  cancel(reason?: Error): void;
}

export interface StructuredTurnScope { jobId: string; attemptId: string }

export interface RuntimeTurnRecoveryHooks {
  read(): RuntimeTurnRecovery | null;
  save(state: RuntimeTurnRecovery): void;
  diagnostic(event: RuntimeRecoveryDiagnostic): void;
  lateReceipt?(threadId: string, turnId: string): void;
}

export const CODEX_MAX_CONCURRENT_STRUCTURED_TURNS = MAX_MODEL_TURN_CONCURRENCY;

export interface TurnMetrics {
  /** 历史兼容总耗时；只有 timingVersion=2 的 modelDurationMs 才表示真实模型阶段。 */
  durationMs: number;
  timingVersion?: 2;
  queueWaitMs?: number;
  runtimeSetupMs?: number;
  modelDurationMs?: number;
  totalDurationMs?: number;
  modelStartedAt?: string;
  webSearches: number;
  webPageOpens: number;
  webPageFinds: number;
  webSearchOtherActions: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

function webSearchMetrics(capture: CompletedTurnCapture): Pick<TurnMetrics,
  'webSearches' | 'webPageOpens' | 'webPageFinds' | 'webSearchOtherActions'> {
  // 完成通知和 item/completed 可能重复携带同一工具条目，只按 ID 计一次。
  const items = new Map<string, TurnItem>();
  for (const item of [...capture.notification.turn.items, ...capture.completedWebSearchItems]) {
    if (item.type === 'webSearch' && item.id) items.set(item.id, item);
  }
  const result = { webSearches: 0, webPageOpens: 0, webPageFinds: 0, webSearchOtherActions: 0 };
  for (const item of items.values()) {
    switch (item.action?.type) {
      case 'search': result.webSearches += 1; break;
      case 'openPage': result.webPageOpens += 1; break;
      case 'findInPage': result.webPageFinds += 1; break;
      default: result.webSearchOtherActions += 1;
    }
  }
  return result;
}

function latestAgentMessage(items: TurnItem[], phase: 'final_answer' | 'unphased'): TurnItem | undefined {
  return [...items].reverse().find((item) => item.type === 'agentMessage' && Boolean(item.text)
    && (phase === 'final_answer' ? item.phase === 'final_answer' : item.phase == null));
}

interface RuntimeModel {
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort: string;
  inputModalities: string[];
  isDefault: boolean;
}

interface ModelListResponse {
  data: RuntimeModel[];
  nextCursor: string | null;
}

function initialState(runtimeVersion: string | null, available: boolean): AccountState {
  return {
    provider: 'codex',
    status: available ? 'disconnected' : 'error',
    displayLabel: available ? null : 'Codex 运行时未安装',
    quota: { status: 'unknown', primaryUsedPercent: null, secondaryUsedPercent: null, resetsAt: null },
    runtimeVersion,
    lastCheckedAt: null
  };
}

function quotaState(response: RateLimitResponse | null): AccountState['quota'] {
  const window = (value: RateWindow | null | undefined): RateWindow | null => {
    if (!value || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
    const reset = typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt)
      && Number.isFinite(new Date(value.resetsAt * 1_000).getTime()) ? value.resetsAt : null;
    return { usedPercent: value.usedPercent, resetsAt: reset };
  };
  const primary = window(response?.rateLimits?.primary);
  const secondary = window(response?.rateLimits?.secondary);
  const used = [primary?.usedPercent, secondary?.usedPercent].filter((value): value is number => typeof value === 'number');
  const status = used.length === 0 ? 'unknown' : used.some((value) => value >= 100) ? 'exhausted' : used.some((value) => value >= 80) ? 'low' : 'available';
  const resetSeconds = [primary?.resetsAt, secondary?.resetsAt].filter((value): value is number => typeof value === 'number').sort((a, b) => a - b)[0];
  return {
    status,
    primaryUsedPercent: primary?.usedPercent ?? null,
    secondaryUsedPercent: secondary?.usedPercent ?? null,
    resetsAt: resetSeconds === undefined ? null : new Date(resetSeconds * 1_000).toISOString()
  };
}

/** 通知只作刷新信号；稳定键仅驻留当前连接内存，不进入账户状态或日志。 */
function rateLimitUpdateKey(notification: unknown): string {
  try {
    return JSON.stringify(notification, (_key, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) : value) ?? 'unavailable';
  } catch { return 'unavailable'; }
}

export class CodexRuntimeManager extends EventEmitter {
  private client: RuntimeClient | null = null;
  private startPromise: Promise<void> | null = null;
  private state: AccountState;
  private antigravityState: AccountState;
  private antigravityEnabled: boolean;
  private antigravityAuthenticated: boolean;
  private vault: ApiKeyVault | null;
  private readonly cliChannelStates = new Map<'claude_code' | 'gemini_cli', AccountState>();
  private readonly cliChannelEnabled = new Map<'claude_code' | 'gemini_cli', boolean>([
    ['claude_code', true],
    ['gemini_cli', true]
  ]);
  private readonly directApiRuntimeFailures = new Map<
    string,
    { status?: 'expired'; quotaExhausted?: boolean }
  >();
  private readonly modelLimits = new Map<string, { expires: number; result: Promise<ModelTokenLimits> }>();
  private readonly now: () => Date;
  private readonly createClient: NonNullable<RuntimeOptions['createClient']>;
  // 在初始化前占位；每次操作只删除自己的 token，旧回执不能释放另一份资料的并行名额。
  private readonly activeRuns = new Map<symbol, ActiveStructuredRun>();
  private readonly turnScheduler: FairModelTurnScheduler;
  private pendingLoginId: string | null = null;
  private loginTimer: NodeJS.Timeout | null = null;
  private accountReadInFlight: { client: RuntimeClient; promise: Promise<AccountState> } | null = null;
  private rateLimitUpdateGeneration = 0;
  private rateLimitRefreshBurst: { client: RuntimeClient; keys: Set<string>; dirty: boolean } | null = null;

  constructor(private readonly options: RuntimeOptions) {
    super();
    this.now = options.now ?? (() => new Date());
    this.vault = options.apiKeyVault ?? null;
    this.turnScheduler = new FairModelTurnScheduler(options.maximumConcurrentTurns ?? CODEX_MAX_CONCURRENT_STRUCTURED_TURNS);
    this.createClient = options.createClient ?? ((input) => spawnCodexAppServer(input).client);
    const codexAvailable = Boolean(options.executable && existsSync(options.executable));
    this.state = initialState(options.runtimeVersion, codexAvailable);
    this.antigravityEnabled = options.antigravityEnabled !== false;
    this.antigravityAuthenticated = Boolean(options.runAntigravityTurn)
      || hasAntigravityLocalAuth(options.antigravityHomeDir ? { homeDir: options.antigravityHomeDir } : {});
    this.antigravityState = this.initialAntigravityState();
  }

  getApiKeyVault(): ApiKeyVault {
    if (!this.vault) {
      this.vault = new ApiKeyVault({ storageDir: join(this.options.codexHome, 'vault') });
    }
    return this.vault;
  }

  private resolveProxyEnv(): ProxyEnvOverrides | undefined {
    return typeof this.options.proxyEnv === 'function' ? this.options.proxyEnv() : this.options.proxyEnv;
  }

  private resolveAntigravityBin(): string | null {
    return this.options.antigravityExecutable !== undefined
      ? (this.options.antigravityExecutable && existsSync(this.options.antigravityExecutable) ? this.options.antigravityExecutable : null)
      : resolveAntigravityExecutable();
  }

  private resolveCliBin(provider: 'claude_code' | 'gemini_cli'): string | null {
    const explicit = provider === 'claude_code' ? this.options.claudeExecutable : this.options.geminiExecutable;
    if (explicit !== undefined) {
      return explicit && existsSync(explicit) ? explicit : null;
    }
    return resolveCliExecutable(provider, this.options.cliHomeDir ? { homeDir: this.options.cliHomeDir } : {});
  }

  private hasAntigravityRuntime(): boolean {
    return Boolean(
      this.options.runAntigravityTurn ||
      (this.options.antigravityExecutable && existsSync(this.options.antigravityExecutable))
    );
  }

  private initialAntigravityState(): AccountState {
    const available = this.hasAntigravityRuntime();
    const canConnect = available && this.antigravityEnabled && this.antigravityAuthenticated;
    return {
      provider: 'antigravity',
      status: !available ? 'error' : canConnect ? 'connected' : 'disconnected',
      displayLabel: !available
        ? 'Antigravity CLI 未安装'
        : !this.antigravityAuthenticated && this.antigravityEnabled
          ? 'Antigravity CLI 未登录'
          : 'Antigravity CLI',
      quota: quotaState(null),
      runtimeVersion: available ? 'antigravity-cli' : null,
      lastCheckedAt: this.now().toISOString()
    };
  }

  private initialCliChannelState(provider: 'claude_code' | 'gemini_cli', authedOverride?: boolean): AccountState {
    const labelBase = provider === 'claude_code' ? 'Claude Code CLI' : 'Gemini CLI';
    const available = Boolean(this.options.runClaudeOrGeminiCliTurn || this.resolveCliBin(provider));
    const enabled = this.cliChannelEnabled.get(provider) !== false;
    const authed = authedOverride ?? (Boolean(this.options.runClaudeOrGeminiCliTurn)
      || hasLocalCliAuthTrace(provider, this.options.cliHomeDir ? { homeDir: this.options.cliHomeDir } : {}));
    const connected = available && enabled && authed;
    return {
      provider: provider as AccountState['provider'],
      status: !available ? 'error' : connected ? 'connected' : 'disconnected',
      displayLabel: !available
        ? `${labelBase} 未安装`
        : !authed && enabled
          ? `${labelBase} 未登录`
          : labelBase,
      quota: quotaState(null),
      runtimeVersion: available ? provider : null,
      lastCheckedAt: this.now().toISOString()
    };
  }

  private getOrInitCliChannelState(provider: 'claude_code' | 'gemini_cli'): AccountState {
    let existing = this.cliChannelStates.get(provider);
    if (!existing) {
      existing = this.initialCliChannelState(provider);
      this.cliChannelStates.set(provider, existing);
    }
    return existing;
  }

  private setCliChannelState(provider: 'claude_code' | 'gemini_cli', next: AccountState): void {
    this.cliChannelStates.set(provider, next);
    for (const run of this.activeRuns.values()) {
      if (
        run.channelKey === provider &&
        run.fingerprint &&
        (next.status !== 'connected' || healthAccountFingerprint(next) !== run.fingerprint)
      ) {
        run.cancel(new Error('CODEX_AUTH_REQUIRED'));
      }
    }
    this.emit('stateChanged', structuredClone(next));
  }

  private computeDirectApiState(channel: Extract<ResolvedRuntimeChannel, { kind: 'direct_api' }>): AccountState {
    const hasKey = this.getApiKeyVault().hasApiKey(channel.vaultKey);
    const failure = this.directApiRuntimeFailures.get(channel.vaultKey);
    const recipient = resolveAiDataRecipient(channel.preferences);
    return {
      provider: 'direct_api' as AccountState['provider'],
      status: !hasKey ? 'disconnected' : failure?.status === 'expired' ? 'expired' : 'connected',
      displayLabel: !hasKey ? '尚未填写 API 密钥' : `${recipient} · 已配置密钥`,
      quota: failure?.quotaExhausted ? { ...quotaState(null), status: 'exhausted' } : quotaState(null),
      runtimeVersion: 'https-direct',
      lastCheckedAt: this.now().toISOString()
    };
  }

  private resolveChannel(target?: string | ExtendedAiPreferences): ResolvedRuntimeChannel {
    if (target && typeof target === 'object') {
      if (resolveEffectiveConnectionMode(target) === 'direct_api') {
        const vaultKey = resolveVaultProviderKey(target);
        return {
          kind: 'direct_api',
          channelKey: `direct_api:${vaultKey}`,
          apiProvider: target.apiProvider ?? 'openai',
          baseUrl:
            target.apiBaseUrl?.trim() ||
            resolveDefaultApiBaseUrl(target.apiProvider ?? 'openai', target.apiPresetId),
          modelId: resolveEffectiveModelId(target),
          vaultKey,
          preferences: target
        };
      }
      const cliProvider = resolveEffectiveCliProvider(target);
      return {
        kind: 'cli',
        channelKey: cliProvider,
        cliProvider,
        modelId: resolveEffectiveModelId(target)
      };
    }

    if (typeof target === 'string') {
      if (isAntigravityModelId(target)) {
        return { kind: 'cli', channelKey: 'antigravity', cliProvider: 'antigravity', modelId: target };
      }
      if (this.options.getAiPreferences) {
        const currentPrefs = this.options.getAiPreferences();
        if (resolveEffectiveConnectionMode(currentPrefs) === 'direct_api') {
          return this.resolveChannel({ ...currentPrefs, modelId: target, model: target });
        }
        const cliProvider = resolveEffectiveCliProvider(currentPrefs);
        if (cliProvider !== 'codex') {
          return { kind: 'cli', channelKey: cliProvider, cliProvider, modelId: target };
        }
      }
      return { kind: 'cli', channelKey: 'codex', cliProvider: 'codex', modelId: target };
    }

    if (this.options.getAiPreferences) {
      const currentPrefs = this.options.getAiPreferences();
      if (
        resolveEffectiveConnectionMode(currentPrefs) === 'direct_api' ||
        resolveEffectiveCliProvider(currentPrefs) !== 'codex'
      ) {
        return this.resolveChannel(currentPrefs);
      }
    }
    return { kind: 'cli', channelKey: 'codex', cliProvider: 'codex' };
  }

  getState(target?: string | ExtendedAiPreferences): AccountState {
    const channel = this.resolveChannel(target);
    if (channel.kind === 'direct_api') {
      return structuredClone(this.computeDirectApiState(channel));
    }
    if (channel.cliProvider === 'antigravity') {
      return structuredClone(this.antigravityState);
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      return structuredClone(this.getOrInitCliChannelState(channel.cliProvider));
    }
    return structuredClone(this.state);
  }

  hasApiKey(target: string | ExtendedAiPreferences): boolean {
    const vaultKey = typeof target === 'string' ? target : resolveVaultProviderKey(target);
    return this.getApiKeyVault().hasApiKey(vaultKey);
  }

  saveApiKey(target: string | ExtendedAiPreferences, apiKey: string): AccountState {
    const vaultKey = typeof target === 'string' ? target : resolveVaultProviderKey(target);
    this.getApiKeyVault().setApiKey(vaultKey, apiKey);
    this.directApiRuntimeFailures.delete(vaultKey);
    const nextState = typeof target === 'object' ? this.getState(target) : this.getState();
    this.emit('stateChanged', structuredClone(nextState));
    return nextState;
  }

  clearApiKey(target: string | ExtendedAiPreferences): AccountState {
    const vaultKey = typeof target === 'string' ? target : resolveVaultProviderKey(target);
    this.getApiKeyVault().deleteApiKey(vaultKey);
    this.directApiRuntimeFailures.delete(vaultKey);
    const channelKey = `direct_api:${vaultKey}`;
    for (const run of this.activeRuns.values()) {
      if (run.channelKey === channelKey) {
        run.cancel(new Error('CODEX_AUTH_REQUIRED'));
      }
    }
    const nextState = typeof target === 'object' ? this.getState(target) : this.getState();
    this.emit('stateChanged', structuredClone(nextState));
    return nextState;
  }

  async listCliProviderStatuses(): Promise<CliProviderStatus[]> {
    const codexInstalled = Boolean(this.options.executable && existsSync(this.options.executable));
    const codexAuthed = this.state.status === 'connected';
    const codexStatus: CliProviderStatus = {
      provider: 'codex',
      label: 'OpenAI Codex（ChatGPT 会员）',
      executableName: 'codex',
      installed: codexInstalled,
      authenticated: codexAuthed,
      displayLabel: this.state.displayLabel,
      statusHint: !codexInstalled
        ? '内置 Codex 运行时未就绪（可切换至填写 API 接口）'
        : codexAuthed
          ? `已连接 ${this.state.displayLabel ?? 'ChatGPT 会员账号'}`
          : '点击登录即可连接您的 ChatGPT Plus / Pro 订阅账号'
    };

    const proxyEnv = this.resolveProxyEnv();
    const [claudeStatus, geminiStatus, agyStatus] = await Promise.all([
      probeCliSubscriptionStatus('claude_code', {
        ...(this.options.claudeExecutable !== undefined ? { explicitExecutable: this.options.claudeExecutable } : {}),
        ...(this.options.cliHomeDir ? { homeDir: this.options.cliHomeDir } : {}),
        workingDirectory: this.options.workingDirectory,
        ...(proxyEnv ? { proxyEnv } : {}),
        runCommandProbe: false
      }),
      probeCliSubscriptionStatus('gemini_cli', {
        ...(this.options.geminiExecutable !== undefined ? { explicitExecutable: this.options.geminiExecutable } : {}),
        ...(this.options.cliHomeDir ? { homeDir: this.options.cliHomeDir } : {}),
        workingDirectory: this.options.workingDirectory,
        ...(proxyEnv ? { proxyEnv } : {}),
        runCommandProbe: false
      }),
      probeCliSubscriptionStatus('antigravity', {
        ...(this.options.antigravityExecutable !== undefined ? { explicitExecutable: this.options.antigravityExecutable } : {}),
        ...(this.options.antigravityHomeDir ? { homeDir: this.options.antigravityHomeDir } : {}),
        workingDirectory: this.options.workingDirectory,
        ...(proxyEnv ? { proxyEnv } : {}),
        runCommandProbe: false
      })
    ]);

    return [codexStatus, claudeStatus, geminiStatus, agyStatus];
  }

  async testConnection(
    preferences: ExtendedAiPreferences,
    transientApiKey?: string
  ): Promise<AiConnectionTestResult> {
    const recipient = resolveAiDataRecipient(preferences);
    const modelId = resolveEffectiveModelId(preferences);
    const channel = this.resolveChannel(preferences);
    if (channel.kind === 'direct_api') {
      const effectiveKey = transientApiKey?.trim() || this.getApiKeyVault().getApiKey(channel.vaultKey);
      if (!effectiveKey) {
        return {
          ok: false,
          latencyMs: 0,
          recipient,
          modelId,
          message: '请先填写 API Key 后再点击测试连接。',
          errorCode: 'MISSING_API_KEY'
        };
      }
      const result = await testDirectApiConnection({
        preferences,
        apiKey: effectiveKey,
        ...(this.options.directApiTransport ? { transport: this.options.directApiTransport } : {}),
        ...(this.options.resolveSystemProxy ? { resolveSystemProxy: this.options.resolveSystemProxy } : {})
      });
      if (result.ok && !transientApiKey) {
        this.directApiRuntimeFailures.delete(channel.vaultKey);
      }
      return result;
    }

    const startedAt = Date.now();
    try {
      const state = await this.refreshAccount(preferences);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      if (state.status === 'connected') {
        return {
          ok: true,
          latencyMs,
          recipient,
          modelId,
          message: `已就绪（${state.displayLabel ?? recipient}）`
        };
      }
      return {
        ok: false,
        latencyMs,
        recipient,
        modelId,
        message:
          state.status === 'error'
            ? '尚未检测到该命令行工具，请先安装或改用「直接填写 API 接口」。'
            : '尚未完成账号登录，请先完成授权登录。',
        errorCode: state.status === 'error' ? 'CLI_NOT_INSTALLED' : 'CLI_NOT_AUTHENTICATED'
      };
    } catch {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - startedAt),
        recipient,
        modelId,
        message: '未能连接该订阅工具，请确认工具已安装并登录。',
        errorCode: 'CLI_PROBE_FAILED'
      };
    }
  }

  /** 用户在官方 CLI 完成登录/处理额度后，显式允许本应用再次尝试。 */
  enableAntigravity(): AccountState {
    if (!this.hasAntigravityRuntime()) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    this.antigravityEnabled = true;
    if (this.options.runAntigravityTurn) {
      this.antigravityAuthenticated = true;
    } else {
      this.antigravityAuthenticated = hasAntigravityLocalAuth(
        this.options.antigravityHomeDir ? { homeDir: this.options.antigravityHomeDir } : {}
      );
    }
    this.setAntigravityState(this.initialAntigravityState());
    return structuredClone(this.antigravityState);
  }

  private setAntigravityState(next: AccountState): void {
    this.antigravityState = next;
    for (const run of this.activeRuns.values()) {
      if (run.channelKey === 'antigravity' && run.fingerprint
        && (next.status !== 'connected' || healthAccountFingerprint(next) !== run.fingerprint)) {
        run.cancel(new Error('CODEX_AUTH_REQUIRED'));
      }
    }
    this.emit('stateChanged', structuredClone(next));
  }

  getModelConcurrencyState(): ReturnType<FairModelTurnScheduler['getState']> {
    return this.turnScheduler.getState();
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.client) return;
    const starting = this.startInternal();
    this.startPromise = starting;
    try {
      await starting;
    } finally {
      if (this.startPromise === starting) this.startPromise = null;
    }
  }

  async refreshAccount(target?: string | ExtendedAiPreferences): Promise<AccountState> {
    const channel = this.resolveChannel(target);
    if (channel.kind === 'direct_api') {
      const state = this.computeDirectApiState(channel);
      this.emit('stateChanged', structuredClone(state));
      return structuredClone(state);
    }
    if (channel.cliProvider === 'antigravity') {
      const executable = this.resolveAntigravityBin();
      if (!this.options.runAntigravityTurn && executable && this.antigravityEnabled) {
        const hadExplicitFailure =
          this.antigravityState.status === 'expired' || this.antigravityState.quota.status === 'exhausted';
        if (!hadExplicitFailure) {
          const proxyEnv = this.resolveProxyEnv();
          this.antigravityAuthenticated = this.options.checkAntigravityAuth
            ? await this.options.checkAntigravityAuth(executable)
            : await probeAntigravityCliAuth(executable, {
                ...(this.options.antigravityHomeDir ? { homeDir: this.options.antigravityHomeDir } : {}),
                workingDirectory: this.options.workingDirectory,
                ...(proxyEnv ? { proxyEnv } : {})
              });
        }
      }
      const next = this.initialAntigravityState();
      // 文件存在不能证明登录/额度恢复；只有显式重试才清除真实调用得到的失败。
      if (next.status === 'connected' && this.antigravityState.status !== 'error') {
        if (this.antigravityState.status === 'expired') {
          next.status = 'expired';
        }
        if (this.antigravityState.quota.status === 'exhausted') {
          next.quota = this.antigravityState.quota;
        }
      }
      this.setAntigravityState(next);
      return this.getState(target);
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      const prev = this.getOrInitCliChannelState(channel.cliProvider);
      let authed: boolean | undefined;
      if (!this.options.runClaudeOrGeminiCliTurn && this.cliChannelEnabled.get(channel.cliProvider) !== false) {
        const proxyEnv = this.resolveProxyEnv();
        const probed = await probeCliSubscriptionStatus(channel.cliProvider, {
          ...(channel.cliProvider === 'claude_code' && this.options.claudeExecutable !== undefined
            ? { explicitExecutable: this.options.claudeExecutable }
            : {}),
          ...(channel.cliProvider === 'gemini_cli' && this.options.geminiExecutable !== undefined
            ? { explicitExecutable: this.options.geminiExecutable }
            : {}),
          ...(this.options.cliHomeDir ? { homeDir: this.options.cliHomeDir } : {}),
          workingDirectory: this.options.workingDirectory,
          ...(proxyEnv ? { proxyEnv } : {})
        });
        authed = probed.authenticated;
      }
      const next = this.initialCliChannelState(channel.cliProvider, authed);
      if (next.status === 'connected' && prev.status === 'expired') {
        next.status = 'expired';
      }
      if (next.status === 'connected' && prev.quota.status === 'exhausted') {
        next.quota = prev.quota;
      }
      this.setCliChannelState(channel.cliProvider, next);
      return this.getState(target);
    }
    await this.start();
    if (!this.client) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    return this.readAccountForClient(this.client);
  }

  private readAccountForClient(client: RuntimeClient): Promise<AccountState> {
    if (this.client !== client) return Promise.reject(new Error('CODEX_RUNTIME_EXITED'));
    if (this.accountReadInFlight?.client === client) return this.accountReadInFlight.promise;
    // 先登记共享 promise 再发送 RPC，读取过程中同步到达的通知也不能递归发起新读取。
    const promise = Promise.resolve().then(() => this.performAccountReadForClient(client)).catch((error: unknown) => {
      if (this.client === client) this.setState({ ...this.state, quota: quotaState(null), lastCheckedAt: this.now().toISOString() });
      throw error;
    });
    const flight = { client, promise };
    this.accountReadInFlight = flight;
    const clear = () => { if (this.accountReadInFlight === flight) this.accountReadInFlight = null; };
    void promise.then(clear, clear);
    return promise;
  }

  private async performAccountReadForClient(client: RuntimeClient): Promise<AccountState> {
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    const rateLimitGeneration = this.rateLimitUpdateGeneration;
    const account = await client.request<AccountReadResponse>('account/read', { refreshToken: false });
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    let rates: RateLimitResponse | null = null;
    if (account.account) {
      try {
        rates = await client.request<RateLimitResponse>('account/rateLimits/read');
      } catch {
        rates = null;
      }
    }
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    const displayLabel = account.account?.type === 'chatgpt'
      ? account.account.email ?? `ChatGPT ${account.account.planType}`
      : account.account?.type === 'apiKey' ? 'OpenAI API Key' : account.account?.type === 'amazonBedrock' ? 'Amazon Bedrock' : null;
    this.setState({
      provider: 'codex',
      status: account.account ? 'connected' : 'disconnected',
      displayLabel,
      // 该 RPC 启动后若已有新额度信号，旧快照不能被当成通知之后的 fresh available。
      quota: rateLimitGeneration === this.rateLimitUpdateGeneration ? quotaState(rates) : quotaState(null),
      runtimeVersion: this.options.runtimeVersion,
      lastCheckedAt: this.now().toISOString()
    });
    return this.getState();
  }

  private refreshRateLimitsAfterNotification(client: RuntimeClient, notification: unknown): void {
    if (this.client !== client) return;
    const key = rateLimitUpdateKey(notification);
    const running = this.rateLimitRefreshBurst;
    if (running?.client === client) {
      if (running.keys.has(key)) return;
      running.keys.add(key);
      running.dirty = true;
      this.rateLimitUpdateGeneration += 1;
      return;
    }
    this.rateLimitUpdateGeneration += 1;
    const burst = { client, keys: new Set([key]), dirty: false };
    this.rateLimitRefreshBurst = burst;
    void Promise.resolve().then(async () => {
      // 不能把通知前已经开始的 RPC 当成本次 fresh；等旧读结束后再读取。
      const earlierRead = this.accountReadInFlight;
      if (earlierRead?.client === client) await earlierRead.promise.catch(() => undefined);
      // 一个通知 burst 最多两次 fresh 读取；新变化仅获得一次有限尾随，避免回路。
      for (let read = 0; read < 2 && this.client === client; read += 1) {
        burst.dirty = false;
        await this.readAccountForClient(client).catch(() => undefined);
        if (!burst.dirty) break;
      }
      if (burst.dirty && this.client === client) {
        this.setState({ ...this.state, quota: quotaState(null), lastCheckedAt: this.now().toISOString() });
      }
    }).finally(() => {
      // 去重只限这次 burst，未来相同的 sparse 信号仍可启动新的 fresh 读取。
      if (this.rateLimitRefreshBurst === burst) this.rateLimitRefreshBurst = null;
    });
  }

  async startLogin(target?: string | ExtendedAiPreferences): Promise<{ loginId: string; authUrl: string } | null> {
    const channel = this.resolveChannel(target);
    if (channel.kind === 'direct_api') {
      return null;
    }
    if (channel.cliProvider === 'antigravity') {
      if (!this.hasAntigravityRuntime()) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      this.antigravityEnabled = true;
      const exec = this.resolveAntigravityBin();
      if (this.options.runAntigravityTurn) {
        this.antigravityAuthenticated = true;
      } else if (exec) {
        const proxyEnv = this.resolveProxyEnv();
        this.antigravityAuthenticated = this.options.checkAntigravityAuth
          ? await this.options.checkAntigravityAuth(exec)
          : await probeAntigravityCliAuth(exec, {
              ...(this.options.antigravityHomeDir ? { homeDir: this.options.antigravityHomeDir } : {}),
              workingDirectory: this.options.workingDirectory,
              ...(proxyEnv ? { proxyEnv } : {})
            });
      }
      this.setAntigravityState(this.initialAntigravityState());
      return null;
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      this.cliChannelEnabled.set(channel.cliProvider, true);
      const authed = this.options.runClaudeOrGeminiCliTurn ? true : undefined;
      this.setCliChannelState(channel.cliProvider, this.initialCliChannelState(channel.cliProvider, authed));
      await this.refreshAccount(target);
      return null;
    }
    return this.startChatGptLogin();
  }

  async startChatGptLogin(): Promise<{ loginId: string; authUrl: string }> {
    await this.start();
    if (!this.client) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    const client = this.client;
    this.setState({ ...this.state, status: 'connecting', lastCheckedAt: this.now().toISOString() });
    let response: LoginResponse;
    try {
      response = await client.request<LoginResponse>('account/login/start', {
        type: 'chatgpt',
        useHostedLoginSuccessPage: true,
        appBrand: 'chatgpt'
      });
    } catch (error) {
      if (this.client === client) this.setState({ ...this.state, status: 'error', displayLabel: '无法启动登录流程' });
      throw error;
    }
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    if (response.type !== 'chatgpt' || !response.loginId || !response.authUrl) {
      this.setState({ ...this.state, status: 'error', displayLabel: '登录流程不可用' });
      throw new Error('CODEX_LOGIN_RESPONSE_INVALID');
    }
    this.setPendingLogin(response.loginId);
    return { loginId: response.loginId, authUrl: response.authUrl };
  }

  async cancelLogin(loginId: string): Promise<void> {
    if (!this.client) return;
    const client = this.client;
    await client.request('account/login/cancel', { loginId });
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    if (this.pendingLoginId === loginId) this.clearPendingLogin();
    await this.refreshAccount();
  }

  async logout(target?: string | ExtendedAiPreferences): Promise<AccountState> {
    const channel = this.resolveChannel(target);
    if (channel.kind === 'direct_api') {
      return this.clearApiKey(channel.preferences);
    }
    if (channel.cliProvider === 'antigravity') {
      this.antigravityEnabled = false;
      this.setAntigravityState(this.initialAntigravityState());
      return this.getState(target);
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      this.cliChannelEnabled.set(channel.cliProvider, false);
      this.setCliChannelState(channel.cliProvider, this.initialCliChannelState(channel.cliProvider));
      return this.getState(target);
    }
    await this.start();
    if (!this.client) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    const client = this.client;
    this.clearPendingLogin();
    await client.request('account/logout');
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    return this.refreshAccount();
  }

  async getModelTokenLimits(preferences: ExtendedAiPreferences): Promise<ModelTokenLimits> {
    const channel = this.resolveChannel(preferences);
    if (channel.kind !== 'direct_api') return {};
    const apiKey = this.getApiKeyVault().getApiKey(channel.vaultKey);
    if (!apiKey) return {};
    const key = stableHash([channel.apiProvider, channel.baseUrl, channel.modelId, apiKey]);
    const now = this.now().getTime();
    const cached = this.modelLimits.get(key);
    if (cached && cached.expires > now) return cached.result;
    for (const [id, entry] of this.modelLimits) if (entry.expires <= now) this.modelLimits.delete(id);
    const result = readDirectApiModelLimits({ aiPreferences: channel.preferences, apiKey,
      transport: this.options.directApiTransport, resolveSystemProxy: this.options.resolveSystemProxy }).then(limits => ({
      ...limits,
      estimateReviewInputBytes: input => estimateDirectApiReviewInputBytes(channel.apiProvider, input)
    } satisfies ModelTokenLimits));
    this.modelLimits.set(key, { expires: now + 5 * 60_000, result });
    return result;
  }

  async listModels(preferences?: ExtendedAiPreferences): Promise<AiModelOption[]> {
    const channel = preferences ? this.resolveChannel(preferences) : this.resolveChannel();
    const defaultEfforts = [
      { reasoningEffort: 'low' as const, description: '快速响应' },
      { reasoningEffort: 'medium' as const, description: '平衡速度与深度' },
      { reasoningEffort: 'high' as const, description: '深度分析（推荐）' }
    ];
    if (channel.kind === 'direct_api') {
      const currentModel = channel.modelId;
      return [
        aiModelOptionSchema.parse({
          id: currentModel,
          displayName: currentModel,
          description: `${resolveAiDataRecipient(channel.preferences)} 直连模型`,
          supportedReasoningEfforts: defaultEfforts,
          defaultReasoningEffort: 'high',
          isDefault: true
        })
      ];
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      return CLI_RECOMMENDED_MODELS[channel.cliProvider].map((rec: CliProviderRecommendedModel, idx: number) =>
        aiModelOptionSchema.parse({
          id: rec.id,
          displayName: rec.displayName,
          description: rec.description,
          supportedReasoningEfforts: defaultEfforts,
          defaultReasoningEffort: 'high',
          isDefault: idx === 0
        })
      );
    }
    const appendAntigravityModels = (base: AiModelOption[]): AiModelOption[] => {
      if (!this.hasAntigravityRuntime()) return base;
      const existingIds = new Set(base.map((item) => item.id));
      return [
        ...base,
        ...ANTIGRAVITY_MODEL_OPTIONS
          .filter((item) => !existingIds.has(item.id))
          .map((item) => aiModelOptionSchema.parse(item))
      ];
    };
    try {
      await this.start();
    } catch (error) {
      if (this.hasAntigravityRuntime()) return appendAntigravityModels([]);
      throw error;
    }
    if (!this.client) {
      if (this.hasAntigravityRuntime()) return appendAntigravityModels([]);
      throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    }
    const models: RuntimeModel[] = [];
    let cursor: string | null = null;
    do {
      const response: ModelListResponse = await this.client.request<ModelListResponse>('model/list', {
        cursor,
        limit: 100,
        includeHidden: false
      });
      models.push(...response.data);
      cursor = response.nextCursor;
    } while (cursor);

    const codexModels = models.flatMap((model) => {
      if (model.hidden || !model.inputModalities.includes('text') || !model.inputModalities.includes('image')) return [];
      const supportedReasoningEfforts = model.supportedReasoningEfforts.flatMap((option) => {
        const parsed = aiReasoningEffortSchema.safeParse(option.reasoningEffort);
        return parsed.success ? [{ reasoningEffort: parsed.data, description: option.description }] : [];
      });
      if (supportedReasoningEfforts.length === 0) return [];
      const defaultEffort = aiReasoningEffortSchema.safeParse(model.defaultReasoningEffort);
      return [aiModelOptionSchema.parse({
        id: model.model,
        displayName: model.displayName,
        description: model.description,
        supportedReasoningEfforts,
        defaultReasoningEffort: defaultEffort.success && supportedReasoningEfforts.some((item) => item.reasoningEffort === defaultEffort.data)
          ? defaultEffort.data
          : supportedReasoningEfforts[0]!.reasoningEffort,
        isDefault: model.isDefault
      })];
    });
    return appendAntigravityModels(codexModels);
  }

  async runStructuredTurn<T>(input: {
    prompt: string;
    imagePaths?: string[];
    outputSchema: Record<string, unknown>;
    maxOutputTokens?: number;
    originalReadingDocumentId?: string;
    aiPreferences: ExtendedAiPreferences;
    allowWebSearch?: boolean;
    timeoutMs?: number;
    expectedAccountFingerprint?: string;
    runScope?: StructuredTurnScope;
    /** 获得名额之后、实际发送之前重验授权和任务状态；不将此回调传给模型。 */
    assertExecutionActive?: () => void;
    /** 只控制新发送，不丢弃另一任务已成功返回、仍有效的结果。 */
    assertRequestAllowed?: () => void;
    /** 名额交给下一位之前同步通知执行器，限流/写满不能让等待者抢先发送。 */
    onRequestFailure?: (error: unknown) => void;
    /** 仅本机工作区留存真实完整输出；终态及账户已核实，在解析/归一前调用，不传给模型。 */
    onCompletedResponse?: (response: { threadId: string; turnId: string; rawOutput: string }) => void;
    recovery?: RuntimeTurnRecoveryHooks;
    /** 只取回旧回包或核实旧状态，绝不启动新轮次；用于未完成复核的容量重分组。 */
    resumeOnly?: boolean;
  }): Promise<{ threadId: string; turnId: string; output: T; metrics: TurnMetrics }> {
    const startedAtMs = Date.now();
    let cancelled: Error | null = null;
    let completion: ReturnType<CodexRuntimeManager['waitForTurn']> | null = null;
    let releasePermit: ModelTurnRelease | null = null;
    let permitGrantedAtMs: number;
    let modelStartedAtMs: number;
    let successfullyCompleted = false;
    let directApiSending = false;
    const controller = new AbortController();
    // 整次操作在初始化和首个 RPC 前就占有独立取消引用；旧操作只能清自己的代际。
    const cancelRun = (reason?: Error) => {
      if (cancelled) return;
      cancelled = reason?.message === DEVICE_SLEEP_INTERRUPTED && channel.kind === 'direct_api' && !directApiSending
        ? new Error(DEVICE_SLEEP_BEFORE_SEND) : reason ?? new Error('CODEX_RUNTIME_EXITED');
      controller.abort(cancelled);
      completion?.cancel(cancelled);
      // 连接退出由进程关闭终止全部轮次，不向已退出的连接追加 RPC。
      if (run.client && this.client === run.client && run.turn && cancelled.message !== 'CODEX_RUNTIME_EXITED') {
        run.interruptPromise = run.client.request('turn/interrupt', run.turn).then(() => undefined, () => undefined);
      }
    };
    const token = Symbol('structured-turn');
    const channel = this.resolveChannel(input.aiPreferences);
    const effectiveModelId = resolveEffectiveModelId(input.aiPreferences);
    const account = this.getState(input.aiPreferences);
    const run: ActiveStructuredRun = {
      channelKey: channel.channelKey,
      modelId: effectiveModelId,
      client: null,
      threadId: null,
      turn: null,
      fingerprint: input.expectedAccountFingerprint ?? (account.status === 'connected' && account.displayLabel
        ? healthAccountFingerprint(account) : null),
      interruptPromise: null,
      scope: input.runScope ?? null,
      cancel: cancelRun
    };
    this.activeRuns.set(token, run);
    try {
    releasePermit = await this.turnScheduler.acquire(input.runScope?.jobId ?? 'unscoped', controller.signal);
    permitGrantedAtMs = Date.now();
    if (cancelled) throw cancelled;
    input.assertExecutionActive?.();
    input.assertRequestAllowed?.();
    if (channel.kind === 'direct_api') {
      return await this.runExternalStructuredTurn<T>(input, channel, {
        startedAtMs,
        permitGrantedAtMs,
        controller,
        run,
        markSending: () => { directApiSending = true; },
        getCancelled: () => cancelled,
        markSuccess: () => { successfullyCompleted = !input.resumeOnly; }
      });
    }
    if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
      return await this.runExternalStructuredTurn<T>(
        input,
        { ...channel, cliProvider: channel.cliProvider },
        {
          startedAtMs,
          permitGrantedAtMs,
          controller,
          run,
          getCancelled: () => cancelled,
          markSuccess: () => { successfullyCompleted = !input.resumeOnly; }
        }
      );
    }
    if (channel.cliProvider === 'antigravity') {
      return await this.runAntigravityStructuredTurn<T>(input, {
        startedAtMs,
        permitGrantedAtMs,
        controller,
        run,
        getCancelled: () => cancelled,
        markSuccess: () => { successfullyCompleted = !input.resumeOnly; }
      });
    }
    await this.start();
    if (cancelled) throw cancelled;
    if (!this.client) throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    const client = this.client;
    run.client = client;
    this.assertExpectedAccountFingerprint(input.expectedAccountFingerprint);
    if (this.state.status !== 'connected') throw new Error('CODEX_AUTH_REQUIRED');
    // 即使旧调用未传冻结键，也把本轮绑定到开始时实际连接的帐号。
    run.fingerprint = input.expectedAccountFingerprint
      ?? stableHash({ provider: 'codex-chatgpt', displayLabel: this.state.displayLabel });
    const allowWebSearch = input.allowWebSearch === true;
    input.assertExecutionActive?.();
    input.assertRequestAllowed?.();
    let recoveryState = input.recovery?.read() ?? null;
    const persist = (next: RuntimeTurnRecovery) => {
      input.assertExecutionActive?.();
      const checked = runtimeTurnRecoverySchema.parse(next);
      input.recovery?.save(checked); recoveryState = checked;
    };
    const diagnostic = (event: RuntimeRecoveryDiagnostic) => {
      // 诊断不替代正常授权和接纳事务；关闭/撤权后不能靠迟到日志写生产库。
      try { input.assertExecutionActive?.(); input.recovery?.diagnostic(event); } catch { /* 保留原始执行/传输错误。 */ }
    };
    const resumeFailure = (turn: TurnCompleted['turn'], interruption?: Error | null): Error => {
      const failure = interruption ?? createCodexTurnFailure({ threadId: recoveryState!.threadId!,
        turnId: turn.id, status: turn.status, error: turn.error });
      const detail = getCodexTurnFailureDetails(failure);
      // 查询发现的认证/额度等真实失败照常阻塞，不能借重分组绕过派发暂停。
      if (detail?.httpStatus !== undefined || detail && !['CODEX_OUTPUT_LIMIT_EXCEEDED',
        'CODEX_CONNECTION_FAILED', 'CODEX_TURN_FAILED', 'CODEX_TURN_INTERRUPTED'].includes(detail.code)) return failure;
      return new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    };
    const startup = <R>(method: 'thread/start' | 'turn/start', params: unknown,
      extra: Pick<RpcRecoveryOptions, 'receiptFromNotification' | 'onLateResult'> = {}): Promise<R> => {
      const recovery: RpcRecoveryOptions = { lateReplyMs: HEALTH_STARTUP_RECEIPT_GRACE_MS,
        signal: controller.signal, ...extra, onLifecycle: event => {
          if (event.phase === 'sent') { input.assertExecutionActive?.(); input.assertRequestAllowed?.(); }
          diagnostic({ kind: `startup_${event.phase}`, method, requestId: event.requestId,
            elapsedMs: Math.min(event.elapsedMs, 86_400_000), count: 0,
            threadId: recoveryState?.threadId ?? null, turnId: recoveryState?.turnId ?? null, failureCode: null });
        } };
      return client.requestWithRecovery
        ? client.requestWithRecovery<R>(method, params, recovery, this.options.startupRequestTimeoutMs)
        : client.request<R>(method, params, this.options.startupRequestTimeoutMs);
    };
    if (input.resumeOnly && (!recoveryState || recoveryState.phase === 'superseded'
      || recoveryState.phase === 'turn_terminal' && recoveryState.terminalStatus !== 'completed')) {
      throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    }
    if (recoveryState?.phase === 'superseded') throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    // 不明发送状态只能读取原 thread 核实；重启或普通重试不能自动变成新 turn/start。
    let resuming = recoveryState !== null && (['turn_starting', 'turn_running', 'retry_authorized'].includes(recoveryState.phase)
      || recoveryState.phase === 'turn_terminal' && recoveryState.terminalStatus === 'completed');
    let recoveredTurn: TurnCompleted['turn'] | undefined;
    if (resuming) {
      const threadId = recoveryState!.threadId!;
      diagnostic({ kind: 'state_probe', method: 'thread/read', requestId: null, elapsedMs: 0, count: 0,
        threadId, turnId: recoveryState!.turnId, failureCode: null });
      await this.verifyExpectedAccountFingerprint(run.fingerprint, client);
      run.threadId = threadId;
      if (recoveryState!.turnId) run.turn = { threadId, turnId: recoveryState!.turnId! };
      // 查询期间也可能收到真实终态。先订阅，再读状态，避免把已完成轮次误当未知或继续等。
      completion = this.waitForTurn(threadId, input.timeoutMs ?? this.options.requestTimeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS,
        { initial: recoveryState, diagnostic,
          saveConnection: fields => { if (recoveryState) persist({ ...recoveryState, ...fields }); } });
      void completion.promise.catch(() => undefined);
      try {
        const read = await client.request<{ thread: { id: string; turns?: TurnCompleted['turn'][] } }>('thread/read', { threadId, includeTurns: true });
        const turns = read?.thread?.id === threadId ? read.thread.turns : undefined;
        if (Array.isArray(turns) && turns.length === 1 && (!recoveryState!.turnId || turns[0]!.id === recoveryState!.turnId)) {
          recoveredTurn = turns[0];
        }
      } catch { /* 读不到原会话不等于服务未接受请求。 */ }
      recoveredTurn = completion.observedCompletion(recoveryState!.turnId)?.turn ?? recoveredTurn;
      if (cancelled) throw cancelled;
      input.assertExecutionActive?.();
      input.assertRequestAllowed?.();
      if (!recoveredTurn?.id || !Array.isArray(recoveredTurn.items)
        || !['inProgress', 'completed', 'failed', 'interrupted'].includes(recoveredTurn.status)) {
        diagnostic({ kind: 'state_unknown', method: 'thread/read', requestId: null, elapsedMs: 0, count: 0,
          threadId, turnId: recoveryState!.turnId, failureCode: null });
        // 仅明确确认过的单次恢复可重发；普通重试、自动唤醒和缺失状态仍然停止。
        if (recoveryState!.phase !== 'retry_authorized') throw new Error('CODEX_START_STATE_UNKNOWN');
        if (input.resumeOnly) {
          // 已先查询原请求；明确恢复授权允许重分组，但未知仍是未知，不能写成 failed。
          persist({ ...recoveryState!, phase: 'superseded' });
          diagnostic({ kind: 'state_superseded', method: 'thread/read', requestId: null, elapsedMs: 0, count: 0,
            threadId, turnId: recoveryState!.turnId, failureCode: null });
          throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
        }
        recoveredTurn = undefined;
        resuming = false;
      } else if (recoveryState!.phase === 'retry_authorized' && ['failed', 'interrupted'].includes(recoveredTurn.status)) {
        persist({ ...recoveryState!, phase: 'turn_terminal', turnId: recoveredTurn.id,
          terminalStatus: recoveredTurn.status as 'failed' | 'interrupted' });
        if (input.resumeOnly) throw resumeFailure(recoveredTurn);
        recoveredTurn = undefined;
        resuming = false;
      }
      if (!resuming) {
        completion.cancel(); completion = null;
        run.threadId = null; run.turn = null;
      }
    }
    let threadId: string;
    if (resuming) threadId = recoveryState!.threadId!;
    else {
      if (input.resumeOnly) throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
      if ((recoveryState?.threadStarts ?? 0) >= 3 || (recoveryState?.turnStarts ?? 0) >= 3) throw new Error('CODEX_START_RECOVERY_EXHAUSTED');
      persist({ version: 1, phase: 'thread_starting', threadStarts: (recoveryState?.threadStarts ?? 0) + 1,
        turnStarts: recoveryState?.turnStarts ?? 0, threadId: null, turnId: null,
        turnStartedAt: recoveryState?.turnStartedAt ?? null, terminalStatus: null,
        connectionErrorCount: recoveryState?.connectionErrorCount ?? 0, connectionRecoveryStartedAt: null });
      const thread = await startup<{ thread: { id: string } }>('thread/start', createHealthThreadStartParams({
        workingDirectory: this.options.workingDirectory,
        aiPreferences: {
          modelId: effectiveModelId,
          reasoningEffort: input.aiPreferences.reasoningEffort,
          ...(input.aiPreferences.webSearchEnabled !== undefined
            ? { webSearchEnabled: input.aiPreferences.webSearchEnabled }
            : {})
        },
        allowWebSearch
      }));
      if (!thread?.thread?.id) throw new Error('CODEX_START_RECEIPT_INVALID');
      threadId = thread.thread.id;
      persist({ ...recoveryState!, phase: 'thread_ready', threadId });
    }
    if (cancelled) throw cancelled;
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    run.threadId = threadId;
    await this.verifyExpectedAccountFingerprint(run.fingerprint, client);
    if (cancelled) throw cancelled;
    input.assertExecutionActive?.();
    input.assertRequestAllowed?.();
    completion ??= this.waitForTurn(
      threadId,
      input.timeoutMs ?? this.options.requestTimeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS,
      { initial: resuming ? recoveryState : null, diagnostic,
        saveConnection: fields => { if (recoveryState) persist({ ...recoveryState, ...fields }); } }
    );
    // turn/start 回执之前也可能先收到终态，不让早到的拒绝变成未处理 Promise。
    void completion.promise.catch(() => undefined);
    let started: { turn: { id: string } };
    try {
      // 本次耗时不重复计算旧尝试；绝对截止时间仍由持久 turnStartedAt 约束。
      modelStartedAtMs = Date.now();
      if (resuming) {
        const turn = recoveredTurn!;
        started = { turn: { id: turn.id } };
        if (turn.status !== 'inProgress') completion.acceptSnapshot({ threadId, turn });
        completion.setTurnId(turn.id);
      } else {
      persist({ ...recoveryState!, phase: 'turn_starting', turnStarts: recoveryState!.turnStarts + 1,
        turnStartedAt: new Date(modelStartedAtMs).toISOString(), connectionErrorCount: 0, connectionRecoveryStartedAt: null });
      const receiptFromNotification: RpcRecoveryOptions['receiptFromNotification'] = (method, params) => {
        const value = params as { threadId?: string; turn?: { id?: string; status?: string } } | null;
        return ['turn/started','turn/completed'].includes(method) && value?.threadId === threadId
          && typeof value.turn?.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/.test(value.turn.id)
          ? { turn: { id: value.turn.id } } : undefined;
      };
      started = await startup<{ turn: { id: string } }>('turn/start', {
        threadId,
        model: effectiveModelId,
        effort: input.aiPreferences.reasoningEffort,
        input: [
          { type: 'text', text: input.prompt, text_elements: [] },
          ...(input.imagePaths ?? []).map((path) => ({ type: 'localImage', path, detail: 'original' }))
        ],
        cwd: this.options.workingDirectory,
        runtimeWorkspaceRoots: [],
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        environments: [],
        outputSchema: toCodexOutputSchema(input.outputSchema)
      }, { receiptFromNotification, onLateResult: result => {
        const value = result as { turn?: { id?: string } } | null;
        if (typeof value?.turn?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/.test(value.turn.id)) return;
        const adopted = [...this.activeRuns.values()].some(active => active !== run && active.client === client && active.threadId === threadId);
        if (adopted) return;
        if (cancelled) void client.request('turn/interrupt', { threadId, turnId: value.turn.id }).catch(() => undefined);
        else if (this.client === client && this.state.status === 'connected'
          && stableHash({ provider: 'codex-chatgpt', displayLabel: this.state.displayLabel }) === run.fingerprint) {
          // 超时不是用户取消。只补齐已发送请求的收据，不静默丢掉已开始的工作，也不接受医疗结果。
          input.recovery?.lateReceipt?.(threadId, value.turn.id);
        }
      } });
      }
      if (cancelled || this.client !== client) {
        const error = cancelled ?? new Error('CODEX_RUNTIME_EXITED');
        completion.cancel(error);
        completion.setTurnId(started.turn.id);
        throw error;
      }
    } catch (error) {
      completion.cancel();
      throw error;
    }
    run.turn = { threadId, turnId: started.turn.id };
    persist({ ...recoveryState!, phase: 'turn_running', turnId: started.turn.id, terminalStatus: null });
    completion.setTurnId(started.turn.id);
      const capture = await completion.promise;
      const modelFinishedAtMs = Date.now();
      await this.verifyExpectedAccountFingerprint(run.fingerprint, client);
      if (cancelled) throw cancelled;
      input.assertExecutionActive?.();
      const notification = capture.notification;
      if (['completed','failed','interrupted'].includes(notification.turn.status)) persist({ ...recoveryState!,
        phase: 'turn_terminal', terminalStatus: notification.turn.status as 'completed' | 'failed' | 'interrupted' });
      if (input.resumeOnly && notification.turn.status !== 'completed') throw resumeFailure(notification.turn, capture.interruptionFailure);
      if (capture.interruptionFailure && notification.turn.status !== 'completed') throw capture.interruptionFailure;
      if (notification.turn.status !== 'completed') throw createCodexTurnFailure({
        threadId: notification.threadId, turnId: notification.turn.id,
        status: notification.turn.status, error: notification.turn.error
      });
      // 正式完成条目优先于未完增量；旧过程消息不能盖过另一来源的完整最终输出。
      const message = latestAgentMessage(notification.turn.items, 'final_answer')
        ?? latestAgentMessage(capture.completedMessages, 'final_answer')
        // 兼容旧协议无phase的正式完成条目，不把明确commentary或无阶段partial流冒充最终结果。
        ?? latestAgentMessage(notification.turn.items, 'unphased')
        ?? latestAgentMessage(capture.completedMessages, 'unphased')
        // 完成条目缺失时，只用已有final_answer阶段证据的增量；不拼不同item，不按JSON长相猜测。
        ?? (capture.interruptionFailure?.message === 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED'
          ? undefined : latestAgentMessage(capture.streamedMessages, 'final_answer'));
      if (!message?.text) throw new Error('CODEX_STRUCTURED_OUTPUT_MISSING');
      input.onCompletedResponse?.({ threadId: notification.threadId, turnId: notification.turn.id, rawOutput: message.text });
      let parsedOutput: unknown;
      try {
        parsedOutput = JSON.parse(message.text);
      } catch {
        // 仅把明确的模型返回格式错误交给有限恢复；不泄露正文，也不吞其他执行错误。
        throw new Error('CODEX_STRUCTURED_OUTPUT_INVALID');
      }
      successfullyCompleted = !input.resumeOnly;
      return {
        threadId: notification.threadId, turnId: notification.turn.id,
        output: restoreCodexOptionalFields(parsedOutput, input.outputSchema) as T,
        metrics: {
          durationMs: Math.max(0, Date.now() - startedAtMs),
          timingVersion: 2,
          queueWaitMs: Math.max(0, permitGrantedAtMs - startedAtMs),
          runtimeSetupMs: Math.max(0, modelStartedAtMs - permitGrantedAtMs),
          modelDurationMs: Math.max(0, modelFinishedAtMs - modelStartedAtMs),
          totalDurationMs: Math.max(0, Date.now() - startedAtMs),
          modelStartedAt: new Date(modelStartedAtMs).toISOString(),
          ...webSearchMetrics(capture),
          inputTokens: capture.tokenUsage?.inputTokens ?? null,
          outputTokens: capture.tokenUsage?.outputTokens ?? null,
          cachedInputTokens: capture.tokenUsage?.cachedInputTokens ?? null
        }
      };
    } catch (error) {
      const failure = getCodexTurnFailureDetails(error);
      if (failure?.modelBusy || failure?.httpStatus === 429
        || ['CODEX_QUOTA_EXHAUSTED', 'CODEX_RATE_LIMITED', 'CODEX_REQUEST_LIMITED_UNKNOWN'].includes(failure?.code ?? '')) {
        this.turnScheduler.noteSaturation();
      }
      input.onRequestFailure?.(error);
      if (channel.kind === 'direct_api') {
        if (failure?.httpStatus === 401 || failure?.serviceCode === 'authentication_error') {
          this.directApiRuntimeFailures.set(channel.vaultKey, { status: 'expired' });
          this.emit('stateChanged', this.getState(input.aiPreferences));
        } else if (failure?.code === 'CODEX_QUOTA_EXHAUSTED') {
          this.directApiRuntimeFailures.set(channel.vaultKey, { quotaExhausted: true });
          this.emit('stateChanged', this.getState(input.aiPreferences));
        }
      } else if (channel.cliProvider === 'antigravity') {
        const next = { ...this.antigravityState, lastCheckedAt: this.now().toISOString() };
        if (failure?.httpStatus === 401 || failure?.serviceCode === 'authentication_error') {
          this.setAntigravityState({ ...next, status: 'expired' });
        } else if (failure?.code === 'CODEX_QUOTA_EXHAUSTED') {
          this.setAntigravityState({ ...next, quota: { ...quotaState(null), status: 'exhausted' } });
        }
      } else if (channel.cliProvider === 'claude_code' || channel.cliProvider === 'gemini_cli') {
        const currentCli = { ...this.getOrInitCliChannelState(channel.cliProvider), lastCheckedAt: this.now().toISOString() };
        if (failure?.httpStatus === 401 || failure?.serviceCode === 'authentication_error') {
          this.setCliChannelState(channel.cliProvider, { ...currentCli, status: 'expired' });
        } else if (failure?.code === 'CODEX_QUOTA_EXHAUSTED') {
          this.setCliChannelState(channel.cliProvider, { ...currentCli, quota: { ...quotaState(null), status: 'exhausted' } });
        }
      }
      throw error;
    } finally {
      completion?.cancel();
      this.activeRuns.delete(token);
      releasePermit?.(successfullyCompleted ? 'success' : undefined);
    }
  }

  async interruptActiveTurn(scope?: { jobId: string; attemptId?: string; reason?: 'JOB_DEVICE_SLEEP_INTERRUPTED' }): Promise<void> {
    // 单任务取消包括尚未取得名额的请求；退出/注销未传范围时才取消全部。
    const runs = [...this.activeRuns.values()].filter((run) => !scope || (run.scope?.jobId === scope.jobId
      && (scope.attemptId === undefined || run.scope.attemptId === scope.attemptId)));
    for (const run of runs) run.cancel(scope?.reason ? new Error(scope.reason) : run.turn
      ? createCodexTurnFailure({ ...run.turn, status: 'interrupted', error: null })
      : new Error('CODEX_TURN_INTERRUPTED'));
    await Promise.all(runs.map((run) => run.interruptPromise));
  }

  /** 原任务恢复先单路探测；随后仍由真实成功窗口逐步升档。 */
  enterRequestRecovery(): void {
    this.turnScheduler.beginRecovery();
  }

  shutdown(): void {
    this.clearPendingLogin();
    for (const run of this.activeRuns.values()) run.cancel(new Error('CODEX_RUNTIME_EXITED'));
    this.turnScheduler.resetCooldown();
    const client = this.client;
    this.client = null;
    this.startPromise = null;
    this.accountReadInFlight = null;
    this.rateLimitRefreshBurst = null;
    this.rateLimitUpdateGeneration = 0;
    this.activeRuns.clear();
    client?.shutdown();
  }

  private async runExternalStructuredTurn<T>(
    input: Parameters<CodexRuntimeManager['runStructuredTurn']>[0],
    channel:
      | Extract<ResolvedRuntimeChannel, { kind: 'direct_api' }>
      | { kind: 'cli'; channelKey: AiCliProvider; cliProvider: 'claude_code' | 'gemini_cli'; modelId?: string },
    context: {
      startedAtMs: number;
      permitGrantedAtMs: number;
      controller: AbortController;
      run: ActiveStructuredRun;
      markSending?: () => void;
      getCancelled: () => Error | null;
      markSuccess: () => void;
    }
  ): Promise<{ threadId: string; turnId: string; output: T; metrics: TurnMetrics }> {
    if (context.getCancelled()) throw context.getCancelled()!;
    if (channel.kind === 'cli') {
      const cliBin = this.resolveCliBin(channel.cliProvider);
      if (!this.options.runClaudeOrGeminiCliTurn && !cliBin) {
        throw new Error('CODEX_RUNTIME_UNAVAILABLE');
      }
    }
    const account = this.getState(input.aiPreferences);
    if (account.status !== 'connected') throw new Error('CODEX_AUTH_REQUIRED');
    if (account.quota.status === 'exhausted') throw new Error('CODEX_QUOTA_EXHAUSTED');
    if (input.expectedAccountFingerprint && healthAccountFingerprint(account) !== input.expectedAccountFingerprint) {
      throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
    }
    context.run.fingerprint = input.expectedAccountFingerprint ?? healthAccountFingerprint(account);
    input.assertExecutionActive?.();
    input.assertRequestAllowed?.();

    let recoveryState = input.recovery?.read() ?? null;
    const persist = (next: RuntimeTurnRecovery) => {
      input.assertExecutionActive?.();
      const checked = runtimeTurnRecoverySchema.parse(next);
      input.recovery?.save(checked);
      recoveryState = checked;
    };
    if (input.resumeOnly) {
      if (recoveryState?.phase === 'retry_authorized') {
        persist({ ...recoveryState, phase: 'superseded' });
      }
      throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    }
    if (recoveryState?.phase === 'superseded') throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    if (recoveryState !== null && ['turn_starting', 'turn_running'].includes(recoveryState.phase)) {
      throw new Error('CODEX_START_STATE_UNKNOWN');
    }
    if ((recoveryState?.threadStarts ?? 0) >= 3 || (recoveryState?.turnStarts ?? 0) >= 3) {
      throw new Error('CODEX_START_RECOVERY_EXHAUSTED');
    }

    const apiRequest = channel.kind === 'direct_api' ? prepareDirectApiRequest(channel.apiProvider, input) : undefined;
    const modelStartedAtMs = Date.now();
    const prefix = channel.kind === 'direct_api' ? 'api' : channel.cliProvider;
    const pendingThreadId = recoveryState?.threadId ?? `${prefix}-pending-${modelStartedAtMs.toString(36)}`;
    const priorQueueRejections = recoveryState?.gatewayQueueRejectionCount ?? 0;
    persist({
      version: 1,
      phase: 'turn_starting',
      threadStarts: (recoveryState?.threadStarts ?? 0) + 1,
      turnStarts: (recoveryState?.turnStarts ?? 0) + 1,
      threadId: pendingThreadId,
      turnId: null,
      turnStartedAt: new Date(modelStartedAtMs).toISOString(),
      terminalStatus: null,
      connectionErrorCount: recoveryState?.connectionErrorCount ?? 0,
      connectionRecoveryStartedAt: null
    });

    const timeoutMs = input.timeoutMs ?? this.options.requestTimeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS;
    const proxyEnv = this.resolveProxyEnv();
    let admittedHttpRequests = 0;
    let locallyDeferred = false;
    let result: {
      threadId: string;
      turnId: string;
      rawOutput: string;
      parsedOutput: unknown;
      inputTokens: number | null;
      outputTokens: number | null;
      cachedInputTokens: number | null;
    };

    try {
      if (channel.kind === 'direct_api') {
        const vault = this.getApiKeyVault();
        const apiKey = vault.getApiKey(channel.vaultKey);
        if (!apiKey) throw new Error('CODEX_AUTH_REQUIRED');
        const apiRunner = this.options.runDirectApiTurn ?? runDirectMultimodalTurn;
        context.markSending?.();
        result = await apiRunner({
          aiPreferences: input.aiPreferences,
          apiKey,
          prompt: apiRequest!.prompt,
          ...(input.imagePaths ? { imagePaths: input.imagePaths } : {}),
          outputSchema: apiRequest!.outputSchema,
          useNativeOutputSchema: apiRequest!.useNativeOutputSchema,
          reviewResponseSchema: apiRequest!.reviewResponseSchema,
          maxOutputTokens: input.maxOutputTokens,
          timeoutMs,
          signal: context.controller.signal,
          beforeDispatch: () => {
            input.assertExecutionActive?.();
            try { input.assertRequestAllowed?.(); }
            catch (error) {
              // 并行同批的真实繁忙只暂停还未发送的同伴。不能把同伴记成服务端的另一份拒绝。
              locallyDeferred = admittedHttpRequests === 0 && error instanceof Error && error.message === 'CODEX_REQUEST_DISPATCH_PAUSED';
              throw error;
            }
            if (vault.getApiKey(channel.vaultKey) !== apiKey) throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
            admittedHttpRequests++;
          },
          ...(this.options.directApiTransport ? { transport: this.options.directApiTransport } : {}),
          ...(this.options.resolveSystemProxy ? { resolveSystemProxy: this.options.resolveSystemProxy } : {})
        });
      } else {
        const cliRunner = this.options.runClaudeOrGeminiCliTurn ?? runCliSubscriptionTurn;
        const executable = this.resolveCliBin(channel.cliProvider);
        result = await cliRunner({
          provider: channel.cliProvider,
          executable,
          workingDirectory: this.options.workingDirectory,
          prompt: input.prompt,
          ...(input.imagePaths ? { imagePaths: input.imagePaths } : {}),
          outputSchema: input.outputSchema,
          aiPreferences: input.aiPreferences,
          allowWebSearch: input.allowWebSearch === true,
          timeoutMs,
          signal: context.controller.signal,
          ...(proxyEnv ? { proxyEnv } : {})
        });
      }
    } catch (error) {
      const sleepAborted = channel.kind === 'direct_api' && context.getCancelled()?.message === DEVICE_SLEEP_INTERRUPTED;
      let sleepAbortSaved = false;
      if (recoveryState && ['turn_starting', 'turn_running'].includes(recoveryState.phase)) {
        const details = getCodexTurnFailureDetails(error);
        const queueRejected = channel.kind === 'direct_api' && channel.apiProvider === 'openai_compatible'
          && isGatewayQueueRejection(details);
        const rejectedBeforeProcessing = channel.kind === 'direct_api' && !context.getCancelled()
          && (locallyDeferred || queueRejected);
        const queueRejectionCount = priorQueueRejections + Number(queueRejected);
        try {
          persist({
            ...recoveryState,
            phase: 'turn_terminal',
            threadId: details?.threadId ?? recoveryState.threadId ?? pendingThreadId,
            turnId: details?.turnId ?? `${prefix}-failed-${Date.now().toString(36)}`,
            terminalStatus: context.getCancelled() ? 'interrupted' : 'failed',
            ...(sleepAborted ? { clientAbortedForDeviceSleep: true as const } : {}),
            // 首次发送前的本机暂停，或兼容网关明确未给处理槽。断流和普通 503 保持未知处理结果。
            ...(rejectedBeforeProcessing ? { rejectedBeforeProcessing: true as const,
              ...(queueRejectionCount > 0 ? { gatewayQueueRejectionCount: queueRejectionCount } : {}) } : {})
          });
          sleepAbortSaved = sleepAborted;
        } catch {
          // 忽略恢复落盘异常
        }
      }
      if (sleepAbortSaved) throw new Error(DEVICE_SLEEP_DIRECT_API_ABORTED, { cause: error });
      throw error;
    }

    const modelFinishedAtMs = Date.now();
    if (context.getCancelled()) throw context.getCancelled()!;
    const current = this.getState(input.aiPreferences);
    if (current.status !== 'connected' || healthAccountFingerprint(current) !== context.run.fingerprint) {
      throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
    }
    input.assertExecutionActive?.();
    context.run.threadId = result.threadId;
    context.run.turn = { threadId: result.threadId, turnId: result.turnId };
    persist({
      ...recoveryState!,
      phase: 'turn_terminal',
      threadId: result.threadId,
      turnId: result.turnId,
      terminalStatus: 'completed'
    });
    input.onCompletedResponse?.({
      threadId: result.threadId,
      turnId: result.turnId,
      rawOutput: result.rawOutput
    });
    context.markSuccess();
    return {
      threadId: result.threadId,
      turnId: result.turnId,
      output: restoreCodexOptionalFields(apiRequest ? apiRequest.restore(result.parsedOutput) : result.parsedOutput, input.outputSchema) as T,
      metrics: {
        durationMs: Math.max(0, Date.now() - context.startedAtMs),
        timingVersion: 2,
        queueWaitMs: Math.max(0, context.permitGrantedAtMs - context.startedAtMs),
        runtimeSetupMs: Math.max(0, modelStartedAtMs - context.permitGrantedAtMs),
        modelDurationMs: Math.max(0, modelFinishedAtMs - modelStartedAtMs),
        totalDurationMs: Math.max(0, Date.now() - context.startedAtMs),
        modelStartedAt: new Date(modelStartedAtMs).toISOString(),
        webSearches: 0,
        webPageOpens: 0,
        webPageFinds: 0,
        webSearchOtherActions: 0,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cachedInputTokens: result.cachedInputTokens
      }
    };
  }

  private async runAntigravityStructuredTurn<T>(
    input: Parameters<CodexRuntimeManager['runStructuredTurn']>[0],
    context: {
      startedAtMs: number;
      permitGrantedAtMs: number;
      controller: AbortController;
      run: ActiveStructuredRun;
      getCancelled: () => Error | null;
      markSuccess: () => void;
    }
  ): Promise<{ threadId: string; turnId: string; output: T; metrics: TurnMetrics }> {
    const executable = this.resolveAntigravityBin();
    if (!this.options.runAntigravityTurn && !executable) {
      throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    }
    if (context.getCancelled()) throw context.getCancelled()!;
    const account = this.getState(input.aiPreferences);
    if (account.status !== 'connected') throw new Error('CODEX_AUTH_REQUIRED');
    if (account.quota.status === 'exhausted') throw new Error('CODEX_QUOTA_EXHAUSTED');
    if (input.expectedAccountFingerprint && healthAccountFingerprint(account) !== input.expectedAccountFingerprint) {
      throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
    }
    context.run.fingerprint = input.expectedAccountFingerprint ?? healthAccountFingerprint(account);
    input.assertExecutionActive?.();
    input.assertRequestAllowed?.();

    let recoveryState = input.recovery?.read() ?? null;
    const persist = (next: RuntimeTurnRecovery) => {
      input.assertExecutionActive?.();
      const checked = runtimeTurnRecoverySchema.parse(next);
      input.recovery?.save(checked);
      recoveryState = checked;
    };
    if (input.resumeOnly) {
      if (recoveryState?.phase === 'retry_authorized') {
        persist({ ...recoveryState, phase: 'superseded' });
      }
      throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    }
    if (recoveryState?.phase === 'superseded') throw new Error('CODEX_REVIEW_REPARTITION_REQUIRED');
    if (recoveryState !== null && ['turn_starting', 'turn_running'].includes(recoveryState.phase)) {
      throw new Error('CODEX_START_STATE_UNKNOWN');
    }
    if ((recoveryState?.threadStarts ?? 0) >= 3 || (recoveryState?.turnStarts ?? 0) >= 3) {
      throw new Error('CODEX_START_RECOVERY_EXHAUSTED');
    }

    const modelStartedAtMs = Date.now();
    const pendingThreadId = recoveryState?.threadId ?? `agy-pending-${modelStartedAtMs.toString(36)}`;
    persist({
      version: 1,
      phase: 'turn_starting',
      threadStarts: (recoveryState?.threadStarts ?? 0) + 1,
      turnStarts: (recoveryState?.turnStarts ?? 0) + 1,
      threadId: pendingThreadId,
      turnId: null,
      turnStartedAt: new Date(modelStartedAtMs).toISOString(),
      terminalStatus: null,
      connectionErrorCount: recoveryState?.connectionErrorCount ?? 0,
      connectionRecoveryStartedAt: null
    });

    const runner = this.options.runAntigravityTurn ?? runAntigravityCliTurn;
    const proxyEnv = this.resolveProxyEnv();
    let agyResult: AntigravityCliTurnResult;
    try {
      agyResult = await runner({
        executable: executable ?? '',
        workingDirectory: this.options.workingDirectory,
        prompt: input.prompt,
        ...(input.imagePaths ? { imagePaths: input.imagePaths } : {}),
        outputSchema: input.outputSchema,
        aiPreferences: {
          modelId: resolveEffectiveModelId(input.aiPreferences),
          reasoningEffort: input.aiPreferences.reasoningEffort,
          ...(input.aiPreferences.webSearchEnabled !== undefined
            ? { webSearchEnabled: input.aiPreferences.webSearchEnabled }
            : {})
        },
        allowWebSearch: input.allowWebSearch === true,
        timeoutMs: input.timeoutMs ?? this.options.requestTimeoutMs ?? HEALTH_MODEL_TURN_TIMEOUT_MS,
        signal: context.controller.signal,
        ...(proxyEnv ? { proxyEnv } : {})
      });
    } catch (error) {
      if (recoveryState && ['turn_starting', 'turn_running'].includes(recoveryState.phase)) {
        const details = getCodexTurnFailureDetails(error);
        try {
          persist({
            ...recoveryState,
            phase: 'turn_terminal',
            threadId: details?.threadId ?? recoveryState.threadId ?? pendingThreadId,
            turnId: details?.turnId ?? `agy-failed-${Date.now().toString(36)}`,
            terminalStatus: context.getCancelled() ? 'interrupted' : 'failed'
          });
        } catch {
          // 忽略恢复状态落盘失败，保留原始执行异常
        }
      }
      throw error;
    }
    const modelFinishedAtMs = Date.now();
    if (context.getCancelled()) throw context.getCancelled()!;
    const current = this.getState(input.aiPreferences);
    if (current.status !== 'connected' || healthAccountFingerprint(current) !== context.run.fingerprint) {
      throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
    }
    input.assertExecutionActive?.();
    context.run.threadId = agyResult.threadId;
    context.run.turn = { threadId: agyResult.threadId, turnId: agyResult.turnId };
    persist({
      ...recoveryState!,
      phase: 'turn_terminal',
      threadId: agyResult.threadId,
      turnId: agyResult.turnId,
      terminalStatus: 'completed'
    });
    input.onCompletedResponse?.({
      threadId: agyResult.threadId,
      turnId: agyResult.turnId,
      rawOutput: agyResult.rawOutput
    });
    context.markSuccess();
    return {
      threadId: agyResult.threadId,
      turnId: agyResult.turnId,
      output: restoreCodexOptionalFields(agyResult.parsedOutput, input.outputSchema) as T,
      metrics: {
        durationMs: Math.max(0, Date.now() - context.startedAtMs),
        timingVersion: 2,
        queueWaitMs: Math.max(0, context.permitGrantedAtMs - context.startedAtMs),
        runtimeSetupMs: Math.max(0, modelStartedAtMs - context.permitGrantedAtMs),
        modelDurationMs: Math.max(0, modelFinishedAtMs - modelStartedAtMs),
        totalDurationMs: Math.max(0, Date.now() - context.startedAtMs),
        modelStartedAt: new Date(modelStartedAtMs).toISOString(),
        webSearches: 0,
        webPageOpens: 0,
        webPageFinds: 0,
        webSearchOtherActions: 0,
        inputTokens: agyResult.inputTokens,
        outputTokens: agyResult.outputTokens,
        cachedInputTokens: agyResult.cachedInputTokens
      }
    };
  }

  private async startInternal(): Promise<void> {
    if (!this.options.executable || !existsSync(this.options.executable)) {
      this.setState(initialState(this.options.runtimeVersion, false));
      throw new Error('CODEX_RUNTIME_UNAVAILABLE');
    }
    mkdirSync(this.options.codexHome, { recursive: true, mode: 0o700 });
    mkdirSync(this.options.workingDirectory, { recursive: true, mode: 0o700 });
    const proxyEnv = this.resolveProxyEnv();
    const client = this.createClient({
      executable: this.options.executable,
      codexHome: this.options.codexHome,
      cwd: this.options.workingDirectory,
      ...(proxyEnv ? { proxyEnv } : {})
    });
    // 每条模型轮次各有生命周期监听器，加上连接自身监听器；只提高到有界并发所需容量。
    if (client.getMaxListeners() !== 0) client.setMaxListeners(Math.max(client.getMaxListeners(),
      CODEX_MAX_CONCURRENT_STRUCTURED_TURNS + 4));
    this.client = client;
    let closeCode: string | null = null;
    const loseClient = (code: string, label: string) => {
      if (this.client !== client) return;
      // 先解绑已关闭的传输，取消轮次时不能向它追加 interrupt。
      this.client = null;
      for (const run of this.activeRuns.values()) if (run.channelKey === 'codex') run.cancel(new CodexTurnFailure({ code,
        ...(run.threadId ? { threadId: run.threadId } : {}), ...(run.turn ? { turnId: run.turn.turnId } : {}) }));
      this.turnScheduler.resetCooldown();
      this.setState({ ...this.state, status: 'error', displayLabel: label });
    };
    client.on('closed', (error: unknown) => {
      closeCode = safeRuntimeCloseCode(error);
      recordRuntimeLifecycle(this.options.codexHome, 'closed', closeCode);
      loseClient(closeCode, 'Codex 运行连接已关闭');
    });
    this.rateLimitRefreshBurst = null;
    this.rateLimitUpdateGeneration = 0;
    client.on('account/login/completed', (notification: { loginId?: string | null; success?: boolean; error?: string | null }) => {
      if (this.client !== client) return;
      if (!this.pendingLoginId || (notification.loginId && notification.loginId !== this.pendingLoginId)) return;
      this.clearPendingLogin();
      if (notification.success) void this.refreshAccount().catch(() => {
        if (this.client === client) this.setState({ ...this.state, status: 'error', displayLabel: '账户状态读取失败' });
      });
      else this.setState({ ...this.state, status: 'error', displayLabel: notification.error ?? '登录未完成' });
    });
    client.on('account/updated', () => {
      if (this.client !== client) return;
      void this.refreshAccount().catch(() => undefined);
    });
    client.on('account/rateLimits/updated', (notification: unknown) => {
      // rolling 通知可缺窗口或带 null，不能用它覆盖完整额度；沿正常同账户路径 fresh read。
      this.refreshRateLimitsAfterNotification(client, notification);
    });
    client.on('processExit', (detail?: { code?: unknown; signal?: unknown }) => {
      recordRuntimeLifecycle(this.options.codexHome, 'exit', closeCode, detail);
      loseClient(closeCode ?? 'CODEX_RUNTIME_EXITED', 'Codex 运行时已退出');
    });
    client.on('processError', () => {
      recordRuntimeLifecycle(this.options.codexHome, 'spawn_error', closeCode);
      loseClient(closeCode ?? 'CODEX_RUNTIME_EXITED', 'Codex 运行时启动失败');
    });
    await client.initialize();
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    await this.readAccountForClient(client);
  }

  private waitForTurn(threadId: string, timeoutMs: number, recovery?: {
    initial: RuntimeTurnRecovery | null;
    diagnostic(event: RuntimeRecoveryDiagnostic): void;
    saveConnection(fields: Pick<RuntimeTurnRecovery, 'connectionErrorCount' | 'connectionRecoveryStartedAt'>): void;
  }): {
    promise: Promise<CompletedTurnCapture>; setTurnId(turnId: string): void; cancel(reason?: Error): void;
    acceptSnapshot(notification: TurnCompleted): void;
    observedCompletion(turnId: string | null): TurnCompleted | undefined
  } {
    let expectedTurnId: string | null = null;
    let settled = false;
    let interruptionFailure: Error | null = null;
    let reconcilingFailure = false;
    const startedAtMs = Date.now();
    const earlyCompletions = new Map<string, TurnCompleted>();
    const earlyProgressAt = new Map<string, number>();
    const lifecycleProgress = new Set<string>();
    let resolvePromise!: (value: CompletedTurnCapture) => void;
    let cleanupExternal: () => void = () => undefined;
    let rejectExternal: (error: Error) => void = () => undefined;
    let applyEarlyProgress: (time: number) => void = () => undefined;
    let applyConnectionRecovery: () => void = () => undefined;
    let applyAbsoluteDeadline: () => void = () => undefined;
    let acceptSnapshot: (notification: TurnCompleted) => void = () => undefined;
    const connectionRecoveries = new Map<string, { startedAt: number; retries: number; error: Error }>();
    const connectionTotals = new Map<string, number>();
    if (recovery?.initial?.turnId) {
      connectionTotals.set(recovery.initial.turnId, recovery.initial.connectionErrorCount);
      if (recovery.initial.connectionRecoveryStartedAt) connectionRecoveries.set(recovery.initial.turnId, {
        startedAt: Date.parse(recovery.initial.connectionRecoveryStartedAt), retries: recovery.initial.connectionErrorCount,
        error: createCodexTurnFailure({ threadId, turnId: recovery.initial.turnId, status: 'failed',
          error: { codexErrorInfo: 'responseStreamDisconnected' } }) });
    }
    const completedMessages = new Map<string, Map<string, TurnItem>>();
    const completedWebSearchItems = new Map<string, Map<string, TurnItem>>();
    const tokenUsageByTurn = new Map<string, CompletedTurnCapture['tokenUsage']>();
    const streamedMessageText = new Map<string, Map<string, string>>();
    const streamedMessagePhase = new Map<string, Map<string, string | null>>();
    const streamedMessageOrder = new Map<string, string[]>();
    const outputBudgets = new Map<string, StructuredOutputBudget>();
    const reportedOutputLimits = new Set<string>();
    if (!this.client) {
      return {
        promise: Promise.reject(new Error('CODEX_RUNTIME_UNAVAILABLE')),
        setTurnId: () => undefined,
        cancel: () => undefined,
        acceptSnapshot: () => undefined,
        observedCompletion: () => undefined
      };
    }
    const client = this.client;
    const captureFor = (notification: TurnCompleted): CompletedTurnCapture => {
      const turnId = notification.turn.id;
      const completed = [...(completedMessages.get(turnId)?.values() ?? [])];
      const textByItem = streamedMessageText.get(turnId);
      const phaseByItem = streamedMessagePhase.get(turnId);
      const streamed = (streamedMessageOrder.get(turnId) ?? []).flatMap((itemId) => {
        const text = textByItem?.get(itemId);
        return text ? [{ id: itemId, type: 'agentMessage', phase: phaseByItem?.get(itemId) ?? null, text }] : [];
      });
      return { notification, completedMessages: completed, streamedMessages: streamed,
        completedWebSearchItems: [...(completedWebSearchItems.get(turnId)?.values() ?? [])],
        tokenUsage: tokenUsageByTurn.get(turnId) ?? null, interruptionFailure };
    };
    const promise = new Promise<CompletedTurnCapture>((resolve, reject) => {
      resolvePromise = resolve;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let absoluteTimer: ReturnType<typeof setTimeout> | null = null;
      let connectionTimer: ReturnType<typeof setTimeout> | null = null;
      const matches = (eventThreadId: string, turnId: string) => !settled && eventThreadId === threadId
        && typeof turnId === 'string' && turnId.length > 0 && (expectedTurnId === null || turnId === expectedTurnId);
      const fail = (error: Error, interrupt = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (interrupt && expectedTurnId) void client.request('turn/interrupt', { threadId, turnId: expectedTurnId }).catch(() => undefined);
        reject(error);
      };
      const traceConnection = (kind: RuntimeRecoveryDiagnostic['kind'], turnId: string | null, failureCode: RuntimeRecoveryDiagnostic['failureCode'] = null) => {
        recovery?.diagnostic({ kind, method: 'error', requestId: null, elapsedMs: Math.min(Math.max(0, Date.now() - startedAtMs), 86_400_000),
          count: turnId ? connectionTotals.get(turnId) ?? 0 : 0, threadId, turnId, failureCode });
      };
      const persistConnection = (turnId: string) => {
        try { recovery?.saveConnection({ connectionErrorCount: connectionTotals.get(turnId) ?? 0,
          connectionRecoveryStartedAt: connectionRecoveries.has(turnId)
            ? new Date(connectionRecoveries.get(turnId)!.startedAt).toISOString() : null }); }
        catch (error) { fail(error instanceof Error ? error : new Error('RUNTIME_RECOVERY_WRITE_FAILED'), true); }
      };
      const timeout = () => fail(expectedTurnId
        ? createCodexTurnFailure({ threadId, turnId: expectedTurnId, status: 'timeout', error: null })
        : new Error('CODEX_TURN_TIMEOUT'), true);
      const reconcileFailure = async (error: Error) => {
        if (settled || reconcilingFailure || !expectedTurnId) return;
        reconcilingFailure = true;
        interruptionFailure = error;
        const turnId = expectedTurnId;
        const probe = async () => {
          recovery?.diagnostic({ kind: 'state_probe', method: 'thread/read', requestId: null, elapsedMs: 0,
            count: connectionTotals.get(turnId) ?? 0, threadId, turnId, failureCode: null });
          try {
            const read = await client.request<{ thread: { id: string; turns?: TurnCompleted['turn'][] } }>(
              'thread/read', { threadId, includeTurns: true }, 5_000);
            const turns = read?.thread?.id === threadId ? read.thread.turns : undefined;
            if (!settled && turns?.length === 1 && turns[0]!.id === turnId
              && Array.isArray(turns[0]!.items) && ['completed', 'failed', 'interrupted'].includes(turns[0]!.status)) {
              onCompleted({ threadId, turn: turns[0]! });
            }
          } catch { /* 查询失败不证明原请求终止。 */ }
        };
        // 先取真实回包，只有尚未完成才中断；监听保留至真实终态或有界核实结束。
        await probe();
        if (settled) return;
        try { await client.request('turn/interrupt', { threadId, turnId }, 5_000); } catch { /* 继续核实。 */ }
        if (settled) return;
        await probe();
        if (!settled) fail(error);
      };
      const armIdleAt = (progressAtMs: number) => {
        if (settled) return;
        if (idleTimer !== null) clearTimeout(idleTimer);
        const remaining = progressAtMs + timeoutMs - Date.now();
        if (remaining <= 0) { timeout(); return; }
        idleTimer = setTimeout(timeout, remaining);
      };
      const noteProgress = (turnId: string) => {
        const arrivedAt = Date.now();
        // turn/start 的 RPC 回执可晚于流事件。先留真实到达时刻，确认 ID 后才用于延时。
        if (expectedTurnId === null) earlyProgressAt.set(turnId, arrivedAt);
        else armIdleAt(arrivedAt);
      };
      const armConnectionRecovery = () => {
        if (connectionTimer !== null) clearTimeout(connectionTimer);
        connectionTimer = null;
        const recovery = expectedTurnId ? connectionRecoveries.get(expectedTurnId) : null;
        if (settled || !recovery) return;
        const remaining = recovery.startedAt + HEALTH_CONNECTION_RECOVERY_TIMEOUT_MS - Date.now();
        if (remaining <= 0 || recovery.retries >= HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT) {
          traceConnection('connection_budget_exhausted', expectedTurnId, 'CODEX_CONNECTION_FAILED');
          void reconcileFailure(recovery.error); return;
        }
        connectionTimer = setTimeout(() => {
          traceConnection('connection_budget_exhausted', expectedTurnId, 'CODEX_CONNECTION_FAILED'); void reconcileFailure(recovery.error);
        }, remaining);
      };
      const noteContentProgress = (turnId: string, text: unknown) => {
        // 新建 reasoning/item、重复重连及 token 计费通知不证明连接已恢复。
        if (typeof text !== 'string' || !text.trim()) return;
        const resumed = connectionRecoveries.delete(turnId);
        if (resumed) { persistConnection(turnId); traceConnection('connection_content_resumed', turnId); }
        if (expectedTurnId === turnId) armConnectionRecovery();
      };
      const noteLifecycle = (notification: ItemLifecycleNotification, phase: 'started' | 'completed') => {
        if (!matches(notification.threadId, notification.turnId) || typeof notification.item?.id !== 'string'
          || notification.item.id.length === 0
          || !['agentMessage', 'reasoning', 'webSearch', 'contextCompaction'].includes(notification.item.type)) return;
        const key = `${notification.turnId}:${notification.item.id}:${phase}`;
        if (lifecycleProgress.has(key)) return;
        lifecycleProgress.add(key);
        noteProgress(notification.turnId);
      };
      const rememberMessageOrder = (turnId: string, itemId: string) => {
        const order = streamedMessageOrder.get(turnId) ?? [];
        if (!order.includes(itemId)) order.push(itemId);
        streamedMessageOrder.set(turnId, order);
      };
      const traceOutputLimit = (turnId: string, budget: StructuredOutputBudget) => {
        if (!budget.failure || reportedOutputLimits.has(turnId)) return;
        reportedOutputLimits.add(turnId);
        recovery?.diagnostic({ kind: 'structured_output_limit', method: 'error', requestId: null,
          elapsedMs: Math.min(Math.max(0, Date.now() - startedAtMs), 86_400_000), count: 0,
          threadId, turnId, failureCode: 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED', outputLimit: budget.failure });
      };
      const acceptOutput = (turnId: string, itemId: string, text: string, append: boolean) => {
        if (reconcilingFailure) return false;
        const budget = outputBudgets.get(turnId) ?? new StructuredOutputBudget();
        outputBudgets.set(turnId, budget);
        if (budget.accept(itemId, text, append)) return true;
        traceOutputLimit(turnId, budget);
        const error = new CodexTurnFailure({ code: 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED', threadId, turnId });
        if (expectedTurnId === null) {
          connectionRecoveries.set(turnId, { startedAt: Date.now(), retries: HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT, error });
        } else void reconcileFailure(error);
        return false;
      };
      const onItemStarted = (notification: ItemLifecycleNotification) => {
        noteLifecycle(notification, 'started');
        if (!matches(notification.threadId, notification.turnId) || typeof notification.item?.id !== 'string'
          || notification.item.id.length === 0 || notification.item.type !== 'agentMessage') return;
        const phases = streamedMessagePhase.get(notification.turnId) ?? new Map<string, string | null>();
        phases.set(notification.item.id, notification.item.phase ?? null);
        streamedMessagePhase.set(notification.turnId, phases);
        rememberMessageOrder(notification.turnId, notification.item.id);
      };
      const onItemCompleted = (notification: ItemLifecycleNotification) => {
        noteLifecycle(notification, 'completed');
        if (!matches(notification.threadId, notification.turnId) || typeof notification.item?.id !== 'string'
          || notification.item.id.length === 0) return;
        if (notification.item.type === 'webSearch') {
          const items = completedWebSearchItems.get(notification.turnId) ?? new Map<string, TurnItem>();
          items.set(notification.item.id, notification.item);
          completedWebSearchItems.set(notification.turnId, items);
          return;
        }
        if (notification.item.type !== 'agentMessage') return;
        if (typeof notification.item.text === 'string'
          && !acceptOutput(notification.turnId, notification.item.id, notification.item.text, false)) return;
        noteContentProgress(notification.turnId, notification.item.text);
        const messages = completedMessages.get(notification.turnId) ?? new Map<string, TurnItem>();
        messages.set(notification.item.id, notification.item);
        completedMessages.set(notification.turnId, messages);
        const phases = streamedMessagePhase.get(notification.turnId) ?? new Map<string, string | null>();
        phases.set(notification.item.id, notification.item.phase ?? null);
        streamedMessagePhase.set(notification.turnId, phases);
        rememberMessageOrder(notification.turnId, notification.item.id);
      };
      const onAgentMessageDelta = (notification: AgentMessageDeltaNotification) => {
        if (!matches(notification.threadId, notification.turnId) || typeof notification.itemId !== 'string'
          || !notification.itemId.length || typeof notification.delta !== 'string' || !notification.delta.length) return;
        if (!acceptOutput(notification.turnId, notification.itemId, notification.delta, true)) return;
        noteProgress(notification.turnId);
        noteContentProgress(notification.turnId, notification.delta);
        const messages = streamedMessageText.get(notification.turnId) ?? new Map<string, string>();
        messages.set(notification.itemId, `${messages.get(notification.itemId) ?? ''}${notification.delta}`);
        streamedMessageText.set(notification.turnId, messages);
        rememberMessageOrder(notification.turnId, notification.itemId);
      };
      const onReasoningTextDelta = (notification: ReasoningTextDeltaNotification) => {
        if (matches(notification.threadId, notification.turnId) && typeof notification.itemId === 'string'
          && notification.itemId.length > 0 && typeof notification.delta === 'string' && notification.delta.length > 0
          && Number.isInteger(notification.contentIndex) && notification.contentIndex >= 0) {
          noteProgress(notification.turnId); noteContentProgress(notification.turnId, notification.delta);
        }
      };
      const onReasoningSummaryDelta = (notification: ReasoningSummaryTextDeltaNotification) => {
        if (matches(notification.threadId, notification.turnId) && typeof notification.itemId === 'string'
          && notification.itemId.length > 0 && typeof notification.delta === 'string' && notification.delta.length > 0
          && Number.isInteger(notification.summaryIndex) && notification.summaryIndex >= 0) {
          noteProgress(notification.turnId); noteContentProgress(notification.turnId, notification.delta);
        }
      };
      const onTokenUsageUpdated = (notification: {
        threadId: string; turnId: string;
        tokenUsage?: { total?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } };
      }) => {
        if (!matches(notification.threadId, notification.turnId)) return;
        // 每次调用新建 thread；total 含本轮搜索前后所有模型响应，last 只含最后一次响应。
        const total = notification.tokenUsage?.total;
        if (!total || !Number.isFinite(total.inputTokens) || !Number.isFinite(total.outputTokens)
          || !Number.isFinite(total.cachedInputTokens) || total.inputTokens! < 0
          || total.outputTokens! < 0 || total.cachedInputTokens! < 0) return;
        tokenUsageByTurn.set(notification.turnId, {
          inputTokens: total.inputTokens!, outputTokens: total.outputTokens!, cachedInputTokens: total.cachedInputTokens!
        });
      };
      const onCompleted = (notification: TurnCompleted) => {
        if (!notification.turn || !matches(notification.threadId, notification.turn.id)) return;
        // 独立检查完整终态；不能把本地截断的文本或超大完成帧当作成功。
        const budget = new StructuredOutputBudget();
        if (notification.turn.status === 'completed' && notification.turn.items.some((item, index) =>
          item.type === 'agentMessage' && typeof item.text === 'string'
          && !budget.accept(item.id ?? `complete-${index}`, item.text, false))) {
          traceOutputLimit(notification.turn.id, budget);
          fail(new CodexTurnFailure({ code: 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED', threadId, turnId: notification.turn.id }));
          return;
        }
        if (expectedTurnId === null) { earlyCompletions.set(notification.turn.id, notification); return; }
        const capture = captureFor(notification);
        settled = true;
        cleanup();
        resolve(capture);
      };
      const onServerError = (notification: ErrorNotification | null) => {
        if (!notification || !matches(notification.threadId, notification.turnId)) {
          // 仅记“未关联”，不能把其他任务的正文或标识拼进本任务诊断。
          if (!settled) traceConnection('connection_ignored_unmatched', null);
          return;
        }
        const error = createCodexTurnFailure({ threadId, turnId: notification.turnId, status: 'failed', error: notification.error });
        if (notification.willRetry === true) {
          if (error.details.code === 'CODEX_OUTPUT_LIMIT_EXCEEDED') {
            // 输出已明确不完整，重连同一超大输出不会补齐本地回执；保持真实终态监听。
            if (expectedTurnId === null) {
              connectionRecoveries.set(notification.turnId, { startedAt: Date.now(), retries: HEALTH_CONNECTION_RECOVERY_RETRY_LIMIT, error });
            } else void reconcileFailure(error);
            return;
          }
          if (error.details.code !== 'CODEX_CONNECTION_FAILED') {
            traceConnection('connection_ignored_unclassified', notification.turnId,
              ['CODEX_QUOTA_EXHAUSTED','CODEX_RATE_LIMITED','CODEX_REQUEST_LIMITED_UNKNOWN','CODEX_MODEL_BUSY'].includes(error.details.code)
                ? error.details.code as RuntimeRecoveryDiagnostic['failureCode'] : 'OTHER');
            // 认证、额度和明确限流不能被运行时的 willRetry 包装为无限连接恢复。
            if (['CODEX_QUOTA_EXHAUSTED','CODEX_RATE_LIMITED','CODEX_REQUEST_LIMITED_UNKNOWN'].includes(error.details.code)
              || error.details.httpStatus === 401 || error.details.httpStatus === 403) fail(error, true);
            return;
          }
          const previous = connectionRecoveries.get(notification.turnId);
          const total = (connectionTotals.get(notification.turnId) ?? 0) + 1;
          connectionTotals.set(notification.turnId, total);
          connectionRecoveries.set(notification.turnId, { startedAt: previous?.startedAt ?? Date.now(),
            retries: total, error });
          persistConnection(notification.turnId); traceConnection('connection_retry', notification.turnId, 'CODEX_CONNECTION_FAILED');
          armConnectionRecovery();
          return;
        }
        if (notification.willRetry !== false) return;
        // willRetry=false 是对应轮次的明确失败回执，沿完成路径持久化终态后再抛错。
        // 不能先拒绝 promise，导致已结束请求一直保留为 turn_running。
        onCompleted({ threadId, turn: { id: notification.turnId, status: 'failed', items: [], error: notification.error } });
      };
      const onExit = () => fail(new Error('CODEX_RUNTIME_EXITED'));
      const onProcessError = () => fail(new Error('CODEX_RUNTIME_EXITED'));
      const cleanup = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (absoluteTimer !== null) clearTimeout(absoluteTimer);
        if (connectionTimer !== null) clearTimeout(connectionTimer);
        connectionTimer = null;
        idleTimer = absoluteTimer = null;
        client.off('turn/completed', onCompleted);
        client.off('item/started', onItemStarted);
        client.off('item/completed', onItemCompleted);
        client.off('item/agentMessage/delta', onAgentMessageDelta);
        client.off('item/reasoning/textDelta', onReasoningTextDelta);
        client.off('item/reasoning/summaryTextDelta', onReasoningSummaryDelta);
        client.off('thread/tokenUsage/updated', onTokenUsageUpdated);
        client.off('serverError', onServerError);
        client.off('processExit', onExit);
        client.off('processError', onProcessError);
      };
      cleanupExternal = cleanup;
      acceptSnapshot = onCompleted;
      rejectExternal = fail;
      applyEarlyProgress = armIdleAt;
      applyConnectionRecovery = armConnectionRecovery;
      client.on('turn/completed', onCompleted);
      client.on('item/started', onItemStarted);
      client.on('item/completed', onItemCompleted);
      client.on('item/agentMessage/delta', onAgentMessageDelta);
      client.on('item/reasoning/textDelta', onReasoningTextDelta);
      client.on('item/reasoning/summaryTextDelta', onReasoningSummaryDelta);
      client.on('thread/tokenUsage/updated', onTokenUsageUpdated);
      client.on('serverError', onServerError);
      client.on('processExit', onExit);
      client.on('processError', onProcessError);
      applyAbsoluteDeadline = () => {
        if (absoluteTimer !== null || settled) return;
        const originalStartedAt = recovery?.initial?.turnStartedAt ? Date.parse(recovery.initial.turnStartedAt) : startedAtMs;
        absoluteTimer = setTimeout(timeout, Math.max(0, originalStartedAt + HEALTH_MODEL_TURN_MAX_DURATION_MS - Date.now()));
      };
      // 先读取已发送轮次的真实状态：已完成回包即使隔天恢复也可复用；仍在运行才沿用原截止时间。
      if (!recovery?.initial) applyAbsoluteDeadline();
      armIdleAt(startedAtMs);
    });
    return {
      promise,
      setTurnId: (turnId) => {
        if (expectedTurnId === turnId) return;
        if (settled) {
          // 在等待已结束后才到达的 turn/start 不能复活，也不能留下仍在后台输出的轮次。
          void client.request('turn/interrupt', { threadId, turnId }).catch(() => undefined);
          return;
        }
        expectedTurnId = turnId;
        const earlyCompletion = earlyCompletions.get(turnId);
        if (earlyCompletion) {
          const capture = captureFor(earlyCompletion);
          settled = true;
          cleanupExternal();
          resolvePromise(capture);
        } else {
          applyAbsoluteDeadline();
          applyConnectionRecovery();
          if (earlyProgressAt.has(turnId)) applyEarlyProgress(earlyProgressAt.get(turnId)!);
        }
        earlyCompletions.clear(); earlyProgressAt.clear();
      },
      acceptSnapshot,
      observedCompletion: (turnId) => turnId ? earlyCompletions.get(turnId)
        : earlyCompletions.size === 1 ? [...earlyCompletions.values()][0] : undefined,
      cancel: (reason) => {
        if (reason) rejectExternal(reason);
        else { settled = true; cleanupExternal(); }
      }
    };
  }

  private setState(next: AccountState): void {
    const changedAccount = this.state.status === 'connected'
      && (next.status !== 'connected' || next.displayLabel !== this.state.displayLabel);
    this.state = next;
    for (const run of this.activeRuns.values()) {
      if (run.channelKey === 'codex' && run.fingerprint && !this.matchesAccountFingerprint(run.fingerprint)) run.cancel(new Error('JOB_AUTH_ACCOUNT_CHANGED'));
    }
    if (changedAccount) this.turnScheduler.resetCooldown();
    this.emit('stateChanged', structuredClone(this.state));
  }

  private matchesAccountFingerprint(expected: string): boolean {
    return this.state.status === 'connected' && stableHash({ provider: 'codex-chatgpt', displayLabel: this.state.displayLabel }) === expected;
  }

  private assertExpectedAccountFingerprint(expected: string | undefined): void {
    if (expected !== undefined && !this.matchesAccountFingerprint(expected)) throw new Error('JOB_AUTH_ACCOUNT_CHANGED');
  }

  private async verifyExpectedAccountFingerprint(expected: string | undefined, client: RuntimeClient): Promise<void> {
    if (expected === undefined) return;
    // 帐号更新通知的读取可能晚于 thread/turn 回执；未确认当前帐号前不发送资料或接纳结果。
    if (this.accountReadInFlight?.client === client) await this.accountReadInFlight.promise;
    if (this.client !== client) throw new Error('CODEX_RUNTIME_EXITED');
    this.assertExpectedAccountFingerprint(expected);
  }

  private setPendingLogin(loginId: string): void {
    this.clearPendingLogin();
    this.pendingLoginId = loginId;
    this.loginTimer = setTimeout(() => {
      if (this.pendingLoginId !== loginId) return;
      this.pendingLoginId = null;
      this.loginTimer = null;
      this.setState({ ...this.state, status: 'error', displayLabel: '登录已超时，请重试' });
      void this.client?.request('account/login/cancel', { loginId }).catch(() => undefined);
    }, 10 * 60_000);
  }

  private clearPendingLogin(): void {
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
    this.pendingLoginId = null;
  }
}

export type { CodexRpcClient };
