import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Trash2, UserCheck, X, ZoomIn, ZoomOut } from 'lucide-react';
import {
  findUnitConversionFactor,
  isValidHealthDateString,
  parseLabValueWithComparator,
  type V4AbnormalFlag,
  type V4ClinicalFindingView,
  type V4DocumentStatus,
  type V4FactsUpdateInput,
  type V4LabResultView,
  type V4MemberSummary,
  type V4PagePreviewPayload,
  type V4SeverityHint
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import { inferAbnormalFlagFromValue, parseRefBoundsFromText } from './system-meta.js';
import { ModalShell, SmoothDisclosure, normalizeDateInput, scrollIntoViewSafe } from './v4-motion.js';

export type AttentionEditTarget =
  | { kind: 'lab_result'; item: V4LabResultView }
  | { kind: 'clinical_finding'; item: V4ClinicalFindingView }
  | {
    kind: 'document_only';
    documentId: string;
    title: string;
    pageNumber?: number;
    expectedMemberId?: string;
    documentStatus?: V4DocumentStatus;
    suggestedMemberId?: string | null;
    reportedSubjectName?: string | null;
  };

export interface AttentionEditDrawerProps {
  target: AttentionEditTarget | null;
  members?: V4MemberSummary[];
  onClose(): void;
  onSaved(message?: string): void;
  onReassigned?(): void;
}

function getTargetKey(target: AttentionEditTarget): string {
  return target.kind === 'document_only'
    ? `doc:${target.documentId}:${target.pageNumber ?? 1}`
    : `${target.kind}:${target.item.id}`;
}

export function AttentionEditDrawer({ target, members, onClose, onSaved, onReassigned }: AttentionEditDrawerProps) {
  const [prevTarget, setPrevTarget] = useState<AttentionEditTarget | null>(target);
  const [sessionId, setSessionId] = useState(target ? 1 : 0);
  const [cachedTarget, setCachedTarget] = useState<AttentionEditTarget | null>(target);
  const [drawerBusy, setDrawerBusy] = useState(false);

  if (target !== prevTarget) {
    setPrevTarget(target);
    if (target) {
      setCachedTarget(target);
      setSessionId((n) => n + 1);
    }
  }

  const activeTarget = target ?? cachedTarget;
  const closeRequestRef = useRef<(() => void) | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalShell
      open={Boolean(target)}
      variant="drawer"
      ariaLabel="原图对照与微调"
      busy={drawerBusy}
      initialFocusRef={closeButtonRef}
      onExited={() => {
        if (!target) {
          setCachedTarget(null);
          setDrawerBusy(false);
        }
      }}
      onRequestClose={() => {
        if (closeRequestRef.current) {
          closeRequestRef.current();
        } else {
          onClose();
        }
      }}
    >
      {activeTarget && (
        <AttentionEditDrawerInner
          key={`${sessionId}:${getTargetKey(activeTarget)}`}
          target={activeTarget}
          members={members ?? []}
          closeButtonRef={closeButtonRef}
          onBusyChange={setDrawerBusy}
          registerCloseHandler={(fn) => {
            closeRequestRef.current = fn;
          }}
          onClose={onClose}
          onSaved={onSaved}
          {...(onReassigned ? { onReassigned } : {})}
        />
      )}
    </ModalShell>
  );
}

function isPartialDateString(raw: string): boolean {
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}$/.test(trimmed) || /^\d{4}$/.test(trimmed);
}

function AttentionEditDrawerInner({
  target,
  members,
  closeButtonRef,
  onBusyChange,
  registerCloseHandler,
  onClose,
  onSaved,
  onReassigned
}: {
  target: AttentionEditTarget;
  members: V4MemberSummary[];
  closeButtonRef: React.RefObject<HTMLButtonElement | null>;
  onBusyChange(busy: boolean): void;
  registerCloseHandler(fn: () => void): void;
  onClose(): void;
  onSaved(message?: string): void;
  onReassigned?: () => void;
}) {
  const bridge = getDesktopV4Bridge();
  const deleteConfirmRef = useRef<HTMLDivElement | null>(null);
  const discardConfirmRef = useRef<HTMLDivElement | null>(null);
  const actionLockRef = useRef(false);
  const [previewResult, setPreviewResult] = useState<{
    docId: string;
    pageNumber: number;
    data: V4PagePreviewPayload | null;
    error: string | null;
  } | null>(null);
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imgErrorKey, setImgErrorKey] = useState<string | null>(null);
  const [decodedTargetPageKey, setDecodedTargetPageKey] = useState<string | null>(null);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);

  // 检验指标行内编辑态
  const [rawName, setRawName] = useState(target.kind === 'lab_result' ? target.item.rawName : '');
  const [valueText, setValueText] = useState(target.kind === 'lab_result' ? target.item.valueText : '');
  const [unit, setUnit] = useState(target.kind === 'lab_result' ? (target.item.unit ?? '') : '');
  const [refText, setRefText] = useState(target.kind === 'lab_result' ? (target.item.refText ?? '') : '');
  const [abnormalFlag, setAbnormalFlag] = useState<V4AbnormalFlag>(
    target.kind === 'lab_result' ? target.item.abnormalFlag : 'unknown'
  );
  const [flagManuallyEdited, setFlagManuallyEdited] = useState(false);
  const [autoJudgedFlag, setAutoJudgedFlag] = useState(false);

  const initialDate = target.kind === 'document_only' ? '' : (target.item.examDate ?? '');
  const [examDate, setExamDate] = useState(initialDate);
  const [dateInputMode, setDateInputMode] = useState<'partial' | 'calendar'>(() =>
    isPartialDateString(initialDate) ? 'partial' : 'calendar'
  );

  // 临床叙事行内编辑态
  const [findingTitle, setFindingTitle] = useState(target.kind === 'clinical_finding' ? target.item.title : '');
  const [findingsBody, setFindingsBody] = useState(target.kind === 'clinical_finding' ? target.item.findings : '');
  const [impression, setImpression] = useState(target.kind === 'clinical_finding' ? (target.item.impression ?? '') : '');
  const [recommendations, setRecommendations] = useState(target.kind === 'clinical_finding' ? (target.item.recommendations ?? '') : '');
  const [severityHint, setSeverityHint] = useState<V4SeverityHint>(
    target.kind === 'clinical_finding' ? target.item.severityHint : 'unknown'
  );

  // 原图查看模式下顺手归属成员：绝不预选第一位家人，仅沿用系统建议或留空待明确选择
  const canQuickAssign = target.kind === 'document_only'
    && (target.documentStatus === 'needs_member' || target.documentStatus === 'unassigned')
    && members.length > 0
    && Boolean(onReassigned);
  const [quickAssignMemberId, setQuickAssignMemberId] = useState(
    target.kind === 'document_only' ? (target.suggestedMemberId ?? '') : ''
  );
  const [rememberAlias, setRememberAlias] = useState(false);

  const docId = target.kind === 'document_only' ? target.documentId : target.item.documentId;
  const targetPageNumber =
    target.kind === 'lab_result'
      ? target.item.pageNumber
      : target.kind === 'clinical_finding'
        ? target.item.startPage
        : null;
  const currentPreviewMatched = previewResult !== null
    && previewResult.docId === docId
    && previewResult.pageNumber === pageNumber;
  const preview = currentPreviewMatched ? previewResult.data : (previewResult?.docId === docId ? previewResult.data : null);
  const previewError = currentPreviewMatched ? previewResult.error : null;
  const previewPageMismatch = Boolean(
    currentPreviewMatched && previewResult.data && previewResult.data.pageNumber !== pageNumber
  );
  const hasValidPreviewUrl = Boolean(preview?.dataUrl && /^(?:data:image\/|blob:)/i.test(preview.dataUrl));
  const currentImgKey = preview && hasValidPreviewUrl ? `${preview.documentId}:${preview.pageNumber}:${previewRetryNonce}` : null;
  const isPreviewImgError = Boolean(currentImgKey && imgErrorKey === currentImgKey);
  const isPreviewReadyForPage = Boolean(
    currentPreviewMatched
    && previewResult.data
    && previewResult.data.pageNumber === pageNumber
    && hasValidPreviewUrl
    && !isPreviewImgError
  );
  const expectedTargetImgKey = targetPageNumber !== null ? `${docId}:${targetPageNumber}:${previewRetryNonce}` : null;
  const isTargetPageDecoded = targetPageNumber === null
    ? true
    : Boolean(expectedTargetImgKey && decodedTargetPageKey === expectedTargetImgKey);
  const isPageSyncing = Boolean((preview && !currentPreviewMatched) || previewPageMismatch);
  const isBusy = saving || deleting;
  const isSaveLocked = target.kind === 'document_only'
    ? isBusy
    : (isBusy || !isTargetPageDecoded || (pageNumber === targetPageNumber && !isPreviewReadyForPage));

  const isDirty = useMemo(() => {
    if (target.kind === 'lab_result') {
      return rawName !== target.item.rawName
        || valueText !== target.item.valueText
        || unit !== (target.item.unit ?? '')
        || refText !== (target.item.refText ?? '')
        || abnormalFlag !== target.item.abnormalFlag
        || examDate !== (target.item.examDate ?? '');
    }
    if (target.kind === 'clinical_finding') {
      return findingTitle !== target.item.title
        || findingsBody !== target.item.findings
        || impression !== (target.item.impression ?? '')
        || recommendations !== (target.item.recommendations ?? '')
        || severityHint !== target.item.severityHint
        || examDate !== (target.item.examDate ?? '');
    }
    return false;
  }, [target, rawName, valueText, unit, refText, abnormalFlag, examDate, findingTitle, findingsBody, impression, recommendations, severityHint]);

  const handleAttemptClose = useCallback(() => {
    if (actionLockRef.current || isBusy) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [isBusy, isDirty, onClose]);

  useEffect(() => {
    registerCloseHandler(handleAttemptClose);
  }, [registerCloseHandler, handleAttemptClose]);

  useEffect(() => {
    onBusyChange(isBusy);
  }, [onBusyChange, isBusy]);

  const expectedMemberId = target.kind === 'document_only' ? target.expectedMemberId : undefined;

  useEffect(() => {
    let cancelled = false;
    void bridge.getPagePreview(docId, pageNumber, ...(expectedMemberId ? [expectedMemberId] : [])).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setPreviewResult({ docId, pageNumber, data: res.data, error: null });
      } else {
        setPreviewResult({ docId, pageNumber, data: null, error: res.error.message });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bridge, docId, pageNumber, expectedMemberId, previewRetryNonce]);

  useEffect(() => {
    if (confirmDelete) {
      scrollIntoViewSafe(deleteConfirmRef.current);
    }
  }, [confirmDelete]);

  useEffect(() => {
    if (confirmDiscard) {
      scrollIntoViewSafe(discardConfirmRef.current);
    }
  }, [confirmDiscard]);

  const normalizeUnitText = (u: string | null | undefined): string =>
    (u ?? '').trim().toLowerCase().replace(/\s+/g, '');

  // 仅使用同口径区间做自动预判；已换算条目先通过共享换算倍率对齐至标准化参考区间后再比较
  const resolveSameUnitBounds = (
    nextUnit: string,
    nextRefText: string
  ): { refLow: number | null; refHigh: number | null; factor: number } | null => {
    if (target.kind !== 'lab_result') return null;
    const sameUnit = normalizeUnitText(nextUnit) === normalizeUnitText(target.item.unit);
    const sameRefText = nextRefText.trim() === (target.item.refText ?? '').trim();
    const parsedFromText = parseRefBoundsFromText(nextRefText);
    if (target.item.convertedFromUnit && sameUnit && sameRefText) {
      const convFactor =
        findUnitConversionFactor({
          rawName: target.item.rawName,
          unit: nextUnit || target.item.unit,
          canonicalCode: target.item.canonicalCode,
          specimen: target.item.specimen
        })
        ?? (
          target.item.normalizedValue !== null && target.item.numericValue !== null && target.item.numericValue !== 0
            ? target.item.normalizedValue / target.item.numericValue
            : null
        );
      if (!convFactor) return null;
      if (target.item.refLow !== null || target.item.refHigh !== null) {
        return { refLow: target.item.refLow, refHigh: target.item.refHigh, factor: convFactor };
      }
      if (parsedFromText) {
        return { ...parsedFromText, factor: convFactor };
      }
      return null;
    }
    if (parsedFromText) return { ...parsedFromText, factor: 1 };
    if (!target.item.convertedFromUnit && sameUnit && sameRefText && (target.item.refLow !== null || target.item.refHigh !== null)) {
      return { refLow: target.item.refLow, refHigh: target.item.refHigh, factor: 1 };
    }
    return null;
  };

  const maybeAutoJudgeFlag = (nextVal: string, nextUnit: string, nextRefText: string) => {
    if (target.kind !== 'lab_result' || flagManuallyEdited) return;
    const bounds = resolveSameUnitBounds(nextUnit, nextRefText);
    if (!bounds) {
      setAutoJudgedFlag(false);
      const changedSinceInit =
        nextVal.trim() !== target.item.valueText.trim()
        || normalizeUnitText(nextUnit) !== normalizeUnitText(target.item.unit)
        || nextRefText.trim() !== (target.item.refText ?? '').trim();
      if (changedSinceInit) {
        setAbnormalFlag('unknown');
      }
      return;
    }
    const parsedVal = parseLabValueWithComparator(nextVal);
    const compPrefix =
      parsedVal.comparator === 'lt'
        ? '<'
        : parsedVal.comparator === 'lte'
          ? '<='
          : parsedVal.comparator === 'gt'
            ? '>'
            : parsedVal.comparator === 'gte'
              ? '>='
              : parsedVal.comparator === 'eq'
                ? '='
                : '';
    const compareInput = parsedVal.numericValue !== null && bounds.factor !== 1
      ? `${compPrefix}${parsedVal.numericValue * bounds.factor}`
      : nextVal;
    const inferred = inferAbnormalFlagFromValue(compareInput, bounds.refLow, bounds.refHigh, nextRefText);
    if (inferred) {
      setAbnormalFlag(inferred);
      setAutoJudgedFlag(true);
    } else {
      setAutoJudgedFlag(false);
    }
  };

  const handleSave = async () => {
    if (actionLockRef.current || isSaveLocked) return;
    if (target.kind === 'document_only') {
      onClose();
      return;
    }
    const normalizedDate = normalizeDateInput(examDate);
    if (normalizedDate && !isValidHealthDateString(normalizedDate)) {
      setSaveError('检查日期无效，请填写合法的年月（如 2026-02）或完整日期（如 2026-02-15）');
      return;
    }
    actionLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      let payload: V4FactsUpdateInput;
      if (target.kind === 'lab_result') {
        const cleanedVal = valueText.trim();
        const parsedVal = parseLabValueWithComparator(cleanedVal);
        const unitChanged = normalizeUnitText(unit) !== normalizeUnitText(target.item.unit);
        const refChanged = refText.trim() !== (target.item.refText ?? '').trim();
        const valueChanged = cleanedVal !== target.item.valueText.trim();
        const shouldOmitFlagForServerRecalc = !flagManuallyEdited && !autoJudgedFlag && (valueChanged || unitChanged || refChanged);
        const parsedBounds = parseRefBoundsFromText(refText);
        const refPatch = refChanged || unitChanged
          ? {
            refText: refText.trim() || null,
            refLow: parsedBounds?.refLow ?? null,
            refHigh: parsedBounds?.refHigh ?? null
          }
          : {};
        payload = {
          kind: 'lab_result',
          id: target.item.id,
          rawName: rawName.trim() || target.item.rawName,
          ...(valueChanged ? { valueText: cleanedVal, numericValue: parsedVal.numericValue } : {}),
          ...(unitChanged ? { unit: unit.trim() || null } : {}),
          ...refPatch,
          ...(!shouldOmitFlagForServerRecalc ? { abnormalFlag } : {}),
          examDate: normalizedDate || null
        };
      } else {
        payload = {
          kind: 'clinical_finding',
          id: target.item.id,
          title: findingTitle.trim() || target.item.title,
          examDate: normalizedDate || null,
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
      onSaved('已保存修改并标记为已核对');
      onClose();
    } finally {
      actionLockRef.current = false;
      setSaving(false);
    }
  };

  const handleQuickAssign = async () => {
    if (actionLockRef.current || isBusy || target.kind !== 'document_only' || !quickAssignMemberId) return;
    actionLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await bridge.reassignDocument({
        documentId: target.documentId,
        newMemberId: quickAssignMemberId,
        addReportedNameAsAlias: rememberAlias,
        autoStartIfQueued: true
      });
      if (!res.ok) {
        setSaveError(res.error.message);
        return;
      }
      onReassigned?.();
      onSaved('已归入所选家庭成员名下');
      onClose();
    } finally {
      actionLockRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (actionLockRef.current || isBusy || target.kind === 'document_only') return;
    actionLockRef.current = true;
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
      onSaved('已删除该条目（原始报告文件仍保留）');
      onClose();
    } finally {
      actionLockRef.current = false;
      setDeleting(false);
    }
  };

  const displayedPageNum = preview?.pageNumber ?? pageNumber;
  const showPartialTextDate = dateInputMode === 'partial';

  return (
    <>
      <header className="v4-drawer__header">
        <div>
          <span className="eyebrow">原件对照与修改</span>
          <h2 style={{ margin: '2px 0 0', fontSize: 20 }}>
            {target.kind === 'lab_result'
              ? target.item.rawName
              : target.kind === 'clinical_finding'
                ? target.item.title
                : target.title}
          </h2>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          className="secondary-button"
          disabled={isBusy}
          onClick={handleAttemptClose}
          aria-label="关闭对照抽屉"
        >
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
                disabled={pageNumber <= 1 || isBusy}
                onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={18} /> 上一页
              </button>
              <span style={{ alignSelf: 'center', fontSize: 14, color: 'var(--warm-600)' }}>
                {isPageSyncing
                  ? `正在切换至第 ${pageNumber} 页…`
                  : `第 ${displayedPageNum} / ${preview?.totalPages ?? 1} 页`}
              </span>
              <button
                type="button"
                className="secondary-button"
                disabled={!preview || pageNumber >= preview.totalPages || isBusy}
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
            {preview && hasValidPreviewUrl && !isPreviewImgError ? (
              <img
                key={currentImgKey ?? `${preview.documentId}:${preview.pageNumber}`}
                src={preview.dataUrl}
                alt={`报告第 ${preview.pageNumber} 页原图`}
                onLoad={(e) => {
                  if (currentImgKey) {
                    setImgErrorKey((cur) => (cur === currentImgKey ? null : cur));
                  }
                  const imgEl = e.currentTarget;
                  if (
                    targetPageNumber !== null
                    && preview.pageNumber === targetPageNumber
                    && imgEl.complete
                    && imgEl.naturalWidth > 0
                    && expectedTargetImgKey
                  ) {
                    setDecodedTargetPageKey(expectedTargetImgKey);
                  }
                }}
                onError={() => {
                  if (currentImgKey) {
                    setImgErrorKey(currentImgKey);
                  }
                  if (targetPageNumber !== null && preview.pageNumber === targetPageNumber) {
                    setDecodedTargetPageKey(null);
                  }
                }}
                style={{ width: `${Math.round(zoom * 100)}%`, maxWidth: 'none', opacity: isPageSyncing ? 0.55 : 1 }}
              />
            ) : isPreviewImgError || (preview && !hasValidPreviewUrl) ? (
              <div style={{ padding: 24, display: 'grid', gap: 12, justifyItems: 'start' }}>
                <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-700)' }}>
                  原图图片加载失败，为防止盲改数据，当前暂不可保存修改。
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    setImgErrorKey(null);
                    if (targetPageNumber !== null && pageNumber === targetPageNumber) {
                      setDecodedTargetPageKey(null);
                    }
                    setPreviewRetryNonce((n) => n + 1);
                  }}
                >
                  重新加载原图
                </button>
              </div>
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
                <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-700)' }}>
                  系统提示：{target.item.attentionReason}
                </p>
              )}
              <div className="v4-field">
                <label htmlFor="v4-edit-lab-name">检查项目名称</label>
                <input id="v4-edit-lab-name" value={rawName} onChange={(e) => setRawName(e.target.value)} />
              </div>
              <div className="v4-field">
                <label htmlFor="v4-edit-lab-val">检查结果</label>
                <input
                  id="v4-edit-lab-val"
                  value={valueText}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setValueText(nextVal);
                    maybeAutoJudgeFlag(nextVal, unit, refText);
                  }}
                />
              </div>
              <div className="v4-field">
                <label htmlFor="v4-edit-lab-unit">单位</label>
                <input
                  id="v4-edit-lab-unit"
                  value={unit}
                  onChange={(e) => {
                    const nextUnit = e.target.value;
                    setUnit(nextUnit);
                    maybeAutoJudgeFlag(valueText, nextUnit, refText);
                  }}
                  placeholder="如 mmol/L"
                />
              </div>
              <div className="v4-field">
                <label htmlFor="v4-edit-lab-ref">参考范围</label>
                <input
                  id="v4-edit-lab-ref"
                  value={refText}
                  onChange={(e) => {
                    const nextRef = e.target.value;
                    setRefText(nextRef);
                    maybeAutoJudgeFlag(valueText, unit, nextRef);
                  }}
                  placeholder="如 3.9 - 6.1"
                />
                {target.item.convertedFromUnit && (
                  <small style={{ color: 'var(--warm-600)', fontSize: 12 }}>
                    当前参考范围已换算为 {target.item.normalizedUnit ?? '标准单位'}；如需修改，请按原件单位（{target.item.unit ?? target.item.convertedFromUnit}）填写区间
                  </small>
                )}
              </div>
              <div className="v4-field">
                <label htmlFor="v4-edit-lab-flag">
                  异常标记{autoJudgedFlag ? '（已按参考范围自动判断）' : ''}
                </label>
                <select
                  id="v4-edit-lab-flag"
                  value={abnormalFlag}
                  onChange={(e) => {
                    setFlagManuallyEdited(true);
                    setAutoJudgedFlag(false);
                    setAbnormalFlag(e.target.value as V4AbnormalFlag);
                  }}
                >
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
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <label htmlFor="v4-edit-lab-date">检查日期</label>
                  {showPartialTextDate ? (
                    <button
                      type="button"
                      className="text-button"
                      style={{ fontSize: 13 }}
                      onClick={() => {
                        setDateInputMode('calendar');
                        setExamDate('');
                      }}
                    >
                      改为精确到日
                    </button>
                  ) : isPartialDateString(initialDate) ? (
                    <button
                      type="button"
                      className="text-button"
                      style={{ fontSize: 13 }}
                      onClick={() => {
                        setDateInputMode('partial');
                        setExamDate(initialDate);
                      }}
                    >
                      恢复年月
                    </button>
                  ) : null}
                </div>
                <input
                  id="v4-edit-lab-date"
                  type={showPartialTextDate ? 'text' : 'date'}
                  value={examDate}
                  placeholder={showPartialTextDate ? 'YYYY-MM 或 YYYY-MM-DD' : undefined}
                  onChange={(e) => setExamDate(e.target.value)}
                />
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
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <label htmlFor="v4-edit-find-date">检查日期</label>
                  {showPartialTextDate ? (
                    <button
                      type="button"
                      className="text-button"
                      style={{ fontSize: 13 }}
                      onClick={() => {
                        setDateInputMode('calendar');
                        setExamDate('');
                      }}
                    >
                      改为精确到日
                    </button>
                  ) : isPartialDateString(initialDate) ? (
                    <button
                      type="button"
                      className="text-button"
                      style={{ fontSize: 13 }}
                      onClick={() => {
                        setDateInputMode('partial');
                        setExamDate(initialDate);
                      }}
                    >
                      恢复年月
                    </button>
                  ) : null}
                </div>
                <input
                  id="v4-edit-find-date"
                  type={showPartialTextDate ? 'text' : 'date'}
                  value={examDate}
                  placeholder={showPartialTextDate ? 'YYYY-MM 或 YYYY-MM-DD' : undefined}
                  onChange={(e) => setExamDate(e.target.value)}
                />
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
                  <option value="unknown">待核对</option>
                </select>
              </div>
            </>
          )}

          {target.kind === 'document_only' && (
            <div style={{ display: 'grid', gap: 14 }}>
              <p style={{ margin: 0, color: 'var(--warm-700)' }}>
                你可以缩放或翻页查看整份原始报告；如需修正具体数值或文字，可在成员页面点击对应条目旁的【查看/修改】或【核对原图】。
              </p>
              {canQuickAssign && (
                <div className="v4-soft-surface" style={{ display: 'grid', gap: 10 }}>
                  <strong>确认这份报告属于哪位家人</strong>
                  {target.reportedSubjectName && (
                    <div className="v4-pill v4-pill--info" style={{ justifySelf: 'start' }}>
                      原件登记姓名：{target.reportedSubjectName}
                    </div>
                  )}
                  <div className="v4-field">
                    <label htmlFor="v4-drawer-assign-member">选择成员</label>
                    <select
                      id="v4-drawer-assign-member"
                      value={quickAssignMemberId}
                      onChange={(e) => setQuickAssignMemberId(e.target.value)}
                    >
                      <option value="">请选择所属成员…</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>{m.displayName}（{m.relation}）</option>
                      ))}
                    </select>
                  </div>
                  {target.reportedSubjectName && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minHeight: 44, fontSize: 14, color: 'var(--warm-700)' }}>
                      <input
                        type="checkbox"
                        checked={rememberAlias}
                        onChange={(e) => setRememberAlias(e.target.checked)}
                      />
                      记住报告中的姓名“{target.reportedSubjectName}”
                    </label>
                  )}
                  <button
                    type="button"
                    className="primary-button"
                    disabled={isBusy || !quickAssignMemberId}
                    onClick={() => void handleQuickAssign()}
                  >
                    <UserCheck size={18} /> 确认归属并保存
                  </button>
                </div>
              )}
            </div>
          )}

          {previewPageMismatch && (
            <div className="v4-pill v4-pill--attention">
              未能加载第 {pageNumber} 页原图（当前显示第 {previewResult?.data?.pageNumber} 页），请切回正确页后再保存
            </div>
          )}

          {!previewPageMismatch && previewError && target.kind !== 'document_only' && (
            <div className="v4-pill v4-pill--attention">
              当前尚未加载第 {pageNumber} 页原图（{previewError}），暂不可保存修改
            </div>
          )}

          {!previewPageMismatch && !previewError && (isPreviewImgError || (currentPreviewMatched && preview && !hasValidPreviewUrl)) && target.kind !== 'document_only' && (
            <div className="v4-pill v4-pill--attention">
              原图图片加载失败，为防止盲改数据，当前暂不可保存修改
            </div>
          )}

          {!previewPageMismatch && !previewError && !isPreviewImgError && !(currentPreviewMatched && preview && !hasValidPreviewUrl) && !isTargetPageDecoded && target.kind !== 'document_only' && targetPageNumber !== null && (
            <div className="v4-pill v4-pill--attention" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <span>
                {pageNumber !== targetPageNumber
                  ? `请先切回第 ${targetPageNumber} 页成功查看原图后再保存核对结果`
                  : `正在等待第 ${targetPageNumber} 页原图加载完成，请对照原图后再保存`}
              </span>
              {pageNumber !== targetPageNumber && (
                <button
                  type="button"
                  className="text-button"
                  style={{ fontSize: 13 }}
                  onClick={() => setPageNumber(targetPageNumber)}
                >
                  切回第 {targetPageNumber} 页
                </button>
              )}
            </div>
          )}

          {saveError && (
            <div className="v4-pill v4-pill--urgent">{saveError}</div>
          )}

          <SmoothDisclosure open={confirmDiscard}>
            <div ref={discardConfirmRef} className="v4-delete-confirm">
              <p>修改尚未保存，确定放弃当前更改吗？</p>
              <div className="button-row">
                <button type="button" className="secondary-button" disabled={isBusy} onClick={() => setConfirmDiscard(false)}>
                  继续编辑
                </button>
                <button type="button" className="secondary-button danger-text" disabled={isBusy} onClick={onClose}>
                  放弃修改并关闭
                </button>
              </div>
            </div>
          </SmoothDisclosure>

          {target.kind !== 'document_only' && (
            <>
              <button
                type="button"
                className="primary-button"
                disabled={isSaveLocked}
                onClick={() => void handleSave()}
              >
                <Check size={18} /> {saving ? '正在保存…' : '保存并标记已核对'}
              </button>

              {!confirmDelete && (
                <button
                  type="button"
                  className="secondary-button danger-text"
                  disabled={isBusy}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={16} /> 删除此条目（未检 / 跨页重复）
                </button>
              )}

              <SmoothDisclosure open={confirmDelete}>
                <div ref={deleteConfirmRef} className="v4-delete-confirm">
                  <p>确认删除这条记录吗？删除后会移出健康档案并清除对应待核提醒（原件报告与原图仍完整保留）。</p>
                  <div className="button-row">
                    <button
                      type="button"
                      className="secondary-button danger-text"
                      disabled={isBusy}
                      onClick={() => void handleDelete()}
                    >
                      <Trash2 size={16} /> {deleting ? '正在删除…' : '确认删除'}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={isBusy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              </SmoothDisclosure>
            </>
          )}
        </aside>
      </div>
    </>
  );
}
