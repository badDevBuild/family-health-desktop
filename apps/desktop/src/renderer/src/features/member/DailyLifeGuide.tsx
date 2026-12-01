import type { ReactNode } from 'react';
import { Activity, Eye, Leaf, Moon, ShieldCheck, Utensils } from 'lucide-react';
import { dailyLifeDomains, type DailyLifeItem } from './daily-life-content.js';
import { memberText } from './member-content.js';
import { scrollToReadingSection } from '../../components/reading-navigation.js';

export function DailyLifeGuide({ items, stale, hasAdvice, hasPlans, renderItem, medicalAdvice, plans, questions }: {
  items: DailyLifeItem[];
  stale: boolean;
  hasAdvice: boolean;
  hasPlans: boolean;
  onRefresh(): void;
  renderItem(item: DailyLifeItem, index: number): ReactNode;
  medicalAdvice?: ReactNode;
  plans?: ReactNode;
  questions?: ReactNode;
}) {
  const missingDomains = dailyLifeDomains.filter((domain) => !items.some((item) => item.domain === domain.id));
  const otherItems = items.filter((item) => item.domain === 'other');
  const eligiblePriorities = items.filter((item) => item.proposal?.status !== 'dismissed' && memberText(item.title));
  const focusItems = eligiblePriorities.filter((item) => item.action?.healthImprovement
    && item.action.healthImprovement.focusRank !== null)
    .sort((left, right) => left.action!.healthImprovement!.focusRank! - right.action!.healthImprovement!.focusRank!)
    .slice(0, 3);
  const dailyPriorities: DailyLifeItem[] = [];
  const selectedDomains = new Set<DailyLifeItem['domain']>();
  // 首页入口先覆盖不同生活主题，完整建议仍按原主题、原顺序保留在下方。
  for (const item of eligiblePriorities) {
    if (selectedDomains.has(item.domain)) continue;
    dailyPriorities.push(item);
    selectedDomains.add(item.domain);
    if (dailyPriorities.length === 3) break;
  }
  if (dailyPriorities.length < 3) {
    const selectedItems = new Set(dailyPriorities);
    dailyPriorities.push(...eligiblePriorities.filter((item) => !selectedItems.has(item)).slice(0, 3 - dailyPriorities.length));
  }
  const openTopic = (domain: string) => {
    scrollToReadingSection(`daily-life-${domain}`);
  };
  const domainIcons = { diet: Utensils, activity: Activity, sleep: Moon, supplements: Leaf, daily_routine: Eye };
  return <div className="daily-life-guide">
    <div className="medical-disclaimer-banner" role="note" aria-label="医疗参考说明">
      <ShieldCheck size={18} aria-hidden="true" />
      <span>以下内容由 AI 辅助整理自您的检查原件，仅供家庭健康参考，不构成医疗诊断、处方或调药依据；如有胸痛、呼吸困难等急症请立即就医。</span>
    </div>
    <section className="panel daily-life-hero">
      <span className="eyebrow">日常生活</span>
      <h2>{stale && hasAdvice ? '此前的生活建议' : !hasAdvice && hasPlans ? '暂时没有新的行动建议' : focusItems.length ? '让身体和日常状态更好' : '把健康建议放进每天的生活'}</h2>
      <p>{stale ? '这些建议仍可回看。更新健康解读后，再将新的建议加入计划；自己的计划和进度仍保留。' : focusItems.length ? '先把这阶段最值得做的几件事放进生活，适应后再进阶。回顾自己的感受和变化，决定继续、调整或保持。' : '从饮食、运动、睡眠和日常照顾一起看，选择适合自己的做法。'}</p>
      {focusItems.length > 0 && <section className="health-improvement-focus" aria-label="这阶段的健康提升目标">
        <h3>这阶段的健康提升目标</h3>
        <div>{focusItems.map((item) => {
          const action = item.action!;
          const plan = action.healthImprovement!;
          return <article key={item.id}>
            <h4>{memberText(plan.goal)}</h4>
            <p>{memberText(plan.priorityReason)}</p>
            <strong>本周行动</strong><p>{memberText(action.firstStep)}</p>
            {action.caution && <p className="health-improvement-condition">{memberText(action.caution)}</p>}
            <button className="secondary-button" onClick={() => scrollToReadingSection(`daily-life-action-${item.id}`)}>查看进阶与回顾</button>
          </article>;
        })}</div>
        <p className="muted-copy">按实际适应情况调整。以后可自愿补充感受或新的检查结果，再更新建议。</p>
      </section>}
      <nav className="daily-life-navigation" aria-label="五类日常生活建议">{dailyLifeDomains.map((domain) => {
        const Icon = domainIcons[domain.id];
        const count = items.filter((item) => item.domain === domain.id).length;
        return <button key={domain.id} aria-label={`${domain.title} ${count > 0 ? `${count} 项建议` : '尚无建议'}`} onClick={() => openTopic(domain.id)}><Icon size={22} aria-hidden="true" /><strong>{domain.title}</strong><span>{count > 0 ? `${count} 项建议` : '尚无建议'}</span></button>;
      })}</nav>
      {focusItems.length === 0 && dailyPriorities.length > 0 && <div className="daily-life-priorities"><h3>先从这些小事开始</h3><ol>{dailyPriorities.map((item) => <li key={item.id}><button onClick={() => openTopic(item.domain)}>{dailyLifeDomains.find((domain) => domain.id === item.domain)?.title ?? '其他日常建议'}：{memberText(item.title)}</button></li>)}</ol></div>}
      {missingDomains.length > 0 && <div className="daily-life-update" role="status"><p>{missingDomains.map((domain) => domain.title).join('、')}方面本次暂未发布可采用的建议。已有报告和建议仍保留；没有可靠建议时保持空白，不需要重复确认或重新上传。</p></div>}
    </section>
    <div className="daily-life-sections">{dailyLifeDomains.map((domain) => {
      const domainItems = items.filter((item) => item.domain === domain.id);
      return <section className="panel daily-life-topic" id={`daily-life-${domain.id}`} key={domain.id} tabIndex={-1} aria-label={domain.title}>
        <div className="panel__heading"><div><h3>{domain.title}</h3><p>{domain.description}</p></div></div>
        {domainItems.length > 0 ? <div className="member-proposal-list">{domainItems.map(renderItem)}</div> : <p className="daily-life-empty">目前还没有这一部分的建议。</p>}
      </section>;
    })}</div>
    {otherItems.length > 0 && <section className="panel daily-life-topic" id="daily-life-other" tabIndex={-1}><h3>其他日常建议</h3><div className="member-proposal-list">{otherItems.map(renderItem)}</div></section>}
    {medicalAdvice}
    {plans}
    {questions}
  </div>;
}
