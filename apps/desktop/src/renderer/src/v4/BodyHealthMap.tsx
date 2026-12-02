import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { V4AssessmentSystemView } from '@contracts';
import bodyAtlasMaleUrl from '../assets/body-atlas.webp';
import bodyAtlasFemaleUrl from '../assets/body-atlas-female.webp';
import bodyAtlasChildUrl from '../assets/body-atlas-child.webp';
import {
  SYSTEM_LABELS,
  SYSTEM_SHORT_LABELS,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';

export type BodyAtlasVariant = 'male' | 'female' | 'child';

export interface BodyAtlasMemberContext {
  genderContext?: string | null;
  birthYear?: number | null;
  relation?: string | null;
}

export interface BodyHealthMapProps {
  systems: readonly V4AssessmentSystemView[];
  member?: BodyAtlasMemberContext;
  onSelectSystem(systemId: string): void;
}

interface AnatomicalSpot {
  systemId: string;
  /** 相对 716×960 图谱画布的 X 百分比（0–100） */
  xPct: number;
  /** 相对 716×960 图谱画布的 Y 百分比（0–100） */
  yPct: number;
  side: 'left' | 'right';
}

interface ConnectorLine {
  systemId: string;
  status: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  side: 'left' | 'right';
}

const CANVAS_W = 716;
const CANVAS_H = 960;

// 按三套水彩图实测网格标定的正面解剖坐标：左列（脑、眼耳口、肺、肝胆、肾）与右列（甲状腺、骨骼、心、胃肠、生殖）互不交叉
const HOTSPOTS_BY_VARIANT: Record<BodyAtlasVariant, readonly AnatomicalSpot[]> = {
  male: [
    { systemId: 'neurological', xPct: 48.0, yPct: 6.5, side: 'left' },
    { systemId: 'sensory_oral', xPct: 46.0, yPct: 12.5, side: 'left' },
    { systemId: 'respiratory', xPct: 43.5, yPct: 29.0, side: 'left' },
    { systemId: 'hepatobiliary', xPct: 45.0, yPct: 38.0, side: 'left' },
    { systemId: 'renal_urinary', xPct: 42.5, yPct: 44.5, side: 'left' },
    { systemId: 'endocrine_metabolic', xPct: 50.5, yPct: 18.8, side: 'right' },
    { systemId: 'musculoskeletal', xPct: 61.5, yPct: 24.5, side: 'right' },
    { systemId: 'cardiovascular', xPct: 52.5, yPct: 31.0, side: 'right' },
    { systemId: 'digestive', xPct: 54.5, yPct: 42.5, side: 'right' },
    { systemId: 'reproductive', xPct: 50.5, yPct: 55.0, side: 'right' }
  ],
  female: [
    { systemId: 'neurological', xPct: 48.5, yPct: 6.8, side: 'left' },
    { systemId: 'sensory_oral', xPct: 46.5, yPct: 12.5, side: 'left' },
    { systemId: 'respiratory', xPct: 44.0, yPct: 29.0, side: 'left' },
    { systemId: 'hepatobiliary', xPct: 45.0, yPct: 37.5, side: 'left' },
    { systemId: 'renal_urinary', xPct: 43.0, yPct: 44.5, side: 'left' },
    { systemId: 'endocrine_metabolic', xPct: 50.2, yPct: 20.0, side: 'right' },
    { systemId: 'musculoskeletal', xPct: 60.5, yPct: 25.5, side: 'right' },
    { systemId: 'cardiovascular', xPct: 52.5, yPct: 30.5, side: 'right' },
    { systemId: 'digestive', xPct: 54.5, yPct: 41.5, side: 'right' },
    { systemId: 'reproductive', xPct: 50.2, yPct: 53.5, side: 'right' }
  ],
  child: [
    { systemId: 'neurological', xPct: 47.5, yPct: 11.0, side: 'left' },
    { systemId: 'sensory_oral', xPct: 45.0, yPct: 19.8, side: 'left' },
    { systemId: 'respiratory', xPct: 44.0, yPct: 37.0, side: 'left' },
    { systemId: 'hepatobiliary', xPct: 44.5, yPct: 45.5, side: 'left' },
    { systemId: 'renal_urinary', xPct: 42.5, yPct: 51.0, side: 'left' },
    { systemId: 'endocrine_metabolic', xPct: 50.2, yPct: 28.0, side: 'right' },
    { systemId: 'musculoskeletal', xPct: 61.5, yPct: 32.5, side: 'right' },
    { systemId: 'cardiovascular', xPct: 53.0, yPct: 38.0, side: 'right' },
    { systemId: 'digestive', xPct: 55.0, yPct: 48.0, side: 'right' },
    { systemId: 'reproductive', xPct: 50.2, yPct: 58.0, side: 'right' }
  ]
};

const ATLAS_MEDIA_BY_VARIANT: Record<BodyAtlasVariant, { url: string; alt: string }> = {
  male: { url: bodyAtlasMaleUrl, alt: '成年男性人体器官分布示意图' },
  female: { url: bodyAtlasFemaleUrl, alt: '成年女性人体器官分布示意图' },
  child: { url: bodyAtlasChildUrl, alt: '儿童少年人体器官分布示意图' }
};

const ANATOMICAL_SYSTEM_IDS = new Set([
  'neurological',
  'sensory_oral',
  'respiratory',
  'hepatobiliary',
  'renal_urinary',
  'endocrine_metabolic',
  'musculoskeletal',
  'cardiovascular',
  'digestive',
  'reproductive'
]);

const SIDE_SYSTEM_IDS = ['hematology_immune', 'dermatological', 'other'] as const;

const FEMALE_HINT_RE = /女|female|woman|girl|妈妈|母亲|老婆|妻子|奶奶|外婆|姥姥|姐姐|妹妹|姑姑|阿姨|闺女/i;
const CHILD_RELATION_RE = /儿童|小孩|小朋友|宝宝/;

/** 依据成员出生年份与性别/称谓无感匹配对应体型人体图，无需额外手动设置 */
export function selectBodyAtlasVariant(
  member?: BodyAtlasMemberContext,
  referenceYear = new Date().getFullYear()
): BodyAtlasVariant {
  if (!member) return 'male';
  if (typeof member.birthYear === 'number' && Number.isFinite(member.birthYear)) {
    const age = referenceYear - member.birthYear;
    if (age >= 0 && age <= 15) return 'child';
  }
  const relation = member.relation?.trim() ?? '';
  const gender = member.genderContext?.trim() ?? '';
  if (!member.birthYear && CHILD_RELATION_RE.test(relation)) {
    return 'child';
  }
  if (FEMALE_HINT_RE.test(gender) || (!gender && FEMALE_HINT_RE.test(relation))) {
    return 'female';
  }
  return 'male';
}

function statusColor(status: string): string {
  if (status === 'urgent') return '#C75C3A';
  if (status === 'attention') return '#D4910A';
  if (status === 'no_data') return '#9C9690';
  return '#3B9B6F';
}

function conciseHeadline(text: string): string {
  const cleaned = text.trim();
  if (!cleaned) return '查看具体指标与趋势';
  return cleaned.length > 42 ? `${cleaned.slice(0, 41)}…` : cleaned;
}

export function BodyHealthMap({ systems, member, onSelectSystem }: BodyHealthMapProps) {
  const [hoveredSystemId, setHoveredSystemId] = useState<string | null>(null);
  const [connectors, setConnectors] = useState<ConnectorLine[]>([]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const figureRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const variant = selectBodyAtlasVariant(member);
  const media = ATLAS_MEDIA_BY_VARIANT[variant];
  const hotspots = HOTSPOTS_BY_VARIANT[variant];

  const sysById = useMemo(
    () => new Map(systems.map((s) => [s.systemId, s])),
    [systems]
  );

  const visibleSpots = useMemo(
    () => hotspots.filter((spot) => sysById.has(spot.systemId)),
    [hotspots, sysById]
  );
  const leftSpots = useMemo(() => visibleSpots.filter((s) => s.side === 'left'), [visibleSpots]);
  const rightSpots = useMemo(() => visibleSpots.filter((s) => s.side === 'right'), [visibleSpots]);

  const systemicSystems = useMemo(() => {
    const known = SIDE_SYSTEM_IDS
      .map((id) => sysById.get(id))
      .filter((s): s is V4AssessmentSystemView => Boolean(s));
    const knownSet = new Set<string>(SIDE_SYSTEM_IDS);
    const extra = systems.filter((s) => !ANATOMICAL_SYSTEM_IDS.has(s.systemId) && !knownSet.has(s.systemId));
    return [...known, ...extra];
  }, [systems, sysById]);

  const measureConnectors = useCallback(() => {
    const root = rootRef.current;
    const fig = figureRef.current;
    if (!root || !fig) return;

    const rootRect = root.getBoundingClientRect();
    const figRect = fig.getBoundingClientRect();
    if (rootRect.width === 0 || figRect.width === 0) return;

    const next: ConnectorLine[] = [];
    for (const spot of visibleSpots) {
      const btn = cardRefs.current[spot.systemId];
      const sys = sysById.get(spot.systemId);
      if (!btn || !sys) continue;
      const btnRect = btn.getBoundingClientRect();
      if (btnRect.width === 0 || btnRect.height === 0) continue;

      // 仅当微卡与人体实际处于左右并排而非上下堆叠时绘制引导线
      const isLeftPlaced = spot.side === 'left' && btnRect.right + 6 < figRect.left;
      const isRightPlaced = spot.side === 'right' && btnRect.left - 6 > figRect.right;
      if (!isLeftPlaced && !isRightPlaced) continue;

      const x1 = (spot.side === 'left' ? btnRect.right : btnRect.left) - rootRect.left;
      const y1 = btnRect.top + btnRect.height / 2 - rootRect.top;
      const x2 = figRect.left + (figRect.width * spot.xPct) / 100 - rootRect.left;
      const y2 = figRect.top + (figRect.height * spot.yPct) / 100 - rootRect.top;

      next.push({
        systemId: spot.systemId,
        status: sys.status,
        x1,
        y1,
        x2,
        y2,
        side: spot.side
      });
    }
    setConnectors(next);
  }, [visibleSpots, sysById]);

  useLayoutEffect(() => {
    let rafId = 0;
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measureConnectors();
      });
    };

    measureConnectors();

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
      };
    }

    const observer = new ResizeObserver(schedule);
    if (rootRef.current) observer.observe(rootRef.current);
    if (figureRef.current) observer.observe(figureRef.current);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [measureConnectors, variant]);

  if (systems.length === 0) return null;

  const setCardRef = (systemId: string) => (el: HTMLButtonElement | null) => {
    cardRefs.current[systemId] = el;
  };

  const renderOrganCard = (spot: AnatomicalSpot) => {
    const sys = sysById.get(spot.systemId);
    if (!sys) return null;
    const fullName = SYSTEM_LABELS[sys.systemId] ?? sys.systemId;
    const shortName = SYSTEM_SHORT_LABELS[sys.systemId] ?? fullName;
    const statusText = systemStatusLabel(sys.status);
    const showHeadline = sys.status === 'attention' || sys.status === 'urgent';
    const isHovered = hoveredSystemId === sys.systemId;
    const isDimmed = hoveredSystemId !== null && hoveredSystemId !== sys.systemId;

    return (
      <button
        key={sys.systemId}
        ref={setCardRef(sys.systemId)}
        type="button"
        className={`v4-organ-card v4-organ-card--${sys.status} ${isHovered ? 'is-active' : ''} ${isDimmed ? 'is-dimmed' : ''}`}
        aria-label={`${fullName}，${statusText}${showHeadline ? `：${sys.headline}` : ''}，点击查看详情`}
        onMouseEnter={() => setHoveredSystemId(sys.systemId)}
        onMouseLeave={() => setHoveredSystemId((cur) => (cur === sys.systemId ? null : cur))}
        onFocus={() => setHoveredSystemId(sys.systemId)}
        onBlur={() => setHoveredSystemId((cur) => (cur === sys.systemId ? null : cur))}
        onClick={() => onSelectSystem(sys.systemId)}
      >
        <div className="v4-organ-card__top">
          <span className="v4-organ-card__title-wrap">
            <span className={`v4-dot v4-dot--${sys.status}`} aria-hidden="true" />
            <span className="v4-organ-card__title">{shortName}</span>
          </span>
          <span className="v4-organ-card__status-row">
            {showHeadline ? (
              <span className={`v4-pill ${systemStatusPillClass(sys.status)}`} style={{ padding: '2px 8px', fontSize: 12 }}>
                {statusText}
              </span>
            ) : (
              <span className="v4-organ-card__quiet-status">{statusText}</span>
            )}
            <ChevronRight size={14} className="v4-organ-card__arrow" aria-hidden="true" />
          </span>
        </div>
        {showHeadline && (
          <p className="v4-organ-card__headline">
            {conciseHeadline(sys.headline)}
          </p>
        )}
      </button>
    );
  };

  const activeConnector = hoveredSystemId
    ? (connectors.find((c) => c.systemId === hoveredSystemId) ?? null)
    : null;

  return (
    <div className="v4-body-atlas-wrap" aria-label="交互式人体器官健康图谱">
      <div
        ref={rootRef}
        className="v4-body-atlas"
        data-variant={variant}
        onMouseLeave={() => setHoveredSystemId(null)}
      >
        {/* 桌面三段并排时，仅在悬停或聚焦具体器官后绘制对应单个部位的柔和引导线 */}
        {activeConnector && (() => {
          const c = activeConnector;
          const color = statusColor(c.status);
          const cp1x = c.x1 + (c.x2 - c.x1) * 0.45;
          const cp2x = c.x1 + (c.x2 - c.x1) * 0.55;
          const d = `M${c.x1.toFixed(1)},${c.y1.toFixed(1)} C${cp1x.toFixed(1)},${c.y1.toFixed(1)} ${cp2x.toFixed(1)},${c.y2.toFixed(1)} ${c.x2.toFixed(1)},${c.y2.toFixed(1)}`;
          return (
            <svg className="v4-body-atlas__connectors" aria-hidden="true">
              <g key={c.systemId} className="v4-body-atlas__connector-group">
                <path
                  d={d}
                  fill="none"
                  stroke="var(--warm-50)"
                  strokeWidth={4.5}
                  strokeOpacity={0.85}
                  strokeLinecap="round"
                />
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.85}
                  strokeLinecap="round"
                />
                <circle
                  cx={c.x1}
                  cy={c.y1}
                  r={3.2}
                  fill={color}
                  stroke="#FFFFFF"
                  strokeWidth={1.5}
                />
              </g>
            </svg>
          );
        })()}

        <div className="v4-body-atlas__col v4-body-atlas__col--left">
          {leftSpots.map(renderOrganCard)}
        </div>

        <div className="v4-body-atlas__figure-stage">
          <div ref={figureRef} className="v4-body-atlas__figure">
            <img
              src={media.url}
              alt={media.alt}
              className="v4-body-atlas__img"
              draggable={false}
            />
            <svg
              className="v4-body-atlas__hotspots"
              viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
              aria-hidden="true"
            >
              {visibleSpots.map((spot) => {
                const sys = sysById.get(spot.systemId)!;
                const cx = (CANVAS_W * spot.xPct) / 100;
                const cy = (CANVAS_H * spot.yPct) / 100;
                const color = statusColor(sys.status);
                const isActive = hoveredSystemId === spot.systemId;

                return (
                  <g
                    key={spot.systemId}
                    className={`v4-body-dot ${isActive ? 'is-active is-visible' : ''}`}
                    onMouseEnter={() => setHoveredSystemId(spot.systemId)}
                    onMouseLeave={() => setHoveredSystemId((cur) => (cur === spot.systemId ? null : cur))}
                    onClick={() => onSelectSystem(spot.systemId)}
                  >
                    <circle cx={cx} cy={cy} r={34} fill="transparent" />
                    {isActive && (
                      <g className="v4-body-dot__visual">
                        <circle
                          cx={cx}
                          cy={cy}
                          r={32}
                          fill={color}
                          fillOpacity={0.22}
                          className="v4-hotspot-pulse"
                        />
                        <circle
                          cx={cx}
                          cy={cy}
                          r={19}
                          fill="none"
                          stroke={color}
                          strokeWidth={3}
                          strokeOpacity={0.85}
                        />
                        <circle
                          cx={cx}
                          cy={cy}
                          r={11.5}
                          fill={color}
                          stroke="#FFFFFF"
                          strokeWidth={3.2}
                        />
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        </div>

        <div className="v4-body-atlas__col v4-body-atlas__col--right">
          {rightSpots.map(renderOrganCard)}
        </div>

        {systemicSystems.length > 0 && (
          <div className="v4-body-atlas__systemic" aria-label="全身循环与皮肤系统">
            {systemicSystems.map((sys) => {
              const isActive = hoveredSystemId === sys.systemId;
              const isHighlighted = sys.status === 'attention' || sys.status === 'urgent';
              const shortName = SYSTEM_SHORT_LABELS[sys.systemId] ?? SYSTEM_LABELS[sys.systemId] ?? sys.systemId;
              return (
                <button
                  key={sys.systemId}
                  type="button"
                  className={`v4-side-organ-btn v4-side-organ-btn--${sys.status} ${isActive ? 'is-active' : ''}`}
                  aria-label={`${SYSTEM_LABELS[sys.systemId] ?? sys.systemId}，${systemStatusLabel(sys.status)}，点击查看详情`}
                  onMouseEnter={() => setHoveredSystemId(sys.systemId)}
                  onMouseLeave={() => setHoveredSystemId((cur) => (cur === sys.systemId ? null : cur))}
                  onFocus={() => setHoveredSystemId(sys.systemId)}
                  onBlur={() => setHoveredSystemId((cur) => (cur === sys.systemId ? null : cur))}
                  onClick={() => onSelectSystem(sys.systemId)}
                >
                  <SystemIcon systemId={sys.systemId} size={15} />
                  <span>{shortName}</span>
                  {isHighlighted ? (
                    <small className="v4-side-organ-btn__summary">{conciseHeadline(sys.headline)}</small>
                  ) : (
                    <small style={{ color: 'var(--warm-600)' }}>{systemStatusLabel(sys.status)}</small>
                  )}
                  <span className={`v4-dot v4-dot--${sys.status}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
