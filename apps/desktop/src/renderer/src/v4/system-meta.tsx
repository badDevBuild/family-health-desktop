import type {
  V4ClinicalFindingView,
  V4DocType,
  V4LabTrendSeriesView,
  V4MemberDocumentSummaryView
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
  imaging: '影像 / 内镜检查',
  pathology: '病理检查',
  discharge_summary: '出院小结',
  outpatient_note: '门诊病历',
  checkup_summary: '体检总检结论',
  ecg_or_function: '心电 / 功能检查',
  medication_record: '用药记录',
  procedure_or_vaccine: '操作 / 接种记录',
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

export function systemStatusLabel(status: string): string {
  if (status === 'urgent') return '建议尽快就医';
  if (status === 'attention') return '需温和关注';
  if (status === 'no_data') return '暂无近期资料';
  return '整体平稳';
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
    const match = /^(D\d+)(?:#p(\d+))?$/i.exec(trimmed);
    if (match && sourceRefMap) {
      const docKey = match[1]!.toUpperCase();
      const docId = sourceRefMap[docKey];
      const doc = docId ? docById.get(docId) : undefined;
      if (doc) {
        const title = doc.title || DOC_TYPE_LABELS[doc.docType] || doc.displayName;
        const datePrefix = doc.examDate ? `${doc.examDate} ` : '';
        const pageSuffix = match[2] ? ` 第${match[2]}页` : '';
        const text = `${datePrefix}${title}${pageSuffix}`;
        if (!seen.has(text)) {
          seen.add(text);
          labels.push(text);
        }
        continue;
      }
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      labels.push(trimmed);
    }
  }
  return labels;
}

export function renderSparkline(series: V4LabTrendSeriesView) {
  const nums = series.points
    .map((p) => p.numericValue)
    .filter((v): v is number => v !== null);
  if (nums.length < 2) return null;
  const minVal = Math.min(...nums, series.refLow ?? Infinity);
  const maxVal = Math.max(...nums, series.refHigh ?? -Infinity);
  const span = Math.max(0.001, maxVal - minVal);
  const w = 160;
  const h = 44;
  const pts = nums.map((val, idx) => {
    const x = 8 + (idx * (w - 16)) / Math.max(1, nums.length - 1);
    const y = h - 8 - ((val - minVal) / span) * (h - 16);
    return { x, y };
  });
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-label={`${series.displayName}趋势图`}>
      <path d={d} fill="none" stroke={series.hasAbnormal ? '#c75c3a' : '#3b9b6f'} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      {pts.map((p, idx) => (
        <circle key={idx} cx={p.x} cy={p.y} r="3.5" fill="#fff" stroke={series.hasAbnormal ? '#c75c3a' : '#3b9b6f'} strokeWidth="2.5" />
      ))}
    </svg>
  );
}
