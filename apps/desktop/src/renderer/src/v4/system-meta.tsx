import type { CSSProperties } from 'react';
import {
  Activity,
  Bone,
  Brain,
  Droplets,
  Eye,
  Heart,
  Layers,
  Shield,
  Sparkles,
  Stethoscope,
  UserCheck,
  Utensils,
  Wind,
  type LucideIcon
} from 'lucide-react';
import {
  evaluateLabAbnormalFlag,
  parseLabValueWithComparator,
  type V4AssessmentSystemView,
  type V4ClinicalFindingView,
  type V4DocType,
  type V4MemberDocumentSummaryView
} from '@contracts';

export const SYSTEM_LABELS: Record<string, string> = {
  cardiovascular: '心血管与血脂血压',
  endocrine_metabolic: '代谢与内分泌',
  hepatobiliary: '肝胆系统',
  renal_urinary: '肾脏与泌尿',
  digestive: '消化系统',
  respiratory: '肺与呼吸',
  hematology_immune: '血液与免疫',
  musculoskeletal: '骨骼与肌肉',
  neurological: '神经系统',
  sensory_oral: '眼耳鼻喉与口腔',
  reproductive: '生殖系统',
  dermatological: '皮肤',
  other: '其他综合指标'
};

export const SYSTEM_SHORT_LABELS: Record<string, string> = {
  cardiovascular: '心血管',
  endocrine_metabolic: '甲状腺/代谢',
  hepatobiliary: '肝胆',
  renal_urinary: '肾脏泌尿',
  digestive: '消化胃肠',
  respiratory: '肺与呼吸',
  hematology_immune: '血液免疫',
  musculoskeletal: '骨骼脊柱',
  neurological: '脑与神经',
  sensory_oral: '眼耳鼻口腔',
  reproductive: '生殖系统',
  dermatological: '皮肤',
  other: '其他'
};

export const SYSTEM_ICONS: Record<string, LucideIcon> = {
  cardiovascular: Heart,
  endocrine_metabolic: Activity,
  hepatobiliary: Layers,
  renal_urinary: Droplets,
  digestive: Utensils,
  respiratory: Wind,
  hematology_immune: Shield,
  musculoskeletal: Bone,
  neurological: Brain,
  sensory_oral: Eye,
  reproductive: UserCheck,
  dermatological: Sparkles,
  other: Stethoscope
};

export const SYSTEM_ORDER: readonly string[] = [
  'endocrine_metabolic',
  'digestive',
  'cardiovascular',
  'respiratory',
  'hepatobiliary',
  'renal_urinary',
  'hematology_immune',
  'musculoskeletal',
  'sensory_oral',
  'reproductive',
  'neurological',
  'dermatological',
  'other'
];

export const STATUS_SORT_WEIGHT: Record<string, number> = {
  urgent: 0,
  attention: 1,
  normal: 2,
  no_data: 3
};

export const FINDING_KIND_LABELS: Record<V4ClinicalFindingView['kind'], string> = {
  imaging: '影像 / 内镜',
  pathology: '病理检查',
  discharge_summary: '出院小结',
  outpatient_note: '门诊病历',
  checkup_summary: '体检总检',
  ecg_or_function: '心电 / 功能',
  medication_record: '用药记录',
  procedure_or_vaccine: '操作 / 接种',
  other: '临床记录'
};

export const DOC_TYPE_LABELS: Record<V4DocType, string> = {
  checkup: '综合体检',
  lab: '化验检验',
  imaging: '影像 / 内镜',
  pathology: '病理报告',
  discharge: '出院小结',
  outpatient: '门诊病历',
  prescription: '处方单',
  vaccination: '接种记录',
  other: '其他资料'
};

export function SystemIcon({
  systemId,
  size = 18,
  style
}: {
  systemId: string;
  size?: number;
  style?: CSSProperties;
}) {
  switch (systemId) {
    case 'cardiovascular': return <Heart size={size} style={style} />;
    case 'endocrine_metabolic': return <Activity size={size} style={style} />;
    case 'hepatobiliary': return <Layers size={size} style={style} />;
    case 'renal_urinary': return <Droplets size={size} style={style} />;
    case 'digestive': return <Utensils size={size} style={style} />;
    case 'respiratory': return <Wind size={size} style={style} />;
    case 'hematology_immune': return <Shield size={size} style={style} />;
    case 'musculoskeletal': return <Bone size={size} style={style} />;
    case 'neurological': return <Brain size={size} style={style} />;
    case 'sensory_oral': return <Eye size={size} style={style} />;
    case 'reproductive': return <UserCheck size={size} style={style} />;
    case 'dermatological': return <Sparkles size={size} style={style} />;
    default: return <Stethoscope size={size} style={style} />;
  }
}

export function normalizeRendererSystemId(raw: string | null | undefined): string {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  return cleaned && Object.prototype.hasOwnProperty.call(SYSTEM_LABELS, cleaned) ? cleaned : 'other';
}

export function mergeAssessmentSystems(
  systems: readonly V4AssessmentSystemView[]
): V4AssessmentSystemView[] {
  const merged = new Map<string, V4AssessmentSystemView>();
  for (const sys of systems) {
    const sid = normalizeRendererSystemId(sys.systemId);
    const existing = merged.get(sid);
    if (!existing) {
      merged.set(sid, {
        ...sys,
        systemId: sid,
        keyFacts: [...sys.keyFacts],
        sourceRefs: [...sys.sourceRefs]
      });
      continue;
    }

    const incomingWeight = STATUS_SORT_WEIGHT[sys.status] ?? 9;
    const existingWeight = STATUS_SORT_WEIGHT[existing.status] ?? 9;
    const preferIncoming = incomingWeight < existingWeight;
    const primary = preferIncoming ? sys : existing;
    const secondary = preferIncoming ? existing : sys;

    const mergedFacts = [...new Set([...primary.keyFacts, ...secondary.keyFacts])];
    const mergedRefs = [...new Set([...primary.sourceRefs, ...secondary.sourceRefs])];
    const extraHeadline = secondary.headline && secondary.headline !== primary.headline
      ? `${secondary.headline}。`
      : '';
    const mergedSummary = [primary.summary, extraHeadline, secondary.summary]
      .filter((part, idx, arr) => Boolean(part && part.trim()) && arr.indexOf(part) === idx)
      .join(' ');
    const mergedAdvice = [primary.advice, secondary.advice]
      .filter((part, idx, arr): part is string => Boolean(part && part.trim()) && arr.indexOf(part) === idx)
      .join('；') || null;

    merged.set(sid, {
      systemId: sid,
      status: primary.status,
      headline: primary.headline,
      summary: mergedSummary,
      keyFacts: mergedFacts,
      advice: mergedAdvice,
      sourceRefs: mergedRefs
    });
  }
  return [...merged.values()];
}

export function systemStatusLabel(status: string): string {
  if (status === 'urgent') return '建议就医';
  if (status === 'attention') return '需关注';
  if (status === 'no_data') return '暂无资料';
  return '平稳';
}

export function abnormalFlagLabel(flag: string, needsAttention = false): string {
  if (needsAttention || flag === 'unknown') return '待核对';
  if (flag === 'high') return '偏高';
  if (flag === 'low') return '偏低';
  if (flag === 'positive') return '阳性';
  if (flag === 'negative') return '阴性';
  if (flag === 'abnormal') return '异常';
  return '正常';
}

export function isAbnormalFlag(flag: string): boolean {
  return flag !== 'normal' && flag !== 'negative' && flag !== 'unknown';
}

export function abnormalFlagPillClass(flag: string, needsAttention = false): string {
  if (needsAttention || flag === 'unknown' || isAbnormalFlag(flag)) return 'v4-pill--attention';
  return 'v4-pill--normal';
}

/** 解析单语/区间参考范围文本，如 "3.9 - 6.1"、"3.9～6.1"、"< 3.4"、"≤ 3.4"、"> 1.0"、"≥ 1.0" */
export function parseRefBoundsFromText(
  raw: string | null | undefined
): { refLow: number | null; refHigh: number | null } | null {
  const clean = (raw ?? '').trim().replace(/,/g, '');
  if (!clean) return null;
  const rangeMatch = /([+-]?\d+(?:\.\d+)?)\s*(?:[-–—~～至]|to)\s*([+-]?\d+(?:\.\d+)?)/i.exec(clean);
  if (rangeMatch) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    if (Number.isFinite(low) && Number.isFinite(high)) {
      return low <= high ? { refLow: low, refHigh: high } : { refLow: high, refHigh: low };
    }
  }
  const upperMatch = /^(?:<=|≤|<|＜|不超过|小于)\s*([+-]?\d+(?:\.\d+)?)/.exec(clean);
  if (upperMatch) {
    const high = Number(upperMatch[1]);
    if (Number.isFinite(high)) return { refLow: null, refHigh: high };
  }
  const lowerMatch = /^(?:>=|≥|>|＞|不少于|大于)\s*([+-]?\d+(?:\.\d+)?)/.exec(clean);
  if (lowerMatch) {
    const low = Number(lowerMatch[1]);
    if (Number.isFinite(low)) return { refLow: low, refHigh: null };
  }
  return null;
}

/** 根据参考上下限与比较符区间估算异常标记；无法比较时返回 null 交由人工保持 */
export function inferAbnormalFlagFromValue(
  rawValue: string,
  refLow: number | null,
  refHigh: number | null,
  refText?: string | null
): 'normal' | 'high' | 'low' | 'unknown' | null {
  const parsed = parseLabValueWithComparator(rawValue);
  return evaluateLabAbnormalFlag({
    value: parsed.numericValue,
    comparator: parsed.comparator,
    refLow,
    refHigh,
    ...(refText !== undefined ? { refText } : {})
  });
}

export function systemStatusPillClass(status: string): string {
  if (status === 'urgent') return 'v4-pill--urgent';
  if (status === 'attention') return 'v4-pill--attention';
  if (status === 'no_data') return 'v4-pill--neutral';
  return 'v4-pill--normal';
}

export function resolveSourceRefLabels(
  refs: readonly string[],
  sourceRefMap?: Record<string, string>,
  documents?: readonly V4MemberDocumentSummaryView[]
): string[] {
  if (!refs.length) return [];
  const docById = new Map((documents ?? []).map((d) => [d.id, d]));
  const labels: string[] = [];
  const seen = new Set<string>();

  for (const raw of refs) {
    const trimmed = raw.trim();
    const aliasMatch = /^(D\d+)(?:#p(\d+))?$/i.exec(trimmed);
    const directDocMatch = /^doc:([^#]+?)(?:#p(\d+))?$/i.exec(trimmed);
    const docId = aliasMatch && sourceRefMap
      ? sourceRefMap[aliasMatch[1]!.toUpperCase()]
      : directDocMatch?.[1];
    const pageNum = aliasMatch?.[2] ?? directDocMatch?.[2];
    const doc = docId ? docById.get(docId) : undefined;
    if (doc) {
      const title = doc.title || DOC_TYPE_LABELS[doc.docType] || doc.displayName;
      const datePrefix = doc.examDate ? `${doc.examDate} ` : '';
      const pageSuffix = pageNum ? ` 第${pageNum}页` : '';
      const text = `${datePrefix}${title}${pageSuffix}`;
      if (!seen.has(text)) {
        seen.add(text);
        labels.push(text);
      }
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      labels.push(trimmed);
    }
  }
  return labels;
}
