import { useState } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-react';
import type { V4AssessmentSystemView, V4LabTrendSeriesView } from '@contracts';

export function SystemStatusDistributionBar({
  systems,
  onFilterClick
}: {
  systems: readonly V4AssessmentSystemView[];
  onFilterClick?(targetSystemId: string): void;
}) {
  if (systems.length === 0) return null;
  const urgent = systems.filter((s) => s.status === 'urgent');
  const attention = systems.filter((s) => s.status === 'attention');
  const normal = systems.filter((s) => s.status === 'normal');
  const noData = systems.filter((s) => s.status === 'no_data');
  const total = systems.length;

  const segments = [
    { key: 'urgent', count: urgent.length, label: '建议就医', cls: 'is-urgent', firstId: urgent[0]?.systemId },
    { key: 'attention', count: attention.length, label: '需温和关注', cls: 'is-attention', firstId: attention[0]?.systemId },
    { key: 'normal', count: normal.length, label: '整体平稳', cls: 'is-normal', firstId: normal[0]?.systemId },
    { key: 'no_data', count: noData.length, label: '待补资料', cls: 'is-neutral', firstId: noData[0]?.systemId }
  ].filter((seg) => seg.count > 0);

  return (
    <div className="v4-dist-wrap" aria-label="各身体系统状态分布">
      <div className="v4-dist-bar" role="presentation">
        {segments.map((seg) => (
          <div
            key={seg.key}
            className={`v4-dist-seg ${seg.cls}`}
            style={{ width: `${(seg.count / total) * 100}%` }}
            title={`${seg.label} ${seg.count} 个系统`}
          />
        ))}
      </div>
      <div className="v4-dist-legend">
        {segments.map((seg) => (
          <button
            key={seg.key}
            type="button"
            className="v4-dist-chip"
            onClick={() => seg.firstId && onFilterClick?.(seg.firstId)}
          >
            <i className={`v4-dist-dot ${seg.cls}`} aria-hidden="true" />
            <span>{seg.label} {seg.count} 项</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function computeDeltaDirection(series: V4LabTrendSeriesView): 'up' | 'down' | 'flat' | null {
  const nums = series.points.map((p) => p.numericValue).filter((v): v is number => v !== null);
  if (nums.length < 2) return null;
  const prev = nums[nums.length - 2]!;
  const curr = nums[nums.length - 1]!;
  const span = Math.max(Math.abs(prev), 1e-6);
  if ((curr - prev) / span > 0.03) return 'up';
  if ((prev - curr) / span > 0.03) return 'down';
  return 'flat';
}

export function ReferenceRangeGauge({ series }: { series: V4LabTrendSeriesView }) {
  const latest = series.points[series.points.length - 1];
  if (!latest) return null;

  const val = latest.numericValue;
  const low = series.refLow;
  const high = series.refHigh;
  const isAbnormal = latest.abnormalFlag === 'high' || latest.abnormalFlag === 'low'
    || latest.abnormalFlag === 'positive' || latest.abnormalFlag === 'abnormal';
  const delta = computeDeltaDirection(series);

  // 计算标尺范围 [minScale, maxScale] 与绿色正常区区间 [greenLeft%, greenWidth%]
  let showRuler = false;
  let greenLeftPct = 20;
  let greenWidthPct = 60;
  let markerPct = 50;

  if (val !== null && (low !== null || high !== null)) {
    showRuler = true;
    const baseLow = low ?? 0;
    const baseHigh = high ?? Math.max(val * 1.4, baseLow * 2, 10);
    const bandSpan = Math.max(baseHigh - baseLow, 0.001);
    const minScale = low !== null
      ? Math.min(baseLow - bandSpan * 0.45, val - bandSpan * 0.15)
      : Math.min(0, val);
    const maxScale = high !== null
      ? Math.max(baseHigh + bandSpan * 0.45, val + bandSpan * 0.15)
      : Math.max(baseLow * 2.2, val * 1.25);
    const fullSpan = Math.max(maxScale - minScale, 0.001);

    const clampPct = (v: number) => Math.min(96, Math.max(4, ((v - minScale) / fullSpan) * 100));
    const gStart = low !== null ? clampPct(low) : 0;
    const gEnd = high !== null ? clampPct(high) : 100;
    greenLeftPct = gStart;
    greenWidthPct = Math.max(8, gEnd - gStart);
    markerPct = clampPct(val);
  }

  return (
    <div className="v4-gauge">
      <div className="v4-gauge__top">
        <span className={`v4-gauge__value ${isAbnormal ? 'is-attention' : 'is-normal'}`}>
          {latest.valueText}
          {series.unit && <small>{series.unit}</small>}
        </span>
        <span className="v4-gauge__meta">
          {delta === 'up' && <><ArrowUpRight size={15} /> 较前升高</>}
          {delta === 'down' && <><ArrowDownRight size={15} /> 较前下降</>}
          {delta === 'flat' && <><ArrowRight size={15} /> 基本持平</>}
          {delta === null && (isAbnormal ? '超出参考区' : '在参考区')}
        </span>
      </div>

      {showRuler && (
        <div className="v4-gauge__track" role="img" aria-label={`${series.displayName}当前 ${latest.valueText}，参考范围 ${series.refText ?? ''}`}>
          <div
            className="v4-gauge__normal-zone"
            style={{ left: `${greenLeftPct}%`, width: `${greenWidthPct}%` }}
          />
          <div
            className={`v4-gauge__marker ${isAbnormal ? 'is-attention' : 'is-normal'}`}
            style={{ left: `${markerPct}%` }}
          />
        </div>
      )}

      <div className="v4-gauge__bounds">
        <span>最近日期 {latest.date}</span>
        <span>参考 {series.refText ?? (low !== null || high !== null ? `${low ?? ''}～${high ?? ''}` : '未标')}</span>
      </div>
    </div>
  );
}

function shortDateLabel(raw: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(raw.trim());
  if (!m) return raw.slice(0, 7);
  return `${m[1]!.slice(2)}-${m[2]}`;
}

export function TrendLineChart({
  series,
  onSelectLatest
}: {
  series: V4LabTrendSeriesView;
  onSelectLatest?(): void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const numericPoints = series.points
    .map((p, idx) => ({ p, idx }))
    .filter((entry): entry is { p: typeof series.points[number]; idx: number } => entry.p.numericValue !== null);

  // 非数值型（例如 阴性 → 阳性 → 阴性）：渲染为清晰的串珠状态轨迹图
  if (numericPoints.length < 2) {
    return (
      <div className="v4-bead-timeline" aria-label={`${series.displayName}历次状态变化`}>
        {series.points.map((pt, idx) => {
          const isAbn = pt.abnormalFlag !== 'normal' && pt.abnormalFlag !== 'negative' && pt.abnormalFlag !== 'unknown';
          return (
            <div key={`${pt.date}-${idx}`} className="v4-bead-item">
              <span className={`v4-bead-dot ${isAbn ? 'is-attention' : 'is-normal'}`} />
              <strong style={{ fontSize: 13 }}>{pt.valueText}</strong>
              <small style={{ fontSize: 12, color: 'var(--warm-600)' }}>{shortDateLabel(pt.date)}</small>
            </div>
          );
        })}
      </div>
    );
  }

  const width = 420;
  const height = 160;
  const pad = { left: 42, right: 20, top: 20, bottom: 30 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const allVals = numericPoints.map((x) => x.p.numericValue!);
  const refBounds = [series.refLow, series.refHigh].filter((v): v is number => v !== null);
  const rawMin = Math.min(...allVals, ...refBounds);
  const rawMax = Math.max(...allVals, ...refBounds);
  const yPad = Math.max((rawMax - rawMin) * 0.16, Math.abs(rawMax || 1) * 0.08, 0.2);
  const yMin = rawMin - yPad;
  const yMax = rawMax + yPad;
  const ySpan = Math.max(yMax - yMin, 0.001);

  const xOf = (i: number) => pad.left + (i * plotW) / Math.max(1, numericPoints.length - 1);
  const yOf = (val: number) => pad.top + ((yMax - val) / ySpan) * plotH;

  const coords = numericPoints.map((item, i) => ({
    x: xOf(i),
    y: yOf(item.p.numericValue!),
    pt: item.p
  }));

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${(pad.top + plotH).toFixed(1)} L${coords[0]!.x.toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;

  const strokeColor = series.hasAbnormal ? '#D4910A' : '#3B9B6F';
  const fillId = `v4-area-${series.seriesKey.replace(/[^a-zA-Z0-9]/g, '')}`;

  const bandTopVal = series.refHigh !== null ? Math.min(series.refHigh, yMax) : yMax;
  const bandBotVal = series.refLow !== null ? Math.max(series.refLow, yMin) : yMin;
  const hasRefBand = series.refLow !== null || series.refHigh !== null;
  const bandY = yOf(bandTopVal);
  const bandH = Math.max(0, yOf(bandBotVal) - bandY);

  const activeCoord = hoverIdx !== null ? coords[hoverIdx] : coords[coords.length - 1]!;
  const labelIndices = new Set<number>([0, coords.length - 1]);
  if (coords.length >= 4) labelIndices.add(Math.floor((coords.length - 1) / 2));

  return (
    <div className="v4-trend-svg-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="v4-trend-svg"
        role="img"
        aria-label={`${series.displayName}历次变化趋势图`}
      >
        <defs>
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.18" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* 绿色正常参考区间背景带 */}
        {hasRefBand && (
          <rect
            x={pad.left}
            y={bandY}
            width={plotW}
            height={bandH}
            fill="rgba(59, 155, 111, 0.11)"
            rx="4"
          />
        )}
        {series.refHigh !== null && (
          <line
            x1={pad.left}
            x2={width - pad.right}
            y1={yOf(series.refHigh)}
            y2={yOf(series.refHigh)}
            stroke="#3B9B6F"
            strokeWidth="1"
            strokeDasharray="4 4"
            opacity="0.7"
          />
        )}
        {series.refLow !== null && (
          <line
            x1={pad.left}
            x2={width - pad.right}
            y1={yOf(series.refLow)}
            y2={yOf(series.refLow)}
            stroke="#3B9B6F"
            strokeWidth="1"
            strokeDasharray="4 4"
            opacity="0.7"
          />
        )}

        {/* Y 轴参考上下刻度文字 */}
        <text x={pad.left - 6} y={pad.top + 8} textAnchor="end" fontSize="11" fill="#9C9690">
          {Number(yMax.toFixed(1))}
        </text>
        <text x={pad.left - 6} y={pad.top + plotH} textAnchor="end" fontSize="11" fill="#9C9690">
          {Number(yMin.toFixed(1))}
        </text>

        <path d={areaPath} fill={`url(#${fillId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="v4-trend-line-anim"
        />

        {coords.map((c, idx) => {
          const isAbn = c.pt.abnormalFlag !== 'normal' && c.pt.abnormalFlag !== 'negative' && c.pt.abnormalFlag !== 'unknown';
          const isHovered = hoverIdx === idx || (hoverIdx === null && idx === coords.length - 1);
          const dotStroke = isAbn ? '#C75C3A' : '#3B9B6F';
          return (
            <g
              key={`${c.pt.date}-${idx}`}
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx(null)}
              onClick={onSelectLatest}
            >
              <circle
                cx={c.x}
                cy={c.y}
                r={isHovered ? 5.5 : 4}
                fill="#FFFFFF"
                stroke={dotStroke}
                strokeWidth="2.5"
              />
              {labelIndices.has(idx) && (
                <text
                  x={c.x}
                  y={height - 8}
                  textAnchor={idx === 0 ? 'start' : idx === coords.length - 1 ? 'end' : 'middle'}
                  fontSize="11"
                  fill="#5C5650"
                >
                  {shortDateLabel(c.pt.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {activeCoord && (
        <div className="v4-trend-svg-foot">
          <span>
            {activeCoord.pt.date}：<strong>{activeCoord.pt.valueText}</strong> {series.unit ?? ''}
          </span>
          {hasRefBand && (
            <span style={{ color: '#2B7A55' }}>绿区为参考正常范围</span>
          )}
        </div>
      )}
    </div>
  );
}
