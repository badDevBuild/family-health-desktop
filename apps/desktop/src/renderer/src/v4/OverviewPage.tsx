import { useState } from 'react';
import {
  Activity,
  AlertCircle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  FileText,
  HeartPulse,
  Leaf,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2
} from 'lucide-react';
import type {
  V4ActionItemView,
  V4AttentionItemView,
  V4LabResultView,
  V4LabTrendPointView,
  V4LabTrendSeriesView,
  V4MemberOverview
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { BodyHealthMap } from './BodyHealthMap.js';
import { ReferenceRangeGauge, SystemStatusDistributionBar, TrendLineChart } from './HealthCharts.js';
import { LifestyleGuideTab } from './LifestyleGuideTab.js';
import { SystemsDetailTab } from './SystemsDetailTab.js';
import { TimelineTab } from './TimelineTab.js';
import {
  FINDING_KIND_LABELS,
  mergeAssessmentSystems,
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_ORDER,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';

type OverviewSubTab = 'overview' | 'systems' | 'timeline' | 'lifestyle';

export interface OverviewPageProps {
  overview: V4MemberOverview;
  onRefresh(): void;
  onTriggerAssessment(): void;
  onOpenEditDrawer(target: AttentionEditTarget): void;
  onOpenDocuments(): void;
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

const ATTENTION_KIND_LABELS: Record<V4AttentionItemView['itemType'], string> = {
  lab_result: '检验指标',
  clinical_finding: '临床检查',
  needs_member: '确认归属',
  document_meta: '报告信息'
};

export function OverviewPage({
  overview,
  onRefresh,
  onTriggerAssessment,
  onOpenEditDrawer,
  onOpenDocuments
}: OverviewPageProps) {
  const bridge = getDesktopV4Bridge();
  const [viewTab, setViewTab] = useState<OverviewSubTab>('overview');
  const [selectedSystem, setSelectedSystem] = useState<{ memberId: string; systemId: string } | null>(null);
  const [pendingDetailFocus, setPendingDetailFocus] = useState(false);
  const [attentionListMemberId, setAttentionListMemberId] = useState<string | null>(null);
  const [showSummaryDetail, setShowSummaryDetail] = useState(false);
  const [expandedActionIds, setExpandedActionIds] = useState<Record<string, boolean>>({});
  const [factTab, setFactTab] = useState<'findings' | 'labs' | 'notes'>('findings');
  const [trendsExpandedMemberId, setTrendsExpandedMemberId] = useState<string | null>(null);
  const [noteKind, setNoteKind] = useState('居家自测');
  const [noteContent, setNoteContent] = useState('');
  const [noteDate, setNoteDate] = useState('');
  const [savingNote, setSavingNote] = useState(false);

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
    const nextStatus = act.status === 'completed' ? 'open' : 'completed';
    await bridge.updateAction({ actionId: act.id, status: nextStatus });
    onRefresh();
  };

  const handleAddNote = async () => {
    if (!noteContent.trim()) return;
    setSavingNote(true);
    try {
      const res = await bridge.saveNote({
        memberId: overview.member.id,
        kind: noteKind,
        effectiveDate: noteDate.trim() || null,
        content: noteContent.trim()
      });
      if (res.ok) {
        setNoteContent('');
        setNoteDate('');
        onRefresh();
      }
    } finally {
      setSavingNote(false);
    }
  };

  const handleDeleteNote = async (noteId: string) => {
    await bridge.deleteNote(noteId);
    onRefresh();
  };

  const findSourceLabForPoint = (pt: V4LabTrendPointView, series: V4LabTrendSeriesView): V4LabResultView | undefined => {
    if (pt.sourceLabIds && pt.sourceLabIds.length > 0) {
      const exact = overview.labResults.find((l) => pt.sourceLabIds!.includes(l.id));
      if (exact) return exact;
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
    setViewTab('systems');
  };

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

  const reviewAndWatchActions = overview.actions.filter((a) => a.domain !== 'lifestyle');
  const rawSidebarActions = reviewAndWatchActions.length > 0 ? reviewAndWatchActions : overview.actions;
  const sidebarActions = [...rawSidebarActions].sort(
    (a, b) => Number(a.status === 'completed') - Number(b.status === 'completed')
  );
  const doneActionsCount = sidebarActions.filter((a) => a.status === 'completed').length;
  const actionsPct = sidebarActions.length > 0 ? Math.round((doneActionsCount / sidebarActions.length) * 100) : 0;
  const highlightTrends = selectHighlightTrends(overview.labTrends);
  const multiPointTrends = overview.labTrends.filter((t) => t.points.length >= 2);
  const visibleTrends = showAllTrends ? multiPointTrends : multiPointTrends.slice(0, 6);

  return (
    <div className="page-stack">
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
        <div className="button-row">
          <button type="button" className="secondary-button" onClick={onOpenDocuments}>
            <FileText size={18} /> 查看与补充资料
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={overview.assessmentJobStatus === 'running' || overview.member.documentCount === 0}
            onClick={onTriggerAssessment}
          >
            <RefreshCw size={18} />
            {overview.assessmentJobStatus === 'running' ? '正在更新解读…' : (snap ? '更新综合解读' : '生成综合解读')}
          </button>
        </div>
      </div>

      {/* 四视图导航条 */}
      <nav className="v4-subtabs" aria-label="健康档案视图">
        <button
          type="button"
          className={`v4-subtab-btn ${viewTab === 'overview' ? 'is-active' : ''}`}
          onClick={() => setViewTab('overview')}
        >
          <HeartPulse size={17} />
          <span>健康总览</span>
        </button>
        <button
          type="button"
          className={`v4-subtab-btn ${viewTab === 'systems' ? 'is-active' : ''}`}
          onClick={() => setViewTab('systems')}
        >
          <Activity size={17} />
          <span>身体系统</span>
          {attentionSystemCount > 0 && <em className="v4-subtab-badge">{attentionSystemCount} 关注</em>}
        </button>
        <button
          type="button"
          className={`v4-subtab-btn ${viewTab === 'timeline' ? 'is-active' : ''}`}
          onClick={() => setViewTab('timeline')}
        >
          <CalendarClock size={17} />
          <span>检查时间轴</span>
          {docCount > 0 && <em className="v4-subtab-badge">{docCount}</em>}
        </button>
        <button
          type="button"
          className={`v4-subtab-btn ${viewTab === 'lifestyle' ? 'is-active' : ''}`}
          onClick={() => setViewTab('lifestyle')}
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
            {showAttentionList ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </button>
        )}
      </div>

      {showAttentionList && (
        <section className="v4-attention-panel" aria-label="待对照原图核对清单">
          <div className="v4-attention-panel__head">
            <div>
              <strong>待对照原图核对（{overview.openAttentions.length} 项）</strong>
              <p>点击右侧按钮可左图右表核对原件，确认无误或微调后点“保存并标记已核对”即完成该项。</p>
            </div>
            <button
              type="button"
              className="secondary-button"
              style={{ minHeight: 40, fontSize: 14 }}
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
                    <p style={{ margin: 0, fontSize: 14.5, color: 'var(--warm-700)', lineHeight: 1.55 }}>
                      {att.reason}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="primary-button"
                    style={{ minHeight: 44, fontSize: 14.5, flexShrink: 0 }}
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
      )}

      {snap?.isOutdated && (
        <div className="v4-outdated-banner">
          <span>
            已有新核对资料加入，当前仍展示第 {snap.version} 版解读，随时可更新。
          </span>
          <button type="button" className="primary-button" style={{ minHeight: 40 }} onClick={onTriggerAssessment}>
            <Sparkles size={16} /> 立即更新
          </button>
        </div>
      )}

      {overview.assessmentJobError && (
        <div className="v4-pill v4-pill--attention" style={{ padding: '10px 14px' }}>
          上次刷新未完成（{overview.assessmentJobError}），原有综合解读已完整保留。
        </div>
      )}

      {viewTab === 'systems' && (
        <SystemsDetailTab
          overview={overview}
          selectedSystemId={selectedSystemId}
          shouldFocusHeading={pendingDetailFocus}
          onDidFocusHeading={() => setPendingDetailFocus(false)}
          onSelectSystem={(sid) => setSelectedSystem({ memberId: overview.member.id, systemId: sid })}
          onOpenEditDrawer={onOpenEditDrawer}
          onTriggerAssessment={onTriggerAssessment}
        />
      )}

      {viewTab === 'timeline' && (
        <TimelineTab overview={overview} onOpenEditDrawer={onOpenEditDrawer} />
      )}

      {viewTab === 'lifestyle' && (
        <LifestyleGuideTab overview={overview} onTriggerAssessment={onTriggerAssessment} />
      )}

      {viewTab === 'overview' && (
        <>
          {/* 第一屏：左侧交互式人体健康图谱，右侧比例条 + 核心结论 + 复查清单 */}
          <div className="v4-two-col">
            <section className="v4-hero-card">
              {snap ? (
                <>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <span className="v4-pill v4-pill--normal">
                      {snap.reviewStatus === 'legacy_imported'
                        ? '已保留旧版综合解读'
                        : snap.reviewStatus === 'unverified_fallback'
                          ? `第 ${snap.version} 版解读`
                          : `第 ${snap.version} 版解读 · 复核已通过`}
                    </span>
                    <span style={{ fontSize: 13, color: 'var(--warm-400)' }}>
                      更新于 {snap.publishedAt.slice(0, 10)}
                    </span>
                  </div>

                  <h2 style={{ fontSize: 21 }}>{snap.overview.headline}</h2>
                  <SystemStatusDistributionBar systems={sortedSystems} onFilterClick={openSystemDetail} />

                  {sortedSystems.length > 0 && (
                    <BodyHealthMap systems={sortedSystems} onSelectSystem={openSystemDetail} />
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
                      style={{ minHeight: 36, padding: 0 }}
                      onClick={() => setShowSummaryDetail((v) => !v)}
                    >
                      {showSummaryDetail ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      {showSummaryDetail ? '收起完整文字综述' : '展开完整文字综述'}
                    </button>
                    {showSummaryDetail && (
                      <div className="v4-soft-surface" style={{ marginTop: 8, display: 'grid', gap: 10 }}>
                        <p style={{ margin: 0, lineHeight: 1.75 }}>{snap.overview.summary}</p>
                        {snap.crossSystemInsights.length > 0 && snap.crossSystemInsights.map((ci) => (
                          <div key={ci.id} style={{ fontSize: 14, color: 'var(--warm-700)' }}>
                            <strong>跨系统联系（参考）：{ci.title}</strong> — {ci.summary}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <h2>尚未生成综合健康解读</h2>
                  <p>
                    {overview.member.documentCount === 0
                      ? '请先前往“资料与整理”添加体检报告、化验单或检查图片。'
                      : '已收集好检查数据，点击右上角【生成综合解读】即可生成身体图谱与趋势解读。'}
                  </p>
                </>
              )}
            </section>

            <aside className="panel">
              <div className="panel__heading">
                <h3>复查与就医安排</h3>
                <span className={`v4-pill ${doneActionsCount > 0 ? 'v4-pill--normal' : 'v4-pill--neutral'}`}>
                  {doneActionsCount > 0 ? `已完成 ${doneActionsCount}/${sidebarActions.length}` : `${sidebarActions.length} 项`}
                </span>
              </div>
              {sidebarActions.length > 0 && (
                <div className="v4-progress-track" aria-hidden="true">
                  <div className="v4-progress-fill" style={{ width: `${actionsPct}%` }} />
                </div>
              )}
              {sidebarActions.length === 0 ? (
                <p style={{ color: 'var(--warm-600)', marginBottom: 0 }}>
                  生成综合解读后，复查时间与就诊清单会展示在这里。
                </p>
              ) : (
                <div style={{ marginTop: 8 }}>
                  {sidebarActions.map((act) => {
                    const done = act.status === 'completed';
                    const isOpen = Boolean(expandedActionIds[act.id]);
                    return (
                      <div key={act.id} className="v4-action-row">
                        <button
                          type="button"
                          className="v4-check-btn"
                          aria-label={done ? `取消完成 ${act.title}` : `标记完成 ${act.title}`}
                          onClick={() => void toggleAction(act)}
                        >
                          <span className={`v4-check-circle ${done ? 'is-done' : ''}`}>
                            {done && <Check size={14} />}
                          </span>
                        </button>
                        <div style={{ minWidth: 0 }}>
                          <button
                            type="button"
                            className="v4-action-title-btn"
                            onClick={() => setExpandedActionIds((prev) => ({ ...prev, [act.id]: !prev[act.id] }))}
                          >
                            <strong style={{ textDecoration: done ? 'line-through' : 'none', color: done ? 'var(--warm-400)' : 'var(--warm-900)' }}>
                              {act.title}
                            </strong>
                            <ChevronDown size={15} style={{ transform: isOpen ? 'rotate(180deg)' : 'none', transition: '150ms' }} />
                          </button>
                          <div className="v4-kv-row" style={{ marginTop: 4 }}>
                            <span className="v4-kv-chip">{act.timing}</span>
                            {act.department && <span className="v4-kv-chip">{act.department}</span>}
                          </div>
                          {isOpen && (
                            <p style={{ margin: '6px 0 0', fontSize: 14, color: 'var(--warm-600)', lineHeight: 1.6 }}>
                              {act.firstStep}
                            </p>
                          )}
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
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 16 }}>{series.displayName}</strong>
                        <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                          {series.points.length} 次记录
                        </span>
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

          {/* 第三屏：轻量化身体系统速览矩阵（每张只留 1 句结论 + 1-2 个要点胶囊） */}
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
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div className="button-row">
                <button
                  type="button"
                  className={factTab === 'findings' ? 'primary-button' : 'secondary-button'}
                  onClick={() => setFactTab('findings')}
                >
                  临床检查与病历记录 ({overview.clinicalFindings.length})
                </button>
                <button
                  type="button"
                  className={factTab === 'labs' ? 'primary-button' : 'secondary-button'}
                  onClick={() => setFactTab('labs')}
                >
                  检验指标与趋势 ({overview.labResults.length})
                </button>
                <button
                  type="button"
                  className={factTab === 'notes' ? 'primary-button' : 'secondary-button'}
                  onClick={() => setFactTab('notes')}
                >
                  个人补充与自测 ({overview.notes.length})
                </button>
              </div>
            </div>

            {factTab === 'findings' && (
              overview.clinicalFindings.length === 0 ? (
                <p style={{ color: 'var(--warm-600)', margin: 0 }}>
                  暂无影像、病理、出院小结或总检结论等非化验记录。
                </p>
              ) : (
                <div className="v4-cards-grid">
                  {overview.clinicalFindings.slice(0, 12).map((f) => (
                    <article key={f.id} className="v4-soft-surface" style={{ display: 'grid', gap: 8 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                        <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.severityHint === 'attention' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                          {f.severityHint === 'urgent' ? '建议就医' : f.severityHint === 'attention' ? '需关注' : f.severityHint === 'normal' ? '正常' : '待核'}
                        </span>
                      </div>
                      <strong style={{ fontSize: 16 }}>{f.title}</strong>
                      <div style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                        {f.examDate ?? '日期未标'}{f.bodyPart ? ` · ${f.bodyPart}` : ''}
                      </div>
                      <p style={{ margin: 0, fontSize: 14, color: 'var(--warm-700)', lineHeight: 1.55 }}>
                        {f.impression || f.findings}
                      </p>
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ minHeight: 38, fontSize: 13 }}
                          onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                        >
                          <Edit3 size={14} /> 对照原图微调
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )
            )}

            {factTab === 'labs' && (
              overview.labResults.length === 0 ? (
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
                                <div style={{ fontSize: 12, color: 'var(--warm-400)' }}>原名：{lab.rawName}</div>
                              )}
                            </td>
                            <td>
                              <strong>{lab.valueText}</strong> {lab.unit ?? ''}
                              {lab.convertedFromUnit && lab.normalizedValue !== null && (
                                <div style={{ fontSize: 12, color: 'var(--warm-600)' }}>
                                  换算 {lab.normalizedValue} {lab.normalizedUnit}
                                </div>
                              )}
                            </td>
                            <td>{lab.refText ?? (lab.refLow !== null || lab.refHigh !== null ? `${lab.refLow ?? ''}～${lab.refHigh ?? ''}` : '—')}</td>
                            <td>{lab.examDate ?? '未标日期'}</td>
                            <td>
                              {lab.needsAttention ? (
                                <span className="v4-pill v4-pill--attention">待对照核对</span>
                              ) : lab.abnormalFlag === 'high' || lab.abnormalFlag === 'low' || lab.abnormalFlag === 'positive' || lab.abnormalFlag === 'abnormal' ? (
                                <span className="v4-pill v4-pill--urgent">
                                  {lab.abnormalFlag === 'high' ? '偏高' : lab.abnormalFlag === 'low' ? '偏低' : lab.abnormalFlag === 'positive' ? '阳性' : '异常'}
                                </span>
                              ) : (
                                <span className="v4-pill v4-pill--normal">正常</span>
                              )}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="secondary-button"
                                style={{ minHeight: 38, fontSize: 14 }}
                                onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: lab })}
                              >
                                <Edit3 size={15} /> {lab.needsAttention ? '核对原图' : '微调'}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            )}

            {factTab === 'notes' && (
              <div style={{ display: 'grid', gap: 14 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '150px 150px 1fr auto', gap: 10, alignItems: 'end' }}>
                  <div className="v4-field">
                    <label htmlFor="v4-note-kind">类型</label>
                    <select id="v4-note-kind" value={noteKind} onChange={(e) => setNoteKind(e.target.value)}>
                      <option value="居家自测">居家自测</option>
                      <option value="当前用药">当前用药</option>
                      <option value="既往史">既往史</option>
                      <option value="过敏史">过敏史</option>
                      <option value="症状与习惯">症状与习惯</option>
                    </select>
                  </div>
                  <div className="v4-field">
                    <label htmlFor="v4-note-date">日期（可选）</label>
                    <input id="v4-note-date" value={noteDate} onChange={(e) => setNoteDate(e.target.value)} placeholder="YYYY-MM-DD" />
                  </div>
                  <div className="v4-field">
                    <label htmlFor="v4-note-content">记录内容</label>
                    <input id="v4-note-content" value={noteContent} onChange={(e) => setNoteContent(e.target.value)} placeholder="例如：清晨血压 128/80，或对青霉素过敏" />
                  </div>
                  <button type="button" className="primary-button" disabled={savingNote || !noteContent.trim()} onClick={() => void handleAddNote()}>
                    <Plus size={18} /> 添加记录
                  </button>
                </div>

                {overview.notes.length === 0 ? (
                  <p style={{ color: 'var(--warm-600)', margin: 0 }}>暂无个人补充记录。</p>
                ) : (
                  <div style={{ display: 'grid', gap: 10 }}>
                    {overview.notes.map((n) => (
                      <div key={n.id} className="v4-soft-surface" style={{ display: 'grid', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                          <div className="button-row" style={{ alignItems: 'center' }}>
                            <span className="v4-pill v4-pill--info">{n.kind}</span>
                            <span style={{ fontSize: 13, color: 'var(--warm-400)' }}>{n.effectiveDate ?? n.createdAt.slice(0, 10)}</span>
                          </div>
                          <button type="button" className="icon-button" aria-label="删除此条个人记录" onClick={() => void handleDeleteNote(n.id)}>
                            <Trash2 size={16} />
                          </button>
                        </div>
                        <p style={{ margin: 0 }}>{n.content}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
