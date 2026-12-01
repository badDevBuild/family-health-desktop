import React, { useEffect, useId, useMemo, useState } from 'react';
import type { AccountState } from '@contracts';
import {
  AI_API_PRESETS,
  CLAUDE_CODE_MODEL_OPTIONS,
  GEMINI_CLI_MODEL_OPTIONS,
  apiContextWindowTokensSchema,
  resolveAiDataRecipient,
  resolveDefaultApiBaseUrl,
  resolveEffectiveCliProvider,
  resolveEffectiveConnectionMode,
  resolveEffectiveModelId,
  resolveVaultProviderKey,
  updateAiConnectionInputSchema,
  type AiApiProvider,
  type AiCliProvider,
  type AiConnectionMode,
  type AiConnectionReasoningEffort,
  type AiConnectionTestResult,
  type CliProviderStatus,
  type ExtendedAiPreferences,
  type UpdateAiConnectionInput
} from '../../../../../../packages/contracts/src/ai-connection.js';
import { aiRecipientTransmissionNotice, aiServiceShortLabel } from '../ai-recipient.js';

export interface CliModelOptionItem {
  id: string;
  displayName: string;
  description?: string | undefined;
  defaultReasoningEffort?: AiConnectionReasoningEffort | undefined;
}

export interface AiSettingsModalProps {
  open: boolean;
  initialPreferences: ExtendedAiPreferences;
  accountState?: AccountState | null | undefined;
  cliStatuses?: readonly CliProviderStatus[] | undefined;
  /** 可选传入主进程返回的动态订阅模型列表 */
  availableCliModels?: readonly CliModelOptionItem[] | undefined;
  /** 标记本机密钥库是否已保存对应槽位的 API Key */
  hasSavedApiKey?: boolean | ((providerKey: string) => boolean) | undefined;
  onClose: () => void;
  onSave: (input: UpdateAiConnectionInput) => Promise<void> | void;
  onClearApiKey?: ((providerKey: string, preferences: ExtendedAiPreferences) => Promise<void> | void) | undefined;
  onTestConnection?:
    | ((preferences: ExtendedAiPreferences, transientApiKey?: string) => Promise<AiConnectionTestResult>)
    | undefined;
  onStartCliLogin?: ((preferences: ExtendedAiPreferences) => Promise<void> | void) | undefined;
  onRefreshCliStatuses?: (() => Promise<void> | void) | undefined;
}

interface CliChannelMeta {
  provider: AiCliProvider;
  title: string;
  subtitle: string;
  executableName: string;
  installGuide: string;
  fallbackModels: readonly CliModelOptionItem[];
}

const CLI_CHANNEL_METAS: readonly CliChannelMeta[] = [
  {
    provider: 'codex',
    title: 'ChatGPT 会员订阅（Codex CLI）',
    subtitle: '适合已开通 ChatGPT Plus / Pro 并在电脑登录 Codex 的用户',
    executableName: 'codex',
    installGuide: '如需使用此方式，可在终端安装官方 @openai/codex 并完成浏览器登录；若不想折腾命令行，推荐直接使用上方「方式一：直接填写 API 接口」。',
    fallbackModels: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4（推荐）', description: '多模态原件直读与全科综合解读均衡模型', defaultReasoningEffort: 'high' },
      { id: 'gpt-4.1', displayName: 'GPT-4.1', description: '稳健多模态识别与健康汇总模型', defaultReasoningEffort: 'medium' }
    ]
  },
  {
    provider: 'claude_code',
    title: 'Claude 会员订阅（Claude Code）',
    subtitle: '适合已订阅 Claude Pro / Max 并登录 claude 命令工具的用户',
    executableName: 'claude',
    installGuide: '安装 Anthropic 官方 Claude Code（claude）并运行 claude login 登录后，点击「重新检测本机工具」即可启用。',
    fallbackModels: CLAUDE_CODE_MODEL_OPTIONS
  },
  {
    provider: 'gemini_cli',
    title: 'Google Gemini 订阅（Gemini CLI）',
    subtitle: '适合已在本机安装并登录官方 gemini 命令行工具的用户',
    executableName: 'gemini',
    installGuide: '安装 Google 官方 @google/gemini-cli 并完成账号授权后，点击「重新检测本机工具」即可使用。',
    fallbackModels: GEMINI_CLI_MODEL_OPTIONS
  },
  {
    provider: 'antigravity',
    title: 'Google Antigravity 订阅（agy CLI）',
    subtitle: '适合已安装 Antigravity 并完成本机账号登录的用户',
    executableName: 'agy',
    installGuide: '安装 Antigravity 桌面端及 agy 命令行工具并登录后，即可在此直接选用。',
    fallbackModels: [
      { id: 'gemini-3.8-flash-high', displayName: 'Gemini 3.8 Flash High（推荐）', description: '多页体检扫描件识别快、准确度高', defaultReasoningEffort: 'high' },
      { id: 'gemini-4-argon-medium', displayName: 'Gemini 4 Argon', description: '跨期多器官综合分析稳健', defaultReasoningEffort: 'medium' }
    ]
  }
];

const REASONING_OPTIONS: readonly { value: AiConnectionReasoningEffort; label: string; hint: string }[] = [
  { value: 'low', label: '轻快响应', hint: '速度快，适合常规单张化验单' },
  { value: 'medium', label: '均衡模式', hint: '兼顾速度与跨项核对' },
  { value: 'high', label: '细致研读（推荐）', hint: '更仔细核对多页指标与趋势变化' }
];

/** 温暖家庭医生视觉色板（对齐 DESIGN-SYSTEM 浅色绿调规范，不依赖外部样式构建） */
const PALETTE = {
  overlay: 'rgba(24, 36, 30, 0.42)',
  surface: '#FFFFFF',
  surfaceSoft: '#F7FAF8',
  surfaceWarm: '#FAF9F5',
  primary: '#2F855A',
  primaryHover: '#276F4B',
  primaryTint: '#ECF7F1',
  primaryBorder: '#9AE6B4',
  border: '#DCE5DF',
  borderStrong: '#B8C9BE',
  textMain: '#1E2B24',
  textSecondary: '#4A5B52',
  textMuted: '#6B7C73',
  amberBg: '#FEF7EC',
  amberBorder: '#F4CFA0',
  amberText: '#8C5311',
  successBg: '#ECF7F1',
  successBorder: '#9AE6B4',
  successText: '#1F6340'
} as const;

function inferInitialPresetId(prefs: ExtendedAiPreferences): string {
  if (prefs.apiPresetId && AI_API_PRESETS.some((item) => item.id === prefs.apiPresetId)) {
    return prefs.apiPresetId;
  }
  const baseUrl = prefs.apiBaseUrl?.trim().toLowerCase() ?? '';
  if (baseUrl) {
    const byUrl = AI_API_PRESETS.find(
      (item) => item.defaultBaseUrl && baseUrl.startsWith(item.defaultBaseUrl.toLowerCase())
    );
    if (byUrl) return byUrl.id;
  }
  switch (prefs.apiProvider) {
    case 'gemini':
      return 'gemini';
    case 'anthropic':
      return 'anthropic';
    case 'openai_compatible':
      return baseUrl ? 'custom_openai' : 'bailian';
    case 'openai':
    default:
      return 'openai';
  }
}

export function AiSettingsModal(props: AiSettingsModalProps): React.ReactElement | null {
  if (!props.open) return null;
  return <AiSettingsModalDialog key={JSON.stringify(props.initialPreferences)} {...props} />;
}

function AiSettingsModalDialog({
  initialPreferences,
  accountState,
  cliStatuses,
  availableCliModels,
  hasSavedApiKey,
  onClose,
  onSave,
  onClearApiKey,
  onTestConnection,
  onStartCliLogin,
  onRefreshCliStatuses
}: AiSettingsModalProps): React.ReactElement {
  const headingId = useId();
  const apiKeyInputId = useId();
  const apiBaseUrlInputId = useId();
  const apiModelInputId = useId();
  const apiContextWindowInputId = useId();
  const extractionModelInputId = useId();
  const cliModelInputId = useId();

  // 双轨连接模式与表单草稿状态（每次打开或外部偏好切换时由父级按 key 重挂载全新初始化）
  const [mode, setMode] = useState<AiConnectionMode>(() => resolveEffectiveConnectionMode(initialPreferences));
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() => inferInitialPresetId(initialPreferences));
  const [apiProvider, setApiProvider] = useState<AiApiProvider>(() => initialPreferences.apiProvider ?? 'openai');
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(() => {
    const presetId = inferInitialPresetId(initialPreferences);
    return (
      initialPreferences.apiBaseUrl?.trim() ||
      resolveDefaultApiBaseUrl(initialPreferences.apiProvider ?? 'openai', presetId)
    );
  });
  const [apiModel, setApiModel] = useState<string>(() => {
    if (resolveEffectiveConnectionMode(initialPreferences) === 'direct_api') {
      return resolveEffectiveModelId(initialPreferences);
    }
    const preset = AI_API_PRESETS.find((item) => item.id === inferInitialPresetId(initialPreferences));
    return preset?.recommendedModels[0]?.id ?? 'gpt-4.1';
  });
  const [extractionModel, setExtractionModel] = useState<string>(() => initialPreferences.extractionModel ?? '');
  const [apiContextWindow, setApiContextWindow] = useState(() => initialPreferences.apiContextWindowTokens?.toString() ?? '');
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [clearedSlotKeys, setClearedSlotKeys] = useState<Record<string, boolean>>({});
  const [showAdvancedApi, setShowAdvancedApi] = useState<boolean>(
    () => Boolean(initialPreferences.extractionModel || initialPreferences.apiContextWindowTokens)
      || inferInitialPresetId(initialPreferences) === 'custom_openai'
  );

  // CLI 订阅轨道状态
  const [cliProvider, setCliProvider] = useState<AiCliProvider>(() =>
    resolveEffectiveCliProvider(initialPreferences)
  );
  const [cliModel, setCliModel] = useState<string>(() => {
    if (resolveEffectiveConnectionMode(initialPreferences) === 'cli_subscription') {
      return resolveEffectiveModelId(initialPreferences);
    }
    return (
      CLI_CHANNEL_METAS.find((c) => c.provider === resolveEffectiveCliProvider(initialPreferences))
        ?.fallbackModels[0]?.id ?? 'gpt-5.4'
    );
  });

  // 公共推理与联网设置
  const [reasoningEffort, setReasoningEffort] = useState<AiConnectionReasoningEffort>(
    () => initialPreferences.reasoningEffort ?? 'high'
  );
  const [webSearchEnabled, setWebSearchEnabled] = useState<boolean>(
    () => initialPreferences.webSearchEnabled === true
  );

  // 反馈与异步交互状态
  const [validationNotice, setValidationNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiConnectionTestResult | null>(null);
  const [isTesting, setIsTesting] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isRefreshingCli, setIsRefreshingCli] = useState<boolean>(false);

  // 支持按 Escape 温和关闭弹窗
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const activePreset = useMemo(
    () => AI_API_PRESETS.find((item) => item.id === selectedPresetId) ?? AI_API_PRESETS[0]!,
    [selectedPresetId]
  );

  const currentVaultKey = useMemo(
    () =>
      resolveVaultProviderKey({
        apiProvider,
        apiPresetId: selectedPresetId,
        apiBaseUrl
      }),
    [apiProvider, selectedPresetId, apiBaseUrl]
  );

  const slotHasStoredKey = useMemo(() => {
    if (clearedSlotKeys[currentVaultKey]) return false;
    if (typeof hasSavedApiKey === 'function') return hasSavedApiKey(currentVaultKey);
    if (typeof hasSavedApiKey === 'boolean') {
      const initialKey = resolveVaultProviderKey(initialPreferences);
      return currentVaultKey === initialKey ? hasSavedApiKey : false;
    }
    const initialKey = resolveVaultProviderKey(initialPreferences);
    return currentVaultKey === initialKey && initialPreferences.hasApiKey === true;
  }, [clearedSlotKeys, currentVaultKey, hasSavedApiKey, initialPreferences]);

  // 组装实时偏好草稿（不含任何明文 apiKey）
  const draftPreferences = useMemo<ExtendedAiPreferences>(() => {
    const trimmedExtraction = extractionModel.trim();
    if (mode === 'direct_api') {
      const trimmedModel = apiModel.trim() || 'gpt-4.1';
      const trimmedUrl = apiBaseUrl.trim();
      const contextWindow = apiContextWindowTokensSchema.safeParse(Number(apiContextWindow.trim()));
      return {
        connectionMode: 'direct_api',
        apiProvider,
        apiPresetId: selectedPresetId,
        ...(trimmedUrl ? { apiBaseUrl: trimmedUrl } : {}),
        ...(contextWindow.success ? { apiContextWindowTokens: contextWindow.data } : {}),
        modelId: trimmedModel,
        model: trimmedModel,
        ...(trimmedExtraction ? { extractionModel: trimmedExtraction } : {}),
        hasApiKey: Boolean(apiKeyInput.trim()) || slotHasStoredKey,
        reasoningEffort,
        webSearchEnabled
      };
    }
    const trimmedCliModel = cliModel.trim() || 'gpt-5.4';
    return {
      connectionMode: 'cli_subscription',
      cliProvider,
      modelId: trimmedCliModel,
      model: trimmedCliModel,
      ...(trimmedExtraction ? { extractionModel: trimmedExtraction } : {}),
      reasoningEffort,
      webSearchEnabled
    };
  }, [
    mode,
    apiProvider,
    selectedPresetId,
    apiBaseUrl,
    apiContextWindow,
    apiModel,
    extractionModel,
    apiKeyInput,
    slotHasStoredKey,
    reasoningEffort,
    webSearchEnabled,
    cliProvider,
    cliModel
  ]);

  const activeRecipient = useMemo(() => resolveAiDataRecipient(draftPreferences), [draftPreferences]);

  // 整理订阅 CLI 通道状态：已安装的直接展示，未安装的温和收入折叠面板
  const { installedCliChannels, uninstalledCliChannels } = useMemo(() => {
    const statusMap = new Map<AiCliProvider, CliProviderStatus>();
    for (const status of cliStatuses ?? []) {
      statusMap.set(status.provider, status);
    }

    const installed: Array<{ meta: CliChannelMeta; status?: CliProviderStatus | undefined }> = [];
    const uninstalled: Array<{ meta: CliChannelMeta; status?: CliProviderStatus | undefined }> = [];

    for (const meta of CLI_CHANNEL_METAS) {
      const st = statusMap.get(meta.provider);
      // 若外部未传探测列表，默认将用户当前选中的通道视为可配置展示，其余未确认通道放入折叠说明
      const isInstalled = st ? st.installed : meta.provider === cliProvider;
      if (isInstalled || meta.provider === cliProvider) {
        installed.push({ meta, status: st });
      } else {
        uninstalled.push({ meta, status: st });
      }
    }
    return { installedCliChannels: installed, uninstalledCliChannels: uninstalled };
  }, [cliStatuses, cliProvider]);

  const currentCliMeta = useMemo(
    () => CLI_CHANNEL_METAS.find((item) => item.provider === cliProvider) ?? CLI_CHANNEL_METAS[0]!,
    [cliProvider]
  );

  const recommendedCliModels = useMemo<readonly CliModelOptionItem[]>(() => {
    if (availableCliModels && availableCliModels.length > 0 && (cliProvider === 'codex' || cliProvider === 'antigravity')) {
      return availableCliModels;
    }
    return currentCliMeta.fallbackModels;
  }, [availableCliModels, cliProvider, currentCliMeta]);

  const handleSelectPreset = (presetId: string) => {
    const preset = AI_API_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setSelectedPresetId(preset.id);
    setApiProvider(preset.provider);
    setApiBaseUrl(preset.defaultBaseUrl);
    if (presetId !== selectedPresetId || preset.defaultBaseUrl !== apiBaseUrl
      || preset.recommendedModels[0] && preset.recommendedModels[0].id !== apiModel) setApiContextWindow('');
    if (preset.recommendedModels[0]) {
      setApiModel(preset.recommendedModels[0].id);
    }
    if (preset.id === 'custom_openai') {
      setShowAdvancedApi(true);
    }
    setValidationNotice(null);
    setTestResult(null);
  };

  const handleSelectCliChannel = (nextProvider: AiCliProvider) => {
    setCliProvider(nextProvider);
    const meta = CLI_CHANNEL_METAS.find((item) => item.provider === nextProvider);
    if (meta?.fallbackModels[0]) {
      setCliModel(meta.fallbackModels[0].id);
      if (meta.fallbackModels[0].defaultReasoningEffort) {
        setReasoningEffort(meta.fallbackModels[0].defaultReasoningEffort);
      }
    }
    setValidationNotice(null);
    setTestResult(null);
  };

  const handleClearStoredKey = async () => {
    setClearedSlotKeys((prev) => ({ ...prev, [currentVaultKey]: true }));
    setApiKeyInput('');
    setTestResult(null);
    setValidationNotice('已标记清除当前服务平台的已保存密钥。');
    if (onClearApiKey) {
      await onClearApiKey(currentVaultKey, draftPreferences);
    }
  };

  const validateCurrentForm = (requireApiKeyForTest = false): UpdateAiConnectionInput | null => {
    const activeModelText = mode === 'direct_api' ? apiModel.trim() : cliModel.trim();
    if (!activeModelText) {
      setValidationNotice('请填写或点选一个模型名称后再继续。');
      return null;
    }
    if (/\s/u.test(activeModelText)) {
      setValidationNotice('模型名称中不能包含空格，请检查后重试。');
      return null;
    }
    if (mode === 'direct_api') {
      const trimmedBaseUrl = apiBaseUrl.trim();
      if (!trimmedBaseUrl) {
        setValidationNotice('请填写接口地址（例如 https://api.openai.com/v1）。');
        return null;
      }
      if (apiContextWindow.trim() && !apiContextWindowTokensSchema.safeParse(Number(apiContextWindow.trim())).success) {
        setValidationNotice('请填写 4,096 到 200,000 之间的整数，或留空自动检测。');
        return null;
      }
      if (requireApiKeyForTest && !apiKeyInput.trim() && !slotHasStoredKey) {
        setValidationNotice('请先填写 API 密钥，再进行连接测试。');
        return null;
      }
    }

    const rawCandidate: Record<string, unknown> = {
      ...draftPreferences,
      modelId: activeModelText,
      model: activeModelText
    };
    if (mode === 'direct_api') {
      if (apiKeyInput.trim().length > 0) {
        rawCandidate.apiKey = apiKeyInput.trim();
      } else if (clearedSlotKeys[currentVaultKey]) {
        rawCandidate.apiKey = null;
      }
    }

    const parsed = updateAiConnectionInputSchema.safeParse(rawCandidate);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? '请检查填写的连接信息是否完整。';
      setValidationNotice(firstIssue);
      return null;
    }
    setValidationNotice(null);
    return parsed.data;
  };

  const handleTestConnection = async () => {
    if (!onTestConnection) return;
    const validated = validateCurrentForm(mode === 'direct_api');
    if (!validated) return;
    const { apiKey: _ignoredSecret, ...safePrefs } = validated;
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTestConnection(safePrefs, apiKeyInput.trim() || undefined);
      setTestResult(res);
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        recipient: activeRecipient,
        modelId: safePrefs.modelId,
        message: error instanceof Error ? error.message : '连接测试未能完成，请稍后重试。'
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async () => {
    const validated = validateCurrentForm(false);
    if (!validated) return;
    setIsSaving(true);
    try {
      await onSave(validated);
      onClose();
    } catch (error) {
      setValidationNotice(error instanceof Error ? error.message : '保存设置时遇到问题，请稍后重试。');
    } finally {
      setIsSaving(false);
    }
  };

  const handleRefreshCli = async () => {
    if (!onRefreshCliStatuses) return;
    setIsRefreshingCli(true);
    try {
      await onRefreshCliStatuses();
    } finally {
      setIsRefreshingCli(false);
    }
  };

  return (
    <div
      className="ai-settings-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        backgroundColor: PALETTE.overlay,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px'
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="ai-settings-modal-card"
        style={{
          width: '100%',
          maxWidth: '760px',
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: PALETTE.surface,
          borderRadius: '20px',
          boxShadow: '0 20px 48px rgba(20, 40, 30, 0.16)',
          border: `1px solid ${PALETTE.border}`,
          color: PALETTE.textMain,
          overflow: 'hidden',
          fontSize: '16px',
          lineHeight: 1.6
        }}
      >
        {/* 顶部标题栏 */}
        <div
          style={{
            padding: '22px 28px 18px',
            borderBottom: `1px solid ${PALETTE.border}`,
            backgroundColor: PALETTE.surfaceWarm,
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '16px'
          }}
        >
          <div>
            <h2
              id={headingId}
              style={{
                margin: 0,
                fontSize: '21px',
                fontWeight: 600,
                color: PALETTE.textMain
              }}
            >
              AI 健康解读连接设置
            </h2>
            <p
              style={{
                margin: '6px 0 0',
                fontSize: '15px',
                color: PALETTE.textSecondary
              }}
            >
              选择您顺手的连接方式，家庭健康档案始终保存在您的电脑本机。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭连接设置"
            style={{
              minWidth: '44px',
              minHeight: '44px',
              padding: '0 14px',
              borderRadius: '12px',
              border: `1px solid ${PALETTE.border}`,
              backgroundColor: PALETTE.surface,
              color: PALETTE.textSecondary,
              fontSize: '16px',
              cursor: 'pointer'
            }}
          >
            关闭
          </button>
        </div>

        {/* 双轨模式切换标签页 */}
        <div
          role="tablist"
          aria-label="AI 连接方式选择"
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '12px',
            padding: '16px 28px',
            backgroundColor: PALETTE.surfaceSoft,
            borderBottom: `1px solid ${PALETTE.border}`
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'direct_api'}
            onClick={() => {
              setMode('direct_api');
              setValidationNotice(null);
              setTestResult(null);
            }}
            style={{
              minHeight: '56px',
              padding: '10px 16px',
              borderRadius: '14px',
              border: `2px solid ${mode === 'direct_api' ? PALETTE.primary : PALETTE.border}`,
              backgroundColor: mode === 'direct_api' ? PALETTE.primaryTint : PALETTE.surface,
              color: PALETTE.textMain,
              textAlign: 'left',
              cursor: 'pointer',
              transition: 'all 0.15s ease'
            }}
          >
            <div style={{ fontSize: '16px', fontWeight: 600 }}>
              方式一：直接填写 API 接口
            </div>
            <div style={{ fontSize: '14px', color: PALETTE.textSecondary, marginTop: '2px' }}>
              零命令行 · 支持 OpenAI / Gemini / Claude / 国内大模型
            </div>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === 'cli_subscription'}
            onClick={() => {
              setMode('cli_subscription');
              setValidationNotice(null);
              setTestResult(null);
            }}
            style={{
              minHeight: '56px',
              padding: '10px 16px',
              borderRadius: '14px',
              border: `2px solid ${mode === 'cli_subscription' ? PALETTE.primary : PALETTE.border}`,
              backgroundColor: mode === 'cli_subscription' ? PALETTE.primaryTint : PALETTE.surface,
              color: PALETTE.textMain,
              textAlign: 'left',
              cursor: 'pointer',
              transition: 'all 0.15s ease'
            }}
          >
            <div style={{ fontSize: '16px', fontWeight: 600 }}>
              方式二：连接已有 AI 会员订阅
            </div>
            <div style={{ fontSize: '14px', color: PALETTE.textSecondary, marginTop: '2px' }}>
              复用本机已登录的 ChatGPT / Claude / Gemini 订阅工具
            </div>
          </button>
        </div>

        {/* 主体可滚动内容区 */}
        <div
          style={{
            padding: '24px 28px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '22px'
          }}
        >
          {mode === 'direct_api' ? (
            <>
              {/* 1. 选择平台预设 */}
              <section aria-label="选择 AI 服务平台">
                <div style={{ fontSize: '16px', fontWeight: 600, marginBottom: '10px' }}>
                  1. 选择 AI 服务平台
                </div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                    gap: '10px'
                  }}
                >
                  {AI_API_PRESETS.map((preset) => {
                    const selected = preset.id === selectedPresetId;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleSelectPreset(preset.id)}
                        style={{
                          minHeight: '52px',
                          padding: '10px 14px',
                          borderRadius: '12px',
                          border: `1.5px solid ${selected ? PALETTE.primary : PALETTE.border}`,
                          backgroundColor: selected ? PALETTE.primaryTint : PALETTE.surface,
                          color: PALETTE.textMain,
                          textAlign: 'left',
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'center',
                          gap: '4px'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                          <span style={{ fontSize: '16px', fontWeight: selected ? 600 : 500 }}>
                            {preset.label}
                          </span>
                          {preset.isDomestic && (
                            <span
                              style={{
                                fontSize: '12px',
                                padding: '1px 7px',
                                borderRadius: '999px',
                                backgroundColor: '#E6F4EA',
                                color: PALETTE.primary,
                                whiteSpace: 'nowrap'
                              }}
                            >
                              国内直连
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <p style={{ margin: '8px 0 0', fontSize: '14px', color: PALETTE.textSecondary }}>
                  {activePreset.description}
                </p>
              </section>

              {/* 自定义接口时直接展示接口地址 */}
              {selectedPresetId === 'custom_openai' && (
                <section>
                  <label
                    htmlFor={apiBaseUrlInputId}
                    style={{ display: 'block', fontSize: '16px', fontWeight: 600, marginBottom: '8px' }}
                  >
                    接口地址（API Base URL）
                  </label>
                  <input
                    id={apiBaseUrlInputId}
                    type="url"
                    value={apiBaseUrl}
                    onChange={(event) => {
                      setApiBaseUrl(event.target.value);
                      setApiContextWindow('');
                      setValidationNotice(null);
                    }}
                    placeholder="https://your-gateway.example.com/v1 或 http://localhost:8000/v1"
                    style={{
                      width: '100%',
                      minHeight: '46px',
                      padding: '10px 14px',
                      borderRadius: '12px',
                      border: `1px solid ${PALETTE.borderStrong}`,
                      fontSize: '16px',
                      boxSizing: 'border-box'
                    }}
                  />
                  <div style={{ marginTop: '6px', fontSize: '14px', color: PALETTE.textMuted }}>
                    远程接口均使用 HTTPS 加密保护；本机调试可使用 localhost 地址。
                  </div>
                </section>
              )}

              {/* 2. API 密钥输入 */}
              <section>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <label htmlFor={apiKeyInputId} style={{ fontSize: '16px', fontWeight: 600 }}>
                    2. 填写接口密钥（API Key）
                  </label>
                  {slotHasStoredKey && (
                    <button
                      type="button"
                      onClick={() => void handleClearStoredKey()}
                      style={{
                        minHeight: '44px',
                        padding: '0 12px',
                        borderRadius: '10px',
                        border: `1px solid ${PALETTE.border}`,
                        backgroundColor: PALETTE.surfaceSoft,
                        color: PALETTE.textSecondary,
                        fontSize: '14px',
                        cursor: 'pointer'
                      }}
                    >
                      清空已存密钥
                    </button>
                  )}
                </div>

                {slotHasStoredKey && !apiKeyInput && (
                  <div
                    style={{
                      marginBottom: '10px',
                      padding: '10px 14px',
                      borderRadius: '12px',
                      backgroundColor: PALETTE.successBg,
                      border: `1px solid ${PALETTE.successBorder}`,
                      color: PALETTE.successText,
                      fontSize: '15px'
                    }}
                  >
                    已安全保存在本机加密钥匙串中。如无需更换密钥，下方输入框留空即可。
                  </div>
                )}

                <div style={{ display: 'flex', gap: '10px' }}>
                  <input
                    id={apiKeyInputId}
                    type={showApiKey ? 'text' : 'password'}
                    autoComplete="off"
                    value={apiKeyInput}
                    onChange={(event) => {
                      setApiKeyInput(event.target.value);
                      setValidationNotice(null);
                    }}
                    placeholder={
                      slotHasStoredKey
                        ? '留空即继续使用已保存的密钥，输入新密钥将覆盖'
                        : `粘贴您的密钥（如 ${activePreset.keyPlaceholder}）`
                    }
                    style={{
                      flex: 1,
                      minHeight: '46px',
                      padding: '10px 14px',
                      borderRadius: '12px',
                      border: `1px solid ${PALETTE.borderStrong}`,
                      fontSize: '16px',
                      boxSizing: 'border-box'
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowApiKey((prev) => !prev)}
                    style={{
                      minWidth: '76px',
                      minHeight: '46px',
                      padding: '0 14px',
                      borderRadius: '12px',
                      border: `1px solid ${PALETTE.border}`,
                      backgroundColor: PALETTE.surfaceSoft,
                      color: PALETTE.textSecondary,
                      fontSize: '15px',
                      cursor: 'pointer'
                    }}
                  >
                    {showApiKey ? '隐藏' : '显示'}
                  </button>
                </div>
              </section>

              {/* 3. 模型名称（自由输入 + 推荐胶囊） */}
              <section>
                <label
                  htmlFor={apiModelInputId}
                  style={{ display: 'block', fontSize: '16px', fontWeight: 600, marginBottom: '8px' }}
                >
                  3. 选择或填写多模态模型名称
                </label>
                <input
                  id={apiModelInputId}
                  type="text"
                  value={apiModel}
                  onChange={(event) => {
                    setApiModel(event.target.value);
                    setApiContextWindow('');
                    setValidationNotice(null);
                  }}
                  placeholder="可直接输入任意支持图片阅读的模型 ID（如 gpt-4.1、qwen-vl-max-latest）"
                  style={{
                    width: '100%',
                    minHeight: '46px',
                    padding: '10px 14px',
                    borderRadius: '12px',
                    border: `1px solid ${PALETTE.borderStrong}`,
                    fontSize: '16px',
                    boxSizing: 'border-box'
                  }}
                />
                {activePreset.recommendedModels.length > 0 && (
                  <div style={{ marginTop: '10px' }}>
                    <div style={{ fontSize: '14px', color: PALETTE.textSecondary, marginBottom: '6px' }}>
                      常用推荐模型（点击即可填入，也支持直接输入新发布的模型）：
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {activePreset.recommendedModels.map((rec) => {
                        const isPicked = apiModel.trim() === rec.id;
                        return (
                          <button
                            key={rec.id}
                            type="button"
                            onClick={() => {
                              setApiModel(rec.id);
                              if (!isPicked) setApiContextWindow('');
                              setValidationNotice(null);
                            }}
                            title={rec.note}
                            style={{
                              minHeight: '44px',
                              padding: '6px 14px',
                              borderRadius: '999px',
                              border: `1px solid ${isPicked ? PALETTE.primary : PALETTE.border}`,
                              backgroundColor: isPicked ? PALETTE.primaryTint : PALETTE.surfaceSoft,
                              color: PALETTE.textMain,
                              fontSize: '15px',
                              cursor: 'pointer'
                            }}
                          >
                            {rec.label}（{rec.id}）
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>

              {/* 4. 折叠式高级选项 */}
              <section
                style={{
                  borderRadius: '14px',
                  border: `1px solid ${PALETTE.border}`,
                  backgroundColor: PALETTE.surfaceSoft,
                  padding: '12px 16px'
                }}
              >
                <button
                  type="button"
                  aria-expanded={showAdvancedApi}
                  onClick={() => setShowAdvancedApi((prev) => !prev)}
                  style={{
                    width: '100%',
                    minHeight: '44px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    border: 'none',
                    background: 'transparent',
                    color: PALETTE.textMain,
                    fontSize: '16px',
                    fontWeight: 500,
                    cursor: 'pointer',
                    padding: 0
                  }}
                >
                  <span>高级选项（上下文上限、独立提取模型、思考深度）</span>
                  <span style={{ fontSize: '14px', color: PALETTE.textSecondary }}>
                    {showAdvancedApi ? '收起' : '展开'}
                  </span>
                </button>

                {showAdvancedApi && (
                  <div style={{ marginTop: '14px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    {selectedPresetId !== 'custom_openai' && (
                      <div>
                        <label
                          htmlFor={apiBaseUrlInputId}
                          style={{ display: 'block', fontSize: '15px', fontWeight: 600, marginBottom: '6px' }}
                        >
                          接口地址（默认已填好，使用自定义网关时可修改）
                        </label>
                        <input
                          id={apiBaseUrlInputId}
                          type="url"
                          value={apiBaseUrl}
                          onChange={(event) => {
                            setApiBaseUrl(event.target.value);
                            setApiContextWindow('');
                          }}
                          style={{
                            width: '100%',
                            minHeight: '44px',
                            padding: '8px 12px',
                            borderRadius: '10px',
                            border: `1px solid ${PALETTE.borderStrong}`,
                            fontSize: '15px',
                            boxSizing: 'border-box'
                          }}
                        />
                      </div>
                    )}

                    <div>
                      <label
                        htmlFor={extractionModelInputId}
                        style={{ display: 'block', fontSize: '15px', fontWeight: 600, marginBottom: '6px' }}
                      >
                        独立原件读取模型（选填）
                      </label>
                      <input
                        id={extractionModelInputId}
                        type="text"
                        value={extractionModel}
                        onChange={(event) => setExtractionModel(event.target.value)}
                        placeholder="留空则默认与主模型相同"
                        style={{
                          width: '100%',
                          minHeight: '44px',
                          padding: '8px 12px',
                          borderRadius: '10px',
                          border: `1px solid ${PALETTE.borderStrong}`,
                          fontSize: '15px',
                          boxSizing: 'border-box'
                        }}
                      />
                    </div>

                    <div>
                      <label htmlFor={apiContextWindowInputId}
                        style={{ display: 'block', fontSize: '16px', fontWeight: 600, marginBottom: '8px' }}>
                        主模型上下文上限（token）
                      </label>
                      <input id={apiContextWindowInputId} type="text" inputMode="numeric"
                        placeholder="留空自动检测" value={apiContextWindow}
                        onChange={event => {
                          setApiContextWindow(event.target.value);
                          setValidationNotice(null);
                        }}
                        style={{ width: '100%', minHeight: '44px', padding: '8px 12px', borderRadius: '12px',
                          border: `1px solid ${PALETTE.borderStrong}`, fontSize: '16px', boxSizing: 'border-box' }}
                      />
                    </div>

                    <div>
                      <div style={{ fontSize: '15px', fontWeight: 600, marginBottom: '6px' }}>思考与核对深度</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                        {REASONING_OPTIONS.map((opt) => {
                          const active = reasoningEffort === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setReasoningEffort(opt.value)}
                              style={{
                                minHeight: '44px',
                                padding: '6px 14px',
                                borderRadius: '10px',
                                border: `1px solid ${active ? PALETTE.primary : PALETTE.border}`,
                                backgroundColor: active ? PALETTE.primaryTint : PALETTE.surface,
                                color: PALETTE.textMain,
                                fontSize: '15px',
                                cursor: 'pointer'
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <label
                      style={{
                        minHeight: '44px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        fontSize: '15px',
                        cursor: 'pointer'
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={webSearchEnabled}
                        onChange={(event) => setWebSearchEnabled(event.target.checked)}
                        style={{ width: '20px', height: '20px' }}
                      />
                      <span>综合健康解读时允许联网查阅公开权威医学指南</span>
                    </label>
                  </div>
                )}
              </section>
            </>
          ) : (
            <>
              {/* 轨道二：连接已有会员订阅 CLI */}
              <section aria-label="选择已安装的 AI 会员工具">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    marginBottom: '10px'
                  }}
                >
                  <span style={{ fontSize: '16px', fontWeight: 600 }}>1. 选择本机 AI 会员订阅工具</span>
                  {onRefreshCliStatuses && (
                    <button
                      type="button"
                      onClick={() => void handleRefreshCli()}
                      disabled={isRefreshingCli}
                      style={{
                        minHeight: '44px',
                        padding: '0 14px',
                        borderRadius: '10px',
                        border: `1px solid ${PALETTE.border}`,
                        backgroundColor: PALETTE.surfaceSoft,
                        color: PALETTE.textSecondary,
                        fontSize: '15px',
                        cursor: 'pointer'
                      }}
                    >
                      {isRefreshingCli ? '正在检测...' : '重新检测本机工具'}
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {installedCliChannels.map(({ meta, status }) => {
                    const selected = cliProvider === meta.provider;
                    const isAuthed =
                      status?.authenticated ??
                      (selected && accountState?.status === 'connected');
                    const statusBadge = isAuthed
                      ? `已连接${status?.displayLabel ? ` · ${status.displayLabel}` : ''}`
                      : (status?.statusHint ?? '已就绪，可选择使用');

                    return (
                      <div
                        key={meta.provider}
                        style={{
                          padding: '14px 16px',
                          borderRadius: '14px',
                          border: `1.5px solid ${selected ? PALETTE.primary : PALETTE.border}`,
                          backgroundColor: selected ? PALETTE.primaryTint : PALETTE.surface,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          flexWrap: 'wrap'
                        }}
                      >
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => handleSelectCliChannel(meta.provider)}
                          style={{
                            flex: 1,
                            minWidth: '220px',
                            minHeight: '48px',
                            border: 'none',
                            background: 'transparent',
                            textAlign: 'left',
                            padding: 0,
                            cursor: 'pointer',
                            color: PALETTE.textMain
                          }}
                        >
                          <div style={{ fontSize: '16px', fontWeight: 600 }}>{meta.title}</div>
                          <div style={{ fontSize: '14px', color: PALETTE.textSecondary, marginTop: '2px' }}>
                            {meta.subtitle}
                          </div>
                          <div
                            style={{
                              fontSize: '14px',
                              color: isAuthed ? PALETTE.successText : PALETTE.textMuted,
                              marginTop: '4px'
                            }}
                          >
                            状态：{statusBadge}
                          </div>
                        </button>

                        {selected && !isAuthed && onStartCliLogin && (
                          <button
                            type="button"
                            onClick={() => void onStartCliLogin(draftPreferences)}
                            style={{
                              minHeight: '44px',
                              padding: '0 16px',
                              borderRadius: '10px',
                              border: `1px solid ${PALETTE.primary}`,
                              backgroundColor: PALETTE.surface,
                              color: PALETTE.primary,
                              fontSize: '15px',
                              fontWeight: 500,
                              cursor: 'pointer'
                            }}
                          >
                            登录账号
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* 未安装 CLI 的通道温和折叠说明，绝不弹出生硬报错 */}
                {uninstalledCliChannels.length > 0 && (
                  <details
                    style={{
                      marginTop: '14px',
                      padding: '12px 16px',
                      borderRadius: '12px',
                      backgroundColor: PALETTE.surfaceSoft,
                      border: `1px solid ${PALETTE.border}`
                    }}
                  >
                    <summary
                      style={{
                        minHeight: '44px',
                        display: 'flex',
                        alignItems: 'center',
                        fontSize: '15px',
                        color: PALETTE.textSecondary,
                        cursor: 'pointer'
                      }}
                    >
                      本机尚未安装的其他会员工具（{uninstalledCliChannels.length} 项，点击了解如何启用）
                    </summary>
                    <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      {uninstalledCliChannels.map(({ meta }) => (
                        <div
                          key={meta.provider}
                          style={{
                            padding: '12px 14px',
                            borderRadius: '10px',
                            backgroundColor: PALETTE.surface,
                            border: `1px solid ${PALETTE.border}`
                          }}
                        >
                          <div style={{ fontSize: '15px', fontWeight: 600, color: PALETTE.textMain }}>
                            {meta.title}（未在本机检测到 {meta.executableName}）
                          </div>
                          <p style={{ margin: '4px 0 8px', fontSize: '14px', color: PALETTE.textSecondary }}>
                            {meta.installGuide}
                          </p>
                          <button
                            type="button"
                            onClick={() => handleSelectCliChannel(meta.provider)}
                            style={{
                              minHeight: '44px',
                              padding: '0 14px',
                              borderRadius: '10px',
                              border: `1px solid ${PALETTE.border}`,
                              backgroundColor: PALETTE.surfaceSoft,
                              color: PALETTE.textSecondary,
                              fontSize: '14px',
                              cursor: 'pointer'
                            }}
                          >
                            我已安装，仍选择此通道
                          </button>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </section>

              {/* 2. 订阅模型选择 + 自由输入 */}
              <section>
                <label
                  htmlFor={cliModelInputId}
                  style={{ display: 'block', fontSize: '16px', fontWeight: 600, marginBottom: '8px' }}
                >
                  2. 选择或填写订阅模型
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                  {recommendedCliModels.map((item) => {
                    const picked = cliModel.trim() === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setCliModel(item.id);
                          if (item.defaultReasoningEffort) {
                            setReasoningEffort(item.defaultReasoningEffort);
                          }
                          setValidationNotice(null);
                        }}
                        style={{
                          minHeight: '44px',
                          padding: '6px 14px',
                          borderRadius: '999px',
                          border: `1px solid ${picked ? PALETTE.primary : PALETTE.border}`,
                          backgroundColor: picked ? PALETTE.primaryTint : PALETTE.surfaceSoft,
                          color: PALETTE.textMain,
                          fontSize: '15px',
                          cursor: 'pointer'
                        }}
                      >
                        {item.displayName}
                      </button>
                    );
                  })}
                </div>
                <input
                  id={cliModelInputId}
                  type="text"
                  value={cliModel}
                  onChange={(event) => {
                    setCliModel(event.target.value);
                    setValidationNotice(null);
                  }}
                  placeholder="也可直接输入该订阅支持的其他模型名称"
                  style={{
                    width: '100%',
                    minHeight: '46px',
                    padding: '10px 14px',
                    borderRadius: '12px',
                    border: `1px solid ${PALETTE.borderStrong}`,
                    fontSize: '16px',
                    boxSizing: 'border-box'
                  }}
                />
              </section>

              {/* 3. 思考深度 */}
              <section>
                <div style={{ fontSize: '16px', fontWeight: 600, marginBottom: '8px' }}>3. 思考与核对深度</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                  {REASONING_OPTIONS.map((opt) => {
                    const active = reasoningEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setReasoningEffort(opt.value)}
                        style={{
                          minHeight: '44px',
                          padding: '6px 14px',
                          borderRadius: '10px',
                          border: `1px solid ${active ? PALETTE.primary : PALETTE.border}`,
                          backgroundColor: active ? PALETTE.primaryTint : PALETTE.surfaceSoft,
                          color: PALETTE.textMain,
                          fontSize: '15px',
                          cursor: 'pointer'
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          {/* 数据接收方透明告知卡片 */}
          <div
            role="note"
            aria-label="当前数据接收方说明"
            style={{
              padding: '14px 16px',
              borderRadius: '14px',
              backgroundColor: PALETTE.surfaceWarm,
              border: `1px solid ${PALETTE.border}`,
              fontSize: '15px',
              color: PALETTE.textSecondary
            }}
          >
            <div style={{ fontWeight: 600, color: PALETTE.textMain, marginBottom: '4px' }}>
              当前资料接收服务方：{aiServiceShortLabel(activeRecipient)}（{activeRecipient}）
            </div>
            <div>{aiRecipientTransmissionNotice(activeRecipient)}</div>
          </div>

          {/* 温和校验提示与测试结果 */}
          {validationNotice && (
            <div
              role="status"
              style={{
                padding: '12px 16px',
                borderRadius: '12px',
                backgroundColor: PALETTE.amberBg,
                border: `1px solid ${PALETTE.amberBorder}`,
                color: PALETTE.amberText,
                fontSize: '15px'
              }}
            >
              {validationNotice}
            </div>
          )}

          {testResult && (
            <div
              role="status"
              style={{
                padding: '12px 16px',
                borderRadius: '12px',
                backgroundColor: testResult.ok ? PALETTE.successBg : PALETTE.amberBg,
                border: `1px solid ${testResult.ok ? PALETTE.successBorder : PALETTE.amberBorder}`,
                color: testResult.ok ? PALETTE.successText : PALETTE.amberText,
                fontSize: '15px'
              }}
            >
              <div style={{ fontWeight: 600 }}>
                {testResult.ok
                  ? `连接顺畅（响应耗时 ${testResult.latencyMs} ms）`
                  : '连接尚未接通，请检查以下提示'}
              </div>
              <div style={{ marginTop: '4px' }}>{testResult.message}</div>
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div
          style={{
            padding: '16px 28px',
            borderTop: `1px solid ${PALETTE.border}`,
            backgroundColor: PALETTE.surfaceWarm,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap'
          }}
        >
          <div>
            {onTestConnection && (
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={isTesting || isSaving}
                style={{
                  minHeight: '46px',
                  padding: '0 18px',
                  borderRadius: '12px',
                  border: `1px solid ${PALETTE.primary}`,
                  backgroundColor: PALETTE.surface,
                  color: PALETTE.primary,
                  fontSize: '16px',
                  fontWeight: 500,
                  cursor: isTesting || isSaving ? 'default' : 'pointer'
                }}
              >
                {isTesting ? '正在测试连接...' : '一键测试连接'}
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: '12px' }}>
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              style={{
                minHeight: '46px',
                padding: '0 20px',
                borderRadius: '12px',
                border: `1px solid ${PALETTE.border}`,
                backgroundColor: PALETTE.surface,
                color: PALETTE.textSecondary,
                fontSize: '16px',
                cursor: 'pointer'
              }}
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={isSaving}
              style={{
                minHeight: '46px',
                padding: '0 24px',
                borderRadius: '12px',
                border: 'none',
                backgroundColor: PALETTE.primary,
                color: '#FFFFFF',
                fontSize: '16px',
                fontWeight: 600,
                cursor: isSaving ? 'default' : 'pointer'
              }}
            >
              {isSaving ? '正在保存...' : '保存连接设置'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
