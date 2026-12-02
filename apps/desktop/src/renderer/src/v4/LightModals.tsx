import { useRef, useState } from 'react';
import { ChevronDown, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import type { V4AiSaveAndTestInput, V4AiSettingsView, V4ApiProtocol } from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { ModalShell, SmoothDisclosure } from './v4-motion.js';

export interface AiConsentModalProps {
  open: boolean;
  recipientLabel: string;
  endpointUrl?: string | null;
  endpointKey?: string | null;
  onCancel(): void;
  onConfirm(payload: { recipientLabel: string; endpointKey: string | null }): void;
}

/** 弹窗 1：首次外发或局域网发送健康资料前的一次性知情同意（冻结本次授权详情，退场不闪烁空内容） */
export function AiConsentModal({ open, recipientLabel, endpointUrl, endpointKey, onCancel, onConfirm }: AiConsentModalProps) {
  const safeCancelRef = useRef<HTMLButtonElement | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const [frozenPrompt, setFrozenPrompt] = useState<{
    recipientLabel: string;
    endpointUrl: string | null;
    endpointKey: string | null;
  } | null>(() => (open ? { recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null } : null));

  if (open && !wasOpen) {
    setWasOpen(true);
    setFrozenPrompt({ recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null });
  } else if (open && frozenPrompt && (
    frozenPrompt.recipientLabel !== recipientLabel
    || frozenPrompt.endpointUrl !== (endpointUrl ?? null)
    || frozenPrompt.endpointKey !== (endpointKey ?? null)
  )) {
    setFrozenPrompt({ recipientLabel, endpointUrl: endpointUrl ?? null, endpointKey: endpointKey ?? null });
  } else if (!open && wasOpen) {
    setWasOpen(false);
  }

  const shownRecipient = open ? recipientLabel : (frozenPrompt?.recipientLabel ?? recipientLabel);
  const shownUrl = open ? (endpointUrl ?? null) : (frozenPrompt?.endpointUrl ?? null);
  const shownKey = open ? (endpointKey ?? null) : (frozenPrompt?.endpointKey ?? null);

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
        <h2>确认本次报告解读方式</h2>
        <button type="button" className="icon-button" onClick={onCancel} aria-label="关闭">
          <X size={20} />
        </button>
      </div>
      <p style={{ margin: 0, color: 'var(--warm-700)' }}>
        点击“知情并开始整理”后，系统会把当前待整理的体检图片与文本发送给以下服务进行结构化读取与温和解读：
      </p>
      <div style={{ display: 'grid', gap: 6, justifyItems: 'start' }}>
        <div className="v4-pill v4-pill--info" style={{ padding: '8px 14px', fontSize: 15 }}>
          <ShieldCheck size={18} /> 接收方：{shownRecipient}
        </div>
        {shownUrl && (
          <div style={{ fontSize: 13.5, color: 'var(--warm-600)', wordBreak: 'break-all' }}>
            接口地址：{shownUrl}
          </div>
        )}
      </div>
      <ul style={{ margin: 0, paddingLeft: 20, color: 'var(--warm-600)', fontSize: 15, display: 'grid', gap: 6 }}>
        <li>原始报告文件、检验数据库和家庭成员档案始终保存在这台电脑本地。</li>
        <li>成员综合解读阶段会自动移除真实姓名等个人标识后再组织分析。</li>
        <li>之后若更换其他模型服务商或接口地址，系统会再次请您确认。</li>
      </ul>
      <div className="button-row" style={{ justifyContent: 'flex-end' }}>
        <button ref={safeCancelRef} type="button" className="secondary-button" onClick={onCancel}>暂不发送</button>
        <button
          type="button"
          className="primary-button"
          onClick={() => onConfirm({ recipientLabel: shownRecipient, endpointKey: shownKey })}
        >
          知情并开始整理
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

const PRESETS: Array<{
  label: string;
  protocol: V4ApiProtocol;
  baseUrl: string;
  model: string;
  concurrency: number;
  recipientLabel: string;
}> = [
  {
    label: 'Mac Studio 本地 Qwen3.6',
    protocol: 'openai_compatible',
    baseUrl: 'http://100.113.138.23:18000/v1',
    model: 'Qwen3.6-35B-A3B-oQ6-fp16-mtp',
    concurrency: 1,
    recipientLabel: 'Mac Studio 本地模型网关'
  },
  {
    label: 'Google Gemini API',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    concurrency: 4,
    recipientLabel: 'Google Gemini API'
  },
  {
    label: 'OpenAI API',
    protocol: 'openai_responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    concurrency: 4,
    recipientLabel: 'OpenAI API'
  },
  {
    label: 'Anthropic Claude API',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-20250514',
    concurrency: 3,
    recipientLabel: 'Anthropic Claude API'
  }
];

function canonicalEndpointKeyClient(protocol: V4ApiProtocol, rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${protocol}:${parsed.origin.toLowerCase()}${pathname}${parsed.search || ''}`;
  } catch {
    const noHash = rawUrl.trim().replace(/#.*$/, '');
    const qIdx = noHash.indexOf('?');
    const pathPart = (qIdx >= 0 ? noHash.slice(0, qIdx) : noHash).replace(/\/+$/, '').toLowerCase();
    const searchPart = qIdx >= 0 ? noHash.slice(qIdx) : '';
    return `${protocol}:${pathPart}${searchPart}`;
  }
}

function inferRecipientLabelFromUrl(protocol: V4ApiProtocol, rawUrl: string): string {
  const matchedPreset = PRESETS.find((p) => p.protocol === protocol && p.baseUrl === rawUrl.trim());
  if (matchedPreset) return matchedPreset.recipientLabel;
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    if (host === 'generativelanguage.googleapis.com') return 'Google Gemini API';
    if (host === 'api.openai.com') return 'OpenAI API';
    if (host === 'api.anthropic.com') return 'Anthropic Claude API';
    if (host === '127.0.0.1' || host === 'localhost' || host.startsWith('100.') || host.startsWith('192.168.') || host.endsWith('.local')) {
      return `本机/局域网模型 (${host})`;
    }
    return host || '自定义模型接口';
  } catch {
    return protocol === 'gemini' ? 'Google Gemini API' : '自定义模型接口';
  }
}

interface EndpointDraft {
  model: string;
  assessModel: string;
  reviewModel: string;
  concurrency: number;
  recipientLabel: string;
  apiKeyInput: string;
}

/** 弹窗 2：精简模型连接设置（按打开会话隔离状态、同端点保留复核模型、切端点隔离密钥与复核模型草稿） */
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
    >
      {sessionId > 0 && (
        <AiSettingsModalBody
          key={sessionId}
          initialSettings={frozenInitial}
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
  saving,
  onSavingChange,
  onClose,
  onUpdated,
  onToast
}: {
  initialSettings: V4AiSettingsView;
  saving: boolean;
  onSavingChange(saving: boolean): void;
  onClose(): void;
  onUpdated(next: V4AiSettingsView): void;
  onToast?: (message: string) => void;
}) {
  const bridge = getDesktopV4Bridge();
  const initialEndpointKey = canonicalEndpointKeyClient(initialSettings.protocol, initialSettings.baseUrl);
  const [protocol, setProtocol] = useState<V4ApiProtocol>(initialSettings.protocol);
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [draftsByEndpoint, setDraftsByEndpoint] = useState<Record<string, EndpointDraft>>(() => ({
    [initialEndpointKey]: {
      model: initialSettings.model,
      assessModel: initialSettings.assessModel ?? '',
      reviewModel: initialSettings.reviewModel ?? '',
      concurrency: initialSettings.concurrency,
      recipientLabel: initialSettings.recipientLabel,
      apiKeyInput: ''
    }
  }));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const currentEndpointKey = canonicalEndpointKeyClient(protocol, baseUrl);
  const currentDraft: EndpointDraft = draftsByEndpoint[currentEndpointKey] ?? {
    model: '',
    assessModel: '',
    reviewModel: '',
    concurrency: 2,
    recipientLabel: inferRecipientLabelFromUrl(protocol, baseUrl),
    apiKeyInput: ''
  };

  const updateCurrentDraft = (patch: Partial<EndpointDraft>, endpointOverride?: string) => {
    const key = endpointOverride ?? currentEndpointKey;
    setDraftsByEndpoint((prev) => {
      const existing = prev[key] ?? {
        model: '',
        assessModel: '',
        reviewModel: '',
        concurrency: 2,
        recipientLabel: inferRecipientLabelFromUrl(protocol, baseUrl),
        apiKeyInput: ''
      };
      return {
        ...prev,
        [key]: { ...existing, ...patch }
      };
    });
  };

  const switchEndpoint = (
    nextProtocol: V4ApiProtocol,
    nextUrl: string,
    presetDefaults?: Partial<EndpointDraft>
  ) => {
    const nextKey = canonicalEndpointKeyClient(nextProtocol, nextUrl);
    setProtocol(nextProtocol);
    setBaseUrl(nextUrl);
    setDraftsByEndpoint((prev) => {
      if (prev[nextKey] && !presetDefaults) return prev;
      const existing = prev[nextKey];
      return {
        ...prev,
        [nextKey]: {
          model: presetDefaults?.model ?? existing?.model ?? '',
          assessModel: existing?.assessModel ?? '',
          reviewModel: existing?.reviewModel ?? '',
          concurrency: presetDefaults?.concurrency ?? existing?.concurrency ?? 2,
          recipientLabel: presetDefaults?.recipientLabel ?? inferRecipientLabelFromUrl(nextProtocol, nextUrl),
          apiKeyInput: existing?.apiKeyInput ?? ''
        }
      };
    });
  };

  const sameStoredEndpoint = currentEndpointKey === initialEndpointKey;
  const endpointHasStoredKey = sameStoredEndpoint && initialSettings.hasStoredApiKey;

  const submit = async (runTest: boolean) => {
    if (saving) return;
    onSavingChange(true);
    setFeedback(null);
    try {
      const payload: V4AiSaveAndTestInput = {
        protocol,
        baseUrl: baseUrl.trim(),
        model: currentDraft.model.trim(),
        assessModel: currentDraft.assessModel.trim() || null,
        reviewModel: currentDraft.reviewModel.trim() || null,
        concurrency: currentDraft.concurrency,
        recipientLabel: currentDraft.recipientLabel.trim() || inferRecipientLabelFromUrl(protocol, baseUrl),
        ...(currentDraft.apiKeyInput.trim() ? { apiKey: currentDraft.apiKeyInput.trim() } : {}),
        runConnectionTest: runTest
      };
      const res = await bridge.saveAndTestAiSettings(payload);
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error.message });
        return;
      }
      onUpdated(res.data);
      updateCurrentDraft({ apiKeyInput: '' });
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
      <div className="v4-modal__header">
        <h2>模型服务与隐私设置</h2>
        <button type="button" className="icon-button" disabled={saving} onClick={onClose} aria-label="关闭设置">
          <X size={20} />
        </button>
      </div>

      <div className="v4-field">
        <label>常用模型方案（点击快速切换，各方案密钥互相隔离）</label>
        <div className="button-row">
          {PRESETS.map((p) => {
            const isMatched = protocol === p.protocol && baseUrl.trim() === p.baseUrl;
            return (
              <button
                key={p.label}
                type="button"
                className={`v4-filter-chip ${isMatched ? 'is-active' : ''}`}
                aria-pressed={isMatched}
                style={{ fontSize: 13.5 }}
                onClick={() => switchEndpoint(p.protocol, p.baseUrl, {
                  model: p.model,
                  concurrency: p.concurrency,
                  recipientLabel: p.recipientLabel
                })}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="v4-field">
        <label htmlFor="v4-ai-model">读图与提取主模型</label>
        <input
          id="v4-ai-model"
          value={currentDraft.model}
          onChange={(e) => updateCurrentDraft({ model: e.target.value })}
        />
      </div>

      <div className="v4-field">
        <label htmlFor="v4-ai-key">
          API Key（{endpointHasStoredKey ? '本机已加密保存，留空不修改' : '若为新接口请填入对应密钥，本地网关可留空'}）
        </label>
        <input
          id="v4-ai-key"
          type="password"
          value={currentDraft.apiKeyInput}
          onChange={(e) => updateCurrentDraft({ apiKeyInput: e.target.value })}
          placeholder={endpointHasStoredKey ? '已安全保存，输入新密钥即可替换' : '输入 API Key'}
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
          <div style={{ display: 'grid', gap: 12, paddingTop: 10 }}>
            <div className="v4-field">
              <label htmlFor="v4-ai-protocol">接口协议</label>
              <select
                id="v4-ai-protocol"
                value={protocol}
                onChange={(e) => switchEndpoint(e.target.value as V4ApiProtocol, baseUrl)}
              >
                <option value="openai_compatible">OpenAI 兼容接口（本地 Qwen / Ollama / 代理）</option>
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

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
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

      {feedback && (
        <div className={`v4-pill ${feedback.ok ? 'v4-pill--normal' : 'v4-pill--urgent'}`} style={{ padding: '8px 12px' }}>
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
