import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Edit3, RefreshCw, Sparkles } from 'lucide-react';
import type {
  V4AssessmentSystemView,
  V4ClinicalFindingView,
  V4LabResultView,
  V4LabTrendPointView,
  V4LabTrendSeriesView,
  V4MemberOverview
} from '@contracts';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { ReferenceRangeGauge, TrendLineChart } from './HealthCharts.js';
import {
  FINDING_KIND_LABELS,
  mergeAssessmentSystems,
  normalizeRendererSystemId,
  resolveSourceRefLabels,
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_ORDER,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';
import { SmoothDisclosure, scrollIntoViewSafe } from './v4-motion.js';

export interface SystemsDetailTabProps {
  overview: V4MemberOverview;
  selectedSystemId: string | null;
  shouldFocusHeading?: boolean;
  onDidFocusHeading?(): void;
  onSelectSystem(systemId: string): void;
  onOpenEditDrawer(target: AttentionEditTarget): void;
  onTriggerAssessment(): void;
  onAskAiAboutMetric?(metricName: string): void;
}

interface SystemSlot {
  systemId: string;
  assessment: V4AssessmentSystemView | null;
  status: string;
  findings: V4ClinicalFindingView[];
  trends: V4LabTrendSeriesView[];
}

function splitDatedFact(raw: string): { date: string | null; text: string } {
  const m = /^(\d{4}-\d{2}(?:-\d{2})?)\s+(.+)$/.exec(raw.trim());
  if (!m) return { date: null, text: raw };
  return { date: m[1]!, text: m[2]! };
}

function findingSeverityLabel(sev: V4ClinicalFindingView['severityHint'], needsAttention: boolean): string {
  if (needsAttention || sev === 'unknown') return '待核对';
  if (sev === 'urgent') return '建议就医';
  if (sev === 'attention') return '需关注';
  return '正常';
}

export function SystemsDetailTab({
  overview,
  selectedSystemId,
  shouldFocusHeading = false,
  onDidFocusHeading,
  onSelectSystem,
  onOpenEditDrawer,
  onTriggerAssessment,
  onAskAiAboutMetric
}: SystemsDetailTabProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [expandedTextIds, setExpandedTextIds] = useState<Record<string, boolean>>({});
  const [proseMemberSystem, setProseMemberSystem] = useState<{ memberId: string; systemId: string } | null>(null);
  const [expandedMetricSystemId, setExpandedMetricSystemId] = useState<string | null>(null);
  const [highlightedFinding, setHighlightedFinding] = useState<{ memberId: string; id: string } | null>(null);

  useEffect(() => {
    if (shouldFocusHeading) {
      detailHeadingRef.current?.focus();
      onDidFocusHeading?.();
    }
  }, [shouldFocusHeading, onDidFocusHeading]);

  const snap = overview.publishedAssessment;
  const mergedAssessments = mergeAssessmentSystems(snap?.systems ?? []);
  const assessBySys = new Map(mergedAssessments.map((s) => [s.systemId, s]));

  const findingsBySys = new Map<string, V4ClinicalFindingView[]>();
  for (const f of overview.clinicalFindings) {
    const sid = normalizeRendererSystemId(f.systemId);
    const arr = findingsBySys.get(sid) ?? [];
    arr.push(f);
    findingsBySys.set(sid, arr);
  }

  const trendsBySys = new Map<string, V4LabTrendSeriesView[]>();
  for (const t of overview.labTrends) {
    if (t.points.length === 0) continue;
    const rawKeys = t.systemIds.length > 0 ? t.systemIds : ['other'];
    const keys = [...new Set(rawKeys.map((k) => normalizeRendererSystemId(k)))];
    for (const sid of keys) {
      const arr = trendsBySys.get(sid) ?? [];
      if (!arr.some((x) => x.seriesKey === t.seriesKey)) arr.push(t);
      trendsBySys.set(sid, arr);
    }
  }

  const allSystemIds = new Set<string>([
    ...assessBySys.keys(),
    ...findingsBySys.keys(),
    ...trendsBySys.keys()
  ]);

  const slots: SystemSlot[] = [...allSystemIds]
    .map((systemId) => {
      const assessment = assessBySys.get(systemId) ?? null;
      const findings = [...(findingsBySys.get(systemId) ?? [])].sort((a, b) =>
        (b.examDate ?? '').localeCompare(a.examDate ?? '')
      );
      const trends = trendsBySys.get(systemId) ?? [];
      const inferredAbnormal =
        findings.some((f) => f.severityHint === 'urgent')
          ? 'urgent'
          : findings.some((f) => f.severityHint === 'attention') || trends.some((t) => t.hasAbnormal)
            ? 'attention'
            : (findings.length > 0 || trends.length > 0 ? 'normal' : 'no_data');
      return {
        systemId,
        assessment,
        status: assessment?.status ?? inferredAbnormal,
        findings,
        trends
      };
    })
    .filter((slot) => slot.assessment !== null || slot.findings.length > 0 || slot.trends.length > 0)
    .sort((a, b) => {
      const wa = STATUS_SORT_WEIGHT[a.status] ?? 9;
      const wb = STATUS_SORT_WEIGHT[b.status] ?? 9;
      if (wa !== wb) return wa - wb;
      const orderA = SYSTEM_ORDER.indexOf(a.systemId);
      const orderB = SYSTEM_ORDER.indexOf(b.systemId);
      return (orderA === -1 ? 99 : orderA) - (orderB === -1 ? 99 : orderB);
    });

  if (slots.length === 0) {
    return (
      <section className="v4-hero-card">
        <h2>暂无分身体系统资料</h2>
        <p>上传体检报告、化验单或内镜/影像资料后，这里会自动按身体系统呈现指标曲线与检查记录。</p>
      </section>
    );
  }

  const activeSlot = slots.find((s) => s.systemId === selectedSystemId) ?? slots[0]!;
  const showFullProse = proseMemberSystem?.memberId === overview.member.id && proseMemberSystem.systemId === activeSlot.systemId;
  const highlightedFindingId = highlightedFinding?.memberId === overview.member.id ? highlightedFinding.id : null;
  const sourceLabels = activeSlot.assessment
    ? resolveSourceRefLabels(activeSlot.assessment.sourceRefs, snap?.sourceRefMap, overview.documents)
    : [];
  const isAssessing = overview.assessmentJobStatus === 'running';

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

  // 先展示有异常或至少 2 个时间点的重要趋势图；支持按需展开该系统全部指标
  const prioritizedTrends = [...activeSlot.trends].sort((a, b) => {
    if (a.hasAbnormal !== b.hasAbnormal) return a.hasAbnormal ? -1 : 1;
    return b.points.length - a.points.length;
  });
  const showAllMetrics = expandedMetricSystemId === activeSlot.systemId;
  const defaultPriorityTrends = prioritizedTrends.filter((t) => t.hasAbnormal || t.points.length >= 2).slice(0, 6);
  const chartTrends = showAllMetrics
    ? prioritizedTrends
    : (defaultPriorityTrends.length > 0 ? defaultPriorityTrends : prioritizedTrends.slice(0, 4));
  const extraTrendsCount = Math.max(0, prioritizedTrends.length - chartTrends.length);

  return (
    <div className="v4-system-layout">
      <nav className="v4-system-rail" aria-label="身体系统列表">
        {slots.map((slot) => {
          const isActive = slot.systemId === activeSlot.systemId;
          return (
            <button
              key={slot.systemId}
              type="button"
              className={`v4-system-rail__btn ${isActive ? 'is-active' : ''}`}
              onClick={() => {
                setProseMemberSystem(null);
                onSelectSystem(slot.systemId);
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <SystemIcon systemId={slot.systemId} size={16} style={{ color: isActive ? 'var(--primary-dark)' : 'var(--warm-600)' }} />
                  <strong style={{ fontSize: 15 }}>{SYSTEM_LABELS[slot.systemId] ?? slot.systemId}</strong>
                </span>
                <span className={`v4-dot v4-dot--${slot.status}`} aria-label={systemStatusLabel(slot.status)} />
              </div>
              <span style={{ fontSize: 13, color: 'var(--warm-600)', paddingLeft: 24 }}>
                {slot.trends.length} 项指标 · {slot.findings.length} 条记录
              </span>
            </button>
          );
        })}
      </nav>

      <div key={activeSlot.systemId} className="v4-system-detail v4-panel-enter">
        {/* 顶部核心结论 + 1 句建议 + 关键依据速览 */}
        <section className="v4-hero-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className={`v4-organ-badge v4-organ-badge--${activeSlot.status}`}>
                <SystemIcon systemId={activeSlot.systemId} size={22} />
              </span>
              <h2 ref={detailHeadingRef} tabIndex={-1} style={{ margin: 0, outline: 'none' }}>
                {SYSTEM_LABELS[activeSlot.systemId] ?? activeSlot.systemId}
              </h2>
            </div>
            <span className={`v4-pill ${systemStatusPillClass(activeSlot.status)}`}>
              {systemStatusLabel(activeSlot.status)}
            </span>
          </div>

          {activeSlot.assessment ? (
            <>
              <strong style={{ fontSize: 18, color: 'var(--warm-900)', lineHeight: 1.5 }}>
                {activeSlot.assessment.headline}
              </strong>

              {activeSlot.assessment.advice && (
                <div className="v4-system-advice">
                  <strong>下一步建议：</strong>{activeSlot.assessment.advice}
                </div>
              )}

              {activeSlot.assessment.keyFacts.length > 0 && (
                <ul className="v4-keyfact-list v4-keyfact-list--dated">
                  {activeSlot.assessment.keyFacts.map((fact, idx) => {
                    const parsed = splitDatedFact(fact);
                    return (
                      <li key={idx} className="v4-fact-row">
                        {parsed.date && <span className="v4-fact-date">{parsed.date}</span>}
                        <span>{parsed.text}</span>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div>
                <button
                  type="button"
                  className="text-button"
                  aria-expanded={showFullProse}
                  aria-controls={`v4-sys-prose-${uid}`}
                  onClick={() => setProseMemberSystem((cur) =>
                    cur?.memberId === overview.member.id && cur.systemId === activeSlot.systemId
                      ? null
                      : { memberId: overview.member.id, systemId: activeSlot.systemId }
                  )}
                >
                  <ChevronDown size={16} className={`v4-chevron ${showFullProse ? 'is-rotated' : ''}`} />
                  {showFullProse ? '收起文字详情' : '展开通俗详解文字与出处'}
                </button>
                <SmoothDisclosure open={showFullProse} id={`v4-sys-prose-${uid}`}>
                  <div className="v4-soft-surface v4-soft-surface--prose">
                    <p style={{ margin: 0, lineHeight: 1.75 }}>{activeSlot.assessment.summary}</p>
                    {sourceLabels.length > 0 && (
                      <div className="v4-kv-row">
                        <span style={{ fontSize: 13, color: 'var(--warm-600)', alignSelf: 'center' }}>依据原件：</span>
                        {sourceLabels.map((lbl) => (
                          <span key={lbl} className="v4-kv-chip">{lbl}</span>
                        ))}
                      </div>
                    )}
                  </div>
                </SmoothDisclosure>
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <p style={{ margin: 0 }}>已收集该系统原始记录，点击【更新综合解读】生成图示解读。</p>
              <button
                type="button"
                className="primary-button"
                disabled={isAssessing || overview.member.documentCount === 0}
                onClick={onTriggerAssessment}
              >
                {isAssessing ? <RefreshCw size={16} className="v4-spin" /> : <Sparkles size={16} />}
                {isAssessing ? '正在更新解读…' : '更新综合解读'}
              </button>
            </div>
          )}
        </section>

        {/* 图表区：带参考区间的标尺与历年折线 */}
        {chartTrends.length > 0 && (
          <section className="panel" style={{ display: 'grid', gap: 14 }}>
            <div className="panel__heading">
              <h3>指标趋势与参考标尺</h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="v4-pill v4-pill--neutral">
                  共 {activeSlot.trends.length} 项{!showAllMetrics && extraTrendsCount > 0 ? `（优先显示 ${chartTrends.length} 项）` : ''}
                </span>
                {(extraTrendsCount > 0 || showAllMetrics) && (
                  <button
                    type="button"
                    className="secondary-button"
                    style={{ fontSize: 14 }}
                    aria-expanded={showAllMetrics}
                    aria-controls={`v4-sys-charts-${uid}`}
                    onClick={() => setExpandedMetricSystemId(showAllMetrics ? null : activeSlot.systemId)}
                  >
                    {showAllMetrics ? '收起其余指标' : `展开其余 ${extraTrendsCount} 项指标`}
                  </button>
                )}
              </div>
            </div>
            <div id={`v4-sys-charts-${uid}`} className="v4-cards-grid">
              {chartTrends.map((series) => {
                if (series.points.length === 0) return null;
                const last = series.points[series.points.length - 1]!;
                const latestLab = findSourceLabForPoint(last, series);
                return (
                  <article key={series.seriesKey} className="v4-chart-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 16 }}>{series.displayName}</strong>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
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
                        {latestLab && (
                          <button
                            type="button"
                            className="text-button"
                            style={{ fontSize: 14 }}
                            onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: latestLab })}
                          >
                            {latestLab.needsAttention ? '核对原图' : '查看/修改'}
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
                );
              })}
            </div>
          </section>
        )}

        {/* 影像、内镜、病理历程节点条 + 紧凑卡片 */}
        {activeSlot.findings.length > 0 && (
          <section className="panel" style={{ display: 'grid', gap: 14 }}>
            <div className="panel__heading">
              <h3>影像、内镜与病理检查记录 ({activeSlot.findings.length})</h3>
            </div>

            <div className="v4-node-strip" aria-label="历次重要检查节点">
              {activeSlot.findings.slice(0, 6).map((f) => {
                const cardId = `v4-finding-${uid}-${f.id}`;
                const isNodeActive = highlightedFindingId === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    className={`v4-node-chip ${isNodeActive ? 'is-selected' : ''}`}
                    aria-pressed={isNodeActive}
                    aria-controls={cardId}
                    onClick={() => {
                      setHighlightedFinding({ memberId: overview.member.id, id: f.id });
                      setExpandedTextIds((prev) => ({ ...prev, [f.id]: true }));
                      scrollIntoViewSafe(document.getElementById(cardId));
                    }}
                  >
                    <span className={`v4-dot v4-dot--${f.severityHint === 'urgent' ? 'urgent' : f.severityHint === 'attention' ? 'attention' : 'normal'}`} />
                    <span>{f.examDate ?? '日期未标'}</span>
                    <strong>{f.title}</strong>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'grid', gap: 10 }}>
              {activeSlot.findings.map((f) => {
                const cardId = `v4-finding-${uid}-${f.id}`;
                const detailBodyId = `v4-finding-body-${uid}-${f.id}`;
                const isExpanded = Boolean(expandedTextIds[f.id]);
                const isHighlighted = highlightedFindingId === f.id;
                const summaryLine = f.impression || f.findings;
                return (
                  <article key={f.id} id={cardId} className={`v4-soft-surface ${isHighlighted ? 'v4-soft-surface--highlighted' : ''}`} style={{ display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="v4-kv-chip">{f.examDate ?? '日期未标'}</span>
                        <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                        <strong style={{ fontSize: 16 }}>{f.title}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.needsAttention || f.severityHint === 'attention' || f.severityHint === 'unknown' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                          {findingSeverityLabel(f.severityHint, f.needsAttention)}
                        </span>
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ fontSize: 14 }}
                          onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                        >
                          <Edit3 size={14} /> {f.needsAttention ? '核对原图' : '查看/修改'}
                        </button>
                      </div>
                    </div>

                    <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-900)', lineHeight: 1.65 }}>
                      <strong>结论：</strong>{summaryLine}
                    </p>

                    {f.findings && f.impression && f.findings !== f.impression && (
                      <div>
                        <button
                          type="button"
                          className="text-button"
                          style={{ fontSize: 14, padding: 0 }}
                          aria-expanded={isExpanded}
                          aria-controls={detailBodyId}
                          onClick={() => setExpandedTextIds((prev) => ({ ...prev, [f.id]: !prev[f.id] }))}
                        >
                          <ChevronDown size={15} className={`v4-chevron ${isExpanded ? 'is-rotated' : ''}`} />
                          {isExpanded ? '收起检查所见' : '查看完整检查所见与建议'}
                        </button>
                        <SmoothDisclosure open={isExpanded} id={detailBodyId}>
                          <div className="v4-finding-extra">
                            <div><strong>检查所见：</strong>{f.findings}</div>
                            {f.recommendations && <div><strong>原建议：</strong>{f.recommendations}</div>}
                          </div>
                        </SmoothDisclosure>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
