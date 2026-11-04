import type { HealthAction } from '@contracts';
import { memberText } from './member-content.js';

/** 只展示已发布路线；没有反馈不计算进度，不替用户升级或采纳行动。 */
export function HealthImprovementRoute({ action }: { action: HealthAction }) {
  const plan = action.healthImprovement;
  if (!plan || !['habit', 'self_monitor'].includes(action.kind)) return null;
  return <section className="health-improvement-route" aria-label="健康提升路线">
    <p><strong>这阶段的目标</strong>{memberText(plan.goal)}</p>
    <details>
      <summary>当前基础、进阶与效果回顾</summary>
      <dl>
        <div><dt>从哪里开始</dt><dd>{memberText(plan.startingPoint)}</dd></div>
        <div><dt>为什么值得做</dt><dd>{memberText(plan.priorityReason)}</dd></div>
        {plan.progression && <>
          <div><dt>达到什么条件再进阶</dt><dd>{memberText(plan.progression.when)}</dd></div>
          <div><dt>满足条件后的下一步</dt><dd>{memberText(plan.progression.change)}</dd></div>
        </>}
        <div><dt>何时调整做法</dt><dd>{memberText(plan.adjustment)}</dd></div>
        <div><dt>观察哪些变化</dt><dd><ul>{plan.reviewSignals.map((signal, index) => <li key={index}>{memberText(signal)}</li>)}</ul></dd></div>
        {action.reviewPlan && <div><dt>如何回顾效果</dt><dd>{memberText(action.reviewPlan)}</dd></div>}
      </dl>
    </details>
  </section>;
}
