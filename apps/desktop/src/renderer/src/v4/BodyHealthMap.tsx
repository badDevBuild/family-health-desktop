import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { V4AssessmentSystemView } from '@contracts';
import bodyAtlasUrl from '../assets/body-atlas.webp';
import {
  STATUS_SORT_WEIGHT,
  SYSTEM_LABELS,
  SYSTEM_SHORT_LABELS,
  SystemIcon,
  systemStatusLabel,
  systemStatusPillClass
} from './system-meta.js';

export interface BodyHealthMapProps {
  systems: readonly V4AssessmentSystemView[];
  onSelectSystem(systemId: string): void;
}

interface AnatomicalSpot {
  systemId: string;
  x: number;
  y: number;
  labelSide: 'left' | 'right';
  labelY: number;
}

// 基于 420×460 画布（居中 344×460 人体水彩图）标定的解剖热点与左右对齐标注位置（纵向间距 >=52 单位以保障 >=44px 触摸热区）
const BODY_HOTSPOTS: readonly AnatomicalSpot[] = [
  { systemId: 'neurological', x: 210, y: 46, labelSide: 'right', labelY: 44 },
  { systemId: 'sensory_oral', x: 198, y: 68, labelSide: 'left', labelY: 64 },
  { systemId: 'endocrine_metabolic', x: 210, y: 100, labelSide: 'right', labelY: 98 },
  { systemId: 'musculoskeletal', x: 158, y: 114, labelSide: 'left', labelY: 118 },
  { systemId: 'respiratory', x: 186, y: 148, labelSide: 'left', labelY: 170 },
  { systemId: 'cardiovascular', x: 216, y: 146, labelSide: 'right', labelY: 152 },
  { systemId: 'hepatobiliary', x: 188, y: 186, labelSide: 'left', labelY: 222 },
  { systemId: 'digestive', x: 224, y: 192, labelSide: 'right', labelY: 206 },
  { systemId: 'renal_urinary', x: 188, y: 214, labelSide: 'left', labelY: 274 },
  { systemId: 'reproductive', x: 210, y: 248, labelSide: 'right', labelY: 260 }
];

const SIDE_SYSTEM_IDS = ['hematology_immune', 'dermatological', 'other'] as const;

function shortenChip(fact: string): string {
  const withoutRef = fact.replace(/\[[^\]]+\]/g, '').trim();
  if (withoutRef.length <= 28) return withoutRef;
  return `${withoutRef.slice(0, 27)}…`;
}

function statusPalette(status: string): { main: string; glowIdSuffix: string; pillBg: string; pillStroke: string } {
  if (status === 'urgent') {
    return {
      main: '#C75C3A',
      glowIdSuffix: 'urgent',
      pillBg: '#FBEAE4',
      pillStroke: '#C75C3A'
    };
  }
  if (status === 'attention') {
    return {
      main: '#D4910A',
      glowIdSuffix: 'attention',
      pillBg: '#FDF4E3',
      pillStroke: '#D4910A'
    };
  }
  if (status === 'no_data') {
    return {
      main: '#9C9690',
      glowIdSuffix: 'neutral',
      pillBg: '#F5F3F0',
      pillStroke: '#CFC9C0'
    };
  }
  return {
    main: '#3B9B6F',
    glowIdSuffix: 'normal',
    pillBg: '#E8F5EE',
    pillStroke: '#3B9B6F'
  };
}

export function BodyHealthMap({ systems, onSelectSystem }: BodyHealthMapProps) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, '');
  const sysById = new Map(systems.map((s) => [s.systemId, s]));
  const sortedSystems = [...systems].sort(
    (a, b) => (STATUS_SORT_WEIGHT[a.status] ?? 9) - (STATUS_SORT_WEIGHT[b.status] ?? 9)
  );
  const [focusedSystemId, setFocusedSystemId] = useState<string | null>(null);

  const activeSystem =
    (focusedSystemId ? sysById.get(focusedSystemId) : undefined)
    ?? sortedSystems[0]
    ?? null;

  if (!activeSystem) return null;

  const visibleHotspots = BODY_HOTSPOTS.filter((spot) => sysById.has(spot.systemId));
  const visibleSideSystems = SIDE_SYSTEM_IDS
    .map((id) => sysById.get(id))
    .filter((s): s is V4AssessmentSystemView => Boolean(s));

  return (
    <div className="v4-body-map-wrap" aria-label="交互式人体器官健康图谱">
      <div className="v4-body-map">
      <div className="v4-body-map__stage">
        <div className="v4-body-map__canvas">
          <img
            src={bodyAtlasUrl}
            alt="人体器官分布温润水彩示意图"
            className="v4-body-map__img"
            draggable={false}
          />
          <svg
            className="v4-body-map__overlay"
            viewBox="0 0 420 460"
            role="group"
            aria-label="器官系统交互标注"
          >
            <defs>
              <radialGradient id={`v4-glow-normal-${uid}`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#3B9B6F" stopOpacity="0.4" />
                <stop offset="100%" stopColor="#3B9B6F" stopOpacity="0" />
              </radialGradient>
              <radialGradient id={`v4-glow-attention-${uid}`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#D4910A" stopOpacity="0.46" />
                <stop offset="100%" stopColor="#D4910A" stopOpacity="0" />
              </radialGradient>
              <radialGradient id={`v4-glow-urgent-${uid}`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#C75C3A" stopOpacity="0.48" />
                <stop offset="100%" stopColor="#C75C3A" stopOpacity="0" />
              </radialGradient>
              <radialGradient id={`v4-glow-neutral-${uid}`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#9C9690" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#9C9690" stopOpacity="0" />
              </radialGradient>
            </defs>

            {visibleHotspots.map((spot) => {
              const sys = sysById.get(spot.systemId)!;
              const isSelected = sys.systemId === activeSystem.systemId;
              const isAttention = sys.status === 'attention';
              const isUrgent = sys.status === 'urgent';
              const palette = statusPalette(sys.status);
              const glowId = `v4-glow-${palette.glowIdSuffix}-${uid}`;
              const statusText = systemStatusLabel(sys.status);

              const isLeft = spot.labelSide === 'left';
              const pillWidth = 108;
              const pillHeight = 30;
              const pillX = isLeft ? 2 : 310;
              const pillY = spot.labelY - pillHeight / 2;
              const pillEdgeX = isLeft ? pillX + pillWidth : pillX;
              const elbowX = isLeft ? 124 : 296;
              const leaderPath = `M${spot.x},${spot.y} L${elbowX},${spot.labelY} L${pillEdgeX},${spot.labelY}`;
              const labelTextX = isLeft ? pillX + pillWidth - 21 : pillX + 21;
              const dotX = isLeft ? pillX + pillWidth - 11 : pillX + 11;

              return (
                <g
                  key={spot.systemId}
                  className={`v4-hotspot ${isSelected ? 'is-selected' : 'is-dimmed'}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${SYSTEM_LABELS[sys.systemId] ?? sys.systemId}，${statusText}，点击查看详情`}
                  onMouseEnter={() => setFocusedSystemId(sys.systemId)}
                  onFocus={() => setFocusedSystemId(sys.systemId)}
                  onClick={() => onSelectSystem(sys.systemId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSystem(sys.systemId);
                    }
                  }}
                >
                  <title>{`${SYSTEM_LABELS[sys.systemId] ?? sys.systemId} · ${statusText}`}</title>
                  {/* 肘形引导折线 */}
                  <path
                    d={leaderPath}
                    fill="none"
                    stroke={isSelected ? palette.main : '#C9C2B8'}
                    strokeWidth={isSelected ? 1.8 : 1.1}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />

                  {/* 选中或需关注时的器官径向柔光晕与呼吸环（不拦截相邻点击） */}
                  {(isSelected || isAttention || isUrgent) && (
                    <circle
                      cx={spot.x}
                      cy={spot.y}
                      r={isSelected ? 22 : 15}
                      fill={`url(#${glowId})`}
                      pointerEvents="none"
                      className={`v4-hotspot-halo ${isAttention || isUrgent ? 'v4-hotspot-pulse' : ''}`}
                    />
                  )}
                  {isSelected && (
                    <circle
                      cx={spot.x}
                      cy={spot.y}
                      r="10.5"
                      fill="none"
                      stroke={palette.main}
                      strokeWidth="1.8"
                      pointerEvents="none"
                      className="v4-hotspot-halo"
                    />
                  )}

                  {/* 解剖落点圆点 */}
                  <circle
                    cx={spot.x}
                    cy={spot.y}
                    r={isSelected ? 6.5 : 5}
                    fill={palette.main}
                    stroke="#FFFFFF"
                    strokeWidth="2"
                  />

                  {/* >=44px 等效触摸扩大热区 */}
                  <rect
                    x={pillX - 2}
                    y={spot.labelY - 25}
                    width={pillWidth + 4}
                    height="50"
                    rx="16"
                    fill="transparent"
                  />

                  {/* 外侧对齐文字胶囊 */}
                  <rect
                    x={pillX}
                    y={pillY}
                    width={pillWidth}
                    height={pillHeight}
                    rx="15"
                    fill={isSelected ? palette.pillBg : 'rgba(255, 255, 255, 0.94)'}
                    stroke={isSelected ? palette.pillStroke : '#DDD7CE'}
                    strokeWidth={isSelected ? 1.6 : 1}
                    className="v4-hotspot-pill"
                  />
                  <circle cx={dotX} cy={spot.labelY} r="4" fill={palette.main} />
                  <text
                    x={labelTextX}
                    y={spot.labelY + 4.5}
                    textAnchor={isLeft ? 'end' : 'start'}
                    fontSize="13"
                    fontWeight={isSelected ? 700 : 600}
                    fill={isSelected ? '#2C2824' : '#48423D'}
                  >
                    {SYSTEM_SHORT_LABELS[sys.systemId] ?? sys.systemId}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* 图谱窄屏退化时接管的 >=44px 可换行按钮组（桌面宽图模式下隐藏） */}
        <div className="v4-body-map__compact-pills" aria-label="人体器官系统快捷列表">
          {visibleHotspots.map((spot) => {
            const sys = sysById.get(spot.systemId)!;
            const isSelected = sys.systemId === activeSystem.systemId;
            return (
              <button
                key={spot.systemId}
                type="button"
                className={`v4-side-organ-btn ${isSelected ? 'is-active' : ''}`}
                onMouseEnter={() => setFocusedSystemId(sys.systemId)}
                onFocus={() => setFocusedSystemId(sys.systemId)}
                onClick={() => onSelectSystem(sys.systemId)}
              >
                <span className={`v4-dot v4-dot--${sys.status}`} aria-hidden="true" />
                <span>{SYSTEM_SHORT_LABELS[sys.systemId] ?? sys.systemId}</span>
                <small style={{ color: 'var(--warm-600)' }}>{systemStatusLabel(sys.status)}</small>
              </button>
            );
          })}
        </div>

        {visibleSideSystems.length > 0 && (
          <div className="v4-body-map__side-pills" aria-label="全身循环与皮肤系统">
            {visibleSideSystems.map((sys) => {
              const isSelected = sys.systemId === activeSystem.systemId;
              return (
                <button
                  key={sys.systemId}
                  type="button"
                  className={`v4-side-organ-btn ${isSelected ? 'is-active' : ''}`}
                  onMouseEnter={() => setFocusedSystemId(sys.systemId)}
                  onFocus={() => setFocusedSystemId(sys.systemId)}
                  onClick={() => onSelectSystem(sys.systemId)}
                >
                  <SystemIcon systemId={sys.systemId} size={15} />
                  <span>{SYSTEM_SHORT_LABELS[sys.systemId] ?? sys.systemId}</span>
                  <small style={{ color: 'var(--warm-600)' }}>{systemStatusLabel(sys.status)}</small>
                  <span className={`v4-dot v4-dot--${sys.status}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="v4-body-map__preview" aria-live="polite">
        <div key={activeSystem.systemId} className="v4-panel-enter" style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 1 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className={`v4-organ-badge v4-organ-badge--${activeSystem.status}`}>
                <SystemIcon systemId={activeSystem.systemId} size={20} />
              </span>
              <strong style={{ fontSize: 18, color: 'var(--warm-900)' }}>
                {SYSTEM_LABELS[activeSystem.systemId] ?? activeSystem.systemId}
              </strong>
            </div>
            <span className={`v4-pill ${systemStatusPillClass(activeSystem.status)}`}>
              {systemStatusLabel(activeSystem.status)}
            </span>
          </div>

          <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: 'var(--warm-900)', lineHeight: 1.55 }}>
            {activeSystem.headline}
          </p>

          {activeSystem.keyFacts.length > 0 && (
            <div className="v4-kv-row">
              {activeSystem.keyFacts.slice(0, 2).map((fact, idx) => (
                <span key={idx} className="v4-kv-chip">{shortenChip(fact)}</span>
              ))}
            </div>
          )}

          {activeSystem.advice && (
            <div className="v4-inline-hint">
              建议：{activeSystem.advice}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginTop: 'auto', paddingTop: 4 }}>
            <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
              悬停图标或点击右侧按钮查看详情
            </span>
            <button
              type="button"
              className="primary-button"
              style={{ minHeight: 44 }}
              onClick={() => onSelectSystem(activeSystem.systemId)}
            >
              查看图表与依据 <ChevronRight size={17} />
            </button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
