import { z } from 'zod';

/** V4 统一文档类型（9 值） */
export const DOC_TYPES = [
  'checkup',
  'lab',
  'imaging',
  'pathology',
  'discharge',
  'outpatient',
  'prescription',
  'vaccination',
  'other'
] as const;
export type DocType = (typeof DOC_TYPES)[number];

/** V4 统一临床叙事类型（9 值） */
export const CLINICAL_FINDING_KINDS = [
  'imaging',
  'pathology',
  'discharge_summary',
  'outpatient_note',
  'checkup_summary',
  'ecg_or_function',
  'medication_record',
  'procedure_or_vaccine',
  'other'
] as const;
export type ClinicalFindingKind = (typeof CLINICAL_FINDING_KINDS)[number];

/** V4 统一检验异常标志（7 值） */
export const ABNORMAL_FLAGS = [
  'normal',
  'high',
  'low',
  'positive',
  'negative',
  'abnormal',
  'unknown'
] as const;
export type AbnormalFlag = (typeof ABNORMAL_FLAGS)[number];

/** V4 统一叙事严重度提示（4 值） */
export const SEVERITY_HINTS = ['normal', 'attention', 'urgent', 'unknown'] as const;
export type SeverityHint = (typeof SEVERITY_HINTS)[number];

/** V4 统一文档状态（8 态） */
export const DOCUMENT_STATUSES = [
  'unassigned',
  'queued',
  'extracting',
  'needs_member',
  'ready',
  'ready_with_attention',
  'failed',
  'non_medical'
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

/** V4 统一任务状态（7 态） */
export const JOB_STATUSES = [
  'queued',
  'running',
  'retry_wait',
  'waiting_auth',
  'succeeded',
  'failed',
  'cancelled'
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** V4 统一综合复核状态（4 值） */
export const REVIEW_STATUSES = [
  'verified_passed',
  'verified_revised',
  'unverified_fallback',
  'legacy_imported'
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const COMPARATORS = ['eq', 'lt', 'lte', 'gt', 'gte'] as const;
export type ValueComparator = (typeof COMPARATORS)[number];

/** 12 身体系统标准 ID（与 health-core bodySystemRegistry 对齐）+ 'other' 兜底 */
export const V4_BODY_SYSTEM_IDS = [
  'cardiovascular',
  'endocrine_metabolic',
  'hepatobiliary',
  'renal_urinary',
  'digestive',
  'respiratory',
  'hematology_immune',
  'musculoskeletal',
  'neurological',
  'sensory_oral',
  'reproductive',
  'dermatological',
  'other'
] as const;
export type V4BodySystemId = (typeof V4_BODY_SYSTEM_IDS)[number];

const SYSTEM_ID_SET = new Set<string>(V4_BODY_SYSTEM_IDS);
const SYSTEM_ALIASES: Record<string, V4BodySystemId> = {
  heart: 'cardiovascular',
  cardiac: 'cardiovascular',
  vascular: 'cardiovascular',
  metabolism: 'endocrine_metabolic',
  metabolic: 'endocrine_metabolic',
  endocrine: 'endocrine_metabolic',
  thyroid: 'endocrine_metabolic',
  liver: 'hepatobiliary',
  hepatic: 'hepatobiliary',
  kidney: 'renal_urinary',
  renal: 'renal_urinary',
  urinary: 'renal_urinary',
  stomach: 'digestive',
  gi: 'digestive',
  gastro: 'digestive',
  lung: 'respiratory',
  pulmonary: 'respiratory',
  blood: 'hematology_immune',
  hematology: 'hematology_immune',
  immune: 'hematology_immune',
  bone: 'musculoskeletal',
  ortho: 'musculoskeletal',
  brain: 'neurological',
  neuro: 'neurological',
  eye: 'sensory_oral',
  ent: 'sensory_oral',
  oral: 'sensory_oral',
  skin: 'dermatological'
};

export function normalizeBodySystemId(raw: unknown): V4BodySystemId {
  if (typeof raw !== 'string') return 'other';
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SYSTEM_ID_SET.has(cleaned)) return cleaned as V4BodySystemId;
  return SYSTEM_ALIASES[cleaned] ?? 'other';
}

// ── 宽容预处理 Schema 助手（容忍 LLM 省略字段、数字字符串、混合类型） ──

const nullishString = z.preprocess((val) => {
  if (val === undefined || val === null) return null;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}, z.string().nullable());

const requiredText = z.preprocess((val) => {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'string') return val.trim();
  return '';
}, z.string().min(1));

const nullishFiniteNumber = z.preprocess((val) => {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '');
    if (!cleaned || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}, z.number().finite().nullable());

const positivePageInt = z.preprocess((val) => {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const n = Math.trunc(val);
    return n >= 1 ? n : 1;
  }
  if (typeof val === 'string') {
    const n = Number.parseInt(val.trim(), 10);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }
  return 1;
}, z.number().int().min(1));

const optionalBoolean = z.preprocess((val) => Boolean(val), z.boolean());

const comparatorSchema = z.preprocess((val) => {
  if (typeof val !== 'string') return null;
  const norm = val.trim().toLowerCase();
  const map: Record<string, ValueComparator> = {
    eq: 'eq',
    '=': 'eq',
    '==': 'eq',
    lt: 'lt',
    '<': 'lt',
    '＜': 'lt',
    lte: 'lte',
    '<=': 'lte',
    '≤': 'lte',
    gt: 'gt',
    '>': 'gt',
    '＞': 'gt',
    gte: 'gte',
    '>=': 'gte',
    '≥': 'gte'
  };
  return map[norm] ?? null;
}, z.enum(COMPARATORS).nullable().catch(null));

const safeKeyMetricsSchema = z.preprocess((val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || v === null || v === undefined) continue;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed) out[key] = trimmed;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v);
    }
  }
  return out;
}, z.record(z.string(), z.string()));

const safeStringArray = z.preprocess((val) => {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
}, z.array(z.string()));

const sourceRoleSchema = z.preprocess((val) => {
  if (typeof val !== 'string') return null;
  const norm = val.trim().toLowerCase();
  if (norm === 'detail' || norm === 'summary' || norm === 'comparison') return norm;
  return null;
}, z.enum(['detail', 'summary', 'comparison']).nullable().catch(null));

/** 单条结构化检验指标输出 */
export const ExtractedLabResultSchema = z.object({
  rawName: requiredText,
  valueText: requiredText,
  numericValue: nullishFiniteNumber,
  comparator: comparatorSchema,
  unit: nullishString,
  refLow: nullishFiniteNumber,
  refHigh: nullishFiniteNumber,
  refText: nullishString,
  abnormalFlag: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(ABNORMAL_FLAGS).catch('unknown')),
  examDate: nullishString,
  specimen: nullishString,
  method: nullishString,
  sourceRole: sourceRoleSchema.optional(),
  pageNumber: positivePageInt,
  regionHint: nullishString,
  needsAttention: optionalBoolean,
  attentionReason: nullishString
});
export type ExtractedLabResult = z.infer<typeof ExtractedLabResultSchema>;

/** 饮食与日常生活指南五大领域（与 LIFESTYLE-GUIDE-DESIGN.md 对齐） */
export const LIFESTYLE_DOMAINS = [
  'diet',
  'exercise',
  'sleep',
  'daily_habits',
  'supplements'
] as const;
export type LifestyleDomain = (typeof LIFESTYLE_DOMAINS)[number];

/** 单条临床叙事/非化验报告发现输出 */
const ExtractedClinicalFindingRawSchema = z.object({
  kind: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(CLINICAL_FINDING_KINDS).catch('other')),
  title: requiredText,
  department: nullishString,
  bodyPart: nullishString,
  examDate: nullishString,
  startPage: positivePageInt,
  endPage: z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val === 'number' && Number.isFinite(val)) {
      const n = Math.trunc(val);
      return n >= 1 ? n : null;
    }
    if (typeof val === 'string') {
      const n = Number.parseInt(val.trim(), 10);
      return Number.isFinite(n) && n >= 1 ? n : null;
    }
    return null;
  }, z.number().int().min(1).nullable()),
  findings: requiredText,
  impression: nullishString,
  recommendations: nullishString,
  keyMetrics: safeKeyMetricsSchema,
  severityHint: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(SEVERITY_HINTS).catch('unknown')),
  needsAttention: optionalBoolean,
  attentionReason: nullishString
});

export const ExtractedClinicalFindingSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const findingsText = typeof obj.findings === 'string' ? obj.findings.trim() : '';
  if (findingsText) return raw;
  const impressionText = typeof obj.impression === 'string' ? obj.impression.trim() : '';
  const recText = typeof obj.recommendations === 'string' ? obj.recommendations.trim() : '';
  const fallback = impressionText || recText;
  if (!fallback) return raw;
  return {
    ...obj,
    findings: fallback
  };
}, ExtractedClinicalFindingRawSchema);
export type ExtractedClinicalFinding = z.infer<typeof ExtractedClinicalFindingSchema>;

/** 文档级元数据 */
export const DocumentMetaSchema = z.object({
  docType: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(DOC_TYPES).catch('other')),
  title: nullishString,
  organization: nullishString,
  department: nullishString,
  examDate: nullishString,
  reportDate: nullishString,
  patientName: nullishString,
  patientGender: nullishString,
  patientAge: nullishString
});
export type DocumentMeta = z.infer<typeof DocumentMetaSchema>;

const DEFAULT_DOCUMENT_META: DocumentMeta = {
  docType: 'other',
  title: null,
  organization: null,
  department: null,
  examDate: null,
  reportDate: null,
  patientName: null,
  patientGender: null,
  patientAge: null
};

const UNPERFORMED_PLACEHOLDER_RE = /^(?:未检|未检查|未查|弃检|不检|未做|暂未检查|无结果|无数据|暂无|暂无数据|待查|略|-|—|--|\/|null|none|n\/a)$/i;
const UNPERFORMED_LAB_VALUE_RE = /^(?:未检|未检查|未查|弃检|不检|未做|暂未检查)$/i;

/** 判断提取字段是否仅为空白或“未检/弃检/无数据”等无实质医疗内容的占位词 */
export function isUnperformedPlaceholderText(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  return trimmed.length === 0 || UNPERFORMED_PLACEHOLDER_RE.test(trimmed);
}

/** 判断临床条目是否包含实质内容（所见、印象、建议或关键指标任一非空且非占位，且所见不能仅重复标题） */
export function hasSubstantiveClinicalContent(item: {
  title: string;
  findings: string;
  impression: string | null;
  recommendations: string | null;
  keyMetrics: Record<string, string>;
}): boolean {
  if (!isUnperformedPlaceholderText(item.impression)) return true;
  if (!isUnperformedPlaceholderText(item.recommendations)) return true;
  if (Object.values(item.keyMetrics).some((v) => !isUnperformedPlaceholderText(v))) return true;
  const cleanFindings = item.findings.trim();
  const cleanTitle = item.title.trim();
  return !isUnperformedPlaceholderText(cleanFindings) && cleanFindings !== cleanTitle;
}

/** 逐条容错解析：单条畸形时尽量降级为带 needsAttention 占位，不拖死整批其余条目；明确未检项直接跳过 */
function parseLabResultsTolerant(raw: unknown): ExtractedLabResult[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtractedLabResult[] = [];
  for (const item of raw) {
    const parsed = ExtractedLabResultSchema.safeParse(item);
    if (parsed.success) {
      if (UNPERFORMED_LAB_VALUE_RE.test(parsed.data.valueText.trim())) continue;
      out.push(parsed.data);
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const rawName = typeof obj.rawName === 'string' ? obj.rawName.trim() : '';
      const rawVal = typeof obj.valueText === 'string' ? obj.valueText.trim() : '';
      if (rawVal && UNPERFORMED_LAB_VALUE_RE.test(rawVal)) continue;
      if (rawName) {
        const pageNum = typeof obj.pageNumber === 'number' && Number.isFinite(obj.pageNumber) && obj.pageNumber >= 1
          ? Math.trunc(obj.pageNumber)
          : 1;
        out.push({
          rawName,
          valueText: rawVal || '待核对',
          numericValue: null,
          comparator: null,
          unit: null,
          refLow: null,
          refHigh: null,
          refText: null,
          abnormalFlag: 'unknown',
          examDate: null,
          specimen: null,
          method: null,
          pageNumber: pageNum,
          regionHint: typeof obj.regionHint === 'string' ? obj.regionHint.trim() || null : null,
          needsAttention: true,
          attentionReason: '该条目结构不完整，请对照原图核对'
        });
      }
    }
  }
  return out;
}

function parseClinicalFindingsTolerant(raw: unknown): ExtractedClinicalFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtractedClinicalFinding[] = [];
  for (const item of raw) {
    const parsed = ExtractedClinicalFindingSchema.safeParse(item);
    if (parsed.success) {
      if (!hasSubstantiveClinicalContent(parsed.data)) continue;
      out.push(parsed.data);
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      const findings = typeof obj.findings === 'string' ? obj.findings.trim() : '';
      const impression = typeof obj.impression === 'string' && obj.impression.trim() ? obj.impression.trim() : null;
      const recommendations = typeof obj.recommendations === 'string' && obj.recommendations.trim() ? obj.recommendations.trim() : null;
      const department = typeof obj.department === 'string' && obj.department.trim() ? obj.department.trim() : null;
      const bodyPart = typeof obj.bodyPart === 'string' && obj.bodyPart.trim() ? obj.bodyPart.trim() : null;
      const examDate = typeof obj.examDate === 'string' && obj.examDate.trim() ? obj.examDate.trim() : null;
      const startPage = positivePageInt.safeParse(obj.startPage);
      const kindParsed = z.enum(CLINICAL_FINDING_KINDS).safeParse(typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : obj.kind);
      const sevParsed = z.enum(SEVERITY_HINTS).safeParse(typeof obj.severityHint === 'string' ? obj.severityHint.trim().toLowerCase() : obj.severityHint);
      const keyMetricsParsed = safeKeyMetricsSchema.safeParse(obj.keyMetrics);
      const keyMetrics = keyMetricsParsed.success ? keyMetricsParsed.data : {};
      const resolvedFindings = findings || impression || recommendations || '';

      if (!hasSubstantiveClinicalContent({
        title: title || '临床记录',
        findings: resolvedFindings,
        impression,
        recommendations,
        keyMetrics
      })) {
        continue;
      }

      out.push({
        kind: kindParsed.success ? kindParsed.data : 'other',
        title: title || '临床记录（待核对）',
        department,
        bodyPart,
        examDate,
        startPage: startPage.success ? startPage.data : 1,
        endPage: null,
        findings: resolvedFindings,
        impression,
        recommendations,
        keyMetrics,
        severityHint: sevParsed.success ? sevParsed.data : 'unknown',
        needsAttention: true,
        attentionReason: '该临床条目结构不完整，请对照原图核对'
      });
    }
  }
  return out;
}

/** 页组级提取统一输出（Step 1：同时支持化验指标与临床叙事） */
export const ChunkExtractionOutputSchema = z.object({
  isMedicalDocument: z.preprocess((val) => (val === undefined || val === null ? true : Boolean(val)), z.boolean()),
  nonMedicalReason: nullishString,
  documentMeta: z.preprocess(
    (val) => (val && typeof val === 'object' && !Array.isArray(val) ? val : DEFAULT_DOCUMENT_META),
    DocumentMetaSchema
  ),
  labResults: z.preprocess(parseLabResultsTolerant, z.array(ExtractedLabResultSchema)),
  clinicalFindings: z.preprocess(parseClinicalFindingsTolerant, z.array(ExtractedClinicalFindingSchema))
});
export type ChunkExtractionOutput = z.infer<typeof ChunkExtractionOutputSchema>;

/** 成员综合解读输出（Step A：对齐前端展现与四级叙事） */
export const MemberSystemAssessmentSchema = z.object({
  systemId: z.preprocess(normalizeBodySystemId, z.enum(V4_BODY_SYSTEM_IDS)),
  status: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['normal', 'attention', 'urgent', 'no_data']).catch('attention')),
  headline: requiredText,
  summary: requiredText,
  keyFacts: safeStringArray,
  advice: nullishString.optional(),
  sourceRefs: safeStringArray
});
export type MemberSystemAssessment = z.infer<typeof MemberSystemAssessmentSchema>;

export const MemberCrossSystemInsightSchema = z.object({
  id: requiredText,
  title: requiredText,
  summary: requiredText,
  relatedSystems: z.preprocess(
    (val) => (Array.isArray(val) ? [...new Set(val.map(normalizeBodySystemId))] : []),
    z.array(z.enum(V4_BODY_SYSTEM_IDS))
  ),
  sourceRefs: safeStringArray
});
export type MemberCrossSystemInsight = z.infer<typeof MemberCrossSystemInsightSchema>;

export const MemberActionItemV4Schema = z.object({
  id: requiredText,
  domain: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['review', 'lifestyle', 'watch']).catch('watch')),
  isTopPriority: optionalBoolean,
  title: requiredText,
  firstStep: requiredText,
  timing: requiredText,
  department: nullishString.optional(),
  caution: nullishString.optional(),
  sourceRefs: safeStringArray
});
export type MemberActionItemV4 = z.infer<typeof MemberActionItemV4Schema>;

export const LifestyleGuideItemV4Schema = z.object({
  id: requiredText,
  domain: z.preprocess((v) => {
    if (typeof v !== 'string') return 'daily_habits';
    const norm = v.trim().toLowerCase();
    if (norm === 'activity') return 'exercise';
    if (norm === 'daily_routine' || norm === 'habits') return 'daily_habits';
    return norm;
  }, z.enum(LIFESTYLE_DOMAINS).catch('daily_habits')),
  title: requiredText,
  recommendation: requiredText,
  why: nullishString.optional(),
  caution: nullishString.optional(),
  sourceRefs: safeStringArray
});
export type LifestyleGuideItemV4 = z.infer<typeof LifestyleGuideItemV4Schema>;

export const LifestyleGuideV4Schema = z.object({
  summary: nullishString.optional(),
  topPriorities: safeStringArray,
  items: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(LifestyleGuideItemV4Schema))
});
export type LifestyleGuideV4 = z.infer<typeof LifestyleGuideV4Schema>;

export const MemberAssessmentDraftV4Schema = z.object({
  overview: z.object({
    headline: requiredText,
    summary: requiredText,
    limitations: safeStringArray
  }),
  systems: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(MemberSystemAssessmentSchema)),
  crossSystemInsights: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(MemberCrossSystemInsightSchema)),
  actions: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(MemberActionItemV4Schema)),
  lifestyleGuide: z.preprocess((v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null), LifestyleGuideV4Schema.nullable()).optional()
});
export type MemberAssessmentDraftV4 = z.infer<typeof MemberAssessmentDraftV4Schema>;

/** 独立轻复核回包（Step B：<1KB，不回吐整份草稿） */
export const AssessmentReviewIssueSchema = z.object({
  targetId: nullishString.optional(),
  severity: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['safety', 'factual']).catch('factual')),
  issue: requiredText,
  fixHint: requiredText
});
export type AssessmentReviewIssue = z.infer<typeof AssessmentReviewIssueSchema>;

export const AssessmentReviewVerdictV4Schema = z.object({
  approved: optionalBoolean,
  criticalIssues: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(AssessmentReviewIssueSchema)),
  removeIds: safeStringArray
});
export type AssessmentReviewVerdictV4 = z.infer<typeof AssessmentReviewVerdictV4Schema>;

/** 使用栈配对扫描全部平衡顶层 JSON 对象（正确跳过字符串字面量内的花括号） */
function extractBalancedJsonCandidates(text: string): string[] {
  const results: string[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

/** 从模型可能夹带思考标签、Markdown 围栏或前后说明文本的响应中提取并校验 JSON */
export function parseStructuredJson<T>(rawText: string, schema: z.ZodType<T>): T {
  const withoutThink = rawText.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  const candidates: string[] = [];

  if (withoutThink) candidates.push(withoutThink);

  for (const match of withoutThink.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1]?.trim();
    if (inner) candidates.push(inner);
  }

  for (const balanced of extractBalancedJsonCandidates(withoutThink)) {
    candidates.push(balanced);
  }

  let lastError: unknown;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === 'object') {
        return schema.parse(parsed[0]);
      }
      return schema.parse(parsed);
    } catch (error) {
      lastError = error;
    }
  }
  const reason = lastError instanceof Error ? lastError.message : '无法解析结构化 JSON';
  throw new Error(`STRUCTURED_JSON_PARSE_FAILED: ${reason}`);
}
