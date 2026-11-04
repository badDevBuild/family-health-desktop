// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HealthAction } from '@contracts';
import { DailyLifeGuide } from './DailyLifeGuide.js';
import { HealthImprovementRoute } from './HealthImprovementRoute.js';

afterEach(cleanup);
const action = (id: string, rank: number | null): HealthAction => ({
  id, dedupeKey: id, systemIds: [], claimIds: [], kind: 'habit', lifestyleDomain: 'activity', lifestyleBasis: 'general',
  title: `活动${id}`, why: '维持活动习惯', firstStep: '本周按舒适节奏活动，已有习惯先保持。', timing: null,
  timingBasis: 'practical_trial', reviewPlan: '一周后回顾次日精力再决定保持或调整。', caution: '有不适时停止。',
  urgency: 'routine', evidenceIds: [], knowledgeSourceIds: [], healthImprovement: {
    goal: `目标${id}`, startingPoint: '已知基础与未知基础分开说明。', focusRank: rank,
    priorityReason: `选择${id}的原因`, progression: { when: '次日恢复良好且无活动限制时', change: '只增加一个活动维度' },
    adjustment: '疲劳影响生活时先减量', reviewSignals: ['完成时舒适程度', '次日精力']
  }
});

it('首页按已发布重点排序，完整行动及条件可读，不自动采纳或更新', () => {
  const actions = [action('support', null), action('second', 2), action('first', 1)];
  const unchanged = structuredClone(actions); const refresh = vi.fn(); const scroll = vi.fn();
  render(<DailyLifeGuide items={actions.map((a) => ({ id: a.id, title: a.title, domain: 'activity', action: a }))}
    stale={false} hasAdvice hasPlans={false} onRefresh={refresh} renderItem={(item) => <article key={item.id}
      id={`daily-life-action-${item.id}`} tabIndex={-1}><HealthImprovementRoute action={item.action!} /></article>} />);
  const focus = screen.getByRole('region', { name: '这阶段的健康提升目标' });
  expect(within(focus).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['目标first', '目标second']);
  expect(within(focus).getAllByText('本周按舒适节奏活动，已有习惯先保持。')).toHaveLength(2);
  expect(within(focus).getAllByText('有不适时停止。')).toHaveLength(2);
  const target = document.getElementById('daily-life-action-first')!;
  Object.defineProperty(target, 'scrollIntoView', { value: scroll });
  fireEvent.click(within(focus).getAllByRole('button', { name: '查看进阶与回顾' })[0]!);
  expect(scroll).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(target);
  expect(refresh).not.toHaveBeenCalled(); expect(actions).toEqual(unchanged);
});

it('路线保留基础、完整进阶前提、调整和回顾，不显示虚构完成进度', () => {
  render(<HealthImprovementRoute action={action('one', 1)} />);
  const region = screen.getByRole('region', { name: '健康提升路线' });
  expect(within(region).getByText('次日恢复良好且无活动限制时')).toBeTruthy();
  expect(within(region).getByText('疲劳影响生活时先减量')).toBeTruthy();
  expect(within(region).getByText('一周后回顾次日精力再决定保持或调整。')).toBeTruthy();
  expect(within(region).getAllByRole('listitem')).toHaveLength(2);
  expect(screen.queryByRole('progressbar')).toBeNull(); expect(screen.queryByRole('checkbox')).toBeNull();
});

it('旧快照不补造路线，原医生安排不显示生活进阶', () => {
  const a = action('old', null); delete a.healthImprovement;
  const { rerender, container } = render(<HealthImprovementRoute action={a} />);
  expect(container.textContent).toBe('');
  rerender(<HealthImprovementRoute action={{ ...action('doctor', 1), kind: 'documented_plan' }} />);
  expect(container.textContent).toBe('');
});
