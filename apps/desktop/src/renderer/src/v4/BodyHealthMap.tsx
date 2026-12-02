import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { V4AssessmentSystemView } from '@contracts';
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
}

const BODY_HOTSPOTS: readonly AnatomicalSpot[] = [
  { systemId: 'neurological', x: 130, y: 34, labelSide: 'right' },
  { systemId: 'sensory_oral', x: 130, y: 60, labelSide: 'left' },
  { systemId: 'endocrine_metabolic', x: 130, y: 92, labelSide: 'right' },
  { systemId: 'musculoskeletal', x: 96, y: 112, labelSide: 'left' },
  { systemId: 'respiratory', x: 112, y: 146, labelSide: 'left' },
  { systemId: 'cardiovascular', x: 148, y: 152, labelSide: 'right' },
  { systemId: 'hepatobiliary', x: 108, y: 188, labelSide: 'left' },
  { systemId: 'digestive', x: 138, y: 204, labelSide: 'right' },
  { systemId: 'renal_urinary', x: 112, y: 234, labelSide: 'left' },
  { systemId: 'reproductive', x: 130, y: 264, labelSide: 'right' }
];

const SIDE_SYSTEM_IDS = ['hematology_immune', 'dermatological', 'other'] as const;

function shortenChip(fact: string): string {
  const withoutRef = fact.replace(/\[[^\]]+\]/g, '').trim();
  if (withoutRef.length <= 28) return withoutRef;
  return `${withoutRef.slice(0, 27)}…`;
}

export function BodyHealthMap({ systems, onSelectSystem }: BodyHealthMapProps) {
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
    <div className="v4-body-map" aria-label="交互式人体器官健康图谱">
      <div className="v4-body-map__stage">
        <svg
          className="v4-body-map__svg"
          viewBox="0 0 260 360"
          role="img"
          aria-label="人体器官状态示意图"
        >
          {/* 柔和有机风格人体正面轮廓（非临床解剖，暖灰底色） */}
          <path
            d="M130 16 C146 16 156 28 156 46 C156 62 147 76 139 81 L142 94 C162 98 184 106 191 124 L204 202 C206 214 198 220 190 218 C184 217 180 210 178 198 L169 144 L165 218 L173 332 C174 344 166 350 156 350 C147 350 142 342 141 330 L134 252 L126 252 L119 330 C118 342 113 350 104 350 C94 350 86 344 87 332 L95 218 L91 144 L82 198 C80 210 76 217 70 218 C62 220 54 214 56 202 L69 124 C76 106 98 98 118 94 L121 81 C113 76 104 62 104 46 C104 28 114 16 130 16 Z"
            fill="#F3F0EA"
            stroke="#D6D0C7"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          {/* 轻柔中线参考，助长辈快速定位胸部与腹部区域 */}
          <path
            d="M130 98 L130 250 M96 168 Q130 175 164 168"
            fill="none"
            stroke="#E3DDD4"
            strokeWidth="1.2"
            strokeDasharray="3 4"
          />

          {visibleHotspots.map((spot) => {
            const sys = sysById.get(spot.systemId)!;
            const isSelected = sys.systemId === activeSystem.systemId;
            const isAttention = sys.status === 'attention';
            const isUrgent = sys.status === 'urgent';
            const fill = isUrgent ? '#C75C3A' : isAttention ? '#D4910A' : '#3B9B6F';
            const ring = isUrgent ? 'rgba(199, 92, 58, 0.22)' : isAttention ? 'rgba(212, 145, 10, 0.24)' : 'rgba(59, 155, 111, 0.2)';
            const labelX = spot.labelSide === 'left' ? spot.x - 18 : spot.x + 18;
            const anchor = spot.labelSide === 'left' ? 'end' : 'start';
            return (
              <g
                key={spot.systemId}
                className="v4-hotspot"
                role="button"
                tabIndex={0}
                aria-label={`${SYSTEM_LABELS[sys.systemId] ?? sys.systemId}，${systemStatusLabel(sys.status)}`}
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
                <line
                  x1={spot.x}
                  y1={spot.y}
                  x2={labelX}
                  y2={spot.y}
                  stroke={isSelected ? fill : '#CFC9C0'}
                  strokeWidth={isSelected ? 1.8 : 1.1}
                />
                {(isAttention || isUrgent) && (
                  <circle
                    cx={spot.x}
                    cy={spot.y}
                    r={isSelected ? 15 : 12}
                    fill={ring}
                    className="v4-hotspot-pulse"
                  />
                )}
                {isSelected && (
                  <circle
                    cx={spot.x}
                    cy={spot.y}
                    r="11.5"
                    fill="none"
                    stroke={fill}
                    strokeWidth="2"
                  />
                )}
                <circle
                  cx={spot.x}
                  cy={spot.y}
                  r={isSelected ? 7.5 : 6.5}
                  fill={fill}
                  stroke="#FFFFFF"
                  strokeWidth="2"
                />
                <text
                  x={spot.labelSide === 'left' ? labelX - 3 : labelX + 3}
                  y={spot.y + 4}
                  textAnchor={anchor}
                  fontSize="11.5"
                  fontWeight={isSelected ? 700 : 600}
                  fill={isSelected ? '#2C2824' : '#5C5650'}
                >
                  {SYSTEM_SHORT_LABELS[sys.systemId] ?? sys.systemId}
                </text>
              </g>
            );
          })}
        </svg>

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
                  onClick={() => onSelectSystem(sys.systemId)}
                >
                  <SystemIcon systemId={sys.systemId} size={15} />
                  <span>{SYSTEM_SHORT_LABELS[sys.systemId] ?? sys.systemId}</span>
                  <span className={`v4-dot v4-dot--${sys.status}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="v4-body-map__preview" aria-live="polite">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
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

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 'auto', paddingTop: 4 }}>
          <span style={{ fontSize: 13, color: 'var(--warm-600)' }}>
            悬停图中圆点切换预览，点击查看图表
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
  );
}
