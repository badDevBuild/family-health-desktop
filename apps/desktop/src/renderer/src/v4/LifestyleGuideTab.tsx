import { Activity, Eye, Leaf, Moon, ShieldCheck, Sparkles, Utensils } from 'lucide-react';
import type { V4LifestyleDomain, V4LifestyleGuideItemView, V4MemberOverview } from '@contracts';

export interface LifestyleGuideTabProps {
  overview: V4MemberOverview;
  onTriggerAssessment(): void;
}

const DOMAIN_META: ReadonlyArray<{
  id: V4LifestyleDomain;
  title: string;
  description: string;
  icon: typeof Utensils;
}> = [
  { id: 'diet', title: '饮食调整', description: '结合个体指标、消化状态与日常三餐习惯的具体吃法', icon: Utensils },
  { id: 'exercise', title: '运动与活动', description: '可落地的每周运动频率、强度、时长与保护建议', icon: Activity },
  { id: 'sleep', title: '作息与睡眠', description: '有助于代谢恢复、免疫稳定与护胃的作息节奏', icon: Moon },
  { id: 'daily_habits', title: '日常习惯与护养', description: '护胃、护颈椎、护眼、口腔护理及自我观察要点', icon: Eye },
  { id: 'supplements', title: '营养与补充剂核对', description: '非处方营养方向与正在服用保健品的就医核对建议', icon: Leaf }
];

export function LifestyleGuideTab({ overview, onTriggerAssessment }: LifestyleGuideTabProps) {
  const guide = overview.publishedAssessment?.lifestyleGuide ?? null;
  const legacyLifestyleActions = overview.actions.filter((a) => a.domain === 'lifestyle');

  const scrollToDomain = (domainId: string) => {
    const el = document.getElementById(`v4-life-${domainId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <div className="v4-disclaimer-bar">
        <span>
          <ShieldCheck size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6, color: 'var(--primary-dark)' }} />
          生活指南根据历史体检、影像与病理整理，仅供日常作息饮食参考；不包含处方药或中药调理建议。
        </span>
      </div>

      {guide ? (
        <>
          <section className="v4-hero-card">
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <div>
                <span className="eyebrow">日常健康生活指南</span>
                <h2 style={{ margin: '4px 0 0' }}>把健康关注变成每天可照着做的生活安排</h2>
              </div>
              <span className="v4-pill v4-pill--normal">共 {guide.items.length} 项具体建议</span>
            </div>

            {guide.summary && <p style={{ lineHeight: 1.75 }}>{guide.summary}</p>}

            {guide.topPriorities.length > 0 && (
              <div className="v4-system-advice">
                <strong style={{ fontSize: 16 }}>本阶段优先做好的 {guide.topPriorities.length} 件事</strong>
                <ol style={{ margin: '8px 0 0', paddingLeft: 22, display: 'grid', gap: 6 }}>
                  {guide.topPriorities.map((p, idx) => (
                    <li key={idx} style={{ fontSize: 15, color: 'var(--warm-900)' }}>{p}</li>
                  ))}
                </ol>
              </div>
            )}

            <nav className="v4-lifestyle-nav" aria-label="五大类生活指南跳转">
              {DOMAIN_META.map((dom) => {
                const Icon = dom.icon;
                const count = guide.items.filter((i) => i.domain === dom.id).length;
                return (
                  <button
                    key={dom.id}
                    type="button"
                    className="v4-lifestyle-nav__btn"
                    onClick={() => scrollToDomain(dom.id)}
                  >
                    <Icon size={20} style={{ color: 'var(--primary-dark)' }} />
                    <div>
                      <strong style={{ display: 'block', fontSize: 15 }}>{dom.title}</strong>
                      <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
                        {count > 0 ? `${count} 项建议` : '暂无特别调整'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </nav>
          </section>

          <div style={{ display: 'grid', gap: 16 }}>
            {DOMAIN_META.map((dom) => {
              const items: V4LifestyleGuideItemView[] = guide.items.filter((i) => i.domain === dom.id);
              const Icon = dom.icon;
              return (
                <section key={dom.id} id={`v4-life-${dom.id}`} className="panel v4-lifestyle-section">
                  <div className="panel__heading">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Icon size={20} style={{ color: 'var(--primary-dark)' }} />
                      <div>
                        <h3 style={{ margin: 0 }}>{dom.title}</h3>
                        <p style={{ margin: '2px 0 0', fontSize: 14, color: 'var(--warm-600)' }}>{dom.description}</p>
                      </div>
                    </div>
                    <span className="v4-pill v4-pill--neutral">{items.length} 项</span>
                  </div>

                  {items.length === 0 ? (
                    <p style={{ margin: 0, color: 'var(--warm-600)' }}>当前资料在该方面暂无需要特别调整的项目，保持原有健康习惯即可。</p>
                  ) : (
                    <div className="v4-cards-grid">
                      {items.map((item) => (
                        <article key={item.id} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                          <strong style={{ fontSize: 17, color: 'var(--warm-900)' }}>{item.title}</strong>
                          <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-900)', lineHeight: 1.7 }}>
                            {item.recommendation}
                          </p>
                          {item.why && (
                            <div style={{ fontSize: 14, color: 'var(--warm-700)', background: 'var(--warm-50)', padding: '8px 10px', borderRadius: 10 }}>
                              <strong>关联原因：</strong>{item.why}
                            </div>
                          )}
                          {item.caution && (
                            <div style={{ fontSize: 14, color: '#8c5d05', background: 'var(--warning-bg)', padding: '8px 10px', borderRadius: 10 }}>
                              <strong>注意事项：</strong>{item.caution}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      ) : (
        <section className="v4-hero-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <span className="eyebrow">日常健康生活指南</span>
              <h2 style={{ margin: '4px 0 0' }}>更新综合解读后即可生成完整五大类生活指南</h2>
            </div>
            <button
              type="button"
              className="primary-button"
              disabled={overview.assessmentJobStatus === 'running' || overview.member.documentCount === 0}
              onClick={onTriggerAssessment}
            >
              <Sparkles size={16} /> 更新综合解读
            </button>
          </div>
          <p>新版指南会结合全部检验与影像记录，拆分为饮食调整、运动建议、作息睡眠、日常护养及补充剂核对五大块。</p>

          {legacyLifestyleActions.length > 0 && (
            <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
              <strong style={{ fontSize: 16 }}>已保留的此前日常行动建议（{legacyLifestyleActions.length} 项）</strong>
              {legacyLifestyleActions.map((act) => (
                <div key={act.id} className="v4-finding-card" style={{ boxShadow: 'none' }}>
                  <strong>{act.title}</strong>
                  <p style={{ margin: 0, fontSize: 15 }}>{act.firstStep}</p>
                  <span className="v4-kv-chip" style={{ justifySelf: 'start' }}>节奏：{act.timing}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
