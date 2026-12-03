import {
  TOP_12_UNIT_CONVERSIONS,
  findApplicableUnitConversion,
  findUnitConversionFactor,
  inferSpecimenGroup,
  stripRedundantTrailingUnit,
  type BodySystemId,
  type UnitConversionRule
} from '@contracts';
import {
  linkConceptToSystems,
  linkTextToSystems,
  mapConcept,
  normalizeUnit
} from './concept-dictionary.js';
import type { ValidatedLabSemanticMergeRule } from './semantic-lab-merge.js';
import type { AbnormalFlag, ExtractedClinicalFinding, ExtractedLabResult, ValueComparator } from '../contracts.js';

export { TOP_12_UNIT_CONVERSIONS, findUnitConversionFactor, type UnitConversionRule };

const MICROSCOPY_OR_COUNT_UNIT_RE = /^(?:个?\/(?:hp|hpf|lp|lpf|ul)|cells\/ul)$/i;
const ROMAN_CHAR_MAP: Record<string, string> = {
  'Ⅰ': 'i',
  'Ⅱ': 'ii',
  'Ⅲ': 'iii',
  'Ⅳ': 'iv',
  'Ⅴ': 'v',
  'ⅰ': 'i',
  'ⅱ': 'ii',
  'ⅲ': 'iii',
  'ⅳ': 'iv',
  'ⅴ': 'v'
};

/** 仅做零猜测机械清洗（全半角 + 罗马数字 + 括号归一 + 去空白），用于未映射指标稳定分桶 */
export function normalizeMechanicalConceptKey(rawName: string): string {
  return rawName
    .normalize('NFKC')
    .replace(/[ⅠⅡⅢⅣⅤⅰⅱⅲⅳⅴ]/g, (ch) => ROMAN_CHAR_MAP[ch] ?? ch)
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/【/g, '[')
    .replace(/】/g, ']')
    .toLocaleLowerCase('zh-CN')
    .replace(/\s+/g, '');
}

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
  docExamDate?: string | null;
  docReportDate?: string | null;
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
  const cleanFallback = (fallback ?? '').normalize('NFKC').trim();
  const strictUpper = /^(?:<|小于)\s*(?!=)/.test(cleanFallback);
  const strictLower = /^(?:>|大于)\s*(?!=)/.test(cleanFallback);
  if (low !== null) return `${strictLower ? '>' : '>='}${low}`;
  if (high !== null) return `${strictUpper ? '<' : '<='}${high}`;
  return fallback;
}

/** 按软词典与高频换算表做轻量标准化；未命中词典绝不降级，标本与跨量纲单位冲突隔离不混线 */
export function softNormalizeLabResult(documentId: string, lab: ExtractedLabResult): NormalizedLabResult {
  const mapped = mapConcept({
    rawName: lab.rawName,
    unit: lab.unit,
    specimen: lab.specimen,
    method: lab.method
  });

  const specimenGroup = inferSpecimenGroup(lab.specimen, lab.rawName);
  const normUnit = normalizeUnit(lab.unit);

  const hasSpecimenConflict = mapped.status === 'proposed'
    && mapped.reasons.some((r) => r.includes('标本'));
  const hasUnitReason = mapped.status === 'proposed'
    && mapped.reasons.some((r) => r.includes('单位'));

  const rule = findApplicableUnitConversion({
    rawName: lab.rawName,
    unit: normUnit,
    canonicalCode: hasSpecimenConflict ? null : mapped.conceptId,
    specimen: lab.specimen
  });

  // 跨量纲单位冲突（如分泌物/尿镜检 个/HP 撞上血常规 10^9/L 概念）绝不沿用血液 conceptId
  const hasCrossDimensionUnitConflict = Boolean(
    hasUnitReason
      && !rule
      && normUnit
      && (MICROSCOPY_OR_COUNT_UNIT_RE.test(normUnit) || specimenGroup === 'secretion')
  );

  // 标本或跨量纲单位冲突时拒绝沿用血液词典定义，防止与血常规/血生化混线
  const rejectConcept = hasSpecimenConflict || hasCrossDimensionUnitConflict;
  const canonicalCode = rejectConcept ? null : mapped.conceptId;
  const canonicalName = rejectConcept ? null : mapped.canonicalName;

  let systemIds: BodySystemId[];
  if (!rejectConcept && mapped.conceptId) {
    const links = linkConceptToSystems(mapped);
    links.sort((a, b) => (a.relation === b.relation ? 0 : a.relation === 'direct' ? -1 : 1));
    systemIds = [...new Set(links.map((l) => l.systemId))];
  } else {
    const fallbackSystems = linkTextToSystems(`${lab.specimen ?? ''} ${lab.rawName}`);
    systemIds = specimenGroup === 'secretion'
      ? ['reproductive', ...fallbackSystems.filter((s) => s !== 'reproductive' && s !== 'hematology_immune')]
      : fallbackSystems;
  }

  const effectiveRule = rejectConcept
    ? undefined
    : (rule ?? findApplicableUnitConversion({
      rawName: lab.rawName,
      unit: normUnit,
      canonicalCode,
      specimen: lab.specimen
    }));

  let normalizedValue = lab.numericValue;
  let normalizedUnit = normUnit;
  let convertedFromUnit: string | null = null;
  let normalizedRefLow = lab.refLow;
  let normalizedRefHigh = lab.refHigh;
  let normalizedRefText = lab.refText;

  if (effectiveRule) {
    normalizedUnit = effectiveRule.toUnit;
    convertedFromUnit = normUnit;
    if (lab.numericValue !== null) {
      normalizedValue = roundSmart(lab.numericValue * effectiveRule.factor);
    }
    if (lab.refLow !== null) {
      normalizedRefLow = roundSmart(lab.refLow * effectiveRule.factor);
    }
    if (lab.refHigh !== null) {
      normalizedRefHigh = roundSmart(lab.refHigh * effectiveRule.factor);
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

function exactSameResultForSameDoc(a: LabTrendPoint, b: NormalizedLabResult, pointUnit: string | null): boolean {
  if (a.numericValue !== null && b.normalizedValue !== null) {
    return Math.abs(a.numericValue - b.normalizedValue) <= 1e-6;
  }
  if (a.numericValue !== null || b.normalizedValue !== null) {
    return false;
  }
  const normB = stripRedundantTrailingUnit(
    b.convertedFromUnit
      ? formatConvertedValueText(b.normalizedValue, b.comparator, b.valueText)
      : b.valueText,
    pointUnit
  ).normalize('NFKC').replace(/\s+/g, '');
  const normA = a.valueText.normalize('NFKC').replace(/\s+/g, '');
  return normA === normB;
}

function calendarDaysDiff(dateA: string, dateB: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(dateA) || !/^\d{4}-\d{2}-\d{2}/.test(dateB)) return null;
  const msA = Date.parse(`${dateA.slice(0, 10)}T00:00:00Z`);
  const msB = Date.parse(`${dateB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return null;
  return Math.round(Math.abs(msA - msB) / 86_400_000);
}

function computeLabPointQualityScore(item: NormalizedLabResult): number {
  let score = 0;
  if (item.sourceRole === 'detail') score += 3;
  else if (item.sourceRole === 'summary' || item.sourceRole === 'comparison') score -= 3;
  if (item.normalizedUnit || item.unit) score += 2;
  if (item.normalizedRefLow !== null || item.normalizedRefHigh !== null || item.normalizedRefText?.trim()) score += 3;
  if (!item.needsAttention) score += 2;
  if (
    item.examDate
    && item.docExamDate
    && item.examDate === item.docExamDate
    && (!item.docReportDate || item.docExamDate < item.docReportDate)
  ) {
    score += 2;
  }
  return score;
}

function isSummaryOrIncompletePoint(meta: {
  unit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  sourceRole?: 'detail' | 'summary' | 'comparison' | null;
}): boolean {
  if (meta.sourceRole === 'summary' || meta.sourceRole === 'comparison') return true;
  if (!meta.unit) return true;
  if (meta.refLow === null && meta.refHigh === null && !meta.refText?.trim()) return true;
  return false;
}

function hasDirectionConflict(a: AbnormalFlag, b: AbnormalFlag): boolean {
  if (a === 'unknown' || b === 'unknown') return false;
  return a !== b;
}

/**
 * 构建跨文档纵向趋势序列：
 * - 按“语义归并规则 / 概念(或机械清洗原名) + 标本大类 + 标准化单位”建线，血/尿/便/体液/分泌物严格隔离；
 * - 逐点保留同一来源的换算后参考区间与比较符前缀，并剥离重复尾单位；
 * - 支持跨文档同日折叠、同文档跨页同日去重，以及同文档“检查日 vs 报告日”14 天内精确同值摘要折叠；同页复测仍保留独立点。
 */
export function buildNormalizedLabTrends(
  labs: readonly NormalizedLabResult[],
  options?: { semanticMerges?: readonly ValidatedLabSemanticMergeRule[] }
): LabTrendSeries[] {
  const semanticRuleBySourceKey = new Map<string, ValidatedLabSemanticMergeRule>();
  for (const rule of options?.semanticMerges ?? []) {
    for (const srcKey of rule.sourceKeys) {
      semanticRuleBySourceKey.set(srcKey, rule);
    }
  }

  const buckets = new Map<string, {
    displayName: string;
    canonicalCode: string | null;
    systemIds: Set<BodySystemId>;
    unit: string | null;
    items: NormalizedLabResult[];
  }>();

  for (const lab of labs) {
    const baseConceptKey = lab.canonicalCode ?? normalizeMechanicalConceptKey(lab.rawName);
    const specimenGroup = inferSpecimenGroup(lab.specimen, lab.rawName);
    const unitKey = lab.normalizedUnit ?? '';
    const baseSeriesKey = `${baseConceptKey}::${specimenGroup}::${unitKey}`;
    const matchedRule = semanticRuleBySourceKey.get(baseSeriesKey);

    const seriesKey = matchedRule
      ? `sem:${matchedRule.groupId}::${specimenGroup}::${matchedRule.targetUnit ?? ''}`
      : baseSeriesKey;
    const displayName = matchedRule ? matchedRule.displayName : (lab.canonicalName ?? lab.rawName);
    const unit = matchedRule ? matchedRule.targetUnit : (lab.normalizedUnit ?? lab.unit);

    let bucket = buckets.get(seriesKey);
    if (!bucket) {
      bucket = {
        displayName,
        canonicalCode: lab.canonicalCode,
        systemIds: new Set(lab.systemIds),
        unit,
        items: []
      };
      buckets.set(seriesKey, bucket);
    } else {
      for (const sid of lab.systemIds) bucket.systemIds.add(sid);
      if (!bucket.canonicalCode && lab.canonicalCode) bucket.canonicalCode = lab.canonicalCode;
    }
    bucket.items.push(lab);
  }

  const result: LabTrendSeries[] = [];
  for (const [seriesKey, bucket] of buckets.entries()) {
    const dated = bucket.items.filter((item) => Boolean(item.examDate));
    const undated = bucket.items.filter((item) => !item.examDate);

    dated.sort((a, b) => (a.examDate ?? '').localeCompare(b.examDate ?? ''));

    interface TrackedPoint {
      point: LabTrendPoint;
      qualityScore: number;
      sourcePagesByDoc: Map<string, Set<number>>;
      docReportDate: string | null;
      sourceRole: 'detail' | 'summary' | 'comparison' | null;
    }

    const trackers: TrackedPoint[] = [];

    const resolveCleanValueText = (item: NormalizedLabResult, pointUnit: string | null): string => {
      const base = item.convertedFromUnit
        ? formatConvertedValueText(item.normalizedValue, item.comparator, item.valueText)
        : item.valueText;
      return stripRedundantTrailingUnit(base, pointUnit);
    };

    const toTracker = (item: NormalizedLabResult, dateLabel: string): TrackedPoint => {
      const maybeId = (item as { id?: unknown }).id;
      const sourceLabIds = typeof maybeId === 'string' && maybeId ? [maybeId] : undefined;
      const pointUnit = bucket.unit ?? item.normalizedUnit ?? item.unit;
      const sourcePagesByDoc = new Map<string, Set<number>>();
      sourcePagesByDoc.set(item.documentId, new Set([item.pageNumber]));
      return {
        point: {
          date: dateLabel,
          valueText: resolveCleanValueText(item, pointUnit),
          numericValue: item.normalizedValue,
          unit: pointUnit,
          refLow: item.normalizedRefLow,
          refHigh: item.normalizedRefHigh,
          refText: item.normalizedRefText,
          abnormalFlag: item.abnormalFlag,
          sourceDocIds: [item.documentId],
          ...(sourceLabIds ? { sourceLabIds } : {}),
          needsAttention: item.needsAttention
        },
        qualityScore: computeLabPointQualityScore(item),
        sourcePagesByDoc,
        docReportDate: item.docReportDate ?? null,
        sourceRole: item.sourceRole ?? null
      };
    };

    const mergeIntoTracker = (target: TrackedPoint, item: NormalizedLabResult, preferredDate?: string): void => {
      const p = target.point;
      if (!p.sourceDocIds.includes(item.documentId)) {
        p.sourceDocIds.push(item.documentId);
      }
      const pages = target.sourcePagesByDoc.get(item.documentId) ?? new Set<number>();
      pages.add(item.pageNumber);
      target.sourcePagesByDoc.set(item.documentId, pages);

      const maybeId = (item as { id?: unknown }).id;
      const itemQuality = computeLabPointQualityScore(item);
      const itemWins = itemQuality > target.qualityScore;

      if (typeof maybeId === 'string' && maybeId) {
        const prevIds = p.sourceLabIds ?? [];
        p.sourceLabIds = itemWins ? [maybeId, ...prevIds] : [...prevIds, maybeId];
      }

      if (preferredDate && preferredDate < p.date) {
        p.date = preferredDate;
      }

      const pointUnit = bucket.unit ?? item.normalizedUnit ?? item.unit;
      if (itemWins) {
        p.valueText = resolveCleanValueText(item, pointUnit);
        p.numericValue = item.normalizedValue;
        p.needsAttention = item.needsAttention;
        if (item.abnormalFlag !== 'unknown') p.abnormalFlag = item.abnormalFlag;
        if (item.normalizedRefLow !== null || item.normalizedRefHigh !== null || item.normalizedRefText !== null) {
          p.refLow = item.normalizedRefLow;
          p.refHigh = item.normalizedRefHigh;
          p.refText = item.normalizedRefText;
        }
        target.qualityScore = itemQuality;
        target.sourceRole = item.sourceRole ?? target.sourceRole;
      } else {
        if (p.abnormalFlag === 'unknown' && item.abnormalFlag !== 'unknown') {
          p.abnormalFlag = item.abnormalFlag;
        }
        if (p.needsAttention && !item.needsAttention) {
          p.needsAttention = false;
          p.valueText = resolveCleanValueText(item, pointUnit);
          p.numericValue = item.normalizedValue;
        }
        if (p.refLow === null && p.refHigh === null
          && (item.normalizedRefLow !== null || item.normalizedRefHigh !== null)) {
          p.refLow = item.normalizedRefLow;
          p.refHigh = item.normalizedRefHigh;
          p.refText = item.normalizedRefText;
        }
      }
    };

    for (const item of dated) {
      const date = item.examDate!;
      const pointUnit = bucket.unit ?? item.normalizedUnit ?? item.unit;

      // 1) 跨文档同日折叠（不同 documentId，1.5% 容差内，无方向冲突）
      const crossDocSameDay = trackers.find((t) =>
        t.point.date === date
        && !t.point.sourceDocIds.includes(item.documentId)
        && !hasDirectionConflict(t.point.abnormalFlag, item.abnormalFlag)
        && sameValueWithinTolerance(t.point, item)
      );
      if (crossDocSameDay) {
        mergeIntoTracker(crossDocSameDay, item);
        continue;
      }

      // 2) 同文档跨页同日去重（不同 pageNumber，精确同值，无方向冲突；同页复测保留独立点）
      const sameDocCrossPageSameDay = trackers.find((t) => {
        if (t.point.date !== date || !t.point.sourceDocIds.includes(item.documentId)) return false;
        const pages = t.sourcePagesByDoc.get(item.documentId);
        if (pages?.has(item.pageNumber)) return false;
        return !hasDirectionConflict(t.point.abnormalFlag, item.abnormalFlag)
          && exactSameResultForSameDoc(t.point, item, pointUnit);
      });
      if (sameDocCrossPageSameDay) {
        mergeIntoTracker(sameDocCrossPageSameDay, item);
        continue;
      }

      // 3) 同文档跨页“检查日 vs 报告日”去重（相差 1..14 天，精确同值，至少一方为摘要/缺单位缺参考或恰好落在报告日）
      const sameDocNearDate = trackers.find((t) => {
        if (!t.point.sourceDocIds.includes(item.documentId)) return false;
        const pages = t.sourcePagesByDoc.get(item.documentId);
        if (pages?.has(item.pageNumber)) return false;
        const diff = calendarDaysDiff(t.point.date, date);
        if (diff === null || diff < 1 || diff > 14) return false;
        if (t.point.numericValue === null || item.normalizedValue === null) return false;
        if (Math.abs(t.point.numericValue - item.normalizedValue) > 1e-6) return false;
        if (hasDirectionConflict(t.point.abnormalFlag, item.abnormalFlag)) return false;

        const targetIncomplete = isSummaryOrIncompletePoint({
          unit: t.point.unit,
          refLow: t.point.refLow,
          refHigh: t.point.refHigh,
          refText: t.point.refText,
          sourceRole: t.sourceRole
        });
        const itemIncomplete = isSummaryOrIncompletePoint({
          unit: item.normalizedUnit ?? item.unit,
          refLow: item.normalizedRefLow,
          refHigh: item.normalizedRefHigh,
          refText: item.normalizedRefText,
          sourceRole: item.sourceRole ?? null
        });
        const reportDate = item.docReportDate ?? t.docReportDate;
        const reportDayPair = Boolean(reportDate && (
          (t.point.date < date && date === reportDate)
          || (date < t.point.date && t.point.date === reportDate)
        ));
        return targetIncomplete || itemIncomplete || reportDayPair;
      });
      if (sameDocNearDate) {
        const earlierDate = date < sameDocNearDate.point.date ? date : sameDocNearDate.point.date;
        mergeIntoTracker(sameDocNearDate, item, earlierDate);
        continue;
      }

      trackers.push(toTracker(item, date));
    }

    trackers.sort((a, b) => a.point.date.localeCompare(b.point.date));
    const points: LabTrendPoint[] = trackers.map((t) => t.point);

    for (const item of undated) {
      points.push(toTracker(item, '未知日期').point);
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
