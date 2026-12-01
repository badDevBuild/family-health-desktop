import { useState } from 'react';
import {
  AlertCircle,
  Check,
  Edit3,
  FileText,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2
} from 'lucide-react';
import type {
  V4ActionItemView,
  V4ClinicalFindingView,
  V4LabResultView,
  V4LabTrendSeriesView,
  V4MemberOverview
} from '@contracts';
import { getDesktopV4Bridge } from './bridge.js';
import type { AttentionEditTarget } from './AttentionEditDrawer.js';

const SYSTEM_LABELS: Record<string, string> = {
  cardiovascular: '心血管与血脂血压',
  endocrine_metabolic: '代谢与内分泌',
  hepatobiliary: '肝胆系统',
  renal_urinary: '肾脏与泌尿',
  digestive: '消化系统',
  respiratory: '肺与呼吸',
  hematology_immune: '血液与免疫',
  musculoskeletal: '骨骼与肌肉',
  neurological: '神经系统',
  sensory_oral: '眼耳鼻喉与口腔',
  reproductive: '生殖系统',
  dermatological: '皮肤',
  other: '其他综合指标'
};

const FINDING_KIND_LABELS: Record<V4ClinicalFindingView['kind'], string> = {
  imaging: '影像检查',
  pathology: '病理检查',
  discharge_summary: '出院小结',
  outpatient_note: '门诊病历',
  checkup_summary: '体检总检结论',
  ecg_or_function: '心电 / 功能检查',
  medication_record: '用药记录',
  procedure_or_vaccine: '操作 / 接种记录',
  other: '临床记录'
};

function renderSparkline(series: V4LabTrendSeriesView) {
  const nums = series.points
    .map((p) => p.numericValue)
    .filter((v): v is number => v !== null);
  if (nums.length < 2) return null;
  const minVal = Math.min(...nums, series.refLow ?? Infinity);
  const maxVal = Math.max(...nums, series.refHigh ?? -Infinity);
  const span = Math.max(0.001, maxVal - minVal);
  const w = 160;
  const h = 44;
  const pts = nums.map((val, idx) => {
    const x = 8 + (idx * (w - 16)) / Math.max(1, nums.length - 1);
    const y = h - 8 - ((val - minVal) / span) * (h - 16);
    return { x, y };
  });
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-label={`${series.displayName}趋势图`}>
      <path d={d} fill="none" stroke={series.hasAbnormal ? '#c75c3a' : '#3b9b6f'} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      {pts.map((p, idx) => (
        <circle key={idx} cx={p.x} cy={p.y} r="3.5" fill="#fff" stroke={series.hasAbnormal ? '#c75c3a' : '#3b9b6f'} strokeWidth="2.5" />
      ))}
    </svg>
  );
}

export interface OverviewPageProps {
  overview: V4MemberOverview;
  onRefresh(): void;
  onTriggerAssessment(): void;
  onOpenEditDrawer(target: AttentionEditTarget): void;
  onOpenDocuments(): void;
}

export function OverviewPage({
  overview,
  onRefresh,
  onTriggerAssessment,
  onOpenEditDrawer,
  onOpenDocuments
}: OverviewPageProps) {
  const bridge = getDesktopV4Bridge();
  const [factTab, setFactTab] = useState<'findings' | 'labs' | 'notes'>('findings');
  const [noteKind, setNoteKind] = useState('居家自测');
  const [noteContent, setNoteContent] = useState('');
  const [noteDate, setNoteDate] = useState('');
  const [savingNote, setSavingNote] = useState(false);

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

  const findSourceLab = (docIds: readonly string[], series: V4LabTrendSeriesView): V4LabResultView | undefined => {
    const lastDoc = docIds[docIds.length - 1];
    return overview.labResults.find(
      (l) => (l.documentId === lastDoc || docIds.includes(l.documentId))
        && ((series.canonicalCode && l.canonicalCode === series.canonicalCode) || l.displayName === series.displayName || l.rawName === series.displayName)
    );
  };

  const snap = overview.publishedAssessment;

  return (
    <div className="page-stack">
      <div className="welcome-row">
        <div>
          <span className="eyebrow">{overview.member.relation} · {overview.member.displayName}</span>
          <h1>健康状况总览</h1>
          <p>
            已整理 {overview.member.documentCount} 份资料 · {overview.labResults.length} 项检验指标 · {overview.clinicalFindings.length} 条临床记录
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

      {/* 常驻非医疗诊断免责提示条 */}
      <div className="v4-disclaimer-bar">
        <span>
          <ShieldAlert size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6, color: 'var(--primary-dark)' }} />
          本看板仅用于家庭健康信息整理与就医前辅助参考，不替代线下医生面诊、医疗诊断或用药处方。
        </span>
        {overview.openAttentions.length > 0 && (
          <button type="button" className="text-button" onClick={() => setFactTab('labs')}>
            <AlertCircle size={16} /> 有 {overview.openAttentions.length} 项建议对照原图核对
          </button>
        )}
      </div>

      {/* 旧版可延续展示 + 有新资料温和更新提示 */}
      {snap?.isOutdated && (
        <div className="v4-outdated-banner">
          <span>
            已有新核对的检查资料或个人记录加入，当前仍展示第 {snap.version} 版综合解读，你可以随时刷新到最新版本。
          </span>
          <button type="button" className="primary-button" style={{ minHeight: 40 }} onClick={onTriggerAssessment}>
            <Sparkles size={16} /> 立即更新解读
          </button>
        </div>
      )}

      {overview.assessmentJobError && (
        <div className="v4-pill v4-pill--attention" style={{ padding: '10px 14px' }}>
          上次刷新未完成（{overview.assessmentJobError}），原有已保存的综合解读已为您完整保留。
        </div>
      )}

      {/* 成员综合解读总览卡 + 下一步行动 */}
      <div className="v4-two-col">
        <section className="v4-hero-card">
          {snap ? (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <span className="v4-pill v4-pill--normal">
                  {snap.reviewStatus === 'legacy_imported'
                    ? '已保留旧版综合解读'
                    : snap.reviewStatus === 'unverified_fallback'
                      ? '第 ' + snap.version + ' 版解读（复核待补）'
                      : '第 ' + snap.version + ' 版解读 · 复核已通过'}
                </span>
                <span style={{ fontSize: 13, color: 'var(--warm-400)' }}>
                  更新于 {snap.publishedAt.slice(0, 10)}
                </span>
              </div>
              <h2>{snap.overview.headline}</h2>
              <p>{snap.overview.summary}</p>
              {snap.overview.limitations.length > 0 && (
                <div className="v4-pill v4-pill--attention" style={{ justifySelf: 'start' }}>
                  提示：{snap.overview.limitations.join('；')}
                </div>
              )}

              {snap.systems.length > 0 && (
                <div className="organ-grid" style={{ marginTop: 8 }}>
                  {snap.systems.map((sys) => (
                    <div key={sys.systemId} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 15 }}>{SYSTEM_LABELS[sys.systemId] ?? sys.systemId}</strong>
                        <span className={`v4-pill ${sys.status === 'urgent' ? 'v4-pill--urgent' : sys.status === 'attention' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                          {sys.status === 'urgent' ? '建议尽快就医' : sys.status === 'attention' ? '需温和关注' : sys.status === 'no_data' ? '暂无资料' : '整体平稳'}
                        </span>
                      </div>
                      <strong style={{ fontSize: 15, color: 'var(--warm-900)' }}>{sys.headline}</strong>
                      <p style={{ margin: 0, fontSize: 14, color: 'var(--warm-600)' }}>{sys.summary}</p>
                    </div>
                  ))}
                </div>
              )}

              {snap.crossSystemInsights.length > 0 && (
                <div className="calm-note" style={{ padding: 14, borderRadius: 12, marginTop: 6 }}>
                  <strong style={{ fontSize: 15 }}>跨系统综合联系（供就诊参考）</strong>
                  <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                    {snap.crossSystemInsights.map((ci) => (
                      <div key={ci.id}>
                        <strong>{ci.title}</strong>
                        <p>{ci.summary}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <h2>尚未生成综合健康解读</h2>
              <p>
                {overview.member.documentCount === 0
                  ? '请先前往“资料与整理”添加该成员的体检报告、化验单或检查图片。'
                  : '已收集好检查数据，点击右上角【生成综合解读】即可为您串起各系统健康状况。'}
              </p>
            </>
          )}
        </section>

        <aside className="panel">
          <div className="panel__heading">
            <h3>近期关注与下一步行动</h3>
            <span className="v4-pill v4-pill--neutral">{overview.actions.length} 项</span>
          </div>
          {overview.actions.length === 0 ? (
            <p style={{ color: 'var(--warm-600)', marginBottom: 0 }}>
              生成综合解读后，复查时间与就诊准备清单会展示在这里。
            </p>
          ) : (
            <div style={{ marginTop: 10 }}>
              {overview.actions.map((act) => {
                const done = act.status === 'completed';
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
                    <div>
                      <strong style={{ textDecoration: done ? 'line-through' : 'none', color: done ? 'var(--warm-400)' : 'var(--warm-900)' }}>
                        {act.title}
                      </strong>
                      <p style={{ margin: '4px 0', fontSize: 14, color: 'var(--warm-600)' }}>{act.firstStep}</p>
                      <div className="v4-kv-row">
                        <span className="v4-kv-chip">{act.timing}</span>
                        {act.department && <span className="v4-kv-chip">推荐科室：{act.department}</span>}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>
      </div>

      {/* 化验指标、一等临床叙事、个人备注切换区 */}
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
              {overview.clinicalFindings.map((f) => (
                <article key={f.id} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span className="v4-pill v4-pill--info">{FINDING_KIND_LABELS[f.kind] ?? '临床记录'}</span>
                    <span className={`v4-pill ${f.severityHint === 'urgent' ? 'v4-pill--urgent' : f.severityHint === 'attention' ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                      {f.severityHint === 'urgent' ? '建议及时就医' : f.severityHint === 'attention' ? '需定期关注' : f.severityHint === 'normal' ? '常规未见异常' : '待核'}
                    </span>
                  </div>
                  <strong style={{ fontSize: 17 }}>{f.title}</strong>
                  <div style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                    {f.examDate ?? '日期未标'}
                    {f.bodyPart ? ` · 部位：${f.bodyPart}` : ''}
                    {f.department ? ` · ${f.department}` : ''}
                  </div>
                  <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-700)' }}>{f.findings}</p>
                  {f.impression && (
                    <div style={{ fontSize: 14, color: 'var(--warm-900)', background: 'var(--warm-50)', padding: '8px 10px', borderRadius: 10 }}>
                      <strong>结论印象：</strong>{f.impression}
                    </div>
                  )}
                  {f.recommendations && (
                    <div style={{ fontSize: 14, color: 'var(--warm-700)' }}>
                      <strong>医生建议：</strong>{f.recommendations}
                    </div>
                  )}
                  {Object.keys(f.keyMetrics).length > 0 && (
                    <div className="v4-kv-row">
                      {Object.entries(f.keyMetrics).map(([k, v]) => (
                        <span key={k} className="v4-kv-chip">{k}: {v}</span>
                      ))}
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="secondary-button"
                      style={{ minHeight: 38, fontSize: 14 }}
                      onClick={() => onOpenEditDrawer({ kind: 'clinical_finding', item: f })}
                    >
                      <Edit3 size={15} /> 对照原图微调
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
              {overview.labTrends.filter((t) => t.points.length >= 2).length > 0 && (
                <div className="v4-cards-grid">
                  {overview.labTrends.filter((t) => t.points.length >= 2).slice(0, 6).map((series) => {
                    const last = series.points[series.points.length - 1]!;
                    const linkedLab = findSourceLab(last.sourceDocIds, series);
                    return (
                      <div key={series.seriesKey} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong>{series.displayName}</strong>
                          <span className={`v4-pill ${series.hasAbnormal ? 'v4-pill--attention' : 'v4-pill--normal'}`}>
                            {last.valueText} {series.unit ?? ''}
                          </span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                          {renderSparkline(series)}
                          <div style={{ fontSize: 13, color: 'var(--warm-600)', textAlign: 'right' }}>
                            <div>{series.points[0]!.date} → {last.date}</div>
                            {series.refText && <div>参考 {series.refText}</div>}
                          </div>
                        </div>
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
                  <div key={n.id} className="v4-doc-card" style={{ boxShadow: 'none' }}>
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
    </div>
  );
}
