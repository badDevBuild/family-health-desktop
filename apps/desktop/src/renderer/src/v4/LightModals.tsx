import { useState } from 'react';
import { ShieldCheck, Trash2, X } from 'lucide-react';
import type { V4AiSaveAndTestInput, V4AiSettingsView, V4ApiProtocol } from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';

export interface AiConsentModalProps {
  open: boolean;
  recipientLabel: string;
  onCancel(): void;
  onConfirm(recipientLabel: string): void;
}

/** 弹窗 1：首次外发或局域网发送健康资料前的一次性知情同意 */
export function AiConsentModal({ open, recipientLabel, onCancel, onConfirm }: AiConsentModalProps) {
  if (!open) return null;
  return (
    <div className="v4-modal-backdrop" role="dialog" aria-modal="true" aria-label="资料解读发送授权">
      <div className="v4-modal">
        <div className="v4-modal__header">
          <h2>确认本次报告解读方式</h2>
          <button type="button" className="icon-button" onClick={onCancel} aria-label="关闭">
            <X size={20} />
          </button>
        </div>
        <p style={{ margin: 0, color: 'var(--warm-700)' }}>
          点击“同意并开始整理”后，系统会把当前待整理的体检图片与文本发送给以下服务进行结构化读取与温和解读：
        </p>
        <div className="v4-pill v4-pill--info" style={{ justifySelf: 'start', padding: '8px 14px', fontSize: 15 }}>
          <ShieldCheck size={18} /> 接收方：{recipientLabel}
        </div>
        <ul style={{ margin: 0, paddingLeft: 20, color: 'var(--warm-600)', fontSize: 15, display: 'grid', gap: 6 }}>
          <li>原始报告文件、检验数据库和家庭成员档案始终保存在这台电脑本地。</li>
          <li>成员综合解读阶段会自动移除真实姓名等个人标识后再组织分析。</li>
          <li>之后若更换为其他模型服务商，系统会再次请您确认。</li>
        </ul>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="secondary-button" onClick={onCancel}>暂不发送</button>
          <button type="button" className="primary-button" onClick={() => onConfirm(recipientLabel)}>
            知情并开始整理
          </button>
        </div>
      </div>
    </div>
  );
}

export interface AiSettingsModalProps {
  open: boolean;
  initialSettings: V4AiSettingsView;
  onClose(): void;
  onUpdated(next: V4AiSettingsView): void;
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

/** 弹窗 2：精简模型连接设置（多协议 + 一键预设 + 加密存 Key） */
export function AiSettingsModal({ open, initialSettings, onClose, onUpdated }: AiSettingsModalProps) {
  if (!open) return null;
  return <AiSettingsModalBody initialSettings={initialSettings} onClose={onClose} onUpdated={onUpdated} />;
}

function AiSettingsModalBody({
  initialSettings,
  onClose,
  onUpdated
}: {
  initialSettings: V4AiSettingsView;
  onClose(): void;
  onUpdated(next: V4AiSettingsView): void;
}) {
  const bridge = getDesktopV4Bridge();
  const [protocol, setProtocol] = useState<V4ApiProtocol>(initialSettings.protocol);
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [model, setModel] = useState(initialSettings.model);
  const [assessModel, setAssessModel] = useState(initialSettings.assessModel ?? '');
  const [concurrency, setConcurrency] = useState(initialSettings.concurrency);
  const [recipientLabel, setRecipientLabel] = useState(initialSettings.recipientLabel);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async (runTest: boolean) => {
    setSaving(true);
    setFeedback(null);
    try {
      const payload: V4AiSaveAndTestInput = {
        protocol,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        assessModel: assessModel.trim() || null,
        reviewModel: null,
        concurrency,
        recipientLabel: recipientLabel.trim() || undefined,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        runConnectionTest: runTest
      };
      const res = await bridge.saveAndTestAiSettings(payload);
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error.message });
        return;
      }
      onUpdated(res.data);
      setApiKeyInput('');
      setFeedback({
        ok: true,
        text: runTest
          ? `连接测试通过（延迟 ${res.data.lastTestLatencyMs ?? 0} ms），设置已保存`
          : '模型设置已保存'
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="v4-modal-backdrop" role="dialog" aria-modal="true" aria-label="模型连接设置">
      <div className="v4-modal">
        <div className="v4-modal__header">
          <h2>模型服务与隐私设置</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭设置">
            <X size={20} />
          </button>
        </div>

        <div className="button-row">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              className="secondary-button"
              style={{ fontSize: 13, minHeight: 38 }}
              onClick={() => {
                setProtocol(p.protocol);
                setBaseUrl(p.baseUrl);
                setModel(p.model);
                setConcurrency(p.concurrency);
                setRecipientLabel(p.recipientLabel);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="v4-field">
          <label htmlFor="v4-ai-protocol">接口协议</label>
          <select id="v4-ai-protocol" value={protocol} onChange={(e) => setProtocol(e.target.value as V4ApiProtocol)}>
            <option value="openai_compatible">OpenAI 兼容接口（本地 Qwen / Ollama / 代理）</option>
            <option value="openai_responses">OpenAI Responses</option>
            <option value="gemini">Google Gemini 原生协议</option>
            <option value="anthropic">Anthropic Claude 原生协议</option>
          </select>
        </div>

        <div className="v4-field">
          <label htmlFor="v4-ai-url">接口地址（Base URL）</label>
          <input id="v4-ai-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </div>

        <div className="v4-field">
          <label htmlFor="v4-ai-model">读图与提取主模型</label>
          <input id="v4-ai-model" value={model} onChange={(e) => setModel(e.target.value)} />
        </div>

        <div className="v4-field">
          <label htmlFor="v4-ai-assess-model">综合分析模型（可选，留空沿用主模型）</label>
          <input id="v4-ai-assess-model" value={assessModel} onChange={(e) => setAssessModel(e.target.value)} placeholder="如 gemini-2.5-pro" />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 140px', gap: 12 }}>
          <div className="v4-field">
            <label htmlFor="v4-ai-key">
              API Key（{initialSettings.hasStoredApiKey ? '本机已加密保存，留空不修改' : '局域网本地网关可留空'}）
            </label>
            <input
              id="v4-ai-key"
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder={initialSettings.hasStoredApiKey ? '已安全保存，输入新密钥即可替换' : '输入 API Key'}
            />
          </div>
          <div className="v4-field">
            <label htmlFor="v4-ai-conc">并发数</label>
            <input
              id="v4-ai-conc"
              type="number"
              min={1}
              max={8}
              value={concurrency}
              onChange={(e) => setConcurrency(Math.max(1, Math.min(8, Number(e.target.value) || 1)))}
            />
          </div>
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
            {saving ? '测试中…' : '保存并测试连接'}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ConfirmDeleteModalProps {
  target: { title: string; description: string } | null;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
}

/** 弹窗 3：不可逆删除确认 */
export function ConfirmDeleteModal({ target, busy, onCancel, onConfirm }: ConfirmDeleteModalProps) {
  if (!target) return null;
  return (
    <div className="v4-modal-backdrop" role="dialog" aria-modal="true" aria-label="确认删除">
      <div className="v4-modal">
        <div className="v4-modal__header">
          <h2>{target.title}</h2>
          <button type="button" className="icon-button" onClick={onCancel} aria-label="取消删除">
            <X size={20} />
          </button>
        </div>
        <p style={{ margin: 0, color: 'var(--warm-700)' }}>{target.description}</p>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>保留原件</button>
          <button type="button" className="primary-button danger-button" disabled={busy} onClick={onConfirm}>
            <Trash2 size={18} /> {busy ? '正在删除…' : '确认永久删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
