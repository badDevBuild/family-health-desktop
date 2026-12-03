import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import {
  AI_CLI_PROVIDER_PRESETS,
  DEFAULT_RECOMMENDED_MODEL,
  findHttpProviderPreset,
  hasUrlEmbeddedCredential,
  inferProviderRecipientLabel,
  parseCliProviderFromBaseUrl,
  sanitizeEndpointUrlForDisplay,
  v4ActionUpdateInputSchema,
  v4AiSaveAndTestInputSchema,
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
  type V4ProcessAllResult,
  type V4QueueStats,
  type V4Result
} from '@contracts';
import {
  buildLabMergeCandidates,
  clearCliProbeCache,
  CliAgentModelClient,
  computeLabMergeFingerprint,
  detectInstalledClis,
  DirectHttpModelClient,
  hasPotentialSemanticMergeCandidates,
  ModelError,
  openPdfDocument,
  PersistentV4Scheduler,
  prepareDocument,
  resolveSemanticLabMerges,
  type ModelClient,
  type SchedulerEvent
} from '@engine';
import {
  createSchedulerStoreAdapter,
  importLegacyV3Database,
  openV4HealthStore,
  type MemberRecordV4,
  type V4HealthStore
} from '@storage';
import { ApiKeyVault, type SafeStorageBackend } from './ai-providers/api-key-vault.js';

const AI_SETTINGS_KEY = 'ai_connection_v4';
const CONSENT_SETTINGS_KEY = 'ai_consent_v4';
const ACTIVE_MEMBER_KEY = 'active_member_id_v4';
const DISPLAY_PREFS_KEY = 'display_preferences_v4';
const FREELIST_SCRUB_STATE_KEY = 'freelist_scrub_v1';
const DEFAULT_CONCURRENCY = 4;
const CLI_DETECT_CACHE_TTL_MS = 30_000;
const SEMANTIC_MERGE_FAILURE_COOLDOWN_MS = 5 * 60_000;
const MAX_IMPORT_FILE_BYTES = 80 * 1024 * 1024;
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
  extra?: { recipientLabel?: string; endpointUrl?: string; endpointKey?: string }
): V4Result<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable,
      ...(extra?.recipientLabel ? { recipientLabel: extra.recipientLabel } : {}),
      ...(extra?.endpointUrl ? { endpointUrl: extra.endpointUrl } : {}),
      ...(extra?.endpointKey ? { endpointKey: extra.endpointKey } : {})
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

  /** 清洗历史 ai_consent_v4 中可能携带 userinfo 或敏感 query 参数（如 ?token= / ?client_secret=）的 endpointKey，命中则直接删除旧知情同意记录 */
  private scrubLegacyConsentCredential(): StoredConsent | null {
    const consent = this.store.jobs.getSetting<StoredConsent>(CONSENT_SETTINGS_KEY);
    if (!consent) return null;
    if (typeof consent.endpointKey === 'string' && consent.endpointKey.length > 0) {
      const candidateUrl = consent.endpointKey.replace(/^v4:[^:]+:/i, '');
      const hasCreds =
        hasUrlEmbeddedCredential(candidateUrl)
        || hasUrlEmbeddedCredential(consent.endpointKey)
        || (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidateUrl) && hasUrlEmbeddedCredential(`https://${candidateUrl}`));
      if (hasCreds) {
        this.store.db.prepare('DELETE FROM app_settings WHERE key = ?').run(CONSENT_SETTINGS_KEY);
        this.markFreelistCompactPending();
        this.ensureFreelistCompacted(true);
        return null;
      }
    }
    return consent;
  }

  private scrubEmbeddedCredentialsFromStoredConfig(cfg: StoredAiConfig): StoredAiConfig {
    this.scrubLegacyConsentCredential();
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
      const res = this.store.documents.reassignDocumentMember(documentId, newMemberId, {
        ...(addReportedNameAsAlias !== undefined ? { addReportedNameAsAlias } : {})
      });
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
      this.onEvent?.('documentUpdated', {
        documentId,
        memberId: existing.memberId,
        status: 'failed'
      });
    }
    return { ok: true, data: { deleted } };
  }

  async getPagePreview(documentId: string, pageNumber = 1): Promise<V4Result<V4PagePreviewPayload>> {
    const doc = this.store.documents.getDocument(documentId);
    if (!doc) return fail('DOC_NOT_FOUND', '未找到报告记录');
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
    this.store.close();
  }
}
