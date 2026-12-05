import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { fileTypeFromBuffer } from 'file-type';
import {
  AI_CLI_PROVIDER_PRESETS,
  DEFAULT_RECOMMENDED_MODEL,
  findHttpProviderPreset,
  hasUrlEmbeddedCredential,
  inferProviderRecipientLabel,
  isKnownTextOnlyModel,
  parseCliProviderFromBaseUrl,
  sanitizeEndpointUrlForDisplay,
  v4ActionUpdateInputSchema,
  v4AiSaveAndTestInputSchema,
  v4ChatCreateThreadInputSchema,
  v4ChatExtractNotesInputSchema,
  v4ChatGetAttachmentInputSchema,
  v4ChatSendMessageInputSchema,
  v4ChatThreadRefInputSchema,
  v4DocumentsImportPathsInputSchema,
  v4DocumentsReassignInputSchema,
  v4FactsUpdateInputSchema,
  v4MemberNoteSaveInputSchema,
  v4MemberSaveInputSchema,
  v4QueueProcessAllInputSchema,
  type V4ActionItemView,
  type V4AiSettingsView,
  type V4ApiProtocol,
  type V4BootstrapPayload,
  type V4ChatAttachmentInput,
  type V4ChatAttachmentPayload,
  type V4ChatAttachmentView,
  type V4ChatExtractNotesResult,
  type V4ChatMessageView,
  type V4ChatSendAck,
  type V4ChatThreadDetail,
  type V4ChatThreadSummary,
  type V4DetectedCliView,
  type V4DocumentsQueuePayload,
  type V4EventPayloadMap,
  type V4ImportFilesResult,
  type V4LifestyleGuideView,
  type V4MemberDocumentSummaryView,
  type V4MemberNoteView,
  type V4MemberOverview,
  type V4MemberSummary,
  type V4PagePreviewPayload,
  type V4PickedChatImage,
  type V4ProcessAllResult,
  type V4QueueStats,
  type V4Result
} from '@contracts';
import {
  assistantMessageCitesIneligibleDoc,
  buildChatThreadTitle,
  buildLabMergeCandidates,
  buildMemberChatContext,
  clearCliProbeCache,
  CliAgentModelClient,
  computeLabMergeFingerprint,
  createSafeChatStreamGate,
  detectAcuteRedFlags,
  detectInstalledClis,
  DirectHttpModelClient,
  extractChatCitations,
  extractChatDocumentProvenanceCitations,
  extractHealthNotesFromChat,
  hasPotentialSemanticMergeCandidates,
  isCliChatInputSafe,
  MAX_CHAT_HISTORY_MESSAGES,
  MAX_CHAT_IMAGE_TURNS,
  MAX_CHAT_TOTAL_IMAGES,
  ModelError,
  openPdfDocument,
  PersistentV4Scheduler,
  prepareDocument,
  readRasterDimensions,
  renderHeicImagesToPngs,
  resolveCliExecutable,
  resolveSemanticLabMerges,
  sanitizeChatAssistantReply,
  selectChatHistoryWindow,
  stripInvalidChatCitations,
  type ChatHistorySourceMessage,
  type MemberChatContextBundle,
  type ModelClient,
  type ModelImageInput,
  type SchedulerEvent
} from '@engine';
import {
  createSchedulerStoreAdapter,
  importLegacyV3Database,
  openV4HealthStore,
  type ChatAttachmentRecordV4,
  type ChatMessageRecordV4,
  type ChatThreadSummaryRecordV4,
  type MemberRecordV4,
  type V4HealthStore
} from '@storage';
import { ApiKeyVault, type SafeStorageBackend } from './ai-providers/api-key-vault.js';

const AI_SETTINGS_KEY = 'ai_connection_v4';
const CONSENT_SETTINGS_KEY = 'ai_consent_v4';
const CHAT_CONSENT_SETTINGS_KEY = 'ai_consent_chat_v4';
const CHAT_EXTRACT_CONSENT_SETTINGS_KEY = 'ai_consent_chat_extract_v4';
const ACTIVE_MEMBER_KEY = 'active_member_id_v4';
const DISPLAY_PREFS_KEY = 'display_preferences_v4';
const FREELIST_SCRUB_STATE_KEY = 'freelist_scrub_v1';
const DEFAULT_CONCURRENCY = 4;
const CLI_DETECT_CACHE_TTL_MS = 30_000;
const SEMANTIC_MERGE_FAILURE_COOLDOWN_MS = 5 * 60_000;
const MAX_IMPORT_FILE_BYTES = 80 * 1024 * 1024;
const MAX_CHAT_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_CHAT_TOTAL_BATCH_BYTES = 36 * 1024 * 1024;
const MAX_CHAT_IMAGE_EDGE = 1600;
const MAX_CHAT_THUMB_EDGE = 240;
const MAX_CHAT_IMAGE_PIXELS = 36_000_000;
const MAX_CHAT_HISTORY_LOAD_MESSAGES = 80;
const SUPPORTED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.docx', '.doc', '.txt']);

interface StoredAiConfig {
  configured: boolean;
  protocol: V4ApiProtocol;
  baseUrl: string;
  model: string;
  assessModel: string | null;
  reviewModel: string | null;
  concurrency: number;
  recipientLabel: string;
  cliExecutablePath?: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  lastTestLatencyMs: number | null;
}

interface StoredConsent {
  recipientLabel: string;
  endpointKey?: string;
  consentedAt: string;
}

export type V4EventEmitter = <K extends keyof V4EventPayloadMap>(
  event: K,
  payload: V4EventPayloadMap[K]
) => void;

export type V4ModelClientFactory = (params: {
  protocol: V4ApiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  concurrency: number;
  recipient: string;
  cliExecutablePath?: string | null;
}) => ModelClient;

export type V4CliDetector = () => V4DetectedCliView[] | Promise<V4DetectedCliView[]>;

function buildDefaultDetectedClis(): V4DetectedCliView[] {
  return AI_CLI_PROVIDER_PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.label,
    installed: false,
    executablePath: null,
    version: null,
    diagnostic: null
  }));
}

function fail<T>(
  code: string,
  message: string,
  retryable = false,
  extra?: {
    recipientLabel?: string;
    endpointUrl?: string;
    endpointKey?: string;
    consentScope?: 'documents' | 'chat' | 'chat_extract';
  }
): V4Result<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable,
      ...(extra?.recipientLabel ? { recipientLabel: extra.recipientLabel } : {}),
      ...(extra?.endpointUrl ? { endpointUrl: extra.endpointUrl } : {}),
      ...(extra?.endpointKey ? { endpointKey: extra.endpointKey } : {}),
      ...(extra?.consentScope ? { consentScope: extra.consentScope } : {})
    }
  };
}

function normalizeEndpointBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^cli:\/\//i.test(trimmed)) {
    const cliId = parseCliProviderFromBaseUrl(trimmed);
    if (cliId) return `cli://${cliId}`;
    return trimmed.replace(/#.*$/, '').replace(/\/+$/, '');
  }
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}${parsed.search || ''}`;
  } catch {
    const noHash = trimmed.replace(/#.*$/, '');
    const qIdx = noHash.indexOf('?');
    if (qIdx >= 0) {
      return `${noHash.slice(0, qIdx).replace(/\/+$/, '')}${noHash.slice(qIdx)}`;
    }
    return noHash.replace(/\/+$/, '');
  }
}

function canonicalEndpointKey(protocol: V4ApiProtocol, baseUrl: string): string {
  let rawCanonical: string;
  const trimmed = baseUrl.trim();
  if (protocol === 'cli_agent' || /^cli:\/\//i.test(trimmed)) {
    const cliId = parseCliProviderFromBaseUrl(trimmed);
    if (cliId) {
      rawCanonical = `v4:cli_agent:cli://${cliId}`;
    } else {
      const clean = trimmed.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase() || 'custom';
      rawCanonical = `v4:${protocol}:${clean}`;
    }
  } else {
    try {
      const parsed = new URL(trimmed);
      const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
      rawCanonical = `v4:${protocol}:${parsed.origin.toLowerCase()}${pathname}${parsed.search || ''}`;
    } catch {
      const noHash = trimmed.replace(/#.*$/, '');
      const qIdx = noHash.indexOf('?');
      const pathPart = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).replace(/\/+$/, '').toLowerCase() || 'custom';
      const searchPart = qIdx >= 0 ? noHash.slice(qIdx) : '';
      rawCanonical = `v4:${protocol}:${pathPart}${searchPart}`;
    }
  }
  if (rawCanonical.length <= 120) {
    return rawCanonical;
  }
  const digest = createHash('sha256').update(rawCanonical).digest('hex');
  return `v4h:${protocol}:${digest}`;
}

function extractOpenCodeProviders(cfg: {
  model?: string | null;
  assessModel?: string | null;
  reviewModel?: string | null;
}): string[] {
  const providers = new Set<string>();
  for (const raw of [cfg.model, cfg.assessModel, cfg.reviewModel]) {
    const trimmed = raw?.trim() ?? '';
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const provider = trimmed.slice(0, slashIdx).trim().toLowerCase();
      if (provider) providers.add(provider);
    }
  }
  return [...providers].sort();
}

/** 构造用于知情同意校验的精确接收方端点键（HTTP 保持原 canonicalEndpointKey，CLI 额外绑定显式或自动探测的可执行路径摘要与 OpenCode 上游 provider） */
function buildConsentEndpointKey(
  cfg: {
    protocol: V4ApiProtocol;
    baseUrl: string;
    model?: string | null;
    assessModel?: string | null;
    reviewModel?: string | null;
    cliExecutablePath?: string | null;
  },
  detectedClis?: readonly V4DetectedCliView[]
): string {
  const baseKey = canonicalEndpointKey(cfg.protocol, cfg.baseUrl);
  if (cfg.protocol !== 'cli_agent') {
    return baseKey;
  }
  const suffixes: string[] = [];
  const cliId = parseCliProviderFromBaseUrl(cfg.baseUrl);
  const explicitExecPath = cfg.cliExecutablePath?.trim() ?? '';
  const detectedExecPath = !explicitExecPath && cliId
    ? (detectedClis?.find((item) => item.id === cliId)?.executablePath?.trim() ?? '')
    : '';
  const effectiveExecPath = explicitExecPath || detectedExecPath;
  if (effectiveExecPath) {
    const normalizedExecPath = effectiveExecPath.replace(/\\/g, '/');
    const pathHash = createHash('sha256').update(normalizedExecPath).digest('hex').slice(0, 16);
    suffixes.push(`bin=${pathHash}`);
  }
  if (cliId === 'opencode') {
    const providers = extractOpenCodeProviders(cfg);
    if (providers.length > 0) {
      suffixes.push(`provider=${providers.join(',')}`);
    }
  }
  if (suffixes.length === 0) {
    return baseKey;
  }
  const combined = `${baseKey}|${suffixes.join('|')}`;
  if (combined.length <= 120) {
    return combined;
  }
  const digest = createHash('sha256').update(combined).digest('hex');
  return `v4h:cli_agent:${digest}`;
}

function buildVaultProviderKey(protocol: V4ApiProtocol, baseUrl: string): string {
  return canonicalEndpointKey(protocol, baseUrl);
}

function legacyHostProviderKey(protocol: V4ApiProtocol, baseUrl: string): string | null {
  if (protocol === 'cli_agent' || /^cli:\/\//i.test(baseUrl.trim())) {
    return null;
  }
  try {
    const parsed = new URL(baseUrl.trim());
    return `v4:${protocol}:${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function inferRecipientLabel(protocol: V4ApiProtocol, baseUrl: string, custom?: string): string {
  return inferProviderRecipientLabel(protocol, baseUrl, custom);
}

function isLocalPrivateUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === '127.0.0.1'
      || host === 'localhost'
      || host === '::1'
      || host.endsWith('.local')
      || host.startsWith('10.')
      || host.startsWith('192.168.')
      || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

function isHttpApiKeyOptional(protocol: V4ApiProtocol, baseUrl: string): boolean {
  if (protocol === 'cli_agent') return true;
  const preset = findHttpProviderPreset(protocol, baseUrl);
  if (preset && preset.requiresApiKey === false) return true;
  return isLocalPrivateUrl(baseUrl);
}

function resolveMaxPagesPerBatch(protocol: V4ApiProtocol, baseUrl: string): number {
  if (protocol === 'cli_agent') return 3;
  const preset = findHttpProviderPreset(protocol, baseUrl);
  if (preset && (preset.category === 'china' || preset.category === 'local')) {
    return 4;
  }
  if (isLocalPrivateUrl(baseUrl)) return 4;
  return 6;
}

function formatLocalDateIso(now = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function defaultAiConfig(): StoredAiConfig {
  return {
    configured: false,
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: DEFAULT_RECOMMENDED_MODEL,
    assessModel: null,
    reviewModel: null,
    concurrency: DEFAULT_CONCURRENCY,
    recipientLabel: '未配置模型服务',
    cliExecutablePath: null,
    lastTestOk: null,
    lastTestMessage: null,
    lastTestLatencyMs: null
  };
}

/**
 * V4 桌面端核心业务服务（脱离 Electron 框架可直接测试）：
 * - 单一持有 V4HealthStore（13 表）与 ApiKeyVault（钥匙串/DPAPI 加密密钥）；
 * - 启动时自动探测并无损导入旧 V3 health.db（含冷备份 + 恢复中断任务）；
 * - 全部 19 条 IPC 请求均在此处汇总，绝不泄露明文密钥或未脱敏敏感原文。
 */
export class V4AppService {
  readonly store: V4HealthStore;
  readonly vaultSecrets: ApiKeyVault;
  readonly legacyMigratedCount: number;
  private readonly onEvent: V4EventEmitter | undefined;
  private readonly clientFactory: V4ModelClientFactory;
  private readonly hasCustomClientFactory: boolean;
  private readonly cliDetector: V4CliDetector | null;
  private detectedClisCache: V4DetectedCliView[] = buildDefaultDetectedClis();
  private detectedClisUpdatedAt = 0;
  private cliRefreshPromise: Promise<void> | null = null;
  private isShutDown = false;
  private activeAbortController: AbortController | null = null;
  private runningPromise: Promise<void> | null = null;
  private aiConfigRevision = 0;
  private runningConfigRevision: number | null = null;
  private runToken = 0;
  private readonly enableBackgroundSemanticMerge: boolean;
  private readonly semanticMergeInFlight = new Map<string, Promise<boolean>>();
  private readonly semanticMergeRetryAfterMs = new Map<string, number>();
  private semanticMergeAbortController: AbortController | null = null;
  private readonly activeChatStreams = new Map<string, AbortController>();
  private readonly activeChatModelStreams = new Map<string, { memberId: string; controller: AbortController }>();
  private readonly docAbortedChatControllers = new WeakSet<AbortController>();
  private readonly memberDocsRevision = new Map<string, number>();
  private readonly pendingChatControllers = new Set<{ memberId: string; threadId?: string; controller: AbortController }>();
  private readonly chatStreamPromises = new Map<string, Promise<void>>();
  private readonly activeChatNoteExtractions = new Map<AbortController, { memberId: string; threadId: string }>();

  private getMemberDocsRevision(memberId: string): number {
    return this.memberDocsRevision.get(memberId) ?? 0;
  }

  private bumpMemberDocsRevision(memberId: string | null | undefined): void {
    if (!memberId) return;
    this.memberDocsRevision.set(memberId, this.getMemberDocsRevision(memberId) + 1);
  }

  private abortActiveChatsForMember(memberId: string | null | undefined): void {
    if (!memberId) return;
    for (const entry of this.activeChatModelStreams.values()) {
      if (entry.memberId === memberId && !entry.controller.signal.aborted) {
        this.docAbortedChatControllers.add(entry.controller);
        entry.controller.abort();
      }
    }
    for (const [controller, meta] of this.activeChatNoteExtractions.entries()) {
      if (meta.memberId === memberId && !controller.signal.aborted) {
        controller.abort();
      }
    }
  }

  constructor(params: {
    workspaceDir: string;
    secretsDir: string;
    safeStorage?: SafeStorageBackend | null;
    onEvent?: V4EventEmitter;
    clientFactory?: V4ModelClientFactory;
    cliDetector?: V4CliDetector | null;
    enableBackgroundSemanticMerge?: boolean;
  }) {
    this.enableBackgroundSemanticMerge = params.enableBackgroundSemanticMerge ?? !process.env.VITEST;
    this.store = openV4HealthStore({ workspaceDir: params.workspaceDir });
    this.vaultSecrets = new ApiKeyVault({
      storageDir: params.secretsDir,
      ...(params.safeStorage !== undefined ? { safeStorage: params.safeStorage } : {})
    });
    this.onEvent = params.onEvent;
    this.hasCustomClientFactory = Boolean(params.clientFactory);
    this.clientFactory = params.clientFactory ?? ((cfg) => {
      if (cfg.protocol === 'cli_agent') {
        const cliId = parseCliProviderFromBaseUrl(cfg.baseUrl);
        if (!cliId) {
          throw new ModelError({
            code: 'fatal',
            retryable: false,
            safeMessage: `不受支持的本机 CLI 地址：${sanitizeEndpointUrlForDisplay(cfg.baseUrl)}`
          });
        }
        return new CliAgentModelClient({
          cliId,
          model: cfg.model,
          executablePath: cfg.cliExecutablePath ?? null,
          recipient: cfg.recipient,
          defaultConcurrency: Math.min(cfg.concurrency, 4)
        });
      }
      return new DirectHttpModelClient({
        protocol: cfg.protocol,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        recipient: cfg.recipient,
        defaultConcurrency: cfg.concurrency,
        ...(isLocalPrivateUrl(cfg.baseUrl) ? { defaultTimeouts: { ttfbMs: 180_000 } } : {})
      });
    });

    if (params.cliDetector !== undefined) {
      this.cliDetector = params.cliDetector;
    } else if (!params.clientFactory && !process.env.VITEST) {
      this.cliDetector = () => detectInstalledClis();
    } else {
      this.cliDetector = null;
    }

    // 若存在旧版 V3 health.db，自动执行一次幂等零丢失迁入
    let migrated = 0;
    const legacyDbPath = join(this.store.workspaceDir, 'health.db');
    if (existsSync(legacyDbPath)) {
      try {
        const receipt = importLegacyV3Database({ legacyDbPath, store: this.store });
        if (!receipt.alreadyImported) {
          migrated = receipt.counts.documents + receipt.counts.members;
        }
      } catch {
        // 旧库损坏时不阻断 V4 启动，保留原文件不动
      }
    }
    this.legacyMigratedCount = migrated;
    this.store.jobs.recoverInterruptedJobsOnStartup();
    this.store.chat.markInterruptedStreamsAborted();
    try {
      this.scrubLegacyConsentCredential();
      this.migrateLegacyHostKeyForConfig(this.getStoredAiConfig());
      this.ensureFreelistCompacted(false);
    } catch {
      // 畸形或超长旧密钥记录不阻断主进程启动
    }
    if (this.cliDetector) {
      void this.refreshDetectedClisAsync(false);
    }
  }

  /** 刷新本机 CLI 探测缓存（同步或异步探测均兼容，且在服务关闭后安全忽略过期回调） */
  private refreshDetectedClisAsync(force = false): Promise<void> {
    if (this.isShutDown || !this.cliDetector) {
      return Promise.resolve();
    }
    if (
      !force
      && this.detectedClisUpdatedAt > 0
      && Date.now() - this.detectedClisUpdatedAt < CLI_DETECT_CACHE_TTL_MS
    ) {
      return Promise.resolve();
    }
    if (this.cliRefreshPromise && !force) {
      return this.cliRefreshPromise;
    }

    let pending: V4DetectedCliView[] | Promise<V4DetectedCliView[]>;
    try {
      pending = this.cliDetector();
    } catch {
      return Promise.resolve();
    }

    if (Array.isArray(pending)) {
      if (!this.isShutDown) {
        this.detectedClisCache = pending.map((item) => ({ ...item }));
        this.detectedClisUpdatedAt = Date.now();
      }
      return Promise.resolve();
    }

    const task = pending
      .then((list) => {
        if (!this.isShutDown && Array.isArray(list)) {
          this.detectedClisCache = list.map((item) => ({ ...item }));
          this.detectedClisUpdatedAt = Date.now();
        }
      })
      .catch(() => {
        // 探测失败保留已有缓存，不阻断主进程
      })
      .finally(() => {
        if (this.cliRefreshPromise === task) {
          this.cliRefreshPromise = null;
        }
      });
    this.cliRefreshPromise = task;
    return task;
  }

  private getDetectedClisSnapshot(): V4DetectedCliView[] {
    return this.detectedClisCache.map((item) => ({ ...item }));
  }

  /** 启动或切换端点时将旧版仅按主机保存的密钥一次性迁至精确端点（并清理旧主机键），杜绝后续跨路径误继承 */
  private migrateLegacyHostKeyForConfig(cfg: StoredAiConfig | null | undefined): void {
    if (!cfg?.configured || cfg.protocol === 'cli_agent') return;
    const exactKey = buildVaultProviderKey(cfg.protocol, cfg.baseUrl);
    const legacyKey = legacyHostProviderKey(cfg.protocol, cfg.baseUrl);
    if (!legacyKey || legacyKey === exactKey) return;
    const legacySecret = this.vaultSecrets.getApiKey(legacyKey);
    if (!legacySecret) return;
    if (!this.vaultSecrets.getApiKey(exactKey)) {
      this.vaultSecrets.setApiKey(exactKey, legacySecret);
    }
    this.vaultSecrets.deleteApiKey(legacyKey);
  }

  private mapMemberSummary(member: MemberRecordV4): V4MemberSummary {
    const docs = this.store.documents.listDocuments({ memberId: member.id });
    const attentions = this.store.facts.listAttentionItems({ memberId: member.id, status: 'open' });
    const published = this.store.assessments.getPublishedSnapshot(member.id);
    return {
      id: member.id,
      displayName: member.displayName,
      relation: member.relation,
      birthYear: member.birthYear,
      genderContext: member.genderContext,
      aliases: member.aliases,
      familyContextNote: member.familyContextNote,
      dataVersion: member.dataVersion,
      documentCount: docs.length,
      attentionCount: attentions.length,
      hasPublishedAssessment: Boolean(published),
      assessmentOutdated: Boolean(published?.isOutdated)
    };
  }

  private markFreelistCompactPending(): void {
    this.store.jobs.setSetting(FREELIST_SCRUB_STATE_KEY, {
      status: 'pending',
      updatedAt: new Date().toISOString()
    });
  }

  private isWalCheckpointIncomplete(result: unknown): boolean {
    const rows = Array.isArray(result) ? result : (result && typeof result === 'object' ? [result] : []);
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as { busy?: unknown; log?: unknown; checkpointed?: unknown };
      if (typeof rec.busy === 'number' && rec.busy !== 0) {
        return true;
      }
      if (
        typeof rec.log === 'number'
        && typeof rec.checkpointed === 'number'
        && rec.log >= 0
        && rec.checkpointed >= 0
        && rec.checkpointed < rec.log
      ) {
        return true;
      }
    }
    return false;
  }

  /** 在清洗/覆盖敏感 URL 或升级旧库后清零释放页并截断 WAL；若遇 busy/未完全截断或 SQLITE_BUSY 则保留 pending 并在下次读/重开时自动重跑 */
  private ensureFreelistCompacted(force = false): void {
    const state = this.store.jobs.getSetting<{ status?: string }>(FREELIST_SCRUB_STATE_KEY);
    if (!force && state?.status === 'done') {
      return;
    }
    try {
      const preCheckpoint = this.store.db.pragma('wal_checkpoint(TRUNCATE)');
      if (this.isWalCheckpointIncomplete(preCheckpoint)) {
        this.markFreelistCompactPending();
        return;
      }
      this.store.db.exec('VACUUM');
      const postCheckpoint = this.store.db.pragma('wal_checkpoint(TRUNCATE)');
      if (this.isWalCheckpointIncomplete(postCheckpoint)) {
        this.markFreelistCompactPending();
        return;
      }
      this.store.jobs.setSetting(FREELIST_SCRUB_STATE_KEY, {
        status: 'done',
        updatedAt: new Date().toISOString()
      });
    } catch {
      this.markFreelistCompactPending();
    }
  }

  /** 清洗历史知情同意记录中可能携带 userinfo 或敏感 query 参数（如 ?token= / ?client_secret=）的 endpointKey，命中则直接删除 */
  private scrubLegacyConsentCredential(settingKey = CONSENT_SETTINGS_KEY): StoredConsent | null {
    const consent = this.store.jobs.getSetting<StoredConsent>(settingKey);
    if (!consent) return null;
    if (typeof consent.endpointKey === 'string' && consent.endpointKey.length > 0) {
      const candidateUrl = consent.endpointKey.replace(/^v4:[^:]+:/i, '');
      const hasCreds =
        hasUrlEmbeddedCredential(candidateUrl)
        || hasUrlEmbeddedCredential(consent.endpointKey)
        || (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidateUrl) && hasUrlEmbeddedCredential(`https://${candidateUrl}`));
      if (hasCreds) {
        this.store.db.prepare('DELETE FROM app_settings WHERE key = ?').run(settingKey);
        this.markFreelistCompactPending();
        this.ensureFreelistCompacted(true);
        return null;
      }
    }
    return consent;
  }

  private scrubEmbeddedCredentialsFromStoredConfig(cfg: StoredAiConfig): StoredAiConfig {
    this.scrubLegacyConsentCredential(CONSENT_SETTINGS_KEY);
    this.scrubLegacyConsentCredential(CHAT_CONSENT_SETTINGS_KEY);
    this.scrubLegacyConsentCredential(CHAT_EXTRACT_CONSENT_SETTINGS_KEY);
    if (!cfg.configured || !hasUrlEmbeddedCredential(cfg.baseUrl)) {
      this.ensureFreelistCompacted(false);
      return cfg;
    }
    const safeBaseUrl = sanitizeEndpointUrlForDisplay(cfg.baseUrl);
    try {
      const oldVaultKey = buildVaultProviderKey(cfg.protocol, cfg.baseUrl);
      const newVaultKey = buildVaultProviderKey(cfg.protocol, safeBaseUrl);
      if (oldVaultKey !== newVaultKey) {
        const existingSecret = this.vaultSecrets.getApiKey(oldVaultKey);
        if (existingSecret && !this.vaultSecrets.getApiKey(newVaultKey)) {
          this.vaultSecrets.setApiKey(newVaultKey, existingSecret);
        }
        if (existingSecret) {
          this.vaultSecrets.deleteApiKey(oldVaultKey);
        }
      }
    } catch {
      // 旧配置含异常键时不阻断清洗落盘
    }
    const scrubbed: StoredAiConfig = { ...cfg, baseUrl: safeBaseUrl };
    this.store.jobs.setSetting(AI_SETTINGS_KEY, scrubbed);
    this.markFreelistCompactPending();
    this.ensureFreelistCompacted(true);
    return scrubbed;
  }

  private getStoredAiConfig(): StoredAiConfig {
    const raw = this.store.jobs.getSetting<StoredAiConfig>(AI_SETTINGS_KEY) ?? defaultAiConfig();
    return this.scrubEmbeddedCredentialsFromStoredConfig(raw);
  }

  private getStoredApiKeyForConfig(protocol: V4ApiProtocol, baseUrl: string): string | null {
    if (protocol === 'cli_agent') return null;
    return this.vaultSecrets.getApiKey(buildVaultProviderKey(protocol, baseUrl));
  }

  private resolveConsentEndpointKey(cfg: {
    protocol: V4ApiProtocol;
    baseUrl: string;
    model?: string | null;
    assessModel?: string | null;
    reviewModel?: string | null;
    cliExecutablePath?: string | null;
  }): string {
    return buildConsentEndpointKey(cfg, this.detectedClisCache);
  }

  private buildAiSettingsView(): V4AiSettingsView {
    const cfg = this.getStoredAiConfig();
    const consent = this.scrubLegacyConsentCredential();
    const currentEndpoint = this.resolveConsentEndpointKey(cfg);
    const hasStoredApiKey = cfg.protocol === 'cli_agent'
      ? false
      : Boolean(this.getStoredApiKeyForConfig(cfg.protocol, cfg.baseUrl));
    const consentMatchesEndpoint = Boolean(
      consent
      && consent.recipientLabel === cfg.recipientLabel
      && (!consent.endpointKey || consent.endpointKey === currentEndpoint)
    );
    const safeBaseUrl = sanitizeEndpointUrlForDisplay(cfg.baseUrl);
    return {
      ...cfg,
      baseUrl: safeBaseUrl,
      cliExecutablePath: cfg.cliExecutablePath ?? null,
      hasStoredApiKey,
      consentedRecipient: consentMatchesEndpoint ? consent!.recipientLabel : null,
      detectedClis: this.getDetectedClisSnapshot()
    };
  }

  private computeQueueStats(memberId?: string | null): V4QueueStats {
    const docs = memberId ? this.store.documents.listDocuments({ memberId }) : this.store.documents.listDocuments();
    const isActivelyRunning = Boolean(this.runningPromise) && !(this.activeAbortController?.signal.aborted);

    let queuedCount = 0;
    let runningCount = 0;
    let needsMemberCount = 0;
    let needsAttentionCount = 0;
    let failedCount = 0;
    let readyCount = 0;

    for (const d of docs) {
      if (d.status === 'unassigned' || d.status === 'queued') queuedCount += 1;
      else if (d.status === 'extracting') {
        if (isActivelyRunning) runningCount += 1;
        else queuedCount += 1;
      } else if (d.status === 'needs_member') needsMemberCount += 1;
      else if (d.status === 'ready_with_attention') {
        needsAttentionCount += 1;
        readyCount += 1;
      } else if (d.status === 'failed') failedCount += 1;
      else if (d.status === 'ready' || d.status === 'non_medical') readyCount += 1;
    }

    return {
      totalCount: docs.length,
      queuedCount,
      runningCount,
      needsMemberCount,
      needsAttentionCount,
      failedCount,
      readyCount,
      isProcessing: isActivelyRunning
    };
  }

  private getEffectiveReduceMotion(): boolean {
    const saved = this.store.jobs.getSetting<{ reduceMotion?: boolean }>(DISPLAY_PREFS_KEY);
    if (saved && typeof saved.reduceMotion === 'boolean') {
      return saved.reduceMotion;
    }
    const legacyStatePath = join(dirname(this.store.workspaceDir), 'desktop-state.json');
    if (existsSync(legacyStatePath)) {
      try {
        const parsed = JSON.parse(readFileSync(legacyStatePath, 'utf8')) as {
          displayPreferences?: { reduceMotion?: unknown };
        };
        const reduceMotion = parsed?.displayPreferences?.reduceMotion === true;
        this.store.jobs.setSetting(DISPLAY_PREFS_KEY, { reduceMotion });
        return reduceMotion;
      } catch {
        // 损坏的旧配置文件不阻断启动
      }
    }
    return false;
  }

  bootstrap(platform: 'darwin' | 'win32' | 'linux', appVersion: string): V4Result<V4BootstrapPayload> {
    const members = this.store.members.listMembers().map((m) => this.mapMemberSummary(m));
    const savedActive = this.store.jobs.getSetting<string>(ACTIVE_MEMBER_KEY);
    const activeMemberId = members.some((m) => m.id === savedActive) ? savedActive! : (members[0]?.id ?? null);
    return {
      ok: true,
      data: {
        platform,
        appVersion,
        members,
        activeMemberId,
        aiSettings: this.buildAiSettingsView(),
        queueStats: this.computeQueueStats(),
        legacyMigratedCount: this.legacyMigratedCount,
        reduceMotion: this.getEffectiveReduceMotion()
      }
    };
  }

  listMembers(): V4Result<V4MemberSummary[]> {
    return { ok: true, data: this.store.members.listMembers().map((m) => this.mapMemberSummary(m)) };
  }

  saveMember(rawInput: unknown): V4Result<V4MemberSummary> {
    const parsed = v4MemberSaveInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '请检查成员姓名与基本资料格式');
    const input = parsed.data;
    try {
      const saved = input.id && this.store.members.getMember(input.id)
        ? this.store.members.updateMember(input.id, {
          displayName: input.displayName,
          relation: input.relation,
          ...(input.birthYear !== undefined ? { birthYear: input.birthYear } : {}),
          ...(input.genderContext !== undefined ? { genderContext: input.genderContext } : {}),
          ...(input.aliases !== undefined ? { aliases: input.aliases } : {}),
          ...(input.familyContextNote !== undefined ? { familyContextNote: input.familyContextNote } : {})
        })
        : this.store.members.createMember({
          ...(input.id ? { id: input.id } : {}),
          displayName: input.displayName,
          relation: input.relation,
          ...(input.birthYear !== undefined ? { birthYear: input.birthYear } : {}),
          ...(input.genderContext !== undefined ? { genderContext: input.genderContext } : {}),
          ...(input.aliases !== undefined ? { aliases: input.aliases } : {}),
          ...(input.familyContextNote !== undefined ? { familyContextNote: input.familyContextNote } : {})
        });
      this.store.jobs.setSetting(ACTIVE_MEMBER_KEY, saved.id);
      return { ok: true, data: this.mapMemberSummary(saved) };
    } catch (error) {
      return fail('MEMBER_SAVE_FAILED', error instanceof Error ? error.message : '保存成员失败');
    }
  }

  archiveMember(memberId: string): V4Result<{ memberId: string }> {
    if (!this.store.members.getMember(memberId)) {
      return fail('MEMBER_NOT_FOUND', '未找到指定成员');
    }
    for (const entry of this.pendingChatControllers) {
      if (entry.memberId === memberId) {
        entry.controller.abort();
      }
    }
    for (const [tid, controller] of this.activeChatStreams.entries()) {
      const t = this.store.chat.getThread(tid);
      if (t?.memberId === memberId) {
        controller.abort();
        this.activeChatStreams.delete(tid);
      }
    }
    for (const [controller, meta] of this.activeChatNoteExtractions.entries()) {
      if (meta.memberId === memberId) {
        controller.abort();
      }
    }
    this.store.members.archiveMember(memberId);
    return { ok: true, data: { memberId } };
  }

  getMemberOverview(memberId: string): V4Result<V4MemberOverview> {
    const member = this.store.members.getMember(memberId);
    if (!member) return fail('MEMBER_NOT_FOUND', '未找到该成员档案');
    this.store.jobs.setSetting(ACTIVE_MEMBER_KEY, member.id);

    const publishedView = this.store.assessments.getPublishedSnapshot(member.id);
    const assessJobs = this.store.jobs.listAssessmentJobs(member.id);
    const latestAssessJob = assessJobs[0] ?? null;

    const labResults = this.store.facts.getRenormalizedLabResults(member.id).map((l) => ({
      ...l,
      displayName: l.canonicalName ?? l.rawName,
      systemId: l.systemIds[0] ?? 'other'
    }));
    const clinicalFindings = this.store.facts.listClinicalFindings(member.id).map((f) => ({
      ...f,
      systemId: f.systemIds[0] ?? 'other'
    }));

    const labStatsByDoc = new Map<string, { total: number; abnormal: number }>();
    for (const l of labResults) {
      const cur = labStatsByDoc.get(l.documentId) ?? { total: 0, abnormal: 0 };
      cur.total += 1;
      if (l.abnormalFlag !== 'normal' && l.abnormalFlag !== 'negative' && l.abnormalFlag !== 'unknown') {
        cur.abnormal += 1;
      }
      labStatsByDoc.set(l.documentId, cur);
    }
    const findingStatsByDoc = new Map<string, { total: number; attention: number }>();
    for (const f of clinicalFindings) {
      const cur = findingStatsByDoc.get(f.documentId) ?? { total: 0, attention: 0 };
      cur.total += 1;
      if (f.severityHint === 'attention' || f.severityHint === 'urgent') {
        cur.attention += 1;
      }
      findingStatsByDoc.set(f.documentId, cur);
    }

    const memberDocs = this.store.documents
      .listDocuments({ memberId: member.id, includeExcluded: false })
      .filter((d) => d.status !== 'non_medical')
      .map((d): V4MemberDocumentSummaryView => {
        const ls = labStatsByDoc.get(d.id);
        const fs = findingStatsByDoc.get(d.id);
        return {
          id: d.id,
          displayName: d.displayName,
          docType: d.docType,
          title: d.title,
          organization: d.organization,
          department: d.department,
          examDate: d.examDate,
          pageCount: Math.max(1, d.pageCount),
          status: d.status,
          labCount: ls?.total ?? 0,
          abnormalLabCount: ls?.abnormal ?? 0,
          findingCount: fs?.total ?? 0,
          attentionFindingCount: fs?.attention ?? 0
        };
      })
      .sort((a, b) => (b.examDate ?? '').localeCompare(a.examDate ?? ''));

    const rawGuide = publishedView?.snapshot.draft.lifestyleGuide ?? null;
    const lifestyleGuide: V4LifestyleGuideView | null = rawGuide
      ? {
        summary: rawGuide.summary ?? null,
        topPriorities: rawGuide.topPriorities,
        items: rawGuide.items.map((item) => ({
          id: item.id,
          domain: item.domain,
          title: item.title,
          recommendation: item.recommendation,
          why: item.why ?? null,
          caution: item.caution ?? null,
          sourceRefs: item.sourceRefs
        }))
      }
      : null;

    const overview: V4MemberOverview = {
      member: this.mapMemberSummary(member),
      publishedAssessment: publishedView
        ? {
          id: publishedView.snapshot.id,
          version: publishedView.snapshot.version,
          basedOnDataVersion: publishedView.snapshot.basedOnDataVersion,
          currentDataVersion: publishedView.currentDataVersion,
          isOutdated: publishedView.isOutdated,
          reviewStatus: publishedView.snapshot.reviewStatus,
          modelId: publishedView.snapshot.modelId,
          publishedAt: publishedView.snapshot.publishedAt,
          safetyRemovedCount: publishedView.snapshot.safetyRemovedCount,
          overview: publishedView.snapshot.draft.overview,
          systems: publishedView.snapshot.draft.systems.map((sys) => ({
            ...sys,
            advice: sys.advice ?? null
          })),
          crossSystemInsights: publishedView.snapshot.draft.crossSystemInsights,
          lifestyleGuide,
          sourceRefMap: publishedView.snapshot.sourceRefMap
        }
        : null,
      assessmentJobStatus: latestAssessJob?.status ?? null,
      assessmentJobError: latestAssessJob?.status === 'failed' ? latestAssessJob.errorMessage : null,
      documents: memberDocs,
      labResults,
      labTrends: this.store.facts.getNormalizedLabTrends(member.id),
      clinicalFindings,
      notes: this.store.members.listNotes(member.id).map((n) => ({
        id: n.id,
        memberId: n.memberId,
        kind: n.kind,
        effectiveDate: n.effectiveDate,
        content: n.content,
        createdAt: n.createdAt
      })),
      actions: this.store.assessments.listActionItems(member.id),
      openAttentions: this.store.facts.listAttentionItems({ memberId: member.id, status: 'open' })
    };
    if (this.enableBackgroundSemanticMerge && !this.isShutDown) {
      void this.reconcileMemberSemanticMerges(member.id);
    }
    return { ok: true, data: overview };
  }

  /** 按指标签名增量触发成员级大模型语义归并（受配置与知情同意门禁约束，指纹命中 0ms 跳过） */
  async reconcileMemberSemanticMerges(memberId: string): Promise<boolean> {
    if (this.isShutDown) return false;
    const retryAfter = this.semanticMergeRetryAfterMs.get(memberId) ?? 0;
    if (retryAfter > Date.now()) return false;

    const existingTask = this.semanticMergeInFlight.get(memberId);
    if (existingTask) return existingTask;

    const cfg = this.getStoredAiConfig();
    if (!cfg.configured) return false;

    const isCli = cfg.protocol === 'cli_agent';
    if (isCli && !parseCliProviderFromBaseUrl(cfg.baseUrl)) return false;

    const currentEndpointKey = this.resolveConsentEndpointKey(cfg);
    const consent = this.scrubLegacyConsentCredential();
    if (
      !consent
      || consent.recipientLabel !== cfg.recipientLabel
      || consent.endpointKey !== currentEndpointKey
    ) {
      return false;
    }

    const effectiveKey = isCli
      ? ''
      : (this.getStoredApiKeyForConfig(cfg.protocol, cfg.baseUrl)
        ?? (isHttpApiKeyOptional(cfg.protocol, cfg.baseUrl) ? 'local' : null));
    if (!isCli && !effectiveKey) return false;

    const baseTrends = this.store.facts.getNormalizedLabTrends(memberId, { applySemanticMerges: false });
    const knownNames = this.store.members
      .listMembers({ includeArchived: true })
      .flatMap((m) => [m.displayName, ...m.aliases]);
    const candidates = buildLabMergeCandidates(baseTrends, knownNames);
    const fingerprint = computeLabMergeFingerprint(candidates);
    const cached = this.store.facts.getSemanticLabMergeCache(memberId);

    if (cached?.fingerprint === fingerprint || !hasPotentialSemanticMergeCandidates(candidates)) {
      return false;
    }

    const configRev = this.aiConfigRevision;
    if (!this.semanticMergeAbortController || this.semanticMergeAbortController.signal.aborted) {
      this.semanticMergeAbortController = new AbortController();
    }
    const signal = this.semanticMergeAbortController.signal;

    const task = (async () => {
      try {
        const effectiveConcurrency = isCli ? Math.min(cfg.concurrency, 4) : cfg.concurrency;
        const client = this.clientFactory({
          protocol: cfg.protocol,
          baseUrl: cfg.baseUrl,
          apiKey: effectiveKey ?? '',
          model: cfg.model,
          concurrency: effectiveConcurrency,
          recipient: cfg.recipientLabel,
          cliExecutablePath: cfg.cliExecutablePath ?? null
        });
        const res = await resolveSemanticLabMerges({
          candidates,
          client,
          signal
        });
        if (this.isShutDown || signal.aborted || configRev !== this.aiConfigRevision) {
          return false;
        }
        const prevRulesJson = JSON.stringify(cached?.rules ?? []);
        const nextRulesJson = JSON.stringify(res.cache.rules);
        this.store.facts.saveSemanticLabMergeCache(memberId, res.cache);
        this.semanticMergeRetryAfterMs.delete(memberId);
        if (prevRulesJson !== nextRulesJson) {
          this.onEvent?.('documentUpdated', {
            documentId: 'semantic-lab-merge',
            memberId,
            status: 'ready'
          });
          return true;
        }
        return false;
      } catch {
        if (!this.isShutDown && !signal.aborted) {
          this.semanticMergeRetryAfterMs.set(memberId, Date.now() + SEMANTIC_MERGE_FAILURE_COOLDOWN_MS);
        }
        return false;
      }
    })().finally(() => {
      if (this.semanticMergeInFlight.get(memberId) === task) {
        this.semanticMergeInFlight.delete(memberId);
      }
    });

    this.semanticMergeInFlight.set(memberId, task);
    return task;
  }

  saveNote(rawInput: unknown): V4Result<V4MemberNoteView> {
    const parsed = v4MemberNoteSaveInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '请填写有效记录内容');
    const input = parsed.data;
    try {
      const note = input.id && this.store.members.getNote(input.id)
        ? this.store.members.updateNote(input.id, {
          kind: input.kind,
          ...(input.effectiveDate !== undefined ? { effectiveDate: input.effectiveDate } : {}),
          content: input.content
        })
        : this.store.members.addNote({
          memberId: input.memberId,
          kind: input.kind,
          ...(input.effectiveDate !== undefined ? { effectiveDate: input.effectiveDate } : {}),
          content: input.content
        });
      return {
        ok: true,
        data: {
          id: note.id,
          memberId: note.memberId,
          kind: note.kind,
          effectiveDate: note.effectiveDate,
          content: note.content,
          createdAt: note.createdAt
        }
      };
    } catch (error) {
      return fail('NOTE_SAVE_FAILED', error instanceof Error ? error.message : '保存个人备注失败');
    }
  }

  deleteNote(noteId: string): V4Result<{ deleted: boolean }> {
    return { ok: true, data: { deleted: this.store.members.deleteNote(noteId) } };
  }

  listDocuments(memberId?: string | null): V4Result<V4DocumentsQueuePayload> {
    const docs = memberId ? this.store.documents.listDocuments({ memberId }) : this.store.documents.listDocuments();
    const extJobs = this.store.jobs.listExtractionJobs();
    const latestJobByDoc = new Map<string, (typeof extJobs)[number]>();
    for (const j of extJobs) {
      if (!latestJobByDoc.has(j.documentId)) latestJobByDoc.set(j.documentId, j);
    }
    const openAttentions = this.store.facts.listAttentionItems({ status: 'open' });
    const attentionByDoc = new Map<string, typeof openAttentions>();
    for (const item of openAttentions) {
      const arr = attentionByDoc.get(item.documentId) ?? [];
      arr.push(item);
      attentionByDoc.set(item.documentId, arr);
    }

    const items = docs.map((d) => {
      const attList = attentionByDoc.get(d.id) ?? [];
      const memberItem = attList.find((a) => a.itemType === 'needs_member');
      return {
        id: d.id,
        memberId: d.memberId,
        displayName: d.displayName,
        pageCount: d.pageCount,
        docType: d.docType,
        title: d.title,
        organization: d.organization,
        examDate: d.examDate,
        reportedSubjectName: d.reportedSubjectName,
        status: d.status,
        excluded: d.excluded,
        errorCode: d.errorCode,
        errorMessage: d.errorMessage,
        nonMedicalReason: d.nonMedicalReason,
        jobStatus: latestJobByDoc.get(d.id)?.status ?? null,
        openAttentionCount: attList.length,
        suggestedMemberId: memberItem?.suggestedMemberId ?? null,
        attentionReason: memberItem?.reason ?? attList[0]?.reason ?? null,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt
      };
    });

    return {
      ok: true,
      data: {
        documents: items,
        stats: this.computeQueueStats(memberId)
      }
    };
  }

  async importPaths(rawInput: unknown): Promise<V4Result<V4ImportFilesResult>> {
    const parsed = v4DocumentsImportPathsInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '导入参数无效');
    const { memberId, filePaths, autoStart } = parsed.data;
    if (memberId && !this.store.members.getMember(memberId)) {
      return fail('MEMBER_NOT_FOUND', '所选归属成员不存在');
    }

    let importedCount = 0;
    let deduplicatedCount = 0;
    const rejected: Array<{ displayName: string; reason: string }> = [];

    for (const filePath of filePaths) {
      const displayName = basename(filePath);
      try {
        const ext = extname(filePath).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) {
          rejected.push({ displayName, reason: '暂不支持该文件格式' });
          continue;
        }
        const st = statSync(filePath);
        if (!st.isFile() || st.size <= 0) {
          rejected.push({ displayName, reason: '文件为空或不可读' });
          continue;
        }
        if (st.size > MAX_IMPORT_FILE_BYTES) {
          rejected.push({ displayName, reason: '文件体积超过 80MB 上限' });
          continue;
        }
        const res = this.store.documents.ingestDocument({ memberId, filePath, displayName });
        if (res.deduplicated) deduplicatedCount += 1;
        else {
          importedCount += 1;
          this.onEvent?.('documentUpdated', {
            documentId: res.document.id,
            memberId: res.document.memberId,
            status: res.document.status
          });
        }
      } catch (error) {
        rejected.push({ displayName, reason: error instanceof Error ? error.message : '导入失败' });
      }
    }

    let startedProcessing = false;
    if (autoStart && importedCount > 0) {
      const startRes = this.processAll({});
      startedProcessing = startRes.ok && startRes.data.started;
    }

    return { ok: true, data: { importedCount, deduplicatedCount, rejected, startedProcessing } };
  }

  reassignDocument(rawInput: unknown): V4Result<{ reusedChunks: boolean; status: V4DocumentsQueuePayload['documents'][number]['status'] }> {
    const parsed = v4DocumentsReassignInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '改归属参数无效');
    const { documentId, newMemberId, addReportedNameAsAlias, autoStartIfQueued } = parsed.data;
    try {
      const previousMemberId = this.store.documents.getDocument(documentId)?.memberId ?? null;
      const res = this.store.documents.reassignDocumentMember(documentId, newMemberId, {
        ...(addReportedNameAsAlias !== undefined ? { addReportedNameAsAlias } : {})
      });
      if (previousMemberId && previousMemberId !== newMemberId) {
        this.bumpMemberDocsRevision(previousMemberId);
        this.abortActiveChatsForMember(previousMemberId);
        this.onEvent?.('documentUpdated', {
          documentId: res.document.id,
          memberId: previousMemberId,
          status: res.document.status
        });
      }
      this.bumpMemberDocsRevision(newMemberId);
      this.onEvent?.('documentUpdated', {
        documentId: res.document.id,
        memberId: res.document.memberId,
        status: res.document.status
      });
      if (autoStartIfQueued && res.document.status === 'queued') {
        this.processAll({});
      } else if (
        autoStartIfQueued
        && res.reusedChunks
        && (res.document.status === 'ready' || res.document.status === 'ready_with_attention')
      ) {
        this.processAll({ triggerAssessmentForMemberId: newMemberId });
      }
      return { ok: true, data: { reusedChunks: res.reusedChunks, status: res.document.status } };
    } catch (error) {
      return fail('REASSIGN_FAILED', error instanceof Error ? error.message : '更改所属成员失败');
    }
  }

  setDocumentExcluded(documentId: string, excluded: boolean): V4Result<{ documentId: string; excluded: boolean }> {
    try {
      const updated = this.store.documents.setDocumentExcluded(documentId, excluded);
      this.bumpMemberDocsRevision(updated.memberId);
      if (excluded) {
        this.abortActiveChatsForMember(updated.memberId);
      }
      this.onEvent?.('documentUpdated', {
        documentId: updated.id,
        memberId: updated.memberId,
        status: updated.status
      });
      return { ok: true, data: { documentId: updated.id, excluded: updated.excluded } };
    } catch (error) {
      return fail('DOC_UPDATE_FAILED', error instanceof Error ? error.message : '更新文档状态失败');
    }
  }

  deleteDocument(documentId: string): V4Result<{ deleted: boolean }> {
    const existing = this.store.documents.getDocument(documentId);
    const deleted = this.store.documents.deleteDocument(documentId);
    if (deleted && existing) {
      this.bumpMemberDocsRevision(existing.memberId);
      this.abortActiveChatsForMember(existing.memberId);
      this.onEvent?.('documentUpdated', {
        documentId,
        memberId: existing.memberId,
        status: 'failed'
      });
    }
    return { ok: true, data: { deleted } };
  }

  async getPagePreview(documentId: string, pageNumber = 1, expectedMemberId?: string): Promise<V4Result<V4PagePreviewPayload>> {
    const doc = this.store.documents.getDocument(documentId);
    if (!doc) return fail('DOC_NOT_FOUND', '未找到报告记录');
    if (expectedMemberId && (doc.memberId !== expectedMemberId || doc.excluded)) {
      return fail('DOC_NOT_FOUND', '该参考资料已移除或改归其他成员档案');
    }
    const requestedPage = Math.max(1, Math.trunc(pageNumber || 1));
    let pages = this.store.documents.listDocumentPages(documentId);

    if (pages.length === 0 && (doc.mediaType === 'image/jpeg' || doc.mediaType === 'image/png' || doc.mediaType === 'image/webp')) {
      if (requestedPage > 1) {
        return fail('PREVIEW_PAGE_UNAVAILABLE', `该原图共 1 页，未包含第 ${requestedPage} 页`);
      }
      const abs = this.store.vault.resolveSafePath(doc.vaultRelPath);
      if (existsSync(abs)) {
        const b64 = readFileSync(abs).toString('base64');
        return {
          ok: true,
          data: {
            documentId,
            pageNumber: 1,
            totalPages: 1,
            pageNumbers: [1],
            dataUrl: `data:${doc.mediaType};base64,${b64}`,
            nativeText: null
          }
        };
      }
    }

    // 兼容旧版 V3 迁移文档或尚未完成提取的 PDF：按请求页即时渲染单页预览并缓存
    if (doc.mediaType === 'application/pdf' && !pages.some((p) => p.pageNumber === requestedPage)) {
      const absPdf = this.store.vault.resolveSafePath(doc.vaultRelPath);
      if (existsSync(absPdf)) {
        try {
          const pdfBytes = readFileSync(absPdf);
          const { pdf, loadingTask } = await openPdfDocument(new Uint8Array(pdfBytes));
          try {
            const totalPages = Math.max(1, pdf.numPages);
            if (requestedPage > totalPages) {
              return fail('PREVIEW_PAGE_UNAVAILABLE', `该报告共 ${totalPages} 页，未包含第 ${requestedPage} 页`);
            }
            const targetNum = requestedPage;
            const page = await pdf.getPage(targetNum);
            const baseViewport = page.getViewport({ scale: 1 });
            const scale = Math.min(2.2, 1600 / Math.max(1, baseViewport.width, baseViewport.height));
            const viewport = page.getViewport({ scale });
            const width = Math.max(1, Math.round(viewport.width));
            const height = Math.max(1, Math.round(viewport.height));
            const canvas = createCanvas(width, height);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
            await page.render({ canvasContext: ctx, viewport, canvas } as never).promise;
            page.cleanup();
            const jpegBuf = canvas.toBuffer('image/jpeg', 86);
            this.store.documents.upsertSinglePagePreview({
              documentId,
              pageNumber: targetNum,
              imageBytes: jpegBuf,
              width,
              height,
              totalPages
            });
            pages = this.store.documents.listDocumentPages(documentId);
            const rendered = pages.find((p) => p.pageNumber === targetNum);
            if (rendered) {
              return {
                ok: true,
                data: {
                  documentId,
                  pageNumber: targetNum,
                  totalPages: Math.max(totalPages, doc.pageCount),
                  pageNumbers: Array.from({ length: Math.max(totalPages, doc.pageCount) }, (_, i) => i + 1),
                  dataUrl: `data:image/jpeg;base64,${jpegBuf.toString('base64')}`,
                  nativeText: rendered.nativeText
                }
              };
            }
          } finally {
            await loadingTask.destroy().catch(() => {});
          }
        } catch {
          // 回退到下方统一错误提示
        }
      }
    }

    if (pages.length === 0) {
      const absSource = this.store.vault.resolveSafePath(doc.vaultRelPath);
      if (existsSync(absSource)) {
        let tempWorkDir: string | null = null;
        try {
          tempWorkDir = await mkdtemp(join(tmpdir(), 'v4-preview-'));
          const prepared = await prepareDocument({
            documentId,
            filePath: absSource,
            displayName: doc.displayName,
            workDir: tempWorkDir
          });
          if (prepared.pages.length === 0 && prepared.kind === 'txt' && prepared.batches.length > 0) {
            const synthPages = await Promise.all(
              prepared.batches.map(async (b, idx) => {
                const text = (b.nativeTextOnly ?? '').slice(0, 3_000);
                const canvas = createCanvas(900, 1_100);
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#FFFFFF';
                ctx.fillRect(0, 0, 900, 1_100);
                ctx.fillStyle = '#2C2824';
                ctx.font = '20px sans-serif';
                const lines = text.split(/\r?\n/).flatMap((line) => {
                  const chunks: string[] = [];
                  for (let i = 0; i < line.length; i += 36) chunks.push(line.slice(i, i + 36));
                  return chunks.length > 0 ? chunks : [''];
                });
                lines.slice(0, 34).forEach((ln, lIdx) => {
                  ctx.fillText(ln, 48, 72 + lIdx * 28);
                });
                const buf = canvas.toBuffer('image/jpeg', 86);
                const imgPath = join(tempWorkDir!, `txt-page-${idx + 1}.jpg`);
                await writeFile(imgPath, buf, { mode: 0o600 });
                return {
                  pageNumber: idx + 1,
                  sourcePageNumber: idx + 1,
                  sliceIndex: 0,
                  imagePath: imgPath,
                  mediaType: 'image/jpeg' as const,
                  width: 900,
                  height: 1_100,
                  byteSize: buf.byteLength,
                  isOverlapSlice: false,
                  nativeText: b.nativeTextOnly ?? ''
                };
              })
            );
            this.store.documents.savePreparedPages(documentId, {
              ...prepared,
              pageCount: synthPages.length,
              pages: synthPages
            });
          } else {
            this.store.documents.savePreparedPages(documentId, prepared);
          }
          pages = this.store.documents.listDocumentPages(documentId);
        } catch {
          // 无法即时转码时回退到下方明确错误提示
        } finally {
          if (tempWorkDir) {
            await rm(tempWorkDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    }

    if (pages.length === 0) {
      return fail('PREVIEW_NOT_READY', '无法从此原件生成预览图，请确认原件文件完整或重新上传');
    }

    const target = pages.find((p) => p.pageNumber === requestedPage)
      ?? (requestedPage <= 1 ? pages[0] : undefined);
    if (!target) {
      return fail('PREVIEW_PAGE_UNAVAILABLE', `暂未生成第 ${requestedPage} 页原图预览，请确认页码或重新整理`);
    }
    const absPath = this.store.vault.resolveSafePath(target.imageRelPath);
    if (!existsSync(absPath)) return fail('PREVIEW_MISSING', '页预览图文件不存在');
    const b64 = readFileSync(absPath).toString('base64');
    const declaredTotal = Math.max(doc.pageCount, pages.length, target.pageNumber);
    const allPageNumbers = doc.mediaType === 'application/pdf' && declaredTotal > pages.length
      ? Array.from({ length: declaredTotal }, (_, i) => i + 1)
      : pages.map((p) => p.pageNumber);
    return {
      ok: true,
      data: {
        documentId,
        pageNumber: target.pageNumber,
        totalPages: allPageNumbers.length,
        pageNumbers: allPageNumbers,
        dataUrl: `data:${target.mediaType};base64,${b64}`,
        nativeText: target.nativeText
      }
    };
  }

  updateFact(rawInput: unknown): V4Result<{ updated: boolean }> {
    const parsed = v4FactsUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '请检查录入内容格式');
    const input = parsed.data;
    try {
      if (input.delete === true) {
        const removed = input.kind === 'lab_result'
          ? this.store.facts.deleteLabResult(input.id)
          : this.store.facts.deleteClinicalFinding(input.id);
        if (!removed) return fail('FACT_NOT_FOUND', '未找到对应记录');
        const doc = this.store.documents.getDocument(removed.documentId);
        if (doc) {
          this.onEvent?.('documentUpdated', { documentId: doc.id, memberId: doc.memberId, status: doc.status });
        }
        return { ok: true, data: { updated: true } };
      }

      if (input.kind === 'lab_result') {
        const updated = this.store.facts.updateLabResult(input.id, {
          ...(input.rawName !== undefined ? { rawName: input.rawName } : {}),
          ...(input.valueText !== undefined ? { valueText: input.valueText } : {}),
          ...(input.numericValue !== undefined ? { numericValue: input.numericValue } : {}),
          ...(input.unit !== undefined ? { unit: input.unit } : {}),
          ...(input.refLow !== undefined ? { refLow: input.refLow } : {}),
          ...(input.refHigh !== undefined ? { refHigh: input.refHigh } : {}),
          ...(input.refText !== undefined ? { refText: input.refText } : {}),
          ...(input.abnormalFlag !== undefined ? { abnormalFlag: input.abnormalFlag } : {}),
          ...(input.examDate !== undefined ? { examDate: input.examDate } : {})
        });
        const doc = this.store.documents.getDocument(updated.documentId);
        if (doc) {
          this.onEvent?.('documentUpdated', { documentId: doc.id, memberId: doc.memberId, status: doc.status });
        }
      } else {
        const updated = this.store.facts.updateClinicalFinding(input.id, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.examDate !== undefined ? { examDate: input.examDate } : {}),
          ...(input.findings !== undefined ? { findings: input.findings } : {}),
          ...(input.impression !== undefined ? { impression: input.impression } : {}),
          ...(input.recommendations !== undefined ? { recommendations: input.recommendations } : {}),
          ...(input.severityHint !== undefined ? { severityHint: input.severityHint } : {})
        });
        const doc = this.store.documents.getDocument(updated.documentId);
        if (doc) {
          this.onEvent?.('documentUpdated', { documentId: doc.id, memberId: doc.memberId, status: doc.status });
        }
      }
      return { ok: true, data: { updated: true } };
    } catch (error) {
      return fail('FACT_UPDATE_FAILED', error instanceof Error ? error.message : '保存核对结果失败');
    }
  }

  updateAction(rawInput: unknown): V4Result<V4ActionItemView> {
    const parsed = v4ActionUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '行动项更新参数无效');
    try {
      const updated = this.store.assessments.updateActionItem(parsed.data.actionId, {
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.userScheduleText !== undefined ? { userScheduleText: parsed.data.userScheduleText } : {})
      });
      return { ok: true, data: updated };
    } catch (error) {
      return fail('ACTION_UPDATE_FAILED', error instanceof Error ? error.message : '更新行动项失败');
    }
  }

  getAiSettings(): V4Result<V4AiSettingsView> {
    if (this.cliDetector) {
      void this.refreshDetectedClisAsync(false);
    }
    return { ok: true, data: this.buildAiSettingsView() };
  }

  /** 异步获取模型设置：支持绕过 30s 缓存并复用进行中的本机 CLI 探测，返回最新检测状态 */
  async getAiSettingsAsync(options?: { forceCliRefresh?: boolean }): Promise<V4Result<V4AiSettingsView>> {
    if (this.cliDetector) {
      if (options?.forceCliRefresh) {
        if (this.cliRefreshPromise) {
          await this.cliRefreshPromise;
        } else {
          clearCliProbeCache();
          await this.refreshDetectedClisAsync(true);
        }
      } else {
        await this.refreshDetectedClisAsync(false);
      }
    }
    return this.getAiSettings();
  }

  async saveAndTestAiSettings(rawInput: unknown): Promise<V4Result<V4AiSettingsView>> {
    const parsed = v4AiSaveAndTestInputSchema.safeParse(rawInput);
    if (!parsed.success) return fail('INVALID_INPUT', '请填写完整的模型接口地址与模型名称');
    const input = parsed.data;
    if (hasUrlEmbeddedCredential(input.baseUrl)) {
      return fail(
        'INVALID_BASE_URL_CREDENTIAL',
        '请勿在接口地址（Base URL）中携带 key/token 等密钥参数或账号密码，请改填在下方 API Key 输入框中'
      );
    }
    const normalizedBaseUrl = normalizeEndpointBaseUrl(input.baseUrl);
    const isCli = input.protocol === 'cli_agent';
    if (isCli) {
      const cliId = parseCliProviderFromBaseUrl(normalizedBaseUrl);
      if (!cliId) {
        return fail('INVALID_CLI_PROVIDER', '不受支持的本机 CLI 地址，请从受支持的命令行工具中选择');
      }
      if (input.cliExecutablePath?.includes('\0')) {
        return fail('INVALID_INPUT', '自定义可执行文件路径包含非法字符');
      }
    } else if (/^cli:\/\//i.test(normalizedBaseUrl)) {
      return fail('INVALID_INPUT', 'HTTP 接口地址不能使用 cli:// 协议，请切换到本机订阅 CLI 模式');
    }

    const effectiveConcurrency = isCli ? Math.min(input.concurrency, 4) : input.concurrency;
    const cliExecutablePath = isCli ? (input.cliExecutablePath?.trim() || null) : null;
    const providerKey = buildVaultProviderKey(input.protocol, normalizedBaseUrl);
    const legacyKey = legacyHostProviderKey(input.protocol, normalizedBaseUrl);
    const storedCfg = this.store.jobs.getSetting<StoredAiConfig>(AI_SETTINGS_KEY);
    const matchesStoredEndpoint = Boolean(
      storedCfg && storedCfg.configured && canonicalEndpointKey(storedCfg.protocol, storedCfg.baseUrl) === providerKey
    );
    const recipientLabel = inferRecipientLabel(input.protocol, normalizedBaseUrl, input.recipientLabel);

    // 在测试未通过前绝不覆盖磁盘中的已有密钥与已保存配置
    const allowEmptyHttpKey = !isCli && isHttpApiKeyOptional(input.protocol, normalizedBaseUrl);
    const candidateInputKey = !isCli && input.apiKey && input.apiKey.trim().length > 0 ? input.apiKey.trim() : null;
    const existingEndpointKey = isCli || input.clearStoredKey
      ? null
      : this.getStoredApiKeyForConfig(input.protocol, normalizedBaseUrl);
    const candidateKey: string | null = isCli
      ? ''
      : input.clearStoredKey
        ? (allowEmptyHttpKey ? 'local' : null)
        : (candidateInputKey ?? existingEndpointKey ?? (allowEmptyHttpKey ? 'local' : null));

    let lastTestOk: boolean | null = null;
    let lastTestMessage: string | null = null;
    let lastTestLatencyMs: number | null = null;

    if (input.runConnectionTest !== false) {
      if (!isCli && !candidateKey) {
        return fail('API_KEY_REQUIRED', '公网模型服务请先填写 API Key');
      }
      try {
        const client = this.clientFactory({
          protocol: input.protocol,
          baseUrl: normalizedBaseUrl,
          apiKey: isCli ? '' : (candidateKey ?? ''),
          model: input.model,
          concurrency: effectiveConcurrency,
          recipient: recipientLabel,
          cliExecutablePath
        });
        const check = await client.checkConnection();
        lastTestOk = check.ok;
        lastTestMessage = check.message;
        lastTestLatencyMs = check.latencyMs;
        if (!check.ok) {
          return fail(check.errorCode ?? 'CONNECTION_TEST_FAILED', check.message, true);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : '连接模型服务失败';
        return fail('CONNECTION_TEST_FAILED', msg, true);
      }
    }

    const nextCfg: StoredAiConfig = {
      configured: true,
      protocol: input.protocol,
      baseUrl: normalizedBaseUrl,
      model: input.model,
      assessModel: input.assessModel?.trim() || null,
      reviewModel: input.reviewModel?.trim() || null,
      concurrency: effectiveConcurrency,
      recipientLabel,
      cliExecutablePath,
      lastTestOk,
      lastTestMessage,
      lastTestLatencyMs
    };
    const nextEndpointKey = this.resolveConsentEndpointKey(nextCfg);
    const prevProviderSecret = isCli ? null : this.vaultSecrets.getApiKey(providerKey);
    const prevLegacySecret = !isCli && legacyKey && legacyKey !== providerKey
      ? this.vaultSecrets.getApiKey(legacyKey)
      : null;

    // 先完成密钥库落盘；若磁盘满/密钥存储失败则绝不改动 SQLite 配置与知情同意，也不错误中止旧调度
    let secretModified = false;
    if (!isCli && input.clearStoredKey) {
      let deletedLegacyKey = false;
      let deletedProviderKey = false;
      try {
        const currentBeforeClear = this.store.jobs.getSetting<StoredAiConfig>(AI_SETTINGS_KEY);
        const currentMatchesEndpoint = Boolean(
          currentBeforeClear
          && currentBeforeClear.configured
          && canonicalEndpointKey(currentBeforeClear.protocol, currentBeforeClear.baseUrl) === providerKey
        );
        // 先删旧主机键，再删精确端点键；任一步失败均按原快照回滚，确保不会丢掉精确端点密钥
        if ((currentMatchesEndpoint || matchesStoredEndpoint) && legacyKey && legacyKey !== providerKey) {
          this.vaultSecrets.deleteApiKey(legacyKey);
          deletedLegacyKey = true;
        }
        this.vaultSecrets.deleteApiKey(providerKey);
        deletedProviderKey = true;
        secretModified = true;
      } catch (error) {
        try {
          if (deletedProviderKey && prevProviderSecret !== null) {
            this.vaultSecrets.setApiKey(providerKey, prevProviderSecret);
          }
          if (deletedLegacyKey && legacyKey && legacyKey !== providerKey && prevLegacySecret !== null) {
            this.vaultSecrets.setApiKey(legacyKey, prevLegacySecret);
          }
        } catch {
          // 尽力恢复未完成清除前的原密钥
        }
        const msg = error instanceof Error ? error.message : '磁盘或密钥存储异常';
        return fail('SECRET_SAVE_FAILED', `清理 API Key 失败，当前模型配置未变更：${msg}`);
      }
    } else if (!isCli && candidateInputKey) {
      try {
        this.vaultSecrets.setApiKey(providerKey, candidateInputKey);
        secretModified = true;
      } catch (error) {
        const msg = error instanceof Error ? error.message : '磁盘或密钥存储异常';
        return fail('SECRET_SAVE_FAILED', `保存 API Key 失败，当前模型配置未变更：${msg}`);
      }
    }

    let commitStoredCfg: StoredAiConfig | null = null;
    const commitSettingsTx = this.store.db.transaction(() => {
      // 提交前在事务内重新读取当前配置，避免异步连接测速交错导致基于过期配置误保留旧知情同意
      commitStoredCfg = this.store.jobs.getSetting<StoredAiConfig>(AI_SETTINGS_KEY);
      const prevEndpointKey = commitStoredCfg?.configured
        ? this.resolveConsentEndpointKey(commitStoredCfg)
        : null;
      const prevRecipient = commitStoredCfg?.configured ? commitStoredCfg.recipientLabel : null;
      if (prevEndpointKey !== nextEndpointKey || prevRecipient !== nextCfg.recipientLabel) {
        this.store.db.prepare('DELETE FROM app_settings WHERE key = ?').run(CONSENT_SETTINGS_KEY);
      }
      this.store.jobs.setSetting(AI_SETTINGS_KEY, nextCfg);
    });
    try {
      commitSettingsTx();
    } catch (error) {
      if (secretModified) {
        try {
          if (prevProviderSecret !== null) {
            this.vaultSecrets.setApiKey(providerKey, prevProviderSecret);
          } else if (input.clearStoredKey || candidateInputKey) {
            this.vaultSecrets.deleteApiKey(providerKey);
          }
          if (input.clearStoredKey && legacyKey && legacyKey !== providerKey && prevLegacySecret !== null) {
            this.vaultSecrets.setApiKey(legacyKey, prevLegacySecret);
          }
        } catch {
          // 尽力回滚密钥存储
        }
      }
      const msg = error instanceof Error ? error.message : '保存模型配置失败';
      return fail('SETTINGS_SAVE_FAILED', msg);
    }

    // 事务一旦提交，零可抛错 I/O 阻断地立即推进配置版本并中止旧配置驱动的运行中调度
    this.aiConfigRevision += 1;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.semanticMergeAbortController?.abort();
    this.semanticMergeAbortController = null;
    this.semanticMergeRetryAfterMs.clear();
    for (const entry of this.pendingChatControllers) {
      entry.controller.abort();
    }
    this.pendingChatControllers.clear();
    for (const entry of this.pendingChatControllers) {
      entry.controller.abort();
    }
    this.pendingChatControllers.clear();
    for (const controller of this.activeChatStreams.values()) {
      controller.abort();
    }
    this.activeChatStreams.clear();
    for (const controller of this.activeChatNoteExtractions.keys()) {
      controller.abort();
    }
    this.activeChatNoteExtractions.clear();
    for (const controller of this.activeChatNoteExtractions.keys()) {
      controller.abort();
    }
    this.activeChatNoteExtractions.clear();

    const latestBeforeCommit = commitStoredCfg as StoredAiConfig | null;
    if (latestBeforeCommit?.configured) {
      try {
        this.migrateLegacyHostKeyForConfig(latestBeforeCommit);
      } catch {
        // 旧或超长密钥键忽略
      }
    }
    if (this.cliDetector) {
      await this.refreshDetectedClisAsync(isCli);
    }
    return { ok: true, data: this.buildAiSettingsView() };
  }

  processAll(rawInput?: unknown): V4Result<V4ProcessAllResult> {
    const parsed = v4QueueProcessAllInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) return fail('INVALID_INPUT', '处理参数无效');
    const input = parsed.data;

    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，本次操作已取消');
    }
    const cfg = this.getStoredAiConfig();
    if (!cfg.configured) {
      return fail('AI_NOT_CONFIGURED', '请先在顶部右侧【设置模型服务】配置本地或云端模型接口');
    }

    const isCli = cfg.protocol === 'cli_agent';
    if (isCli && !parseCliProviderFromBaseUrl(cfg.baseUrl)) {
      return fail('INVALID_CLI_PROVIDER', '当前已保存的本机 CLI 地址不受支持，请在模型设置中重新选择');
    }

    const currentEndpointKey = this.resolveConsentEndpointKey(cfg);
    const effectiveKey = isCli
      ? ''
      : (this.getStoredApiKeyForConfig(cfg.protocol, cfg.baseUrl)
        ?? (isHttpApiKeyOptional(cfg.protocol, cfg.baseUrl) ? 'local' : null));
    if (!isCli && !effectiveKey) {
      return fail('API_KEY_REQUIRED', '缺少 API Key，请在模型设置中补充后重试');
    }

    if (
      input.consentAcceptedRecipient
      && input.consentAcceptedRecipient === cfg.recipientLabel
      && input.consentAcceptedEndpointKey === currentEndpointKey
    ) {
      this.store.jobs.setSetting(CONSENT_SETTINGS_KEY, {
        recipientLabel: cfg.recipientLabel,
        endpointKey: currentEndpointKey,
        consentedAt: new Date().toISOString()
      } satisfies StoredConsent);
    }

    const consent = this.scrubLegacyConsentCredential();
    if (
      !consent
      || consent.recipientLabel !== cfg.recipientLabel
      || consent.endpointKey !== currentEndpointKey
    ) {
      const safeConsentUrl = sanitizeEndpointUrlForDisplay(cfg.baseUrl);
      const safeConsentKey = this.resolveConsentEndpointKey({ ...cfg, baseUrl: safeConsentUrl });
      return fail(
        'CONSENT_REQUIRED',
        `即将向“${cfg.recipientLabel}”（${safeConsentUrl}）发送健康资料进行解读，请先确认知情同意`,
        false,
        {
          recipientLabel: cfg.recipientLabel,
          endpointUrl: safeConsentUrl,
          endpointKey: safeConsentKey
        }
      );
    }

    let requeuedFailedCount = 0;
    if (input.includeFailed) {
      for (const doc of this.store.documents.listDocuments({ status: 'failed' })) {
        if (doc.memberId) {
          this.store.db.prepare("UPDATE documents SET status = 'queued', error_code = NULL, error_message = NULL WHERE id = ?").run(doc.id);
          this.store.jobs.enqueueExtractionJob(doc.id);
          requeuedFailedCount += 1;
        }
      }
    }

    const resumedAuthCount = this.store.jobs.resumeWaitingAuthJobs();
    if (input.triggerAssessmentForMemberId) {
      const m = this.store.members.getMember(input.triggerAssessmentForMemberId);
      if (m) {
        this.store.jobs.scheduleDebouncedAssessment(m.id, m.dataVersion, 0);
      }
    }

    const pendingWake = this.store.jobs.getSetting(AI_SETTINGS_KEY);
    const queuedCount = this.computeQueueStats().queuedCount + resumedAuthCount + requeuedFailedCount;
    if (!pendingWake) return fail('AI_NOT_CONFIGURED', '请先配置模型服务');

    if (!this.runningPromise || this.runningConfigRevision !== this.aiConfigRevision) {
      const priorPromise = this.runningPromise;
      if (this.activeAbortController) {
        this.activeAbortController.abort();
      }
      const configRev = this.aiConfigRevision;
      const effectiveConcurrency = isCli ? Math.min(cfg.concurrency, 4) : cfg.concurrency;
      const client = this.clientFactory({
        protocol: cfg.protocol,
        baseUrl: cfg.baseUrl,
        apiKey: effectiveKey ?? '',
        model: cfg.model,
        concurrency: effectiveConcurrency,
        recipient: cfg.recipientLabel,
        cliExecutablePath: cfg.cliExecutablePath ?? null
      });

      const controller = new AbortController();
      const myToken = ++this.runToken;
      this.activeAbortController = controller;
      this.runningConfigRevision = configRev;
      const scheduler = new PersistentV4Scheduler({
        store: createSchedulerStoreAdapter(this.store),
        extractClient: client,
        ...(cfg.assessModel ? { assessModelOverride: cfg.assessModel } : {}),
        ...(cfg.reviewModel ? { reviewModelOverride: cfg.reviewModel } : {}),
        concurrency: effectiveConcurrency,
        maxPagesPerBatch: resolveMaxPagesPerBatch(cfg.protocol, cfg.baseUrl),
        assessmentDebounceMs: input.triggerAssessmentForMemberId ? 0 : 800,
        onEvent: (ev: SchedulerEvent) => this.forwardSchedulerEvent(ev)
      });

      this.runningPromise = (priorPromise ? priorPromise.catch(() => {}) : Promise.resolve())
        .then(() => {
          if (controller.signal.aborted) return;
          return scheduler.runUntilIdle({ signal: controller.signal });
        })
        .finally(() => {
          if (this.runToken === myToken) {
            this.activeAbortController = null;
            this.runningPromise = null;
            this.runningConfigRevision = null;
            this.onEvent?.('jobUpdated', {
              kind: 'extract',
              jobId: 'scheduler',
              targetId: 'queue',
              status: 'queued'
            });
          }
        });
    }

    return {
      ok: true,
      data: {
        started: true,
        queuedCount,
        resumedAuthCount,
        requeuedFailedCount
      }
    };
  }

  async waitForIdle(): Promise<void> {
    if (this.runningPromise) {
      await this.runningPromise;
    }
  }

  async waitForChatIdle(): Promise<void> {
    if (this.chatStreamPromises.size > 0) {
      await Promise.allSettled([...this.chatStreamPromises.values()]);
    }
  }

  private getEligibleChatDocIds(memberId: string): Set<string> {
    return new Set(
      this.store.documents
        .listDocuments({ memberId, includeExcluded: false })
        .filter((d) => d.status === 'ready' || d.status === 'ready_with_attention')
        .map((d) => d.id)
    );
  }

  private mapChatThreadSummary(
    thread: ChatThreadSummaryRecordV4,
    eligibleDocIds?: ReadonlySet<string>
  ): V4ChatThreadSummary {
    let lastPreview = thread.lastPreview;
    if (eligibleDocIds && lastPreview) {
      const latest = this.store.chat.listMessages(thread.id, { limit: 1 })[0];
      if (
        latest
        && latest.role === 'assistant'
        && assistantMessageCitesIneligibleDoc(latest.content, latest.citations, eligibleDocIds)
      ) {
        lastPreview = '（此条历史回答引用资料已移出档案）';
      }
    }
    return {
      id: thread.id,
      memberId: thread.memberId,
      title: thread.title,
      messageCount: thread.messageCount,
      lastPreview,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt
    };
  }

  private async mapChatAttachmentView(att: ChatAttachmentRecordV4, includeDataUrl: boolean): Promise<V4ChatAttachmentView> {
    let dataUrl: string | undefined;
    if (includeDataUrl && att.thumbRelPath) {
      try {
        const abs = this.store.vault.resolveSafePath(att.thumbRelPath);
        if (existsSync(abs)) {
          const buf = await readFile(abs);
          dataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
        }
      } catch {
        // 忽略损坏或丢失的局部缩略图
      }
    }
    return {
      id: att.id,
      displayName: att.displayName,
      mimeType: att.mimeType,
      ...(dataUrl ? { dataUrl } : {})
    };
  }

  private async mapChatMessageView(
    msg: ChatMessageRecordV4,
    includeAttachmentDataUrl = false,
    eligibleDocIds?: ReadonlySet<string>
  ): Promise<V4ChatMessageView> {
    const attachments = await Promise.all(
      msg.attachments.map((att) => this.mapChatAttachmentView(att, includeAttachmentDataUrl))
    );
    const shouldHideLegacyContent = Boolean(
      eligibleDocIds
      && msg.role === 'assistant'
      && assistantMessageCitesIneligibleDoc(msg.content, msg.citations, eligibleDocIds)
    );
    return {
      id: msg.id,
      threadId: msg.threadId,
      memberId: msg.memberId,
      role: msg.role,
      content: shouldHideLegacyContent
        ? '（此条历史回答曾引用现已失效或移出当前档案的资料，原内容已自动隐藏，请结合当前有效档案重新提问）'
        : msg.content,
      ...(shouldHideLegacyContent ? { contentMasked: true } : {}),
      attachments,
      citations: shouldHideLegacyContent ? [] : msg.citations.filter((c) => !c.provenanceOnly),
      modelId: msg.modelId,
      status: msg.status,
      errorMessage: msg.errorMessage,
      safetyFlagged: msg.safetyFlagged,
      safetyNotice: msg.safetyNotice,
      redFlagDetected: msg.redFlagDetected,
      createdAt: msg.createdAt
    };
  }

  /**
   * 严格魔数验型、像素检查与 Canvas 重编码（强制剥离 EXIF 位置等元数据并生成轻量缩略图）；
   * 绝不信任文件扩展名回退，损坏或伪造图像直接拒收。
   */
  private async normalizeChatImageBytes(
    rawBytes: Buffer,
    displayName: string,
    declaredMime?: string
  ): Promise<{
    bytes: Buffer;
    thumbBytes: Buffer;
    mimeType: 'image/jpeg';
    ext: '.jpg';
    displayName: string;
  }> {
    if (rawBytes.byteLength === 0) {
      throw new Error('选中的图片为空文件');
    }
    if (rawBytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
      throw new Error(`图片“${displayName}”超过 12MB 限制，请压缩后再试`);
    }

    const detected = await fileTypeFromBuffer(rawBytes);
    const detectedMime = detected?.mime;
    if (
      detectedMime !== 'image/jpeg'
      && detectedMime !== 'image/png'
      && detectedMime !== 'image/webp'
      && detectedMime !== 'image/heic'
      && detectedMime !== 'image/heif'
    ) {
      throw new Error(`图片“${displayName}”文件内容并非有效 JPG/PNG/WebP/HEIC 图像`);
    }

    const canonicalizeMime = (m: string) => {
      const lower = m.toLowerCase().trim();
      if (lower === 'image/jpg') return 'image/jpeg';
      if (lower === 'image/heif') return 'image/heic';
      return lower;
    };
    const normDeclared = declaredMime ? canonicalizeMime(declaredMime) : null;
    if (normDeclared && normDeclared !== 'application/octet-stream' && normDeclared !== canonicalizeMime(detectedMime)) {
      throw new Error(`图片“${displayName}”声明格式（${declaredMime}）与实际文件内容不符`);
    }

    const assertChatPixelLimit = (kind: 'jpeg' | 'png', bytes: Uint8Array) => {
      const dims = readRasterDimensions(kind, bytes);
      if (dims.width * dims.height > MAX_CHAT_IMAGE_PIXELS) {
        throw new Error(`图片“${displayName}”分辨率过高，请缩小后再上传`);
      }
    };

    let workBytes = rawBytes;
    if (detectedMime === 'image/jpeg' || detectedMime === 'image/png' || detectedMime === 'image/webp') {
      assertChatPixelLimit(detectedMime === 'image/png' ? 'png' : 'jpeg', rawBytes);
    } else if (detectedMime === 'image/heic' || detectedMime === 'image/heif') {
      const tempDir = await mkdtemp(join(tmpdir(), 'fh-chat-heic-'));
      try {
        const rendered = await renderHeicImagesToPngs({
          bytes: new Uint8Array(rawBytes),
          outputDirectory: tempDir,
          imageIndexes: [1],
          maxPixels: MAX_CHAT_IMAGE_PIXELS
        });
        if (rendered.length === 0) {
          throw new Error(`无法解析 HEIC 图片“${displayName}”`);
        }
        workBytes = await readFile(rendered[0]!.path);
        assertChatPixelLimit('png', workBytes);
      } catch (error) {
        if (error instanceof Error && error.message === 'IMAGE_PIXEL_LIMIT_EXCEEDED') {
          throw new Error(`图片“${displayName}”分辨率过高，请缩小后再上传`, { cause: error });
        }
        throw error;
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }

    let img: Awaited<ReturnType<typeof loadImage>>;
    try {
      img = await loadImage(workBytes);
    } catch {
      throw new Error(`图片“${displayName}”已损坏或无法解码`);
    }
    if (!Number.isFinite(img.width) || !Number.isFinite(img.height) || img.width <= 0 || img.height <= 0) {
      throw new Error(`图片“${displayName}”尺寸无效`);
    }
    if (img.width * img.height > MAX_CHAT_IMAGE_PIXELS) {
      throw new Error(`图片“${displayName}”分辨率过高，请缩小后再上传`);
    }

    const maxSide = Math.max(img.width, img.height);
    const scale = maxSide > MAX_CHAT_IMAGE_EDGE ? MAX_CHAT_IMAGE_EDGE / maxSide : 1;
    const targetW = Math.max(1, Math.round(img.width * scale));
    const targetH = Math.max(1, Math.round(img.height * scale));
    const canvas = createCanvas(targetW, targetH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const cleanBytes = canvas.toBuffer('image/jpeg', 86);

    const thumbScale = maxSide > MAX_CHAT_THUMB_EDGE ? MAX_CHAT_THUMB_EDGE / maxSide : 1;
    const thumbW = Math.max(1, Math.round(img.width * thumbScale));
    const thumbH = Math.max(1, Math.round(img.height * thumbScale));
    const thumbCanvas = createCanvas(thumbW, thumbH);
    const thumbCtx = thumbCanvas.getContext('2d');
    thumbCtx.fillStyle = '#ffffff';
    thumbCtx.fillRect(0, 0, thumbW, thumbH);
    thumbCtx.drawImage(img, 0, 0, thumbW, thumbH);
    const thumbBytes = thumbCanvas.toBuffer('image/jpeg', 72);

    return {
      bytes: cleanBytes,
      thumbBytes,
      mimeType: 'image/jpeg',
      ext: '.jpg',
      displayName
    };
  }

  private async readPickedLocalImageFile(filePath: string) {
    const fileName = basename(filePath);
    if (!existsSync(filePath)) {
      throw new Error(`图片文件不存在：${fileName}`);
    }
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      throw new Error(`所选路径不是有效图片文件：${fileName}`);
    }
    if (fileStat.size > MAX_CHAT_IMAGE_BYTES) {
      throw new Error(`图片“${fileName}”超过 12MB 限制`);
    }
    const buf = await readFile(filePath);
    return this.normalizeChatImageBytes(buf, fileName);
  }

  private async resolveChatAttachmentInput(item: V4ChatAttachmentInput) {
    const match = /^data:(image\/[a-z0-9.+-]+|application\/octet-stream|);base64,([A-Za-z0-9+/=]+)$/i.exec(item.dataUrl);
    if (!match) {
      throw new Error('图片数据格式无效，请重新选择图片');
    }
    const buf = Buffer.from(match[2]!, 'base64');
    return this.normalizeChatImageBytes(buf, item.displayName ?? '提问图片', match[1] || undefined);
  }

  async prepareChatImagePreviews(filePaths: readonly string[]): Promise<V4Result<V4PickedChatImage[]>> {
    try {
      const picked: V4PickedChatImage[] = [];
      let cumulativeBytes = 0;
      for (const filePath of filePaths.slice(0, 10)) {
        const fileStat = existsSync(filePath) ? await stat(filePath) : null;
        if (fileStat) {
          cumulativeBytes += fileStat.size;
          if (cumulativeBytes > MAX_CHAT_TOTAL_BATCH_BYTES) {
            throw new Error('单次所选图片总大小超过 36MB，请分批上传');
          }
        }
        const normalized = await this.readPickedLocalImageFile(filePath);
        picked.push({
          displayName: normalized.displayName,
          mimeType: normalized.mimeType,
          dataUrl: `data:${normalized.mimeType};base64,${normalized.bytes.toString('base64')}`
        });
      }
      return { ok: true, data: picked };
    } catch (error) {
      return fail('CHAT_IMAGE_INVALID', error instanceof Error ? error.message : '读取聊天图片失败');
    }
  }

  private buildMemberChatContextBundle(memberId: string): MemberChatContextBundle | null {
    const member = this.store.members.getMember(memberId);
    if (!member) return null;

    const docs = this.store.documents
      .listDocuments({ memberId, includeExcluded: false })
      .filter((d) => d.status === 'ready' || d.status === 'ready_with_attention');
    const eligibleDocIds = new Set(docs.map((d) => d.id));
    const labs = this.store.facts.getRenormalizedLabResults(memberId).filter((l) => eligibleDocIds.has(l.documentId));
    const findings = this.store.facts.listClinicalFindings(memberId).filter((f) => eligibleDocIds.has(f.documentId));
    const trends = this.store.facts.getNormalizedLabTrends(memberId, { allowedDocumentIds: eligibleDocIds });
    const notes = this.store.members.listNotes(memberId);
    const published = this.store.assessments.getPublishedSnapshot(memberId);
    const freshPublishedDraft = published && !published.isOutdated ? published.snapshot.draft : null;
    const allMembers = this.store.members.listMembers({ includeArchived: true });
    const knownNames = allMembers.flatMap((m) => [m.displayName, ...m.aliases]);

    const labsByDoc = new Map<string, typeof labs>();
    for (const l of labs) {
      const arr = labsByDoc.get(l.documentId) ?? [];
      arr.push(l);
      labsByDoc.set(l.documentId, arr);
    }
    const findingsByDoc = new Map<string, typeof findings>();
    for (const f of findings) {
      const arr = findingsByDoc.get(f.documentId) ?? [];
      arr.push(f);
      findingsByDoc.set(f.documentId, arr);
    }

    return buildMemberChatContext({
      analysisDate: formatLocalDateIso(),
      member: {
        relation: member.relation,
        birthYear: member.birthYear,
        genderContext: member.genderContext,
        ...(member.familyContextNote ? { familyContextNote: member.familyContextNote } : {})
      },
      documents: docs.map((d) => ({
        documentId: d.id,
        docType: d.docType,
        title: d.title ?? d.displayName,
        examDate: d.examDate,
        pageCount: Math.max(1, d.pageCount),
        labResults: labsByDoc.get(d.id) ?? [],
        clinicalFindings: findingsByDoc.get(d.id) ?? []
      })),
      trends,
      notes: notes.map((n) => ({
        noteId: n.id,
        kind: n.kind,
        effectiveDate: n.effectiveDate,
        text: n.content
      })),
      publishedAssessment: freshPublishedDraft,
      knownNames
    });
  }

  private requireActiveChatMember(memberId: string): V4Result<MemberRecordV4> {
    const member = this.store.members.getMember(memberId);
    if (!member) {
      return fail('MEMBER_NOT_FOUND', '未找到指定家庭成员');
    }
    if (member.archivedAt) {
      return fail('MEMBER_ARCHIVED', '该家庭成员已归档，请先恢复后再操作健康对话');
    }
    return { ok: true, data: member };
  }

  listChatThreads(memberId: string): V4Result<V4ChatThreadSummary[]> {
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const eligibleDocIds = this.getEligibleChatDocIds(memberId);
    const threads = this.store.chat.listThreads(memberId).map((t) => this.mapChatThreadSummary(t, eligibleDocIds));
    return { ok: true, data: threads };
  }

  async getChatThread(rawInput: unknown): Promise<V4Result<V4ChatThreadDetail>> {
    const parsed = v4ChatThreadRefInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '查询对话的参数无效');
    }
    const { memberId, threadId } = parsed.data;
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const thread = this.store.chat.getThread(threadId, memberId);
    if (!thread) {
      return fail('THREAD_NOT_FOUND', '未找到对应的健康咨询对话');
    }
    const docsRevBefore = this.getMemberDocsRevision(memberId);
    let eligibleDocIds = this.getEligibleChatDocIds(memberId);
    const rawMessages = this.store.chat.listMessages(threadId, { limit: MAX_CHAT_HISTORY_LOAD_MESSAGES });
    let messages = await Promise.all(rawMessages.map((m) => this.mapChatMessageView(m, true, eligibleDocIds)));
    if (this.getMemberDocsRevision(memberId) !== docsRevBefore) {
      eligibleDocIds = this.getEligibleChatDocIds(memberId);
      messages = await Promise.all(rawMessages.map((m) => this.mapChatMessageView(m, true, eligibleDocIds)));
    }
    return {
      ok: true,
      data: {
        thread: this.mapChatThreadSummary(thread, eligibleDocIds),
        messages,
        isStreaming: this.activeChatStreams.has(threadId)
      }
    };
  }

  async getChatAttachment(rawInput: unknown): Promise<V4Result<V4ChatAttachmentPayload>> {
    const parsed = v4ChatGetAttachmentInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '获取图片附件参数无效');
    }
    const { memberId, threadId, attachmentId } = parsed.data;
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const thread = this.store.chat.getThread(threadId, memberId);
    if (!thread) {
      return fail('THREAD_NOT_FOUND', '未找到对应的健康咨询对话');
    }
    const messages = this.store.chat.listMessages(threadId);
    let found: ChatAttachmentRecordV4 | null = null;
    for (const msg of messages) {
      if (msg.memberId !== memberId) continue;
      const hit = msg.attachments.find((a) => a.id === attachmentId);
      if (hit) {
        found = hit;
        break;
      }
    }
    if (!found) {
      return fail('ATTACHMENT_NOT_FOUND', '未找到对应的图片附件');
    }
    try {
      const abs = this.store.vault.resolveSafePath(found.relPath);
      if (!existsSync(abs)) {
        return fail('ATTACHMENT_NOT_FOUND', '原图文件已不存在');
      }
      const bytes = await readFile(abs);
      return {
        ok: true,
        data: {
          attachmentId: found.id,
          mimeType: found.mimeType,
          dataUrl: `data:${found.mimeType};base64,${bytes.toString('base64')}`
        }
      };
    } catch {
      return fail('ATTACHMENT_NOT_FOUND', '读取图片原图失败');
    }
  }

  createChatThread(rawInput: unknown): V4Result<V4ChatThreadSummary> {
    const parsed = v4ChatCreateThreadInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '创建对话的参数无效');
    }
    const { memberId, title } = parsed.data;
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const created = this.store.chat.createThread(memberId, title);
    return { ok: true, data: this.mapChatThreadSummary(created) };
  }

  deleteChatThread(rawInput: unknown): V4Result<{ deleted: boolean }> {
    const parsed = v4ChatThreadRefInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '删除对话的参数无效');
    }
    const { memberId, threadId } = parsed.data;
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const existing = this.store.chat.getThread(threadId, memberId);
    if (!existing) {
      return { ok: true, data: { deleted: false } };
    }
    for (const entry of this.pendingChatControllers) {
      if (entry.threadId === threadId && entry.memberId === memberId) {
        entry.controller.abort();
      }
    }
    const controller = this.activeChatStreams.get(threadId);
    if (controller) {
      controller.abort();
      this.activeChatStreams.delete(threadId);
    }
    for (const [extCtrl, meta] of this.activeChatNoteExtractions.entries()) {
      if (meta.threadId === threadId && meta.memberId === memberId) {
        extCtrl.abort();
      }
    }
    const deleted = this.store.chat.deleteThread(threadId, memberId);
    return { ok: true, data: { deleted } };
  }

  abortChatStream(rawInput: unknown): V4Result<{ aborted: boolean }> {
    const parsed = v4ChatThreadRefInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '停止生成的参数无效');
    }
    const { memberId, threadId } = parsed.data;
    const memberCheck = this.requireActiveChatMember(memberId);
    if (!memberCheck.ok) return memberCheck;
    const existing = this.store.chat.getThread(threadId, memberId);
    if (!existing) {
      return { ok: true, data: { aborted: false } };
    }
    const controller = this.activeChatStreams.get(threadId);
    if (!controller) {
      return { ok: true, data: { aborted: false } };
    }
    controller.abort();
    return { ok: true, data: { aborted: true } };
  }

  /** 校验当前 AI 模型配置、密钥与按用途隔离的用户知情同意，并构建可用的 ModelClient（冷启动时确保 CLI 执行路径已锁定） */
  private async resolveAuthorizedChatModel(
    scope: 'chat' | 'chat_extract',
    consentArgs: {
      consentAcceptedRecipient?: string | undefined;
      consentAcceptedEndpointKey?: string | undefined;
    }
  ): Promise<V4Result<{ cfg: StoredAiConfig; isCli: boolean; client: ModelClient }>> {
    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，本次操作已取消');
    }
    const cfg = this.getStoredAiConfig();
    if (!cfg.configured) {
      return fail('AI_NOT_CONFIGURED', '请先在顶部右侧【设置模型服务】配置本地或云端模型接口');
    }
    const isCli = cfg.protocol === 'cli_agent';
    const cliProvider = isCli ? parseCliProviderFromBaseUrl(cfg.baseUrl) : null;
    if (isCli && !cliProvider) {
      return fail('INVALID_CLI_PROVIDER', '当前已保存的本机 CLI 地址不受支持，请在模型设置中重新选择');
    }
    if (isCli && cliProvider && !isCliChatInputSafe(cliProvider)) {
      return fail(
        'CLI_CHAT_UNSUPPORTED',
        `当前本机 CLI（${cfg.recipientLabel}）仅支持命令行参数传参，为避免健康档案暴露于进程列表已禁用健康对话与记录提炼，请切换 Codex / Claude / Gemini / Antigravity / Qwen CLI 或 HTTP API`
      );
    }

    let resolvedCliExecPath: string | null = null;
    if (isCli && cliProvider) {
      const explicitExec = cfg.cliExecutablePath?.trim() ?? '';
      if (explicitExec) {
        resolvedCliExecPath = explicitExec;
      } else {
        let detected = this.detectedClisCache.find((d) => d.id === cliProvider);
        if (this.cliDetector && this.detectedClisUpdatedAt === 0 && !detected?.executablePath?.trim()) {
          await this.refreshDetectedClisAsync(false);
          if (this.isShutDown) {
            return fail('APP_SHUTDOWN', '应用正在关闭，本次操作已取消');
          }
          detected = this.detectedClisCache.find((d) => d.id === cliProvider);
        }
        const detectedExec = detected?.executablePath?.trim() ?? '';
        if (detectedExec) {
          resolvedCliExecPath = detectedExec;
        } else if (!this.hasCustomClientFactory) {
          const probed = await resolveCliExecutable(cliProvider, null);
          if (this.isShutDown) {
            return fail('APP_SHUTDOWN', '应用正在关闭，本次操作已取消');
          }
          if (!probed.installed || !probed.executablePath) {
            return fail(
              'AI_NOT_CONFIGURED',
              probed.diagnostic ?? `未检测到本机 ${cfg.recipientLabel} 可执行程序，请安装或在模型设置中填写路径`
            );
          }
          resolvedCliExecPath = probed.executablePath;
          this.detectedClisCache = this.detectedClisCache.map((item) => (
            item.id === cliProvider
              ? { ...item, installed: true, executablePath: probed.executablePath, diagnostic: null }
              : item
          ));
        }
      }
    }

    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，本次操作已取消');
    }

    const effectiveConsentCfg: StoredAiConfig = isCli && resolvedCliExecPath
      ? { ...cfg, cliExecutablePath: resolvedCliExecPath }
      : cfg;
    const currentEndpointKey = this.resolveConsentEndpointKey(effectiveConsentCfg);
    const effectiveKey = isCli
      ? ''
      : (this.getStoredApiKeyForConfig(cfg.protocol, cfg.baseUrl)
        ?? (isHttpApiKeyOptional(cfg.protocol, cfg.baseUrl) ? 'local' : null));
    if (!isCli && !effectiveKey) {
      return fail('API_KEY_REQUIRED', '缺少 API Key，请在模型设置中补充后重试');
    }

    const consentSettingKey = scope === 'chat_extract'
      ? CHAT_EXTRACT_CONSENT_SETTINGS_KEY
      : CHAT_CONSENT_SETTINGS_KEY;

    if (
      consentArgs.consentAcceptedRecipient
      && consentArgs.consentAcceptedRecipient === cfg.recipientLabel
      && consentArgs.consentAcceptedEndpointKey === currentEndpointKey
    ) {
      this.store.jobs.setSetting(consentSettingKey, {
        recipientLabel: cfg.recipientLabel,
        endpointKey: currentEndpointKey,
        consentedAt: new Date().toISOString()
      } satisfies StoredConsent);
    }

    const consent = this.scrubLegacyConsentCredential(consentSettingKey);
    if (
      !consent
      || consent.recipientLabel !== cfg.recipientLabel
      || consent.endpointKey !== currentEndpointKey
    ) {
      const safeConsentUrl = sanitizeEndpointUrlForDisplay(cfg.baseUrl);
      const safeConsentKey = this.resolveConsentEndpointKey({ ...effectiveConsentCfg, baseUrl: safeConsentUrl });
      const actionDesc = scope === 'chat_extract'
        ? '发送当前脱敏对话记录与已有个人补充记录用于提炼近期状态'
        : '发送脱敏既往健康档案、历史对话、个人记录及提问图片进行健康咨询';
      return fail(
        'CONSENT_REQUIRED',
        `即将向“${cfg.recipientLabel}”（${safeConsentUrl}）${actionDesc}，请先确认知情同意`,
        false,
        {
          recipientLabel: cfg.recipientLabel,
          endpointUrl: safeConsentUrl,
          endpointKey: safeConsentKey,
          consentScope: scope
        }
      );
    }

    const effectiveConcurrency = isCli ? Math.min(cfg.concurrency, 4) : cfg.concurrency;
    const client = this.clientFactory({
      protocol: cfg.protocol,
      baseUrl: cfg.baseUrl,
      apiKey: effectiveKey ?? '',
      model: cfg.model,
      concurrency: effectiveConcurrency,
      recipient: cfg.recipientLabel,
      cliExecutablePath: resolvedCliExecPath
    });

    return { ok: true, data: { cfg, isCli, client } };
  }

  async sendChatMessage(rawInput: unknown): Promise<V4Result<V4ChatSendAck>> {
    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，无法发送消息');
    }
    const parsed = v4ChatSendMessageInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', parsed.error.issues[0]?.message ?? '请检查输入内容');
    }
    const input = parsed.data;
    const member = this.store.members.getMember(input.memberId);
    if (!member) {
      return fail('MEMBER_NOT_FOUND', '未找到指定家庭成员');
    }
    if (member.archivedAt) {
      return fail('MEMBER_ARCHIVED', '该家庭成员已归档，请先恢复后再发起健康对话');
    }

    const configRevAtStart = this.aiConfigRevision;
    const authorized = await this.resolveAuthorizedChatModel('chat', {
      consentAcceptedRecipient: input.consentAcceptedRecipient,
      consentAcceptedEndpointKey: input.consentAcceptedEndpointKey
    });
    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，无法发送健康对话');
    }
    if (!authorized.ok) {
      return authorized;
    }
    const { cfg, isCli, client } = authorized.data;

    const attachmentInputs = input.attachments ?? [];
    if (attachmentInputs.length > 0 && isKnownTextOnlyModel(cfg.model)) {
      return fail(
        'CHAT_VISION_UNSUPPORTED',
        `当前模型（${cfg.model}）为纯文本模型，暂不支持在聊天中附带图片；请在模型设置切换为多模态模型或移除图片后再试`
      );
    }

    const existingThread = input.threadId ? this.store.chat.getThread(input.threadId, input.memberId) : null;
    if (input.threadId && !existingThread) {
      return fail('THREAD_NOT_FOUND', '当前对话不属于所选成员或已被删除，请新建对话后再试');
    }
    if (existingThread && this.activeChatStreams.has(existingThread.id)) {
      return fail('CHAT_STREAM_BUSY', '上一条回复仍在生成中，请稍候或先点击停止生成');
    }

    const streamController = new AbortController();
    const pendingEntry: { memberId: string; threadId?: string; controller: AbortController } = {
      memberId: input.memberId,
      ...(existingThread ? { threadId: existingThread.id } : {}),
      controller: streamController
    };
    this.pendingChatControllers.add(pendingEntry);
    if (existingThread) {
      this.activeChatStreams.set(existingThread.id, streamController);
    }

    const writtenBlobPaths: string[] = [];
    let handoffToStreamTask = false;
    let committedThreadId: string | null = null;
    let committedAssistantId: string | null = null;
    try {
      const normalizedImages: Array<{
        bytes: Buffer;
        thumbBytes: Buffer;
        mimeType: 'image/jpeg';
        ext: '.jpg';
        displayName: string;
      }> = [];
      if (attachmentInputs.length > 0) {
        let totalRawBytes = 0;
        for (const item of attachmentInputs) {
          totalRawBytes += Math.floor((item.dataUrl.length * 3) / 4);
        }
        if (totalRawBytes > MAX_CHAT_TOTAL_BATCH_BYTES) {
          return fail('CHAT_IMAGE_INVALID', '单次上传图片总大小超过 36MB 限制，请压缩或分批发送');
        }

        try {
          // 限并发 2 张解码与重编码，防止 10 张大图同时撑爆桌面主进程内存
          for (let i = 0; i < attachmentInputs.length; i += 2) {
            if (this.isShutDown || streamController.signal.aborted || configRevAtStart !== this.aiConfigRevision) {
              return fail('CONFIG_CHANGED', '模型配置已更新或当前操作已取消，请重新发送');
            }
            const chunk = attachmentInputs.slice(i, i + 2);
            const resolvedChunk = await Promise.all(chunk.map((item) => this.resolveChatAttachmentInput(item)));
            normalizedImages.push(...resolvedChunk);
          }
        } catch (error) {
          return fail('CHAT_IMAGE_INVALID', error instanceof Error ? error.message : '图片处理失败');
        }
      }

      if (this.isShutDown || streamController.signal.aborted || configRevAtStart !== this.aiConfigRevision) {
        return fail('CONFIG_CHANGED', '模型配置已更新或对话已中止，请重新发送');
      }
      const freshMember = this.store.members.getMember(input.memberId);
      if (!freshMember || freshMember.archivedAt) {
        return fail('MEMBER_ARCHIVED', '成员档案已变更或归档，本次提问未发出');
      }
      if (existingThread && !this.store.chat.getThread(existingThread.id, input.memberId)) {
        return fail('THREAD_NOT_FOUND', '对话在准备图片期间已被删除，请重新发起对话');
      }

      const redFlagDetected = detectAcuteRedFlags(input.text);
      const candidateTitle = buildChatThreadTitle(input.text, normalizedImages.length > 0);
      const prevMessages = existingThread ? this.store.chat.listMessages(existingThread.id) : [];
      const contextBundle = this.buildMemberChatContextBundle(input.memberId);
      if (!contextBundle) {
        throw new Error('未找到指定家庭成员');
      }
      const allMembers = this.store.members.listMembers({ includeArchived: true });
      const knownNames = allMembers.flatMap((m) => [m.displayName, ...m.aliases]);

      const ensuredThreadIdForFiles = existingThread?.id ?? randomUUID();

      const storedAttachments: ChatAttachmentRecordV4[] = normalizedImages.map((img, idx) => {
        const relPath = this.store.vault.storeChatAttachmentBuffer(ensuredThreadIdForFiles, img.bytes, img.ext);
        writtenBlobPaths.push(relPath);
        const thumbRelPath = this.store.vault.storeChatAttachmentBuffer(ensuredThreadIdForFiles, img.thumbBytes, '.jpg');
        writtenBlobPaths.push(thumbRelPath);
        return {
          id: `att-${Date.now()}-${idx}-${randomUUID().slice(0, 6)}`,
          displayName: img.displayName,
          mimeType: img.mimeType,
          relPath,
          thumbRelPath
        };
      });

      const committed = this.store.chat.commitChatTurnPair({
        memberId: input.memberId,
        threadId: existingThread?.id ?? null,
        ...(!existingThread ? { newThreadId: ensuredThreadIdForFiles } : {}),
        newThreadTitle: candidateTitle,
        user: {
          content: input.text,
          attachments: storedAttachments,
          redFlagDetected
        },
        assistant: {
          modelId: cfg.model || cfg.recipientLabel,
          redFlagDetected
        }
      });
      committedThreadId = committed.thread.id;
      committedAssistantId = committed.assistantMessage.id;

      if (!existingThread) {
        this.activeChatStreams.set(committed.thread.id, streamController);
      }

      const historyMessages = [...prevMessages, committed.userMessage];

      handoffToStreamTask = true;
      const taskPromise = this.runChatStreamTask({
        threadId: committed.thread.id,
        threadTitle: committed.thread.title,
        memberId: input.memberId,
        assistantMessageId: committed.assistantMessage.id,
        redFlagDetected,
        historyMessages,
        knownNames,
        contextBundle,
        client,
        isCli,
        modelLabel: cfg.model || cfg.recipientLabel,
        controller: streamController,
        configRevAtStart
      }).finally(() => {
        this.pendingChatControllers.delete(pendingEntry);
        if (this.activeChatStreams.get(committed.thread.id) === streamController) {
          this.activeChatStreams.delete(committed.thread.id);
        }
        if (this.chatStreamPromises.get(committed.thread.id) === taskPromise) {
          this.chatStreamPromises.delete(committed.thread.id);
        }
      });
      this.chatStreamPromises.set(committed.thread.id, taskPromise);

      return {
        ok: true,
        data: {
          thread: this.mapChatThreadSummary(committed.thread),
          userMessage: await this.mapChatMessageView(committed.userMessage, true),
          assistantMessage: await this.mapChatMessageView(committed.assistantMessage, false)
        }
      };
    } catch (error) {
      if (!handoffToStreamTask && committedThreadId) {
        if (!existingThread) {
          this.store.chat.deleteThread(committedThreadId, input.memberId);
        } else if (committedAssistantId) {
          this.store.chat.updateMessage(committedAssistantId, {
            status: 'failed',
            errorMessage: '发送初始化失败，请稍后重试'
          });
        }
      }
      if (!handoffToStreamTask && (!existingThread || !committedThreadId)) {
        for (const blobPath of writtenBlobPaths) {
          this.store.vault.removeVaultBlob(blobPath);
        }
      }
      return fail('CHAT_SEND_FAILED', error instanceof Error ? error.message : '发送对话失败，请稍后重试');
    } finally {
      if (!handoffToStreamTask) {
        this.pendingChatControllers.delete(pendingEntry);
        if (existingThread && this.activeChatStreams.get(existingThread.id) === streamController) {
          this.activeChatStreams.delete(existingThread.id);
        }
      }
    }
  }

  private async runChatStreamTask(params: {
    threadId: string;
    threadTitle: string;
    memberId: string;
    assistantMessageId: string;
    redFlagDetected: boolean;
    historyMessages: readonly ChatMessageRecordV4[];
    knownNames: readonly string[];
    contextBundle: MemberChatContextBundle;
    client: ModelClient;
    isCli: boolean;
    modelLabel: string;
    controller: AbortController;
    configRevAtStart: number;
  }): Promise<void> {
    const {
      threadId,
      threadTitle,
      memberId,
      assistantMessageId,
      redFlagDetected,
      historyMessages,
      client,
      modelLabel,
      controller,
      configRevAtStart
    } = params;
    let activeContextBundle = params.contextBundle;
    let activeKnownNames = params.knownNames;

    const gate = createSafeChatStreamGate();
    let accumulated = '';
    let pendingDeltaBuf = '';
    let emittedToUiText = '';
    let lastEmitAt = 0;
    let docsRevBeforeStream = this.getMemberDocsRevision(memberId);

    const flushDelta = (force = false) => {
      if (
        !pendingDeltaBuf
        || this.isShutDown
        || controller.signal.aborted
        || this.getMemberDocsRevision(memberId) !== docsRevBeforeStream
      ) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastEmitAt < 50) return;
      const chunk = pendingDeltaBuf;
      pendingDeltaBuf = '';
      lastEmitAt = now;
      emittedToUiText += chunk;
      this.onEvent?.('chatStreamEvent', {
        memberId,
        threadId,
        messageId: assistantMessageId,
        phase: 'delta',
        deltaText: chunk
      });
    };

    const DEFAULT_CHAT_SAFETY_NOTICE =
      '已自动过滤涉及具体诊断结论、处方调药或中药偏方的越界表达，仅供结合档案作就医沟通参考。';
    const persistAndEmitTerminal = async (
      status: 'completed' | 'aborted' | 'failed',
      rawText: string,
      errorMessage: string | null,
      overrideModelId?: string,
      forceMaskDocAbort = false
    ) => {
      const preStripped = (!forceMaskDocAbort && rawText.trim()) ? stripInvalidChatCitations(rawText, activeContextBundle) : '';
      const sanitized = preStripped.trim() ? sanitizeChatAssistantReply(preStripped) : null;
      const cleanText = forceMaskDocAbort ? '' : (sanitized ? sanitized.text.trim() : '');
      const visibleCitations = cleanText ? extractChatCitations(cleanText, activeContextBundle) : [];
      const provenanceCitations = (!forceMaskDocAbort && (cleanText || rawText.trim()))
        ? extractChatDocumentProvenanceCitations(rawText, visibleCitations, activeContextBundle)
        : [];
      const citations = forceMaskDocAbort ? [] : [...visibleCitations, ...provenanceCitations];
      const finalSafetyFlagged = Boolean(sanitized?.safetyFlagged || gate.hasSafetyFlagged());
      const finalSafetyNotice = sanitized?.safetyNotice ?? (finalSafetyFlagged ? DEFAULT_CHAT_SAFETY_NOTICE : null);
      const saved = this.store.chat.updateMessage(assistantMessageId, {
        content: cleanText,
        citations,
        ...(overrideModelId ? { modelId: overrideModelId } : {}),
        status,
        errorMessage,
        safetyFlagged: finalSafetyFlagged,
        safetyNotice: finalSafetyNotice,
        redFlagDetected
      });
      if (saved && !this.isShutDown) {
        const liveEligibleDocIds = this.store?.documents ? this.getEligibleChatDocIds(memberId) : undefined;
        const view = await this.mapChatMessageView(saved, false, liveEligibleDocIds);
        const emittedView = forceMaskDocAbort && emittedToUiText.trim().length > 0
          ? {
            ...view,
            content: '（此条历史回答曾引用现已失效或移出当前档案的资料，原内容已自动隐藏，请结合当前有效档案重新提问）',
            contentMasked: true,
            citations: []
          }
          : view;
        this.onEvent?.('chatStreamEvent', {
          memberId,
          threadId,
          messageId: assistantMessageId,
          phase: status,
          message: emittedView,
          threadTitle
        });
      }
    };

    try {
      const completedHistory = historyMessages
        .filter((m) => (m.role === 'user' || m.status === 'completed') && (m.content.trim().length > 0 || m.attachments.length > 0));
      const windowedMsgs = completedHistory.slice(-MAX_CHAT_HISTORY_MESSAGES);
      const includeImages = !isKnownTextOnlyModel(modelLabel);
      const budgetedAttIndexesByMsgIdx = new Map<number, Set<number>>();
      if (includeImages) {
        const userIndicesWithRawAtts: number[] = [];
        for (let i = 0; i < windowedMsgs.length; i += 1) {
          const msg = windowedMsgs[i]!;
          if (msg.role === 'user' && msg.attachments.length > 0) {
            userIndicesWithRawAtts.push(i);
          }
        }
        // 严格只考察最后 MAX_CHAT_IMAGE_TURNS(2) 轮带附件的用户消息，不向更早轮次顺延回捞；
        // 且从最新一轮起最多检查并分配 MAX_CHAT_TOTAL_IMAGES(10) 个现存有效路径，预算耗尽立刻停止检查
        const candidateTurnIndices = userIndicesWithRawAtts.slice(-MAX_CHAT_IMAGE_TURNS);
        let remainingImageBudget = MAX_CHAT_TOTAL_IMAGES;
        for (let u = candidateTurnIndices.length - 1; u >= 0 && remainingImageBudget > 0; u -= 1) {
          const msgIdx = candidateTurnIndices[u]!;
          const msg = windowedMsgs[msgIdx]!;
          const existingIndices: number[] = [];
          for (let attIdx = 0; attIdx < msg.attachments.length && remainingImageBudget > 0; attIdx += 1) {
            const att = msg.attachments[attIdx]!;
            try {
              const abs = this.store.vault.resolveSafePath(att.relPath);
              if (existsSync(abs)) {
                existingIndices.push(attIdx);
                remainingImageBudget -= 1;
              }
            } catch {
              // 忽略越界路径，避免传入后续图片预算分配
            }
          }
          if (existingIndices.length > 0) {
            budgetedAttIndexesByMsgIdx.set(msgIdx, new Set(existingIndices));
          }
        }
      }

      const historySources: ChatHistorySourceMessage[] = [];
      for (let msgIdx = 0; msgIdx < windowedMsgs.length; msgIdx += 1) {
        const msg = windowedMsgs[msgIdx]!;
        const budgetedAttSet = budgetedAttIndexesByMsgIdx.get(msgIdx);
        const imgs: ModelImageInput[] = [];

        if (budgetedAttSet && budgetedAttSet.size > 0) {
          let attachmentsMutated = false;
          const cleanedAttachments = [...msg.attachments];
          const newBlobsToRollback: string[] = [];
          const oldBlobsToDelete: string[] = [];
          const stagedPathsForImgs: Array<{ path: string; mimeType: ModelImageInput['mimeType'] } | null> = [];
          const targetIndices = msg.attachments
            .map((_, idx) => idx)
            .filter((idx) => budgetedAttSet.has(idx));

          // 严格只对将随本次请求发出的历史图片做惰性重编码脱敏，且限制并发不超过 2 张
          for (let batchStart = 0; batchStart < targetIndices.length; batchStart += 2) {
            if (this.isShutDown || controller.signal.aborted || configRevAtStart !== this.aiConfigRevision) {
              break;
            }
            const batchIndices = targetIndices.slice(batchStart, batchStart + 2);
            const batchResults = await Promise.all(
              batchIndices.map(async (attIdx) => {
                const att = msg.attachments[attIdx]!;
                let effectiveAtt = att;
                let canSendAttachment = true;
                const perAttemptNewBlobs: string[] = [];
                try {
                  const abs = this.store.vault.resolveSafePath(att.relPath);
                  if (!existsSync(abs)) {
                    return { attIdx, effectiveAtt, staged: null as { path: string; mimeType: ModelImageInput['mimeType'] } | null, newBlobs: perAttemptNewBlobs, oldRel: null as string | null, mutated: false };
                  }
                  if (!att.thumbRelPath) {
                    try {
                      const rawBuf = await readFile(abs);
                      const cleaned = await this.normalizeChatImageBytes(rawBuf, att.displayName);
                      if (controller.signal.aborted || !this.store.chat.getThread(threadId, memberId)) {
                        canSendAttachment = false;
                      } else {
                        const cleanRel = this.store.vault.storeChatAttachmentBuffer(threadId, cleaned.bytes, cleaned.ext);
                        perAttemptNewBlobs.push(cleanRel);
                        const thumbRel = this.store.vault.storeChatAttachmentBuffer(threadId, cleaned.thumbBytes, '.jpg');
                        perAttemptNewBlobs.push(thumbRel);
                        effectiveAtt = {
                          ...att,
                          mimeType: cleaned.mimeType,
                          relPath: cleanRel,
                          thumbRelPath: thumbRel
                        };
                        return {
                          attIdx,
                          effectiveAtt,
                          staged: null as { path: string; mimeType: ModelImageInput['mimeType'] } | null,
                          newBlobs: perAttemptNewBlobs,
                          oldRel: att.relPath,
                          mutated: true,
                          resolveAfter: true
                        };
                      }
                    } catch {
                      for (const orphanRel of perAttemptNewBlobs) {
                        this.store.vault.removeVaultBlob(orphanRel);
                      }
                      perAttemptNewBlobs.length = 0;
                      canSendAttachment = false;
                    }
                  }
                  if (!canSendAttachment) {
                    return { attIdx, effectiveAtt, staged: null as { path: string; mimeType: ModelImageInput['mimeType'] } | null, newBlobs: perAttemptNewBlobs, oldRel: null as string | null, mutated: false };
                  }
                  const cleanAbs = this.store.vault.resolveSafePath(effectiveAtt.relPath);
                  return {
                    attIdx,
                    effectiveAtt,
                    staged: existsSync(cleanAbs) ? { path: cleanAbs, mimeType: effectiveAtt.mimeType } : null,
                    newBlobs: perAttemptNewBlobs,
                    oldRel: null as string | null,
                    mutated: false
                  };
                } catch {
                  return { attIdx, effectiveAtt, staged: null as { path: string; mimeType: ModelImageInput['mimeType'] } | null, newBlobs: perAttemptNewBlobs, oldRel: null as string | null, mutated: false };
                }
              })
            );

            for (const item of batchResults) {
              cleanedAttachments[item.attIdx] = item.effectiveAtt;
              if (item.newBlobs.length > 0) newBlobsToRollback.push(...item.newBlobs);
              if (item.oldRel) oldBlobsToDelete.push(item.oldRel);
              if (item.mutated) attachmentsMutated = true;
              if ('resolveAfter' in item && item.resolveAfter) {
                try {
                  const cleanAbs = this.store.vault.resolveSafePath(item.effectiveAtt.relPath);
                  stagedPathsForImgs.push(
                    existsSync(cleanAbs) ? { path: cleanAbs, mimeType: item.effectiveAtt.mimeType } : null
                  );
                } catch {
                  stagedPathsForImgs.push(null);
                }
              } else {
                stagedPathsForImgs.push(item.staged);
              }
            }
          }

          if (attachmentsMutated) {
            let updatedMsg: ChatMessageRecordV4 | null = null;
            const threadStillExists = !controller.signal.aborted && Boolean(this.store.chat.getThread(threadId, memberId));
            if (threadStillExists) {
              try {
                updatedMsg = this.store.chat.updateMessage(msg.id, { attachments: cleanedAttachments });
              } catch {
                updatedMsg = null;
              }
            }
            if (updatedMsg) {
              for (const oldRel of oldBlobsToDelete) {
                this.store.vault.removeVaultBlob(oldRel);
              }
              for (const item of stagedPathsForImgs) {
                if (item) imgs.push(item);
              }
            } else {
              for (const newRel of newBlobsToRollback) {
                this.store.vault.removeVaultBlob(newRel);
              }
              if (!this.store.chat.getThread(threadId, memberId)) {
                this.store.vault.removeChatAttachmentThreadDir(threadId);
              }
            }
          } else {
            for (const item of stagedPathsForImgs) {
              if (item) imgs.push(item);
            }
          }
        }

        const effectiveContent = !msg.content.trim() && msg.role === 'user' && msg.attachments.length > 0 && imgs.length === 0
          ? '（此前附带的图片已省略）'
          : msg.content;
        historySources.push({
          role: msg.role,
          content: effectiveContent,
          ...(msg.citations.length > 0 ? { citations: msg.citations } : {}),
          ...(imgs.length > 0 ? { images: imgs } : {})
        });
      }

      if (this.isShutDown) {
        return;
      }
      if (controller.signal.aborted || configRevAtStart !== this.aiConfigRevision) {
        await persistAndEmitTerminal('aborted', emittedToUiText, '已停止本次生成', modelLabel);
        return;
      }
      if (this.store?.members && this.store?.documents) {
        const freshMember = this.store.members.getMember(memberId);
        if (!freshMember || freshMember.archivedAt) {
          await persistAndEmitTerminal('aborted', emittedToUiText, '成员档案已变更或归档，本次回答已取消', modelLabel);
          return;
        }
        if (!this.store.chat.getThread(threadId, memberId)) {
          return;
        }
        const refreshedBundle = this.buildMemberChatContextBundle(memberId);
        if (!refreshedBundle) {
          await persistAndEmitTerminal('aborted', emittedToUiText, '成员档案不可用，本次回答已取消', modelLabel);
          return;
        }
        activeContextBundle = refreshedBundle;
        activeKnownNames = this.store.members
          .listMembers({ includeArchived: true })
          .flatMap((m) => [m.displayName, ...m.aliases]);
      }

      docsRevBeforeStream = this.getMemberDocsRevision(memberId);
      const turns = selectChatHistoryWindow(historySources, activeKnownNames, {
        includeImages,
        citationRemap: {
          docIdToRef: activeContextBundle.docIdToRef,
          docPageCounts: activeContextBundle.docPageCounts,
          noteIdToRef: activeContextBundle.noteIdToRef
        }
      });
      let responseText = '';
      let resolvedModelId = modelLabel;

      this.activeChatModelStreams.set(threadId, { memberId, controller });
      try {
        if (typeof client.streamChat === 'function') {
          const res = await client.streamChat({
            systemPrompt: activeContextBundle.systemPrompt,
            messages: turns,
            signal: controller.signal,
            onDelta: (delta) => {
              if (
                !delta
                || controller.signal.aborted
                || configRevAtStart !== this.aiConfigRevision
                || this.getMemberDocsRevision(memberId) !== docsRevBeforeStream
              ) {
                return;
              }
              accumulated += delta;
              const safeChunk = gate.push(delta);
              if (safeChunk) {
                pendingDeltaBuf += safeChunk;
                flushDelta(false);
              }
            }
          });
          responseText = res.text || accumulated;
          resolvedModelId = res.modelId || resolvedModelId;
        } else {
          throw new ModelError({
            code: 'fatal',
            retryable: false,
            safeMessage: '当前模型客户端暂不支持自由文本对话模式'
          });
        }
      } finally {
        if (this.activeChatModelStreams.get(threadId)?.controller === controller) {
          this.activeChatModelStreams.delete(threadId);
        }
      }

      if (
        this.isShutDown
        || configRevAtStart !== this.aiConfigRevision
        || this.getMemberDocsRevision(memberId) !== docsRevBeforeStream
      ) {
        if (this.getMemberDocsRevision(memberId) !== docsRevBeforeStream) {
          this.docAbortedChatControllers.add(controller);
        }
        controller.abort();
      }

      if (!controller.signal.aborted) {
        const flushed = gate.flush();
        if (flushed.text) {
          pendingDeltaBuf += flushed.text;
        }
        flushDelta(true);
      }

      if (controller.signal.aborted) {
        const isDocAborted = this.docAbortedChatControllers.has(controller);
        const abortReason = isDocAborted
          ? '关联报告已移出当前档案，本次生成已自动停止'
          : '已停止本次生成';
        await persistAndEmitTerminal('aborted', isDocAborted ? '' : emittedToUiText, abortReason, resolvedModelId, isDocAborted);
        return;
      }

      await persistAndEmitTerminal('completed', responseText, null, resolvedModelId);
    } catch (error) {
      if (this.isShutDown) return;

      if (controller.signal.aborted) {
        const isDocAborted = this.docAbortedChatControllers.has(controller);
        const abortReason = isDocAborted
          ? '关联报告已移出当前档案，本次生成已自动停止'
          : '已停止本次生成';
        await persistAndEmitTerminal('aborted', isDocAborted ? '' : emittedToUiText, abortReason, undefined, isDocAborted);
        return;
      }

      const safeErr = error instanceof ModelError
        ? error.safeMessage
        : (error instanceof Error && error.message.trim() ? error.message.trim().slice(0, 120) : '模型响应异常，请稍后重试');
      await persistAndEmitTerminal('failed', '', safeErr);
    }
  }

  /** 调用大模型从整段健康对话中提炼该成员本人的健康状态、症状、自测数值与行为习惯，供确认后记入个人记录 */
  async extractChatNotes(rawInput: unknown): Promise<V4Result<V4ChatExtractNotesResult>> {
    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，无法提炼个人记录');
    }
    const parsed = v4ChatExtractNotesInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return fail('INVALID_INPUT', '提炼个人记录的请求参数无效');
    }
    const input = parsed.data;
    const member = this.store.members.getMember(input.memberId);
    if (!member) {
      return fail('MEMBER_NOT_FOUND', '未找到指定家庭成员');
    }
    if (member.archivedAt) {
      return fail('MEMBER_ARCHIVED', '该家庭成员已归档，请先恢复后再提炼个人记录');
    }
    const thread = this.store.chat.getThread(input.threadId, input.memberId);
    if (!thread) {
      return fail('THREAD_NOT_FOUND', '当前对话不属于所选成员或已被删除，无法提炼个人记录');
    }
    if (this.activeChatStreams.has(thread.id)) {
      return fail('CHAT_STREAM_BUSY', '当前回复仍在生成中，请等回复完成后再提炼个人记录');
    }

    const rawMessages = this.store.chat
      .listMessages(thread.id)
      .filter((m) => m.status !== 'streaming' && (m.content.trim().length > 0 || m.attachments.length > 0));
    const hasUserMessage = rawMessages.some((m) => m.role === 'user');
    if (!hasUserMessage) {
      return {
        ok: true,
        data: {
          memberId: input.memberId,
          threadId: input.threadId,
          modelId: 'none',
          items: [],
          reasonIfEmpty: '当前对话还没有成员本人的情况描述，暂无需记入个人记录。',
          truncatedOlderMessages: 0
        }
      };
    }

    const configRevAtStart = this.aiConfigRevision;
    const authorized = await this.resolveAuthorizedChatModel('chat_extract', {
      consentAcceptedRecipient: input.consentAcceptedRecipient,
      consentAcceptedEndpointKey: input.consentAcceptedEndpointKey
    });
    if (this.isShutDown) {
      return fail('APP_SHUTDOWN', '应用正在关闭，无法提炼个人记录');
    }
    if (!authorized.ok) {
      return authorized;
    }

    if (configRevAtStart !== this.aiConfigRevision) {
      return fail('CHAT_NOTE_EXTRACT_ABORTED', '模型配置已切换或会话已取消，请重新提炼个人记录');
    }
    const freshMemberBeforeSend = this.store.members.getMember(input.memberId);
    if (!freshMemberBeforeSend) {
      return fail('MEMBER_NOT_FOUND', '未找到指定家庭成员');
    }
    if (freshMemberBeforeSend.archivedAt) {
      return fail('MEMBER_ARCHIVED', '该家庭成员已归档，请先恢复后再提炼个人记录');
    }
    const freshThreadBeforeSend = this.store.chat.getThread(input.threadId, input.memberId);
    if (!freshThreadBeforeSend) {
      return fail('THREAD_NOT_FOUND', '当前对话不属于所选成员或已被删除，无法提炼个人记录');
    }
    if (this.activeChatStreams.has(freshThreadBeforeSend.id)) {
      return fail('CHAT_STREAM_BUSY', '当前回复仍在生成中，请等回复完成后再提炼个人记录');
    }
    const freshRawMessages = this.store.chat
      .listMessages(freshThreadBeforeSend.id)
      .filter((m) => (m.role === 'user' ? m.status !== 'streaming' : m.status === 'completed')
        && (m.content.trim().length > 0 || m.attachments.length > 0));
    if (!freshRawMessages.some((m) => m.role === 'user')) {
      return {
        ok: true,
        data: {
          memberId: input.memberId,
          threadId: input.threadId,
          modelId: 'none',
          items: [],
          reasonIfEmpty: '当前对话还没有成员本人的情况描述，暂无需记入个人记录。',
          truncatedOlderMessages: 0
        }
      };
    }

    const existingNotes = this.store.members.listNotes(freshMemberBeforeSend.id);
    const allMembers = this.store.members.listMembers({ includeArchived: true });
    const knownNames = allMembers.flatMap((m) => [m.displayName, ...m.aliases]);
    const eligibleDocIds = this.getEligibleChatDocIds(freshMemberBeforeSend.id);
    const controller = new AbortController();
    this.activeChatNoteExtractions.set(controller, { memberId: input.memberId, threadId: input.threadId });
    try {
      const res = await extractHealthNotesFromChat({
        client: authorized.data.client,
        todayDate: formatLocalDateIso(),
        member: {
          relation: freshMemberBeforeSend.relation,
          birthYear: freshMemberBeforeSend.birthYear,
          genderContext: freshMemberBeforeSend.genderContext,
          ...(freshMemberBeforeSend.familyContextNote ? { familyContextNote: freshMemberBeforeSend.familyContextNote } : {})
        },
        messages: freshRawMessages.map((m) => {
          const citesInvalidDoc = m.role === 'assistant' && assistantMessageCitesIneligibleDoc(m.content, m.citations, eligibleDocIds);
          return {
            role: m.role,
            content: citesInvalidDoc
              ? '（此条历史回答曾引用现已失效或移出当前档案的资料，原结论已自动隔离）'
              : m.content,
            createdAt: m.createdAt,
            ...(m.attachments.length > 0 ? { attachmentCount: m.attachments.length } : {})
          };
        }),
        existingNotes: existingNotes.map((n) => ({
          kind: n.kind,
          effectiveDate: n.effectiveDate,
          content: n.content
        })),
        knownNames,
        signal: controller.signal
      });

      if (this.isShutDown || controller.signal.aborted || configRevAtStart !== this.aiConfigRevision) {
        return fail('CHAT_NOTE_EXTRACT_ABORTED', '模型配置已切换或会话已取消，请重新提炼个人记录');
      }
      const freshMember = this.store.members.getMember(input.memberId);
      if (!freshMember || freshMember.archivedAt) {
        return fail('MEMBER_ARCHIVED', '成员档案已归档，提炼结果已忽略');
      }
      if (!this.store.chat.getThread(input.threadId, input.memberId)) {
        return fail('THREAD_NOT_FOUND', '原对话已删除，提炼结果已忽略');
      }

      return {
        ok: true,
        data: {
          memberId: input.memberId,
          threadId: input.threadId,
          modelId: res.modelId,
          items: res.items,
          reasonIfEmpty: res.reasonIfEmpty,
          truncatedOlderMessages: res.truncatedOlderMessages
        }
      };
    } catch (error) {
      if (this.isShutDown || controller.signal.aborted) {
        return fail('CHAT_NOTE_EXTRACT_ABORTED', '已取消本次提炼');
      }
      if (error instanceof ModelError) {
        return fail('CHAT_NOTE_EXTRACT_FAILED', error.safeMessage, error.retryable);
      }
      return fail(
        'CHAT_NOTE_EXTRACT_FAILED',
        error instanceof Error && error.message.trim() ? error.message.trim().slice(0, 120) : '提炼个人记录失败，请稍后重试',
        true
      );
    } finally {
      this.activeChatNoteExtractions.delete(controller);
    }
  }

  private forwardSchedulerEvent(ev: SchedulerEvent): void {
    if (ev.type === 'document_updated') {
      this.onEvent?.('documentUpdated', {
        documentId: ev.documentId,
        memberId: ev.memberId,
        status: ev.status
      });
    } else if (ev.type === 'job_updated') {
      this.onEvent?.('jobUpdated', {
        kind: ev.kind,
        jobId: ev.jobId,
        targetId: ev.targetId,
        status: ev.status,
        ...(ev.errorCode ? { errorCode: ev.errorCode } : {})
      });
    } else if (ev.type === 'assessment_updated') {
      this.onEvent?.('assessmentUpdated', {
        memberId: ev.memberId,
        status: ev.status,
        ...(ev.version !== undefined ? { version: ev.version } : {}),
        ...(ev.errorCode ? { errorCode: ev.errorCode } : {})
      });
    }
  }

  shutdown(): void {
    this.isShutDown = true;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.semanticMergeAbortController?.abort();
    this.semanticMergeAbortController = null;
    for (const entry of this.pendingChatControllers) {
      entry.controller.abort();
    }
    this.pendingChatControllers.clear();
    for (const entry of this.pendingChatControllers) {
      entry.controller.abort();
    }
    this.pendingChatControllers.clear();
    for (const controller of this.activeChatStreams.values()) {
      controller.abort();
    }
    this.activeChatStreams.clear();
    for (const controller of this.activeChatNoteExtractions.keys()) {
      controller.abort();
    }
    this.activeChatNoteExtractions.clear();
    this.store.close();
  }
}
