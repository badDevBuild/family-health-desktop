import { z } from 'zod';
import {
  isValidHealthDateString,
  v4ExtractedNoteKindSchema,
  type V4ChatCitationView,
  type V4ChatExtractedNoteCandidate
} from '@contracts';
import type { ChatTurnMessage, ModelClient, ModelImageInput } from '../ai/model-client.js';
import {
  buildMemberAnalysisInput,
  redactPiiText,
  type MemberAssessmentProfile,
  type MemberNoteInput,
  type MemberSourceDocumentInput
} from '../assessment/assess-member.js';
import { detectClinicalRedlineViolation } from '../assessment/safety-guard.js';
import type { MemberAssessmentDraftV4 } from '../contracts.js';
import type { LabTrendSeries } from '../normalize/soft-normalize.js';

export const MAX_CHAT_HISTORY_MESSAGES = 16;
export const MAX_CHAT_IMAGE_TURNS = 2;
export const MAX_CHAT_TOTAL_IMAGES = 10;
const MAX_HISTORICAL_TURN_CHARS = 1_800;

const MAX_NOTE_EXTRACT_MESSAGES = 80;
const MAX_NOTE_EXTRACT_USER_CHARS = 2_000;
const MAX_NOTE_EXTRACT_ASSISTANT_CHARS = 800;
const MAX_EXTRACTED_NOTES_PER_CALL = 5;
const MAX_EXTRACTED_NOTE_CHARS = 300;

const INTERNAL_ARTIFACT_RE = /\b(P0[1-4]|sourceSpan[A-Za-z0-9_]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

const ACUTE_RED_FLAG_RE = /(?:胸痛|胸闷痛|压榨感|压榨性疼痛|濒死感|喘不上气|呼吸困难|端坐呼吸|大汗淋漓|昏迷|意识不清|意识丧失|晕厥|单侧(?:肢体|手脚)?(?:无力|麻木)|偏瘫|口角歪斜|言语不清|吐字不清|剧烈头痛|突发视力丧失|呕血|吐血|黑便|柏油样便|大量便血|抽搐|癫痫发作|高烧不退|持续高热|过敏性休克|喉头水肿|自杀|轻生)/u;

const CITATION_GROUP_RE = /\[((?:D\d+(?:#p\d+)?|N\d+)(?:\s*[,，]\s*(?:D\d+(?:#p\d+)?|N\d+))*)\]/gi;
const SINGLE_DOC_REF_RE = /^(D\d+)(?:#p(\d+))?$/i;
const SINGLE_NOTE_REF_RE = /^(N\d+)$/i;

export interface MemberChatDocMeta {
  documentId: string;
  title: string;
  date: string | null;
  pageCount: number;
}

export interface MemberChatNoteMeta {
  noteId: string;
  kind: string;
  effectiveDate: string | null;
}

export interface MemberChatContextBundle {
  systemPrompt: string;
  docRefMap: Map<string, string>;
  docIdToRef: Map<string, string>;
  docPageCounts: Map<string, number>;
  docMetaByRef: Map<string, MemberChatDocMeta>;
  noteRefMap: Map<string, string>;
  noteIdToRef: Map<string, string>;
  noteMetaByRef: Map<string, MemberChatNoteMeta>;
}

export interface ChatSanitizationResult {
  text: string;
  safetyFlagged: boolean;
  safetyNotice: string | null;
}

export interface ChatHistorySourceMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: readonly ModelImageInput[];
  citations?: readonly V4ChatCitationView[];
}

const CHAT_SYSTEM_RULES = `你是当前家庭成员的专属健康咨询助手（用温暖、清晰、适合普通人及 60 岁以上长辈阅读的中文交流）。你已掌握该成员在本地整理好的全量脱敏健康档案，仅围绕该成员自身情况作答。

请严格遵守以下 5 条准则：
1. 【急症红旗优先分诊】如用户提到胸痛压榨感、突发呼吸困难、单侧无力/口角歪斜/言语不清、剧烈头痛、呕血黑便、晕厥昏迷、过敏休克或持续高热等高危表现，第一段必须明确建议立即前往医院急诊或拨打 120，切勿只给居家观察建议。
2. 【严格医药边界，不做诊断与开方】
   - 严禁下达原报告未记载的新医疗诊断。
   - 严禁开具处方药，严禁给出具体处方剂量，严禁指导自行停药、加量、减量或换药，严禁推荐中药、中成药或偏方。
   - 当用户咨询“某个药/保健品能不能吃、适不适合我”时，请从“风险与注意事项核对”角度，对照其档案里的肝肾功能、胃肠病史（如胃炎/溃疡）、尿酸/血脂/血糖/血压或既有备注，指出需要留意的不良反应或冲突点，并给出“买药或面诊时建议主动告知医生/药师的核对清单”。
3. 【饮食与生活咨询】结合档案异常指标与季节特点，用具体食材替换与作息运动建议回答，避免空泛套话，且不要让家人盲目过度忌口导致营养焦虑。
4. 【证据溯源角标】在关键事实或建议句末附上档案编号，格式仅限 [D1]、[D1#p2]（文档编号+页码）或 [N1]（个人记录）。只能使用下方档案清单中实际存在的编号和有效页码范围内数字，严禁编造编号。
5. 【诚实边界】档案里没有记录的情况请直说“当前档案未见相关检查记录”，不凭空补全；直接呈现通俗解释和下一步建议，先给结论再分条展开。`;

/** 检测用户输入是否提及需优先线下急诊的红旗症状 */
export function detectAcuteRedFlags(userText: string): boolean {
  return ACUTE_RED_FLAG_RE.test(userText.normalize('NFKC'));
}

/** 从首条用户提问或附图生成简洁会话标题 */
export function buildChatThreadTitle(firstUserText: string, hasImages: boolean): string {
  const clean = firstUserText.replace(/\s+/g, ' ').trim();
  if (!clean) {
    return hasImages ? '图片健康咨询' : '新健康咨询';
  }
  const stripped = clean.replace(/[？?！!。，,]+$/g, '');
  if (!stripped) return hasImages ? '图片健康咨询' : '新健康咨询';
  return stripped.length > 18 ? `${stripped.slice(0, 18)}…` : stripped;
}

/** 基于单成员脱敏健康档案 + 已发布综合解读构建稳定 Prompt Cache 前缀与证据映射 */
export function buildMemberChatContext(params: {
  analysisDate: string;
  member: MemberAssessmentProfile;
  documents: readonly MemberSourceDocumentInput[];
  trends: readonly LabTrendSeries[];
  notes?: readonly MemberNoteInput[];
  publishedAssessment?: MemberAssessmentDraftV4 | null;
  knownNames?: readonly string[];
}): MemberChatContextBundle {
  const knownNames = params.knownNames ?? [];
  const redact = (txt: string) => redactPiiText(txt, knownNames);

  const analysisInput = buildMemberAnalysisInput({
    analysisDate: params.analysisDate,
    member: params.member,
    documents: params.documents,
    trends: params.trends,
    notes: params.notes ?? [],
    knownNames
  });

  const docMetaByRef = new Map<string, MemberChatDocMeta>();
  const docIdToRef = new Map<string, string>();
  for (const src of analysisInput.sources) {
    const key = src.ref.toUpperCase();
    docMetaByRef.set(key, {
      documentId: src.documentId,
      title: src.title,
      date: src.date,
      pageCount: src.pageCount
    });
    docIdToRef.set(src.documentId, key);
  }

  const noteMetaByRef = new Map<string, MemberChatNoteMeta>();
  const noteIdToRef = new Map<string, string>();
  for (const note of analysisInput.memberNotes) {
    const key = note.ref.toUpperCase();
    const noteId = analysisInput.noteRefMap.get(note.ref) ?? note.ref;
    noteMetaByRef.set(key, {
      noteId,
      kind: note.kind,
      effectiveDate: note.effectiveDate
    });
    noteIdToRef.set(noteId, key);
  }

  const sections: string[] = [CHAT_SYSTEM_RULES, ''];
  sections.push(`=== 当前咨询成员脱敏档案（截止 ${analysisInput.analysisDate}） ===`);
  const safeRelation = redact(analysisInput.member.relation);
  const safeGender = analysisInput.member.genderContext ? redact(analysisInput.member.genderContext) : '未填';
  const safeContextNote = analysisInput.member.familyContextNote ? redact(analysisInput.member.familyContextNote) : '';
  sections.push(
    `基本信息：关系=${safeRelation}，出生年份=${analysisInput.member.birthYear ?? '未填'}，性别=${safeGender}`
      + (safeContextNote ? `，生活背景=${safeContextNote}` : '')
  );

  if (analysisInput.sources.length === 0 && analysisInput.memberNotes.length === 0) {
    sections.push('资料情况：当前尚未导入该成员的体检报告、检查单或个人记录。如用户询问一般健康或用药原则，请如实说明尚无个人检验档案，仅作常规科普并提醒结合线下检查。');
  } else {
    if (analysisInput.sources.length > 0) {
      sections.push('');
      sections.push('【资料目录与有效页码范围】');
      for (const s of analysisInput.sources) {
        sections.push(`- ${s.ref}: ${s.date ?? '未知日期'} | ${s.kind} | ${s.title}（共 ${s.pageCount} 页）`);
      }
    }

    if (params.publishedAssessment) {
      const pub = params.publishedAssessment;
      sections.push('');
      sections.push('【已生成的整体健康综合结论摘要】');
      sections.push(`总括：${redact(pub.overview.headline)} — ${redact(pub.overview.summary)}`);
      for (const sys of pub.systems) {
        if (sys.status === 'no_data') continue;
        const sysLine = `- [${sys.systemId}/${sys.status}] ${redact(sys.headline)}：${redact(sys.summary)}`;
        const adviceLine = sys.advice ? ` 建议方向：${redact(sys.advice)}` : '';
        sections.push(`${sysLine}${adviceLine}`);
      }
      if (pub.crossSystemInsights.length > 0) {
        sections.push('跨系统关联：');
        for (const insight of pub.crossSystemInsights) {
          sections.push(`- ${redact(insight.title)}：${redact(insight.summary)}`);
        }
      }
      if (pub.lifestyleGuide?.topPriorities?.length) {
        sections.push(`近期生活重点：${pub.lifestyleGuide.topPriorities.map(redact).join('；')}`);
      }
    }

    if (analysisInput.labTrends.length > 0) {
      sections.push('');
      sections.push('【化验与体征变化曲线（已按医学同义词合并）】');
      for (const t of analysisInput.labTrends) {
        const flagTag = `[${t.statusLabel}]`;
        const refPart = t.referenceRange ? `（参考 ${t.referenceRange}${t.unit ? ` ${t.unit}` : ''}）` : '';
        sections.push(`- ${t.name}${flagTag}${refPart}: ${t.seriesLine}`);
      }
    }

    if (analysisInput.normalLabSummaries.length > 0) {
      sections.push('');
      sections.push('【其余正常化验汇总】');
      for (const line of analysisInput.normalLabSummaries) {
        sections.push(`- ${line}`);
      }
    }

    if (analysisInput.clinicalFindings.length > 0) {
      sections.push('');
      sections.push('【影像 / 内镜 / 病理 / 门诊记录结论】');
      for (const f of analysisInput.clinicalFindings) {
        sections.push(`- [${f.ref}] ${f.date ?? '未知日期'} ${f.title}：${f.content}`);
      }
    }

    if (analysisInput.memberNotes.length > 0) {
      sections.push('');
      sections.push('【个人记录与日常补充备注】');
      for (const n of analysisInput.memberNotes) {
        sections.push(`- [${n.ref}] (${redact(n.kind)} / ${n.effectiveDate ?? '未标日期'}) ${n.text}`);
      }
    }
  }

  return {
    systemPrompt: sections.join('\n'),
    docRefMap: analysisInput.docRefMap,
    docIdToRef,
    docPageCounts: analysisInput.docPageCounts,
    docMetaByRef,
    noteRefMap: analysisInput.noteRefMap,
    noteIdToRef,
    noteMetaByRef
  };
}

function filterSafeTextSegment(rawSegment: string): { text: string; removedCount: number } {
  const collapsedCheck = rawSegment.replace(INTERNAL_ARTIFACT_RE, '').replace(/\n+/g, '');
  const paragraphs = rawSegment.replace(/\r\n/g, '\n').split(/\n\n+/);
  const safeParagraphs: string[] = [];
  let removedCount = 0;

  for (const para of paragraphs) {
    // 同时检查去除单换行后的整段文本，拦截跨行拆分的违规指令
    const lines = para.split('\n');
    const safeLines: string[] = [];
    for (const rawLine of lines) {
      const cleanedLine = rawLine.replace(INTERNAL_ARTIFACT_RE, '').replace(/[ \t]{2,}/g, ' ');
      if (!cleanedLine.trim()) continue;
      const sentences = cleanedLine.split(/(?<=[。！？；;!?])/u);
      const keptParts: string[] = [];
      for (const sentence of sentences) {
        const trimmed = sentence.trim();
        if (!trimmed) continue;
        if (detectClinicalRedlineViolation(trimmed)) {
          removedCount += 1;
          continue;
        }
        keptParts.push(trimmed);
      }
      if (keptParts.length > 0) {
        safeLines.push(keptParts.join(''));
      }
    }
    if (safeLines.length > 0) {
      const joinedPara = safeLines.join('\n');
      const collapsedPara = joinedPara.replace(/\n+/g, '');
      if (detectClinicalRedlineViolation(collapsedPara)) {
        removedCount += 1;
      } else {
        safeParagraphs.push(joinedPara);
      }
    }
  }

  let safeText = safeParagraphs.join('\n\n').replace(/\n{3,}/g, '\n\n');
  if (safeText && detectClinicalRedlineViolation(safeText.replace(/\n+/g, '')) && removedCount === 0 && detectClinicalRedlineViolation(collapsedCheck)) {
    removedCount += 1;
    safeText = '';
  }
  return { text: safeText, removedCount };
}

export interface SafeChatStreamGate {
  push(delta: string): string;
  flush(): { text: string; safetyFlagged: boolean };
  hasSafetyFlagged(): boolean;
  getEmittedText(): string;
}

/** 流式临床红线门禁：严格按完整段落空行或句末标点放行，绝不按单换行提前切分，并记录已放行安全文本 */
export function createSafeChatStreamGate(): SafeChatStreamGate {
  let buffer = '';
  let emittedText = '';
  let safetyFlagged = false;
  let emittedTrailingNewline = false;

  const emitChecked = (chunk: string): string => {
    const res = filterSafeTextSegment(chunk);
    if (res.removedCount > 0) {
      safetyFlagged = true;
    }
    if (!res.text.trim()) {
      return '';
    }
    const hadLeadingNl = /^\n/.test(chunk);
    const hadTrailingNl = /\n$/.test(chunk);
    let out = res.text;
    if (hadLeadingNl && !emittedTrailingNewline && !out.startsWith('\n')) {
      out = `\n${out}`;
    }
    if (hadTrailingNl && !out.endsWith('\n')) {
      out = `${out}\n`;
    }
    emittedTrailingNewline = out.endsWith('\n');
    emittedText += out;
    return out;
  };

  return {
    push(delta: string): string {
      if (!delta) return '';
      buffer += delta.replace(/\r\n/g, '\n');

      // 仅在完整段落空行 (\n\n) 或句末标点 [。！？；] 处放行校验
      let cutIdx = -1;
      const dblNewline = buffer.lastIndexOf('\n\n');
      if (dblNewline >= 0) {
        cutIdx = dblNewline + 2;
      } else {
        for (let i = buffer.length - 1; i >= 0; i -= 1) {
          const ch = buffer[i]!;
          if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
            cutIdx = i + 1;
            break;
          }
        }
      }

      if (cutIdx <= 0) {
        return '';
      }
      const ready = buffer.slice(0, cutIdx);
      buffer = buffer.slice(cutIdx);
      return emitChecked(ready);
    },
    flush(): { text: string; safetyFlagged: boolean } {
      const trailing = buffer;
      buffer = '';
      const out = trailing.trim() ? emitChecked(trailing) : '';
      return { text: out, safetyFlagged };
    },
    hasSafetyFlagged(): boolean {
      return safetyFlagged;
    },
    getEmittedText(): string {
      return emittedText;
    }
  };
}

/** 对 AI 回复逐行按句执行 3 条临床红线守卫（含跨行指令拦截），并清理内部工程标识符 */
export function sanitizeChatAssistantReply(rawText: string): ChatSanitizationResult {
  const { text, removedCount } = filterSafeTextSegment(rawText);
  const cleaned = text.trim();
  const safetyFlagged = removedCount > 0;
  const safetyNotice = safetyFlagged
    ? '已自动过滤涉及具体诊断结论、处方调药或中药偏方的越界表达，仅供结合档案作就医沟通参考。'
    : null;

  const finalText = cleaned
    || '结合您当前的健康档案，涉及具体诊断确认或处方药物调整的问题需要线下医生或药师面诊判断。建议带上近期检查记录与目前关注的症状或药品名称，当面咨询确认后再做安排。';

  return {
    text: finalText,
    safetyFlagged,
    safetyNotice
  };
}

/** 从回答文本中抽取并严格校验 [D1]、[D1#p2]、[N1] 证据角标（丢弃不存在或页码越界的角标） */
export function extractChatCitations(
  text: string,
  bundle: Pick<MemberChatContextBundle, 'docRefMap' | 'docPageCounts' | 'docMetaByRef' | 'noteRefMap' | 'noteMetaByRef'>
): V4ChatCitationView[] {
  const citations: V4ChatCitationView[] = [];
  const seenRefs = new Set<string>();

  for (const match of text.matchAll(CITATION_GROUP_RE)) {
    const groupContent = match[1] ?? '';
    const tokens = groupContent.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    for (const token of tokens) {
      const docMatch = SINGLE_DOC_REF_RE.exec(token);
      if (docMatch) {
        const docKey = docMatch[1]!.toUpperCase();
        const docId = bundle.docRefMap.get(docKey);
        const maxPages = bundle.docPageCounts.get(docKey);
        if (!docId || maxPages === undefined) continue;

        let pageNumber = 1;
        let normalizedRef = docKey;
        if (docMatch[2]) {
          const parsedPage = Number.parseInt(docMatch[2], 10);
          if (!Number.isInteger(parsedPage) || parsedPage < 1 || parsedPage > maxPages) {
            continue;
          }
          pageNumber = parsedPage;
          normalizedRef = `${docKey}#p${parsedPage}`;
        }

        if (seenRefs.has(normalizedRef)) continue;
        seenRefs.add(normalizedRef);

        const meta = bundle.docMetaByRef.get(docKey);
        const datePrefix = meta?.date ? `${meta.date} ` : '';
        const titlePart = meta?.title || '检查报告';
        const pageSuffix = docMatch[2] ? ` 第${pageNumber}页` : '';
        citations.push({
          ref: normalizedRef,
          targetType: 'document_page',
          documentId: docId,
          pageNumber,
          label: `${datePrefix}${titlePart}${pageSuffix}`
        });
        continue;
      }

      const noteMatch = SINGLE_NOTE_REF_RE.exec(token);
      if (noteMatch) {
        const noteKey = noteMatch[1]!.toUpperCase();
        const noteId = bundle.noteRefMap.get(noteKey);
        if (!noteId || seenRefs.has(noteKey)) continue;
        seenRefs.add(noteKey);

        const meta = bundle.noteMetaByRef.get(noteKey);
        const label = meta?.effectiveDate ? `${meta.kind} (${meta.effectiveDate})` : (meta?.kind || '个人记录');
        citations.push({
          ref: noteKey,
          targetType: 'note',
          noteId,
          label
        });
      }
    }
  }

  return citations;
}

/** 清理回答文本中不存在或页码越界的 [D#]、[D#pN]、[N#] 证据角标，避免在界面或落库中保留无效假角标 */
export function stripInvalidChatCitations(
  text: string,
  bundle: Pick<MemberChatContextBundle, 'docRefMap' | 'docPageCounts' | 'noteRefMap'>
): string {
  return text.replace(CITATION_GROUP_RE, (_full, inner: string) => {
    const tokens = inner.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    const kept: string[] = [];
    for (const token of tokens) {
      const docMatch = SINGLE_DOC_REF_RE.exec(token);
      if (docMatch) {
        const docKey = docMatch[1]!.toUpperCase();
        const docId = bundle.docRefMap.get(docKey);
        const maxPages = bundle.docPageCounts.get(docKey);
        if (!docId || maxPages === undefined) continue;
        if (docMatch[2]) {
          const parsedPage = Number.parseInt(docMatch[2], 10);
          if (!Number.isInteger(parsedPage) || parsedPage < 1 || parsedPage > maxPages) continue;
          kept.push(`${docKey}#p${parsedPage}`);
        } else {
          kept.push(docKey);
        }
        continue;
      }
      const noteMatch = SINGLE_NOTE_REF_RE.exec(token);
      if (noteMatch) {
        const noteKey = noteMatch[1]!.toUpperCase();
        if (bundle.noteRefMap.has(noteKey)) kept.push(noteKey);
      }
    }
    return kept.length > 0 ? `[${kept.join(',')}]` : '';
  });
}

/** 将历史助手回答中的旧版 [D1#p2]/[N1] 依据持久化 documentId/noteId 重映射为当前档案编号，并剥离已失效引用 */
export function remapHistoricalAssistantCitations(
  text: string,
  savedCitations: readonly V4ChatCitationView[] | undefined,
  currentRefs: {
    docIdToRef: ReadonlyMap<string, string>;
    docPageCounts: ReadonlyMap<string, number>;
    noteIdToRef: ReadonlyMap<string, string>;
  }
): string {
  const bySavedRef = new Map<string, V4ChatCitationView>();
  for (const c of savedCitations ?? []) {
    if (c.provenanceOnly) continue;
    bySavedRef.set(c.ref.toUpperCase(), c);
  }

  return text.replace(CITATION_GROUP_RE, (_full, inner: string) => {
    const tokens = inner.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    const remapped: string[] = [];
    for (const token of tokens) {
      const upper = token.toUpperCase();
      const saved = bySavedRef.get(upper);
      if (saved) {
        if (saved.targetType === 'document_page' && saved.documentId) {
          const newDocRef = currentRefs.docIdToRef.get(saved.documentId);
          const maxPages = newDocRef ? currentRefs.docPageCounts.get(newDocRef) : undefined;
          if (!newDocRef || maxPages === undefined) continue;
          const pageMatch = SINGLE_DOC_REF_RE.exec(upper);
          if (pageMatch?.[2] !== undefined || (saved.pageNumber !== undefined && saved.pageNumber !== null)) {
            const refPage = pageMatch?.[2] !== undefined ? Number.parseInt(pageMatch[2], 10) : null;
            const savedPage = saved.pageNumber ?? null;
            if (refPage !== null && (!Number.isInteger(refPage) || refPage < 1 || refPage > maxPages)) {
              continue;
            }
            if (savedPage !== null && (!Number.isInteger(savedPage) || savedPage < 1 || savedPage > maxPages)) {
              continue;
            }
            if (refPage !== null && savedPage !== null && refPage !== savedPage) {
              continue;
            }
            const resolvedPage = refPage ?? savedPage;
            if (resolvedPage === null) continue;
            remapped.push(`${newDocRef}#p${resolvedPage}`);
          } else {
            remapped.push(newDocRef);
          }
        } else if (saved.targetType === 'note' && saved.noteId) {
          const newNoteRef = currentRefs.noteIdToRef.get(saved.noteId);
          if (newNoteRef) remapped.push(newNoteRef);
        }
        continue;
      }

      // 历史消息未持久化该角标对应的 documentId/noteId 时无法确证归属，直接移除以免串指新增报告
    }
    return remapped.length > 0 ? `[${remapped.join(',')}]` : '';
  });
}

/**
 * 提取回答生成时上下文覆盖到的有效文档溯源（不仅涵盖原文显式/越界 D# 引用，也包含当时参与建模的有效档案文档），
 * 确保后续文档改归或排除时，早期无角标复述或越界引用旧回复能连同被整条隔离，且视图层对前端完全隐身。
 */
export function extractChatDocumentProvenanceCitations(
  rawText: string,
  existingCitations: readonly V4ChatCitationView[],
  bundle: Pick<MemberChatContextBundle, 'docRefMap'>
): V4ChatCitationView[] {
  const coveredDocIds = new Set<string>();
  for (const c of existingCitations) {
    if (c.targetType === 'document_page' && c.documentId) {
      coveredDocIds.add(c.documentId);
    }
  }
  const provenance: V4ChatCitationView[] = [];
  const pushDocProvenance = (docKey: string, docId: string) => {
    if (coveredDocIds.has(docId)) return;
    coveredDocIds.add(docId);
    provenance.push({
      ref: `${docKey}#provenance`,
      targetType: 'document_page',
      documentId: docId,
      label: '',
      provenanceOnly: true
    });
  };
  for (const match of rawText.matchAll(CITATION_GROUP_RE)) {
    const inner = match[1] ?? '';
    for (const token of inner.split(/[,，]/).map((t) => t.trim()).filter(Boolean)) {
      const docMatch = SINGLE_DOC_REF_RE.exec(token);
      if (!docMatch) continue;
      const docKey = docMatch[1]!.toUpperCase();
      const docId = bundle.docRefMap.get(docKey);
      if (docId) {
        pushDocProvenance(docKey, docId);
      }
    }
  }
  return provenance;
}

/** 检查历史助手回复是否引用了已失效、被排除或缺失真实文档归属的 [D#] 文档结论 */
export function assistantMessageCitesIneligibleDoc(
  content: string,
  citations: readonly V4ChatCitationView[] | undefined,
  eligibleDocIds: { has(id: string): boolean }
): boolean {
  const citeList = citations ?? [];
  if (citeList.some((c) => c.targetType === 'document_page' && (!c.documentId || !eligibleDocIds.has(c.documentId)))) {
    return true;
  }
  const verifiedDocRefs = new Set<string>();
  for (const c of citeList) {
    if (c.provenanceOnly) continue;
    if (c.targetType === 'document_page' && c.documentId && eligibleDocIds.has(c.documentId)) {
      verifiedDocRefs.add(c.ref.trim().toUpperCase());
    }
  }
  for (const gm of content.matchAll(CITATION_GROUP_RE)) {
    const inner = gm[1] ?? '';
    for (const token of inner.split(/[,，]/).map((t) => t.trim().toUpperCase()).filter(Boolean)) {
      if (/^D\d+(?:#P\d+)?$/.test(token)) {
        const docOnlyRef = token.split('#')[0]!;
        if (!verifiedDocRefs.has(token) && !verifiedDocRefs.has(docOnlyRef)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 裁剪多轮对话窗口：最多保留近 16 条消息、双角色脱敏、重映射历史引用，且近 2 轮带图总计不超 10 张 */
export function selectChatHistoryWindow(
  messages: readonly ChatHistorySourceMessage[],
  knownNames: readonly string[] = [],
  options?: {
    includeImages?: boolean;
    citationRemap?: {
      docIdToRef: ReadonlyMap<string, string>;
      docPageCounts: ReadonlyMap<string, number>;
      noteIdToRef: ReadonlyMap<string, string>;
    };
  }
): ChatTurnMessage[] {
  const nonEmpty = messages.filter((m) => m.content.trim().length > 0 || (m.images?.length ?? 0) > 0);
  const sliced = nonEmpty.slice(-MAX_CHAT_HISTORY_MESSAGES);
  const allowImages = options?.includeImages !== false;

  const keptImagesByIndex = new Map<number, ModelImageInput[]>();
  if (allowImages) {
    const userIndicesWithImages: number[] = [];
    for (let i = 0; i < sliced.length; i += 1) {
      const item = sliced[i]!;
      if (item.role === 'user' && (item.images?.length ?? 0) > 0) {
        userIndicesWithImages.push(i);
      }
    }
    const keepImagesIndices = userIndicesWithImages.slice(-MAX_CHAT_IMAGE_TURNS);
    let remainingImageBudget = MAX_CHAT_TOTAL_IMAGES;

    for (let k = keepImagesIndices.length - 1; k >= 0 && remainingImageBudget > 0; k -= 1) {
      const idx = keepImagesIndices[k]!;
      const imgs = sliced[idx]!.images ?? [];
      if (imgs.length === 0) continue;
      const takeCount = Math.min(imgs.length, remainingImageBudget);
      keptImagesByIndex.set(idx, imgs.slice(0, takeCount));
      remainingImageBudget -= takeCount;
    }
  }

  return sliced.map((msg, idx) => {
    let text = redactPiiText(msg.content, knownNames);
    if (msg.role === 'assistant' && options?.citationRemap) {
      if (assistantMessageCitesIneligibleDoc(msg.content, msg.citations, options.citationRemap.docIdToRef)) {
        text = '（此条历史回答曾引用现已失效或移出当前档案的资料，原结论已自动隔离，请仅依据当前有效脱敏档案重新判断）';
      } else {
        const remapped = remapHistoricalAssistantCitations(msg.content, msg.citations, options.citationRemap);
        text = redactPiiText(remapped, knownNames);
      }
    }
    const isRecentTail = idx >= sliced.length - 4;
    if (!isRecentTail && text.length > MAX_HISTORICAL_TURN_CHARS) {
      text = `${text.slice(0, MAX_HISTORICAL_TURN_CHARS)}…（早期回复已折叠）`;
    }
    const keptImages = keptImagesByIndex.get(idx);
    if (!text.trim() && (msg.images?.length ?? 0) > 0 && (!keptImages || keptImages.length === 0)) {
      text = '（此前附带的图片已省略）';
    }
    return {
      role: msg.role,
      content: text,
      ...(keptImages && keptImages.length > 0 ? { images: keptImages } : {})
    };
  });
}

export interface ChatNoteExtractMessageInput {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string | null;
  attachmentCount?: number;
}

export interface ChatNoteExtractExistingNoteInput {
  kind: string;
  effectiveDate: string | null;
  content: string;
}

export interface ChatNoteExtractionResult {
  items: V4ChatExtractedNoteCandidate[];
  reasonIfEmpty: string | null;
  truncatedOlderMessages: number;
  modelId: string;
  latencyMs: number;
  httpCallsMade: number;
}

const rawChatExtractedNotesSchema = z.object({
  items: z.array(z.object({
    kind: v4ExtractedNoteKindSchema,
    effectiveDate: z.string().trim().max(30).nullable().optional(),
    content: z.string().trim().min(1).max(500),
    sourceMessageId: z.string().trim().min(2).max(16),
    sourceQuote: z.string().trim().min(2).max(200)
  })).max(8),
  reasonIfEmpty: z.string().trim().max(200).nullable().optional()
});

const NOTE_EXTRACTION_SYSTEM_PROMPT = `你是家庭健康档案的信息提炼助手。你的任务是从一段“成员与健康助手”的完整对话里，提炼值得长期写入【成员个人补充记录】的客观个人健康状态与生活情况事实。

请严格遵守以下规则：
1. 【只记录这个人的事实，不记录 AI 答复】仅提炼成员自己明确陈述的近期身体状态、具体症状（部位、表现、持续时间、诱因或缓解方式）、居家自测数值（血压/心率/血糖/体温/体重等）、实际正在服用或近期调整的药物/补剂及体感、饮食/睡眠/运动/烟酒/排便/情绪压力等行为习惯，以及新补充的既往病史或过敏史。
2. 【每条必须有本人原话编号与原文依据】每条输出必须填写对应的成员发言编号 sourceMessageId（例如 "U1"、"U2"），并在 sourceQuote 填入该条成员陈述中的关键连续原文片段；严禁把仅出现在【助手回复】里的药物名、建议或推测写成个人记录。
3. 【严禁写入助手建议与纯假设】绝不能把 AI 助手给出的科普、推测、饮食运动建议或“建议咨询医生”写进记录；若成员只是假设性咨询（例如“如果吃某种药会不会伤胃”但并未实际服用），也不要记为当前用药或状态。
4. 【不重复已有记录】若【已有个人补充记录】已经记过且同日期下没有新增变化，不要重复输出。
5. 【简洁客观合并与返回结构】同一主题合并为 1 条简洁平实的中文陈述，每次返回 0 到 5 条，不要包含姓名或“用户说/患者自述”等元话语；若对话没有具体个人状态或行为情况，必须返回 {"items": [], "reasonIfEmpty": "简短中文原因"}。
   - kind 必须从以下 5 项择一：症状与习惯、居家自测、当前用药、既往史、过敏史。
   - effectiveDate 必须使用 YYYY-MM-DD 格式：结合发言日期推算“昨天/前天”等相对日期，无法确定时填今天日期。`;

function formatTimestampToLocalDate(raw: string | null | undefined, fallbackDate: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return fallbackDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : fallbackDate;
  }
  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const dd = String(parsed.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function normalizeNoteDedupKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/-(?!\d)/g, '')
    .replace(/(?<!\d)\./g, '')
    .replace(/\.(?!\d)/g, '')
    .replace(/[\s，。、；：！？,!?;:()（）【】[\]“”"'‘’`·—–]/g, '');
}

function isExtractedNoteGroundedInUserText(
  candidateContent: string,
  matchedUserText: string,
  _effectiveDate: string
): boolean {
  const cleanUser = normalizeNoteDedupKey(matchedUserText);
  if (!cleanUser) return false;

  // 1. 数值事实与单位绑定核验（全局与按子句双重绑定；若原文该数字在不同子句绑定了不同单位，拒绝跨子句张冠李戴）
  const contentWithoutDates = candidateContent
    .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, '')
    .replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]/g, '');
  const NUM_WITH_UNIT_RE = /(-?\d+(?:\.\d+)?)\s*(?:(mmhg|mmol\/l|mmol|mg\/dl|mg|ug|μg|mcg|ml|kg|km|cm|mm|bpm|kcal|cal|min|hr|iu|h|l|g|m)(?![a-zA-Z])|((?:个\s*)?(?:小时|分钟|礼拜|星期|月)|℃|公里|千米|毫升|毫克|微克|公斤|千卡|大卡|度|米|里|磅|升|斤|两|克|秒|分|时|次|回|遍|天|日|周|年|岁|片|粒|颗|丸|支|袋|盒|包|瓶|罐|杯|碗|勺|盘|份|顿|滴|喷|贴|圈|组|步|个|只|条|根|块|%|％))?/giu;
  const userUnitsByNum = new Map<string, Set<string>>();
  const userUnitlessNums = new Set<string>();
  const normalizeNumUnit = (raw: string): string => {
    const lower = raw.trim().replace(/^个\s*(?=\S)/u, '').toLowerCase();
    if (lower === '％') return '%';
    if (lower === 'μg' || lower === 'mcg' || lower === '微克') return 'ug';
    if (lower === '星期' || lower === '礼拜' || lower === '周') return '周';
    if (lower === '小时' || lower === 'hr' || lower === 'h') return '小时';
    if (lower === '分钟' || lower === 'min') return '分钟';
    if (lower === '公里' || lower === '千米' || lower === 'km') return '公里';
    if (lower === '公斤' || lower === 'kg') return '公斤';
    if (lower === '毫克' || lower === 'mg') return 'mg';
    if (lower === '毫升' || lower === 'ml') return 'ml';
    if (lower === '千卡' || lower === '大卡' || lower === 'kcal') return 'kcal';
    return lower;
  };

  const pairedUserClauses = matchedUserText
    .toLowerCase()
    .split(/[，,；;。！？!?\n]+/u)
    .map((raw) => ({ raw: raw.trim(), clean: normalizeNoteDedupKey(raw) }))
    .filter((entry) => Boolean(entry.clean));
  const userClauses = pairedUserClauses.map((entry) => entry.clean);
  const userClauseNums = pairedUserClauses.map((entry) => {
    const unitsByNum = new Map<string, Set<string>>();
    const unitlessNums = new Set<string>();
    for (const m of entry.raw.matchAll(NUM_WITH_UNIT_RE)) {
      const num = m[1]!;
      const unit = normalizeNumUnit(m[2] ?? m[3] ?? '');
      let set = unitsByNum.get(num);
      if (!set) {
        set = new Set<string>();
        unitsByNum.set(num, set);
      }
      if (unit) {
        set.add(unit);
      } else {
        unitlessNums.add(num);
      }
    }
    return { unitsByNum, unitlessNums };
  });

  for (const m of matchedUserText.matchAll(NUM_WITH_UNIT_RE)) {
    const num = m[1]!;
    const unit = normalizeNumUnit(m[2] ?? m[3] ?? '');
    let set = userUnitsByNum.get(num);
    if (!set) {
      set = new Set<string>();
      userUnitsByNum.set(num, set);
    }
    if (unit) {
      set.add(unit);
    } else {
      userUnitlessNums.add(num);
    }
  }
  for (const m of contentWithoutDates.matchAll(NUM_WITH_UNIT_RE)) {
    const num = m[1]!;
    const unit = normalizeNumUnit(m[2] ?? m[3] ?? '');
    const knownUnits = userUnitsByNum.get(num);
    if (!knownUnits) {
      return false;
    }
    if (unit && !knownUnits.has(unit) && !userUnitlessNums.has(num)) {
      return false;
    }
  }

  // 2. 按子句切分核验全部命中 2-gram 与数值单位共现（禁止跨子句极性/单位拼接，允许同前缀正反历史对比并存）
  const NEGATION_IN_WINDOW_RE = /(?:没有|并未|并无|未见|从不|不再|并非|不是|不曾|否认|无明显|没|无|未|不)(?:再|继续|有|存在|出现|发生|感到|觉得|感觉|产生|伴随|明显|任何|过|什么){0,3}$/u;

  const clauses = contentWithoutDates
    .split(/[，,；;。！？!?\n]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    const cleanClause = normalizeNoteDedupKey(clause);
    const clauseNums: Array<{ num: string; unit: string }> = [];
    for (const m of clause.matchAll(NUM_WITH_UNIT_RE)) {
      clauseNums.push({ num: m[1]!, unit: normalizeNumUnit(m[2] ?? m[3] ?? '') });
    }

    const rawSegments = clause
      .replace(/(?:近期|最近|近|目前|每天|每日|有时|偶尔|偶有|一直|较为|偏|稍微|略微|情况|状态|表现|习惯|记录|用户|本人|患者|自述|显示|咨询|注意事项|建议|使用|\[受检成员\]|没有|无明显|并未|并无|无|不曾|不再|并非|不是|否认|未见|未|没|不)/gu, ' ')
      .replace(/(?:-?\d+(?:\.\d+)?\s*(?:(?:个\s*)?(?:小时|分钟|礼拜|星期|月)|次|天|日|周|年|岁|个|步|分)?|mmhg|mmol\/l|mmol|mg\/dl|mg|ug|μg|mcg|ml|kg|km|cm|mm|bpm|kcal|cal|min|hr|iu|℃|公里|千米|毫升|毫克|微克|公斤|千卡|大卡|(?:个\s*)?(?:小时|分钟|礼拜|星期|月)|[\s/\\_-])/giu, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const strippedSegments = rawSegments.filter((seg) => seg.length >= 2);
    const SINGLE_CHAR_STOPWORDS = new Set([
      '的', '了', '着', '过', '在', '和', '与', '及', '或', '也', '都', '还', '就', '再',
      '很', '太', '较', '更', '最', '有', '是', '为', '于', '以', '把', '被', '让', '给',
      '向', '往', '从', '到', '至', '达', '比', '按', '因', '但', '却', '而', '且', '并',
      '若', '如', '则', '时', '后', '前', '中', '内', '外', '上', '下', '里', '间', '来',
      '去', '之', '其', '此', '这', '那', '个', '些', '每', '各', '约', '左', '右', '多',
      '少', '余', '点'
    ]);
    const singleCharTokens = rawSegments.filter(
      (seg) => seg.length === 1 && /[\p{Script=Han}a-z]/iu.test(seg) && !SINGLE_CHAR_STOPWORDS.has(seg.toLowerCase())
    );
    if (strippedSegments.length === 0 && singleCharTokens.length === 0 && clauseNums.length === 0) continue;

    const evidenceTokens: string[] = [];
    const seenTokens = new Set<string>();
    for (const seg of strippedSegments) {
      for (let i = 0; i <= seg.length - 2; i += 1) {
        const tok = seg.slice(i, i + 2).toLowerCase();
        if (cleanUser.includes(tok) && !seenTokens.has(tok)) {
          seenTokens.add(tok);
          evidenceTokens.push(tok);
        }
      }
    }
    const leadingNumCharsByPair: Array<{ num: string; unit: string; leadingChar: string }> = [];
    if (clauseNums.length > 0) {
      for (const numMatch of clause.matchAll(NUM_WITH_UNIT_RE)) {
        const prefix = clause.slice(0, numMatch.index ?? 0).trimEnd();
        const matchNum = numMatch[1]!;
        const matchUnit = normalizeNumUnit(numMatch[2] ?? numMatch[3] ?? '');
        for (let k = prefix.length - 1; k >= 0; k -= 1) {
          const ch = prefix[k]!;
          if (/[\s/\\_-]/.test(ch) || /\d/.test(ch)) break;
          if (!/[\p{Script=Han}a-z]/iu.test(ch)) break;
          const lower = ch.toLowerCase();
          if (SINGLE_CHAR_STOPWORDS.has(lower)) continue;
          if (cleanUser.includes(lower)) {
            leadingNumCharsByPair.push({ num: matchNum, unit: matchUnit, leadingChar: lower });
            if (!seenTokens.has(lower)) {
              seenTokens.add(lower);
              evidenceTokens.push(lower);
            }
          }
          break;
        }
      }
    }
    for (const ch of singleCharTokens) {
      const tok = ch.toLowerCase();
      if (cleanUser.includes(tok) && !seenTokens.has(tok)) {
        seenTokens.add(tok);
        evidenceTokens.push(tok);
      }
    }

    const bigramEvidence: Array<{
      sameUClauses: Set<number>;
      oppUClauses: Set<number>;
    }> = [];
    for (const token of evidenceTokens) {
      if (!cleanUser.includes(token)) continue;

      const candIdx = cleanClause.indexOf(token);
      const candPrefix = candIdx >= 0 ? cleanClause.slice(Math.max(0, candIdx - 12), candIdx) : '';
      const candNegated = NEGATION_IN_WINDOW_RE.test(candPrefix);

      const sameUClauses = new Set<number>();
      const oppUClauses = new Set<number>();
      for (let uIdx = 0; uIdx < userClauses.length; uIdx += 1) {
        const uClause = userClauses[uIdx]!;
        let searchFrom = 0;
        while (searchFrom < uClause.length) {
          const hit = uClause.indexOf(token, searchFrom);
          if (hit < 0) break;
          const uPrefix = uClause.slice(Math.max(0, hit - 12), hit);
          const uNegated = NEGATION_IN_WINDOW_RE.test(uPrefix);
          if (uNegated === candNegated) {
            sameUClauses.add(uIdx);
          } else {
            oppUClauses.add(uIdx);
          }
          searchFrom = hit + 1;
        }
      }

      if (sameUClauses.size === 0) {
        return false;
      }
      bigramEvidence.push({ sameUClauses, oppUClauses });
    }
    if (clauseNums.length === 0 && bigramEvidence.length === 0 && (strippedSegments.length > 0 || singleCharTokens.length > 0)) {
      return false;
    }

    // 2a. 若候选中存在正反对比词（如“头晕”），该分句全部命中锚点必须共同锚定在同一条原文子句上
    const hasMixedPolarityTerm = bigramEvidence.some((ev) => ev.oppUClauses.size > 0);
    if (hasMixedPolarityTerm && bigramEvidence.length > 0) {
      let anchoredInSingleClause = false;
      for (const uIdx of bigramEvidence[0]!.sameUClauses) {
        if (bigramEvidence.every((ev) => ev.sameUClauses.has(uIdx))) {
          anchoredInSingleClause = true;
          break;
        }
      }
      if (!anchoredInSingleClause) {
        return false;
      }
    }

    // 2b. 带数值候选必须与对应原文子句的正文锚点共现（禁止跨子句借用不同数字或不同单位）
    const sharedNumericUClauses: Set<number>[] = [];
    for (const { num, unit } of clauseNums) {
      const supportingUClauses = new Set<number>();
      let hasOtherUnitClause = false;
      for (let uIdx = 0; uIdx < userClauseNums.length; uIdx += 1) {
        const entry = userClauseNums[uIdx]!;
        const uUnits = entry.unitsByNum.get(num);
        const uHasUnitless = entry.unitlessNums.has(num);
        if (!uUnits && !uHasUnitless) continue;
        if (unit) {
          if (uUnits?.has(unit) || uHasUnitless) {
            supportingUClauses.add(uIdx);
          } else if (uUnits && uUnits.size > 0) {
            hasOtherUnitClause = true;
          }
        } else {
          supportingUClauses.add(uIdx);
        }
      }
      if (supportingUClauses.size === 0) {
        return false;
      }
      const boundLeading = leadingNumCharsByPair.filter((item) => item.num === num && item.unit === unit);
      for (const { leadingChar } of boundLeading) {
        const inSupportingClause = Array.from(supportingUClauses).some((uIdx) => userClauses[uIdx]!.includes(leadingChar));
        if (!inSupportingClause) {
          return false;
        }
      }
      sharedNumericUClauses.push(supportingUClauses);
      if (bigramEvidence.length > 0) {
        const sharesContextWithSupportingClause = Array.from(supportingUClauses).some((uIdx) =>
          bigramEvidence.some((ev) => ev.sameUClauses.has(uIdx))
        );
        if (!sharesContextWithSupportingClause) {
          return false;
        }
        const borrowsTermFromOtherNumericClause = bigramEvidence.some((ev) => {
          const presentInSupporting = Array.from(supportingUClauses).some((uIdx) => ev.sameUClauses.has(uIdx));
          if (presentInSupporting) return false;
          return Array.from(ev.sameUClauses).some((otherIdx) => {
            if (supportingUClauses.has(otherIdx)) return false;
            const otherNums = userClauseNums[otherIdx];
            return Boolean(otherNums && (otherNums.unitsByNum.size > 0 || otherNums.unitlessNums.size > 0));
          });
        });
        if (hasOtherUnitClause || borrowsTermFromOtherNumericClause) {
          let matchedSameContext = false;
          for (const uIdx of supportingUClauses) {
            if (bigramEvidence.every((ev) => ev.sameUClauses.has(uIdx))) {
              matchedSameContext = true;
              break;
            }
          }
          if (!matchedSameContext) {
            return false;
          }
        }
      }
    }
    if (sharedNumericUClauses.length >= 2 && bigramEvidence.length === 0) {
      const hasJointClause = Array.from(sharedNumericUClauses[0]!).some((uIdx) =>
        sharedNumericUClauses.every((s) => s.has(uIdx))
      );
      if (!hasJointClause) {
        return false;
      }
    }
  }

  return true;
}

function cleanExtractedNoteContent(raw: string, knownNames: readonly string[]): string {
  const redacted = redactPiiText(raw, knownNames);
  const stripped = redacted
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[(?:D\d+(?:#p\d+)?|N\d+)(?:\s*[,，]\s*(?:D\d+(?:#p\d+)?|N\d+))*\]/gi, '')
    .replace(INTERNAL_ARTIFACT_RE, '')
    .replace(/^(?:用户(?:表示|提到|反馈|自述|称)?|患者(?:自述|表示)?|本人(?:最近)?)\s*[：:，,]?\s*/u, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  return stripped.length > MAX_EXTRACTED_NOTE_CHARS
    ? `${stripped.slice(0, MAX_EXTRACTED_NOTE_CHARS)}…`
    : stripped;
}

/** 构造整段对话的脱敏个人状态提炼 Prompt（按本地时区标记用户 U 编号并隔离原图文件名） */
export function buildChatNoteExtractionPrompts(params: {
  todayDate: string;
  member: MemberAssessmentProfile;
  messages: readonly ChatNoteExtractMessageInput[];
  existingNotes?: readonly ChatNoteExtractExistingNoteInput[];
  knownNames?: readonly string[];
}): {
  systemPrompt: string;
  userPrompt: string;
  hasUserStatements: boolean;
  userStatementsById: Map<string, string>;
  truncatedOlderMessages: number;
} {
  const knownNames = params.knownNames ?? [];
  const redact = (txt: string) => redactPiiText(txt, knownNames);

  const nonEmpty = params.messages.filter(
    (m) => m.content.trim().length > 0 || (m.attachmentCount ?? 0) > 0
  );
  const recentMessages = nonEmpty.slice(-MAX_NOTE_EXTRACT_MESSAGES);
  const truncatedOlderMessages = Math.max(0, nonEmpty.length - recentMessages.length);
  const userStatementsById = new Map<string, string>();

  const safeRelation = redact(params.member.relation);
  const safeGender = params.member.genderContext ? redact(params.member.genderContext) : '未填';
  const lines: string[] = [
    `今天日期：${params.todayDate}`,
    `成员信息：关系=${safeRelation}，出生年份=${params.member.birthYear ?? '未填'}，性别=${safeGender}`
  ];

  const existing = (params.existingNotes ?? []).slice(-20);
  if (existing.length > 0) {
    lines.push('');
    lines.push('【已有个人补充记录（同日期若无新增变化，请勿重复提炼）】');
    for (const note of existing) {
      const dateStr = note.effectiveDate || '未标日期';
      lines.push(`- (${dateStr} | ${redact(note.kind)}) ${redact(note.content).replace(/\s+/g, ' ').trim()}`);
    }
  }

  lines.push('');
  lines.push('【完整对话记录（请仅依据带 U 编号的成员陈述提炼，严禁把助手回复写成个人记录）】');
  let userSeq = 0;
  for (const msg of recentMessages) {
    const msgDate = formatTimestampToLocalDate(msg.createdAt, params.todayDate);
    if (msg.role === 'user') {
      userSeq += 1;
      const uid = `U${userSeq}`;
      const rawMultiline = redact(msg.content)
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/\n+/g, '\n')
        .trim();
      const bodyForValidation = rawMultiline.length > MAX_NOTE_EXTRACT_USER_CHARS
        ? rawMultiline.slice(0, MAX_NOTE_EXTRACT_USER_CHARS)
        : rawMultiline;
      const bodyForPrompt = bodyForValidation.replace(/\n+/g, ' ');
      const displayBody = rawMultiline.length > MAX_NOTE_EXTRACT_USER_CHARS
        ? `${bodyForPrompt}…`
        : bodyForPrompt;
      const attHint = msg.attachmentCount && msg.attachmentCount > 0
        ? `（附带 ${msg.attachmentCount} 张图片）`
        : '';
      userStatementsById.set(uid, bodyForValidation);
      lines.push(`[${uid} | ${msgDate} | 成员陈述] ${displayBody}${attHint}`);
    } else {
      const rawBody = redact(msg.content).replace(/\s+/g, ' ').trim();
      const body = rawBody.length > MAX_NOTE_EXTRACT_ASSISTANT_CHARS
        ? `${rawBody.slice(0, MAX_NOTE_EXTRACT_ASSISTANT_CHARS)}…`
        : rawBody;
      lines.push(`[${msgDate} | 助手回复（仅供理解问答上下文，切勿记入个人记录）] ${body}`);
    }
  }

  return {
    systemPrompt: NOTE_EXTRACTION_SYSTEM_PROMPT,
    userPrompt: lines.join('\n'),
    hasUserStatements: userSeq > 0,
    userStatementsById,
    truncatedOlderMessages
  };
}

/** 调用大模型从整段健康对话中提炼个人近期状态、行为习惯与客观补充记录（强校验原文来源防助手幻觉写入） */
export async function extractHealthNotesFromChat(params: {
  client: ModelClient;
  todayDate: string;
  member: MemberAssessmentProfile;
  messages: readonly ChatNoteExtractMessageInput[];
  existingNotes?: readonly ChatNoteExtractExistingNoteInput[];
  knownNames?: readonly string[];
  signal?: AbortSignal;
}): Promise<ChatNoteExtractionResult> {
  const knownNames = params.knownNames ?? [];
  const {
    systemPrompt,
    userPrompt,
    hasUserStatements,
    userStatementsById,
    truncatedOlderMessages
  } = buildChatNoteExtractionPrompts({
    todayDate: params.todayDate,
    member: params.member,
    messages: params.messages,
    ...(params.existingNotes ? { existingNotes: params.existingNotes } : {}),
    knownNames
  });

  if (!hasUserStatements) {
    return {
      items: [],
      reasonIfEmpty: '当前对话中没有成员本人的状态或情况描述，暂无需记入个人记录。',
      truncatedOlderMessages,
      modelId: params.client.modelId ?? 'none',
      latencyMs: 0,
      httpCallsMade: 0
    };
  }

  const res = await params.client.generateStructured({
    purpose: 'chat_note',
    systemPrompt,
    userPrompt,
    schema: rawChatExtractedNotesSchema,
    maxOutputTokens: 1_600,
    temperature: 0.1,
    timeouts: { ttfbMs: 45_000, idleMs: 30_000, totalMs: 90_000 },
    ...(params.signal ? { signal: params.signal } : {})
  });

  const seenExactKeys = new Set<string>();
  const seenUndatedHistoryKeys = new Set<string>();
  for (const existing of params.existingNotes ?? []) {
    const cleanExisting = redactPiiText(existing.content, knownNames);
    const datedKey = normalizeNoteDedupKey(`${existing.kind}|${existing.effectiveDate ?? ''}|${cleanExisting}`);
    if (datedKey) seenExactKeys.add(datedKey);
    if (existing.kind === '既往史' || existing.kind === '过敏史') {
      const historyKey = normalizeNoteDedupKey(`${existing.kind}|${cleanExisting}`);
      if (historyKey) seenUndatedHistoryKeys.add(historyKey);
    }
  }

  const items: V4ChatExtractedNoteCandidate[] = [];
  for (const rawItem of res.data.items) {
    if (items.length >= MAX_EXTRACTED_NOTES_PER_CALL) break;

    const uid = rawItem.sourceMessageId.trim().toUpperCase();
    const matchedUserText = userStatementsById.get(uid);
    if (!matchedUserText) continue;

    const normUserText = normalizeNoteDedupKey(matchedUserText);
    const normQuote = normalizeNoteDedupKey(redactPiiText(rawItem.sourceQuote, knownNames));
    if (normQuote.length < 2 || !normUserText.includes(normQuote)) {
      continue;
    }

    const cleanedContent = cleanExtractedNoteContent(rawItem.content, knownNames);
    if (cleanedContent.length < 2) continue;

    const rawDate = rawItem.effectiveDate?.trim() ?? '';
    const effectiveDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && isValidHealthDateString(rawDate)
      ? rawDate
      : params.todayDate;

    if (!isExtractedNoteGroundedInUserText(cleanedContent, matchedUserText, effectiveDate)) {
      continue;
    }

    const datedDedupKey = normalizeNoteDedupKey(`${rawItem.kind}|${effectiveDate}|${cleanedContent}`);
    if (!datedDedupKey || seenExactKeys.has(datedDedupKey)) continue;
    if (rawItem.kind === '既往史' || rawItem.kind === '过敏史') {
      const historyKey = normalizeNoteDedupKey(`${rawItem.kind}|${cleanedContent}`);
      if (seenUndatedHistoryKeys.has(historyKey)) continue;
      seenUndatedHistoryKeys.add(historyKey);
    }
    seenExactKeys.add(datedDedupKey);

    const evidenceQuote = cleanExtractedNoteContent(rawItem.sourceQuote, knownNames);
    items.push({
      kind: rawItem.kind,
      effectiveDate,
      content: cleanedContent,
      sourceMessageId: uid,
      ...(evidenceQuote ? { evidenceQuote } : {})
    });
  }

  const cleanReason = res.data.reasonIfEmpty
    ? cleanExtractedNoteContent(res.data.reasonIfEmpty, knownNames)
    : null;

  return {
    items,
    reasonIfEmpty: items.length === 0
      ? (cleanReason || '这段对话未发现需要新增的个人近期状态、自测数据或生活习惯信息。')
      : null,
    truncatedOlderMessages,
    modelId: res.modelId,
    latencyMs: res.latencyMs,
    httpCallsMade: res.httpCallsMade
  };
}
