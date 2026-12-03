import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { inferSpecimenGroup, parseLabValueWithComparator } from '@contracts';
import {
  ChunkExtractionOutputSchema,
  hasSubstantiveClinicalContent,
  type ChunkExtractionOutput,
  type DocumentMeta,
  type ExtractedClinicalFinding,
  type ExtractedLabResult
} from '../contracts.js';
import { ModelError, type ModelClient, type ModelImageInput } from '../ai/model-client.js';
import type { PageBatch, PreparedDocument, PreparedPage } from '../ingestion/prepare-document.js';
import { mapConcept } from '../normalize/concept-dictionary.js';
import { normalizeMechanicalConceptKey } from '../normalize/soft-normalize.js';
import { buildExtractionUserPrompt, buildSeamFusionUserPrompt, EXTRACTION_PROMPT_VERSION, EXTRACTION_SYSTEM_PROMPT } from './prompts.js';

export interface MemberIdentityProfile {
  id: string;
  displayName: string;
  aliases?: readonly string[];
  birthYear?: number | null;
}

export interface DocumentIdentityResolution {
  status: 'matched' | 'needs_member';
  reportedName: string | null;
  reportedNames: string[];
  matchedMemberId: string | null;
  reason: string | null;
}

export interface ExtractedDocumentResult {
  documentId: string;
  pageCount: number;
  preparationWarnings: string[];
  isMedicalDocument: boolean;
  nonMedicalReason: string | null;
  documentMeta: DocumentMeta;
  labResults: ExtractedLabResult[];
  clinicalFindings: ExtractedClinicalFinding[];
  identityResolution: DocumentIdentityResolution;
  needsAttentionCount: number;
  callsMade: number;
  chunksCompleted: number;
}

export class ExtractionRunError extends Error {
  readonly code: string;
  readonly safeMessage: string;
  readonly callsMade: number;

  constructor(code: string, safeMessage: string, callsMade: number, cause?: unknown) {
    super(safeMessage, { cause });
    this.name = 'ExtractionRunError';
    this.code = code;
    this.safeMessage = safeMessage;
    this.callsMade = callsMade;
  }
}

export interface ChunkCacheKey {
  documentId: string;
  sourceSha256: string;
  modelId: string;
  startPage: number;
  endPage: number;
  promptVersion: string;
}

export type ChunkCacheLookup = (key: ChunkCacheKey) => Promise<ChunkExtractionOutput | null>;

export type ChunkCacheListByDoc = (filter: {
  documentId: string;
  sourceSha256: string;
  modelId: string;
  promptVersion: string;
}) => Promise<Array<{ startPage: number; endPage: number; output: ChunkExtractionOutput }>>;

export type ChunkCacheSave = (entry: ChunkCacheKey & { output: ChunkExtractionOutput }) => Promise<void>;

export type ExtractionTaskRunner = <T>(
  fn: () => Promise<T>,
  onAttemptFailed?: (err: unknown) => void
) => Promise<{ value: T; attempts: number }>;

const MASK_CHAR_RE = /[*＊×?？]/;
const MASK_ONLY_RE = /^[*＊×?？]+$/;

function normalizePersonName(name: string): string {
  return name.normalize('NFKC').replace(/[\s·•・()（）【】[\]]/g, '').trim().toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isMaskedMemberMatch(candidate: string, profile: MemberIdentityProfile): boolean {
  const norm = normalizePersonName(candidate);
  if (!MASK_CHAR_RE.test(norm) || MASK_ONLY_RE.test(norm)) return false;

  const segments = norm.split(/([*＊×?？]+)/).filter(Boolean);
  const literalLen = segments.filter((seg) => !MASK_ONLY_RE.test(seg)).join('').length;
  if (literalLen < 1) return false;

  const exactPattern = segments
    .map((seg) => (MASK_ONLY_RE.test(seg) ? '.'.repeat(seg.length) : escapeRegExp(seg)))
    .join('');
  const collapsedPattern = segments
    .map((seg) => (MASK_ONLY_RE.test(seg) ? '.+' : escapeRegExp(seg)))
    .join('');
  const exactRe = new RegExp(`^${exactPattern}$`);
  const collapsedRe = new RegExp(`^${collapsedPattern}$`);

  return [profile.displayName, ...(profile.aliases ?? [])]
    .map(normalizePersonName)
    .filter(Boolean)
    .some((target) => {
      if (norm.length === target.length) return exactRe.test(target);
      return norm.length < target.length && collapsedRe.test(target);
    });
}

/** 计算短字符串 Levenshtein 编辑距离（用于容忍 1 字同音别字/识别微差） */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

function isExactMemberMatch(candidate: string, profile: MemberIdentityProfile): boolean {
  const normCandidate = normalizePersonName(candidate);
  if (!normCandidate) return false;
  return [profile.displayName, ...(profile.aliases ?? [])]
    .map(normalizePersonName)
    .filter(Boolean)
    .some((target) => normCandidate === target);
}

function isFuzzyMemberMatch(candidate: string, profile: MemberIdentityProfile, minLength: number): boolean {
  const normCandidate = normalizePersonName(candidate);
  if (normCandidate.length < minLength) return false;
  return [profile.displayName, ...(profile.aliases ?? [])]
    .map(normalizePersonName)
    .filter((t) => t.length >= minLength)
    .some((target) => levenshteinDistance(normCandidate, target) <= 1);
}

/**
 * 身份归属判定（V4 唯一标准）：
 * - 全部页组均未印姓名：默认信任已选成员直接入库；
 * - 跨页组检出多个不兼容姓名、或同一姓名/别名同时命中多位家庭成员：标 needs_member；
 * - 任意姓名明确命中其他成员或与期望成员冲突：标 needs_member（保留提取成果以便改归属 0 重读）。
 */
export function resolveDocumentIdentity(
  expectedMember: MemberIdentityProfile,
  allMembers: readonly MemberIdentityProfile[],
  reportedNamesInput: string | null | readonly (string | null)[]
): DocumentIdentityResolution {
  const rawList = Array.isArray(reportedNamesInput) ? reportedNamesInput : [reportedNamesInput];
  const uniqueNames: string[] = [];
  const seenNorm = new Set<string>();
  for (const item of rawList) {
    const cleaned = item?.trim();
    if (!cleaned) continue;
    const norm = normalizePersonName(cleaned);
    if (!norm || MASK_ONLY_RE.test(norm) || seenNorm.has(norm)) continue;
    seenNorm.add(norm);
    uniqueNames.push(cleaned);
  }

  if (uniqueNames.length === 0) {
    return {
      status: 'matched',
      reportedName: null,
      reportedNames: [],
      matchedMemberId: expectedMember.id,
      reason: null
    };
  }

  // 检查每一个唯一姓名是否能明确唯一归属到同一人
  let firstMatchedOther: MemberIdentityProfile | null = null;
  for (const name of uniqueNames) {
    const normName = normalizePersonName(name);
    if (MASK_CHAR_RE.test(normName)) {
      if (isMaskedMemberMatch(name, expectedMember)) {
        continue;
      }
      const otherMaskedHits = allMembers.filter((m) => m.id !== expectedMember.id && isMaskedMemberMatch(name, m));
      if (otherMaskedHits.length === 1) {
        firstMatchedOther = firstMatchedOther ?? otherMaskedHits[0]!;
        continue;
      }
      return {
        status: 'needs_member',
        reportedName: name,
        reportedNames: uniqueNames,
        matchedMemberId: null,
        reason: `报告上脱敏姓名“${name}”与当前成员“${expectedMember.displayName}”不一致，请确认所属成员`
      };
    }

    const exactHits = allMembers.filter((m) => isExactMemberMatch(name, m));
    if (exactHits.length > 1) {
      return {
        status: 'needs_member',
        reportedName: uniqueNames[0]!,
        reportedNames: uniqueNames,
        matchedMemberId: null,
        reason: `报告姓名“${name}”同时命中多位家庭成员，请手动确认归属`
      };
    }
    const exactExpected = isExactMemberMatch(name, expectedMember);
    const otherExact = allMembers.find((m) => m.id !== expectedMember.id && isExactMemberMatch(name, m));
    if (exactExpected && !otherExact) {
      continue;
    }
    if (otherExact) {
      firstMatchedOther = firstMatchedOther ?? otherExact;
      continue;
    }
    const otherFuzzy = allMembers.find((m) => m.id !== expectedMember.id && isFuzzyMemberMatch(name, m, 2));
    if (otherFuzzy) {
      firstMatchedOther = firstMatchedOther ?? otherFuzzy;
      continue;
    }
    if (!isFuzzyMemberMatch(name, expectedMember, 3)) {
      return {
        status: 'needs_member',
        reportedName: name,
        reportedNames: uniqueNames,
        matchedMemberId: null,
        reason: `报告上姓名“${name}”与当前成员“${expectedMember.displayName}”不一致，请确认所属成员`
      };
    }
  }

  if (firstMatchedOther) {
    return {
      status: 'needs_member',
      reportedName: uniqueNames.find((n) => isExactMemberMatch(n, firstMatchedOther!) || isFuzzyMemberMatch(n, firstMatchedOther!, 2)) ?? uniqueNames[0]!,
      reportedNames: uniqueNames,
      matchedMemberId: uniqueNames.length === 1 ? firstMatchedOther.id : null,
      reason: uniqueNames.length > 1
        ? `同一份资料不同页出现多个姓名（${uniqueNames.join('、')}），请人工确认所属成员`
        : `报告上姓名“${uniqueNames[0]}”与当前成员“${expectedMember.displayName}”不一致，疑似属于“${firstMatchedOther.displayName}”`
    };
  }

  // 多个不同姓名文本（非同一人别名），例如同一份 PDF 混装两位不同名字
  const nonExpectedNames = uniqueNames.filter((n) => !isExactMemberMatch(n, expectedMember));
  if (uniqueNames.length > 1 && nonExpectedNames.length > 0) {
    return {
      status: 'needs_member',
      reportedName: nonExpectedNames[0]!,
      reportedNames: uniqueNames,
      matchedMemberId: null,
      reason: `同一份资料出现多个姓名（${uniqueNames.join('、')}），请确认所属成员`
    };
  }

  return {
    status: 'matched',
    reportedName: uniqueNames[0]!,
    reportedNames: uniqueNames,
    matchedMemberId: expectedMember.id,
    reason: null
  };
}

function mergeDocumentMeta(metas: readonly DocumentMeta[]): DocumentMeta {
  const pick = <K extends keyof DocumentMeta>(key: K): DocumentMeta[K] => {
    for (const m of metas) {
      if (m[key] !== null && m[key] !== undefined && m[key] !== '') return m[key];
    }
    return null as DocumentMeta[K];
  };
  const docType = metas.find((m) => m.docType !== 'other')?.docType ?? metas[0]?.docType ?? 'other';
  return {
    docType,
    title: pick('title'),
    organization: pick('organization'),
    department: pick('department'),
    examDate: pick('examDate'),
    reportDate: pick('reportDate'),
    patientName: pick('patientName'),
    patientGender: pick('patientGender'),
    patientAge: pick('patientAge')
  };
}

/** 校正并校验单个 chunk 输出的页码（识别相对页码偏移并钳制越界值） */
function alignChunkPageNumbers(chunk: ChunkExtractionOutput, batch: PageBatch): ChunkExtractionOutput {
  const minP = batch.startPage;
  const maxP = batch.endPage;
  const batchLen = Math.max(1, batch.pages.length || (maxP - minP + 1));

  const allNumbers = [
    ...chunk.labResults.map((l) => l.pageNumber),
    ...chunk.clinicalFindings.flatMap((f) => (f.endPage ? [f.startPage, f.endPage] : [f.startPage]))
  ];
  const looksRelative = minP > 1
    && allNumbers.length > 0
    && allNumbers.every((n) => n >= 1 && n <= batchLen && n < minP);
  const offset = looksRelative ? minP - 1 : 0;

  const clampPage = (rawPage: number): { page: number; clamped: boolean } => {
    const shifted = rawPage + offset;
    if (shifted < minP) return { page: minP, clamped: true };
    if (shifted > maxP) return { page: maxP, clamped: true };
    return { page: shifted, clamped: false };
  };

  const labResults = chunk.labResults.map((lab) => {
    const { page, clamped } = clampPage(lab.pageNumber);
    if (!clamped) return { ...lab, pageNumber: page };
    return {
      ...lab,
      pageNumber: page,
      needsAttention: true,
      attentionReason: lab.attentionReason ?? '页码已自动校准，请对照原图确认'
    };
  });

  const clinicalFindings = chunk.clinicalFindings.map((f) => {
    const start = clampPage(f.startPage);
    const endRaw = f.endPage !== null ? clampPage(f.endPage) : null;
    const endPage = endRaw ? Math.max(start.page, endRaw.page) : null;
    const anyClamped = start.clamped || Boolean(endRaw?.clamped);
    if (!anyClamped) {
      return { ...f, startPage: start.page, endPage };
    }
    return {
      ...f,
      startPage: start.page,
      endPage,
      needsAttention: true,
      attentionReason: f.attentionReason ?? '页码已自动校准，请对照原图确认'
    };
  });

  return { ...chunk, labResults, clinicalFindings };
}

function labGroupKeyForDedupe(item: ExtractedLabResult): string {
  const mapped = mapConcept({
    rawName: item.rawName,
    unit: item.unit,
    specimen: item.specimen,
    method: item.method
  });
  const hasConflict = mapped.status === 'proposed' && mapped.reasons.some((r) => r.includes('标本'));
  const concept = (!hasConflict && mapped.conceptId) ? mapped.conceptId : normalizeMechanicalConceptKey(item.rawName);
  return `${concept}::${inferSpecimenGroup(item.specimen, item.rawName)}`;
}

function labCompletenessScore(item: ExtractedLabResult): number {
  let score = 0;
  if (item.sourceRole === 'detail') score += 3;
  else if (item.sourceRole === 'summary' || item.sourceRole === 'comparison') score -= 3;
  if (item.unit?.trim()) score += 2;
  if (item.refLow !== null || item.refHigh !== null || item.refText?.trim()) score += 3;
  if (!item.needsAttention) score += 1;
  return score;
}

function daysBetweenIsoDates(a: string | null, b: string | null): number | null {
  if (!a || !b || !/^\d{4}-\d{2}-\d{2}/.test(a) || !/^\d{4}-\d{2}-\d{2}/.test(b)) return null;
  const msA = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const msB = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return null;
  return Math.round(Math.abs(msA - msB) / 86_400_000);
}

/**
 * 检验结果双层去重：
 * 1) 长截图相邻重叠切片去重；
 * 2) 多页体检报告内部“总检/评估/对比摘要页 vs 明细检验页”去重（仅当另一页存在更完整的明细项时移除冗余摘要项）。
 */
function deduplicateLabResults(
  items: readonly ExtractedLabResult[],
  overlapPages: ReadonlySet<number>,
  documentMeta?: DocumentMeta
): ExtractedLabResult[] {
  const overlapDeduped: ExtractedLabResult[] = [];
  for (const item of items) {
    const normKey = [
      item.rawName.trim().toLowerCase(),
      item.valueText.trim(),
      (item.unit ?? '').trim().toLowerCase(),
      (item.specimen ?? '').trim().toLowerCase(),
      (item.method ?? '').trim().toLowerCase(),
      item.examDate ?? ''
    ].join('|');

    if (overlapPages.has(item.pageNumber)) {
      const dupIndex = overlapDeduped.findIndex((prev) => {
        if (!overlapPages.has(prev.pageNumber)) return false;
        if (Math.abs(prev.pageNumber - item.pageNumber) > 1) return false;
        const prevKey = [
          prev.rawName.trim().toLowerCase(),
          prev.valueText.trim(),
          (prev.unit ?? '').trim().toLowerCase(),
          (prev.specimen ?? '').trim().toLowerCase(),
          (prev.method ?? '').trim().toLowerCase(),
          prev.examDate ?? ''
        ].join('|');
        return prevKey === normKey;
      });
      if (dupIndex !== -1) {
        const existing = overlapDeduped[dupIndex]!;
        const existingScore = (existing.unit ? 1 : 0) + (existing.refText ? 1 : 0) + (existing.needsAttention ? 0 : 2);
        const nextScore = (item.unit ? 1 : 0) + (item.refText ? 1 : 0) + (item.needsAttention ? 0 : 2);
        if (nextScore > existingScore) overlapDeduped[dupIndex] = item;
        continue;
      }
    }
    overlapDeduped.push(item);
  }

  const keyed = overlapDeduped.map((item) => ({
    item,
    groupKey: labGroupKeyForDedupe(item),
    score: labCompletenessScore(item)
  }));

  return keyed
    .filter((cur, idx) => {
      const { item } = cur;
      const isSummaryCandidate =
        item.sourceRole === 'summary'
        || item.sourceRole === 'comparison'
        || !item.unit?.trim()
        || (item.refLow === null && item.refHigh === null && !item.refText?.trim());
      if (!isSummaryCandidate) return true;

      const hasBetterDetailCounterpart = keyed.some((other, otherIdx) => {
        if (otherIdx === idx) return false;
        if (other.item.pageNumber === item.pageNumber) return false;
        if (other.groupKey !== cur.groupKey) return false;
        if (other.item.sourceRole === 'summary' || other.item.sourceRole === 'comparison') return false;
        if (other.score <= cur.score) return false;

        if (item.abnormalFlag !== 'unknown' && other.item.abnormalFlag !== 'unknown'
          && item.abnormalFlag !== other.item.abnormalFlag) {
          return false;
        }

        if (item.numericValue !== null && other.item.numericValue !== null) {
          if (Math.abs(item.numericValue - other.item.numericValue) > 1e-6) return false;
        } else if (item.numericValue !== null || other.item.numericValue !== null) {
          return false;
        } else if (item.valueText.trim() !== other.item.valueText.trim()) {
          return false;
        }

        if (!item.examDate || !other.item.examDate || item.examDate === other.item.examDate) {
          return true;
        }
        const diff = daysBetweenIsoDates(item.examDate, other.item.examDate);
        if (diff === null || diff > 14) return false;
        const reportDate = documentMeta?.reportDate ?? null;
        return !reportDate || item.examDate === reportDate || item.sourceRole === 'summary' || item.sourceRole === 'comparison';
      });

      return !hasBetterDetailCounterpart;
    })
    .map((entry) => entry.item);
}

function deduplicateFindings(
  items: readonly ExtractedClinicalFinding[],
  overlapPages: ReadonlySet<number>
): ExtractedClinicalFinding[] {
  const kept: ExtractedClinicalFinding[] = [];
  for (const item of items) {
    if (overlapPages.has(item.startPage)) {
      const dupIndex = kept.findIndex((prev) =>
        overlapPages.has(prev.startPage)
        && Math.abs(prev.startPage - item.startPage) <= 1
        && prev.kind === item.kind
        && prev.title.trim().toLowerCase() === item.title.trim().toLowerCase()
        && (prev.examDate ?? '') === (item.examDate ?? '')
        && prev.findings.slice(0, 48) === item.findings.slice(0, 48)
      );
      if (dupIndex !== -1) {
        if (item.findings.length > kept[dupIndex]!.findings.length) {
          kept[dupIndex] = item;
        }
        continue;
      }
    }
    kept.push(item);
  }
  return kept;
}

function normalizeTitleStem(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s()（）【】[\]·•・\-—:：,，、]/g, '');
}

function extractLateralityToken(text: string): 'left' | 'right' | 'bilateral' | null {
  const clean = text.normalize('NFKC');
  const hasBilateral = /双侧|双眼|双肺|双肾|双膝|两侧/.test(clean);
  if (hasBilateral) return 'bilateral';
  const hasLeft = /左侧|左眼|左肺|左肾|左乳|左叶/.test(clean) || /^左/.test(clean.trim());
  const hasRight = /右侧|右眼|右肺|右肾|右乳|右叶/.test(clean) || /^右/.test(clean.trim());
  if (hasLeft && !hasRight) return 'left';
  if (hasRight && !hasLeft) return 'right';
  return null;
}

function hasLateralityOrDateConflict(
  a: { examDate: string | null; title: string; bodyPart: string | null; findings?: string },
  b: { examDate: string | null; title: string; bodyPart: string | null; findings?: string }
): boolean {
  if (a.examDate && b.examDate && a.examDate.trim() !== b.examDate.trim()) {
    return true;
  }
  const latA = extractLateralityToken(`${a.title} ${a.bodyPart ?? ''} ${a.findings?.slice(0, 60) ?? ''}`);
  const latB = extractLateralityToken(`${b.title} ${b.bodyPart ?? ''} ${b.findings?.slice(0, 60) ?? ''}`);
  if ((latA === 'left' && latB === 'right') || (latA === 'right' && latB === 'left')) {
    return true;
  }
  return false;
}

function hasSharedTitleStem(titleA: string, titleB: string): boolean {
  const normA = normalizeTitleStem(titleA);
  const normB = normalizeTitleStem(titleB);
  if (normA.length < 2 || normB.length < 2) return false;
  if (normB.includes(normA) || normA.includes(normB)) return true;

  let prefixLen = 0;
  const maxCheck = Math.min(normA.length, normB.length);
  while (prefixLen < maxCheck && normA[prefixLen] === normB[prefixLen]) {
    prefixLen += 1;
  }
  const sharedPrefix = normA.slice(0, prefixLen);
  const hasCjk = /[\u4e00-\u9fff]/.test(sharedPrefix);
  return hasCjk ? prefixLen >= 2 : prefixLen >= 4;
}

const CONTINUATION_TITLE_RE = /(?:接上页|续上页|续页|（续）|\(续\)|^临床记录（待核对）)/;
const MID_SENTENCE_START_RE = /^(?:[，。、；：）)】]|[（(][2-9]\)|[2-9][.、）)])/;
const TRUNCATION_REASON_RE = /(?:截断|未完|后续页面|下一页|结构不完整)/;
const SENTENCE_END_RE = /[。！？.!?；;）)\]]$/;
const LAB_SEAM_REASON_RE = /(?:截断|不完整|跨页|切片)/;

const SEVERITY_RANK: Record<ExtractedClinicalFinding['severityHint'], number> = {
  unknown: 0,
  normal: 1,
  attention: 2,
  urgent: 3
};

function stripContinuationTag(title: string): string {
  return title
    .replace(/（(?:接上页|续上页|续页|续)）|\((?:接上页|续上页|续页|续)\)/g, '')
    .replace(/^(?:接上页|续上页|续页)[:：\s-]*/g, '')
    .trim();
}

function hasSharedBodyToken(a: string, b: string): boolean {
  const normA = normalizeTitleStem(a);
  const normB = normalizeTitleStem(b);
  if (normA.length < 3 || normB.length < 3) return false;
  for (let i = 0; i <= normA.length - 3; i += 1) {
    const gram = normA.slice(i, i + 3);
    if (/^[\u4e00-\u9fff]{3}$/.test(gram) && normB.includes(gram)) return true;
  }
  return false;
}

/** 无损拼接跨页两段正文：若前段末尾与后段开头存在 >=4 字符重叠（常见于长图重叠切片），先去重再衔接 */
export function joinCrossPageTextLossless(first: string, second: string): string {
  const left = first.trim();
  const right = second.trim();
  if (!left) return right;
  if (!right) return left;

  const maxOverlap = Math.min(80, left.length, right.length);
  for (let len = maxOverlap; len >= 4; len -= 1) {
    if (left.endsWith(right.slice(0, len))) {
      return `${left}${right.slice(len)}`.trim();
    }
  }
  if (!SENTENCE_END_RE.test(left)) {
    return `${left}${right}`;
  }
  return `${left}\n${right}`;
}

function mergeNarrativeTextField(a: string | null, b: string | null): string | null {
  const cleanA = a?.trim() || null;
  const cleanB = b?.trim() || null;
  if (!cleanA) return cleanB;
  if (!cleanB) return cleanA;
  if (cleanA.includes(cleanB)) return cleanA;
  if (cleanB.includes(cleanA)) return cleanB;
  return `${cleanA}\n${cleanB}`;
}

/** 过滤空内容、未检/弃检占位项或仅重复标题的无内容临床条目 */
export function filterEmptyOrUnperformedFindings(
  items: readonly ExtractedClinicalFinding[]
): ExtractedClinicalFinding[] {
  return items.filter((item) => hasSubstantiveClinicalContent(item));
}

function hasCollidingKeyMetrics(
  a: ExtractedClinicalFinding,
  b: ExtractedClinicalFinding
): boolean {
  const keysA = Object.keys(a.keyMetrics);
  if (keysA.length === 0) return false;
  for (const key of keysA) {
    const valA = a.keyMetrics[key]?.trim();
    const valB = b.keyMetrics[key]?.trim();
    if (valA && valB && valA !== valB) {
      return true;
    }
  }
  return false;
}

function canMergeSubstantiveCrossPage(
  left: ExtractedClinicalFinding,
  right: ExtractedClinicalFinding
): boolean {
  const leftEnd = left.endPage ?? left.startPage;
  if (right.startPage !== leftEnd + 1) return false;
  if (hasLateralityOrDateConflict(left, right)) return false;
  if (hasCollidingKeyMetrics(left, right)) return false;

  const leftExplicitTruncation =
    left.needsAttention === true && (!left.attentionReason || TRUNCATION_REASON_RE.test(left.attentionReason));
  const leftTruncated =
    leftExplicitTruncation
    || (!left.impression && !SENTENCE_END_RE.test(left.findings.trim()));
  if (!leftTruncated) return false;

  const rightTitleClean = stripContinuationTag(right.title);
  const hasContTag = CONTINUATION_TITLE_RE.test(right.title.trim());
  const rightStartsMidSentence = MID_SENTENCE_START_RE.test(right.findings.trim());

  const deptA = left.department ? normalizeTitleStem(left.department) : '';
  const deptB = right.department ? normalizeTitleStem(right.department) : '';
  const partA = left.bodyPart ? normalizeTitleStem(left.bodyPart) : '';
  const partB = right.bodyPart ? normalizeTitleStem(right.bodyPart) : '';
  const sameDept = Boolean(deptA && deptB && deptA === deptB);
  const sameBodyPart = Boolean(partA && partB && (partA === partB || partA.includes(partB) || partB.includes(partA)));
  if (partA && partB && !sameBodyPart) return false;
  if (left.kind !== right.kind && left.kind !== 'other' && right.kind !== 'other' && !hasContTag) return false;

  const leftF = left.findings.trim();
  const rightF = right.findings.trim();
  const maxOverlap = Math.min(80, leftF.length, rightF.length);
  let hasTextOverlap = false;
  for (let len = maxOverlap; len >= 4; len -= 1) {
    if (leftF.endsWith(rightF.slice(0, len))) {
      hasTextOverlap = true;
      break;
    }
  }

  // 若前后两条均已有独立完整诊断印象，除非显式续页或文本拼接重叠，否则视为两次独立检查
  if (left.impression?.trim() && right.impression?.trim() && !hasContTag && !hasTextOverlap) {
    return false;
  }

  if (hasContTag && (sameBodyPart || sameDept || right.kind === left.kind || hasSharedTitleStem(left.title, rightTitleClean) || !SENTENCE_END_RE.test(leftF))) {
    return true;
  }

  if (hasTextOverlap) return true;

  if (rightStartsMidSentence && (sameBodyPart || sameDept || right.kind === left.kind)) {
    return true;
  }

  return (
    leftExplicitTruncation
    && !left.impression
    && Object.keys(left.keyMetrics).length === 0
    && !SENTENCE_END_RE.test(leftF)
    && (hasSharedTitleStem(left.title, rightTitleClean) || hasSharedBodyToken(left.title, rightTitleClean) || (sameDept && sameBodyPart))
  );
}

/** 将跨页表头截断残片与跨页正文劈裂条目无损合并成完整跨页记录（支撑链式跨 3 页合并） */
export function reconcileCrossPageClinicalFindings(
  items: readonly ExtractedClinicalFinding[]
): ExtractedClinicalFinding[] {
  let result = items.map((item) => ({ ...item }));
  let changed = true;

  while (changed) {
    changed = false;
    const mergedIndices = new Set<number>();

    for (let i = 0; i < result.length; i += 1) {
      if (mergedIndices.has(i)) continue;
      const left = result[i]!;
      const leftEnd = left.endPage ?? left.startPage;

      // Case A: 页底短表头残片 + 下一页完整条目
      const isDanglingStub =
        left.needsAttention === true
        && !left.impression
        && !left.recommendations
        && Object.keys(left.keyMetrics).length === 0
        && left.findings.trim().length <= 24;

      if (isDanglingStub) {
        const matchIdx = result.findIndex((candidate, j) => {
          if (j === i || mergedIndices.has(j)) return false;
          if (candidate.startPage !== leftEnd + 1) return false;
          if (hasLateralityOrDateConflict(left, candidate)) return false;
          const candidateSubstantive =
            !candidate.needsAttention
            && (candidate.findings.trim().length >= 24 || Boolean(candidate.impression));
          if (!candidateSubstantive) return false;
          const deptA = left.department ? normalizeTitleStem(left.department) : '';
          const deptB = candidate.department ? normalizeTitleStem(candidate.department) : '';
          const sameDept = Boolean(deptA && deptB && deptA === deptB);
          return sameDept || hasSharedTitleStem(left.title, candidate.title);
        });

        if (matchIdx !== -1) {
          const target = result[matchIdx]!;
          result[matchIdx] = {
            ...target,
            startPage: Math.min(left.startPage, target.startPage),
            endPage: target.endPage ?? target.startPage
          };
          mergedIndices.add(i);
          changed = true;
          continue;
        }
      }

      // Case B: 前页末尾带完整核心所见但句末截断/缺小结 + 后页接续条目
      const contIdx = result.findIndex(
        (candidate, j) => j !== i && !mergedIndices.has(j) && canMergeSubstantiveCrossPage(left, candidate)
      );
      if (contIdx !== -1) {
        const right = result[contIdx]!;
        const leftIsFallbackTitle = left.title.trim() === '临床记录（待核对）';
        const rightIsContTitle = CONTINUATION_TITLE_RE.test(right.title.trim());
        const mergedTitle = leftIsFallbackTitle && !rightIsContTitle ? right.title : left.title;
        const leftHasOtherAttention =
          left.needsAttention === true
          && Boolean(left.attentionReason)
          && !TRUNCATION_REASON_RE.test(left.attentionReason!);
        const rightHasOtherAttention =
          right.needsAttention === true
          && Boolean(right.attentionReason)
          && !TRUNCATION_REASON_RE.test(right.attentionReason!);
        const preservedAttentionReason = leftHasOtherAttention && rightHasOtherAttention
          ? `${left.attentionReason}；${right.attentionReason}`
          : (leftHasOtherAttention ? left.attentionReason : (rightHasOtherAttention ? right.attentionReason : null));

        result[i] = {
          ...left,
          title: mergedTitle,
          department: left.department ?? right.department,
          bodyPart: left.bodyPart ?? right.bodyPart,
          examDate: left.examDate ?? right.examDate,
          startPage: Math.min(left.startPage, right.startPage),
          endPage: Math.max(leftEnd, right.endPage ?? right.startPage),
          findings: joinCrossPageTextLossless(left.findings, right.findings),
          impression: mergeNarrativeTextField(left.impression, right.impression),
          recommendations: mergeNarrativeTextField(left.recommendations, right.recommendations),
          keyMetrics: { ...left.keyMetrics, ...right.keyMetrics },
          severityHint: SEVERITY_RANK[right.severityHint] > SEVERITY_RANK[left.severityHint] ? right.severityHint : left.severityHint,
          needsAttention: leftHasOtherAttention || rightHasOtherAttention,
          attentionReason: preservedAttentionReason
        };
        mergedIndices.add(contIdx);
        changed = true;
      }
    }

    if (changed) {
      result = result.filter((_, idx) => !mergedIndices.has(idx));
    }
  }

  return result;
}

export const reconcileCrossPageClinicalStubs = reconcileCrossPageClinicalFindings;

/** 识别相邻提取批次边界处（仅针对跨批衔接处）存在截断/待核信号的页缝对 */
export function findBrokenBatchSeams(
  batches: readonly PageBatch[],
  batchOutputs: ReadonlyArray<readonly ChunkExtractionOutput[]>
): Array<{ leftPage: number; rightPage: number }> {
  const seams: Array<{ leftPage: number; rightPage: number }> = [];
  const seen = new Set<string>();

  for (let i = 0; i < batches.length - 1; i += 1) {
    const leftBatch = batches[i]!;
    const rightBatch = batches[i + 1]!;
    if (leftBatch.nativeTextOnly || rightBatch.nativeTextOnly) continue;
    const leftPage = leftBatch.endPage;
    const rightPage = rightBatch.startPage;
    if (rightPage !== leftPage + 1) continue;

    const leftFindings = (batchOutputs[i] ?? []).flatMap((c) => c.clinicalFindings);
    const rightFindings = (batchOutputs[i + 1] ?? []).flatMap((c) => c.clinicalFindings);
    const leftLabs = (batchOutputs[i] ?? []).flatMap((c) => c.labResults);
    const rightLabs = (batchOutputs[i + 1] ?? []).flatMap((c) => c.labResults);

    const leftBroken = leftFindings.some((f) => {
      const fEnd = f.endPage ?? f.startPage;
      if (fEnd !== leftPage) return false;
      return f.needsAttention === true || (!f.impression && !SENTENCE_END_RE.test(f.findings.trim()));
    });

    const rightBroken = rightFindings.some((f) => {
      if (f.startPage !== rightPage) return false;
      return f.needsAttention === true
        || CONTINUATION_TITLE_RE.test(f.title.trim())
        || MID_SENTENCE_START_RE.test(f.findings.trim());
    });

    const labBroken = [...leftLabs, ...rightLabs].some(
      (l) =>
        (l.pageNumber === leftPage || l.pageNumber === rightPage)
        && l.needsAttention === true
        && (l.valueText.trim() === '待核对' || LAB_SEAM_REASON_RE.test(l.attentionReason ?? ''))
    );

    if (leftBroken || rightBroken || labBroken) {
      const key = `${leftPage}-${rightPage}`;
      if (!seen.has(key)) {
        seen.add(key);
        seams.push({ leftPage, rightPage });
      }
    }
  }

  return seams;
}

function findingsPagesOverlap(a: ExtractedClinicalFinding, b: ExtractedClinicalFinding): boolean {
  const aEnd = a.endPage ?? a.startPage;
  const bEnd = b.endPage ?? b.startPage;
  return a.startPage <= bEnd && aEnd >= b.startPage;
}

function normalizeMetricVal(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
}

function normalizeClauseForContainment(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase().replace(/[\s，。；、：！？,.!?;:（）()[\]【】]/g, '');
}

const PROSE_MEASUREMENT_RE =
  /(?<![0-9.])\d+(?:\.\d+)?(?:\s*[×xX*/]\s*\d+(?:\.\d+)?){0,2}\s*(?:mmhg|mmol|umol|μmol|nmol|pmol|fmol|miu|uiu|kpa|bpm|mm|cm|ml|dl|mg|ug|μg|ng|pg|kg|iu|ku|hu|ms|hz|fl|meq|u|g|l|%|次\/分|毫米|厘米|毫升|微克|毫克|度)(?:\s*\/\s*(?:dl|ml|l|min|s|h|kg|m2|m²|mm3|mm³|ul|μl|分|秒|天|日))?(?![a-zA-Z/μµ%])/gi;

function normalizeProseMeasurement(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[×*]/g, 'x');
}

function extractProseMeasurementList(text: string): string[] {
  const matches = text.normalize('NFKC').match(PROSE_MEASUREMENT_RE) ?? [];
  return matches.map(normalizeProseMeasurement).filter(Boolean);
}

function isOrderedSubsequence(needles: readonly string[], haystack: readonly string[]): boolean {
  if (needles.length === 0) return true;
  let idx = 0;
  for (const item of haystack) {
    if (item === needles[idx]) {
      idx += 1;
      if (idx === needles.length) return true;
    }
  }
  return false;
}

/** 分句级主数值锁：候选分句须以原主数值序列开头，允许后补（如“既往 3 mm”），禁止前插改写主值 */
function startsWithMeasurements(needles: readonly string[], haystack: readonly string[]): boolean {
  if (needles.length === 0) return true;
  if (haystack.length < needles.length) return false;
  for (let i = 0; i < needles.length; i += 1) {
    if (haystack[i] !== needles[i]) return false;
  }
  return true;
}

const CLAUSE_ANCHOR_STOPWORDS = new Set([
  'the', 'and', 'with', 'for', 'from', 'that', 'this', 'into', 'diameter', 'size', 'about', 'around', 'page',
  '可见', '显示', '提示', '考虑', '建议', '复查', '随访', '边界', '清晰', '大小', '直径', '约', '左右', '双侧'
]);

function extractClauseAnchors(clauseText: string): string[] {
  const stripped = clauseText.normalize('NFKC').replace(PROSE_MEASUREMENT_RE, ' ');
  const cjkParts = stripped
    .split(/[^\u4e00-\u9fff]+/)
    .flatMap((seg) => seg.split(/[见呈伴有系为约]/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !CLAUSE_ANCHOR_STOPWORDS.has(s));
  const enParts = (stripped.toLowerCase().match(/[a-z]{3,}/g) ?? [])
    .filter((w) => !CLAUSE_ANCHOR_STOPWORDS.has(w));
  return [...new Set([...cjkParts, ...enParts])];
}

const LESION_CONJUNCTION_RE = /(?:以及|同时|伴有|合并|另见|余见|与|和|及|并|伴|、|\band\b|&)/gi;
const CONTINUATION_AFTER_MEASUREMENT_RE =
  /^(?:[（([【]|(?:既往|较前|上次|此前|原|去年|前年|约|×|x|X|\*|-|~|～|至|到|\/|mm|cm))/i;

function computePairedBracketDepths(text: string): number[] {
  const depths = new Array<number>(text.length).fill(0);
  const diff = new Array<number>(text.length + 1).fill(0);
  const stack: Array<{ closeChar: string; openIdx: number }> = [];
  const pairs: Record<string, string> = { '(': ')', '（': '）', '[': ']', '【': '】' };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch in pairs) {
      stack.push({ closeChar: pairs[ch]!, openIdx: i });
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k]!.closeChar === ch) {
          const { openIdx } = stack[k]!;
          stack.splice(k, 1);
          if (i > openIdx + 1) {
            diff[openIdx + 1] = (diff[openIdx + 1] ?? 0) + 1;
            diff[i] = (diff[i] ?? 0) - 1;
          }
          break;
        }
      }
    }
  }
  let running = 0;
  for (let i = 0; i < text.length; i += 1) {
    running += diff[i]!;
    depths[i] = Math.max(0, running);
  }
  return depths;
}

const OUTER_CLAUSE_PUNCTUATION_RE = /[，,。；;！!？?\n]/;

function splitOuterPunctuation(text: string): string[] {
  const depths = computePairedBracketDepths(text);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ((depths[i] ?? 0) !== 0) continue;
    const ch = text[i]!;
    const isNonDecimalDot =
      ch === '.'
      && !(i > 0 && /\d/.test(text[i - 1]!) && i + 1 < text.length && /\d/.test(text[i + 1]!));
    if (OUTER_CLAUSE_PUNCTUATION_RE.test(ch) || isNonDecimalDot) {
      const piece = text.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function advancePastTrailingBrackets(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  const open = text[i];
  if (open !== '(' && open !== '（' && open !== '[' && open !== '【') {
    return pos;
  }
  let depth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      depth -= 1;
      if (depth <= 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return pos;
}

function splitByOuterConjunction(segment: string): string[] {
  if (extractProseMeasurementList(segment).length < 2) return [segment];
  const depths = computePairedBracketDepths(segment);
  LESION_CONJUNCTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LESION_CONJUNCTION_RE.exec(segment)) !== null) {
    if ((depths[match.index] ?? 0) !== 0) continue;
    const left = segment.slice(0, match.index).trim();
    const right = segment.slice(match.index + match[0].length).trim();
    if (!left || !right) continue;
    if (
      extractProseMeasurementList(left).length > 0
      && extractClauseAnchors(left).length > 0
      && extractProseMeasurementList(right).length > 0
      && extractClauseAnchors(right).length > 0
    ) {
      return [left, ...splitByOuterConjunction(right)];
    }
  }
  return [segment];
}

function splitByMeasurementBoundary(segment: string): string[] {
  if (extractProseMeasurementList(segment).length < 2) return [segment];
  const depths = computePairedBracketDepths(segment);
  const measRe = new RegExp(PROSE_MEASUREMENT_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = measRe.exec(segment)) !== null) {
    if ((depths[match.index] ?? 0) !== 0) continue;
    const cutPos = advancePastTrailingBrackets(segment, match.index + match[0].length);
    const left = segment.slice(0, cutPos).trim();
    const right = segment.slice(cutPos).trim();
    if (!left || !right) continue;
    if (CONTINUATION_AFTER_MEASUREMENT_RE.test(right)) continue;
    if (
      extractProseMeasurementList(left).length > 0
      && extractClauseAnchors(left).length > 0
      && extractProseMeasurementList(right).length > 0
      && extractClauseAnchors(right).length > 0
    ) {
      return [left, ...splitByMeasurementBoundary(right)];
    }
  }
  return [segment];
}

/** 把同句内“右肺上叶结节 4 mm 与左肺下叶结节 9 mm”拆分为独立病灶子句；共有数值合并表述因单侧缺值或缺锚点而保持整句不拆 */
function splitMultiLesionClause(clause: string): string[] {
  return splitByOuterConjunction(clause).flatMap((part) => splitByMeasurementBoundary(part));
}

function groupClinicalClausesWithMeasurements(text: string): Array<{
  normText: string;
  anchors: string[];
  measurements: string[];
}> {
  const rawClauses = splitOuterPunctuation(text.normalize('NFKC'))
    .flatMap((c) => splitMultiLesionClause(c));
  const groups: Array<{ raw: string; anchors: string[]; measurements: string[] }> = [];
  for (const raw of rawClauses) {
    const anchors = extractClauseAnchors(raw);
    const measurements = extractProseMeasurementList(raw);
    // 无独立解剖/病灶锚点的修饰分句（如“，约 4 mm”）并入前一条有锚点分句
    if (anchors.length === 0 && measurements.length > 0 && groups.length > 0) {
      const prev = groups[groups.length - 1]!;
      prev.raw = `${prev.raw} ${raw}`;
      prev.measurements.push(...measurements);
    } else {
      groups.push({ raw, anchors, measurements });
    }
  }
  return groups.map((g) => ({
    normText: g.raw.toLowerCase().replace(/\s+/g, ''),
    anchors: g.anchors,
    measurements: g.measurements
  }));
}

function recommendationPreserved(origRec: string | null, candRec: string | null): boolean {
  const origClean = origRec?.trim() ?? '';
  if (!origClean) return true;
  const candClean = candRec?.trim() ?? '';
  if (!candClean) return false;
  return normalizeClauseForContainment(candClean).includes(normalizeClauseForContainment(origClean));
}

const ANON_FRAGMENT_TITLE_RE = /^(?:临床记录（待核对）|接上页|续上页|续页)$/;

function isValidClinicalReplacement(
  orig: ExtractedClinicalFinding,
  cand: ExtractedClinicalFinding
): boolean {
  const isFragment =
    ANON_FRAGMENT_TITLE_RE.test(orig.title.trim())
    || CONTINUATION_TITLE_RE.test(orig.title.trim())
    || MID_SENTENCE_START_RE.test(orig.findings.trim());
  const origComplete = !isFragment && !orig.needsAttention && hasSubstantiveClinicalContent(orig);
  if (!origComplete) return true;
  if (cand.needsAttention === true) return false;
  if (orig.impression?.trim()) {
    if (!cand.impression?.trim()) return false;
    if (!normalizeClauseForContainment(cand.impression).includes(normalizeClauseForContainment(orig.impression))) {
      return false;
    }
  }
  if (!recommendationPreserved(orig.recommendations, cand.recommendations)) return false;
  const origMetricEntries = Object.entries(orig.keyMetrics).filter(([, v]) => Boolean(v?.trim()));
  if (origMetricEntries.length > 0) {
    const candMetricsByStem = new Map<string, string>();
    for (const [k, v] of Object.entries(cand.keyMetrics)) {
      if (v?.trim()) {
        candMetricsByStem.set(normalizeTitleStem(k), normalizeMetricVal(v));
      }
    }
    for (const [k, v] of origMetricEntries) {
      const stem = normalizeTitleStem(k);
      const candVal = candMetricsByStem.get(stem);
      if (!candVal || candVal !== normalizeMetricVal(v)) return false;
    }
  }
  // 即使原记录未单独填入 keyMetrics，所见/印象中的带单位测量数值（含复合单位 mg/dL 与多病灶对应关系）也不得被跨页候选改写、丢失或张冠李戴
  const origProseText = `${orig.findings} ${orig.impression ?? ''}`;
  const origMeasurements = extractProseMeasurementList(origProseText);
  if (origMeasurements.length > 0) {
    const candProseAndMetrics = `${cand.findings} ${cand.impression ?? ''} ${Object.values(cand.keyMetrics).filter(Boolean).join(' ')}`;
    const candMeasurements = extractProseMeasurementList(candProseAndMetrics);
    if (!isOrderedSubsequence(origMeasurements, candMeasurements)) {
      return false;
    }
    const origGroups = groupClinicalClausesWithMeasurements(orig.findings).filter((g) => g.measurements.length > 0 && g.anchors.length > 0);
    if (origGroups.length > 0) {
      const candFindingsGroups = groupClinicalClausesWithMeasurements(cand.findings);
      const candFindingsNorm = cand.findings.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
      const anchorGroupCount = new Map<string, number>();
      for (const og of origGroups) {
        for (const a of og.anchors) {
          anchorGroupCount.set(a, (anchorGroupCount.get(a) ?? 0) + 1);
        }
      }
      const requiredAnchorsList = origGroups.map((og) => {
        const distinct = og.anchors.filter((a) => anchorGroupCount.get(a) === 1);
        return distinct.length > 0 ? distinct : og.anchors;
      });

      // 统一按原文病灶顺序 1-对-1 对齐，并锁定首现带数值分句的主值前缀（既支持同部位共锚点多病灶，也阻止主值被改写后借后文或括号内旧值蒙混通过）
      let prevCandIdx = -1;
      for (let i = 0; i < origGroups.length; i += 1) {
        const origGroup = origGroups[i]!;
        const requiredAnchors = requiredAnchorsList[i]!;
        const presentRequired = requiredAnchors.filter((a) => candFindingsNorm.includes(a));
        if (presentRequired.length === 0) {
          return false;
        }
        const otherDistinctAnchors = requiredAnchorsList.flatMap((list, idx) =>
          idx === i ? [] : list.filter((a) => !origGroup.anchors.includes(a))
        );

        let matchedIdx = -1;
        for (let j = prevCandIdx + 1; j < candFindingsGroups.length; j += 1) {
          const cg = candFindingsGroups[j]!;
          if (cg.measurements.length === 0) continue;
          const mixesOtherLesion = otherDistinctAnchors.some((oa) => cg.normText.includes(oa));
          if (mixesOtherLesion) continue;
          const hasAllPresent = presentRequired.every((a) => cg.normText.includes(a));
          if (!hasAllPresent) continue;
          if (startsWithMeasurements(origGroup.measurements, cg.measurements)) {
            matchedIdx = j;
            break;
          }
          // 命中同病灶锚点的首个带数值分句主值已遭篡改（如“右肺上叶结节 9 mm。对照前片，右肺上叶结节原为 4 mm。”），直接拒绝
          return false;
        }
        if (matchedIdx < 0) {
          return false;
        }
        prevCandIdx = matchedIdx;
      }
    }
  }
  if (cand.findings.trim().length < Math.floor(orig.findings.trim().length * 0.6)) return false;
  const origEnd = orig.endPage ?? orig.startPage;
  const candEnd = cand.endPage ?? cand.startPage;
  // 完整记录只允许被“真正向跨页扩展页码跨度”的融合结果替换，禁止同页候选覆盖已完整记录
  if ((candEnd - cand.startPage) <= (origEnd - orig.startPage)) return false;
  if (cand.startPage > orig.startPage || candEnd < origEnd) return false;
  return true;
}

function clinicalMatchesForSeam(a: ExtractedClinicalFinding, b: ExtractedClinicalFinding): boolean {
  if (hasLateralityOrDateConflict(a, b)) return false;
  // 已完整提取的条目只允许与存在物理页重叠的候选结果匹配，防止后页残片误顶前页完整记录
  const aComplete = !a.needsAttention && hasSubstantiveClinicalContent(a);
  const bComplete = !b.needsAttention && hasSubstantiveClinicalContent(b);
  if ((aComplete || bComplete) && !findingsPagesOverlap(a, b)) {
    return false;
  }
  const partA = a.bodyPart ? normalizeTitleStem(a.bodyPart) : '';
  const partB = b.bodyPart ? normalizeTitleStem(b.bodyPart) : '';
  if (partA && partB && !(partA === partB || partA.includes(partB) || partB.includes(partA))) {
    return false;
  }
  const deptMatch = Boolean(
    a.department && b.department
    && normalizeTitleStem(a.department) === normalizeTitleStem(b.department)
    && partA && partB
  );
  const stripLeadPunct = (s: string) => s.trim().replace(/^[；，。、：\s]+/, '');
  const aSnippet = stripLeadPunct(a.findings).slice(0, 20);
  const bSnippet = stripLeadPunct(b.findings).slice(0, 20);
  const aCleanBody = stripLeadPunct(a.findings);
  const bCleanBody = stripLeadPunct(b.findings);
  const snippetOverlap =
    (aSnippet.length >= 6 && bCleanBody.includes(aSnippet))
    || (bSnippet.length >= 6 && aCleanBody.includes(bSnippet));
  const anonContRe = /^(?:临床记录（待核对）|接上页|续上页|续页)$/;
  const aAnonOrMid =
    anonContRe.test(a.title.trim())
    || MID_SENTENCE_START_RE.test(a.findings.trim());
  const bAnonOrMid =
    anonContRe.test(b.title.trim())
    || MID_SENTENCE_START_RE.test(b.findings.trim());
  const sameSpanContinuation =
    (aAnonOrMid || bAnonOrMid)
    && findingsPagesOverlap(a, b)
    && (a.kind === b.kind || a.kind === 'other' || b.kind === 'other');
  return hasSharedTitleStem(stripContinuationTag(a.title), stripContinuationTag(b.title))
    || deptMatch
    || snippetOverlap
    || sameSpanContinuation;
}

function labMatchesForSeamReplacement(
  orig: ExtractedLabResult,
  candidate: ExtractedLabResult,
  requireExactDateMatch: boolean
): boolean {
  if (normalizeTitleStem(orig.rawName) !== normalizeTitleStem(candidate.rawName)) return false;
  const origSpec = (orig.specimen ?? '').trim();
  const candSpec = (candidate.specimen ?? '').trim();
  // 有明确标本的待核记录绝不允许被缺标本或异标本的候选顶掉删除
  if (origSpec && !candSpec) return false;
  if (origSpec && candSpec && origSpec !== candSpec) return false;
  const origDate = (orig.examDate ?? '').trim();
  const candDate = (candidate.examDate ?? '').trim();
  // 有明确日期的待核项绝不允许被缺日期的候选顶掉删除
  if (origDate && !candDate) return false;
  if (requireExactDateMatch) {
    return origDate === candDate;
  }
  if (origDate && candDate && origDate !== candDate) return false;
  return true;
}

function makeLabDedupeKey(lab: ExtractedLabResult): string {
  return `${lab.pageNumber}:${normalizeTitleStem(lab.rawName)}:${(lab.specimen ?? '').trim()}:${(lab.examDate ?? '').trim()}`;
}

function normalizeLabValueForCleanMatch(raw: string): string {
  const parsed = parseLabValueWithComparator(raw);
  if (parsed.numericValue !== null && Number.isFinite(parsed.numericValue)) {
    return `${parsed.comparator ?? ''}:${parsed.numericValue}`;
  }
  return normalizeMetricVal(raw);
}

/** 将两页定点融合结果无损回填至 chunkOutputs，仅精确替换匹配上的不完整条目，保留未重读到或无替代品的既有完整条目 */
export function mergeSeamFusionChunk(params: {
  chunkOutputs: readonly ChunkExtractionOutput[];
  seamLeftPage: number;
  seamRightPage: number;
  seamOutput: ChunkExtractionOutput;
}): ChunkExtractionOutput[] {
  const { chunkOutputs, seamLeftPage, seamRightPage, seamOutput } = params;
  const seamPageSet = new Set([seamLeftPage, seamRightPage]);
  const isInsideSeamFinding = (f: ExtractedClinicalFinding): boolean =>
    f.startPage >= seamLeftPage && (f.endPage ?? f.startPage) <= seamRightPage;

  const outerPreservedFindings = chunkOutputs
    .flatMap((c) => c.clinicalFindings)
    .filter((f) => !isInsideSeamFinding(f) && (f.endPage ?? f.startPage) >= seamLeftPage && f.startPage <= seamRightPage);

  const insideOriginalFindings = chunkOutputs
    .flatMap((c) => c.clinicalFindings)
    .filter((f) => isInsideSeamFinding(f));

  const filteredSeamFindings = seamOutput.clinicalFindings.filter((sf) => {
    if (!isInsideSeamFinding(sf)) return false;
    if (!hasSubstantiveClinicalContent(sf) && !sf.needsAttention) return false;
    const duplicatesOuter = outerPreservedFindings.some((outer) => clinicalMatchesForSeam(sf, outer));
    if (duplicatesOuter) return false;

    const looksLikeOuterLeftEdgeTail =
      sf.startPage === seamLeftPage
      && (MID_SENTENCE_START_RE.test(sf.findings.trim()) || CONTINUATION_TITLE_RE.test(sf.title.trim()))
      && outerPreservedFindings.some((outer) => outer.startPage < seamLeftPage);
    if (looksLikeOuterLeftEdgeTail) return false;

    const looksLikeOuterRightEdgeHead =
      (sf.endPage ?? sf.startPage) === seamRightPage
      && sf.needsAttention === true
      && outerPreservedFindings.some((outer) => (outer.endPage ?? outer.startPage) > seamRightPage);
    if (looksLikeOuterRightEdgeHead) return false;

    // 若 seam 候选同页撞上既有完整记录但信息反而退化/标待核，丢弃劣化副本保留原完整记录
    const conflictsWithKeptOrig = insideOriginalFindings.some(
      (orig) => clinicalMatchesForSeam(orig, sf) && !isValidClinicalReplacement(orig, sf)
    );
    if (conflictsWithKeptOrig) return false;

    return true;
  });

  // 统计接缝两页内同名同标本是否存在多日期，并登记已有非待核记录多重集，防止已有干净副本被拿去顶删同页另一条待核记录
  const dateVariantsBySeamItem = new Map<string, Set<string>>();
  const nonPendingExistingKeys = new Set<string>();
  const cleanExactCounts = new Map<string, number>();
  for (const l of [...chunkOutputs.flatMap((c) => c.labResults), ...seamOutput.labResults]) {
    if (!seamPageSet.has(l.pageNumber)) continue;
    const seamItemKey = `${normalizeTitleStem(l.rawName)}:${(l.specimen ?? '').trim()}`;
    const set = dateVariantsBySeamItem.get(seamItemKey) ?? new Set<string>();
    const d = (l.examDate ?? '').trim();
    if (d) set.add(d);
    dateVariantsBySeamItem.set(seamItemKey, set);
  }
  for (const l of chunkOutputs.flatMap((c) => c.labResults)) {
    if (!seamPageSet.has(l.pageNumber)) continue;
    const isPending = l.needsAttention === true && (l.valueText.trim() === '待核对' || LAB_SEAM_REASON_RE.test(l.attentionReason ?? ''));
    if (!isPending) {
      const baseKey = makeLabDedupeKey(l);
      nonPendingExistingKeys.add(baseKey);
      const exactKey = `${baseKey}::${normalizeLabValueForCleanMatch(l.valueText)}`;
      cleanExactCounts.set(exactKey, (cleanExactCounts.get(exactKey) ?? 0) + 1);
    }
  }

  // 预配对仅属于重读已有干净行的 seam 候选，禁止其用来消耗同页待核行
  const alreadyPresentCleanIndices = new Set<number>();
  seamOutput.labResults.forEach((sl, sIdx) => {
    if (!seamPageSet.has(sl.pageNumber) || sl.needsAttention) return;
    const exactKey = `${makeLabDedupeKey(sl)}::${normalizeLabValueForCleanMatch(sl.valueText)}`;
    const avail = cleanExactCounts.get(exactKey) ?? 0;
    if (avail > 0) {
      cleanExactCounts.set(exactKey, avail - 1);
      alreadyPresentCleanIndices.add(sIdx);
    }
  });

  // 检验指标：保留原批次内非待核指标；仅当替代项不是既有干净行回显、确能保留入库且按 1 对 1 匹配时才删除旧待核行
  const consumedSeamLabIndices = new Set<number>();
  const existingCleanLabKeys = new Set<string>();
  const keptCleanLabsByChunk = chunkOutputs.map((chunk) =>
    chunk.labResults.filter((l) => {
      if (!seamPageSet.has(l.pageNumber)) return true;
      const seamItemKey = `${normalizeTitleStem(l.rawName)}:${(l.specimen ?? '').trim()}`;
      const hasMultipleDates = (dateVariantsBySeamItem.get(seamItemKey)?.size ?? 0) > 1;
      const shouldReplace = l.needsAttention === true && (l.valueText.trim() === '待核对' || LAB_SEAM_REASON_RE.test(l.attentionReason ?? ''));
      if (shouldReplace) {
        const matchIdx = seamOutput.labResults.findIndex(
          (sl, sIdx) =>
            !alreadyPresentCleanIndices.has(sIdx)
            && !consumedSeamLabIndices.has(sIdx)
            && seamPageSet.has(sl.pageNumber)
            && !sl.needsAttention
            && labMatchesForSeamReplacement(l, sl, hasMultipleDates)
            && (sl.pageNumber === l.pageNumber || !nonPendingExistingKeys.has(makeLabDedupeKey(sl)))
        );
        if (matchIdx >= 0) {
          consumedSeamLabIndices.add(matchIdx);
          return false;
        }
      }
      existingCleanLabKeys.add(makeLabDedupeKey(l));
      return true;
    })
  );

  const extraSeamLabs = seamOutput.labResults.filter(
    (sl, sIdx) =>
      seamPageSet.has(sl.pageNumber)
      && (
        consumedSeamLabIndices.has(sIdx)
        || (!alreadyPresentCleanIndices.has(sIdx) && !existingCleanLabKeys.has(makeLabDedupeKey(sl)))
      )
  );

  // 仅替换能与 filteredSeamFindings 精准匹配且未劣化既有完整内容的内部临床条目
  const updatedOriginals = chunkOutputs.map((chunk, idx) => ({
    ...chunk,
    clinicalFindings: chunk.clinicalFindings.filter((f) => {
      if (!isInsideSeamFinding(f)) return true;
      const hasReplacement = filteredSeamFindings.some(
        (sf) => clinicalMatchesForSeam(f, sf) && isValidClinicalReplacement(f, sf)
      );
      return !hasReplacement;
    }),
    labResults: keptCleanLabsByChunk[idx]!
  }));

  if (filteredSeamFindings.length === 0 && extraSeamLabs.length === 0) {
    return updatedOriginals;
  }

  return [
    ...updatedOriginals,
    {
      ...seamOutput,
      clinicalFindings: filteredSeamFindings,
      labResults: extraSeamLabs
    }
  ];
}

/** 提取上一页最后若干行文本，帮助跨批首页识别“续表”归属 */
export function extractPreviousPageTailHint(prepared: PreparedDocument, startPage: number): string | null {
  if (startPage <= 1) return null;
  const prevPage = prepared.pages.find((p) => p.pageNumber === startPage - 1);
  if (!prevPage?.nativeText) return null;
  const tailLines = prevPage.nativeText
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .slice(-4);
  if (tailLines.length === 0) return null;
  const joined = tailLines.join(' | ');
  return joined.length <= 220 ? joined : `${joined.slice(0, 219)}…`;
}

/** 尝试用先前拆分缓存的互不重叠子区间严格覆盖 [startPage..endPage]，拒绝交叠区间以免重复入账 */
function findCoveringCachedChunks(
  startPage: number,
  endPage: number,
  cachedList: ReadonlyArray<{ startPage: number; endPage: number; output: ChunkExtractionOutput }>
): ChunkExtractionOutput[] | null {
  const relevant = cachedList.filter((c) => c.startPage >= startPage && c.endPage <= endPage && c.endPage >= c.startPage);
  const dp = new Map<number, ChunkExtractionOutput[]>();
  dp.set(startPage - 1, []);
  for (let p = startPage - 1; p < endPage; p += 1) {
    const base = dp.get(p);
    if (!base) continue;
    for (const item of relevant) {
      if (item.startPage !== p + 1) continue;
      const next = [...base, item.output];
      const existing = dp.get(item.endPage);
      if (!existing || next.length < existing.length) {
        dp.set(item.endPage, next);
      }
    }
  }
  return dp.get(endPage) ?? null;
}

function countCallsFromError(err: unknown): number {
  if (err instanceof ModelError && err.httpCallsMade !== undefined) return err.httpCallsMade;
  return 1;
}

const PHOTO_VERIFY_DOC_TYPES = new Set(['imaging', 'pathology', 'discharge', 'outpatient']);

/** 结合成员出生年份与原件印制年龄交叉校验检查日期年份（相差 >= 2 年视为可疑） */
export function hasAgeYearMismatch(meta: DocumentMeta, birthYear?: number | null): boolean {
  if (!birthYear || !meta.patientAge || !meta.examDate) return false;
  const yearMatch = /^(\d{4})/.exec(meta.examDate.trim());
  const ageMatch = /(\d{1,3})/.exec(meta.patientAge.trim());
  if (!yearMatch || !ageMatch) return false;
  const examYear = Number.parseInt(yearMatch[1]!, 10);
  const age = Number.parseInt(ageMatch[1]!, 10);
  if (!Number.isFinite(examYear) || !Number.isFinite(age) || age <= 0 || age >= 120) return false;
  const expectedYear = birthYear + age;
  return Math.abs(examYear - expectedYear) >= 2;
}

/** 仅对无 PDF 文字层的 1～2 页纯照片/截图（关键影像/病理/待核/年龄日期冲突）触发高阶视觉复核 */
export function shouldProVerifyPhotoBatch(
  batch: PageBatch,
  output: ChunkExtractionOutput,
  birthYear?: number | null
): boolean {
  if (batch.nativeTextOnly || batch.pages.length === 0 || batch.pages.length > 2) return false;
  if (batch.pages.some((p) => Boolean(p.nativeText))) return false;
  const hasCriticalClinical = output.isMedicalDocument
    && (PHOTO_VERIFY_DOC_TYPES.has(output.documentMeta.docType) || output.clinicalFindings.length > 0);
  const hasAttention = output.labResults.some((l) => l.needsAttention)
    || output.clinicalFindings.some((f) => f.needsAttention);
  return hasCriticalClinical || hasAttention || hasAgeYearMismatch(output.documentMeta, birthYear);
}

function flagAgeDateMismatch(output: ChunkExtractionOutput, birthYear?: number | null): ChunkExtractionOutput {
  if (!hasAgeYearMismatch(output.documentMeta, birthYear)) return output;
  const reason = '检查日期年份与年龄/出生年份推算偏差较大，请对照原图核对';
  if (output.clinicalFindings.length > 0) {
    return {
      ...output,
      clinicalFindings: output.clinicalFindings.map((f, idx) =>
        idx === 0 ? { ...f, needsAttention: true, attentionReason: f.attentionReason ?? reason } : f
      )
    };
  }
  if (output.labResults.length > 0) {
    return {
      ...output,
      labResults: output.labResults.map((l, idx) =>
        idx === 0 ? { ...l, needsAttention: true, attentionReason: l.attentionReason ?? reason } : l
      )
    };
  }
  return output;
}

/** 为 1～2 页纯拍照图片裁切顶部 22% 页眉与底部 22% 页脚局部放大图，帮助高阶视觉模型辨认边缘小字检查日期 */
export async function buildHeaderFooterCrops(
  pages: readonly PreparedPage[],
  tempDir: string
): Promise<ModelImageInput[]> {
  const crops: ModelImageInput[] = [];
  for (const page of pages) {
    if (!existsSync(page.imagePath)) continue;
    try {
      const buf = await readFile(page.imagePath);
      const img = await loadImage(buf);
      if (img.width <= 0 || img.height < 600) continue;

      const bands = [
        { name: `header-p${page.pageNumber}.jpg`, y: 0, h: Math.max(1, Math.round(img.height * 0.22)) },
        {
          name: `footer-p${page.pageNumber}.jpg`,
          y: Math.floor(img.height * 0.78),
          h: Math.max(1, img.height - Math.floor(img.height * 0.78))
        }
      ];

      for (const band of bands) {
        const canvas = createCanvas(img.width, band.h);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, img.width, band.h);
        ctx.drawImage(img, 0, band.y, img.width, band.h, 0, 0, img.width, band.h);
        const outPath = join(tempDir, band.name);
        await writeFile(outPath, canvas.toBuffer('image/jpeg', 94), { mode: 0o600 });
        crops.push({
          path: outPath,
          mimeType: 'image/jpeg',
          pageNumber: page.pageNumber
        });
      }
    } catch {
      // 单测虚拟路径或解码异常时静默跳过局部裁切，保留全页原图发送
    }
  }
  return crops;
}

function buildExtractionModelCacheKey(client: ModelClient, modelOverride?: string): string {
  const modelName = modelOverride?.trim() || client.modelId?.trim();
  return modelName ? `${client.channelKey}::${modelName}` : client.channelKey;
}

async function maybeVerifyPhotoBatch(params: {
  prepared: PreparedDocument;
  documentRef: string;
  batch: PageBatch;
  primaryAligned: ChunkExtractionOutput;
  client: ModelClient;
  modelIdKey: string;
  expectedBirthYear?: number | null;
  verifyClient?: ModelClient;
  verifyModelOverride?: string;
  schedule: ExtractionTaskRunner;
  getCachedChunk?: ChunkCacheLookup;
  saveCachedChunk?: ChunkCacheSave;
  abortController: AbortController;
  trackedCalls: number;
  trackedAttempts: number;
}): Promise<{ output: ChunkExtractionOutput; callsMade: number; maxAttempts: number }> {
  let { trackedCalls, trackedAttempts } = params;
  let finalOutput = params.primaryAligned;
  const vClient = params.verifyClient ?? params.client;
  const vBaseKey = buildExtractionModelCacheKey(vClient, params.verifyModelOverride);
  const canVerifyWithPro = Boolean(params.verifyClient || params.verifyModelOverride)
    && vBaseKey !== params.modelIdKey
    && shouldProVerifyPhotoBatch(params.batch, params.primaryAligned, params.expectedBirthYear);

  if (canVerifyWithPro && !params.abortController.signal.aborted) {
    const vModelKey = `${vBaseKey}::verify-hf`;
    let verifiedChunk: ChunkExtractionOutput | null = null;
    if (params.getCachedChunk) {
      verifiedChunk = await params.getCachedChunk({
        documentId: params.prepared.documentId,
        sourceSha256: params.prepared.sha256,
        modelId: vModelKey,
        startPage: params.batch.startPage,
        endPage: params.batch.endPage,
        promptVersion: EXTRACTION_PROMPT_VERSION
      });
    }
    if (!verifiedChunk) {
      const tempDir = await mkdtemp(join(tmpdir(), 'v4-hf-'));
      try {
        const fullImages: ModelImageInput[] = params.batch.pages.map((p) => ({
          path: p.imagePath,
          mimeType: p.mediaType,
          pageNumber: p.pageNumber
        }));
        const cropImages = await buildHeaderFooterCrops(params.batch.pages, tempDir);
        const verifyImages = [...fullImages, ...cropImages];
        const previousPageTailHint = extractPreviousPageTailHint(params.prepared, params.batch.startPage);
        const baseUserPrompt = buildExtractionUserPrompt({
          documentRef: params.documentRef,
          batch: params.batch,
          totalPages: params.prepared.pageCount,
          previousPageTailHint
        });
        const cropNote = cropImages.length > 0
          ? '随整页原图附带的局部横条为同一页的顶部页眉放大图与底部页脚放大图（仅用于看清页眉页脚小字日期与姓名年龄，不是新增页码，pageNumber/startPage 仍填原页码）。请以放大图中清晰可见的四位年份数字为准，逐位核对检查日期/报告日期及全部临床结论/病理印象。'
          : '请重点放大并逐位核对页眉与页脚的完整检查日期/报告日期四位年份数字（仔细区分 0/3/5/6/8/9）、受检者年龄以及全部临床结论/病理印象，若画面仅有结论无所见，请将结论同时写入 findings 与 impression。';
        const verifyRes = await params.schedule(
          () =>
            vClient.generateStructured({
              purpose: 'extract',
              systemPrompt: EXTRACTION_SYSTEM_PROMPT,
              userPrompt: `${baseUserPrompt}\n\n[高阶原图复核提示] ${cropNote}`,
              images: verifyImages,
              schema: ChunkExtractionOutputSchema,
              maxOutputTokens: 32_768,
              signal: params.abortController.signal,
              ...(params.verifyModelOverride ? { modelOverride: params.verifyModelOverride } : {})
            }),
          (attemptErr) => {
            trackedCalls += countCallsFromError(attemptErr);
            trackedAttempts += 1;
          }
        );
        trackedCalls += verifyRes.value.httpCallsMade;
        trackedAttempts = Math.max(trackedAttempts, verifyRes.attempts);
        verifiedChunk = alignChunkPageNumbers(verifyRes.value.data, params.batch);
        if (params.saveCachedChunk) {
          await params.saveCachedChunk({
            documentId: params.prepared.documentId,
            sourceSha256: params.prepared.sha256,
            modelId: vModelKey,
            startPage: params.batch.startPage,
            endPage: params.batch.endPage,
            promptVersion: EXTRACTION_PROMPT_VERSION,
            output: verifiedChunk
          });
        }
      } catch {
        // 复核失败不影响主流程，降级保留初提结果并在年份异常时提示核对
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
    if (verifiedChunk) {
      finalOutput = verifiedChunk;
    }
  }

  return {
    output: flagAgeDateMismatch(finalOutput, params.expectedBirthYear),
    callsMade: trackedCalls,
    maxAttempts: trackedAttempts
  };
}

/** 提取单个自然页组，支持断点/子区间覆盖复用、纯图高阶复核、取消传播、真实 callsMade 记账与超时/超限二分拆分 */
async function extractSingleBatchWithSplit(params: {
  prepared: PreparedDocument;
  documentRef: string;
  batch: PageBatch;
  client: ModelClient;
  modelIdKey: string;
  expectedBirthYear?: number | null;
  verifyClient?: ModelClient;
  verifyModelOverride?: string;
  schedule: ExtractionTaskRunner;
  getCachedChunk?: ChunkCacheLookup;
  cachedChunksList?: ReadonlyArray<{ startPage: number; endPage: number; output: ChunkExtractionOutput }>;
  saveCachedChunk?: ChunkCacheSave;
  modelOverride?: string;
  abortController: AbortController;
  depth?: number;
}): Promise<{ outputs: ChunkExtractionOutput[]; callsMade: number; maxAttempts: number }> {
  const {
    prepared,
    documentRef,
    batch,
    client,
    modelIdKey,
    expectedBirthYear,
    verifyClient,
    verifyModelOverride,
    schedule,
    getCachedChunk,
    cachedChunksList,
    saveCachedChunk,
    modelOverride,
    abortController,
    depth = 0
  } = params;

  if (abortController.signal.aborted) {
    throw new ExtractionRunError('ABORTED', '同文档其他页组已失败，取消当前页组请求', 0);
  }

  if (getCachedChunk) {
    const cached = await getCachedChunk({
      documentId: prepared.documentId,
      sourceSha256: prepared.sha256,
      modelId: modelIdKey,
      startPage: batch.startPage,
      endPage: batch.endPage,
      promptVersion: EXTRACTION_PROMPT_VERSION
    });
    if (cached) {
      const verified = await maybeVerifyPhotoBatch({
        prepared,
        documentRef,
        batch,
        primaryAligned: alignChunkPageNumbers(cached, batch),
        client,
        modelIdKey,
        expectedBirthYear: expectedBirthYear ?? null,
        ...(verifyClient ? { verifyClient } : {}),
        ...(verifyModelOverride ? { verifyModelOverride } : {}),
        schedule,
        getCachedChunk,
        ...(saveCachedChunk ? { saveCachedChunk } : {}),
        abortController,
        trackedCalls: 0,
        trackedAttempts: 1
      });
      return { outputs: [verified.output], callsMade: verified.callsMade, maxAttempts: verified.maxAttempts };
    }
  }

  if (cachedChunksList && cachedChunksList.length > 0) {
    const covered = findCoveringCachedChunks(batch.startPage, batch.endPage, cachedChunksList);
    if (covered) {
      return { outputs: covered, callsMade: 0, maxAttempts: 1 };
    }
  }

  const images: ModelImageInput[] = batch.pages.map((p) => ({
    path: p.imagePath,
    mimeType: p.mediaType,
    pageNumber: p.pageNumber
  }));

  let trackedCalls = 0;
  let trackedAttempts = 1;

  const previousPageTailHint = extractPreviousPageTailHint(prepared, batch.startPage);

  try {
    const { value: response, attempts } = await schedule(
      () =>
        client.generateStructured({
          purpose: 'extract',
          systemPrompt: EXTRACTION_SYSTEM_PROMPT,
          userPrompt: buildExtractionUserPrompt({
            documentRef,
            batch,
            totalPages: prepared.pageCount,
            previousPageTailHint
          }),
          images,
          schema: ChunkExtractionOutputSchema,
          maxOutputTokens: 32_768,
          signal: abortController.signal,
          ...(modelOverride ? { modelOverride } : {})
        }),
      (attemptErr) => {
        trackedCalls += countCallsFromError(attemptErr);
        trackedAttempts += 1;
      }
    );
    trackedCalls += response.httpCallsMade;
    trackedAttempts = Math.max(trackedAttempts, attempts);

    const aligned = alignChunkPageNumbers(response.data, batch);
    if (saveCachedChunk) {
      await saveCachedChunk({
        documentId: prepared.documentId,
        sourceSha256: prepared.sha256,
        modelId: modelIdKey,
        startPage: batch.startPage,
        endPage: batch.endPage,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: aligned
      });
    }

    const verified = await maybeVerifyPhotoBatch({
      prepared,
      documentRef,
      batch,
      primaryAligned: aligned,
      client,
      modelIdKey,
      expectedBirthYear: expectedBirthYear ?? null,
      ...(verifyClient ? { verifyClient } : {}),
      ...(verifyModelOverride ? { verifyModelOverride } : {}),
      schedule,
      ...(getCachedChunk ? { getCachedChunk } : {}),
      ...(saveCachedChunk ? { saveCachedChunk } : {}),
      abortController,
      trackedCalls,
      trackedAttempts
    });

    return {
      outputs: [verified.output],
      callsMade: verified.callsMade,
      maxAttempts: verified.maxAttempts
    };
  } catch (error) {
    const failedCalls = error instanceof ExtractionRunError
      ? error.callsMade
      : trackedCalls + countCallsFromError(error);

    const canSplit = error instanceof ModelError
      && (error.code === 'context_too_large' || error.code === 'timeout')
      && batch.pages.length > 1
      && depth < 3
      && !abortController.signal.aborted;

    if (!canSplit) {
      const code = error instanceof ModelError ? error.code : (error instanceof ExtractionRunError ? error.code : 'EXTRACT_FAILED');
      const safeMessage = error instanceof ModelError ? error.safeMessage : (error instanceof ExtractionRunError ? error.safeMessage : '页组提取失败');
      throw new ExtractionRunError(code, safeMessage, failedCalls, error);
    }

    const mid = Math.ceil(batch.pages.length / 2);
    const leftPages = batch.pages.slice(0, mid);
    const rightPages = batch.pages.slice(mid);
    const leftBatch: PageBatch = {
      batchIndex: batch.batchIndex,
      startPage: leftPages[0]!.pageNumber,
      endPage: leftPages[leftPages.length - 1]!.pageNumber,
      pages: leftPages
    };
    const rightBatch: PageBatch = {
      batchIndex: batch.batchIndex,
      startPage: rightPages[0]!.pageNumber,
      endPage: rightPages[rightPages.length - 1]!.pageNumber,
      pages: rightPages
    };

    const settled = await Promise.allSettled([
      extractSingleBatchWithSplit({ ...params, batch: leftBatch, depth: depth + 1 }),
      extractSingleBatchWithSplit({ ...params, batch: rightBatch, depth: depth + 1 })
    ]);

    const firstRejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (firstRejected) {
      abortController.abort();
      const totalSplitCalls = failedCalls + settled.reduce((sum, s) => {
        if (s.status === 'fulfilled') return sum + s.value.callsMade;
        return sum + (s.reason instanceof ExtractionRunError ? s.reason.callsMade : 0);
      }, 0);
      const err = firstRejected.reason;
      const code = err instanceof ExtractionRunError ? err.code : 'EXTRACT_FAILED';
      const safeMessage = err instanceof ExtractionRunError ? err.safeMessage : '页组拆分提取失败';
      throw new ExtractionRunError(code, safeMessage, totalSplitCalls, err);
    }

    const outputs = settled.flatMap((s) => (s.status === 'fulfilled' ? s.value.outputs : []));
    const subCalls = settled.reduce((sum, s) => sum + (s.status === 'fulfilled' ? s.value.callsMade : 0), 0);
    const subAttempts = settled.reduce((maxA, s) => Math.max(maxA, s.status === 'fulfilled' ? s.value.maxAttempts : 1), 1);
    return {
      outputs,
      callsMade: failedCalls + subCalls,
      maxAttempts: Math.max(trackedAttempts, subAttempts)
    };
  }
}

/** 对单份已预处理文档执行并发页组提取、合并去重与多页身份冲突比对 */
export async function extractDocument(params: {
  prepared: PreparedDocument;
  documentRef?: string;
  client: ModelClient;
  verifyClient?: ModelClient;
  verifyModelOverride?: string;
  expectedMember: MemberIdentityProfile;
  allMembers: readonly MemberIdentityProfile[];
  schedule?: ExtractionTaskRunner;
  getCachedChunk?: ChunkCacheLookup;
  listCachedChunks?: ChunkCacheListByDoc;
  saveCachedChunk?: ChunkCacheSave;
  modelOverride?: string;
  signal?: AbortSignal;
}): Promise<ExtractedDocumentResult> {
  const schedule: ExtractionTaskRunner = params.schedule
    ?? (async (fn) => ({ value: await fn(), attempts: 1 }));
  const modelIdKey = buildExtractionModelCacheKey(params.client, params.modelOverride);
  const documentRef = params.documentRef ?? `DOC-${params.prepared.documentId}`;
  const abortController = new AbortController();

  if (params.signal) {
    if (params.signal.aborted) {
      throw new ExtractionRunError('ABORTED', '文档提取被取消', 0);
    }
    params.signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  const rawCachedChunks = params.listCachedChunks
    ? await params.listCachedChunks({
      documentId: params.prepared.documentId,
      sourceSha256: params.prepared.sha256,
      modelId: modelIdKey,
      promptVersion: EXTRACTION_PROMPT_VERSION
    })
    : undefined;
  const cachedChunksList = rawCachedChunks?.filter((c) => {
    const meta = c as { modelId?: string };
    return !(typeof meta.modelId === 'string' && meta.modelId.includes('::seam-fuse'));
  });

  // 并行启动各页组，但任一页组不可恢复失败时立刻 abort 并等待所有兄弟结算后统一上抛
  const settled = await Promise.allSettled(
    params.prepared.batches.map(async (batch) => {
      try {
        return await extractSingleBatchWithSplit({
          prepared: params.prepared,
          documentRef,
          batch,
          client: params.client,
          modelIdKey,
          expectedBirthYear: params.expectedMember.birthYear ?? null,
          ...(params.verifyClient ? { verifyClient: params.verifyClient } : {}),
          ...(params.verifyModelOverride ? { verifyModelOverride: params.verifyModelOverride } : {}),
          schedule,
          abortController,
          ...(params.getCachedChunk ? { getCachedChunk: params.getCachedChunk } : {}),
          ...(cachedChunksList ? { cachedChunksList } : {}),
          ...(params.saveCachedChunk ? { saveCachedChunk: params.saveCachedChunk } : {}),
          ...(params.modelOverride ? { modelOverride: params.modelOverride } : {})
        });
      } catch (err) {
        abortController.abort();
        throw err;
      }
    })
  );

  const firstFailure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (firstFailure) {
    const totalCallsBeforeFail = settled.reduce((sum, s) => {
      if (s.status === 'fulfilled') return sum + s.value.callsMade;
      return sum + (s.reason instanceof ExtractionRunError ? s.reason.callsMade : 0);
    }, 0);
    const reason = firstFailure.reason;
    const code = reason instanceof ExtractionRunError ? reason.code : (reason instanceof ModelError ? reason.code : 'EXTRACT_FAILED');
    const msg = reason instanceof ExtractionRunError ? reason.safeMessage : (reason instanceof ModelError ? reason.safeMessage : '文档提取失败');
    throw new ExtractionRunError(code, msg, totalCallsBeforeFail, reason);
  }

  const batchResults = settled.map((s) => (s as PromiseFulfilledResult<{ outputs: ChunkExtractionOutput[]; callsMade: number }>).value);
  let chunkOutputs = batchResults.flatMap((r) => r.outputs);
  let callsMade = batchResults.reduce((sum, r) => sum + r.callsMade, 0);

  // Layer 1：若相邻批边界页存在截断/待核信号，仅对该 2 页跨批接缝触发一次定点联合重读，避免整份重抽开销
  const brokenSeams = findBrokenBatchSeams(
    params.prepared.batches,
    batchResults.map((r) => r.outputs)
  );
  const seamModelKey = `${modelIdKey}::seam-fuse`;
  for (const seam of brokenSeams) {
    if (abortController.signal.aborted) {
      throw new ExtractionRunError('ABORTED', '文档提取被取消', callsMade);
    }
    const leftPage = params.prepared.pages.find((p) => p.pageNumber === seam.leftPage);
    const rightPage = params.prepared.pages.find((p) => p.pageNumber === seam.rightPage);
    if (!leftPage || !rightPage) continue;

    const seamBatch: PageBatch = {
      batchIndex: -1,
      startPage: seam.leftPage,
      endPage: seam.rightPage,
      pages: [leftPage, rightPage]
    };

    try {
      let seamOutput: ChunkExtractionOutput | null = null;
      if (params.getCachedChunk) {
        seamOutput = await params.getCachedChunk({
          documentId: params.prepared.documentId,
          sourceSha256: params.prepared.sha256,
          modelId: seamModelKey,
          startPage: seam.leftPage,
          endPage: seam.rightPage,
          promptVersion: EXTRACTION_PROMPT_VERSION
        });
      }
      if (!seamOutput) {
        const images: ModelImageInput[] = [leftPage, rightPage].map((p) => ({
          path: p.imagePath,
          mimeType: p.mediaType,
          pageNumber: p.pageNumber
        }));
        let seamAttemptCalls = 0;
        try {
          const seamRes = await schedule(async () => {
            try {
              const r = await params.client.generateStructured({
                purpose: 'extract',
                systemPrompt: EXTRACTION_SYSTEM_PROMPT,
                userPrompt: buildSeamFusionUserPrompt({
                  documentRef,
                  batch: seamBatch,
                  totalPages: params.prepared.pageCount,
                  seamLeftPage: seam.leftPage,
                  seamRightPage: seam.rightPage
                }),
                images,
                schema: ChunkExtractionOutputSchema,
                maxOutputTokens: 32_768,
                signal: abortController.signal,
                ...(params.modelOverride ? { modelOverride: params.modelOverride } : {})
              });
              seamAttemptCalls += r.httpCallsMade;
              return r;
            } catch (e) {
              seamAttemptCalls += countCallsFromError(e);
              throw e;
            }
          });
          seamOutput = alignChunkPageNumbers(seamRes.value.data, seamBatch);
        } finally {
          callsMade += seamAttemptCalls;
        }
        if (params.saveCachedChunk) {
          await params.saveCachedChunk({
            documentId: params.prepared.documentId,
            sourceSha256: params.prepared.sha256,
            modelId: seamModelKey,
            startPage: seam.leftPage,
            endPage: seam.rightPage,
            promptVersion: EXTRACTION_PROMPT_VERSION,
            output: seamOutput
          });
        }
      } else {
        seamOutput = alignChunkPageNumbers(seamOutput, seamBatch);
      }

      chunkOutputs = mergeSeamFusionChunk({
        chunkOutputs,
        seamLeftPage: seam.leftPage,
        seamRightPage: seam.rightPage,
        seamOutput
      });
    } catch (err) {
      const isCancelled = abortController.signal.aborted
        || (err instanceof Error && err.name === 'AbortError')
        || (err instanceof ExtractionRunError && err.code === 'ABORTED');
      if (
        isCancelled
        || (err instanceof ExtractionRunError && err.code === 'auth_failed')
        || (err instanceof ModelError && err.code === 'auth_failed')
      ) {
        const code = isCancelled
          ? 'ABORTED'
          : (err instanceof ExtractionRunError || err instanceof ModelError ? err.code : 'ABORTED');
        const msg = isCancelled
          ? '文档提取被取消'
          : (err instanceof ExtractionRunError || err instanceof ModelError ? err.safeMessage : '文档提取被取消');
        throw new ExtractionRunError(code, msg, callsMade, err);
      }
      // 非取消/非鉴权类定点融合瞬态异常时降级保留既有页组提取与 Layer 2 汇总拼接能力
    }
  }

  if (abortController.signal.aborted) {
    throw new ExtractionRunError('ABORTED', '文档提取被取消', callsMade);
  }

  const overlapPages = new Set(params.prepared.pages.filter((p) => p.isOverlapSlice).map((p) => p.pageNumber));

  return finalizeChunkOutputs({
    documentId: params.prepared.documentId,
    pageCount: params.prepared.pageCount,
    preparationWarnings: params.prepared.warnings,
    overlapPages,
    chunkOutputs,
    expectedMember: params.expectedMember,
    allMembers: params.allMembers,
    callsMade
  });
}

/** 根据已完成的页组缓存汇总提取成果与身份归属（同时支撑首次提取与改归属 0 重读复用） */
export function finalizeChunkOutputs(params: {
  documentId: string;
  pageCount: number;
  preparationWarnings?: readonly string[];
  overlapPages?: ReadonlySet<number>;
  chunkOutputs: readonly ChunkExtractionOutput[];
  expectedMember: MemberIdentityProfile;
  allMembers: readonly MemberIdentityProfile[];
  callsMade?: number;
}): ExtractedDocumentResult {
  const callsMade = params.callsMade ?? 0;
  const preparationWarnings = [...(params.preparationWarnings ?? [])];
  const overlapPages = params.overlapPages ?? new Set<number>();
  const { chunkOutputs } = params;

  const anyMedical = chunkOutputs.some((c) => c.isMedicalDocument || c.labResults.length > 0 || c.clinicalFindings.length > 0);
  if (!anyMedical) {
    const firstMeta = mergeDocumentMeta(chunkOutputs.map((c) => c.documentMeta));
    const reason = chunkOutputs.find((c) => c.nonMedicalReason)?.nonMedicalReason ?? '非医疗健康资料';
    return {
      documentId: params.documentId,
      pageCount: params.pageCount,
      preparationWarnings,
      isMedicalDocument: false,
      nonMedicalReason: reason,
      documentMeta: firstMeta,
      labResults: [],
      clinicalFindings: [],
      identityResolution: {
        status: 'matched',
        reportedName: firstMeta.patientName,
        reportedNames: firstMeta.patientName ? [firstMeta.patientName] : [],
        matchedMemberId: params.expectedMember.id,
        reason: null
      },
      needsAttentionCount: 0,
      callsMade,
      chunksCompleted: chunkOutputs.length
    };
  }

  const medicalChunks = chunkOutputs.filter((c) => c.isMedicalDocument || c.labResults.length > 0 || c.clinicalFindings.length > 0);
  const documentMeta = mergeDocumentMeta(medicalChunks.map((c) => c.documentMeta));
  const globalFallbackDate = documentMeta.examDate ?? documentMeta.reportDate ?? null;

  const mergedLabs = deduplicateLabResults(
    medicalChunks.flatMap((c) => {
      const chunkDate = c.documentMeta.examDate ?? c.documentMeta.reportDate ?? globalFallbackDate;
      return c.labResults.map((lab) => ({
        ...lab,
        examDate: lab.examDate ?? chunkDate
      }));
    }),
    overlapPages,
    documentMeta
  );

  const mergedFindings = reconcileCrossPageClinicalFindings(
    filterEmptyOrUnperformedFindings(
      deduplicateFindings(
        medicalChunks.flatMap((c) => {
          const chunkDate = c.documentMeta.examDate ?? c.documentMeta.reportDate ?? globalFallbackDate;
          return c.clinicalFindings.map((f) => ({
            ...f,
            examDate: f.examDate ?? chunkDate
          }));
        }),
        overlapPages
      )
    )
  );

  const allReportedNames = medicalChunks.map((c) => c.documentMeta.patientName);
  const identityResolution = resolveDocumentIdentity(
    params.expectedMember,
    params.allMembers,
    allReportedNames
  );
  const needsAttentionCount =
    mergedLabs.filter((l) => l.needsAttention).length +
    mergedFindings.filter((f) => f.needsAttention).length;

  return {
    documentId: params.documentId,
    pageCount: params.pageCount,
    preparationWarnings,
    isMedicalDocument: true,
    nonMedicalReason: null,
    documentMeta,
    labResults: mergedLabs,
    clinicalFindings: mergedFindings,
    identityResolution,
    needsAttentionCount,
    callsMade,
    chunksCompleted: chunkOutputs.length
  };
}
