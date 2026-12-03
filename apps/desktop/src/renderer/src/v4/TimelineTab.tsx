import { useState } from 'react';
import { CalendarClock, ChevronDown, Edit3 } from 'lucide-react';
import {
  stripRedundantTrailingUnit,
  type V4ClinicalFindingView,
  type V4LabResultView,
  type V4MemberDocumentSummaryView,
  type V4MemberNoteView,
  type V4MemberOverview
} from '@contracts';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import {
  abnormalFlagLabel,
  abnormalFlagPillClass,
  DOC_TYPE_LABELS,
  FINDING_KIND_LABELS,
  isAbnormalFlag
} from './system-meta.js';
import { SmoothDisclosure } from './v4-motion.js';

export interface TimelineTabProps {
  overview: V4MemberOverview;
  onOpenEditDrawer(target: AttentionEditTarget): void;
}

type TimelineFilter = 'all' | 'attention' | 'imaging_pathology' | 'checkup' | 'lab';

interface TimelineEntry {
  key: string;
  document: V4MemberDocumentSummaryView;
  findings: V4ClinicalFindingView[];
  labs: V4LabResultView[];
  abnormalLabs: V4LabResultView[];
  yearLabel: string;
  dayParts: { day: string; month: string; year: string };
}

function buildFallbackDocuments(overview: V4MemberOverview): V4MemberDocumentSummaryView[] {
  if (overview.documents && overview.documents.length > 0) {
    return overview.documents;
  }
  const map = new Map<string, V4MemberDocumentSummaryView>();
  for (const f of overview.clinicalFindings) {
    const existing = map.get(f.documentId);
    const isAttn = f.severityHint === 'attention' || f.severityHint === 'urgent';
    if (!existing) {
      map.set(f.documentId, {
        id: f.documentId,
        displayName: f.title,
        docType: f.kind === 'pathology' ? 'pathology' : f.kind === 'imaging' ? 'imaging' : 'checkup',
        title: f.title,
        organization: null,
        department: f.department,
        examDate: f.examDate,
        pageCount: Math.max(1, f.endPage ?? f.startPage),
        status: f.needsAttention ? 'ready_with_attention' : 'ready',
        labCount: 0,
        abnormalLabCount: 0,
        findingCount: 1,
        attentionFindingCount: isAttn ? 1 : 0
      });
    } else {
      existing.findingCount += 1;
      if (isAttn) existing.attentionFindingCount += 1;
      if (!existing.examDate && f.examDate) existing.examDate = f.examDate;
    }
  }
  for (const l of overview.labResults) {
    const existing = map.get(l.documentId);
    const isAbn = isAbnormalFlag(l.abnormalFlag);
    if (!existing) {
      map.set(l.documentId, {
        id: l.documentId,
        displayName: l.displayName,
        docType: 'lab',
        title: '检验报告',
        organization: null,
        department: null,
        examDate: l.examDate,
        pageCount: Math.max(1, l.pageNumber),
        status: l.needsAttention ? 'ready_with_attention' : 'ready',
        labCount: 1,
        abnormalLabCount: isAbn ? 1 : 0,
        findingCount: 0,
        attentionFindingCount: 0
      });
    } else {
      existing.labCount += 1;
      if (isAbn) existing.abnormalLabCount += 1;
      if (!existing.examDate && l.examDate) existing.examDate = l.examDate;
    }
  }
  return [...map.values()].sort((a, b) => (b.examDate ?? '').localeCompare(a.examDate ?? ''));
}

function parseDateBadge(dateStr: string | null): { day: string; month: string; year: string } {
  if (!dateStr) return { day: '—', month: '未标', year: '日期' };
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(dateStr.trim());
  if (!m) return { day: '—', month: '未标', year: dateStr.slice(0, 4) };
  return {
    year: m[1]!,
    month: `${Number.parseInt(m[2]!, 10)}月`,
    day: m[3] ?? '—'
  };
}

function normalizeLabDedupeName(name: string): string {
  return name
    .replace(/[（(][A-Za-z0-9\-/\s]+[）)]/g, '')
    .replace(/^(?:血清|全血|血浆|血)/, '')
    .replace(/(?:测定|检测)$/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function dedupeAbnormalLabs(labs: readonly V4LabResultView[]): V4LabResultView[] {
  const ordered = [...labs].sort((a, b) => Number(Boolean(b.canonicalCode)) - Number(Boolean(a.canonicalCode)));
  const seenCodes = new Set<string>();
  const seenNormalized = new Set<string>();
  const out: V4LabResultView[] = [];
  for (const lab of ordered) {
    const normKey = `${normalizeLabDedupeName(lab.displayName)}::${lab.valueText.trim()}`;
    if (seenNormalized.has(normKey)) continue;
    if (lab.canonicalCode && seenCodes.has(lab.canonicalCode)) continue;
    seenNormalized.add(normKey);
    if (lab.canonicalCode) seenCodes.add(lab.canonicalCode);
    out.push(lab);
  }
  return out;
}

function getEntryAttentionState(
  entry: Pick<TimelineEntry, 'abnormalLabs' | 'findings' | 'labs' | 'document'>
): 'failed' | 'pending' | 'abnormal' | 'verify' | 'normal' {
  if (entry.document.status === 'failed') {
    return 'failed';
  }
  if (
    entry.document.status === 'queued'
    || entry.document.status === 'extracting'
    || entry.document.status === 'unassigned'
  ) {
    return 'pending';
  }
  if (entry.abnormalLabs.length > 0 || entry.document.attentionFindingCount > 0) {
    return 'abnormal';
  }
  if (
    entry.document.status === 'ready_with_attention'
    || entry.document.status === 'needs_member'
    || entry.labs.some((l) => l.needsAttention || l.abnormalFlag === 'unknown')
    || entry.findings.some((f) => f.needsAttention)
  ) {
    return 'verify';
  }
  return 'normal';
}

function pickKeyFindingLine(findings: readonly V4ClinicalFindingView[]): string | null {
  if (findings.length === 0) return null;
  const preferred = findings.find(
    (f) => f.kind === 'imaging' || f.kind === 'pathology' || f.kind === 'discharge_summary' || f.kind === 'checkup_summary'
  ) ?? findings[0]!;
  const raw = (preferred.impression || preferred.findings).trim();
  if (raw.length <= 92) return raw;
  return `${raw.slice(0, 91)}…`;
}

function matchesCategory(entry: TimelineEntry, filter: TimelineFilter): boolean {
  const dt = entry.document.docType;
  if (filter === 'attention') return getEntryAttentionState(entry) !== 'normal';
  if (filter === 'imaging_pathology') {
    return dt === 'imaging' || dt === 'pathology' || dt === 'outpatient' || dt === 'discharge';
  }
  if (filter === 'checkup') return dt === 'checkup';
  if (filter === 'lab') return dt === 'lab' || entry.labs.length > 0;
  return true;
}

export function TimelineTab({ overview, onOpenEditDrawer }: TimelineTabProps) {
  const [filterChoice, setFilterChoice] = useState<{ memberId: string; filter: TimelineFilter; year: string }>({
    memberId: overview.member.id,
    filter: 'all',
    year: 'all'
  });
  const [expandedDocIds, setExpandedDocIds] = useState<Record<string, boolean>>({});
  const filter = filterChoice.memberId === overview.member.id ? filterChoice.filter : 'all';
  const selectedYear = filterChoice.memberId === overview.member.id ? filterChoice.year : 'all';
  const setFilter = (nextFilter: TimelineFilter) => {
    setFilterChoice({ memberId: overview.member.id, filter: nextFilter, year: selectedYear });
  };
  const setSelectedYear = (nextYear: string) => {
    setFilterChoice({ memberId: overview.member.id, filter, year: nextYear });
  };
  const clearFilters = () => {
    setFilterChoice({ memberId: overview.member.id, filter: 'all', year: 'all' });
  };

  const docs = buildFallbackDocuments(overview);
  const findingsByDoc = new Map<string, V4ClinicalFindingView[]>();
  for (const f of overview.clinicalFindings) {
    const arr = findingsByDoc.get(f.documentId) ?? [];
    arr.push(f);
    findingsByDoc.set(f.documentId, arr);
  }
  const labsByDoc = new Map<string, V4LabResultView[]>();
  for (const l of overview.labResults) {
    const arr = labsByDoc.get(l.documentId) ?? [];
    arr.push(l);
    labsByDoc.set(l.documentId, arr);
  }

  const allEntries: TimelineEntry[] = docs.map((doc) => {
    const findings = findingsByDoc.get(doc.id) ?? [];
    const labs = labsByDoc.get(doc.id) ?? [];
    const abnormalLabs = dedupeAbnormalLabs(labs.filter((l) => isAbnormalFlag(l.abnormalFlag)));
    const badge = parseDateBadge(doc.examDate);
    const yearLabel = doc.examDate && /^\d{4}/.test(doc.examDate) ? `${doc.examDate.slice(0, 4)} 年` : '日期未标';
    return {
      key: doc.id,
      document: doc,
      findings,
      labs,
      abnormalLabs,
      yearLabel,
      dayParts: badge
    };
  });

  const yearCounts = new Map<string, number>();
  for (const entry of allEntries) {
    yearCounts.set(entry.yearLabel, (yearCounts.get(entry.yearLabel) ?? 0) + 1);
  }

  const rawFilterOptions: Array<{ id: TimelineFilter; label: string; count: number }> = [
    { id: 'all', label: `全部 (${allEntries.length})`, count: allEntries.length },
    { id: 'attention', label: '含异常 / 关注', count: allEntries.filter((e) => matchesCategory(e, 'attention')).length },
    { id: 'imaging_pathology', label: '内镜 / 影像 / 病理', count: allEntries.filter((e) => matchesCategory(e, 'imaging_pathology')).length },
    { id: 'checkup', label: '综合体检', count: allEntries.filter((e) => matchesCategory(e, 'checkup')).length },
    { id: 'lab', label: '检验化验', count: allEntries.filter((e) => matchesCategory(e, 'lab')).length }
  ];
  const filterOptions = rawFilterOptions.filter((opt) => opt.id === 'all' || opt.count > 0);

  const effectiveFilter = filterOptions.some((o) => o.id === filter) ? filter : 'all';
  const effectiveYear = selectedYear === 'all' || yearCounts.has(selectedYear) ? selectedYear : 'all';

  const filteredEntries = allEntries.filter((entry) => {
    if (effectiveYear !== 'all' && entry.yearLabel !== effectiveYear) return false;
    return matchesCategory(entry, effectiveFilter);
  });

  const groupedByYear = new Map<string, TimelineEntry[]>();
  for (const entry of filteredEntries) {
    const arr = groupedByYear.get(entry.yearLabel) ?? [];
    arr.push(entry);
    groupedByYear.set(entry.yearLabel, arr);
  }

  const toggleExpand = (docId: string) => {
    setExpandedDocIds((prev) => ({ ...prev, [docId]: !prev[docId] }));
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section className="panel" style={{ display: 'grid', gap: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 20 }}>检查与就诊时间轴</h2>
          <span className="v4-pill v4-pill--info">共 {allEntries.length} 份档案</span>
        </div>

        {/* 类型筛选（隐藏空分类） */}
        {filterOptions.length > 1 && (
          <div className="button-row" role="group" aria-label="按类型筛选时间轴">
            {filterOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={effectiveFilter === opt.id}
                className={`v4-filter-chip ${effectiveFilter === opt.id ? 'is-active' : ''}`}
                onClick={() => setFilter(opt.id)}
              >
                {opt.id === 'all' ? opt.label : `${opt.label} (${opt.count})`}
              </button>
            ))}
          </div>
        )}

        {/* 仅超过 1 个年份时展示年份跳转条 */}
        {yearCounts.size > 1 && (
          <div className="v4-kv-row" role="group" aria-label="按年份跳转">
            <button
              type="button"
              aria-pressed={effectiveYear === 'all'}
              className={`v4-year-chip ${effectiveYear === 'all' ? 'is-active' : ''}`}
              onClick={() => setSelectedYear('all')}
            >
              全部年份
            </button>
            {[...yearCounts.entries()].map(([year, cnt]) => (
              <button
                key={year}
                type="button"
                aria-pressed={effectiveYear === year}
                className={`v4-year-chip ${effectiveYear === year ? 'is-active' : ''}`}
                onClick={() => setSelectedYear(year)}
              >
                {year} ({cnt})
              </button>
            ))}
          </div>
        )}
      </section>

      {filteredEntries.length === 0 ? (
        <section className="panel" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前筛选条件下没有对应的检查记录。</p>
          {(effectiveFilter !== 'all' || effectiveYear !== 'all') && (
            <button
              type="button"
              className="secondary-button"
              onClick={clearFilters}
            >
              显示全部检查记录
            </button>
          )}
        </section>
      ) : (
        <div key={`${effectiveFilter}:${effectiveYear}`} className="v4-panel-enter" style={{ display: 'grid', gap: 18 }}>
          {[...groupedByYear.entries()].map(([year, entries]) => (
            <section key={year} style={{ display: 'grid', gap: 10 }}>
              <div className="v4-timeline-year">
                <CalendarClock size={18} style={{ color: 'var(--primary-dark)' }} />
                <h3>{year}</h3>
                <span className="v4-pill v4-pill--neutral">{entries.length} 份</span>
              </div>

              <div className="v4-timeline-list">
                {entries.map((entry) => {
                  const isExpanded = Boolean(expandedDocIds[entry.key]);
                  const attnState = getEntryAttentionState(entry);
                  const hasHighlight = attnState !== 'normal';
                  const title = entry.document.title || DOC_TYPE_LABELS[entry.document.docType] || entry.document.displayName;
                  const highlightLine = pickKeyFindingLine(entry.findings);
                  return (
                    <article key={entry.key} className="v4-timeline-row">
                      <div className={`v4-date-box ${hasHighlight ? 'is-attention' : 'is-normal'}`} aria-label={entry.document.examDate ?? '日期未标'}>
                        <strong>{entry.dayParts.day}</strong>
                        <span>{entry.dayParts.month}</span>
                        <small>{entry.dayParts.year}</small>
                      </div>

                      <div className="v4-timeline-row__body">
                        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                            <span className="v4-pill v4-pill--info">{DOC_TYPE_LABELS[entry.document.docType] ?? '检查资料'}</span>
                            <strong style={{ fontSize: 17 }}>{title}</strong>
                            {entry.document.organization && (
                              <span style={{ fontSize: 14, color: 'var(--warm-600)' }}>{entry.document.organization}</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {attnState === 'failed' ? (
                              <span className="v4-pill v4-pill--urgent">未能读取</span>
                            ) : attnState === 'pending' ? (
                              <span className="v4-pill v4-pill--info">待整理</span>
                            ) : attnState === 'abnormal' ? (
                              <span className="v4-pill v4-pill--attention">
                                {entry.document.attentionFindingCount > 0 ? `${entry.document.attentionFindingCount} 项需关注` : ''}
                                {entry.document.attentionFindingCount > 0 && entry.abnormalLabs.length > 0 ? ' · ' : ''}
                                {entry.abnormalLabs.length > 0 ? `${entry.abnormalLabs.length} 项异常` : ''}
                              </span>
                            ) : attnState === 'verify' ? (
                              <span className="v4-pill v4-pill--attention">待核对</span>
                            ) : (
                              <span className="v4-pill v4-pill--normal">正常</span>
                            )}
                            <button
                              type="button"
                              className="secondary-button"
                              style={{ fontSize: 14 }}
                              aria-expanded={isExpanded}
                              onClick={() => toggleExpand(entry.key)}
                            >
                              <ChevronDown size={15} className={`v4-chevron ${isExpanded ? 'is-rotated' : ''}`} />
                              {isExpanded ? '收起' : `明细 (${entry.findings.length + entry.labs.length})`}
                            </button>
                          </div>
                        </div>

                        {highlightLine && (
                          <p style={{ margin: 0, fontSize: 16, color: 'var(--warm-700)', lineHeight: 1.65 }}>
                            {highlightLine}
                          </p>
                        )}

                        {entry.abnormalLabs.length > 0 && (
                          <div className="v4-kv-row">
                            {entry.abnormalLabs.slice(0, 5).map((lab) => (
                              <span key={lab.id} className="v4-pill v4-pill--attention">
                                {lab.displayName}：{stripRedundantTrailingUnit(lab.valueText, lab.unit)} {lab.unit ?? ''}
                              </span>
                            ))}
                            {entry.abnormalLabs.length > 5 && (
                              <span className="v4-kv-chip">+{entry.abnormalLabs.length - 5} 项</span>
                            )}
                          </div>
                        )}

                        <SmoothDisclosure open={isExpanded}>
                          <div style={{ display: 'grid', gap: 10, paddingTop: 10, borderTop: '1px solid var(--warm-200)' }}>
                            {entry.findings.map((f) => (
                              <div key={f.id} className="v4-soft-surface" style={{ display: 'grid', gap: 6 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                  <strong>{f.title}（{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}）</strong>
                                  <button
                                    type="button"
                                    className="text-button"
                                    style={{ fontSize: 13.5 }}
                                    onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                                  >
                                    <Edit3 size={14} /> {f.needsAttention ? '核对原图' : '查看/修改'}
                                  </button>
                                </div>
                                <p style={{ margin: 0, fontSize: 16, lineHeight: 1.65, color: 'var(--warm-700)' }}>{f.findings}</p>
                                {f.impression && <p style={{ margin: 0, fontSize: 16, lineHeight: 1.65, color: 'var(--warm-900)' }}><strong>结论：</strong>{f.impression}</p>}
                              </div>
                            ))}

                            {entry.labs.length > 0 && (
                              <div style={{ overflowX: 'auto' }}>
                                <table className="v4-lab-table">
                                  <thead>
                                    <tr>
                                      <th>检验项目</th>
                                      <th>实测值</th>
                                      <th>参考范围</th>
                                      <th>状态</th>
                                      <th>操作</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {entry.labs.map((lab) => (
                                      <tr key={lab.id}>
                                        <td><strong>{lab.displayName}</strong></td>
                                        <td>{stripRedundantTrailingUnit(lab.valueText, lab.unit)} {lab.unit ?? ''}</td>
                                        <td>{lab.refText ?? '—'}</td>
                                        <td>
                                          <span className={`v4-pill ${abnormalFlagPillClass(lab.abnormalFlag, lab.needsAttention)}`}>
                                            {abnormalFlagLabel(lab.abnormalFlag, lab.needsAttention)}
                                          </span>
                                        </td>
                                        <td>
                                          <button
                                            type="button"
                                            className="secondary-button"
                                            style={{ fontSize: 13.5 }}
                                            onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: lab })}
                                          >
                                            <Edit3 size={14} /> {lab.needsAttention ? '核对原图' : '查看/修改'}
                                          </button>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        </SmoothDisclosure>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}

          {overview.notes.length > 0 && (
            <section style={{ display: 'grid', gap: 10 }}>
              <div className="v4-timeline-year">
                <CalendarClock size={18} style={{ color: 'var(--primary-dark)' }} />
                <h3>个人自测与补充记录 ({overview.notes.length})</h3>
              </div>
              {overview.notes.map((n: V4MemberNoteView) => (
                <div key={n.id} className="v4-timeline-row">
                  <div className="v4-date-box">
                    <strong>{parseDateBadge(n.effectiveDate ?? n.createdAt.slice(0, 10)).day}</strong>
                    <span>{parseDateBadge(n.effectiveDate ?? n.createdAt.slice(0, 10)).month}</span>
                    <small>{parseDateBadge(n.effectiveDate ?? n.createdAt.slice(0, 10)).year}</small>
                  </div>
                  <div className="v4-timeline-row__body">
                    <span className="v4-pill v4-pill--info" style={{ justifySelf: 'start' }}>{n.kind}</span>
                    <p style={{ margin: 0 }}>{n.content}</p>
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
