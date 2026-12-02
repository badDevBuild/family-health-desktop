import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Trash2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type {
  V4AbnormalFlag,
  V4ClinicalFindingView,
  V4FactsUpdateInput,
  V4LabResultView,
  V4PagePreviewPayload,
  V4SeverityHint
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';

export type AttentionEditTarget =
  | { kind: 'lab_result'; item: V4LabResultView }
  | { kind: 'clinical_finding'; item: V4ClinicalFindingView }
  | { kind: 'document_only'; documentId: string; title: string; pageNumber?: number };

export interface AttentionEditDrawerProps {
  target: AttentionEditTarget | null;
  onClose(): void;
  onSaved(): void;
}

export function AttentionEditDrawer({ target, onClose, onSaved }: AttentionEditDrawerProps) {
  if (!target) return null;
  const targetKey = target.kind === 'document_only'
    ? `doc:${target.documentId}:${target.pageNumber ?? 1}`
    : `${target.kind}:${target.item.id}`;
  return <AttentionEditDrawerInner key={targetKey} target={target} onClose={onClose} onSaved={onSaved} />;
}

function AttentionEditDrawerInner({
  target,
  onClose,
  onSaved
}: {
  target: AttentionEditTarget;
  onClose(): void;
  onSaved(): void;
}) {
  const bridge = getDesktopV4Bridge();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const deleteConfirmRef = useRef<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<V4PagePreviewPayload | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [pageNumber, setPageNumber] = useState(
    target.kind === 'lab_result'
      ? target.item.pageNumber
      : target.kind === 'clinical_finding'
        ? target.item.startPage
        : (target.pageNumber ?? 1)
  );
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // 检验指标行内编辑态
  const [rawName, setRawName] = useState(target.kind === 'lab_result' ? target.item.rawName : '');
  const [valueText, setValueText] = useState(target.kind === 'lab_result' ? target.item.valueText : '');
  const [unit, setUnit] = useState(target.kind === 'lab_result' ? (target.item.unit ?? '') : '');
  const [refText, setRefText] = useState(target.kind === 'lab_result' ? (target.item.refText ?? '') : '');
  const [abnormalFlag, setAbnormalFlag] = useState<V4AbnormalFlag>(
    target.kind === 'lab_result' ? target.item.abnormalFlag : 'unknown'
  );
  const [examDate, setExamDate] = useState(
    target.kind === 'document_only' ? '' : (target.item.examDate ?? '')
  );

  // 临床叙事行内编辑态
  const [findingTitle, setFindingTitle] = useState(target.kind === 'clinical_finding' ? target.item.title : '');
  const [findingsBody, setFindingsBody] = useState(target.kind === 'clinical_finding' ? target.item.findings : '');
  const [impression, setImpression] = useState(target.kind === 'clinical_finding' ? (target.item.impression ?? '') : '');
  const [recommendations, setRecommendations] = useState(target.kind === 'clinical_finding' ? (target.item.recommendations ?? '') : '');
  const [severityHint, setSeverityHint] = useState<V4SeverityHint>(
    target.kind === 'clinical_finding' ? target.item.severityHint : 'unknown'
  );

  const docId = target.kind === 'document_only' ? target.documentId : target.item.documentId;

  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawerRef.current?.focus();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    void bridge.getPagePreview(docId, pageNumber).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setPreview(res.data);
        setPreviewError(null);
      } else {
        setPreview(null);
        setPreviewError(res.error.message);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bridge, docId, pageNumber]);

  useEffect(() => {
    if (confirmDelete) {
      deleteConfirmRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  }, [confirmDelete]);

  const handleSave = async () => {
    if (target.kind === 'document_only') {
      onClose();
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      let payload: V4FactsUpdateInput;
      if (target.kind === 'lab_result') {
        const cleanedVal = valueText.trim();
        const parsedNum = /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleanedVal) ? Number(cleanedVal) : null;
        payload = {
          kind: 'lab_result',
          id: target.item.id,
          rawName: rawName.trim() || target.item.rawName,
          valueText: cleanedVal,
          numericValue: parsedNum,
          unit: unit.trim() || null,
          refText: refText.trim() || null,
          abnormalFlag,
          examDate: examDate.trim() || null
        };
      } else {
        payload = {
          kind: 'clinical_finding',
          id: target.item.id,
          title: findingTitle.trim() || target.item.title,
          examDate: examDate.trim() || null,
          findings: findingsBody.trim() || target.item.findings,
          impression: impression.trim() || null,
          recommendations: recommendations.trim() || null,
          severityHint
        };
      }

      const res = await bridge.updateFact(payload);
      if (!res.ok) {
        setSaveError(res.error.message);
        return;
      }
      onSaved();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (target.kind === 'document_only') return;
    setDeleting(true);
    setSaveError(null);
    try {
      const res = await bridge.updateFact({
        kind: target.kind,
        id: target.item.id,
        delete: true
      });
      if (!res.ok) {
        setSaveError(res.error.message);
        return;
      }
      onSaved();
      onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="v4-drawer-backdrop" role="dialog" aria-modal="true" aria-label="原图对照与微调">
      <div ref={drawerRef} className="v4-drawer" tabIndex={-1} style={{ outline: 'none' }}>
        <header className="v4-drawer__header">
          <div>
            <span className="eyebrow">原件对照与人工微调</span>
            <h2 style={{ margin: '2px 0 0', fontSize: 20 }}>
              {target.kind === 'lab_result'
                ? target.item.rawName
                : target.kind === 'clinical_finding'
                  ? target.item.title
                  : target.title}
            </h2>
          </div>
          <button type="button" className="secondary-button" onClick={onClose} aria-label="关闭对照抽屉">
            <X size={18} /> 关闭
          </button>
        </header>

        <div className="v4-drawer__body">
          <section className="v4-preview-stage">
            <div className="v4-preview-toolbar">
              <div className="button-row">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!preview || pageNumber <= 1}
                  onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={18} /> 上一页
                </button>
                <span style={{ alignSelf: 'center', fontSize: 14, color: 'var(--warm-600)' }}>
                  第 {pageNumber} / {preview?.totalPages ?? 1} 页
                </span>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!preview || pageNumber >= preview.totalPages}
                  onClick={() => setPageNumber((p) => Math.min(preview?.totalPages ?? 1, p + 1))}
                >
                  下一页 <ChevronRight size={18} />
                </button>
              </div>
              <div className="button-row">
                <button type="button" className="secondary-button" onClick={() => setZoom((z) => Math.max(0.75, z - 0.25))} aria-label="缩小原图">
                  <ZoomOut size={18} />
                </button>
                <button type="button" className="secondary-button" onClick={() => setZoom(1)}>
                  {Math.round(zoom * 100)}%
                </button>
                <button type="button" className="secondary-button" onClick={() => setZoom((z) => Math.min(2.5, z + 0.25))} aria-label="放大原图">
                  <ZoomIn size={18} />
                </button>
              </div>
            </div>

            <div className="v4-preview-scroll">
              {preview ? (
                <img
                  src={preview.dataUrl}
                  alt={`报告第 ${pageNumber} 页原图`}
                  style={{ width: `${Math.round(zoom * 100)}%`, maxWidth: 'none' }}
                />
              ) : (
                <p style={{ color: 'var(--warm-600)', padding: 24 }}>
                  {previewError ?? '正在加载原图预览…'}
                </p>
              )}
            </div>
          </section>

          <aside className="v4-edit-form">
            {target.kind === 'lab_result' && (
              <>
                {target.item.regionHint && (
                  <div className="v4-pill v4-pill--attention">区域定位：{target.item.regionHint}</div>
                )}
                {target.item.attentionReason && (
                  <p style={{ margin: 0, fontSize: 14, color: 'var(--warm-700)' }}>
                    系统提示：{target.item.attentionReason}
                  </p>
                )}
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-name">检查项目名称</label>
                  <input id="v4-edit-lab-name" value={rawName} onChange={(e) => setRawName(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-val">检查结果</label>
                  <input id="v4-edit-lab-val" value={valueText} onChange={(e) => setValueText(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-unit">单位</label>
                  <input id="v4-edit-lab-unit" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="如 mmol/L" />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-ref">参考范围</label>
                  <input id="v4-edit-lab-ref" value={refText} onChange={(e) => setRefText(e.target.value)} placeholder="如 3.9 - 6.1" />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-flag">异常标记</label>
                  <select id="v4-edit-lab-flag" value={abnormalFlag} onChange={(e) => setAbnormalFlag(e.target.value as V4AbnormalFlag)}>
                    <option value="normal">正常</option>
                    <option value="high">偏高</option>
                    <option value="low">偏低</option>
                    <option value="positive">阳性</option>
                    <option value="negative">阴性</option>
                    <option value="abnormal">异常</option>
                    <option value="unknown">暂不明确</option>
                  </select>
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-lab-date">检查日期</label>
                  <input id="v4-edit-lab-date" value={examDate} onChange={(e) => setExamDate(e.target.value)} placeholder="YYYY-MM-DD" />
                </div>
              </>
            )}

            {target.kind === 'clinical_finding' && (
              <>
                {target.item.attentionReason && (
                  <div className="v4-pill v4-pill--attention">
                    系统提示：{target.item.attentionReason}
                  </div>
                )}
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-title">检查或病历标题</label>
                  <input id="v4-edit-find-title" value={findingTitle} onChange={(e) => setFindingTitle(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-date">检查日期</label>
                  <input id="v4-edit-find-date" value={examDate} onChange={(e) => setExamDate(e.target.value)} placeholder="YYYY-MM-DD" />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-body">检查所见</label>
                  <textarea id="v4-edit-find-body" value={findingsBody} onChange={(e) => setFindingsBody(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-imp">诊断 / 结论印象</label>
                  <textarea id="v4-edit-find-imp" value={impression} onChange={(e) => setImpression(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-rec">医生建议</label>
                  <textarea id="v4-edit-find-rec" value={recommendations} onChange={(e) => setRecommendations(e.target.value)} />
                </div>
                <div className="v4-field">
                  <label htmlFor="v4-edit-find-sev">关注程度</label>
                  <select id="v4-edit-find-sev" value={severityHint} onChange={(e) => setSeverityHint(e.target.value as V4SeverityHint)}>
                    <option value="normal">常规正常</option>
                    <option value="attention">温和关注</option>
                    <option value="urgent">建议及时就医</option>
                    <option value="unknown">待核</option>
                  </select>
                </div>
              </>
            )}

            {target.kind === 'document_only' && (
              <p style={{ margin: 0, color: 'var(--warm-700)' }}>
                你可以缩放或翻页查看整份原始报告；如需修正具体项目，可在成员总览点击对应指标或临床记录旁的【对照原图微调】。
              </p>
            )}

            {saveError && (
              <div className="v4-pill v4-pill--urgent">{saveError}</div>
            )}

            {target.kind !== 'document_only' && (
              <>
                <button
                  type="button"
                  className="primary-button"
                  disabled={saving || deleting}
                  onClick={() => void handleSave()}
                >
                  <Check size={18} /> {saving ? '正在保存…' : '保存并标记已核对'}
                </button>

                {!confirmDelete ? (
                  <button
                    type="button"
                    className="secondary-button danger-text"
                    disabled={saving || deleting}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={16} /> 删除此条目（未检 / 跨页重复）
                  </button>
                ) : (
                  <div ref={deleteConfirmRef} className="v4-delete-confirm">
                    <p>确认删除这条记录吗？删除后会移出健康档案并清除对应待核提醒（原件报告与原图仍完整保留）。</p>
                    <div className="button-row">
                      <button
                        type="button"
                        className="secondary-button danger-text"
                        style={{ minHeight: 44 }}
                        disabled={deleting}
                        onClick={() => void handleDelete()}
                      >
                        <Trash2 size={16} /> {deleting ? '正在删除…' : '确认删除'}
                      </button>
                      <button
                        type="button"
                        className="secondary-button"
                        style={{ minHeight: 44 }}
                        disabled={deleting}
                        onClick={() => setConfirmDelete(false)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
