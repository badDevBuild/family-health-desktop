import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  HeartPulse,
  Leaf,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2
} from 'lucide-react';
import {
  stripRedundantTrailingUnit,
  type V4ActionItemView,
  type V4AttentionItemView,
  type V4ClinicalFindingView,
  type V4LabResultView,
  type V4LabTrendPointView,
  type V4LabTrendSeriesView,
  type V4MemberOverview
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { BodyHealthMap } from './BodyHealthMap.js';
import { ReferenceRangeGauge, SystemStatusDistributionBar, TrendLineChart } from './HealthCharts.js';
import { LifestyleGuideTab } from './LifestyleGuideTab.js';
import { SystemsDetailTab } from './SystemsDetailTab.js';
import { TimelineTab } from './TimelineTab.js';
import {
  abnormalFlagLabel,
  abnormalFlagPillClass,
  FINDING_KIND_LABELS,
  mergeAssessmentSystems,
  resolveSourceRefLabels,
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_ORDER,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';
import {
  humanizeErrorMessage,
  localTodayIso,
  normalizeDateInput,
  scrollIntoViewSafe,
  SmoothDisclosure,
  useSlidingIndicator
} from './v4-motion.js';

export type OverviewSubtab = 'overview' | 'systems' | 'timeline' | 'lifestyle';

export interface OverviewNoteDraft {
  kind: string;
  date: string;
  content: string;
}

export interface OverviewPageProps {
  overview: V4MemberOverview;
  viewTab: OverviewSubtab;
  onChangeViewTab(tab: OverviewSubtab): void;
  isSwitching?: boolean;
  noteDrafts?: Record<string, OverviewNoteDraft>;
  onUpdateNoteDraft?(memberId: string, draft: OverviewNoteDraft): void;
  onClearNoteDraftIfUnchanged?(
    memberId: string,
    submittedContent: string,
    submittedDate: string,
    submittedKind: string
  ): void;
  onRefresh(): void;
  onTriggerAssessment(): void;
  onOpenEditDrawer(target: AttentionEditTarget): void;
  onOpenDocuments(): void;
  onAskAiAboutMetric?(metricName: string): void;
  onToast?(message: string): void;
  focusNoteRequest?: { id: number; memberId: string; noteId: string } | null;
}

function selectHighlightTrends(trends: readonly V4LabTrendSeriesView[]): V4LabTrendSeriesView[] {
  const numericMulti = trends.filter(
    (t) => t.points.length >= 2 && t.points.filter((p) => p.numericValue !== null).length >= 2
  );
  const picked: V4LabTrendSeriesView[] = [];
  const seenConcepts = new Set<string>();

  for (const t of numericMulti) {
    const key = t.canonicalCode ?? t.displayName;
    if (seenConcepts.has(key)) continue;
    seenConcepts.add(key);
    picked.push(t);
    if (picked.length >= 4) break;
  }
  return picked;
}

function shortenFactChip(raw: string): string {
  const clean = raw.replace(/\[[^\]]+\]/g, '').trim();
  return clean.length <= 24 ? clean : `${clean.slice(0, 23)}…`;
}

function findingSeverityText(f: V4ClinicalFindingView): string {
  if (f.needsAttention || f.severityHint === 'unknown') return '待核对';
  if (f.severityHint === 'urgent') return '建议就医';
  if (f.severityHint === 'attention') return '需关注';
  return '正常';
}

const ATTENTION_KIND_LABELS: Record<V4AttentionItemView['itemType'], string> = {
  lab_result: '检验指标',
  clinical_finding: '临床检查',
  needs_member: '确认归属',
  document_meta: '报告信息'
};

export function OverviewPage({
  overview,
  viewTab,
  onChangeViewTab,
  isSwitching = false,
  noteDrafts,
  onUpdateNoteDraft,
  onClearNoteDraftIfUnchanged,
  onRefresh,
  onTriggerAssessment,
  onOpenEditDrawer,
  onOpenDocuments,
  onAskAiAboutMetric,
  onToast,
  focusNoteRequest
}: OverviewPageProps) {
  const snap = overview.publishedAssessment;
  const sortedSystems = mergeAssessmentSystems(snap?.systems ?? []).sort((a, b) => {
    const wa = STATUS_SORT_WEIGHT[a.status] ?? 9;
    const wb = STATUS_SORT_WEIGHT[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    const ia = SYSTEM_ORDER.indexOf(a.systemId);
    const ib = SYSTEM_ORDER.indexOf(b.systemId);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const attentionSystemCount = sortedSystems.filter((s) => s.status === 'attention' || s.status === 'urgent').length;
  const docCount = overview.documents?.length ?? overview.member.documentCount;
  const lifestyleCount = snap?.lifestyleGuide?.items.length
    ?? overview.actions.filter((a) => a.domain === 'lifestyle').length;

  const bridge = getDesktopV4Bridge();
  const shellRef = useRef<HTMLDivElement | null>(null);
  const subtabsRef = useRef<HTMLElement | null>(null);
  const slidingThumb = useSlidingIndicator(
    subtabsRef,
    viewTab,
    `${attentionSystemCount}:${docCount}:${lifestyleCount}`
  );
  const [selectedSystem, setSelectedSystem] = useState<{ memberId: string; systemId: string } | null>(null);
  const [pendingDetailFocus, setPendingDetailFocus] = useState(false);
  const [attentionListMemberId, setAttentionListMemberId] = useState<string | null>(null);
  const [summaryDetailMemberId, setSummaryDetailMemberId] = useState<string | null>(null);
  const [expandedActionIds, setExpandedActionIds] = useState<Record<string, boolean>>({});
  const [optimisticActionStatus, setOptimisticActionStatus] = useState<Record<string, V4ActionItemView['status']>>({});
  const [factTabChoice, setFactTabChoice] = useState<{ memberId: string; tab: 'findings' | 'labs' | 'notes' }>({
    memberId: overview.member.id,
    tab: 'findings'
  });
  const [trendsExpandedMemberId, setTrendsExpandedMemberId] = useState<string | null>(null);
  const [localNoteDrafts, setLocalNoteDrafts] = useState<Record<string, OverviewNoteDraft>>({});
  const [savingNote, setSavingNote] = useState(false);
  const [pendingDeleteNote, setPendingDeleteNote] = useState<{ memberId: string; noteId: string } | null>(null);
  const [deletingNoteId, setDeletingNoteId] = useState<string | null>(null);
  const [appliedFocusNoteReqId, setAppliedFocusNoteReqId] = useState<number | null>(null);
  const [highlightedNote, setHighlightedNote] = useState<{ memberId: string; noteId: string } | null>(null);
  const noteCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  if (focusNoteRequest && focusNoteRequest.memberId === overview.member.id && focusNoteRequest.id !== appliedFocusNoteReqId) {
    setAppliedFocusNoteReqId(focusNoteRequest.id);
    setFactTabChoice({ memberId: overview.member.id, tab: 'notes' });
    setHighlightedNote({ memberId: overview.member.id, noteId: focusNoteRequest.noteId });
  }

  useEffect(() => {
    if (!highlightedNote || highlightedNote.memberId !== overview.member.id) return undefined;
    const targetId = highlightedNote.noteId;
    const targetMemberId = highlightedNote.memberId;
    const raf = window.requestAnimationFrame(() => {
      const el = noteCardRefs.current.get(targetId);
      if (el) {
        scrollIntoViewSafe(el);
      }
    });
    const timer = window.setTimeout(() => {
      setHighlightedNote((cur) => (cur && cur.memberId === targetMemberId && cur.noteId === targetId ? null : cur));
    }, 4200);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [highlightedNote, overview.member.id, overview.notes]);

  useEffect(() => {
    const el = shellRef.current;
    if (el) {
      el.inert = isSwitching;
    }
  }, [isSwitching]);

  const effectiveNoteDrafts = noteDrafts ?? localNoteDrafts;
  const effectiveNoteDraftsRef = useRef(effectiveNoteDrafts);
  useEffect(() => {
    effectiveNoteDraftsRef.current = effectiveNoteDrafts;
  }, [effectiveNoteDrafts]);

  const showSummaryDetail = summaryDetailMemberId === overview.member.id;
  const setShowSummaryDetail = (updater: boolean | ((v: boolean) => boolean)) => {
    setSummaryDetailMemberId((cur) => {
      const prev = cur === overview.member.id;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      return next ? overview.member.id : null;
    });
  };
  const factTab = factTabChoice.memberId === overview.member.id ? factTabChoice.tab : 'findings';
  const setFactTab = (tab: 'findings' | 'labs' | 'notes') => {
    setFactTabChoice({ memberId: overview.member.id, tab });
  };
  const pendingDeleteNoteId = pendingDeleteNote?.memberId === overview.member.id ? pendingDeleteNote.noteId : null;
  const setPendingDeleteNoteId = (noteId: string | null) => {
    setPendingDeleteNote(noteId ? { memberId: overview.member.id, noteId } : null);
  };

  const currentDraft: OverviewNoteDraft = effectiveNoteDrafts[overview.member.id] ?? {
    kind: '居家自测',
    date: localTodayIso(),
    content: ''
  };

  const updateDraft = (patch: Partial<OverviewNoteDraft>, targetMemberId = overview.member.id) => {
    const existing = effectiveNoteDraftsRef.current[targetMemberId] ?? {
      kind: '居家自测',
      date: localTodayIso(),
      content: ''
    };
    const next: OverviewNoteDraft = { ...existing, ...patch };
    effectiveNoteDraftsRef.current = {
      ...effectiveNoteDraftsRef.current,
      [targetMemberId]: next
    };
    if (onUpdateNoteDraft) {
      onUpdateNoteDraft(targetMemberId, next);
    } else {
      setLocalNoteDrafts((prev) => ({
        ...prev,
        [targetMemberId]: { ...(prev[targetMemberId] ?? existing), ...patch }
      }));
    }
  };

  const selectedSystemId = selectedSystem?.memberId === overview.member.id ? selectedSystem.systemId : null;
  const showAttentionList = attentionListMemberId === overview.member.id && overview.openAttentions.length > 0;
  const showAllTrends = trendsExpandedMemberId === overview.member.id;

  const openAttentionItem = (att: V4AttentionItemView) => {
    if (att.itemType === 'needs_member') {
      onOpenDocuments();
      return;
    }
    if (att.itemType === 'lab_result' && att.targetId) {
      const lab = overview.labResults.find((l) => l.id === att.targetId);
      if (lab) {
        onOpenEditDrawer({ kind: 'lab_result', item: lab });
        return;
      }
    }
    if (att.itemType === 'clinical_finding' && att.targetId) {
      const finding = overview.clinicalFindings.find((f) => f.id === att.targetId);
      if (finding) {
        onOpenEditDrawer({ kind: 'clinical_finding', item: finding });
        return;
      }
    }
    onOpenEditDrawer({
      kind: 'document_only',
      documentId: att.documentId,
      title: att.title,
      pageNumber: att.pageNumber
    });
  };

  const toggleAction = async (act: V4ActionItemView) => {
    const currentStatus = optimisticActionStatus[act.id] ?? act.status;
    const nextStatus: V4ActionItemView['status'] = currentStatus === 'completed' ? 'open' : 'completed';
    setOptimisticActionStatus((prev) => ({ ...prev, [act.id]: nextStatus }));
    const res = await bridge.updateAction({ actionId: act.id, status: nextStatus });
    if (!res.ok) {
      setOptimisticActionStatus((prev) => ({ ...prev, [act.id]: currentStatus }));
      onToast?.(res.error.message || '更新复查清单状态失败');
      return;
    }
    onToast?.(nextStatus === 'completed' ? `已完成：${act.title}` : `已恢复待办：${act.title}`);
    onRefresh();
  };

  const handleAddNote = async () => {
    const targetMemberId = overview.member.id;
    const submittedContent = currentDraft.content;
    const submittedDate = currentDraft.date;
    const submittedKind = currentDraft.kind;
    const trimmed = submittedContent.trim();
    if (!trimmed) return;
    setSavingNote(true);
    try {
      const normalized = normalizeDateInput(submittedDate);
      const res = await bridge.saveNote({
        memberId: targetMemberId,
        kind: submittedKind,
        effectiveDate: normalized || null,
        content: trimmed
      });
      if (res.ok) {
        if (onClearNoteDraftIfUnchanged) {
          onClearNoteDraftIfUnchanged(targetMemberId, submittedContent, submittedDate, submittedKind);
        } else {
          const latest = effectiveNoteDraftsRef.current[targetMemberId];
          if (
            !latest
            || (latest.content === submittedContent && latest.date === submittedDate && latest.kind === submittedKind)
          ) {
            updateDraft({ content: '', date: localTodayIso() }, targetMemberId);
          }
        }
        onToast?.('已添加一条个人记录');
        onRefresh();
      } else {
        onToast?.(res.error.message || '保存个人记录失败');
      }
    } finally {
      setSavingNote(false);
    }
  };

  const handleConfirmDeleteNote = async (noteId: string) => {
    setDeletingNoteId(noteId);
    try {
      const res = await bridge.deleteNote(noteId);
      setPendingDeleteNoteId(null);
      if (res.ok) {
        onToast?.('已删除该条个人记录');
        onRefresh();
      } else {
        onToast?.(res.error.message || '删除记录失败');
      }
    } finally {
      setDeletingNoteId(null);
    }
  };

  const findSourceLabForPoint = (pt: V4LabTrendPointView, series: V4LabTrendSeriesView): V4LabResultView | undefined => {
    if (pt.sourceLabIds && pt.sourceLabIds.length > 0) {
      for (const labId of pt.sourceLabIds) {
        const exact = overview.labResults.find((l) => l.id === labId);
        if (exact) return exact;
      }
    }
    if (pt.sourceDocIds.length === 0) return undefined;
    const sameDocAndName = overview.labResults.filter(
      (l) => pt.sourceDocIds.includes(l.documentId)
        && ((series.canonicalCode && l.canonicalCode === series.canonicalCode)
          || l.displayName === series.displayName
          || l.rawName === series.displayName)
    );
    return sameDocAndName.find((l) => l.valueText.trim() === pt.valueText.trim()) ?? sameDocAndName[0];
  };

  const openSystemDetail = (systemId?: string) => {
    if (systemId) {
      setSelectedSystem({ memberId: overview.member.id, systemId });
    }
    setPendingDetailFocus(true);
    onChangeViewTab('systems');
    scrollIntoViewSafe(subtabsRef.current, { block: 'start' });
  };

  const reviewAndWatchActions = overview.actions.filter((a) => a.domain !== 'lifestyle');
  // 保持行位置稳定：不因刚刚打勾而立刻跳到底部，让长辈明确感知刚才勾选的那一项
  const sidebarActions = reviewAndWatchActions.length > 0 ? reviewAndWatchActions : overview.actions;
  const effectiveStatus = (act: V4ActionItemView) => optimisticActionStatus[act.id] ?? act.status;
  const doneActionsCount = sidebarActions.filter((a) => effectiveStatus(a) === 'completed').length;
  const actionsPct = sidebarActions.length > 0 ? Math.round((doneActionsCount / sidebarActions.length) * 100) : 0;

  const highlightTrends = selectHighlightTrends(overview.labTrends);
  const multiPointTrends = overview.labTrends.filter((t) => t.points.length >= 2);
  const visibleTrends = showAllTrends ? multiPointTrends : multiPointTrends.slice(0, 6);
  const isAssessing = overview.assessmentJobStatus === 'running';
  const hasAnyClinicalData = overview.member.documentCount > 0 || overview.clinicalFindings.length > 0 || overview.labResults.length > 0;

  return (
    <div
      ref={shellRef}
      aria-busy={isSwitching || undefined}
      className={`page-stack v4-overview-shell ${isSwitching ? 'is-switching' : ''}`}
    >
      <div className="welcome-row">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 style={{ margin: 0 }}>{overview.member.displayName} 的健康档案</h1>
            <span className="v4-pill v4-pill--info">{overview.member.relation}</span>
          </div>
          <p style={{ marginTop: 6 }}>
            已整理 {overview.member.documentCount} 份资料 · {overview.labResults.length} 项检验 · {overview.clinicalFindings.length} 条检查记录
          </p>
        </div>
        {overview.member.documentCount > 0 && (
          <div className="button-row">
            <button
              type="button"
              className="primary-button"
              disabled={isAssessing}
              onClick={onTriggerAssessment}
            >
              <RefreshCw size={18} className={isAssessing ? 'v4-spin' : undefined} />
              {isAssessing ? '正在更新解读…' : (snap ? '更新综合解读' : '生成综合解读')}
            </button>
          </div>
        )}
      </div>

      {/* 四视图导航条（GPU 顺滑分段滑块） */}
      <nav
        ref={subtabsRef}
        className={`v4-subtabs ${slidingThumb.ready ? 'has-thumb' : ''}`}
        aria-label="健康档案视图"
      >
        {slidingThumb.ready && (
          <span className="v4-subtabs__thumb" aria-hidden="true" style={slidingThumb.style} />
        )}
        <button
          type="button"
          data-segment-key="overview"
          className={`v4-subtab-btn ${viewTab === 'overview' ? 'is-active' : ''}`}
          onClick={() => onChangeViewTab('overview')}
        >
          <HeartPulse size={17} />
          <span>健康总览</span>
        </button>
        <button
          type="button"
          data-segment-key="systems"
          className={`v4-subtab-btn ${viewTab === 'systems' ? 'is-active' : ''}`}
          onClick={() => onChangeViewTab('systems')}
        >
          <Activity size={17} />
          <span>身体系统</span>
          {attentionSystemCount > 0 && <em className="v4-subtab-badge">{attentionSystemCount} 关注</em>}
        </button>
        <button
          type="button"
          data-segment-key="timeline"
          className={`v4-subtab-btn ${viewTab === 'timeline' ? 'is-active' : ''}`}
          onClick={() => onChangeViewTab('timeline')}
        >
          <CalendarClock size={17} />
          <span>检查时间轴</span>
          {docCount > 0 && <em className="v4-subtab-badge">{docCount}</em>}
        </button>
        <button
          type="button"
          data-segment-key="lifestyle"
          className={`v4-subtab-btn ${viewTab === 'lifestyle' ? 'is-active' : ''}`}
          onClick={() => onChangeViewTab('lifestyle')}
        >
          <Leaf size={17} />
          <span>日常生活指南</span>
          {lifestyleCount > 0 && <em className="v4-subtab-badge">{lifestyleCount}</em>}
        </button>
      </nav>

      {/* 唯一一条轻量免责与待核对入口 */}
      <div className="v4-disclaimer-bar">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldAlert size={16} style={{ flex: '0 0 auto', color: 'var(--primary-dark)' }} />
          <span>仅供家庭健康整理与就医参考，不替代医生面诊、诊断或处方（不含中药调理）。</span>
        </span>
        {overview.openAttentions.length > 0 && (
          <button
            type="button"
            className="text-button"
            aria-expanded={showAttentionList}
            onClick={() => {
              setAttentionListMemberId((prev) => (prev === overview.member.id ? null : overview.member.id));
            }}
          >
            <AlertCircle size={16} />
            <span>
              {showAttentionList ? '收起待核对清单' : `${overview.openAttentions.length} 项建议对照原图核对`}
            </span>
            <ChevronDown size={15} className={`v4-chevron ${showAttentionList ? 'is-rotated' : ''}`} />
          </button>
        )}
      </div>

      <SmoothDisclosure open={showAttentionList} role="region" ariaLabel="待对照原图核对清单">
        <section className="v4-attention-panel">
          <div className="v4-attention-panel__head">
            <div>
              <strong>待对照原图核对（{overview.openAttentions.length} 项）</strong>
              <p>点击右侧按钮可左图右表核对原件，确认无误或微调后点“保存并标记已核对”即完成该项。</p>
            </div>
            <button
              type="button"
              className="secondary-button"
              style={{ fontSize: 14 }}
              onClick={() => setAttentionListMemberId(null)}
            >
              收起
            </button>
          </div>
          <div className="v4-attention-list">
            {overview.openAttentions.map((att) => {
              const sourceDoc = overview.documents?.find((d) => d.id === att.documentId);
              const sourceLabel = sourceDoc?.title ?? sourceDoc?.displayName ?? '原件报告';
              return (
                <div key={att.id} className="v4-attention-row">
                  <div className="v4-attention-row__info">
                    <div className="button-row" style={{ alignItems: 'center' }}>
                      <span className="v4-pill v4-pill--attention">
                        {ATTENTION_KIND_LABELS[att.itemType]}
                      </span>
                      <strong style={{ fontSize: 16, color: 'var(--warm-900)' }}>{att.title}</strong>
                      <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                        {sourceLabel} · 第 {att.pageNumber} 页{att.regionHint ? `（${att.regionHint}）` : ''}
                      </span>
                    </div>
                    <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-700)', lineHeight: 1.6 }}>
                      {att.reason}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="primary-button"
                    style={{ fontSize: 14.5, flexShrink: 0 }}
                    onClick={() => openAttentionItem(att)}
                  >
                    <Edit3 size={16} />
                    {att.itemType === 'needs_member' ? '前往确认归属' : '对照原图核对'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </SmoothDisclosure>

      {snap?.isOutdated && (
        <div className="v4-outdated-banner">
          <span>
            {isAssessing
              ? '正在为您重新综合梳理近期报告，新结论生成后会自动展示。'
              : '已有新检查或核对结果加入，点击右侧即可同步更新综合解读。'}
          </span>
          <button type="button" className="primary-button" disabled={isAssessing} onClick={onTriggerAssessment}>
            {isAssessing ? <RefreshCw size={16} className="v4-spin" /> : <Sparkles size={16} />}
            {isAssessing ? '正在更新解读…' : '立即更新'}
          </button>
        </div>
      )}

      {overview.assessmentJobError && (
        <div className="v4-outdated-banner" style={{ background: 'var(--alert-bg)', borderColor: '#f0c2b4', color: '#7b2f1b' }}>
          <span>{humanizeErrorMessage(overview.assessmentJobError)}</span>
          <button type="button" className="secondary-button" disabled={isAssessing} onClick={onTriggerAssessment}>
            <RefreshCw size={16} className={isAssessing ? 'v4-spin' : undefined} /> 重新尝试
          </button>
        </div>
      )}

      {viewTab === 'systems' && (
        <div key={`tab-systems-${overview.member.id}`} className="v4-panel-enter">
          <SystemsDetailTab
            overview={overview}
            selectedSystemId={selectedSystemId}
            shouldFocusHeading={pendingDetailFocus}
            onDidFocusHeading={() => setPendingDetailFocus(false)}
            onSelectSystem={(sid) => setSelectedSystem({ memberId: overview.member.id, systemId: sid })}
            onOpenEditDrawer={onOpenEditDrawer}
            onTriggerAssessment={onTriggerAssessment}
            {...(onAskAiAboutMetric ? { onAskAiAboutMetric } : {})}
          />
        </div>
      )}

      {viewTab === 'timeline' && (
        <div key={`tab-timeline-${overview.member.id}`} className="v4-panel-enter">
          <TimelineTab overview={overview} onOpenEditDrawer={onOpenEditDrawer} />
        </div>
      )}

      {viewTab === 'lifestyle' && (
        <div key={`tab-lifestyle-${overview.member.id}`} className="v4-panel-enter">
          <LifestyleGuideTab overview={overview} onTriggerAssessment={onTriggerAssessment} />
        </div>
      )}

      {viewTab === 'overview' && (
        <div key={`tab-overview-${overview.member.id}`} className="v4-panel-enter" style={{ display: 'grid', gap: 24 }}>
          {/* 第一屏：左侧交互式人体健康图谱，右侧比例条 + 核心结论 + 复查清单 */}
          <div className="v4-two-col">
            <section className="v4-hero-card">
              {snap ? (
                <>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <span className="v4-pill v4-pill--normal">
                      {snap.reviewStatus === 'legacy_imported' ? '已保留旧版健康解读' : '最新健康解读'}
                    </span>
                    <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                      更新于 {snap.publishedAt.slice(0, 10)}
                    </span>
                  </div>

                  <h2 style={{ fontSize: 21 }}>{snap.overview.headline}</h2>
                  <SystemStatusDistributionBar systems={sortedSystems} onFilterClick={openSystemDetail} />

                  {sortedSystems.length > 0 && (
                    <BodyHealthMap
                      systems={sortedSystems}
                      member={overview.member}
                      onSelectSystem={openSystemDetail}
                    />
                  )}

                  {snap.overview.limitations.length > 0 && (
                    <div className="v4-pill v4-pill--attention" style={{ justifySelf: 'start' }}>
                      提示：{snap.overview.limitations.join('；')}
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      className="text-button"
                      style={{ padding: 0 }}
                      aria-expanded={showSummaryDetail}
                      onClick={() => setShowSummaryDetail((v) => !v)}
                    >
                      <ChevronDown size={16} className={`v4-chevron ${showSummaryDetail ? 'is-rotated' : ''}`} />
                      {showSummaryDetail ? '收起完整文字综述' : '展开完整文字综述'}
                    </button>
                    <SmoothDisclosure open={showSummaryDetail}>
                      <div className="v4-soft-surface v4-soft-surface--prose">
                        <p style={{ margin: 0, lineHeight: 1.75 }}>{snap.overview.summary}</p>
                        {snap.crossSystemInsights.length > 0 && snap.crossSystemInsights.map((ci) => (
                          <div key={ci.id} style={{ fontSize: 14, color: 'var(--warm-700)' }}>
                            <strong>跨系统联系（参考）：{ci.title}</strong> — {ci.summary}
                          </div>
                        ))}
                      </div>
                    </SmoothDisclosure>
                  </div>
                </>
              ) : (
                <>
                  <h2>尚未生成综合健康解读</h2>
                  <p>
                    {overview.member.documentCount === 0
                      ? '请先上传体检报告、化验单或检查图片，系统整理后即可生成身体图谱与通俗解读。'
                      : '已收集好检查数据，点击上方【生成综合解读】即可生成身体图谱与趋势解读。'}
                  </p>
                  {overview.member.documentCount === 0 && (
                    <div className="button-row">
                      <button type="button" className="primary-button" onClick={onOpenDocuments}>
                        <Plus size={18} /> 前往上传第一份报告
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>

            <aside className="panel">
              <div className="panel__heading">
                <h3>复查与就医安排</h3>
                {sidebarActions.length > 0 && (
                  <span className={`v4-pill ${doneActionsCount > 0 ? 'v4-pill--normal' : 'v4-pill--neutral'}`}>
                    {doneActionsCount > 0 ? `已完成 ${doneActionsCount}/${sidebarActions.length}` : `${sidebarActions.length} 项`}
                  </span>
                )}
              </div>
              {sidebarActions.length > 0 && (
                <div className="v4-progress-track" aria-hidden="true">
                  <div
                    className="v4-progress-fill"
                    style={{ transform: `scaleX(${actionsPct / 100})` }}
                  />
                </div>
              )}
              {sidebarActions.length === 0 ? (
                <p style={{ color: 'var(--warm-600)', marginBottom: 0 }}>
                  生成综合解读后，复查时间与就诊清单会展示在这里。
                </p>
              ) : (
                <div style={{ marginTop: 8 }}>
                  {sidebarActions.map((act) => {
                    const done = effectiveStatus(act) === 'completed';
                    const isOpen = Boolean(expandedActionIds[act.id]);
                    const actionSourceLabels = resolveSourceRefLabels(act.sourceRefs, snap?.sourceRefMap, overview.documents);
                    return (
                      <div key={act.id} className={`v4-action-row ${done ? 'is-done' : ''}`}>
                        <button
                          type="button"
                          className="v4-check-btn"
                          aria-label={done ? `取消完成 ${act.title}` : `标记完成 ${act.title}`}
                          onClick={() => void toggleAction(act)}
                        >
                          <span className={`v4-check-circle ${done ? 'is-done' : ''}`}>
                            <Check size={14} />
                          </span>
                        </button>
                        <div style={{ minWidth: 0 }}>
                          <button
                            type="button"
                            className="v4-action-title-btn"
                            aria-expanded={isOpen}
                            onClick={() => setExpandedActionIds((prev) => ({ ...prev, [act.id]: !prev[act.id] }))}
                          >
                            <strong style={{ textDecoration: done ? 'line-through' : 'none', color: done ? 'var(--warm-600)' : 'var(--warm-900)' }}>
                              {act.title}
                            </strong>
                            <ChevronDown size={15} className={`v4-chevron ${isOpen ? 'is-rotated' : ''}`} />
                          </button>
                          <div className="v4-kv-row" style={{ marginTop: 4 }}>
                            <span className="v4-kv-chip">{act.timing}</span>
                            {act.department && <span className="v4-kv-chip">{act.department}</span>}
                            {act.userScheduleText && act.userScheduleText !== act.timing && (
                              <span className="v4-kv-chip">安排：{act.userScheduleText}</span>
                            )}
                          </div>
                          <SmoothDisclosure open={isOpen}>
                            <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
                              <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-600)', lineHeight: 1.6 }}>
                                {act.firstStep}
                              </p>
                              {actionSourceLabels.length > 0 && (
                                <div className="v4-kv-row">
                                  {actionSourceLabels.map((label) => (
                                    <span key={label} className="v4-kv-chip">依据：{label}</span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </SmoothDisclosure>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </aside>
          </div>

          {/* 第二屏：关键指标走势与参考区间标尺（2×2 直观图表） */}
          {highlightTrends.length > 0 && (
            <section className="panel" style={{ display: 'grid', gap: 14 }}>
              <div className="panel__heading">
                <h3>关键指标走势一眼看</h3>
                <button type="button" className="text-button" onClick={() => openSystemDetail()}>
                  按器官看全部趋势 <ChevronRight size={16} />
                </button>
              </div>
              <div className="v4-charts-2col">
                {highlightTrends.map((series) => (
                  <article key={series.seriesKey} className="v4-chart-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 16 }}>{series.displayName}</strong>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                          {series.points.length} 次记录
                        </span>
                        {onAskAiAboutMetric && (
                          <button
                            type="button"
                            className="text-button"
                            style={{ fontSize: 13.5 }}
                            onClick={() => onAskAiAboutMetric(series.displayName)}
                          >
                            <Sparkles size={14} /> 问问 AI
                          </button>
                        )}
                      </div>
                    </div>
                    <ReferenceRangeGauge series={series} />
                    <TrendLineChart
                      series={series}
                      canSelectPoint={(pt) => Boolean(findSourceLabForPoint(pt, series))}
                      onSelectPoint={(pt) => {
                        const linked = findSourceLabForPoint(pt, series);
                        if (linked) onOpenEditDrawer({ kind: 'lab_result', item: linked });
                      }}
                    />
                  </article>
                ))}
              </div>
            </section>
          )}

          {/* 第三屏：轻量化身体系统速览矩阵 */}
          {sortedSystems.length > 0 && (
            <section className="panel" style={{ display: 'grid', gap: 14 }}>
              <div className="panel__heading">
                <h3>各身体系统速览</h3>
                <button type="button" className="text-button" onClick={() => openSystemDetail()}>
                  全部系统详解 <ChevronRight size={16} />
                </button>
              </div>
              <div className="organ-grid">
                {sortedSystems.map((sys) => (
                  <button
                    key={sys.systemId}
                    type="button"
                    className="v4-system-card-btn"
                    onClick={() => openSystemDetail(sys.systemId)}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, width: '100%' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <span className={`v4-organ-badge v4-organ-badge--${sys.status}`}>
                          <SystemIcon systemId={sys.systemId} size={17} />
                        </span>
                        <strong style={{ fontSize: 15 }}>{SYSTEM_LABELS[sys.systemId] ?? sys.systemId}</strong>
                      </span>
                      <span className={`v4-pill ${systemStatusPillClass(sys.status)}`}>
                        {systemStatusLabel(sys.status)}
                      </span>
                    </div>
                    <strong style={{ fontSize: 15, color: 'var(--warm-900)', lineHeight: 1.45 }}>{sys.headline}</strong>
                    {sys.keyFacts.length > 0 && (
                      <div className="v4-kv-row">
                        {sys.keyFacts.slice(0, 2).map((fact, idx) => (
                          <span key={idx} className="v4-kv-chip">{shortenFactChip(fact)}</span>
                        ))}
                      </div>
                    )}
                    <span style={{ fontSize: 13, color: 'var(--primary-dark)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                      查看图表与依据 <ChevronRight size={14} />
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* 第四屏：原始检查档案与个人补充记录 */}
          <section className="panel" style={{ display: 'grid', gap: 16 }}>
            {hasAnyClinicalData ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div
                  className="button-row"
                  role="tablist"
                  aria-label="原始档案分类"
                  onKeyDown={(e) => {
                    const order: Array<'findings' | 'labs' | 'notes'> = ['findings', 'labs', 'notes'];
                    const curIdx = order.indexOf(factTab);
                    let nextIdx = -1;
                    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % order.length;
                    else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + order.length) % order.length;
                    else if (e.key === 'Home') nextIdx = 0;
                    else if (e.key === 'End') nextIdx = order.length - 1;
                    if (nextIdx === -1) return;
                    e.preventDefault();
                    const nextTab = order[nextIdx]!;
                    setFactTab(nextTab);
                    const btn = e.currentTarget.querySelector<HTMLButtonElement>(`#v4-archive-tab-${nextTab}`);
                    btn?.focus();
                  }}
                >
                  <button
                    id="v4-archive-tab-findings"
                    type="button"
                    role="tab"
                    tabIndex={factTab === 'findings' ? 0 : -1}
                    aria-selected={factTab === 'findings'}
                    aria-controls="v4-archive-panel-findings"
                    className={`v4-filter-chip ${factTab === 'findings' ? 'is-active' : ''}`}
                    onClick={() => setFactTab('findings')}
                  >
                    临床检查与病历记录 ({overview.clinicalFindings.length})
                  </button>
                  <button
                    id="v4-archive-tab-labs"
                    type="button"
                    role="tab"
                    tabIndex={factTab === 'labs' ? 0 : -1}
                    aria-selected={factTab === 'labs'}
                    aria-controls="v4-archive-panel-labs"
                    className={`v4-filter-chip ${factTab === 'labs' ? 'is-active' : ''}`}
                    onClick={() => setFactTab('labs')}
                  >
                    检验指标与趋势 ({overview.labResults.length})
                  </button>
                  <button
                    id="v4-archive-tab-notes"
                    type="button"
                    role="tab"
                    tabIndex={factTab === 'notes' ? 0 : -1}
                    aria-selected={factTab === 'notes'}
                    aria-controls="v4-archive-panel-notes"
                    className={`v4-filter-chip ${factTab === 'notes' ? 'is-active' : ''}`}
                    onClick={() => setFactTab('notes')}
                  >
                    个人补充与自测 ({overview.notes.length})
                  </button>
                </div>
              </div>
            ) : (
              <div className="panel__heading">
                <h3>个人补充与自测记录</h3>
                <span style={{ fontSize: 14, color: 'var(--warm-600)' }}>可先记下居家血压、过敏史或近期症状，上传报告后会自动一并参考</span>
              </div>
            )}

            {hasAnyClinicalData && factTab === 'findings' && (
              <div
                key="fact-findings"
                id="v4-archive-panel-findings"
                role="tabpanel"
                aria-labelledby="v4-archive-tab-findings"
                className="v4-panel-enter"
              >
                {overview.clinicalFindings.length === 0 ? (
                  <p style={{ color: 'var(--warm-600)', margin: 0 }}>
                    暂无 B 超、CT、胃肠镜或门诊病历记录。
                  </p>
                ) : (
                  <div className="v4-cards-grid">
                    {overview.clinicalFindings.slice(0, 12).map((f) => (
                      <article key={f.id} className="v4-soft-surface" style={{ display: 'grid', gap: 8 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                          <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.needsAttention || f.severityHint === 'attention' || f.severityHint === 'unknown' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                            {findingSeverityText(f)}
                          </span>
                        </div>
                        <strong style={{ fontSize: 16 }}>{f.title}</strong>
                        <div style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                          {f.examDate ?? '日期未标'}{f.bodyPart ? ` · ${f.bodyPart}` : ''}
                        </div>
                        <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-700)', lineHeight: 1.6 }}>
                          {f.impression || f.findings}
                        </p>
                        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ fontSize: 13.5 }}
                            onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                          >
                            <Edit3 size={14} /> {f.needsAttention ? '核对原图' : '查看/修改'}
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            )}

            {hasAnyClinicalData && factTab === 'labs' && (
              <div
                key="fact-labs"
                id="v4-archive-panel-labs"
                role="tabpanel"
                aria-labelledby="v4-archive-tab-labs"
                className="v4-panel-enter"
              >
                {overview.labResults.length === 0 ? (
                  <p style={{ color: 'var(--warm-600)', margin: 0 }}>暂无结构化检验指标。</p>
                ) : (
                  <div style={{ display: 'grid', gap: 18 }}>
                    {visibleTrends.length > 0 && (
                      <div style={{ display: 'grid', gap: 12 }}>
                        <div className="v4-cards-grid">
                          {visibleTrends.map((series) => (
                            <article key={series.seriesKey} className="v4-chart-card">
                              <strong>{series.displayName}</strong>
                              <ReferenceRangeGauge series={series} />
                              <TrendLineChart
                                series={series}
                                canSelectPoint={(pt) => Boolean(findSourceLabForPoint(pt, series))}
                                onSelectPoint={(pt) => {
                                  const linked = findSourceLabForPoint(pt, series);
                                  if (linked) onOpenEditDrawer({ kind: 'lab_result', item: linked });
                                }}
                              />
                            </article>
                          ))}
                        </div>
                        {multiPointTrends.length > 6 && (
                          <div style={{ display: 'flex', justifyContent: 'center' }}>
                            <button
                              type="button"
                              className="secondary-button"
                              onClick={() => setTrendsExpandedMemberId((prev) => (prev === overview.member.id ? null : overview.member.id))}
                            >
                              {showAllTrends ? '收起部分趋势图' : `展开全部 ${multiPointTrends.length} 项趋势图`}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div style={{ overflowX: 'auto' }}>
                      <table className="v4-lab-table">
                        <thead>
                          <tr>
                            <th>检验项目</th>
                            <th>实测值</th>
                            <th>参考范围</th>
                            <th>检查日期</th>
                            <th>状态</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {overview.labResults.map((lab) => (
                            <tr key={lab.id}>
                              <td>
                                <strong>{lab.displayName}</strong>
                                {lab.displayName !== lab.rawName && (
                                  <div style={{ fontSize: 12, color: 'var(--warm-600)' }}>原名：{lab.rawName}</div>
                                )}
                              </td>
                              <td>
                                <strong>{stripRedundantTrailingUnit(lab.valueText, lab.unit)}</strong> {lab.unit ?? ''}
                                {lab.convertedFromUnit && lab.normalizedValue !== null && (
                                  <div style={{ fontSize: 12, color: 'var(--warm-600)' }}>
                                    换算 {lab.normalizedValue} {lab.normalizedUnit}
                                  </div>
                                )}
                              </td>
                              <td>{lab.refText ?? (lab.refLow !== null || lab.refHigh !== null ? `${lab.refLow ?? ''}～${lab.refHigh ?? ''}` : '—')}</td>
                              <td>{lab.examDate ?? '未标日期'}</td>
                              <td>
                                <span className={`v4-pill ${abnormalFlagPillClass(lab.abnormalFlag, lab.needsAttention)}`}>
                                  {abnormalFlagLabel(lab.abnormalFlag, lab.needsAttention)}
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="secondary-button"
                                  style={{ fontSize: 14 }}
                                  onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: lab })}
                                >
                                  <Edit3 size={15} /> {lab.needsAttention ? '核对原图' : '查看/修改'}
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {(!hasAnyClinicalData || factTab === 'notes') && (
              <div
                key="fact-notes"
                id={hasAnyClinicalData ? 'v4-archive-panel-notes' : undefined}
                role={hasAnyClinicalData ? 'tabpanel' : undefined}
                aria-labelledby={hasAnyClinicalData ? 'v4-archive-tab-notes' : undefined}
                className="v4-panel-enter"
                style={{ display: 'grid', gap: 14 }}
              >
                <form
                  className="v4-note-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAddNote();
                  }}
                >
                  <div className="v4-field">
                    <label htmlFor="v4-note-kind">类型</label>
                    <select id="v4-note-kind" value={currentDraft.kind} onChange={(e) => updateDraft({ kind: e.target.value })}>
                      <option value="居家自测">居家自测</option>
                      <option value="当前用药">当前用药</option>
                      <option value="既往史">既往史</option>
                      <option value="过敏史">过敏史</option>
                      <option value="症状与习惯">症状与习惯</option>
                    </select>
                  </div>
                  <div className="v4-field">
                    <label htmlFor="v4-note-date">日期</label>
                    <input
                      id="v4-note-date"
                      type="date"
                      value={currentDraft.date}
                      onChange={(e) => updateDraft({ date: e.target.value })}
                    />
                  </div>
                  <div className="v4-field v4-note-form__content">
                    <label htmlFor="v4-note-content">记录内容</label>
                    <input
                      id="v4-note-content"
                      value={currentDraft.content}
                      onChange={(e) => updateDraft({ content: e.target.value })}
                      placeholder="例如：清晨血压 128/80，或对青霉素过敏"
                    />
                  </div>
                  <button
                    type="submit"
                    className="primary-button"
                    style={{ alignSelf: 'end' }}
                    disabled={savingNote || !currentDraft.content.trim()}
                  >
                    <Plus size={18} /> 添加记录
                  </button>
                </form>

                {overview.notes.length === 0 ? (
                  <p style={{ color: 'var(--warm-600)', margin: 0 }}>暂无个人补充记录。</p>
                ) : (
                  <div style={{ display: 'grid', gap: 10 }}>
                    {overview.notes.map((n) => {
                      const confirmOpen = pendingDeleteNoteId === n.id;
                      const isDeletingThis = deletingNoteId === n.id;
                      const isHighlighted = highlightedNote?.memberId === overview.member.id && highlightedNote.noteId === n.id;
                      return (
                        <div
                          key={n.id}
                          ref={(node) => {
                            if (node) {
                              noteCardRefs.current.set(n.id, node);
                            } else {
                              noteCardRefs.current.delete(n.id);
                            }
                          }}
                          className={`v4-soft-surface${isHighlighted ? ' v4-note-highlight' : ''}`}
                          style={{ display: 'grid', gap: 8 }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                            <div className="button-row" style={{ alignItems: 'center' }}>
                              <span className="v4-pill v4-pill--info">{n.kind}</span>
                              <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>{n.effectiveDate ?? n.createdAt.slice(0, 10)}</span>
                            </div>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label="删除此条个人记录"
                              aria-expanded={confirmOpen}
                              onClick={() => setPendingDeleteNoteId(pendingDeleteNoteId === n.id ? null : n.id)}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                          <p style={{ margin: 0 }}>{n.content}</p>
                          <SmoothDisclosure open={confirmOpen}>
                            <div className="v4-delete-confirm">
                              <p>确认删除这条个人记录吗？删除后将不再参与后续综合解读。</p>
                              <div className="button-row">
                                <button
                                  type="button"
                                  className="secondary-button danger-text"
                                  disabled={isDeletingThis}
                                  onClick={() => void handleConfirmDeleteNote(n.id)}
                                >
                                  <Trash2 size={15} /> {isDeletingThis ? '正在删除…' : '确认删除'}
                                </button>
                                <button
                                  type="button"
                                  className="secondary-button"
                                  disabled={isDeletingThis}
                                  onClick={() => setPendingDeleteNoteId(null)}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          </SmoothDisclosure>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
