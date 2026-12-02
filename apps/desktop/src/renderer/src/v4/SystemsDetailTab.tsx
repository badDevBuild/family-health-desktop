import { Edit3, FileText, Sparkles } from 'lucide-react';
import type {
  V4AssessmentSystemView,
  V4ClinicalFindingView,
  V4LabResultView,
  V4LabTrendSeriesView,
  V4MemberOverview
} from '@contracts';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import {
  FINDING_KIND_LABELS,
  renderSparkline,
  resolveSourceRefLabels,
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_ORDER,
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
        <p>导入体检报告、化验单或内镜/影像资料后，这里会自动按 12 大身体系统整理指标走势与解读。</p>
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

  return (
    <div className="v4-system-layout">
      <nav className="v4-system-rail" aria-label="身体系统列表">
        {slots.map((slot) => {
          const isActive = slot.systemId === activeSlot.systemId;
          const recordCount = slot.findings.length + slot.trends.length;
          return (
            <button
              key={slot.systemId}
              type="button"
              className={`v4-system-rail__btn ${isActive ? 'is-active' : ''}`}
              onClick={() => onSelectSystem(slot.systemId)}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 15 }}>{SYSTEM_LABELS[slot.systemId] ?? slot.systemId}</strong>
                <span className={`v4-pill ${systemStatusPillClass(slot.status)}`}>
                  {systemStatusLabel(slot.status)}
                </span>
              </div>
              <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                {recordCount > 0 ? `关联 ${slot.trends.length} 项指标 · ${slot.findings.length} 条临床记录` : '已纳入综合评估'}
              </span>
            </button>
          );
        })}
      </nav>

      <div className="v4-system-detail">
        <section className="v4-hero-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span className="eyebrow" style={{ margin: 0 }}>身体系统详解</span>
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
              <p style={{ lineHeight: 1.75 }}>{activeSlot.assessment.summary}</p>

              {activeSlot.assessment.advice && (
                <div className="v4-system-advice">
                  <strong>后续关注与日常照顾建议</strong>
                  <p style={{ margin: '6px 0 0', fontSize: 15, color: 'var(--warm-900)' }}>
                    {activeSlot.assessment.advice}
                  </p>
                </div>
              )}

              {activeSlot.assessment.keyFacts.length > 0 && (
                <div style={{ display: 'grid', gap: 8, marginTop: 4 }}>
                  <strong style={{ fontSize: 15, color: 'var(--warm-900)' }}>
                    关键依据与历次变化（{activeSlot.assessment.keyFacts.length} 条）
                  </strong>
                  <ul className="v4-keyfact-list">
                    {activeSlot.assessment.keyFacts.map((fact, idx) => (
                      <li key={idx}>{fact}</li>
                    ))}
                  </ul>
                </div>
              )}

              {sourceLabels.length > 0 && (
                <div className="v4-kv-row">
                  <span style={{ fontSize: 13, color: 'var(--warm-600)', alignSelf: 'center' }}>参考原件：</span>
                  {sourceLabels.map((lbl) => (
                    <span key={lbl} className="v4-kv-chip">{lbl}</span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <p style={{ margin: 0 }}>当前已整理到该系统的原始检查记录，但尚未生成新版系统综合文字说明。</p>
              <button type="button" className="primary-button" onClick={onTriggerAssessment}>
                <Sparkles size={16} /> 更新综合解读
              </button>
            </div>
          )}
        </section>

        <section className="panel" style={{ display: 'grid', gap: 14 }}>
          <div className="panel__heading">
            <h3>该系统检验指标走势 ({activeSlot.trends.length})</h3>
          </div>
          {activeSlot.trends.length === 0 ? (
            <p style={{ margin: 0, color: 'var(--warm-600)' }}>该系统当前没有归类到此的连续检验指标。</p>
          ) : (
            <div className="v4-cards-grid">
              {activeSlot.trends.map((series) => {
                const last = series.points[series.points.length - 1]!;
                const linkedLab = findSourceLab(last.sourceDocIds, series);
                return (
                  <div key={series.seriesKey} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong>{series.displayName}</strong>
                      <span className={`v4-pill ${series.hasAbnormal ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                        {last.valueText} {series.unit ?? ''}
                      </span>
                    </div>
                    {series.points.length >= 2 ? (
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                        {renderSparkline(series)}
                        <div style={{ fontSize: 13, color: 'var(--warm-600)', textAlign: 'right' }}>
                          <div>{series.points[0]!.date} → {last.date}（共 {series.points.length} 次）</div>
                          {series.refText && <div>参考 {series.refText}</div>}
                        </div>
                      </div>
                    ) : (
                      <div style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                        检查日期：{last.date}{series.refText ? ` · 参考 ${series.refText}` : ''}
                      </div>
                    )}
                    {linkedLab && (
                      <button
                        type="button"
                        className="text-button"
                        style={{ justifySelf: 'end', minHeight: 34 }}
                        onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: linkedLab })}
                      >
                        对照原图核对最新点
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="panel" style={{ display: 'grid', gap: 14 }}>
          <div className="panel__heading">
            <h3>该系统影像、内镜、病理与临床记录 ({activeSlot.findings.length})</h3>
          </div>
          {activeSlot.findings.length === 0 ? (
            <p style={{ margin: 0, color: 'var(--warm-600)' }}>该系统暂无单独拆分的影像、内镜或病理文字记录。</p>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              {activeSlot.findings.map((f) => (
                <article key={f.id} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                      <span className="v4-kv-chip">{f.examDate ?? '日期未标'}</span>
                      {f.bodyPart && <span className="v4-kv-chip">部位：{f.bodyPart}</span>}
                    </div>
                    <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.severityHint === 'attention' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                      {f.severityHint === 'urgent' ? '建议及时就医' : f.severityHint === 'attention' ? '需定期关注' : f.severityHint === 'normal' ? '常规未见异常' : '待核'}
                    </span>
                  </div>
                  <strong style={{ fontSize: 17 }}>{f.title}</strong>
                  <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-700)', lineHeight: 1.7 }}>{f.findings}</p>
                  {f.impression && (
                    <div style={{ fontSize: 15, color: 'var(--warm-900)', background: 'var(--warm-50)', padding: '10px 12px', borderRadius: 10 }}>
                      <strong>结论印象：</strong>{f.impression}
                    </div>
                  )}
                  {f.recommendations && (
                    <div style={{ fontSize: 14, color: 'var(--warm-700)' }}>
                      <strong>原报告医生建议：</strong>{f.recommendations}
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ minHeight: 40, fontSize: 14 }}
                      onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                    >
                      <Edit3 size={15} /> <FileText size={15} /> 对照原图查看/微调
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
