import { useState } from 'react';
import { CalendarClock, ChevronDown, ChevronRight, Edit3 } from 'lucide-react';
import type {
  V4ClinicalFindingView,
  V4LabResultView,
  V4MemberDocumentSummaryView,
  V4MemberNoteView,
  V4MemberOverview
} from '@contracts';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';
import { DOC_TYPE_LABELS, FINDING_KIND_LABELS } from './system-meta.js';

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
}

function buildFallbackDocuments(overview: V4MemberOverview): V4MemberDocumentSummaryView[] {
  if (overview.documents && overview.documents.length > 0) {
    return overview.documents;
  }
  const map = new Map<string, V4MemberDocumentSummaryView>();
  for (const f of overview.clinicalFindings) {
    const existing = map.get(f.documentId);
    const isAttn = f.severityHint === 'attention' || f.severityHint === 'urgent' || f.needsAttention;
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
    const isAbn = l.abnormalFlag !== 'normal' && l.abnormalFlag !== 'negative' && l.abnormalFlag !== 'unknown';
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

function extractYearLabel(dateStr: string | null): string {
  if (!dateStr) return '日期未标';
  const m = /^(\d{4})/.exec(dateStr.trim());
  return m ? `${m[1]} 年` : '日期未标';
}

export function TimelineTab({ overview, onOpenEditDrawer }: TimelineTabProps) {
  const [filter, setFilter] = useState<TimelineFilter>('all');
  const [expandedDocIds, setExpandedDocIds] = useState<Record<string, boolean>>({});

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
    const abnormalLabs = labs.filter(
      (l) => l.abnormalFlag !== 'normal' && l.abnormalFlag !== 'negative' && l.abnormalFlag !== 'unknown'
    );
    return {
      key: doc.id,
      document: doc,
      findings,
      labs,
      abnormalLabs,
      yearLabel: extractYearLabel(doc.examDate)
    };
  });

  const filteredEntries = allEntries.filter((entry) => {
    const dt = entry.document.docType;
    if (filter === 'attention') {
      return entry.abnormalLabs.length > 0 || entry.document.attentionFindingCount > 0 || entry.document.status === 'ready_with_attention';
    }
    if (filter === 'imaging_pathology') {
      return dt === 'imaging' || dt === 'pathology' || dt === 'outpatient' || dt === 'discharge';
    }
    if (filter === 'checkup') return dt === 'checkup';
    if (filter === 'lab') return dt === 'lab' || entry.labs.length > 0;
    return true;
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
    <div style={{ display: 'grid', gap: 18 }}>
      <section className="panel" style={{ display: 'grid', gap: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20 }}>检查与就诊时间轴</h2>
            <p style={{ margin: '4px 0 0', fontSize: 15, color: 'var(--warm-600)' }}>
              按检查日期倒序串起体检、内镜、病理与日常检验记录，方便复诊时按时间线对照查看。
            </p>
          </div>
          <span className="v4-pill v4-pill--info">共 {allEntries.length} 份档案</span>
        </div>

        <div className="button-row" role="group" aria-label="时间轴筛选">
          {[
            { id: 'all', label: `全部资料 (${allEntries.length})` },
            { id: 'attention', label: '含异常或需关注' },
            { id: 'imaging_pathology', label: '内镜 / 影像 / 病理' },
            { id: 'checkup', label: '综合体检' },
            { id: 'lab', label: '检验化验' }
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={filter === opt.id ? 'primary-button' : 'secondary-button'}
              onClick={() => setFilter(opt.id as TimelineFilter)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </section>

      {filteredEntries.length === 0 ? (
        <section className="panel">
          <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前筛选条件下没有对应的检查记录。</p>
        </section>
      ) : (
        <div style={{ display: 'grid', gap: 20 }}>
          {[...groupedByYear.entries()].map(([year, entries]) => (
            <section key={year} style={{ display: 'grid', gap: 12 }}>
              <div className="v4-timeline-year">
                <CalendarClock size={18} style={{ color: 'var(--primary-dark)' }} />
                <h3>{year}</h3>
                <span className="v4-pill v4-pill--neutral">{entries.length} 份</span>
              </div>

              <div style={{ display: 'grid', gap: 12 }}>
                {entries.map((entry) => {
                  const isExpanded = Boolean(expandedDocIds[entry.key]);
                  const hasHighlight = entry.abnormalLabs.length > 0 || entry.document.attentionFindingCount > 0;
                  const title = entry.document.title || DOC_TYPE_LABELS[entry.document.docType] || entry.document.displayName;
                  return (
                    <article key={entry.key} className="v4-timeline-card">
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                          <span className="v4-kv-chip" style={{ fontWeight: 650 }}>
                            {entry.document.examDate ?? '日期未标'}
                          </span>
                          <span className="v4-pill v4-pill--info">
                            {DOC_TYPE_LABELS[entry.document.docType] ?? '检查资料'}
                          </span>
                          <strong style={{ fontSize: 17 }}>{title}</strong>
                          {entry.document.organization && (
                            <span style={{ fontSize: 14, color: 'var(--warm-600)' }}>· {entry.document.organization}</span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {hasHighlight ? (
                            <span className="v4-pill v4-pill--attention">
                              {entry.document.attentionFindingCount > 0 ? `${entry.document.attentionFindingCount} 项结论关注` : ''}
                              {entry.document.attentionFindingCount > 0 && entry.abnormalLabs.length > 0 ? ' · ' : ''}
                              {entry.abnormalLabs.length > 0 ? `${entry.abnormalLabs.length} 项检验异常` : ''}
                            </span>
                          ) : (
                            <span className="v4-pill v4-pill--normal">已整理平稳</span>
                          )}
                          <button
                            type="button"
                            className="secondary-button"
                            style={{ minHeight: 40, fontSize: 14 }}
                            onClick={() => toggleExpand(entry.key)}
                          >
                            {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                            {isExpanded ? '收起明细' : `展开明细 (${entry.findings.length + entry.labs.length})`}
                          </button>
                        </div>
                      </div>

                      {/* 首屏要点摘要：不用展开即可直接看到内镜/病理结论或异常指标 */}
                      {entry.findings.length > 0 && (
                        <div style={{ display: 'grid', gap: 6 }}>
                          {entry.findings.slice(0, 3).map((f) => (
                            <div key={f.id} style={{ fontSize: 15, color: 'var(--warm-700)', background: 'var(--warm-50)', padding: '8px 12px', borderRadius: 10 }}>
                              <strong>{f.title}：</strong>
                              {f.impression || f.findings}
                            </div>
                          ))}
                        </div>
                      )}

                      {entry.abnormalLabs.length > 0 && (
                        <div className="v4-kv-row">
                          {entry.abnormalLabs.slice(0, 6).map((lab) => (
                            <span key={lab.id} className="v4-pill v4-pill--attention">
                              {lab.displayName}：{lab.valueText} {lab.unit ?? ''}
                            </span>
                          ))}
                        </div>
                      )}

                      {isExpanded && (
                        <div style={{ display: 'grid', gap: 12, paddingTop: 8, borderTop: '1px solid var(--warm-200)' }}>
                          {entry.findings.map((f) => (
                            <div key={f.id} style={{ padding: 12, borderRadius: 12, border: '1px solid var(--warm-200)', display: 'grid', gap: 6 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                <strong>{f.title}（{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}）</strong>
                                <button
                                  type="button"
                                  className="text-button"
                                  style={{ minHeight: 36 }}
                                  onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                                >
                                  <Edit3 size={15} /> 对照原图核对
                                </button>
                              </div>
                              <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-700)' }}>{f.findings}</p>
                              {f.impression && <p style={{ margin: 0, fontSize: 14, color: 'var(--warm-900)' }}><strong>结论：</strong>{f.impression}</p>}
                              {f.recommendations && <p style={{ margin: 0, fontSize: 14, color: 'var(--warm-600)' }}><strong>医生建议：</strong>{f.recommendations}</p>}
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
                                      <td>{lab.valueText} {lab.unit ?? ''}</td>
                                      <td>{lab.refText ?? '—'}</td>
                                      <td>
                                        {lab.abnormalFlag !== 'normal' && lab.abnormalFlag !== 'negative' && lab.abnormalFlag !== 'unknown'
                                          ? <span className="v4-pill v4-pill--attention">异常</span>
                                          : <span className="v4-pill v4-pill--normal">平稳</span>}
                                      </td>
                                      <td>
                                        <button
                                          type="button"
                                          className="secondary-button"
                                          style={{ minHeight: 36, fontSize: 13 }}
                                          onClick={() => onOpenEditDrawer({ kind: 'lab_result', item: lab })}
                                        >
                                          <Edit3 size={14} /> 对照原图
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      )}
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
                <div key={n.id} className="v4-timeline-card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="v4-kv-chip">{n.effectiveDate ?? n.createdAt.slice(0, 10)}</span>
                    <span className="v4-pill v4-pill--info">{n.kind}</span>
                  </div>
                  <p style={{ margin: 0 }}>{n.content}</p>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
