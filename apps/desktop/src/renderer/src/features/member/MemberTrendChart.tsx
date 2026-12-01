import { useLayoutEffect, useRef, useState } from 'react';
import type { MetricSeriesSummary, TrendPointV2 } from '@contracts';
import { formatResult } from './metric-presentation.js';
import { memberText } from './member-content.js';

const WIDTH = 760;
const HEIGHT = 250;
const PADDING = { left: 52, right: 24, top: 24, bottom: 42 };
const abnormalFlagLabels: Record<TrendPointV2['abnormalFlag'], string> = {
  high: '偏高', low: '偏低', positive: '阳性', negative: '阴性', normal: '正常', unknown: '未标记'
};

function xFor(point: TrendPointV2, timestamps: number[], width: number): number {
  if (point.timestamp === null || timestamps.length === 0) return PADDING.left;
  const min = Math.min(...timestamps);
  const max = Math.max(...timestamps);
  if (min === max) return width / 2;
  return PADDING.left + ((point.timestamp - min) / (max - min)) * (width - PADDING.left - PADDING.right);
}

export function MemberTrendChart({ series, onSelectPoint }: {
  series: MetricSeriesSummary;
  onSelectPoint?: (point: TrendPointV2) => void;
}) {
  const plotRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(WIDTH);
  const exact = series.points.filter((point) => point.comparable && point.comparator === 'eq'
    && point.timestamp !== null && point.numericValue !== null);
  const hasExactPoints = exact.length > 0;
  useLayoutEffect(() => {
    const plot = plotRef.current;
    if (!plot || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(Math.max(280, Math.round(entry.contentRect.width)));
    });
    observer.observe(plot);
    return () => observer.disconnect();
  }, [series.id, hasExactPoints]);
  if (exact.length === 0) {
    return <div className="member-trend-empty">这些记录的日期或检测条件不明确，或结果带有“&lt; / &gt;”，暂不能直接比较。完整结果见下方表格。{memberText(series.trendFacts.statement) && <p>{memberText(series.trendFacts.statement)}</p>}</div>;
  }
  const values = exact.flatMap((point) => [point.numericValue!, point.referenceLow, point.referenceHigh].filter((value): value is number => value !== null));
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const padding = Math.max((rawMax - rawMin) * 0.12, Math.abs(rawMax || 1) * 0.04, 0.1);
  const min = rawMin - padding;
  const max = rawMax + padding;
  const yFor = (value: number) => PADDING.top + ((max - value) / (max - min)) * (HEIGHT - PADDING.top - PADDING.bottom);
  const timestamps = exact.map((point) => point.timestamp!);
  // 只连接原始序列中相邻的精确点。界限值、缺失值或不可比记录会显式打断折线，
  // 避免用一条线跨过未知的中间状态。
  const pointIndex = new Map(series.points.map((point, index) => [point.id, index]));
  // 同一天多条记录不跨接到前后日期，避免用任意一个同日值代表整天。
  const timestampCounts = new Map<number, number>();
  exact.forEach((point) => timestampCounts.set(point.timestamp!, (timestampCounts.get(point.timestamp!) ?? 0) + 1));
  const canConnect = (previous: TrendPointV2, point: TrendPointV2) =>
    pointIndex.get(point.id) === (pointIndex.get(previous.id) ?? -2) + 1
    && point.timestamp! > previous.timestamp!
    && timestampCounts.get(point.timestamp!) === 1 && timestampCounts.get(previous.timestamp!) === 1;
  const dataSegments = exact.slice(1).flatMap((point, index) => {
    const previous = exact[index]!;
    return canConnect(previous, point)
      ? [[previous, point] as const]
      : [];
  });
  const referenceSegments = (key: 'referenceHigh' | 'referenceLow') => exact.slice(1).flatMap((point, index) => {
    const previous = exact[index]!;
    return canConnect(previous, point)
      && previous[key] !== null && point[key] !== null
      ? [[previous, point] as const]
      : [];
  });
  const ticks = [max, (max + min) / 2, min];
  // 文字按实际横坐标留出间隔；同日或密集检查仍保留全部点与表格记录。
  const visibleDateLabels = new Set<number>([0]);
  const lastIndex = exact.length - 1;
  const lastX = xFor(exact[lastIndex]!, timestamps, width);
  let lastLabelX = xFor(exact[0]!, timestamps, width);
  exact.forEach((point, index) => {
    const x = xFor(point, timestamps, width);
    if (index > 0 && index < lastIndex && x - lastLabelX >= 136 && lastX - x >= 136) {
      visibleDateLabels.add(index);
      lastLabelX = x;
    }
  });
  if (lastX - lastLabelX >= 136) visibleDateLabels.add(lastIndex);

  return <div className="member-trend-chart" aria-label={`${series.name}按真实日期间距绘制的趋势图，单位 ${series.unit ?? '未记录'}`}>
    <div className="member-trend-plot" ref={plotRef}><svg viewBox={`0 0 ${width} ${HEIGHT}`} role="img">
      <title>{series.name}趋势；单位 {series.unit ?? '未记录'}；横轴按真实日期间隔，纵轴随可见数据自适应</title>
      {ticks.map((tick) => <g key={tick}><line x1={PADDING.left} x2={width - PADDING.right} y1={yFor(tick)} y2={yFor(tick)} className="trend-grid-line" /><text x={PADDING.left - 8} y={yFor(tick) + 4} textAnchor="end">{tick.toFixed(2).replace(/\.00$/, '')}</text></g>)}
      {referenceSegments('referenceHigh').map(([left, right]) => <path key={`high-${left.id}-${right.id}`} d={`M ${xFor(left, timestamps, width)} ${yFor(left.referenceHigh!)} L ${xFor(right, timestamps, width)} ${yFor(right.referenceHigh!)}`} className="trend-reference-line" />)}
      {referenceSegments('referenceLow').map(([left, right]) => <path key={`low-${left.id}-${right.id}`} d={`M ${xFor(left, timestamps, width)} ${yFor(left.referenceLow!)} L ${xFor(right, timestamps, width)} ${yFor(right.referenceLow!)}`} className="trend-reference-line" />)}
      {dataSegments.map(([left, right]) => <path key={`${left.id}-${right.id}`} d={`M ${xFor(left, timestamps, width)} ${yFor(left.numericValue!)} L ${xFor(right, timestamps, width)} ${yFor(right.numericValue!)}`} className="trend-data-line" />)}
      {exact.map((point, index) => <g
        key={point.id}
        tabIndex={0}
        role={onSelectPoint ? 'button' : 'img'}
        aria-label={`${point.time.value ?? '日期未记录'}，${formatResult(point.displayValue, point.unit)}，报告标记 ${abnormalFlagLabels[point.abnormalFlag]}${onSelectPoint ? '，点击查看原始依据' : ''}`}
        onClick={onSelectPoint ? () => onSelectPoint(point) : undefined}
        onKeyDown={onSelectPoint ? (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelectPoint(point);
          }
        } : undefined}
      >
        <title>{point.time.value ?? '日期未记录'}：{formatResult(point.displayValue, point.unit)}{onSelectPoint ? '（点击查看原始依据）' : ''}</title>
        <circle cx={xFor(point, timestamps, width)} cy={yFor(point.numericValue!)} r="6" className={['high', 'low', 'positive'].includes(point.abnormalFlag) ? 'trend-dot is-attention' : 'trend-dot'} />
        {visibleDateLabels.has(index) && <text x={xFor(point, timestamps, width)} y={HEIGHT - 18} textAnchor={index === 0 ? 'start' : index === exact.length - 1 ? 'end' : 'middle'}>{point.time.value}</text>}
      </g>)}
    </svg></div>
    <div className="member-trend-legend"><span><i className="is-value" />报告数值{series.unit ? `（${series.unit}）` : ''}</span>{(referenceSegments('referenceHigh').length > 0 || referenceSegments('referenceLow').length > 0) && <span><i className="is-reference" />各次报告参考范围</span>}<span>{memberText(series.trendFacts.statement)}</span></div>
  </div>;
}
