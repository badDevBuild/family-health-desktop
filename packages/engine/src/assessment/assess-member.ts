import type { BodySystemId } from '@contracts';
import {
  AssessmentReviewVerdictV4Schema,
  MemberAssessmentDraftV4Schema,
  type DocType,
  type MemberAssessmentDraftV4,
  type ReviewStatus
} from '../contracts.js';
import { ModelError, type ModelClient, type ModelErrorCode } from '../ai/model-client.js';
import type { LabTrendSeries, NormalizedClinicalFinding, NormalizedLabResult } from '../normalize/soft-normalize.js';
import { ASSESSMENT_SYSTEM_PROMPT, REVIEW_SYSTEM_PROMPT } from './prompts.js';
import { applySafetyGuard } from './safety-guard.js';

export interface MemberSourceDocumentInput {
  documentId: string;
  docType: DocType;
  title: string | null;
  examDate: string | null;
  pageCount: number;
  labResults: readonly NormalizedLabResult[];
  clinicalFindings: readonly NormalizedClinicalFinding[];
}

export interface MemberNoteInput {
  noteId: string;
  kind: string;
  effectiveDate: string | null;
  text: string;
}

export interface MemberAssessmentProfile {
  relation: string;
  birthYear: number | null;
  genderContext: string | null;
  familyContextNote?: string;
}

export interface MemberAnalysisInputV4 {
  analysisDate: string;
  member: MemberAssessmentProfile;
  sources: Array<{
    ref: string;
    documentId: string;
    date: string | null;
    kind: DocType;
    title: string;
    pageCount: number;
  }>;
  labTrends: Array<{
    name: string;
    systemHint?: BodySystemId;
    unit: string | null;
    referenceRange: string | null;
    seriesLine: string;
    hasAbnormal: boolean;
    statusLabel: '含异常' | '待核对' | '正常' | '状态未知';
  }>;
  normalLabSummaries: string[];
  clinicalFindings: Array<{
    ref: string;
    date: string | null;
    kind: string;
    bodyPart: string | null;
    systemHint?: BodySystemId;
    title: string;
    content: string;
  }>;
  memberNotes: Array<{
    ref: string;
    kind: string;
    effectiveDate: string | null;
    text: string;
  }>;
  scopeNotes: string[];
  docRefMap: Map<string, string>;
  docPageCounts: Map<string, number>;
  noteRefMap: Map<string, string>;
}

export interface PublishedAssessmentSnapshotV4 {
  version: number;
  publishedAt: string;
  reviewStatus: ReviewStatus;
  draft: MemberAssessmentDraftV4;
  callsMade: number;
  safetyRemovedCount: number;
  reviewOversizeWarning?: boolean;
}

export type AssessmentRunResult =
  | {
    status: 'published';
    snapshot: PublishedAssessmentSnapshotV4;
    previousRetained: boolean;
  }
  | {
    status: 'failed';
    errorCode: ModelErrorCode | 'ASSESSMENT_FAILED' | 'ABORTED' | 'REVIEW_REJECTED';
    retryable: boolean;
    errorMessage: string;
    callsMade: number;
    retainedPublishedSnapshot: PublishedAssessmentSnapshotV4 | null;
  };

/** 核心慢病/基线追踪指标，即使当前在参考范围内也绝不折叠 */
const CORE_TRACKED_CONCEPT_IDS = new Set([
  'vital-systolic-bp',
  'vital-diastolic-bp',
  'vital-bmi',
  'metabolic-fasting-glucose',
  'metabolic-hba1c',
  'loinc-like-total-cholesterol',
  'loinc-like-ldl-c',
  'loinc-like-hdl-c',
  'loinc-like-triglyceride',
  'liver-alt',
  'liver-ast',
  'liver-ggt',
  'liver-tbil',
  'renal-creatinine',
  'renal-egfr',
  'renal-ua',
  'thyroid-tsh',
  'cbc-wbc',
  'cbc-hgb',
  'cbc-plt'
]);

/** 完整日期满 N 周年判断（至少 1095 天才算满 3 年） */
function isAtLeastYearsOld(baseDate: string, targetDate: string | null, years: number): boolean {
  if (!targetDate) return false;
  const baseMs = Date.parse(baseDate);
  const targetMs = Date.parse(targetDate);
  if (!Number.isFinite(baseMs) || !Number.isFinite(targetMs)) return false;
  return (baseMs - targetMs) >= years * 365 * 24 * 60 * 60 * 1_000;
}

/** 自由文本脱敏：替换已知姓名、18位身份证号、11位大陆手机号及邮箱地址 */
export function redactPiiText(text: string, knownNames: readonly string[]): string {
  let out = text
    .replace(/\b\d{17}[\dXx]\b/g, '[已脱敏证件号]')
    .replace(/(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d(?:[\s-]?\d{4}){2}(?!\d)/g, '[已脱敏手机号]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已脱敏邮箱]');
  for (const rawName of knownNames) {
    const name = rawName.trim();
    if (name.length >= 2) {
      out = out.split(name).join('[受检成员]');
    }
  }
  return out;
}

function isBorderlineNormal(trend: LabTrendSeries): boolean {
  for (const pt of trend.points) {
    if (pt.numericValue === null) continue;
    const low = pt.refLow ?? trend.refLow;
    const high = pt.refHigh ?? trend.refHigh;
    if (low !== null && high !== null && high > low) {
      const span = high - low;
      if (pt.numericValue <= low + span * 0.1 || pt.numericValue >= high - span * 0.1) {
        return true;
      }
    } else if (high !== null && high > 0 && pt.numericValue >= high * 0.9) {
      return true;
    } else if (low !== null && low > 0 && pt.numericValue <= low * 1.1) {
      return true;
    }
  }
  return false;
}

function canFoldNormalTrend(trend: LabTrendSeries): boolean {
  if (trend.hasAbnormal) return false;
  if (trend.points.length > 2 || trend.points.length === 0) return false;
  if (trend.canonicalCode && CORE_TRACKED_CONCEPT_IDS.has(trend.canonicalCode)) return false;
  // 任何 unknown 或 needsAttention 点绝不折叠进“均在参考范围”
  if (trend.points.some((p) => (p.abnormalFlag !== 'normal' && p.abnormalFlag !== 'negative') || p.needsAttention)) {
    return false;
  }
  if (isBorderlineNormal(trend)) return false;
  return true;
}

/**
 * 组装严格脱敏、干净可读的成员分析输入（Tier 1 + Tier 2 无损折叠）：
 * - 白名单构造 member，所有自由文本经过脱敏，不传真实姓名/证件号/路径；
 * - Tier 1：仅折叠全点确认 normal/negative、无待核、非核心追踪且非边界的常规化验；
 * - Tier 2：按完整日期满 3 年且无医嘱/无关键指标的阴性普通影像才折叠，病理与出院小结永久保留。
 */
export function buildMemberAnalysisInput(params: {
  analysisDate: string;
  member: MemberAssessmentProfile;
  documents: readonly MemberSourceDocumentInput[];
  trends: readonly LabTrendSeries[];
  notes?: readonly MemberNoteInput[];
  scopeNotes?: readonly string[];
  knownNames?: readonly string[];
}): MemberAnalysisInputV4 {
  const knownNames = params.knownNames ?? [];
  const redact = (txt: string) => redactPiiText(txt, knownNames);

  const docRefMap = new Map<string, string>();
  const docIdToRef = new Map<string, string>();
  const docPageCounts = new Map<string, number>();

  const sources = params.documents.map((doc, idx) => {
    const ref = `D${idx + 1}`;
    const safePageCount = Math.max(1, doc.pageCount);
    docRefMap.set(ref, doc.documentId);
    docIdToRef.set(doc.documentId, ref);
    docPageCounts.set(ref, safePageCount);
    return {
      ref,
      documentId: doc.documentId,
      date: doc.examDate,
      kind: doc.docType,
      title: redact(doc.title ?? doc.docType),
      pageCount: safePageCount
    };
  });

  const labTrends: MemberAnalysisInputV4['labTrends'] = [];
  const normalItemsByDoc = new Map<string, string[]>();

  for (const trend of params.trends) {
    if (canFoldNormalTrend(trend)) {
      for (const pt of trend.points) {
        const ptSummary = `${redact(trend.displayName)} ${redact(pt.valueText)}${pt.unit ? ` ${redact(pt.unit)}` : ''}`;
        for (const docId of pt.sourceDocIds) {
          const list = normalItemsByDoc.get(docId) ?? [];
          if (!list.includes(ptSummary)) {
            list.push(ptSummary);
          }
          normalItemsByDoc.set(docId, list);
        }
      }
      continue;
    }

    const seriesParts = trend.points.map((pt) => {
      const mappedRefs = pt.sourceDocIds
        .map((id) => docIdToRef.get(id))
        .filter((r): r is string => Boolean(r));
      const refTag = mappedRefs.length > 0 ? `[${mappedRefs.join(',')}]` : '';
      const flag = pt.abnormalFlag !== 'normal' && pt.abnormalFlag !== 'unknown'
        ? `(${pt.abnormalFlag})`
        : (pt.abnormalFlag === 'unknown' ? '(未判读)' : '');
      const attn = pt.needsAttention ? '[待核]' : '';
      return `${pt.date}: ${pt.valueText}${pt.unit ? ` ${pt.unit}` : ''}${flag}${attn}${refTag}`;
    });

    const refRange = trend.refText ?? (trend.refLow !== null || trend.refHigh !== null
      ? `${trend.refLow ?? ''}~${trend.refHigh ?? ''}`
      : null);
    const systemHint = trend.systemIds[0];
    const hasNeedsAttention = trend.points.some((p) => p.needsAttention);
    const allConfirmedNormal = trend.points.length > 0
      && trend.points.every((p) => p.abnormalFlag === 'normal' || p.abnormalFlag === 'negative');
    const statusLabel: MemberAnalysisInputV4['labTrends'][number]['statusLabel'] = trend.hasAbnormal
      ? '含异常'
      : hasNeedsAttention
        ? '待核对'
        : allConfirmedNormal
          ? '正常'
          : '状态未知';

    labTrends.push({
      name: redact(trend.displayName),
      ...(systemHint ? { systemHint } : {}),
      unit: trend.unit ? redact(trend.unit) : null,
      referenceRange: refRange ? redact(refRange) : null,
      seriesLine: redact(seriesParts.join(' → ')),
      hasAbnormal: trend.hasAbnormal,
      statusLabel
    });
  }

  const normalLabSummaries: string[] = [];
  for (const src of sources) {
    const items = normalItemsByDoc.get(src.documentId) ?? [];
    if (items.length > 0) {
      normalLabSummaries.push(`${src.ref}(${src.date ?? '未知日期'}) ${src.title} 中另有 ${items.length} 项常规化验指标均已确认在参考范围（${items.join('、')}）`);
    }
  }

  const allFindings = params.documents.flatMap((doc) => {
    const docRef = docIdToRef.get(doc.documentId);
    if (!docRef) return [];
    const maxPages = docPageCounts.get(docRef) ?? 1;
    return doc.clinicalFindings.map((f) => {
      const clampedPage = Math.min(Math.max(1, f.startPage), maxPages);
      const pageRef = `${docRef}#p${clampedPage}`;
      const metricsEntries = Object.entries(f.keyMetrics);
      const metricsStr = metricsEntries.map(([k, v]) => `${redact(k)}:${redact(v)}`).join('；');
      const parts = [
        redact(f.findings),
        f.impression ? `印象：${redact(f.impression)}` : '',
        f.recommendations ? `原建议：${redact(f.recommendations)}` : '',
        metricsStr ? `关键项：${metricsStr}` : '',
        f.needsAttention ? `[待核对: ${redact(f.attentionReason ?? '局部清晰度有限')}]` : ''
      ].filter(Boolean);
      const systemHint = f.systemIds[0];
      return {
        ref: pageRef,
        date: f.examDate ?? doc.examDate,
        kind: f.kind,
        bodyPart: f.bodyPart ? redact(f.bodyPart) : null,
        ...(systemHint ? { systemHint } : {}),
        severityHint: f.severityHint,
        hasRecommendations: Boolean(f.recommendations?.trim()),
        hasKeyMetrics: metricsEntries.length > 0,
        needsAttention: f.needsAttention,
        title: redact(f.title),
        content: parts.join(' | ')
      };
    });
  });

  allFindings.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));

  const serializedApprox = JSON.stringify({ labTrends, allFindings }).length;
  const clinicalFindings: MemberAnalysisInputV4['clinicalFindings'] = allFindings.map((item) => {
    const canFoldOldNegativeImaging = serializedApprox > 40_000
      && item.kind === 'imaging'
      && item.severityHint === 'normal'
      && !item.hasRecommendations
      && !item.hasKeyMetrics
      && !item.needsAttention
      && isAtLeastYearsOld(params.analysisDate, item.date, 3);
    return {
      ref: item.ref,
      date: item.date,
      kind: item.kind,
      bodyPart: item.bodyPart,
      ...(item.systemHint ? { systemHint: item.systemHint } : {}),
      title: item.title,
      content: canFoldOldNegativeImaging ? `${item.title}（满3年前阴性影像记录，未见明显异常）` : item.content
    };
  });

  const noteRefMap = new Map<string, string>();
  const memberNotes = (params.notes ?? []).map((n, idx) => {
    const ref = `N${idx + 1}`;
    noteRefMap.set(ref, n.noteId);
    return {
      ref,
      kind: redact(n.kind),
      effectiveDate: n.effectiveDate,
      text: redact(n.text)
    };
  });

  // 白名单序列化 member 字段
  const safeMember: MemberAssessmentProfile = {
    relation: redact(params.member.relation),
    birthYear: params.member.birthYear,
    genderContext: params.member.genderContext ? redact(params.member.genderContext) : null,
    ...(params.member.familyContextNote ? { familyContextNote: redact(params.member.familyContextNote) } : {})
  };

  return {
    analysisDate: params.analysisDate,
    member: safeMember,
    sources,
    labTrends,
    normalLabSummaries,
    clinicalFindings,
    memberNotes,
    scopeNotes: (params.scopeNotes ?? []).map(redact),
    docRefMap,
    docPageCounts,
    noteRefMap
  };
}

function serializeInputForModel(input: MemberAnalysisInputV4): string {
  const payload = {
    analysisDate: input.analysisDate,
    member: {
      relation: input.member.relation,
      birthYear: input.member.birthYear,
      genderContext: input.member.genderContext,
      ...(input.member.familyContextNote ? { familyContextNote: input.member.familyContextNote } : {})
    },
    sources: input.sources.map(({ ref, date, kind, title, pageCount }) => ({ ref, date, kind, title, pageCount })),
    labTrends: input.labTrends,
    normalLabSummaries: input.normalLabSummaries,
    clinicalFindings: input.clinicalFindings,
    memberNotes: input.memberNotes,
    scopeNotes: input.scopeNotes
  };
  return JSON.stringify(payload, null, 2);
}

function removeIdsFromDraft(draft: MemberAssessmentDraftV4, removeIds: readonly string[]): MemberAssessmentDraftV4 {
  if (removeIds.length === 0) return draft;
  const removeSet = new Set(removeIds);
  return {
    ...draft,
    crossSystemInsights: draft.crossSystemInsights.filter((i) => !removeSet.has(i.id)),
    actions: draft.actions.filter((a) => !removeSet.has(a.id)),
    ...(draft.lifestyleGuide
      ? {
        lifestyleGuide: {
          ...draft.lifestyleGuide,
          items: draft.lifestyleGuide.items.filter((item) => !removeSet.has(item.id))
        }
      }
      : {})
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runWithTransientRetry<T>(
  fn: () => Promise<{ data: T; httpCallsMade: number }>,
  trackCalls: (n: number) => void,
  signal?: AbortSignal
): Promise<T> {
  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw new Error('ASSESSMENT_ABORTED');
    }
    attempt += 1;
    try {
      const res = await fn();
      trackCalls(res.httpCallsMade);
      return res.data;
    } catch (error) {
      const httpCalls = error instanceof ModelError && error.httpCallsMade !== undefined ? error.httpCallsMade : 1;
      trackCalls(httpCalls);
      const canRetry = !signal?.aborted
        && error instanceof ModelError
        && (error.code === 'rate_limited' || error.code === 'server_busy')
        && attempt < 2;
      if (!canRetry) throw error;
      await sleep(Math.min(10_000, error.retryAfterMs ?? 1_500), signal);
    }
  }
}

const THINKING_MODEL_RE = /(?:qwen3|deepseek-r1|gemini-2\.5|gemini-3|\bo1\b|\bo3\b|\bo4\b|gpt-5|claude-(?:3-7|sonnet-4|opus-4))/i;

/** 为内置思考链与正式 JSON 共用预算的推理模型放宽 Step A 输出上限 */
export function resolveAssessMaxOutputTokens(modelId: string | undefined, explicit?: number): number {
  if (explicit !== undefined) return explicit;
  if (modelId && THINKING_MODEL_RE.test(modelId)) return 40_960;
  return 16_384;
}

/**
 * 极简 2 步成员综合 + 永不清空旧版发布协议：
 * Step A (1 次全量综合) -> Step B (1 次独立轻复核) -> (仅驳回时最多 1 次修订) -> 本地 3 条硬底线切除 -> 原子发布。
 * - Step B 明确驳回后，修订失败严禁降级发布已驳回草稿，必须返回 failed 并保留旧版；
 * - 任何失败均保留 previousPublishedSnapshot 完整可读，绝不变空，且返回结构化脱敏错误。
 */
export async function runMemberAssessment(params: {
  input: MemberAnalysisInputV4;
  assessClient: ModelClient;
  reviewClient?: ModelClient;
  assessModelOverride?: string;
  reviewModelOverride?: string;
  assessMaxOutputTokens?: number;
  previousPublished: PublishedAssessmentSnapshotV4 | null;
  hasNewMaterial?: boolean;
  signal?: AbortSignal;
}): Promise<AssessmentRunResult> {
  const reviewClient = params.reviewClient ?? params.assessClient;
  const assessMaxTokens = resolveAssessMaxOutputTokens(
    params.assessModelOverride ?? params.assessClient.modelId,
    params.assessMaxOutputTokens
  );
  const serializedInput = serializeInputForModel(params.input);
  const validNoteRefs = new Set(params.input.noteRefMap.keys());
  let callsMade = 0;
  const addCalls = (n: number) => {
    callsMade += Math.max(0, n);
  };
  const abortedResult = (): AssessmentRunResult => ({
    status: 'failed',
    errorCode: 'ABORTED',
    retryable: true,
    errorMessage: '模型配置已切换，将使用新服务继续综合解读',
    callsMade,
    retainedPublishedSnapshot: params.previousPublished
  });

  if (params.signal?.aborted) {
    return abortedResult();
  }

  try {
    // Step A: 全量综合草稿
    let workingDraft = await runWithTransientRetry(
      () =>
        params.assessClient.generateStructured({
          purpose: 'assess',
          systemPrompt: ASSESSMENT_SYSTEM_PROMPT,
          userPrompt: `请根据以下已整理的健康资料生成家庭成员综合健康解读：\n\n${serializedInput}`,
          schema: MemberAssessmentDraftV4Schema,
          maxOutputTokens: assessMaxTokens,
          ...(params.signal ? { signal: params.signal } : {}),
          ...(params.assessModelOverride ? { modelOverride: params.assessModelOverride } : {})
        }),
      addCalls,
      params.signal
    );

    if (params.signal?.aborted) {
      return abortedResult();
    }

    let reviewStatus: ReviewStatus = 'verified_passed';
    let reviewOversizeWarning = false;
    let verdict: Awaited<ReturnType<typeof reviewClient.generateStructured<typeof AssessmentReviewVerdictV4Schema._output>>>['data'] | null = null;
    const rawDraftBeforeReviewJson = JSON.stringify(workingDraft);

    // Step B: 独立轻复核（单独 try/catch：仅“复核本身不可用”才允许在有新资料时降级发布；若已被外部取消则立即中止不往下发）
    try {
      verdict = await runWithTransientRetry(
        () =>
          reviewClient.generateStructured({
            purpose: 'review',
            systemPrompt: REVIEW_SYSTEM_PROMPT,
            userPrompt: `【原始资料摘要】\n${serializedInput}\n\n【待复核健康解读】\n${JSON.stringify(workingDraft)}`,
            schema: AssessmentReviewVerdictV4Schema,
            // 为带内置思考链的推理模型（如 Qwen3.8 / Gemini 2.5 / o3）留足推理预算，避免 2048 截断触发降级
            maxOutputTokens: 8_192,
            ...(params.signal ? { signal: params.signal } : {}),
            ...(params.reviewModelOverride ? { modelOverride: params.reviewModelOverride } : {})
          }),
        addCalls,
        params.signal
      );
    } catch (reviewErr) {
      if (params.signal?.aborted || (reviewErr instanceof Error && reviewErr.name === 'AbortError')) {
        return abortedResult();
      }
      if (!params.hasNewMaterial && params.previousPublished) {
        const modelErr = reviewErr instanceof ModelError ? reviewErr : null;
        return {
          status: 'failed',
          errorCode: modelErr?.code ?? 'ASSESSMENT_FAILED',
          retryable: modelErr?.retryable ?? true,
          errorMessage: '独立复核步骤暂不可用，已继续保留当前已复核解读',
          callsMade,
          retainedPublishedSnapshot: params.previousPublished
        };
      }
      reviewStatus = 'unverified_fallback';
    }

    if (params.signal?.aborted) {
      return abortedResult();
    }

    if (verdict) {
      if (Buffer.byteLength(JSON.stringify(verdict), 'utf8') > 4_096) {
        reviewOversizeWarning = true;
      }

      if (verdict.removeIds.length > 0) {
        workingDraft = removeIdsFromDraft(workingDraft, verdict.removeIds);
        reviewStatus = 'verified_revised';
      }

      const rejected = !verdict.approved || verdict.criticalIssues.length > 0;
      if (rejected) {
        if (params.signal?.aborted) {
          return abortedResult();
        }
        const issueLines = verdict.criticalIssues.length > 0
          ? verdict.criticalIssues.map((item, idx) => `${idx + 1}. [${item.severity}] ${item.issue} -> 修改要求：${item.fixHint}`).join('\n')
          : '复核未通过，请全面核对原资料数值一致性并消除任何越界诊断或处方语句。';
        const removeNote = verdict.removeIds.length > 0
          ? `\n同时请移除以下条目 ID：${verdict.removeIds.join(', ')}`
          : '';

        // 修订调用在外部主 try/catch 中执行：一旦已明确驳回但修订失败，直接走外层 failed 并保留旧快照！
        workingDraft = await runWithTransientRetry(
          () =>
            params.assessClient.generateStructured({
              purpose: 'assess',
              systemPrompt: ASSESSMENT_SYSTEM_PROMPT,
              userPrompt: `请根据复核意见修订下方健康解读，仅修正指出的安全越界或事实错误，保留其余正确内容：\n\n【复核意见】\n${issueLines}${removeNote}\n\n【原始资料】\n${serializedInput}\n\n【原解读草稿】\n${JSON.stringify(workingDraft)}`,
              schema: MemberAssessmentDraftV4Schema,
              maxOutputTokens: assessMaxTokens,
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.assessModelOverride ? { modelOverride: params.assessModelOverride } : {})
            }),
          addCalls,
          params.signal
        );
        // 修订回包后再次强制执行 removeIds，防止修订稿又把该删的条带回来
        workingDraft = removeIdsFromDraft(workingDraft, verdict.removeIds);
        if (JSON.stringify(workingDraft) === rawDraftBeforeReviewJson) {
          return {
            status: 'failed',
            errorCode: 'REVIEW_REJECTED',
            retryable: false,
            errorMessage: '修订后解读未按复核意见修改，已保留此前已发布解读',
            callsMade,
            retainedPublishedSnapshot: params.previousPublished
          };
        }

        // Step D: 对修订后的解读做二次独立复核（在主 try/catch 内执行，未通过则拒绝发布）
        const reVerdict = await runWithTransientRetry(
          () =>
            reviewClient.generateStructured({
              purpose: 'review',
              systemPrompt: REVIEW_SYSTEM_PROMPT,
              userPrompt: `请对修订后的健康解读做二次复核，确认先前指出的数值或安全问题已彻底修正：\n\n【先前复核意见】\n${issueLines}${removeNote}\n\n【原始资料摘要】\n${serializedInput}\n\n【修订后健康解读】\n${JSON.stringify(workingDraft)}`,
              schema: AssessmentReviewVerdictV4Schema,
              maxOutputTokens: 8_192,
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.reviewModelOverride ? { modelOverride: params.reviewModelOverride } : {})
            }),
          addCalls,
          params.signal
        );
        if (params.signal?.aborted) {
          return abortedResult();
        }
        if (reVerdict.removeIds.length > 0) {
          workingDraft = removeIdsFromDraft(workingDraft, reVerdict.removeIds);
        }
        if (!reVerdict.approved || reVerdict.criticalIssues.length > 0) {
          return {
            status: 'failed',
            errorCode: 'REVIEW_REJECTED',
            retryable: false,
            errorMessage: '修订后独立复核仍未通过，已保留此前已发布解读',
            callsMade,
            retainedPublishedSnapshot: params.previousPublished
          };
        }
        reviewStatus = 'verified_revised';
      }
    }

    if (params.signal?.aborted) {
      return abortedResult();
    }

    const guarded = applySafetyGuard(workingDraft, params.input.docPageCounts, validNoteRefs);
    if (reviewStatus === 'verified_passed' && (guarded.removedCount > 0 || guarded.strippedInvalidRefs > 0)) {
      reviewStatus = 'verified_revised';
    }
    const snapshot: PublishedAssessmentSnapshotV4 = {
      version: (params.previousPublished?.version ?? 0) + 1,
      publishedAt: new Date().toISOString(),
      reviewStatus,
      draft: guarded.draft,
      callsMade,
      safetyRemovedCount: guarded.removedCount,
      ...(reviewOversizeWarning ? { reviewOversizeWarning: true } : {})
    };

    return {
      status: 'published',
      snapshot,
      previousRetained: false
    };
  } catch (error) {
    if (params.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return abortedResult();
    }
    const modelErr = error instanceof ModelError ? error : null;
    return {
      status: 'failed',
      errorCode: modelErr?.code ?? 'ASSESSMENT_FAILED',
      retryable: modelErr?.retryable ?? false,
      errorMessage: modelErr?.safeMessage ?? '本次综合解读生成未完成，已为您保留此前解读',
      callsMade,
      retainedPublishedSnapshot: params.previousPublished
    };
  }
}
