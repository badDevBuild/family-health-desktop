import { useEffect, useState } from 'react';
import { FileCheck2, LoaderCircle, ShieldCheck, X } from 'lucide-react';

export type LegalNoticesTab = 'privacy_medical' | 'third_party';

export interface LegalNoticesPayload {
  legalNoticesMarkdown: string;
  thirdPartyNoticesMarkdown: string;
}

const FALLBACK_LEGAL_NOTICES = `# 本地隐私保护说明与 AI 辅助非医疗诊断免责声明

## 一、非医疗器械与非医疗诊断声明
1. 「家庭健康看板」为家庭健康资料本地整理与阅读辅助软件，**不属于医疗器械**，不提供疾病诊断、鉴别诊断、处方开具、用药调整或治疗方案决策。
2. 应用内展示的“整体健康情况”、“身体系统说明”、“趋势对比”与“日常生活建议”均由人工智能模型根据您导入的检查原件辅助整理，仅供日常健康管理与就医前准备参考，不能替代执业医师面诊与医院正式报告。
3. **急症提醒**：如出现胸痛、胸闷气促、呼吸困难、意识不清、剧烈头痛、单侧肢体无力或麻木、持续高热等紧急不适，请勿等待软件分析，立即前往医院急诊或拨打急救电话。

## 二、本机优先存储与敏感个人信息处理说明
1. **本机存储边界**：您导入的原始报告、提取指标、本人补充记录、行动安排与恢复备份默认保存在您当前电脑的个人工作区中，**不会上传给本应用开发者服务器**，应用也不采集任何健康内容遥测。
2. **向第三方 AI 服务发送前的单独知情同意**：只有当您连接 AI 服务并明确确认发送范围后，应用才会将本次选定的报告原件（或页面图像）、该成员必要的既有检查记录与本人自述发送给您所选择的第三方 AI 服务提供商（如 OpenAI、Anthropic 或 Google），这可能涉及敏感个人信息向境外服务器传输。您也可以随时选择「仅保存到本机原件库（暂不发送 AI）」。
3. **家庭成员授权确认**：如您为父母、配偶、子女或其他家庭成员建立档案并上传健康资料，请确保已取得该成年家庭成员本人的明确知情同意，或您系未成年成员的法定监护人。
4. **随时撤回与删除权利**：您可以随时在设置中停用监控目录、暂停或退出 AI 服务连接、移出单份报告、归档或彻底删除已归档成员及本机记录。撤回授权不影响此前已发送给外部服务方的数据处理，具体数据留存与训练策略受您所使用的 AI 账号条款与隐私设置约束。`;

const FALLBACK_THIRD_PARTY_NOTICES = `# 第三方开源软件声明 (THIRD_PARTY_NOTICES)

本应用基于开源软件构建，感谢相关开源社区与作者的贡献：

- **Electron** — MIT License
- **React / React DOM** — MIT License
- **PDF.js (pdfjs-dist)** — Apache License 2.0
- **better-sqlite3** — MIT License
- **Zod** — MIT License
- **Lucide Icons (lucide-react)** — ISC License
- **Tailwind CSS** — MIT License

完整许可证文本随应用安装包附带于 THIRD_PARTY_NOTICES.md 与 LICENSE 文件中。`;

export interface LegalNoticesModalProps {
  initialTab?: LegalNoticesTab;
  onClose: () => void;
}

/**
 * 隐私与非医疗免责声明 + 第三方开源软件许可查看弹窗。
 * 优先通过只读 IPC 读取随包附带的 docs/LEGAL_NOTICES.md 与 docs/THIRD_PARTY_NOTICES.md。
 */
export function LegalNoticesModal({ initialTab = 'privacy_medical', onClose }: LegalNoticesModalProps) {
  const [tab, setTab] = useState<LegalNoticesTab>(initialTab);
  const [loading, setLoading] = useState(() => {
    const reader = (window.healthDesktop as {
      getLegalNotices?: () => Promise<{ ok: true; data: LegalNoticesPayload } | { ok: false }>;
    } | undefined)?.getLegalNotices;
    return typeof reader === 'function';
  });
  const [payload, setPayload] = useState<LegalNoticesPayload>({
    legalNoticesMarkdown: FALLBACK_LEGAL_NOTICES,
    thirdPartyNoticesMarkdown: FALLBACK_THIRD_PARTY_NOTICES
  });

  useEffect(() => {
    let active = true;
    const reader = (window.healthDesktop as {
      getLegalNotices?: () => Promise<{ ok: true; data: LegalNoticesPayload } | { ok: false }>;
    } | undefined)?.getLegalNotices;

    if (!reader) {
      return;
    }

    void reader()
      .then((result) => {
        if (!active) return;
        if (result.ok) {
          setPayload({
            legalNoticesMarkdown: result.data.legalNoticesMarkdown.trim() || FALLBACK_LEGAL_NOTICES,
            thirdPartyNoticesMarkdown: result.data.thirdPartyNoticesMarkdown.trim() || FALLBACK_THIRD_PARTY_NOTICES
          });
        }
      })
      .catch(() => {
        // 读取失败时保留内置完整说明，确保用户在任何环境下都能阅读条款。
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const currentContent = tab === 'privacy_medical'
    ? payload.legalNoticesMarkdown
    : payload.thirdPartyNoticesMarkdown;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="workspace-dialog legal-notices-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="legal-notices-title"
      >
        <header>
          <div>
            <span className="eyebrow">法律与开源声明</span>
            <h2 id="legal-notices-title">隐私保护、免责说明与开源软件许可</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭法律与开源声明"
          >
            <X size={19} />
          </button>
        </header>

        <div className="filter-tabs" role="tablist" aria-label="声明分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'privacy_medical'}
            className={tab === 'privacy_medical' ? 'is-active' : ''}
            onClick={() => setTab('privacy_medical')}
          >
            <ShieldCheck size={16} aria-hidden="true" /> 隐私保护与非医疗免责声明
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'third_party'}
            className={tab === 'third_party' ? 'is-active' : ''}
            onClick={() => setTab('third_party')}
          >
            <FileCheck2 size={16} aria-hidden="true" /> 第三方开源软件声明
          </button>
        </div>

        {loading ? (
          <div className="table-empty" role="status">
            <LoaderCircle size={24} className="spin" />
            <strong>正在读取说明文档…</strong>
          </div>
        ) : (
          <div className="legal-notices-content" tabIndex={0} aria-label={tab === 'privacy_medical' ? '隐私保护与非医疗免责声明正文' : '第三方开源软件声明正文'}>
            <pre className="legal-notices-pre">{currentContent}</pre>
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="primary-button" onClick={onClose}>
            我已阅读并关闭
          </button>
        </div>
      </section>
    </div>
  );
}
