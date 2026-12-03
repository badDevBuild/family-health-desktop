import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { inferSpecimenGroup } from '@contracts';
import type { ModelClient } from '../ai/model-client.js';
import { redactPiiText } from '../assessment/assess-member.js';
import { normalizeUnit } from './concept-dictionary.js';
import type { LabTrendSeries } from './soft-normalize.js';

export const SEMANTIC_MERGE_VERSION = 'lab-semantic-merge-v1';

export type SpecimenGroup = ReturnType<typeof inferSpecimenGroup>;
export type SemanticMergeKind = 'synonym' | 'empty_unit' | 'equivalent_unit' | 'typo_unit';

export interface LabMergeCandidate {
  key: string;
  displayName: string;
  canonicalCode: string | null;
  specimenGroup: SpecimenGroup;
  unit: string | null;
  sampleValues: string[];
  sampleNumericValues: number[];
  refText: string | null;
  pointCount: number;
}

export interface ValidatedLabSemanticMergeRule {
  groupId: string;
  displayName: string;
  targetUnit: string | null;
  sourceKeys: string[];
  mergeKind: SemanticMergeKind;
  reason: string;
}

export interface StoredSemanticLabMergeCache {
  version: string;
  fingerprint: string;
  updatedAt: string;
  modelId: string;
  rules: ValidatedLabSemanticMergeRule[];
}

export interface RawSemanticMergeGroup {
  displayName: string;
  targetUnit?: string | null;
  sourceKeys: string[];
  mergeKind?: SemanticMergeKind;
  confidence?: 'high' | 'medium' | 'low';
  reason?: string;
}

const RawMergeGroupSchema = z.object({
  displayName: z.string().trim().min(1),
  targetUnit: z.preprocess((v) => (typeof v === 'string' && v.trim() ? v.trim() : null), z.string().nullable()).optional().default(null),
  sourceKeys: z.array(z.string().trim().min(1)).min(2),
  mergeKind: z.enum(['synonym', 'empty_unit', 'equivalent_unit', 'typo_unit']).catch('synonym').optional().default('synonym'),
  confidence: z.enum(['high', 'medium', 'low']).catch('low').optional().default('low'),
  reason: z.string().trim().optional().default('')
});

export const SemanticLabMergeResponseSchema = z.object({
  merges: z.array(RawMergeGroupSchema).default([])
});

const VALID_SPECIMENS = new Set<SpecimenGroup>(['blood', 'urine', 'stool', 'fluid', 'secretion']);

const EQUIVALENT_UNIT_GROUPS: ReadonlyArray<{ group: string; preferred: string; units: readonly string[] }> = [
  { group: 'mass_per_vol_ng_ml', preferred: 'ng/ml', units: ['ng/ml', 'ug/l'] },
  { group: 'enzyme_u_l', preferred: 'u/l', units: ['u/l', 'iu/l'] },
  { group: 'antibody_iu_ml', preferred: 'iu/ml', units: ['iu/ml', 'u/ml', 'kiu/l'] },
  { group: 'tsh_miu_l', preferred: 'miu/l', units: ['miu/l', 'uiu/ml', 'ulu/ml'] },
  { group: 'esr_mm_h', preferred: 'mm/h', units: ['mm/h', 'mm/1h'] },
  { group: 'rate_per_min', preferred: '次/分', units: ['次/分', '/min', 'bpm'] },
  { group: 'angle_deg', preferred: '°', units: ['°', '度'] },
  { group: 'hpf_count', preferred: '/hp', units: ['/hp', '个/hp', '/hpf', '个/hpf'] },
  { group: 'ul_count', preferred: '/ul', units: ['/ul', '个/ul', 'cells/ul'] }
];

const RATIO_UNIT_SET = new Set(['%', 'ratio', 'l/l']);
const TSH_TYPO_UNIT_SET = new Set(['miu/l', 'miu/ml', 'uiu/ml', 'ulu/ml']);

function extractSpecimenFromSeriesKey(seriesKey: string): SpecimenGroup {
  const seg = seriesKey.split('::')[1] as SpecimenGroup | undefined;
  return seg && VALID_SPECIMENS.has(seg) ? seg : 'blood';
}

function normalizeUnitToken(unit: string | null | undefined): string | null {
  if (!unit) return null;
  return normalizeUnit(unit);
}

function findUnitEquivalenceGroup(unit: string): { group: string; preferred: string } {
  const entry = EQUIVALENT_UNIT_GROUPS.find((item) => item.units.includes(unit));
  return entry ? { group: entry.group, preferred: entry.preferred } : { group: unit, preferred: unit };
}

function detectLaterality(candidate: LabMergeCandidate): 'left' | 'right' | 'none' {
  const text = `${candidate.displayName} ${candidate.key}`.normalize('NFKC');
  const hasLeft = /(?:左眼|左侧|[（(<\s]左[）)>\s]?|^左|(?<![a-z])os(?![a-z])|左(?=$|[视球柱轴白眼]))/i.test(text);
  const hasRight = /(?:右眼|右侧|[（(<\s]右[）)>\s]?|^右|(?<![a-z])od(?![a-z])|右(?=$|[视球柱轴白眼]))/i.test(text);
  if (hasLeft && hasRight) return 'none';
  if (hasLeft) return 'left';
  if (hasRight) return 'right';
  return 'none';
}

function extractAntibodyIsotypes(text: string): string[] {
  const matches = text.normalize('NFKC').toLowerCase().match(/(?<![a-z])ig[gmaed](?![a-z])/g) ?? [];
  return [...new Set(matches)].sort();
}

function isRatioOrPctCandidate(candidate: LabMergeCandidate): boolean {
  const u = normalizeUnitToken(candidate.unit);
  if (u && RATIO_UNIT_SET.has(u)) return true;
  if (!u && /(?:%|比率|比值|比例|百分比|\bratio\b)/i.test(candidate.displayName)) return true;
  return false;
}

function isAbsoluteCountOrConcCandidate(candidate: LabMergeCandidate): boolean {
  const u = normalizeUnitToken(candidate.unit);
  if (u && !RATIO_UNIT_SET.has(u)) return true;
  if (!u && /(?:绝对值|计数|浓度)/.test(candidate.displayName)) return true;
  return false;
}

function isTshCandidate(candidate: LabMergeCandidate): boolean {
  if (candidate.canonicalCode === 'thyroid-tsh') return true;
  const text = candidate.displayName.normalize('NFKC');
  if (/受体|抗体|trab/i.test(text)) return false;
  return /促甲状腺|\btsh\b/i.test(text);
}

function medianAbs(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v)).map((v) => Math.abs(v)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const mid = Math.floor(finite.length / 2);
  if (finite.length % 2 === 1) return finite[mid]!;
  return (finite[mid - 1]! + finite[mid]!) / 2;
}

function numericScaleCompatible(a: readonly number[], b: readonly number[], maxRatio = 8): boolean {
  const medA = medianAbs(a);
  const medB = medianAbs(b);
  if (medA === null || medB === null) return false;
  if (medA <= 1 && medB <= 1) return true;
  if (medA === 0 || medB === 0) return Math.max(medA, medB) <= 1;
  return Math.max(medA, medB) / Math.min(medA, medB) <= maxRatio;
}

function sanitizeMergeReason(raw: string | undefined): string {
  if (!raw) return '同类化验项目语义归并';
  const cleaned = raw
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/gi, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\(\s*\)|（\s*）/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || '同类化验项目语义归并';
}

function stableGroupId(sourceKeys: readonly string[]): string {
  const digest = createHash('sha256')
    .update([...sourceKeys].sort().join('\n'))
    .digest('hex')
    .slice(0, 12);
  return `m_${digest}`;
}

/** 基于基础趋势序列构造脱敏、去重、稳定排序的语义归并候选表 */
export function buildLabMergeCandidates(
  baseTrends: readonly LabTrendSeries[],
  knownNames: readonly string[] = []
): LabMergeCandidate[] {
  const redact = (txt: string) => redactPiiText(txt, knownNames);
  const candidates: LabMergeCandidate[] = [];

  for (const trend of baseTrends) {
    if (trend.points.length === 0) continue;
    const sampleValues: string[] = [];
    const sampleNumericValues: number[] = [];
    for (const pt of trend.points) {
      const cleanVal = redact(pt.valueText.trim());
      if (cleanVal && !sampleValues.includes(cleanVal) && sampleValues.length < 3) {
        sampleValues.push(cleanVal);
      }
      if (pt.numericValue !== null && Number.isFinite(pt.numericValue) && sampleNumericValues.length < 5) {
        sampleNumericValues.push(pt.numericValue);
      }
    }
    const rawRef = trend.refText ?? (
      trend.refLow !== null || trend.refHigh !== null
        ? `${trend.refLow ?? ''}~${trend.refHigh ?? ''}`
        : null
    );
    candidates.push({
      key: trend.seriesKey,
      displayName: redact(trend.displayName),
      canonicalCode: trend.canonicalCode,
      specimenGroup: extractSpecimenFromSeriesKey(trend.seriesKey),
      unit: trend.unit ? redact(trend.unit) : null,
      sampleValues,
      sampleNumericValues,
      refText: rawRef ? redact(rawRef) : null,
      pointCount: trend.points.length
    });
  }

  candidates.sort((a, b) => a.key.localeCompare(b.key));
  return candidates;
}

/** 生成用于跳过重复大模型调用的候选指纹 */
export function computeLabMergeFingerprint(candidates: readonly LabMergeCandidate[]): string {
  const payload = candidates.map((c) => [
    c.key,
    c.canonicalCode ?? '',
    c.specimenGroup,
    c.unit ?? '',
    c.refText ?? '',
    c.sampleValues.join('|')
  ]);
  return createHash('sha256')
    .update(`${SEMANTIC_MERGE_VERSION}|${JSON.stringify(payload)}`)
    .digest('hex');
}

/** 快速判断该成员是否存在潜在可归并指标，简单成员直接 0 调用跳过 */
export function hasPotentialSemanticMergeCandidates(candidates: readonly LabMergeCandidate[]): boolean {
  if (candidates.length < 2) return false;
  const canonCounts = new Map<string, number>();
  const specimenCounts = new Map<SpecimenGroup, number>();
  const unmappedSpecimens = new Set<SpecimenGroup>();

  for (const c of candidates) {
    specimenCounts.set(c.specimenGroup, (specimenCounts.get(c.specimenGroup) ?? 0) + 1);
    if (c.canonicalCode) {
      canonCounts.set(c.canonicalCode, (canonCounts.get(c.canonicalCode) ?? 0) + 1);
    } else {
      unmappedSpecimens.add(c.specimenGroup);
    }
  }

  for (const cnt of canonCounts.values()) {
    if (cnt >= 2) return true;
  }
  for (const sg of unmappedSpecimens) {
    if ((specimenCounts.get(sg) ?? 0) >= 2) return true;
  }
  return false;
}

/** 对大模型返回的语义合并建议执行 6 条硬编码临床安全红线校验 */
export function validateSemanticLabMerges(
  rawMerges: readonly RawSemanticMergeGroup[],
  candidates: readonly LabMergeCandidate[]
): ValidatedLabSemanticMergeRule[] {
  const candidateMap = new Map(candidates.map((c) => [c.key, c]));
  const claimedKeys = new Set<string>();
  const validated: ValidatedLabSemanticMergeRule[] = [];

  for (const raw of rawMerges) {
    // 红线 1：仅采纳高置信度、无冲突且去重后至少 2 条真实存在候选的规则
    if (raw.confidence !== 'high') continue;
    const displayName = raw.displayName?.trim();
    if (!displayName) continue;

    const uniqueKeys = [...new Set(raw.sourceKeys.map((k) => k.trim()).filter(Boolean))];
    if (uniqueKeys.length < 2) continue;
    if (uniqueKeys.some((k) => !candidateMap.has(k) || claimedKeys.has(k))) continue;

    const items = uniqueKeys.map((k) => candidateMap.get(k)!);

    // 红线 2：标本大类严格一致（血/尿/便/体液/分泌物绝不跨标本合并）
    const specimenGroups = new Set(items.map((i) => i.specimenGroup));
    if (specimenGroups.size !== 1) continue;

    // 红线 3：左右侧严格隔离（左眼/OS 与 右眼/OD 绝不合并）
    const lateralitySet = new Set(items.map(detectLaterality).filter((side) => side !== 'none'));
    if (lateralitySet.size > 1) continue;

    // 红线 4：亚型、抗体类别、不同标准码与比值/绝对值隔离
    const distinctCanonical = new Set(items.map((i) => i.canonicalCode).filter((c): c is string => Boolean(c)));
    if (distinctCanonical.size > 1) continue;

    const isotypes = new Set(items.flatMap((i) => extractAntibodyIsotypes(i.displayName)));
    if (isotypes.size > 1) continue;

    const hasRatioOrPct = items.some(isRatioOrPctCandidate);
    const hasAbsoluteConc = items.some(isAbsoluteCountOrConcCandidate);
    if (hasRatioOrPct && hasAbsoluteConc) continue;

    // 按单位分布执行红线 5 与红线 6
    const unitByItem = items.map((item) => normalizeUnitToken(item.unit));
    const nonEmptyUnits = [...new Set(unitByItem.filter((u): u is string => Boolean(u)))];

    let resolvedTargetUnit: string | null = nonEmptyUnits[0] ?? null;
    let resolvedMergeKind: SemanticMergeKind = raw.mergeKind ?? 'synonym';

    if (nonEmptyUnits.length === 1) {
      const targetUnit = nonEmptyUnits[0]!;
      resolvedTargetUnit = targetUnit;
      const withUnit = items.filter((_, idx) => Boolean(unitByItem[idx]));
      const withoutUnit = items.filter((_, idx) => !unitByItem[idx]);

      // 红线 5：空单位吸附安全校验
      if (withoutUnit.length > 0) {
        const withUnitHasNum = withUnit.some((i) => i.sampleNumericValues.length > 0);
        const withoutUnitOnlyQual = withoutUnit.some((i) => i.sampleNumericValues.length === 0);
        if (withUnitHasNum && withoutUnitOnlyQual) continue;

        const withNums = withUnit.flatMap((i) => i.sampleNumericValues);
        const withoutNums = withoutUnit.flatMap((i) => i.sampleNumericValues);
        if (withNums.length > 0 && withoutNums.length > 0 && !numericScaleCompatible(withNums, withoutNums, 8)) {
          continue;
        }
        if (resolvedMergeKind === 'synonym') resolvedMergeKind = 'empty_unit';
      }
    } else if (nonEmptyUnits.length >= 2) {
      // 红线 6：多单位仅放行 1:1 等价白名单或明确的 TSH 印错对（并做数值量级守卫）
      const eqGroups = nonEmptyUnits.map((u) => findUnitEquivalenceGroup(u));
      const uniqueEqGroupIds = new Set(eqGroups.map((g) => g.group));
      if (uniqueEqGroupIds.size === 1) {
        resolvedTargetUnit = eqGroups[0]!.preferred;
        if (resolvedMergeKind === 'synonym') resolvedMergeKind = 'equivalent_unit';
      } else if (
        nonEmptyUnits.every((u) => TSH_TYPO_UNIT_SET.has(u))
        && items.every(isTshCandidate)
      ) {
        const allNums = items.flatMap((i) => i.sampleNumericValues);
        const inTshRange = allNums.length > 0 && allNums.every((v) => v >= 0.05 && v <= 100);
        const byUnitNums = nonEmptyUnits.map((u) =>
          items.filter((_, idx) => unitByItem[idx] === u).flatMap((i) => i.sampleNumericValues)
        );
        const scalesMatch = byUnitNums.every((nums, i) =>
          i === 0 || nums.length === 0 || byUnitNums[0]!.length === 0 || numericScaleCompatible(byUnitNums[0]!, nums, 8)
        );
        if (!inTshRange || !scalesMatch) continue;
        resolvedTargetUnit = 'miu/l';
        resolvedMergeKind = 'typo_unit';
      } else {
        continue;
      }

      // 若多单位组内同时混有无单位项，也要满足红线 5
      const withoutUnit = items.filter((_, idx) => !unitByItem[idx]);
      if (withoutUnit.length > 0) {
        const withNums = items.filter((_, idx) => Boolean(unitByItem[idx])).flatMap((i) => i.sampleNumericValues);
        const withoutNums = withoutUnit.flatMap((i) => i.sampleNumericValues);
        if (withNums.length > 0 && withoutUnit.some((i) => i.sampleNumericValues.length === 0)) continue;
        if (withNums.length > 0 && withoutNums.length > 0 && !numericScaleCompatible(withNums, withoutNums, 8)) continue;
      }
    }

    const sortedKeys = [...uniqueKeys].sort();
    for (const k of sortedKeys) claimedKeys.add(k);

    validated.push({
      groupId: stableGroupId(sortedKeys),
      displayName,
      targetUnit: resolvedTargetUnit,
      sourceKeys: sortedKeys,
      mergeKind: resolvedMergeKind,
      reason: sanitizeMergeReason(raw.reason)
    });
  }

  return validated;
}

const SEMANTIC_MERGE_SYSTEM_PROMPT = `你是家庭健康体检指标标准化审核助手。你将收到同一成员名下各报告去重后的“化验/体征指标清单”（不含任何个人隐私信息）。你的任务是找出因医院命名差异、空格/括号差异、缺失单位或已知 1:1 等价单位导致的“同一指标重复拆卡”，输出高置信度的合并组。

严格原则（安全第一，存疑宁可不并）：
1. 只合并医学上 100% 确定为同一检查项目、且在同一临床标本下的序列，confidence 填 "high"。有一丁点不确定就不要合并。
2. 禁止跨越下列边界合并：
   - 不同标本：血、尿、便、分泌物、积液绝不合并。
   - 不同亚型或项目：如 胃泌素17(pmol/L) 与 总胃泌素(pg/mL)、胃蛋白酶原I 与 II、总胆红素 与 直接胆红素、游离PSA 与 总PSA、常规CRP 与 超敏CRP。
   - 不同抗体类别：如 IgG 与 IgM、IgA。
   - 左右侧：左眼/OS 与 右眼/OD 绝不合并。
   - 比值/% 与 绝对浓度/计数：绝不合并。
   - 不同量纲单位：如 甲功 T4 的 ng/ml 与 nmol/l、25-OH-VitD 的 ng/ml 与 nmol/l 等需要不同换算倍率的单位不要强行合并。
   - 定性文本与数值单位：如“未见异常(无单位)”不要并入带单位的数值序列。
3. 允许合并的典型场景：
   - 仅空格、符号、括号说明、血清前缀、测定后缀差异，如 “载脂蛋白 E” + “血清载脂蛋白 E” + “载脂蛋白E”，或 “葡萄糖” + “葡萄糖 (Glu)”。
   - 同指标同数量级下“无单位”合并到“有明确单位”的一组，如 2026 拍照单缺少单位的“尿酸”并入“尿酸 (umol/l)”。
   - 严格 1:1 等价单位：ng/ml 与 ug/l、IU/mL 与 U/mL 与 kIU/L、uIU/mL 与 mIU/L、U/L 与 IU/L、mm/h 与 mm/1h。
   - 机构明显印错但参考区间明确为同一量纲的 TSH（如 mIU/ml 数值 5.96 参考 0.35-5.10，实际等价于 mIU/L）。
4. sourceKeys 必须原样逐字复制输入列表中的 key 字段，不可自行改写。
5. 直接依据临床医学常识快速判断并输出纯 JSON，不要联网搜索，不要在 reason 中附带 URL、Markdown 链接或文献引用。

只输出合法 JSON 对象：
{
  "merges": [
    {
      "displayName": "推荐的标准中文展示名",
      "targetUnit": "统一后单位或null",
      "sourceKeys": ["原样key1", "原样key2"],
      "mergeKind": "synonym | empty_unit | equivalent_unit | typo_unit",
      "confidence": "high",
      "reason": "简短中文合并依据"
    }
  ]
}`;

/** 调用模型对去重后的指标签名清单做语义归并，并经由 6 条安全红线校验过滤 */
export async function resolveSemanticLabMerges(params: {
  candidates: readonly LabMergeCandidate[];
  client: ModelClient;
  modelOverride?: string;
  signal?: AbortSignal;
}): Promise<{ cache: StoredSemanticLabMergeCache; callsMade: number }> {
  const fingerprint = computeLabMergeFingerprint(params.candidates);
  const compactList = params.candidates.map((c) => ({
    key: c.key,
    name: c.displayName,
    specimen: c.specimenGroup,
    unit: c.unit,
    samples: c.sampleValues,
    ref: c.refText
  }));

  const compactLines = compactList.map((item) => JSON.stringify(item)).join('\n');
  const userPrompt = `请审查以下共 ${compactList.length} 条去重化验指标签名（每行一条 JSON），识别确定属于同一指标的重复项并输出合并规则：\n${compactLines}`;

  const res = await params.client.generateStructured({
    purpose: 'normalize',
    systemPrompt: SEMANTIC_MERGE_SYSTEM_PROMPT,
    userPrompt,
    schema: SemanticLabMergeResponseSchema,
    ...(params.modelOverride ? { modelOverride: params.modelOverride } : {}),
    temperature: 0,
    ...(params.signal ? { signal: params.signal } : {})
  });

  const validatedRules = validateSemanticLabMerges(res.data.merges, params.candidates);
  return {
    cache: {
      version: SEMANTIC_MERGE_VERSION,
      fingerprint,
      updatedAt: new Date().toISOString(),
      modelId: res.modelId,
      rules: validatedRules
    },
    callsMade: res.httpCallsMade
  };
}
