import { useState } from 'react';
import { Activity, ChevronDown, ChevronRight, Eye, Leaf, Moon, Sparkles, Utensils } from 'lucide-react';
import type { V4LifestyleDomain, V4MemberOverview } from '@contracts';

export interface LifestyleGuideTabProps {
  overview: V4MemberOverview;
  onTriggerAssessment(): void;
}

const DOMAIN_META: ReadonlyArray<{
  id: V4LifestyleDomain;
  title: string;
  toneClass: string;
  icon: typeof Utensils;
}> = [
  { id: 'diet', title: '饮食调整', toneClass: 'v4-domain-badge--diet', icon: Utensils },
  { id: 'exercise', title: '运动与活动', toneClass: 'v4-domain-badge--exercise', icon: Activity },
  { id: 'sleep', title: '作息与睡眠', toneClass: 'v4-domain-badge--sleep', icon: Moon },
  { id: 'daily_habits', title: '日常护养习惯', toneClass: 'v4-domain-badge--habits', icon: Eye },
  { id: 'supplements', title: '营养与补充剂核对', toneClass: 'v4-domain-badge--supplements', icon: Leaf }
];

const RHYTHM_PATTERNS: readonly RegExp[] = [
  /每周(?:保持|进行|至少)?\s*\d+[～~\-－]?\d*\s*次/g,
  /每次(?:不少于|约)?\s*\d+[～~\-－]?\d*\s*分钟/g,
  /每\s*\d+[～~\-－]?\d*\s*(?:分钟|小时)/g,
  /\d+\s*[～~\-－]\s*\d+\s*小时睡眠/g,
  /晚上\s*\d+\s*点前/g,
  /三餐(?:需|应)?定时定量|餐后[散步走动]+|巴氏刷牙法|软毛牙刷|生理海盐水|20-20-20/g
];

function extractRhythmChips(text: string): string[] {
  const chips: string[] = [];
  const seen = new Set<string>();
  for (const pat of RHYTHM_PATTERNS) {
    const matches = text.match(pat);
    if (!matches) continue;
    for (const raw of matches) {
      const cleaned = raw.trim();
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        chips.push(cleaned);
      }
      if (chips.length >= 3) return chips;
    }
  }
  return chips;
}

export function LifestyleGuideTab({ overview, onTriggerAssessment }: LifestyleGuideTabProps) {
  const [activeDomain, setActiveDomain] = useState<'all' | V4LifestyleDomain>('all');
  const [expandedWhyIds, setExpandedWhyIds] = useState<Record<string, boolean>>({});
  const guide = overview.publishedAssessment?.lifestyleGuide ?? null;
  const legacyLifestyleActions = overview.actions.filter((a) => a.domain === 'lifestyle');

  if (!guide) {
    return (
      <section className="v4-hero-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <h2 style={{ margin: 0 }}>更新综合解读后即可生成五大类生活指南</h2>
          <button
            type="button"
            className="primary-button"
            disabled={overview.assessmentJobStatus === 'running' || overview.member.documentCount === 0}
            onClick={onTriggerAssessment}
          >
            <Sparkles size={16} /> 更新综合解读
          </button>
        </div>
        <p>新版指南会把饮食、运动、作息、日常护养和补充剂核对拆分成清晰节奏卡片，一眼照着做。</p>
        {legacyLifestyleActions.length > 0 && (
          <div className="v4-cards-grid" style={{ marginTop: 8 }}>
            {legacyLifestyleActions.map((act) => (
              <div key={act.id} className="v4-soft-surface" style={{ display: 'grid', gap: 6 }}>
                <strong>{act.title}</strong>
                <p style={{ margin: 0, fontSize: 15 }}>{act.firstStep}</p>
                <span className="v4-kv-chip" style={{ justifySelf: 'start' }}>节奏：{act.timing}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  const visibleItems = activeDomain === 'all'
    ? guide.items
    : guide.items.filter((i) => i.domain === activeDomain);

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      {/* 优先小事步骤卡 + 总方向 */}
      <section className="v4-hero-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <h2 style={{ margin: 0 }}>日常生活安排与节奏指南</h2>
          <span className="v4-pill v4-pill--normal">五大领域 · 共 {guide.items.length} 项具体做法</span>
        </div>

        {guide.summary && <p style={{ margin: 0, color: 'var(--warm-700)' }}>{guide.summary}</p>}

        {guide.topPriorities.length > 0 && (
          <div className="v4-priority-steps" aria-label="本阶段优先做好的事">
            {guide.topPriorities.map((priority, idx) => (
              <div key={idx} className="v4-priority-step-card">
                <span className="v4-step-num" aria-hidden="true">{idx + 1}</span>
                <strong>{priority}</strong>
              </div>
            ))}
          </div>
        )}

        <div className="button-row" role="group" aria-label="按生活领域筛选">
          <button
            type="button"
            className={activeDomain === 'all' ? 'primary-button' : 'secondary-button'}
            onClick={() => setActiveDomain('all')}
          >
            全部领域 ({guide.items.length})
          </button>
          {DOMAIN_META.map((dom) => {
            const Icon = dom.icon;
            const count = guide.items.filter((i) => i.domain === dom.id).length;
            return (
              <button
                key={dom.id}
                type="button"
                className={activeDomain === dom.id ? 'primary-button' : 'secondary-button'}
                onClick={() => setActiveDomain(dom.id)}
              >
                <Icon size={16} />
                <span>{dom.title} ({count})</span>
              </button>
            );
          })}
        </div>
      </section>

      <div className="v4-cards-grid">
        {visibleItems.map((item) => {
          const domMeta = DOMAIN_META.find((d) => d.id === item.domain) ?? DOMAIN_META[3]!;
          const Icon = domMeta.icon;
          const chips = extractRhythmChips(item.recommendation);
          const hasExtra = Boolean(item.why || item.caution);
          const isOpen = Boolean(expandedWhyIds[item.id]);

          return (
            <article key={item.id} className="v4-finding-card v4-finding-card--flex">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className={`v4-organ-badge ${domMeta.toneClass}`}>
                    <Icon size={19} />
                  </span>
                  <span style={{ fontSize: 13, fontWeight: 650, color: 'var(--warm-700)' }}>{domMeta.title}</span>
                </div>
              </div>

              <strong style={{ fontSize: 18, color: 'var(--warm-900)' }}>{item.title}</strong>

              {chips.length > 0 && (
                <div className="v4-kv-row">
                  {chips.map((c) => (
                    <span key={c} className="v4-pill v4-pill--normal">{c}</span>
                  ))}
                </div>
              )}

              <p style={{ margin: 0, fontSize: 15, color: 'var(--warm-700)', lineHeight: 1.65 }}>
                {item.recommendation}
              </p>

              {hasExtra && (
                <div>
                  <button
                    type="button"
                    className="text-button"
                    style={{ fontSize: 14, padding: 0 }}
                    aria-expanded={isOpen}
                    onClick={() => setExpandedWhyIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                  >
                    {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    {isOpen ? '收起原因与提醒' : '查看原因与注意事项'}
                  </button>
                  {isOpen && (
                    <div className="v4-soft-surface" style={{ marginTop: 8, display: 'grid', gap: 6, fontSize: 14 }}>
                      {item.why && <div><strong>为什么这样做：</strong>{item.why}</div>}
                      {item.caution && <div style={{ color: '#8c5d05' }}><strong>注意事项：</strong>{item.caution}</div>}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
