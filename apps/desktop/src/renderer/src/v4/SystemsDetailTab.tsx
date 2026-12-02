import { useState } from 'react';
import { ChevronDown, ChevronRight, Edit3, Sparkles } from 'lucide-react';
import type {
  V4AssessmentSystemView,
  V4ClinicalFindingView,
  V4LabResultView,
  V4LabTrendSeriesView,
  V4MemberOverview
} from '@contracts';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { ReferenceRangeGauge, TrendLineChart } from './HealthCharts.js';
import {
  FINDING_KIND_LABELS,
  resolveSourceRefLabels,
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_ORDER,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';

export interface SystemsDetailTabProps {
  overview: V4MemberOverview;
  selectedSystemId: string | null;
  onSelectSystem(systemId: string): void;
  onOpenEditDrawer(target: AttentionEditTarget): void;
  onTriggerAssessment(): void;
}

interface SystemSlot {
  systemId: string;
  assessment: V4AssessmentSystemView | null;
  status: string;
  findings: V4ClinicalFindingView[];
  trends: V4LabTrendSeriesView[];
}

export function SystemsDetailTab({
  overview,
  selectedSystemId,
  onSelectSystem,
  onOpenEditDrawer,
  onTriggerAssessment
}: SystemsDetailTabProps) {
  const [expandedTextIds, setExpandedTextIds] = useState<Record<string, boolean>>({});
  const [showFullProse, setShowFullProse] = useState(false);

  const snap = overview.publishedAssessment;
  const assessBySys = new Map((snap?.systems ?? []).map((s) => [s.systemId, s]));

  const findingsBySys = new Map<string, V4ClinicalFindingView[]>();
  for (const f of overview.clinicalFindings) {
    const arr = findingsBySys.get(f.systemId) ?? [];
    arr.push(f);
    findingsBySys.set(f.systemId, arr);
  }

  const trendsBySys = new Map<string, V4LabTrendSeriesView[]>();
  for (const t of overview.labTrends) {
    const keys = t.systemIds.length > 0 ? t.systemIds : ['other'];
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
        <p>导入体检报告、化验单或内镜/影像资料后，这里会自动按身体系统呈现指标曲线与检查记录。</p>
      </section>
    );
  }

  const activeSlot = slots.find((s) => s.systemId === selectedSystemId) ?? slots[0]!;
  const sourceLabels = activeSlot.assessment
    ? resolveSourceRefLabels(activeSlot.assessment.sourceRefs, snap?.sourceRefMap, overview.documents)
    : [];

  const findSourceLab = (docIds: readonly string[], series: V4LabTrendSeriesView): V4LabResultView | undefined => {
    const lastDoc = docIds[docIds.length - 1];
    return overview.labResults.find(
      (l) => (l.documentId === lastDoc || docIds.includes(l.documentId))
        && ((series.canonicalCode && l.canonicalCode === series.canonicalCode) || l.displayName === series.displayName || l.rawName === series.displayName)
    );
  };

  // 先展示有异常或至少 2 个时间点的重要趋势图；单点/全正常折叠在下方
  const prioritizedTrends = [...activeSlot.trends].sort((a, b) => {
    if (a.hasAbnormal !== b.hasAbnormal) return a.hasAbnormal ? -1 : 1;
    return b.points.length - a.points.length;
  });
  const chartTrends = prioritizedTrends.filter((t) => t.hasAbnormal || t.points.length >= 2).slice(0, 6);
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
                setShowFullProse(false);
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

      <div className="v4-system-detail">
        {/* 顶部核心结论 + 1 句建议 + 关键依据速览 */}
        <section className="v4-hero-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className={`v4-organ-badge v4-organ-badge--${activeSlot.status}`}>
                <SystemIcon systemId={activeSlot.systemId} size={22} />
              </span>
              <h2 style={{ margin: 0 }}>{SYSTEM_LABELS[activeSlot.systemId] ?? activeSlot.systemId}</h2>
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
                <ul className="v4-keyfact-list">
                  {activeSlot.assessment.keyFacts.map((fact, idx) => (
                    <li key={idx}>{fact}</li>
                  ))}
                </ul>
              )}

              <div>
                <button
                  type="button"
                  className="text-button"
                  style={{ minHeight: 38 }}
                  onClick={() => setShowFullProse((v) => !v)}
                >
                  {showFullProse ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  {showFullProse ? '收起文字详情' : '展开通俗详解文字与出处'}
                </button>
                {showFullProse && (
                  <div className="v4-soft-surface" style={{ marginTop: 8, display: 'grid', gap: 10 }}>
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
                )}
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <p style={{ margin: 0 }}>已收集该系统原始记录，点击【更新综合解读】生成图示解读。</p>
              <button type="button" className="primary-button" onClick={onTriggerAssessment}>
                <Sparkles size={16} /> 更新综合解读
              </button>
            </div>
          )}
        </section>

        {/* 图表区：带参考区间的标尺与历年折线 */}
        {chartTrends.length > 0 && (
          <section className="panel" style={{ display: 'grid', gap: 14 }}>
            <div className="panel__heading">
              <h3>指标趋势与参考标尺</h3>
              <span className="v4-pill v4-pill--neutral">
                共 {activeSlot.trends.length} 项{extraTrendsCount > 0 ? `（优先显示 ${chartTrends.length} 项）` : ''}
              </span>
            </div>
            <div className="v4-cards-grid">
              {chartTrends.map((series) => {
                const last = series.points[series.points.length - 1]!;
                const linkedLab = findSourceLab(last.sourceDocIds, series);
                return (
                  <article key={series.seriesKey} className="v4-chart-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 16 }}>{series.displayName}</strong>
                      {linkedLab && (
                        <button
                          type="button"
                          className="text-button"
                          style={{ minHeight: 34, fontSize: 13 }}
                          onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: linkedLab })}
                        >
                          核对原图
                        </button>
                      )}
                    </div>
                    <ReferenceRangeGauge series={series} />
                    <TrendLineChart
                      series={series}
                      {...(linkedLab ? { onSelectLatest: () => onOpenEditDrawer({ kind: 'lab_result', item: linkedLab }) } : {})}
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
              {activeSlot.findings.slice(0, 6).map((f) => (
                <div key={f.id} className="v4-node-chip">
                  <span className={`v4-dot v4-dot--${f.severityHint === 'urgent' ? 'urgent' : f.severityHint === 'attention' ? 'attention' : 'normal'}`} />
                  <span>{f.examDate ?? '日期未标'}</span>
                  <strong>{f.title}</strong>
                </div>
              ))}
            </div>

            <div style={{ display: 'grid', gap: 10 }}>
              {activeSlot.findings.map((f) => {
                const isExpanded = Boolean(expandedTextIds[f.id]);
                const summaryLine = f.impression || f.findings;
                return (
                  <article key={f.id} className="v4-soft-surface" style={{ display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="v4-kv-chip">{f.examDate ?? '日期未标'}</span>
                        <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                        <strong style={{ fontSize: 16 }}>{f.title}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.severityHint === 'attention' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                          {f.severityHint === 'urgent' ? '建议就医' : f.severityHint === 'attention' ? '需关注' : f.severityHint === 'normal' ? '未见异常' : '待核'}
                        </span>
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ minHeight: 38, fontSize: 13 }}
                          onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                        >
                          <Edit3 size={14} /> 对照原图
                        </button>
                      </div>
                    </div>

                    <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-900)', lineHeight: 1.6 }}>
                      <strong>结论：</strong>{summaryLine}
                    </p>

                    {f.findings && f.impression && f.findings !== f.impression && (
                      <div>
                        <button
                          type="button"
                          className="text-button"
                          style={{ minHeight: 32, fontSize: 13, padding: 0 }}
                          onClick={() => setExpandedTextIds((prev) => ({ ...prev, [f.id]: !prev[f.id] }))}
                        >
                          {isExpanded ? '收起检查所见' : '查看完整检查所见与建议'}
                        </button>
                        {isExpanded && (
                          <div style={{ marginTop: 6, fontSize: 14, color: 'var(--warm-700)', lineHeight: 1.65, display: 'grid', gap: 4 }}>
                            <div><strong>检查所见：</strong>{f.findings}</div>
                            {f.recommendations && <div><strong>原建议：</strong>{f.recommendations}</div>}
                          </div>
                        )}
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
