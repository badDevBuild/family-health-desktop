import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-react';
import {
  stripRedundantTrailingUnit,
  type V4AssessmentSystemView,
  type V4LabTrendPointView,
  type V4LabTrendSeriesView
} from '@contracts';
import { isAbnormalFlag } from './system-meta.js';
import { SmoothDisclosure } from './v4-motion.js';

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
    { key: 'attention', count: attention.length, label: '需关注', cls: 'is-attention', firstId: attention[0]?.systemId },
    { key: 'normal', count: normal.length, label: '平稳', cls: 'is-normal', firstId: normal[0]?.systemId },
    { key: 'no_data', count: noData.length, label: '暂无资料', cls: 'is-neutral', firstId: noData[0]?.systemId }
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
  const isKnownNormal = latest.abnormalFlag === 'normal' || latest.abnormalFlag === 'negative';
  const delta = computeDeltaDirection(series);

  // 计算统一坐标映射：同时容纳测量值与有效参考边界，绿区严格按真实坐标绘制不强制加宽覆盖越界点
  let showRuler = false;
  let showGreenZone = false;
  let greenLeftPct = 20;
  let greenWidthPct = 60;
  let markerPct = 50;
  let lowTickPct: number | null = null;
  let highTickPct: number | null = null;

  if (val !== null && (low !== null || high !== null)) {
    showRuler = true;
    const activeBounds = [low, high].filter((v): v is number => v !== null);
    const allKeyVals = [val, ...activeBounds];
    const spanAnchor = activeBounds.length === 2
      ? Math.max(Math.abs(activeBounds[1]! - activeBounds[0]!), 1e-6)
      : Math.max(Math.abs(activeBounds[0]! - val), Math.abs(activeBounds[0]!) * 0.4, 1);
    const minVal = Math.min(...allKeyVals);
    const maxVal = Math.max(...allKeyVals);
    const margin = Math.max((maxVal - minVal) * 0.22, spanAnchor * 0.3, 1e-6);
    const minScale = minVal - margin;
    const maxScale = maxVal + margin;
    const fullSpan = Math.max(maxScale - minScale, 1e-6);

    const toPct = (v: number) => Math.min(97, Math.max(3, ((v - minScale) / fullSpan) * 100));
    const gStart = low !== null ? toPct(low) : 3;
    const gEnd = high !== null ? toPct(high) : 97;
    const zoneStart = Math.min(gStart, gEnd);
    const zoneEnd = Math.max(gStart, gEnd);
    const rawWidth = zoneEnd - zoneStart;

    lowTickPct = low !== null ? gStart : null;
    highTickPct = high !== null ? gEnd : null;
    showGreenZone = rawWidth >= 1.5;
    greenLeftPct = zoneStart;
    greenWidthPct = rawWidth;
    markerPct = toPct(val);
  }

  const valueToneClass = isAbnormal ? 'is-attention' : isKnownNormal ? 'is-normal' : 'is-neutral';
  const hasRefInfo = low !== null || high !== null || Boolean(series.refText?.trim());
  const fallbackStatusText = isAbnormal
    ? '超出参考区'
    : isKnownNormal
      ? '在参考区'
      : (hasRefInfo ? '状态待核对' : '参考范围未标');

  const displayLatestValueText = stripRedundantTrailingUnit(latest.valueText, series.unit);

  return (
    <div className="v4-gauge">
      <div className="v4-gauge__top">
        <span className={`v4-gauge__value ${valueToneClass}`}>
          {displayLatestValueText}
          {series.unit && <small>{series.unit}</small>}
        </span>
        <span className="v4-gauge__meta">
          {delta === 'up' && <><ArrowUpRight size={15} /> 较前升高</>}
          {delta === 'down' && <><ArrowDownRight size={15} /> 较前下降</>}
          {delta === 'flat' && <><ArrowRight size={15} /> 基本持平</>}
          {delta === null && fallbackStatusText}
        </span>
      </div>

      {showRuler && (
        <div className="v4-gauge__track" role="img" aria-label={`${series.displayName}当前 ${displayLatestValueText}，参考范围 ${series.refText ?? '未标'}`}>
          {showGreenZone && (
            <div
              className="v4-gauge__normal-zone"
              style={{ left: `${greenLeftPct}%`, width: `${greenWidthPct}%` }}
            />
          )}
          {lowTickPct !== null && <span className="v4-gauge__tick" style={{ left: `${lowTickPct}%` }} aria-hidden="true" />}
          {highTickPct !== null && <span className="v4-gauge__tick" style={{ left: `${highTickPct}%` }} aria-hidden="true" />}
          <div
            className="v4-gauge__marker-wrap"
            style={{ transform: `translate3d(${markerPct}%, 0, 0)` }}
          >
            <div className={`v4-gauge__marker ${valueToneClass}`} />
          </div>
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

interface ChartCoord {
  x: number;
  y: number;
}

/**
 * 单调三次 Hermite 插值曲线（Fritsch-Carlson），兼顾顺滑观感与严格保形、绝不产生数值过冲。
 */
function buildSmoothPath(coords: readonly ChartCoord[]): string {
  const n = coords.length;
  if (n === 0) return '';
  if (n === 1) return `M${coords[0]!.x.toFixed(1)},${coords[0]!.y.toFixed(1)}`;
  if (n === 2) {
    return `M${coords[0]!.x.toFixed(1)},${coords[0]!.y.toFixed(1)} L${coords[1]!.x.toFixed(1)},${coords[1]!.y.toFixed(1)}`;
  }

  const dx: number[] = [];
  const secants: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = coords[i + 1]!.x - coords[i]!.x;
    const dyi = coords[i + 1]!.y - coords[i]!.y;
    dx.push(dxi);
    secants.push(Math.abs(dxi) < 1e-6 ? 0 : dyi / dxi);
  }

  const tangents = new Array<number>(n).fill(0);
  tangents[0] = secants[0]!;
  tangents[n - 1] = secants[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    const s0 = secants[i - 1]!;
    const s1 = secants[i]!;
    tangents[i] = s0 * s1 <= 0 ? 0 : (s0 + s1) / 2;
  }

  for (let i = 0; i < n - 1; i += 1) {
    const s = secants[i]!;
    if (Math.abs(s) < 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i]! / s;
      const beta = tangents[i + 1]! / s;
      const norm = Math.hypot(alpha, beta);
      if (norm > 3) {
        const scale = 3 / norm;
        tangents[i] = scale * alpha * s;
        tangents[i + 1] = scale * beta * s;
      }
    }
  }

  const segments = [`M${coords[0]!.x.toFixed(1)},${coords[0]!.y.toFixed(1)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = coords[i]!;
    const p1 = coords[i + 1]!;
    const step = dx[i]!;
    const cp1x = p0.x + step / 3;
    const cp1y = p0.y + (tangents[i]! * step) / 3;
    const cp2x = p1.x - step / 3;
    const cp2y = p1.y - (tangents[i + 1]! * step) / 3;
    segments.push(
      `C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`
    );
  }
  return segments.join(' ');
}

function extractValidYearMonth(raw: string): string | null {
  const m = /^(\d{4}-\d{2})/.exec(raw.trim());
  return m ? m[1]! : null;
}

export function TrendLineChart({
  series,
  onSelectPoint,
  canSelectPoint
}: {
  series: V4LabTrendSeriesView;
  onSelectPoint?(pt: V4LabTrendPointView): void;
  canSelectPoint?(pt: V4LabTrendPointView): boolean;
}) {
  const rawUid = useId();
  const safeUid = rawUid.replace(/[^a-zA-Z0-9_-]/g, '');
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [expandedBeadGroupIdx, setExpandedBeadGroupIdx] = useState<number | null>(null);
  const [lastExpandedBeadIdx, setLastExpandedBeadIdx] = useState<number | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const pointRefs = useRef<Array<SVGGElement | null>>([]);
  const numericPoints = series.points
    .map((p, idx) => ({ p, idx }))
    .filter((entry): entry is { p: typeof series.points[number]; idx: number } => entry.p.numericValue !== null);
  const minStepPx = 44;
  const pad = { left: 42, right: 24, top: 20, bottom: 30 };
  const width = numericPoints.length >= 2
    ? Math.max(420, pad.left + pad.right + (numericPoints.length - 1) * minStepPx)
    : 420;
  const plotWidthForStep = width - pad.left - pad.right;
  const svgMinWidth = numericPoints.length >= 2
    ? Math.ceil(width * (minStepPx / (plotWidthForStep / (numericPoints.length - 1))))
    : 0;

  useEffect(() => {
    const el = scrollWrapRef.current;
    if (el && (width > 420 || svgMinWidth > el.clientWidth) && el.scrollWidth > el.clientWidth) {
      el.scrollLeft = el.scrollWidth;
    }
  }, [width, svgMinWidth, series.seriesKey]);

  if (series.points.length === 0) return null;

  // 非数值型（例如 阴性 → 阳性 → 阴性）：仅对有效年月且相邻同值同标志折叠，并保留组内全部记录入口
  if (numericPoints.length < 2) {
    const collapsedBeads: Array<{
      yearMonth: string | null;
      label: string;
      shortDate: string;
      abnormalFlag: string;
      isAbn: boolean;
      pts: V4LabTrendPointView[];
    }> = [];
    for (const pt of series.points) {
      const ym = extractValidYearMonth(pt.date);
      const sd = shortDateLabel(pt.date);
      const isAbn = pt.abnormalFlag !== 'normal' && pt.abnormalFlag !== 'negative' && pt.abnormalFlag !== 'unknown';
      const prev = collapsedBeads[collapsedBeads.length - 1];
      if (ym !== null && prev && prev.yearMonth === ym && prev.label === pt.valueText && prev.abnormalFlag === pt.abnormalFlag) {
        prev.pts.push(pt);
      } else {
        collapsedBeads.push({ yearMonth: ym, label: pt.valueText, shortDate: sd, abnormalFlag: pt.abnormalFlag, isAbn, pts: [pt] });
      }
    }

    const activeGroup = expandedBeadGroupIdx !== null ? collapsedBeads[expandedBeadGroupIdx] ?? null : null;
    const pickerGroup = activeGroup ?? (lastExpandedBeadIdx !== null ? collapsedBeads[lastExpandedBeadIdx] ?? null : null);

    return (
      <div style={{ display: 'grid', gap: 8 }}>
        <div className="v4-bead-timeline" aria-label={`${series.displayName}历次状态变化`}>
          {collapsedBeads.map((bead, idx) => {
            const selectablePts = onSelectPoint
              ? bead.pts.filter((p) => !canSelectPoint || canSelectPoint(p))
              : [];
            const isMulti = selectablePts.length > 1;
            const firstSelectable = selectablePts[0];
            return (
              <div key={`${bead.shortDate}-${bead.label}-${idx}`} className="v4-bead-item">
                <span className="v4-bead-track" aria-hidden="true" />
                {selectablePts.length > 0 ? (
                  <button
                    type="button"
                    className="v4-bead-btn"
                    aria-expanded={isMulti ? expandedBeadGroupIdx === idx : undefined}
                    aria-label={isMulti
                      ? `${bead.shortDate} ${bead.label} 共 ${bead.pts.length} 次，展开逐条查看原件`
                      : `${firstSelectable!.date} ${bead.label}，查看原件`}
                    onClick={() => {
                      if (isMulti) {
                        setLastExpandedBeadIdx(idx);
                        setExpandedBeadGroupIdx((cur) => (cur === idx ? null : idx));
                      } else if (firstSelectable) {
                        onSelectPoint?.(firstSelectable);
                      }
                    }}
                  >
                    <span className={`v4-bead-dot ${bead.isAbn ? 'is-attention' : 'is-normal'}`} />
                  </button>
                ) : (
                  <span className={`v4-bead-dot ${bead.isAbn ? 'is-attention' : 'is-normal'}`} />
                )}
                <strong style={{ fontSize: 13 }}>
                  {bead.label}
                  {bead.pts.length > 1 && <small className="v4-bead-count">×{bead.pts.length}</small>}
                </strong>
                <small style={{ fontSize: 12, color: 'var(--warm-600)' }}>{bead.shortDate}</small>
              </div>
            );
          })}
        </div>

        <SmoothDisclosure open={Boolean(activeGroup && onSelectPoint)}>
          {pickerGroup && onSelectPoint && (
            <div className="v4-bead-picker" role="region" aria-label={`${pickerGroup.shortDate} 组内检查原件`}>
              {pickerGroup.pts.map((pt, i) => {
                const canOpen = !canSelectPoint || canSelectPoint(pt);
                return (
                  <button
                    key={`${pt.date}-${i}`}
                    type="button"
                    className="secondary-button"
                    style={{ fontSize: 13 }}
                    disabled={!canOpen}
                    onClick={() => onSelectPoint(pt)}
                  >
                    {pt.date} · {pt.valueText}（查看/修改）
                  </button>
                );
              })}
            </div>
          )}
        </SmoothDisclosure>
      </div>
    );
  }

  const height = 160;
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

  const linePath = buildSmoothPath(coords);
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${(pad.top + plotH).toFixed(1)} L${coords[0]!.x.toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;

  const strokeColor = series.hasAbnormal ? '#D4910A' : '#3B9B6F';
  const fillId = `v4-area-${safeUid}`;

  const bandTopVal = series.refHigh !== null ? Math.min(series.refHigh, yMax) : yMax;
  const bandBotVal = series.refLow !== null ? Math.max(series.refLow, yMin) : yMin;
  const hasRefBand = series.refLow !== null || series.refHigh !== null;
  const bandY = yOf(bandTopVal);
  const bandH = Math.max(0, yOf(bandBotVal) - bandY);

  const persistedIndex = selectedIdx !== null && selectedIdx < coords.length ? selectedIdx : coords.length - 1;
  const activeIndex = hoverIdx !== null && hoverIdx < coords.length ? hoverIdx : persistedIndex;
  const selectedCoord = coords[persistedIndex] ?? null;
  const activeCoord = coords[activeIndex] ?? selectedCoord;
  const labelIndices = new Set<number>([0, coords.length - 1]);
  if (coords.length >= 4) labelIndices.add(Math.floor((coords.length - 1) / 2));

  return (
    <div className="v4-trend-svg-wrap">
      <div ref={scrollWrapRef} className="v4-trend-svg-scroll">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="v4-trend-svg"
          style={{
            ...(svgMinWidth > 0 ? { minWidth: `${svgMinWidth}px` } : {}),
            width: width > 420 ? `${width}px` : '100%',
            maxWidth: 'none'
          }}
          role="img"
          aria-label={`${series.displayName}历次变化趋势图`}
        >
        <defs>
          <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.2" />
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

        {/* 悬浮准星参考线 */}
        {activeCoord && (
          <line
            x1={activeCoord.x}
            x2={activeCoord.x}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="#CFC8BE"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
        )}

        <path d={areaPath} fill={`url(#${fillId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="v4-trend-fade-anim"
        />

        {coords.map((c, idx) => {
          const isAbn = isAbnormalFlag(c.pt.abnormalFlag);
          const isHovered = activeIndex === idx;
          const dotStroke = isAbn ? '#C75C3A' : '#3B9B6F';
          const pointSelectable = Boolean(onSelectPoint && (!canSelectPoint || canSelectPoint(c.pt)));
          const leftBound = idx === 0 ? 0 : (coords[idx - 1]!.x + c.x) / 2;
          const rightBound = idx === coords.length - 1 ? width : (c.x + coords[idx + 1]!.x) / 2;
          const colW = Math.max(44, rightBound - leftBound);
          const moveFocusToPoint = (nextIdx: number) => {
            const bounded = Math.max(0, Math.min(coords.length - 1, nextIdx));
            setSelectedIdx(bounded);
            pointRefs.current[bounded]?.focus();
          };
          return (
            <g
              key={`${c.pt.date}-${idx}`}
              ref={(el) => {
                pointRefs.current[idx] = el;
              }}
              className="v4-trend-point"
              role={pointSelectable ? 'button' : undefined}
              tabIndex={0}
              aria-label={`${c.pt.date} 数值 ${stripRedundantTrailingUnit(c.pt.valueText, series.unit)}${series.unit ? ` ${series.unit}` : ''}${pointSelectable ? '，点击查看或修改该次原图' : ''}`}
              style={{ cursor: pointSelectable ? 'pointer' : 'default' }}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx(null)}
              onFocus={() => setSelectedIdx(idx)}
              onClick={() => {
                setSelectedIdx(idx);
                if (pointSelectable) onSelectPoint?.(c.pt);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  moveFocusToPoint(idx - 1);
                  return;
                }
                if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  moveFocusToPoint(idx + 1);
                  return;
                }
                if (e.key === 'Home') {
                  e.preventDefault();
                  moveFocusToPoint(0);
                  return;
                }
                if (e.key === 'End') {
                  e.preventDefault();
                  moveFocusToPoint(coords.length - 1);
                  return;
                }
                if ((e.key === 'Enter' || e.key === ' ') && pointSelectable) {
                  e.preventDefault();
                  setSelectedIdx(idx);
                  onSelectPoint?.(c.pt);
                }
              }}
            >
              {isHovered && (
                <circle
                  cx={c.x}
                  cy={c.y}
                  r="9"
                  fill={isAbn ? 'rgba(199, 92, 58, 0.16)' : 'rgba(59, 155, 111, 0.18)'}
                />
              )}
              <rect
                x={leftBound}
                y={pad.top - 8}
                width={colW}
                height={plotH + 16}
                fill="transparent"
                className="v4-trend-point-hit"
              />
              <circle
                cx={c.x}
                cy={c.y}
                r={isHovered ? 5.5 : 4}
                fill="#FFFFFF"
                stroke={dotStroke}
                strokeWidth="2.5"
                className="v4-trend-point-core"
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
      </div>

      {activeCoord && selectedCoord && (
        <div className="v4-trend-svg-foot">
          <div style={{ display: 'grid', gap: 2 }}>
            <span>
              {activeCoord.pt.date}：<strong>{stripRedundantTrailingUnit(activeCoord.pt.valueText, series.unit)}</strong> {series.unit ?? ''}
            </span>
            {hasRefBand && (
              <span style={{ color: '#2B7A55' }}>
                绿区为参考正常范围{onSelectPoint ? ' · 点击圆点可切看该次原图' : ''}
              </span>
            )}
            {!hasRefBand && onSelectPoint && (
              <span>点击圆点可切看该次数值与原图</span>
            )}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {coords.length > 1 && (
              <>
                <button
                  type="button"
                  className="v4-mini-nav-btn"
                  aria-label="选择更早一次记录"
                  disabled={persistedIndex <= 0}
                  onClick={() => setSelectedIdx(Math.max(0, persistedIndex - 1))}
                >
                  上一点
                </button>
                <button
                  type="button"
                  className="v4-mini-nav-btn"
                  aria-label="选择更近一次记录"
                  disabled={persistedIndex >= coords.length - 1}
                  onClick={() => setSelectedIdx(Math.min(coords.length - 1, persistedIndex + 1))}
                >
                  下一点
                </button>
              </>
            )}
            {onSelectPoint && (!canSelectPoint || canSelectPoint(selectedCoord.pt)) && (
              <button
                type="button"
                className="text-button"
                style={{ fontSize: 13, padding: '0 6px' }}
                onClick={() => onSelectPoint(selectedCoord.pt)}
              >
                查看 {shortDateLabel(selectedCoord.pt.date)} 原图
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
