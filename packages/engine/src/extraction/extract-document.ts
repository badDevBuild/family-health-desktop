import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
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
import { buildExtractionUserPrompt, EXTRACTION_PROMPT_VERSION, EXTRACTION_SYSTEM_PROMPT } from './prompts.js';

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
    && allNumbers.every((n) => n >= 1 && n <= batchLen);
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

/** 仅针对长截图重叠切片（adjacent overlap pages）做跨片去重，普通非重叠多页不误删合法同值条目 */
function deduplicateLabResults(
  items: readonly ExtractedLabResult[],
  overlapPages: ReadonlySet<number>
): ExtractedLabResult[] {
  const kept: ExtractedLabResult[] = [];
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
      const dupIndex = kept.findIndex((prev) => {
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
        const existing = kept[dupIndex]!;
        const existingScore = (existing.unit ? 1 : 0) + (existing.refText ? 1 : 0) + (existing.needsAttention ? 0 : 2);
        const nextScore = (item.unit ? 1 : 0) + (item.refText ? 1 : 0) + (item.needsAttention ? 0 : 2);
        if (nextScore > existingScore) kept[dupIndex] = item;
        continue;
      }
    }
    kept.push(item);
  }
  return kept;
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

/** 过滤空内容、未检/弃检占位项或仅重复标题的无内容临床条目 */
export function filterEmptyOrUnperformedFindings(
  items: readonly ExtractedClinicalFinding[]
): ExtractedClinicalFinding[] {
  return items.filter((item) => hasSubstantiveClinicalContent(item));
}

/** 将跨页表头截断残留（上一页末尾仅有简短标题片段、下一页存在完整同名或同科室检查）并入完整条目 */
export function reconcileCrossPageClinicalStubs(
  items: readonly ExtractedClinicalFinding[]
): ExtractedClinicalFinding[] {
  const result = items.map((item) => ({ ...item }));
  const mergedStubIndices = new Set<number>();

  for (let i = 0; i < result.length; i += 1) {
    const stub = result[i]!;
    const isDanglingStub =
      stub.needsAttention === true
      && !stub.impression
      && !stub.recommendations
      && Object.keys(stub.keyMetrics).length === 0
      && stub.findings.trim().length <= 24;
    if (!isDanglingStub) continue;

    const stubEndPage = stub.endPage ?? stub.startPage;
    const matchIdx = result.findIndex((candidate, j) => {
      if (j === i || mergedStubIndices.has(j)) return false;
      if (candidate.startPage !== stubEndPage + 1) return false;
      const candidateSubstantive =
        !candidate.needsAttention
        && (candidate.findings.trim().length >= 24 || Boolean(candidate.impression));
      if (!candidateSubstantive) return false;

      const deptA = stub.department ? normalizeTitleStem(stub.department) : '';
      const deptB = candidate.department ? normalizeTitleStem(candidate.department) : '';
      const sameDept = Boolean(deptA && deptB && deptA === deptB);
      return sameDept || hasSharedTitleStem(stub.title, candidate.title);
    });

    if (matchIdx !== -1) {
      const target = result[matchIdx]!;
      result[matchIdx] = {
        ...target,
        startPage: Math.min(stub.startPage, target.startPage),
        endPage: target.endPage ?? target.startPage
      };
      mergedStubIndices.add(i);
    }
  }

  return result.filter((_, idx) => !mergedStubIndices.has(idx));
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

/** 尝试用先前拆分缓存的子区间无缝覆盖当前页组（避免拆页后重启重复超时） */
function findCoveringCachedChunks(
  startPage: number,
  endPage: number,
  cachedList: ReadonlyArray<{ startPage: number; endPage: number; output: ChunkExtractionOutput }>
): ChunkExtractionOutput[] | null {
  const relevant = cachedList
    .filter((c) => c.startPage >= startPage && c.endPage <= endPage)
    .sort((a, b) => a.startPage - b.startPage || b.endPage - a.endPage);
  let cursor = startPage;
  const picked: ChunkExtractionOutput[] = [];
  for (const item of relevant) {
    if (item.startPage > cursor) return null;
    if (item.endPage < cursor) continue;
    picked.push(item.output);
    cursor = item.endPage + 1;
    if (cursor > endPage) return picked;
  }
  return cursor > endPage ? picked : null;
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
  const canVerifyWithPro = Boolean(params.verifyClient || params.verifyModelOverride)
    && params.verifyModelOverride !== params.modelIdKey
    && shouldProVerifyPhotoBatch(params.batch, params.primaryAligned, params.expectedBirthYear);

  if (canVerifyWithPro && !params.abortController.signal.aborted) {
    const vClient = params.verifyClient ?? params.client;
    const vModelKey = `${params.verifyModelOverride?.trim() || vClient.channelKey}::verify-hf`;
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
  const modelIdKey = params.modelOverride?.trim() || params.client.channelKey;
  const documentRef = params.documentRef ?? `DOC-${params.prepared.documentId}`;
  const abortController = new AbortController();

  if (params.signal) {
    if (params.signal.aborted) {
      throw new ExtractionRunError('ABORTED', '文档提取被取消', 0);
    }
    params.signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  const cachedChunksList = params.listCachedChunks
    ? await params.listCachedChunks({
      documentId: params.prepared.documentId,
      sourceSha256: params.prepared.sha256,
      modelId: modelIdKey,
      promptVersion: EXTRACTION_PROMPT_VERSION
    })
    : undefined;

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
  const chunkOutputs = batchResults.flatMap((r) => r.outputs);
  const callsMade = batchResults.reduce((sum, r) => sum + r.callsMade, 0);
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
    overlapPages
  );

  const mergedFindings = reconcileCrossPageClinicalStubs(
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
