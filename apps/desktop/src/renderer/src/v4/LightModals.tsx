import { useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  Cloud,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import {
  AI_CLI_PROVIDER_PRESETS,
  AI_HTTP_PROVIDER_PRESETS,
  DEFAULT_RECOMMENDED_PROVIDER_ID,
  findCliProviderPreset,
  findHttpProviderPreset,
  inferProviderRecipientLabel,
  isKnownTextOnlyModel,
  parseCliProviderFromBaseUrl,
  type AiCliProviderPreset,
  type AiHttpProtocol,
  type AiHttpProviderPreset,
  type V4AiSaveAndTestInput,
  type V4AiSettingsView,
  type V4ApiProtocol,
  type V4CliProviderId,
  type V4DetectedCliView
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { ModalShell, SmoothDisclosure } from './v4-motion.js';

export interface AiConsentModalProps {
  open: boolean;
  recipientLabel: string;
  endpointUrl?: string | null;
  endpointKey?: string | null;
  scope?: 'documents' | 'chat' | 'chat_extract';
  onCancel(): void;
  onConfirm(payload: { recipientLabel: string; endpointKey: string | null }): void;
}

/** 弹窗 1：首次外发或调用本机订阅 CLI 前的一次性知情同意（按报告整理/健康对话/状态提炼区分说明） */
export function AiConsentModal({ open, recipientLabel, endpointUrl, endpointKey, scope = 'documents', onCancel, onConfirm }: AiConsentModalProps) {
  const safeCancelRef = useRef<HTMLButtonElement | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const [frozenPrompt, setFrozenPrompt] = useState<{
    recipientLabel: string;
    endpointUrl: string | null;
    endpointKey: string | null;
    scope: 'documents' | 'chat' | 'chat_extract';
  } | null>(() => (open ? { recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null, scope } : null));

  if (open && !wasOpen) {
    setWasOpen(true);
    setFrozenPrompt({ recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null, scope });
  } else if (open && frozenPrompt && (
    frozenPrompt.recipientLabel !== recipientLabel
    || frozenPrompt.endpointUrl !== (endpointUrl ?? null)
    || frozenPrompt.endpointKey !== (endpointKey ?? null)
    || frozenPrompt.scope !== scope
  )) {
    setFrozenPrompt({ recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null, scope });
  } else if (!open && wasOpen) {
    setWasOpen(false);
  }

  const shownRecipient = open ? recipientLabel : (frozenPrompt?.recipientLabel ?? recipientLabel);
  const shownUrl = open ? (endpointUrl ?? null) : (frozenPrompt?.endpointUrl ?? null);
  const shownKey = open ? (endpointKey ?? null) : (frozenPrompt?.endpointKey ?? null);
  const shownScope = open ? scope : (frozenPrompt?.scope ?? scope);
  const isCliMode = Boolean(shownUrl && /^cli:\/\//i.test(shownUrl));

  const scopeTitle = shownScope === 'chat_extract'
    ? '确认个人记录提炼的数据发送方式'
    : shownScope === 'chat'
      ? '确认健康对话助手的数据发送方式'
      : '确认本次报告解读方式';

  const scopeLeadText = shownScope === 'chat_extract'
    ? (isCliMode
      ? '点击“知情并继续”后，本机命令行工具将读取当前脱敏对话与已有个人补充记录，提炼需要记录的个人状态：'
      : '点击“知情并继续”后，系统会将当前脱敏对话记录与已有个人补充记录发送给以下服务用于提炼个人状态：')
    : shownScope === 'chat'
      ? (isCliMode
        ? '点击“知情并继续”后，本机命令行工具将读取该成员已整理的脱敏档案、历史对话、个人记录及您发送的图片像素内容：'
        : '点击“知情并继续”后，系统会把该成员已整理的脱敏健康档案、历史对话、个人记录及您附带的图片可见像素发送给以下服务：')
      : (isCliMode
        ? '点击“知情并开始整理”后，系统将由本机已登录命令行工具及其对应订阅服务处理当前待整理的体检图片与文本，完成结构化提取与温和解读：'
        : '点击“知情并开始整理”后，系统会把当前待整理的体检图片与文本发送给以下服务进行结构化读取与温和解读：');

  const confirmLabel = shownScope === 'documents' ? '知情并开始整理' : '知情并继续';

  return (
    <ModalShell
      open={open}
      onRequestClose={onCancel}
      onExited={() => {
        if (!open) setFrozenPrompt(null);
      }}
      ariaLabel="资料解读发送授权"
      initialFocusRef={safeCancelRef}
    >
      <div className="v4-modal__header">
        <h2>{scopeTitle}</h2>
        <button type="button" className="icon-button" onClick={onCancel} aria-label="关闭">
          <X size={20} />
        </button>
      </div>
      <p style={{ margin: 0, color: 'var(--warm-700)' }}>
        {scopeLeadText}
      </p>
      <div style={{ display: 'grid', gap: 6, justifyItems: 'start' }}>
        <div className="v4-pill v4-pill--info" style={{ padding: '8px 14px', fontSize: 15 }}>
          <ShieldCheck size={18} /> 接收方：{shownRecipient}
        </div>
        {shownUrl && (
          <div style={{ fontSize: 13.5, color: 'var(--warm-600)', wordBreak: 'break-all' }}>
            {isCliMode ? `调用方式：本机订阅 CLI（${shownUrl}）` : `接口地址：${shownUrl}`}
          </div>
        )}
      </div>
      <ul style={{ margin: 0, paddingLeft: 20, color: 'var(--warm-600)', fontSize: 15, display: 'grid', gap: 6 }}>
        <li>原始报告文件、检验数据库和家庭成员档案始终保存在这台电脑本地。</li>
        <li>{shownScope === 'chat'
          ? '外发文本会自动脱敏真实姓名、身份证号、手机号与邮箱，提问图片已清除 EXIF 元数据但仍会发送画面可见像素。'
          : '发送前会自动移除真实姓名、身份证号、手机号与邮箱等个人标识后再组织分析。'}</li>
        <li>{isCliMode ? '后续若切换其他本机 CLI 工具或云端 API 接口，系统会再次请您确认。' : '之后若更换其他模型服务商或接口地址，系统会再次请您确认。'}</li>
      </ul>
      <div className="button-row" style={{ justifyContent: 'flex-end' }}>
        <button ref={safeCancelRef} type="button" className="secondary-button" onClick={onCancel}>暂不发送</button>
        <button
          type="button"
          className="primary-button"
          onClick={() => onConfirm({ recipientLabel: shownRecipient, endpointKey: shownKey })}
        >
          {confirmLabel}
        </button>
      </div>
    </ModalShell>
  );
}

export interface AiSettingsModalProps {
  open: boolean;
  initialSettings: V4AiSettingsView;
  onClose(): void;
  onUpdated(next: V4AiSettingsView): void;
  onToast?(message: string): void;
}

const DEFAULT_HTTP_PRESET: AiHttpProviderPreset =
  AI_HTTP_PROVIDER_PRESETS.find((p) => p.id === DEFAULT_RECOMMENDED_PROVIDER_ID)
  ?? AI_HTTP_PROVIDER_PRESETS[0]!;

const HTTP_PROVIDER_GROUPS: ReadonlyArray<{
  key: string;
  title: string;
  presets: readonly AiHttpProviderPreset[];
}> = [
  {
    key: 'featured',
    title: '国际主流',
    presets: AI_HTTP_PROVIDER_PRESETS.filter((p) => p.category === 'featured')
  },
  {
    key: 'china',
    title: '国内大厂',
    presets: AI_HTTP_PROVIDER_PRESETS.filter((p) => p.category === 'china')
  },
  {
    key: 'router_local',
    title: '聚合与本机',
    presets: AI_HTTP_PROVIDER_PRESETS.filter((p) => p.category === 'router' || p.category === 'local')
  }
];

const CLI_PROVIDER_GROUPS: ReadonlyArray<{
  key: string;
  title: string;
  presets: readonly AiCliProviderPreset[];
}> = [
  {
    key: 'global',
    title: '国际主流 CLI',
    presets: AI_CLI_PROVIDER_PRESETS.filter((p) => p.category === 'global')
  },
  {
    key: 'china_oss',
    title: '国内 / 开源 CLI',
    presets: AI_CLI_PROVIDER_PRESETS.filter((p) => p.category === 'china_oss')
  }
];

function canonicalEndpointKeyClient(protocol: V4ApiProtocol, rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (protocol === 'cli_agent' || /^cli:\/\//i.test(trimmed)) {
    const cliId = parseCliProviderFromBaseUrl(trimmed);
    if (cliId) return `cli_agent:cli://${cliId}`;
    const noHash = trimmed.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
    return `cli_agent:${noHash}`;
  }
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${protocol}:${parsed.origin.toLowerCase()}${pathname}${parsed.search || ''}`;
  } catch {
    const noHash = trimmed.replace(/#.*$/, '');
    const qIdx = noHash.indexOf('?');
    const pathPart = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).replace(/\/+$/, '').toLowerCase();
    const searchPart = qIdx >= 0 ? noHash.slice(qIdx) : '';
    return `${protocol}:${pathPart}${searchPart}`;
  }
}

function isLocalPrivateUrlClient(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    return (
      host === '127.0.0.1'
      || host === 'localhost'
      || host === '::1'
      || host === '[::1]'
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

function pickDefaultCliPreset(detectedClis?: readonly V4DetectedCliView[]): AiCliProviderPreset {
  const firstInstalled = detectedClis?.find((c) => c.installed);
  if (firstInstalled) {
    const matched = findCliProviderPreset(firstInstalled.id);
    if (matched) return matched;
  }
  return AI_CLI_PROVIDER_PRESETS.find((p) => p.id === 'codex') ?? AI_CLI_PROVIDER_PRESETS[0]!;
}

interface EndpointDraft {
  model: string;
  assessModel: string;
  reviewModel: string;
  concurrency: number;
  recipientLabel: string;
  apiKeyInput: string;
  clearStoredKey: boolean;
  cliExecutablePath: string;
}

/** 弹窗 2：双模式模型连接设置（按打开会话冻结初始值、同端点保留复核模型、切端点隔离密钥与复核模型草稿） */
export function AiSettingsModal({ open, initialSettings, onClose, onUpdated, onToast }: AiSettingsModalProps) {
  const [saving, setSaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  const [sessionId, setSessionId] = useState(open ? 1 : 0);
  const [frozenInitial, setFrozenInitial] = useState<V4AiSettingsView>(initialSettings);

  if (open && !wasOpen) {
    setWasOpen(true);
    setSessionId((n) => n + 1);
    setFrozenInitial(initialSettings);
  } else if (!open && wasOpen) {
    setWasOpen(false);
  }

  return (
    <ModalShell
      open={open}
      onRequestClose={onClose}
      onExited={() => {
        if (!open) setSaving(false);
      }}
      busy={saving}
      ariaLabel="模型连接设置"
      panelClassName="v4-modal--settings"
    >
      {sessionId > 0 && (
        <AiSettingsModalBody
          key={sessionId}
          initialSettings={frozenInitial}
          {...(initialSettings.detectedClis !== undefined ? { liveDetectedClis: initialSettings.detectedClis } : {})}
          saving={saving}
          onSavingChange={setSaving}
          onClose={onClose}
          onUpdated={onUpdated}
          {...(onToast ? { onToast } : {})}
        />
      )}
    </ModalShell>
  );
}

function AiSettingsModalBody({
  initialSettings,
  liveDetectedClis,
  saving,
  onSavingChange,
  onClose,
  onUpdated,
  onToast
}: {
  initialSettings: V4AiSettingsView;
  liveDetectedClis?: V4DetectedCliView[];
  saving: boolean;
  onSavingChange(saving: boolean): void;
  onClose(): void;
  onUpdated(next: V4AiSettingsView): void;
  onToast?: (message: string) => void;
}) {
  const bridge = getDesktopV4Bridge();
  const [savedSettings, setSavedSettings] = useState<V4AiSettingsView>(initialSettings);
  const initialEndpointKey = canonicalEndpointKeyClient(initialSettings.protocol, initialSettings.baseUrl);
  const [protocol, setProtocol] = useState<V4ApiProtocol>(initialSettings.protocol);
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [lastHttpEndpoint, setLastHttpEndpoint] = useState<{ protocol: AiHttpProtocol; baseUrl: string } | null>(() =>
    initialSettings.protocol !== 'cli_agent'
      ? { protocol: initialSettings.protocol, baseUrl: initialSettings.baseUrl }
      : null
  );
  const [lastCliBaseUrl, setLastCliBaseUrl] = useState<string | null>(() =>
    initialSettings.protocol === 'cli_agent' ? initialSettings.baseUrl : null
  );
  const [draftsByEndpoint, setDraftsByEndpoint] = useState<Record<string, EndpointDraft>>(() => ({
    [initialEndpointKey]: {
      model: initialSettings.model,
      assessModel: initialSettings.assessModel ?? '',
      reviewModel: initialSettings.reviewModel ?? '',
      concurrency: initialSettings.concurrency,
      recipientLabel: initialSettings.recipientLabel,
      apiKeyInput: '',
      clearStoredKey: false,
      cliExecutablePath: initialSettings.cliExecutablePath ?? ''
    }
  }));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const httpTabRef = useRef<HTMLButtonElement | null>(null);
  const cliTabRef = useRef<HTMLButtonElement | null>(null);

  const mode: 'http' | 'cli' = protocol === 'cli_agent' ? 'cli' : 'http';
  const currentEndpointKey = canonicalEndpointKeyClient(protocol, baseUrl);
  const storedEndpointKey = canonicalEndpointKeyClient(savedSettings.protocol, savedSettings.baseUrl);

  const currentDraft: EndpointDraft = draftsByEndpoint[currentEndpointKey] ?? {
    model: '',
    assessModel: '',
    reviewModel: '',
    concurrency: mode === 'cli' ? 2 : 2,
    recipientLabel: inferProviderRecipientLabel(protocol, baseUrl),
    apiKeyInput: '',
    clearStoredKey: false,
    cliExecutablePath: ''
  };

  const updateCurrentDraft = (patch: Partial<EndpointDraft>, endpointOverride?: string) => {
    const key = endpointOverride ?? currentEndpointKey;
    setDraftsByEndpoint((prev) => {
      const existing = prev[key] ?? {
        model: '',
        assessModel: '',
        reviewModel: '',
        concurrency: 2,
        recipientLabel: inferProviderRecipientLabel(protocol, baseUrl),
        apiKeyInput: '',
        clearStoredKey: false,
        cliExecutablePath: ''
      };
      return {
        ...prev,
        [key]: { ...existing, ...patch }
      };
    });
  };

  const effectiveDetectedClis =
    liveDetectedClis !== initialSettings.detectedClis
      ? (liveDetectedClis ?? savedSettings.detectedClis)
      : (savedSettings.detectedClis ?? liveDetectedClis);

  const switchEndpoint = (
    nextProtocol: V4ApiProtocol,
    nextUrl: string,
    presetDefaults?: Partial<EndpointDraft>
  ) => {
    const nextKey = canonicalEndpointKeyClient(nextProtocol, nextUrl);
    setProtocol(nextProtocol);
    setBaseUrl(nextUrl);
    if (nextProtocol === 'cli_agent') {
      setLastCliBaseUrl(nextUrl);
    } else {
      setLastHttpEndpoint({ protocol: nextProtocol, baseUrl: nextUrl });
    }
    setDraftsByEndpoint((prev) => {
      // 已有草稿时完整保留用户编辑内容（含清空后的 "" 跟随默认模型与自定义路径/并发），仅首次进入该端点时填入预设默认值
      if (prev[nextKey]) return prev;
      return {
        ...prev,
        [nextKey]: {
          model: presetDefaults?.model ?? '',
          assessModel: presetDefaults?.assessModel ?? '',
          reviewModel: presetDefaults?.reviewModel ?? '',
          concurrency: presetDefaults?.concurrency ?? 2,
          recipientLabel: presetDefaults?.recipientLabel ?? inferProviderRecipientLabel(nextProtocol, nextUrl),
          apiKeyInput: presetDefaults?.apiKeyInput ?? '',
          clearStoredKey: false,
          cliExecutablePath: presetDefaults?.cliExecutablePath ?? ''
        }
      };
    });
  };

  const switchMode = (nextMode: 'http' | 'cli') => {
    if (nextMode === mode) return;
    setFeedback(null);
    if (nextMode === 'http') {
      if (lastHttpEndpoint) {
        switchEndpoint(lastHttpEndpoint.protocol, lastHttpEndpoint.baseUrl);
      } else {
        switchEndpoint(DEFAULT_HTTP_PRESET.protocol, DEFAULT_HTTP_PRESET.baseUrl, {
          model: DEFAULT_HTTP_PRESET.defaultModel,
          concurrency: DEFAULT_HTTP_PRESET.defaultConcurrency,
          recipientLabel: DEFAULT_HTTP_PRESET.recipientLabel
        });
      }
      return;
    }

    if (lastCliBaseUrl) {
      switchEndpoint('cli_agent', lastCliBaseUrl);
    } else {
      const targetCli = pickDefaultCliPreset(effectiveDetectedClis);
      switchEndpoint('cli_agent', targetCli.baseUrl, {
        model: targetCli.defaultModel,
        concurrency: targetCli.defaultConcurrency,
        recipientLabel: targetCli.recipientLabel
      });
    }
  };

  const sameStoredEndpoint = currentEndpointKey === storedEndpointKey;
  const endpointHasStoredKey = mode === 'http' && sameStoredEndpoint && savedSettings.hasStoredApiKey;

  const matchedHttpPreset = mode === 'http' ? findHttpProviderPreset(protocol, baseUrl) : null;
  const isLocalUrl = mode === 'http' && isLocalPrivateUrlClient(baseUrl);
  const apiKeyOptional = matchedHttpPreset?.requiresApiKey === false || isLocalUrl;
  const showTextOnlyWarning = mode === 'http' && isKnownTextOnlyModel(currentDraft.model);

  const detectedCliMap = new Map<V4CliProviderId, V4DetectedCliView>(
    (effectiveDetectedClis ?? []).map((item) => [item.id, item])
  );
  const selectedCliPreset = mode === 'cli' ? findCliProviderPreset(baseUrl) : null;
  const selectedCliDetected = selectedCliPreset ? detectedCliMap.get(selectedCliPreset.id) : undefined;
  const showCliSetupHint = Boolean(
    selectedCliPreset && (!selectedCliDetected?.installed || Boolean(selectedCliDetected?.diagnostic))
  );

  const submit = async (runTest: boolean) => {
    if (saving) return;
    onSavingChange(true);
    setFeedback(null);
    try {
      const isCli = protocol === 'cli_agent';
      const maxConc = isCli ? 4 : 8;
      const clampedConc = Math.max(1, Math.min(maxConc, Math.round(currentDraft.concurrency) || 1));
      const trimmedApiKey = currentDraft.apiKeyInput.trim();
      const payload: V4AiSaveAndTestInput = {
        protocol,
        baseUrl: baseUrl.trim(),
        model: currentDraft.model.trim(),
        assessModel: currentDraft.assessModel.trim() || null,
        reviewModel: currentDraft.reviewModel.trim() || null,
        concurrency: clampedConc,
        recipientLabel: currentDraft.recipientLabel.trim() || inferProviderRecipientLabel(protocol, baseUrl),
        ...(!isCli && trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
        ...(!isCli && currentDraft.clearStoredKey && !trimmedApiKey ? { clearStoredKey: true } : {}),
        ...(isCli ? { cliExecutablePath: currentDraft.cliExecutablePath.trim() || null } : {}),
        runConnectionTest: runTest
      };
      const res = await bridge.saveAndTestAiSettings(payload);
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error.message });
        return;
      }
      setSavedSettings((prev) => {
        const mergedClis = res.data.detectedClis ?? liveDetectedClis ?? prev.detectedClis;
        return {
          ...res.data,
          ...(mergedClis !== undefined ? { detectedClis: mergedClis } : {})
        };
      });
      onUpdated(res.data);
      updateCurrentDraft({ apiKeyInput: '', clearStoredKey: false });
      const okMsg = runTest
        ? `连接测试通过（延迟 ${res.data.lastTestLatencyMs ?? 0} ms），设置已保存`
        : '模型设置已保存';
      setFeedback({ ok: true, text: okMsg });
      onToast?.(okMsg);
    } finally {
      onSavingChange(false);
    }
  };

  return (
    <>
      <div className="v4-modal__header v4-modal__header--sticky">
        <h2>模型服务与隐私设置</h2>
        <button type="button" className="icon-button" disabled={saving} onClick={onClose} aria-label="关闭设置">
          <X size={20} />
        </button>
      </div>

      <div className="v4-modal__scroll-body">
        <div
          className="v4-ai-mode-tabs"
          role="tablist"
          aria-label="模型连接方式"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const nextMode = mode === 'http' ? 'cli' : 'http';
              switchMode(nextMode);
              (nextMode === 'http' ? httpTabRef : cliTabRef).current?.focus();
            }
          }}
        >
          <button
            ref={httpTabRef}
            id="v4-ai-tab-http"
            type="button"
            role="tab"
            aria-selected={mode === 'http'}
            aria-controls="v4-ai-panel-http"
            tabIndex={mode === 'http' ? 0 : -1}
            className={`v4-ai-mode-tab ${mode === 'http' ? 'is-active' : ''}`}
            onClick={() => switchMode('http')}
          >
            <Cloud size={17} />
            云端 / 本地 API
          </button>
          <button
            ref={cliTabRef}
            id="v4-ai-tab-cli"
            type="button"
            role="tab"
            aria-selected={mode === 'cli'}
            aria-controls="v4-ai-panel-cli"
            tabIndex={mode === 'cli' ? 0 : -1}
            className={`v4-ai-mode-tab ${mode === 'cli' ? 'is-active' : ''}`}
            onClick={() => switchMode('cli')}
          >
            <Terminal size={17} />
            本机订阅 CLI
          </button>
        </div>

        {mode === 'http' ? (
          <div
            id="v4-ai-panel-http"
            role="tabpanel"
            aria-labelledby="v4-ai-tab-http"
            className="v4-ai-panel"
          >
            <div className="v4-ai-provider-groups">
              <div className="v4-ai-section-hint">
                点击快速切换模型服务商，不同接口的密钥与复核模型草稿互相隔离。
              </div>
              {HTTP_PROVIDER_GROUPS.map((group) => (
                <div key={group.key} className="v4-ai-provider-group">
                  <div className="v4-ai-group-title">{group.title}</div>
                  <div className="v4-ai-provider-chips">
                    {group.presets.map((p) => {
                      const isMatched =
                        (protocol === p.protocol && baseUrl.trim().replace(/\/+$/, '') === p.baseUrl.replace(/\/+$/, ''))
                        || matchedHttpPreset?.id === p.id;
                      const isRecommended = p.id === DEFAULT_RECOMMENDED_PROVIDER_ID;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={`v4-filter-chip v4-ai-provider-chip ${isMatched ? 'is-active' : ''}`}
                          aria-pressed={isMatched}
                          onClick={() => {
                            const targetKey = canonicalEndpointKeyClient(p.protocol, p.baseUrl);
                            if (targetKey === currentEndpointKey) return;
                            switchEndpoint(p.protocol, p.baseUrl, {
                              model: p.defaultModel,
                              concurrency: p.defaultConcurrency,
                              recipientLabel: p.recipientLabel
                            });
                          }}
                        >
                          <span>{p.label}</span>
                          {isRecommended && <span className="v4-ai-inline-badge v4-ai-inline-badge--rec">推荐</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              {matchedHttpPreset && (
                <p className="v4-ai-provider-summary">{matchedHttpPreset.summary}</p>
              )}
            </div>

            <div className="v4-field">
              <label htmlFor="v4-ai-model">读图与提取主模型</label>
              <input
                id="v4-ai-model"
                value={currentDraft.model}
                onChange={(e) => updateCurrentDraft({ model: e.target.value })}
                placeholder="输入任意模型 ID，或点选下方推荐模型"
              />
              {matchedHttpPreset && matchedHttpPreset.models.length > 0 && (
                <div className="v4-ai-model-chips" aria-label="推荐模型快选">
                  {matchedHttpPreset.models.map((m) => {
                    const isSelected = currentDraft.model.trim() === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={`v4-model-chip ${isSelected ? 'is-active' : ''}`}
                        aria-pressed={isSelected}
                        title={m.tagline}
                        onClick={() => updateCurrentDraft({ model: m.id })}
                      >
                        <span className="v4-model-chip__head">
                          <strong>{m.label}</strong>
                          {m.recommended && (
                            <span className="v4-ai-inline-badge v4-ai-inline-badge--rec">推荐</span>
                          )}
                          {!m.vision && (
                            <span className="v4-ai-inline-badge v4-ai-inline-badge--text">纯文本</span>
                          )}
                        </span>
                        <span className="v4-model-chip__tag">{m.tagline}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {showTextOnlyWarning && (
                <div className="v4-ai-warning-box" role="status">
                  <AlertTriangle size={18} className="v4-ai-warning-box__icon" />
                  <p>
                    当前模型（<strong>{currentDraft.model.trim()}</strong>）属于纯文本模型，无法直接读取体检图片或扫描件。建议主模型改用上方支持读图的推荐视觉模型，并将此纯文本模型填入下方「高级接口参数」里的「综合分析模型」。
                  </p>
                </div>
              )}
            </div>

            <div className="v4-field">
              <div className="v4-ai-key-header">
                <label htmlFor="v4-ai-key">
                  API Key（
                  {endpointHasStoredKey
                    ? (currentDraft.clearStoredKey ? '保存后将清除已保存密钥' : '本机已加密保存，留空不修改')
                    : (apiKeyOptional ? '本机或局域网服务无需填写，可留空' : '若为新接口请填入对应密钥，本地网关可留空')}
                  ）
                </label>
                {endpointHasStoredKey && (
                  <button
                    type="button"
                    className="v4-ai-clear-btn"
                    onClick={() =>
                      updateCurrentDraft(
                        currentDraft.clearStoredKey
                          ? { clearStoredKey: false }
                          : { clearStoredKey: true, apiKeyInput: '' }
                      )}
                  >
                    {currentDraft.clearStoredKey ? '撤销清除' : '清除已保存密钥'}
                  </button>
                )}
              </div>
              <input
                id="v4-ai-key"
                type="password"
                value={currentDraft.apiKeyInput}
                onChange={(e) => updateCurrentDraft({ apiKeyInput: e.target.value, clearStoredKey: false })}
                placeholder={
                  endpointHasStoredKey && !currentDraft.clearStoredKey
                    ? '已安全保存，输入新密钥即可替换'
                    : (matchedHttpPreset?.apiKeyPlaceholder ?? (apiKeyOptional ? '本地服务无需填写密钥' : '输入 API Key'))
                }
              />
            </div>

            <div>
              <button
                type="button"
                className="text-button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <ChevronDown size={16} className={`v4-chevron ${advancedOpen ? 'is-rotated' : ''}`} />
                高级接口参数（协议、地址、独立复核模型、并发数）
              </button>
              <SmoothDisclosure open={advancedOpen}>
                <div className="v4-ai-advanced-grid">
                  <div className="v4-field">
                    <label htmlFor="v4-ai-protocol">接口协议</label>
                    <select
                      id="v4-ai-protocol"
                      value={protocol}
                      onChange={(e) => switchEndpoint(e.target.value as V4ApiProtocol, baseUrl)}
                    >
                      <option value="openai_compatible">OpenAI 兼容接口（国内主流 / Ollama / 聚合代理）</option>
                      <option value="openai_responses">OpenAI Responses</option>
                      <option value="gemini">Google Gemini 原生协议</option>
                      <option value="anthropic">Anthropic Claude 原生协议</option>
                    </select>
                  </div>

                  <div className="v4-field">
                    <label htmlFor="v4-ai-url">接口地址（Base URL）</label>
                    <input
                      id="v4-ai-url"
                      value={baseUrl}
                      onChange={(e) => switchEndpoint(protocol, e.target.value)}
                    />
                  </div>

                  <div className="v4-ai-two-col-fields">
                    <div className="v4-field">
                      <label htmlFor="v4-ai-assess-model">综合分析模型（可选）</label>
                      <input
                        id="v4-ai-assess-model"
                        value={currentDraft.assessModel}
                        onChange={(e) => updateCurrentDraft({ assessModel: e.target.value })}
                        placeholder="留空沿用主模型"
                      />
                    </div>
                    <div className="v4-field">
                      <label htmlFor="v4-ai-review-model">独立复核模型（可选）</label>
                      <input
                        id="v4-ai-review-model"
                        value={currentDraft.reviewModel}
                        onChange={(e) => updateCurrentDraft({ reviewModel: e.target.value })}
                        placeholder="留空不单独指定"
                      />
                    </div>
                  </div>

                  <div className="v4-field" style={{ maxWidth: 180 }}>
                    <label htmlFor="v4-ai-conc">并发数（1–8）</label>
                    <input
                      id="v4-ai-conc"
                      type="number"
                      min={1}
                      max={8}
                      value={currentDraft.concurrency}
                      onChange={(e) => updateCurrentDraft({ concurrency: Math.max(1, Math.min(8, Number(e.target.value) || 1)) })}
                    />
                  </div>
                </div>
              </SmoothDisclosure>
            </div>
          </div>
        ) : (
          <div
            id="v4-ai-panel-cli"
            role="tabpanel"
            aria-labelledby="v4-ai-tab-cli"
            className="v4-ai-panel"
          >
            <p className="v4-ai-cli-intro">
              直接调用本机已登录命令行工具并复用已有订阅额度，无需填写 API Key。
            </p>

            <div className="v4-ai-provider-groups">
              {CLI_PROVIDER_GROUPS.map((group) => (
                <div key={group.key} className="v4-ai-provider-group">
                  <div className="v4-ai-group-title">{group.title}</div>
                  <div className="v4-cli-grid">
                    {group.presets.map((cli) => {
                      const isSelected = selectedCliPreset?.id === cli.id;
                      const detected = detectedCliMap.get(cli.id);
                      const isInstalled = Boolean(detected?.installed);
                      return (
                        <button
                          key={cli.id}
                          type="button"
                          className={`v4-cli-card ${isSelected ? 'is-active' : ''}`}
                          aria-pressed={isSelected}
                          onClick={() => {
                            if (selectedCliPreset?.id === cli.id) return;
                            switchEndpoint('cli_agent', cli.baseUrl, {
                              model: cli.defaultModel,
                              concurrency: cli.defaultConcurrency,
                              recipientLabel: cli.recipientLabel
                            });
                          }}
                        >
                          <div className="v4-cli-card__head">
                            <strong className="v4-cli-card__name">{cli.label}</strong>
                            <span
                              className={`v4-pill ${isInstalled ? 'v4-pill--normal' : 'v4-pill--neutral'} v4-cli-card__status`}
                            >
                              {isInstalled
                                ? (detected?.version ? `已安装 ${detected.version}` : '已安装')
                                : '未检测到'}
                            </span>
                          </div>
                          <span className="v4-cli-card__summary">{cli.summary}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            {selectedCliPreset && showCliSetupHint && (
              <div className="v4-ai-warning-box" role="status">
                <AlertTriangle size={18} className="v4-ai-warning-box__icon" />
                <div className="v4-cli-hint-content">
                  {selectedCliDetected?.diagnostic ? (
                    <p><strong>环境诊断：</strong>{selectedCliDetected.diagnostic}</p>
                  ) : (
                    <p>当前未在系统 PATH 中检测到 <strong>{selectedCliPreset.label}</strong>（命令 <code>{selectedCliPreset.commandName}</code>），可在安装登录后使用，或在下方高级参数填写自定义路径。</p>
                  )}
                  <p>安装指引：<code>{selectedCliPreset.installHint}</code></p>
                  <p>登录指引：{selectedCliPreset.loginHint}</p>
                </div>
              </div>
            )}

            {selectedCliPreset && !showCliSetupHint && (
              <div className="v4-cli-ready-note">
                <span>已就绪：使用本机 <code>{selectedCliPreset.commandName}</code></span>
                <span>{selectedCliPreset.loginHint}</span>
              </div>
            )}

            <div className="v4-field">
              <label htmlFor="v4-ai-model">指定模型（可选）</label>
              <input
                id="v4-ai-model"
                value={currentDraft.model}
                onChange={(e) => updateCurrentDraft({ model: e.target.value })}
                placeholder="留空则跟随本机 CLI 默认配置"
              />
              {selectedCliPreset && (
                <div className="v4-ai-model-chips" aria-label="CLI 推荐模型快选">
                  {!selectedCliPreset.suggestedModels.some((m) => m.id === '') && (
                    <button
                      type="button"
                      className={`v4-model-chip ${currentDraft.model.trim() === '' ? 'is-active' : ''}`}
                      aria-pressed={currentDraft.model.trim() === ''}
                      onClick={() => updateCurrentDraft({ model: '' })}
                    >
                      <span className="v4-model-chip__head">
                        <strong>跟随默认</strong>
                      </span>
                      <span className="v4-model-chip__tag">清空指定模型，使用 CLI 默认配置</span>
                    </button>
                  )}
                  {selectedCliPreset.suggestedModels.map((m) => {
                    const isSelected = currentDraft.model.trim() === m.id;
                    return (
                      <button
                        key={m.id || '__default__'}
                        type="button"
                        className={`v4-model-chip ${isSelected ? 'is-active' : ''}`}
                        aria-pressed={isSelected}
                        title={m.tagline}
                        onClick={() => updateCurrentDraft({ model: m.id })}
                      >
                        <span className="v4-model-chip__head">
                          <strong>{m.id === '' ? '跟随默认' : m.label}</strong>
                          {m.recommended && (
                            <span className="v4-ai-inline-badge v4-ai-inline-badge--rec">推荐</span>
                          )}
                        </span>
                        <span className="v4-model-chip__tag">{m.tagline}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div>
              <button
                type="button"
                className="text-button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <ChevronDown size={16} className={`v4-chevron ${advancedOpen ? 'is-rotated' : ''}`} />
                高级 CLI 参数（自定义路径、独立复核模型、并发数）
              </button>
              <SmoothDisclosure open={advancedOpen}>
                <div className="v4-ai-advanced-grid">
                  <div className="v4-field">
                    <label htmlFor="v4-ai-cli-path">自定义可执行文件路径（可选）</label>
                    <input
                      id="v4-ai-cli-path"
                      value={currentDraft.cliExecutablePath}
                      onChange={(e) => updateCurrentDraft({ cliExecutablePath: e.target.value })}
                      placeholder={`留空自动从系统 PATH 查找 ${selectedCliPreset?.commandName ?? 'CLI'}`}
                    />
                  </div>

                  <div className="v4-ai-two-col-fields">
                    <div className="v4-field">
                      <label htmlFor="v4-ai-assess-model">综合分析模型（可选）</label>
                      <input
                        id="v4-ai-assess-model"
                        value={currentDraft.assessModel}
                        onChange={(e) => updateCurrentDraft({ assessModel: e.target.value })}
                        placeholder="留空沿用主模型或默认配置"
                      />
                    </div>
                    <div className="v4-field">
                      <label htmlFor="v4-ai-review-model">独立复核模型（可选）</label>
                      <input
                        id="v4-ai-review-model"
                        value={currentDraft.reviewModel}
                        onChange={(e) => updateCurrentDraft({ reviewModel: e.target.value })}
                        placeholder="留空不单独指定"
                      />
                    </div>
                  </div>

                  <div className="v4-field" style={{ maxWidth: 180 }}>
                    <label htmlFor="v4-ai-conc">并发数（1–4）</label>
                    <input
                      id="v4-ai-conc"
                      type="number"
                      min={1}
                      max={4}
                      value={Math.min(4, currentDraft.concurrency)}
                      onChange={(e) => updateCurrentDraft({ concurrency: Math.max(1, Math.min(4, Number(e.target.value) || 1)) })}
                    />
                  </div>
                </div>
              </SmoothDisclosure>
            </div>
          </div>
        )}
      </div>

      <div className="v4-modal__footer">
        {feedback && (
          <div className={`v4-pill ${feedback.ok ? 'v4-pill--normal' : 'v4-pill--urgent'}`} style={{ padding: '8px 12px', justifySelf: 'start' }}>
            {feedback.text}
          </div>
        )}

        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="secondary-button" disabled={saving} onClick={() => void submit(false)}>
            仅保存
          </button>
          <button type="button" className="primary-button" disabled={saving} onClick={() => void submit(true)}>
            {saving && <RefreshCw size={16} className="v4-spin" />}
            {saving ? '测试中…' : '保存并测试连接'}
          </button>
        </div>
      </div>
    </>
  );
}

export interface ConfirmDeleteModalProps {
  target: { title: string; description: string } | null;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
}

/** 弹窗 3：不可逆删除确认（默认聚焦安全的“保留原件”，退场完毕后才清理内容） */
export function ConfirmDeleteModal({ target, busy, onCancel, onConfirm }: ConfirmDeleteModalProps) {
  const safeCancelRef = useRef<HTMLButtonElement | null>(null);
  const [cachedTarget, setCachedTarget] = useState(target);
  if (target && target !== cachedTarget) {
    setCachedTarget(target);
  }
  const active = target ?? cachedTarget;

  return (
    <ModalShell
      open={Boolean(target)}
      onRequestClose={onCancel}
      onExited={() => setCachedTarget(null)}
      busy={Boolean(busy)}
      ariaLabel="确认删除"
      initialFocusRef={safeCancelRef}
    >
      {active && (
        <>
          <div className="v4-modal__header">
            <h2>{active.title}</h2>
            <button type="button" className="icon-button" disabled={busy} onClick={onCancel} aria-label="取消删除">
              <X size={20} />
            </button>
          </div>
          <p style={{ margin: 0, color: 'var(--warm-700)' }}>{active.description}</p>
          <div className="button-row" style={{ justifyContent: 'flex-end' }}>
            <button ref={safeCancelRef} type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
              保留原件
            </button>
            <button type="button" className="primary-button danger-button" disabled={busy} onClick={onConfirm}>
              <Trash2 size={18} /> {busy ? '正在删除…' : '确认永久删除'}
            </button>
          </div>
        </>
      )}
    </ModalShell>
  );
}
