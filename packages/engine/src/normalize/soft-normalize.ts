import type { BodySystemId } from '@contracts';
import {
  linkConceptToSystems,
  linkTextToSystems,
  mapConcept,
  normalizeUnit
} from './concept-dictionary.js';
import type { AbnormalFlag, ExtractedClinicalFinding, ExtractedLabResult, ValueComparator } from '../contracts.js';

export interface NormalizedLabResult extends ExtractedLabResult {
  documentId: string;
  canonicalCode: string | null;
  canonicalName: string | null;
  systemIds: BodySystemId[];
  normalizedValue: number | null;
  normalizedUnit: string | null;
  convertedFromUnit: string | null;
  normalizedRefLow: number | null;
  normalizedRefHigh: number | null;
  normalizedRefText: string | null;
}

export interface NormalizedClinicalFinding extends ExtractedClinicalFinding {
  documentId: string;
  systemIds: BodySystemId[];
}

export interface LabTrendPoint {
  date: string;
  valueText: string;
  numericValue: number | null;
  unit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  abnormalFlag: AbnormalFlag;
  sourceDocIds: string[];
  sourceLabIds?: string[];
  needsAttention: boolean;
}

export interface LabTrendSeries {
  seriesKey: string;
  displayName: string;
  canonicalCode: string | null;
  systemIds: BodySystemId[];
  unit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  points: LabTrendPoint[];
  hasAbnormal: boolean;
}

export interface UnitConversionRule {
  ruleId: string;
  conceptIds: readonly string[];
  rawNamePattern: RegExp;
  excludeRawNamePattern?: RegExp;
  fromUnit: string;
  toUnit: string;
  factor: number;
}

/**
 * 家庭体检高频单位换算表（全部 conceptIds 严格对齐 packages/health-core/src/member-v2.ts 词典）：
 * - 显式区分 尿素氮(BUN, MW 28.01, ×0.357) 与 尿素(Urea, MW 60.06, ×0.1665)
 * - 英文缩写全部加词边界 \b 防误命中（如 Creatine vs Creatinine）
 */
export const TOP_12_UNIT_CONVERSIONS: readonly UnitConversionRule[] = [
  {
    ruleId: 'glucose',
    conceptIds: ['metabolic-fasting-glucose', 'metabolic-2h-glucose'],
    rawNamePattern: /血糖|葡萄糖|\bfpg\b|\b2hpg\b|\bglu\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 18.018
  },
  {
    ruleId: 'cholesterol',
    conceptIds: [
      'loinc-like-total-cholesterol',
      'loinc-like-ldl-c',
      'loinc-like-hdl-c',
      'lipid-non-hdl-c',
      'lipid-sdldl'
    ],
    rawNamePattern: /胆固醇|\bldl(?:-?c)?\b|\bhdl(?:-?c)?\b|\btcho\b|\btc\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 38.67
  },
  {
    ruleId: 'triglycerides',
    conceptIds: ['loinc-like-triglyceride'],
    rawNamePattern: /甘油三[酯脂]|\btg\b|triglyceride/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 88.57
  },
  {
    ruleId: 'uric-acid',
    conceptIds: ['renal-ua'],
    rawNamePattern: /尿酸|\bua\b|uric\s*acid/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 59.48
  },
  {
    ruleId: 'creatinine',
    conceptIds: ['renal-creatinine'],
    rawNamePattern: /肌酐|\bscr\b|\bcrea\b|creatinine/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 88.4
  },
  {
    ruleId: 'bilirubin',
    conceptIds: ['liver-tbil', 'liver-dbil', 'liver-ibil'],
    rawNamePattern: /胆红素|\btbil\b|\bdbil\b|\bibil\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 17.1
  },
  {
    ruleId: 'bun',
    conceptIds: ['renal-bun'],
    rawNamePattern: /尿素氮|\bbun\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 0.357
  },
  {
    ruleId: 'urea',
    conceptIds: ['renal-bun'],
    rawNamePattern: /尿素|\burea\b/i,
    excludeRawNamePattern: /尿素氮|\bbun\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 0.1665
  },
  {
    ruleId: 'vitamin-d',
    conceptIds: ['nutrition-25oh-vitd'],
    rawNamePattern: /维生素\s*d|25(?:-|\s*\()?\s*oh/i,
    fromUnit: 'ng/ml',
    toUnit: 'nmol/l',
    factor: 2.496
  },
  {
    ruleId: 'ft3',
    conceptIds: ['thyroid-ft3'],
    rawNamePattern: /游离三碘|\bft3\b/i,
    fromUnit: 'pg/ml',
    toUnit: 'pmol/l',
    factor: 1.536
  },
  {
    ruleId: 'ft4',
    conceptIds: ['thyroid-ft4'],
    rawNamePattern: /游离甲状腺素|\bft4\b/i,
    fromUnit: 'ng/dl',
    toUnit: 'pmol/l',
    factor: 12.87
  },
  {
    ruleId: 'proteins-gdl-to-gl',
    conceptIds: ['cbc-hgb', 'cbc-mchc', 'liver-alb', 'liver-tp', 'liver-glb'],
    rawNamePattern: /血红蛋白|白蛋白|总蛋白|球蛋白|\bhgb\b|\b(?:hb|alb|tp)\b/i,
    fromUnit: 'g/dl',
    toUnit: 'g/l',
    factor: 10
  },
  {
    ruleId: 'crp',
    conceptIds: ['inflam-crp', 'inflam-hs-crp'],
    rawNamePattern: /c反应蛋白|\b(?:hs-)?crp\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mg/l',
    factor: 10
  },
  {
    ruleId: 'tsh-uiu-to-miu-l',
    conceptIds: ['thyroid-tsh'],
    rawNamePattern: /促甲状腺|\btsh\b/i,
    fromUnit: 'uiu/ml',
    toUnit: 'miu/l',
    factor: 1
  }
];

function roundSmart(value: number): number {
  if (Math.abs(value) >= 100) return Math.round(value * 10) / 10;
  if (Math.abs(value) >= 10) return Math.round(value * 100) / 100;
  return Math.round(value * 1_000) / 1_000;
}

function comparatorPrefix(comparator: ValueComparator | null): string {
  switch (comparator) {
    case 'lt': return '<';
    case 'lte': return '<=';
    case 'gt': return '>';
    case 'gte': return '>=';
    default: return '';
  }
}

function formatConvertedValueText(value: number | null, comparator: ValueComparator | null, fallback: string): string {
  if (value === null) return fallback;
  return `${comparatorPrefix(comparator)}${value}`;
}

function formatConvertedRefText(low: number | null, high: number | null, fallback: string | null): string | null {
  if (low !== null && high !== null) return `${low}-${high}`;
  if (low !== null) return `>=${low}`;
  if (high !== null) return `<=${high}`;
  return fallback;
}

function inferSpecimenGroup(specimen: string | null, rawName: string): string {
  const s = `${specimen ?? ''} ${rawName}`.toLowerCase();
  if (/尿/.test(s)) return 'urine';
  if (/粪|便/.test(s)) return 'stool';
  if (/脑脊液|胸水|腹水/.test(s)) return 'fluid';
  return 'blood';
}

function findApplicableConversionRule(
  lab: ExtractedLabResult,
  canonicalCode: string | null,
  normUnit: string | null
): UnitConversionRule | undefined {
  if (!normUnit) return undefined;
  if (lab.specimen && /尿/.test(lab.specimen)) return undefined;

  const candidates = TOP_12_UNIT_CONVERSIONS.filter(
    (rule) => rule.fromUnit === normUnit && !rule.excludeRawNamePattern?.test(lab.rawName)
  );

  // 先按名称正则精确匹配（确保“尿素”优先命中 0.1665，不被“尿素氮”概念 ID 抢先）
  const byName = candidates.find((rule) => rule.rawNamePattern.test(lab.rawName));
  if (byName) return byName;

  if (canonicalCode) {
    return candidates.find((rule) => rule.conceptIds.includes(canonicalCode));
  }
  return undefined;
}

/** 按软词典与高频换算表做轻量标准化；未命中词典绝不降级，标本冲突隔离不混线 */
export function softNormalizeLabResult(documentId: string, lab: ExtractedLabResult): NormalizedLabResult {
  const mapped = mapConcept({
    rawName: lab.rawName,
    unit: lab.unit,
    specimen: lab.specimen,
    method: lab.method
  });

  const hasSpecimenConflict = mapped.status === 'proposed'
    && mapped.reasons.some((r) => r.includes('标本'));

  // 标本冲突（如尿液肌酐撞到血清肌酐词典）不沿用血清 conceptId，防止与血肌酐混线
  const canonicalCode = hasSpecimenConflict ? null : mapped.conceptId;
  const canonicalName = hasSpecimenConflict ? null : mapped.canonicalName;

  let systemIds: BodySystemId[];
  if (!hasSpecimenConflict && mapped.conceptId) {
    const links = linkConceptToSystems(mapped);
    links.sort((a, b) => (a.relation === b.relation ? 0 : a.relation === 'direct' ? -1 : 1));
    systemIds = [...new Set(links.map((l) => l.systemId))];
  } else {
    systemIds = linkTextToSystems(`${lab.specimen ?? ''} ${lab.rawName}`);
  }

  const normUnit = normalizeUnit(lab.unit);
  const rule = findApplicableConversionRule(lab, canonicalCode, normUnit);

  let normalizedValue = lab.numericValue;
  let normalizedUnit = normUnit;
  let convertedFromUnit: string | null = null;
  let normalizedRefLow = lab.refLow;
  let normalizedRefHigh = lab.refHigh;
  let normalizedRefText = lab.refText;

  if (rule) {
    normalizedUnit = rule.toUnit;
    convertedFromUnit = normUnit;
    if (lab.numericValue !== null) {
      normalizedValue = roundSmart(lab.numericValue * rule.factor);
    }
    if (lab.refLow !== null) {
      normalizedRefLow = roundSmart(lab.refLow * rule.factor);
    }
    if (lab.refHigh !== null) {
      normalizedRefHigh = roundSmart(lab.refHigh * rule.factor);
    }
    if (lab.refLow !== null || lab.refHigh !== null) {
      normalizedRefText = formatConvertedRefText(normalizedRefLow, normalizedRefHigh, lab.refText);
    }
  }

  return {
    ...lab,
    documentId,
    canonicalCode,
    canonicalName,
    systemIds,
    normalizedValue,
    normalizedUnit,
    convertedFromUnit,
    normalizedRefLow,
    normalizedRefHigh,
    normalizedRefText
  };
}

export function softNormalizeClinicalFinding(
  documentId: string,
  finding: ExtractedClinicalFinding
): NormalizedClinicalFinding {
  // 三级优先级归类：优先由检查标题/科室/部位确定主系统，再结合印象与所见正文，防止正文中偶发词抢占主系统
  const tier1 = linkTextToSystems(`${finding.title} ${finding.department ?? ''} ${finding.bodyPart ?? ''}`);
  const tier2 = linkTextToSystems(finding.impression ?? '');
  const tier3 = linkTextToSystems(finding.findings);
  const systemIds = [...new Set([...tier1, ...tier2, ...tier3])];
  return {
    ...finding,
    documentId,
    systemIds
  };
}

function sameValueWithinTolerance(a: LabTrendPoint, b: NormalizedLabResult): boolean {
  if (a.numericValue !== null && b.normalizedValue !== null) {
    const maxVal = Math.max(Math.abs(a.numericValue), Math.abs(b.normalizedValue), 1e-6);
    return Math.abs(a.numericValue - b.normalizedValue) / maxVal <= 0.015;
  }
  return a.valueText.trim() === b.valueText.trim();
}

function hasDirectionConflict(a: AbnormalFlag, b: AbnormalFlag): boolean {
  if (a === 'unknown' || b === 'unknown') return false;
  return a !== b;
}

/**
 * 构建跨文档纵向趋势序列：
 * - 按“概念(或清洗原名) + 标本大类 + 标准化单位”建线，不同检测方法不断线，血/尿严格隔离；
 * - 逐点保留同一来源的换算后参考区间与比较符前缀；
 * - 同日重复来源折叠仅限不同 documentId、数值相近且无异常方向冲突的记录（同文档复测保留独立点）。
 */
export function buildNormalizedLabTrends(labs: readonly NormalizedLabResult[]): LabTrendSeries[] {
  const buckets = new Map<string, {
    displayName: string;
    canonicalCode: string | null;
    systemIds: Set<BodySystemId>;
    unit: string | null;
    items: NormalizedLabResult[];
  }>();

  for (const lab of labs) {
    const conceptKey = lab.canonicalCode ?? lab.rawName.normalize('NFKC').trim().toLowerCase();
    const specimenGroup = inferSpecimenGroup(lab.specimen, lab.rawName);
    const unitKey = lab.normalizedUnit ?? '';
    const seriesKey = `${conceptKey}::${specimenGroup}::${unitKey}`;

    let bucket = buckets.get(seriesKey);
    if (!bucket) {
      bucket = {
        displayName: lab.canonicalName ?? lab.rawName,
        canonicalCode: lab.canonicalCode,
        systemIds: new Set(lab.systemIds),
        unit: lab.normalizedUnit ?? lab.unit,
        items: []
      };
      buckets.set(seriesKey, bucket);
    } else {
      for (const sid of lab.systemIds) bucket.systemIds.add(sid);
    }
    bucket.items.push(lab);
  }

  const result: LabTrendSeries[] = [];
  for (const [seriesKey, bucket] of buckets.entries()) {
    const dated = bucket.items.filter((item) => Boolean(item.examDate));
    const undated = bucket.items.filter((item) => !item.examDate);

    dated.sort((a, b) => (a.examDate ?? '').localeCompare(b.examDate ?? ''));
    const points: LabTrendPoint[] = [];

    const toPoint = (item: NormalizedLabResult, dateLabel: string): LabTrendPoint => {
      const maybeId = (item as { id?: unknown }).id;
      const sourceLabIds = typeof maybeId === 'string' && maybeId ? [maybeId] : undefined;
      return {
        date: dateLabel,
        valueText: item.convertedFromUnit
          ? formatConvertedValueText(item.normalizedValue, item.comparator, item.valueText)
          : item.valueText,
        numericValue: item.normalizedValue,
        unit: item.normalizedUnit ?? item.unit,
        refLow: item.normalizedRefLow,
        refHigh: item.normalizedRefHigh,
        refText: item.normalizedRefText,
        abnormalFlag: item.abnormalFlag,
        sourceDocIds: [item.documentId],
        ...(sourceLabIds ? { sourceLabIds } : {}),
        needsAttention: item.needsAttention
      };
    };

    for (const item of dated) {
      const date = item.examDate!;
      const existingSameDay = points.find(
        (p) =>
          p.date === date
          && !p.sourceDocIds.includes(item.documentId)
          && !hasDirectionConflict(p.abnormalFlag, item.abnormalFlag)
          && sameValueWithinTolerance(p, item)
      );

      if (existingSameDay) {
        existingSameDay.sourceDocIds.push(item.documentId);
        const maybeId = (item as { id?: unknown }).id;
        if (typeof maybeId === 'string' && maybeId) {
          existingSameDay.sourceLabIds = existingSameDay.sourceLabIds
            ? [...existingSameDay.sourceLabIds, maybeId]
            : [maybeId];
        }
        // 仅当新记录更清晰且非待核时同步升级清晰度/异常标志/参考区间
        if (existingSameDay.abnormalFlag === 'unknown' && item.abnormalFlag !== 'unknown') {
          existingSameDay.abnormalFlag = item.abnormalFlag;
        }
        if (existingSameDay.needsAttention && !item.needsAttention) {
          existingSameDay.needsAttention = false;
          existingSameDay.valueText = item.convertedFromUnit
            ? formatConvertedValueText(item.normalizedValue, item.comparator, item.valueText)
            : item.valueText;
          existingSameDay.numericValue = item.normalizedValue;
        }
        if (existingSameDay.refLow === null && existingSameDay.refHigh === null
          && (item.normalizedRefLow !== null || item.normalizedRefHigh !== null)) {
          existingSameDay.refLow = item.normalizedRefLow;
          existingSameDay.refHigh = item.normalizedRefHigh;
          existingSameDay.refText = item.normalizedRefText;
        }
        continue;
      }
      points.push(toPoint(item, date));
    }

    for (const item of undated) {
      points.push(toPoint(item, '未知日期'));
    }

    const latestPointWithRef = [...points].reverse().find((p) => p.refLow !== null || p.refHigh !== null || p.refText !== null);
    const hasAbnormal = points.some(
      (p) => p.abnormalFlag !== 'normal' && p.abnormalFlag !== 'negative' && p.abnormalFlag !== 'unknown'
    );

    result.push({
      seriesKey,
      displayName: bucket.displayName,
      canonicalCode: bucket.canonicalCode,
      systemIds: [...bucket.systemIds],
      unit: bucket.unit,
      refLow: latestPointWithRef?.refLow ?? null,
      refHigh: latestPointWithRef?.refHigh ?? null,
      refText: latestPointWithRef?.refText ?? null,
      points,
      hasAbnormal
    });
  }

  result.sort((a, b) => {
    if (a.hasAbnormal !== b.hasAbnormal) return a.hasAbnormal ? -1 : 1;
    return b.points.length - a.points.length;
  });

  return result;
}
