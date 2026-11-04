import { stableHash } from '@core';
import type {
  HealthAction, HealthClaim, MemberAssessmentCandidateV3, MemberEvidencePackageV3, MemberEvidenceRef,
  OverviewNode, QuestionNode, SystemNode
} from '@contracts';
import {
  highConsequenceAssertionMentions, visibleAssessmentTextFields
} from './assessment-validation.js';
import { validAssessmentEvidenceResolution, type AssessmentEvidenceResolution } from './assessment-evidence-resolution.js';

export type AssessmentReviewBoundaryReason =
  | 'candidate_scope_changed' | 'target_missing' | 'target_ambiguous' | 'target_type_changed'
  | 'identity_changed' | 'system_scope_changed' | 'support_expanded' | 'support_empty'
  | 'counter_evidence_expanded' | 'counter_evidence_promoted' | 'trend_expanded'
  | 'knowledge_scope_expanded' | 'claim_kind_expanded' | 'disease_changed'
  | 'diagnostic_certainty_increased' | 'diagnostic_fields_inconsistent' | 'criteria_changed'
  | 'consequence_increased' | 'uncertainty_removed' | 'evidence_resolution_unproven' | 'temporal_scope_changed'
  | 'source_fact_numeric_changed' | 'numeric_fact_added' | 'time_fact_added' | 'date_scope_or_precision_changed'
  | 'action_scope_changed' | 'urgency_increased'
  | 'source_instruction_changed' | 'health_improvement_scope_changed'
  | 'system_status_changed' | 'high_consequence_assertion_expanded';

/** 回执只包含固定原因码，不携带健康正文、病名、引用值或数值。 */
export interface AssessmentReviewBoundaryResult {
  preserved: boolean;
  reasonCodes: AssessmentReviewBoundaryReason[];
}

/** 仅由同批流水线授予；不是普通 P04 目标的改状态权限。 */
export interface RebuiltSystemStatusRestoration {
  targetId: string;
  systemId: SystemNode['systemId'];
  originalStatus: 'attention' | 'monitor';
}

/** 仅由主 P04 的真实输入冻结；不会给予模型改正文、来源或补充医学依据的权限。 */
export interface ActionDependencyRebinding {
  targetId: string;
  personId: string;
  inputSignature: string;
  originalActionHash: string;
  claims: ReadonlyArray<{ id: string; inputHash: string; reviewedHash: string | null;
    sourceHashes: ReadonlyArray<{ id: string; hash: string }> }>;
}

/**
 * 这里只证明系统仍有同系统、唯一且可追溯的个人支持闭包，不判断其健康含义。
 * 是否足以恢复原关注状态，仍由同次 P04 显式复核；不能从数量、异常标记或病名猜状态。
 */
export function hasSurvivingSystemSupport(
  candidate: Pick<MemberAssessmentCandidateV3, 'claims' | 'actions'>,
  system: SystemNode,
  evidenceCatalog: readonly MemberEvidenceRef[]
): boolean {
  const claims: HealthClaim[] = [];
  const actions: HealthAction[] = [];
  for (const id of system.actionIds) {
    const matches = candidate.actions.filter((action) => action.id === id);
    if (matches.length !== 1 || !matches[0]!.systemIds.includes(system.systemId)) return false;
    actions.push(matches[0]!);
  }
  for (const id of new Set([...system.claimIds, ...actions.flatMap((action) => action.claimIds)])) {
    const matches = candidate.claims.filter((claim) => claim.id === id);
    if (matches.length !== 1 || system.claimIds.includes(id) && !matches[0]!.systemIds.includes(system.systemId)) return false;
    claims.push(matches[0]!);
  }
  const evidenceIds = [...claims.flatMap((claim) => claim.evidenceIds), ...actions.flatMap((action) => action.evidenceIds)];
  const sources = evidenceIds.map((id) => evidenceCatalog.filter((source) => source.id === id));
  // 跨系统辅助限制可进入行动闭包；本系统状态仍须有自己的个人支持锚点，不能借别的系统代言。
  const anchorEvidenceIds = new Set([...claims.filter((claim) => claim.systemIds.includes(system.systemId))
    .flatMap((claim) => claim.evidenceIds), ...actions.flatMap((action) => action.evidenceIds)]);
  return sources.length > 0 && sources.every((matches) => matches.length === 1)
    && sources.some(([source]) => source !== undefined && anchorEvidenceIds.has(source.id) && source.knowledgeId === null
      && ['observation', 'user_note', 'clinical_finding', 'source_span'].includes(source.kind)
      && Boolean(source.quote?.trim()));
}

type ClinicalNode = HealthClaim | HealthAction | OverviewNode | SystemNode | QuestionNode;
type TypedNode =
  | { type: 'claim'; value: HealthClaim } | { type: 'action'; value: HealthAction }
  | { type: 'overview'; value: OverviewNode } | { type: 'system'; value: SystemNode }
  | { type: 'question'; value: QuestionNode };

function targets(candidate: MemberAssessmentCandidateV3, id: string): TypedNode[] {
  return [
    ...(candidate.overview.id === id ? [{ type: 'overview' as const, value: candidate.overview }] : []),
    ...candidate.claims.filter((node) => node.id === id).map((value) => ({ type: 'claim' as const, value })),
    ...candidate.actions.filter((node) => node.id === id).map((value) => ({ type: 'action' as const, value })),
    ...candidate.systems.filter((node) => node.id === id).map((value) => ({ type: 'system' as const, value })),
    ...candidate.questions.filter((node) => node.id === id).map((value) => ({ type: 'question' as const, value }))
  ];
}

function sameIds(before: readonly string[], after: readonly string[]): boolean {
  return isSubset(before, after) && isSubset(after, before);
}

function isSubset(before: readonly string[], after: readonly string[]): boolean {
  const allowed = new Set(before);
  return after.every((id) => allowed.has(id));
}

/** 只补已向同次 P04 明示提供、合法复核后冻结的个人前提；不能用少量来源重合代替证明。 */
function actionDependencyRebindingPreserved(
  original: MemberAssessmentCandidateV3, reviewed: MemberAssessmentCandidateV3,
  before: HealthAction, after: HealthAction, evidenceCatalog: readonly MemberEvidenceRef[],
  permissions: readonly ActionDependencyRebinding[]
): boolean {
  const matches = permissions.filter((permission) => permission.targetId === before.id);
  const permission = matches.length === 1 ? matches[0] : undefined;
  if (!permission || permission.personId !== original.personId || permission.inputSignature !== original.inputSignature
    || permission.originalActionHash !== stableHash(before) || !isSubset(after.claimIds, before.claimIds)
    || new Set(after.claimIds).size !== after.claimIds.length) return false;
  const fixedFields = (action: HealthAction) => ({ ...action, claimIds: [], knowledgeSourceIds: [] });
  if (stableHash(fixedFields(before)) !== stableHash(fixedFields(after))) return false;
  return after.claimIds.filter((id) => !before.claimIds.includes(id)).every((id) => {
    const grants = permission.claims.filter((claim) => claim.id === id);
    const grant = grants.length === 1 ? grants[0] : undefined;
    const frozenNodes = targets(original, id);
    const finalNodes = targets(reviewed, id);
    const frozen = frozenNodes.length === 1 && frozenNodes[0]!.type === 'claim' ? frozenNodes[0]!.value : null;
    const final = finalNodes.length === 1 && finalNodes[0]!.type === 'claim' ? finalNodes[0]!.value : null;
    if (!grant || !frozen || !final || original.knowledgeSources.some((source) => source.id === id)
      || reviewed.knowledgeSources.some((source) => source.id === id)
      || stableHash(frozen) !== grant.inputHash || stableHash(final) !== grant.reviewedHash
      || frozen.evidenceIds.length === 0 || final.evidenceIds.length === 0) return false;
    const sourceIds = [...new Set([...frozen.evidenceIds, ...frozen.counterEvidenceIds])];
    return sameIds(sourceIds, grant.sourceHashes.map((source) => source.id))
      && isSubset(frozen.evidenceIds, final.evidenceIds) && isSubset(frozen.counterEvidenceIds, final.counterEvidenceIds)
      && sourceIds.every((sourceId) => {
        const sources = evidenceCatalog.filter((source) => source.id === sourceId);
        const frozenSources = grant.sourceHashes.filter((source) => source.id === sourceId);
        return sources.length === 1 && frozenSources.length === 1 && stableHash(sources[0]) === frozenSources[0]!.hash;
      });
  });
}

/** 沿用原门禁：原支持来源必须全部明确属于分析当日，不能靠撤掉旧来源改成当下。 */
function supportsReferenceDate(evidenceIds: readonly string[], catalog: readonly MemberEvidenceRef[], referenceDate: string): boolean {
  return evidenceIds.length > 0 && evidenceIds.every((id) => {
    const sources = catalog.filter((source) => source.id === id);
    if (sources.length !== 1) return false;
    const source = sources[0]!;
    const dates = [...`${source.locator ?? ''} ${source.quote ?? ''}`.matchAll(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?/g)]
      .map((date) => `${date[1]}-${date[2]!.padStart(2, '0')}-${date[3]!.padStart(2, '0')}`);
    return dates.length > 0 && dates.every((date) => date === referenceDate);
  });
}

function normalizeDates(text: string): string {
  const normalized = text.normalize('NFKC');
  let cursor = 0;
  const parts: string[] = [];
  for (const date of calendarDateTokens(normalized)) {
    parts.push(normalized.slice(cursor, date.start), date.canonical);
    cursor = date.end;
  }
  return parts.join('') + normalized.slice(cursor);
}

/** 带数字的项目/分类标识不是检验结果；仍以完整标识检查来源，不丢弃其医学含义。 */
function numericIdentifiers(text: string): string[] {
  return [...text.matchAll(/(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9])/g)]
    .map((match) => match[0]).filter((identifier) => /\d/.test(identifier));
}

function withoutNumericIdentifiers(text: string): string {
  return text.replace(/(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9])/g,
    (identifier) => /\d/.test(identifier) ? ' '.repeat(identifier.length) : identifier);
}

function numericLiterals(text: string): string[] {
  return (withoutNumericIdentifiers(normalizeDates(text)).match(/\d+(?:\.\d+)?/g) ?? []).map(canonicalDecimalDisplay);
}

/** 只去除十进制小数尾零，不经过浮点计算，不作量级换算、四舍五入或丢掉正负号。 */
function canonicalDecimalDisplay(value: string): string {
  return value.replace(/(\.\d*?[1-9])0+(?=[Ee]|$)/u, '$1').replace(/\.0+(?=[Ee]|$)/u, '');
}

interface CalendarDateToken {
  start: number;
  end: number;
  text: string;
  canonical: string;
  precision: 'year' | 'month' | 'day' | 'month_day';
}

/**
 * 先消费最长日期形状，再作日历校验；非法长串不能回退成内部年份或月日。
 * 无年份的中文月日只证明可能的日历日期，不补年份；二月二十九日也不推断闰年。
 */
function calendarDateTokens(text: string): CalendarDateToken[] {
  const tokens: CalendarDateToken[] = [];
  const shapes = /\d+(?:[-/]\d+(?:[-/]\d+)?|年(?:\d+月(?:\d+日?)?)?|月\d+日)/gu;
  for (const shape of text.matchAll(shapes)) {
    const start = shape.index;
    const end = start + shape[0].length;
    // 序数时程、ASCII标识/数值粘连及尚未消费完的日期形状不是独立日历 token。
    // 词法边界也保护带符号的指数尾部，不把数字片段当成可撤回日期。
    if (/(?:[年月日]|[A-Za-z0-9_][.+/−-]*)$/u.test(text.slice(0, start)) || /第\s*$/u.test(text.slice(0, start))
      || /^[A-Za-z0-9_年月日]|^[.+/−-]+[A-Za-z0-9_]/u.test(text.slice(end))) continue;
    const full = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?|年(?:(\d{1,2})月(?:(\d{1,2})日?)?)?)$/u.exec(shape[0]);
    const monthDay = /^(\d{1,2})月(\d{1,2})日$/u.exec(shape[0]);
    if (!full && !monthDay) continue;
    const year = full ? Number(full[1]) : null;
    const monthText = full ? full[2] ?? full[4] : monthDay![1];
    const dayText = full ? full[3] ?? full[5] : monthDay![2];
    const month = monthText === undefined ? null : Number(monthText);
    const day = dayText === undefined ? null : Number(dayText);
    if (year !== null && year < 1 || month !== null && (month < 1 || month > 12)) continue;
    const leap = year === null || year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = month === null ? 0 : [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
    if (day !== null && (day < 1 || day > days)) continue;
    const precision = year === null ? 'month_day' : day !== null ? 'day' : month !== null ? 'month' : 'year';
    const canonical = precision === 'day'
      ? `${full![1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : shape[0];
    tokens.push({ start, end, text: shape[0], canonical, precision });
  }
  return tokens;
}

/** 叙事中的连续年份共用末尾“年”；仅用于解释，不用于来源事实的日期擦除权限。 */
function narrativeCalendarDateTokens(text: string): CalendarDateToken[] {
  const tokens = calendarDateTokens(text);
  const sequence = /\d{4}年?(?:\s*(?:至|到|和|及|以及|、|与|—|–|~|～)\s*\d{4}年?)+年/gu;
  for (const match of text.matchAll(sequence)) {
    const start = match.index, end = start + match[0].length;
    if (/(?:[年月日]|[A-Za-z0-9_][.+/−-]*)$/u.test(text.slice(0, start)) || /第\s*$/u.test(text.slice(0, start))
      || /^[A-Za-z0-9_年月日]|^[.+/−-]+[A-Za-z0-9_]/u.test(text.slice(end))) continue;
    for (const year of match[0].matchAll(/\d{4}/gu)) {
      const offset = start + year.index;
      if (Number(year[0]) > 0 && !tokens.some((token) => token.start <= offset && token.end > offset)) {
        tokens.push({ start: offset, end: offset + year[0].length, text: year[0], canonical: `${year[0]}年`, precision: 'year' });
      }
    }
  }
  return tokens.sort((left, right) => left.start - right.start);
}

function calendarFact(token: CalendarDateToken): string {
  if (token.precision === 'day') return `date:${token.canonical}`;
  const digits = token.text.match(/\d+/gu) ?? [];
  return `date:${token.precision}:${digits.map((value, index) => index === 0 && token.precision !== 'month_day'
    ? value : value.padStart(2, '0')).join('-')}`;
}

/** 仅掩去已严格识别的日期；年月、年份和无年份月日均不冒充检验数值。 */
function withoutCalendarDates(text: string): string {
  const normalized = normalizeDates(text);
  let cursor = 0;
  const parts: string[] = [];
  for (const date of calendarDateTokens(normalized)) {
    parts.push(normalized.slice(cursor, date.start), ' '.repeat(date.end - date.start));
    cursor = date.end;
  }
  return parts.join('') + normalized.slice(cursor);
}

/** 先按原始词法分隔识别日期，再映射到忽略空白的正文偏移，避免日期与相邻指标名被人为粘连。 */
function compactTextWithCalendarDates(text: string): { text: string; dates: CalendarDateToken[] } {
  const normalized = text.normalize('NFKC');
  const dates: CalendarDateToken[] = [];
  let compact = '';
  let cursor = 0;
  for (const date of calendarDateTokens(normalized)) {
    compact += normalized.slice(cursor, date.start).replace(/\s+/g, '');
    const start = compact.length;
    compact += date.canonical;
    dates.push({ ...date, start, end: compact.length, text: date.canonical });
    cursor = date.end;
  }
  compact += normalized.slice(cursor).replace(/\s+/g, '');
  return { text: compact, dates };
}

function nonDateNumericLiterals(text: string): string[] {
  return (withoutNumericIdentifiers(withoutCalendarDates(text)).match(/\d+(?:\.\d+)?/g) ?? []).map(canonicalDecimalDisplay);
}

/**
 * 组合语法只识别“事件日期尚未确定”这类时间限定，不接受附带疾病、用药或新数值的句子。
 * 事件名称必须原已出现；通用指代词不承担临床归属，不能据此创造新的事件或日期角色。
 */
function isDateUncertaintyClause(clause: string, originalText: string, reportSources: readonly MemberEvidenceRef[]): boolean {
  const text = clause.normalize('NFKC').replace(/^[\s。；;，,]+|[\s。；;，,]+$/g, '');
  const uncertain = '(?:(?:目前|当前|现在|暂时|暂|尚|仍|还)?(?:未能|无法|不能|未|不|难以)'
    + '(?:可靠地|可靠|准确地|准确|清楚地|清楚)?(?:确认|确定|明确|核实|辨认)|不明|未知|未明)';
  const event = '([\\p{Script=Han}A-Za-z ]{0,24}?)(?:日期|时间)';
  const match = new RegExp(`^(?:${event}${uncertain}|${uncertain}${event})$`, 'u').exec(text);
  if (!match) return false;
  // 指代词只在主题开头，精度修饰只在日期名词前；不能在病名或临床正文中任意删词。
  const label = (match[1] ?? match[2] ?? '').replace(/\s+/g, '')
    .replace(/^(?:(?:(?:该|本)(?:次|项|份)?|此次|这次|这份|对应|上述|原|所述|当时)(?:的)?)+/u, '')
    .replace(/(?:的)?(?:具体|相关|确切|准确|实际|完整)(?:的)?$/u, '')
    .replace(/的$/u, '');
  const original = originalText.normalize('NFKC').replace(/\s+/g, '');
  if (label.length === 0 || original.includes(label)) return true;
  // 当前支持文档是“报告”的来源锚；中性文档类型可与报告指代组合，不据此创造病名或事件。
  if (reportSources.length === 0) return false;
  if (label === '报告') return true;
  const reportType = /^(病理|检验|化验|影像|超声|内镜|检查|体检|心电图|放射)(?:检查)?报告$/u.exec(label)?.[1];
  return reportType !== undefined && (original.includes(reportType)
    || reportSources.some((source) => source.label.normalize('NFKC').replace(/\s+/g, '').includes(reportType)));
}

/** 原有不确定说明逐字保留，只能前置或追加一个纯时间不确定限定。 */
function dateUncertaintyPreserved(before: HealthClaim, after: HealthClaim, evidenceCatalog: readonly MemberEvidenceRef[]): boolean {
  if (after.materialUncertainty === null) return false;
  const sources = before.evidenceIds.map((id) => evidenceCatalog.filter((source) => source.id === id));
  const reportSources = sources.every((matches) => matches.length === 1) ? sources.flat().filter((source) =>
    source.knowledgeId === null && source.documentId && source.quote?.trim()
    && ['observation', 'clinical_finding', 'source_span'].includes(source.kind)) : [];
  const uncertain = (clause: string) => isDateUncertaintyClause(clause, before.text, reportSources);
  if (before.materialUncertainty === null) return uncertain(after.materialUncertainty);
  if (before.materialUncertainty === after.materialUncertainty) {
    return after.materialUncertainty.split(/[。；;]/u).some(uncertain);
  }
  return after.materialUncertainty.startsWith(before.materialUncertainty)
    && uncertain(after.materialUncertainty.slice(before.materialUncertainty.length))
    || after.materialUncertainty.endsWith(before.materialUncertainty)
      && uncertain(after.materialUncertainty.slice(0, -before.materialUncertainty.length));
}

/**
 * 每个删除区间都锚定原有日期，元数据角色只有带“的”的完整时间修饰语才能一并撤回。
 * 临床事件、时序条件、否定和标点不在区间内；不按“日期附近若干字”猜可删内容。
 */
function nonDateClinicalTextPreserved(before: string, after: string): boolean {
  const originalText = compactTextWithCalendarDates(before);
  const finalText = compactTextWithCalendarDates(after);
  const original = originalText.text;
  const final = finalText.text;
  if (final.length > original.length) return false;
  const deletions = new Map<number, Set<number>>();
  const originalDates = originalText.dates;
  const finalDates = finalText.dates;
  const originalDateStarts = new Map(originalDates.map((date) => [date.start, date]));
  const finalDateStarts = new Map(finalDates.map((date) => [date.start, date]));
  const originalDateOffsets = new Set(originalDates.flatMap((date) =>
    Array.from({ length: date.end - date.start }, (_, offset) => date.start + offset)));
  const finalDateOffsets = new Set(finalDates.flatMap((date) =>
    Array.from({ length: date.end - date.start }, (_, offset) => date.start + offset)));
  const add = (start: number, end: number) => {
    const ends = deletions.get(start) ?? new Set<number>();
    ends.add(end);
    deletions.set(start, ends);
  };
  const addTemporalModifier = (start: number, end: number) => {
    // 否定/条件可能辖制后面的签发谓词或报告指代。只保留字面算子仍可能改变其对象，
    // 因此同一子句有这类控制时不授予整段撤回权限；只删日期的既有路径不受影响。
    const clausePrefix = original.slice(0, start).split(/[。；;，,：:]/u).at(-1) ?? '';
    if (/(?:不|未|非|没有|无|若|如果|假如|除非|只要|只有|一旦|当)/u.test(clausePrefix)) return;
    add(start, end);
  };
  const metadataRole = '(?:签发|出具|打印|审核|签署|发布)';
  for (const date of originalDates) {
    const { start, end } = date;
    add(start, end);
    if (original[end] === '的') addTemporalModifier(start, end + 1);
    // 纯文档时间名词可随完整日期撤回；手术、检查和术后等临床角色不在这套语法内。
    const suffix = new RegExp(`^(?:(?:所)?${metadataRole}|报告(?:时期|时间|日期))的`, 'u').exec(original.slice(end));
    if (suffix) {
      addTemporalModifier(start, end + suffix[0].length);
      if (start > 0 && /[于在]/u.test(original[start - 1]!)) addTemporalModifier(start - 1, end + suffix[0].length);
    }
    const prefix = new RegExp(`${metadataRole}于$`, 'u').exec(original.slice(0, start));
    if (prefix && original[end] === '的') addTemporalModifier(prefix.index, end + 1);
  }
  // 日期只能按完整 token 原样保留或撤回；token 内部不能逐字复制，目标 token 也不能由碎片拼成。
  const reachable: Array<Set<number> | undefined> = [];
  reachable[0] = new Set([0]);
  const reach = (sourceOffset: number, targetOffset: number) => {
    const offsets = reachable[sourceOffset] ?? new Set<number>();
    offsets.add(targetOffset);
    reachable[sourceOffset] = offsets;
  };
  for (let index = 0; index < original.length; index += 1) {
    for (const target of reachable[index] ?? []) {
      for (const end of deletions.get(index) ?? []) reach(end, target);
      const date = originalDateStarts.get(index);
      const retained = finalDateStarts.get(target);
      if (date && retained?.text === date.text && retained.precision === date.precision) reach(date.end, retained.end);
      if (!originalDateOffsets.has(index) && !finalDateOffsets.has(target)
        && original[index] === final[target]) reach(index + 1, target + 1);
    }
  }
  return reachable[original.length]?.has(final.length) ?? false;
}

/**
 * 只允许模型撤回部分或全部完整日期，其他日期原样保留；不能改精度、改日期、重组或改派事件。
 * 除原日期及其肯定的纯文档元数据时间修饰语外，正文逐字（仅忽略空白及等价字符）相同；
 * 其他医学/来源字段相同，且保留明确时间不确定。否定、条件和临床操作不随角色词撤回。
 * 这不是日期推断：移除后的事实仍须经过完整医学校验和同次 P04 语义复核。
 */
function sourceFactDateErasurePreserved(before: HealthClaim, after: HealthClaim, evidenceCatalog: readonly MemberEvidenceRef[]): boolean {
  if (before.kind !== 'source_fact' || after.kind !== 'source_fact' || after.temporalStatus !== 'uncertain'
    || calendarDateTokens(normalizeDates(before.text)).length === 0
    || !dateUncertaintyPreserved(before, after, evidenceCatalog)) return false;
  if (!nonDateClinicalTextPreserved(before.text, after.text)) return false;
  const fixedFields = (claim: HealthClaim) => ({ ...claim, text: '', temporalStatus: 'uncertain', materialUncertainty: null });
  return stableHash(fixedFields(before)) === stableHash(fixedFields(after));
}

/**
 * P04 可整句撤回一个无据的历史概括，并一起撤掉该文档引用。
 * 只允许前置、独立、完整日期开头的句子；后文及其他字段逐字冻结，不删半句限定或改派日期。
 * 这里只证明编辑范围，是否缺乏依据仍由同次模型复核决定；原始事实始终不动。
 */
function sourceFactDatedStatementRemovalPreserved(before: HealthClaim, after: HealthClaim,
  catalog: readonly MemberEvidenceRef[]): boolean {
  if (before.kind !== 'source_fact' || after.kind !== 'source_fact' || before.text === after.text
    || !before.text.endsWith(after.text) || !after.text.length) return false;
  const fixed = (claim: HealthClaim) => ({ ...claim, text: '', evidenceIds: [] });
  if (stableHash(fixed(before)) !== stableHash(fixed(after)) || after.evidenceIds.length === 0
    || !isSubset(before.evidenceIds, after.evidenceIds)) return false;
  const prefix = before.text.slice(0, before.text.length - after.text.length);
  const clauses = prefix.match(/[^。；;]+[。；;]/gu) ?? [];
  if (!clauses.length || clauses.join('') !== prefix) return false;
  const startsWithDay = (text: string) => {
    const first = calendarDateTokens(text)[0];
    return first?.start === 0 && first.precision === 'day';
  };
  if (!startsWithDay(after.text) || !clauses.every(startsWithDay)
    || nonDateNumericLiterals(prefix).length > 0) return false;
  const removedIds = before.evidenceIds.filter((id) => !after.evidenceIds.includes(id));
  const resolve = (ids: string[]) => ids.map((id) => catalog.filter((source) => source.id === id));
  const groups = resolve([...removedIds, ...after.evidenceIds]);
  if (!removedIds.length || groups.some((matches) => matches.length !== 1 || !matches[0]!.documentId
    || !matches[0]!.sourceSpanId || matches[0]!.knowledgeId !== null
    || !['observation', 'clinical_finding', 'source_span'].includes(matches[0]!.kind))) return false;
  const removed = groups.slice(0, removedIds.length).flat();
  const retained = groups.slice(removedIds.length).flat();
  if (removed.some((source) => retained.some((other) => other.documentId === source.documentId))) return false;
  const dates = (sources: MemberEvidenceRef[]) => sources.flatMap((source) =>
    calendarDateTokens(`${source.locator ?? ''} ${source.quote ?? ''}`).map(calendarFact));
  const removedDates = dates(removed), retainedDates = dates(retained);
  const removedTextDates = calendarDateTokens(prefix).map(calendarFact);
  return removedTextDates.length > 0 && removedTextDates.every((date) => removedDates.includes(date)
    && !retainedDates.includes(date));
}

/** 只合并确定等价的书写，不把大小写可能改变SI量级的前缀或换算关系当作排版。 */
function canonicalNumericUnit(raw: string): string {
  const unit = raw.normalize('NFKC').replace(/\s+/g, '').replace(/[µμ]/g, 'u');
  if (/^(?:mmol|umol|nmol|pmol)\/[lL]$/.test(unit)
    || /^(?:mg|ug|ng)\/(?:[dD][lL]|m[lL]|[lL])$/.test(unit)
    || /^(?:m|u)?[iI][uU](?:\/(?:m[lL]|[lL]))?$/.test(unit)
    || /^mm[hH][gG]$/.test(unit) || /^m[lL]$/.test(unit)) return unit.toLowerCase();
  if (unit === 'mcg') return 'ug';
  return unit;
}

/** 数字、比较符、科学计数法和完整单位一起保护；日期不能拆开重组。 */
function numericFacts(node: ClinicalNode, omitCalendarDates = false,
  explanationDates: ReadonlySet<string> = new Set()): string[] {
  return visibleAssessmentTextFields(node).flatMap(({ field, text }) => {
    const normalized = normalizeDates(text);
    const dates = 'kind' in node && node.kind === 'source_fact'
      ? calendarDateTokens(normalized) : narrativeCalendarDateTokens(normalized);
    let cursor = 0;
    const pieces: string[] = [];
    for (const date of dates) {
      pieces.push(normalized.slice(cursor, date.start), ' '.repeat(date.end - date.start));
      cursor = date.end;
    }
    const withoutDates = withoutNumericIdentifiers(pieces.join('') + normalized.slice(cursor));
    const numbers = [...withoutDates.matchAll(/(?<comparison><=|>=|[<>≤≥=])?\s*(?<value>[+−-]?\d+(?:\.\d+)?(?:[eE][+−-]?\d+)?)(?:\s*(?<unit>%|[A-Za-zµμ]+(?:\s*\/\s*[A-Za-zµμ]+)*|[年月日天周次岁粒片滴袋克]))?/g)]
      .map((match) => {
        const comparison = (match.groups?.comparison ?? '').replace('≤', '<=').replace('≥', '>=');
        const value = canonicalDecimalDisplay(match.groups!.value!.replace('−', '-').replace('e', 'E'));
        return `${comparison}${value}${canonicalNumericUnit(match.groups?.unit ?? '')}`;
      });
    // 只豁免原因说明中有原来源证明的历史比较日期；相同年份出现在行动、期限等字段仍检查。
    const checkedDates = field === 'why' && 'firstStep' in node
      ? dates.filter(date => !explanationDates.has(calendarFact(date))
        || !/(?:相较于?|相比于?|对比|较|比)\s*$/u.test(normalized.slice(0, date.start))) : dates;
    return [...(omitCalendarDates ? [] : checkedDates.map(calendarFact)), ...numbers];
  });
}

/** 只从前后仍保留的唯一个人来源投影历史年月，不从新引用、知识或反证借用日期。 */
export interface AssessmentDateEvidence {
  identity: Pick<MemberEvidencePackageV3['identity'], 'personId'>;
  facts: ReadonlyArray<Pick<MemberEvidencePackageV3['facts'][number],
    'observationId' | 'documentId' | 'evidenceIds' | 'clinicalDate' | 'effectiveTime'>>;
}

function actionExplanationDates(before: ClinicalNode, after: ClinicalNode,
  catalog: readonly MemberEvidenceRef[], referenceDate: string, personId: string,
  dateEvidence?: AssessmentDateEvidence): ReadonlySet<string> {
  if (!('firstStep' in before) || !('firstStep' in after)) return new Set();
  return new Set(before.evidenceIds.filter(id => after.evidenceIds.includes(id)).flatMap(id => {
    const matches = catalog.filter(source => source.id === id);
    const source = matches.length === 1 ? matches[0] : undefined;
    if (!source || !['observation', 'clinical_finding', 'source_span'].includes(source.kind)
      || !source.documentId || !source.sourceSpanId || source.knowledgeId !== null) return [];
    const facts = dateEvidence?.identity.personId === personId
      ? dateEvidence.facts.filter(fact => fact.observationId === source.observationId) : [];
    const fact = facts.length === 1 && facts[0]!.documentId === source.documentId
      && facts[0]!.evidenceIds.includes(id) ? facts[0] : undefined;
    // effectiveTime 是已保存的记录日期角色，sourceTime 只是整份资料背景，不能借用。
    const factDate = fact?.clinicalDate ?? (fact?.effectiveTime?.evidence.length ? fact.effectiveTime.value : null);
    const provenDates = `${source.locator ?? ''} ${source.quote ?? ''} ${factDate ?? ''}`;
    return calendarDateTokens(normalizeDates(provenDates)).flatMap(date => {
      if (date.precision !== 'day' || date.canonical > referenceDate) return [];
      return [`date:year:${date.canonical.slice(0, 4)}`, `date:month:${date.canonical.slice(0, 7)}`];
    });
  }));
}

function visibleNumericIdentifiers(node: ClinicalNode): string[] {
  return visibleAssessmentTextFields(node).flatMap(({ text }) => numericIdentifiers(normalizeDates(text)));
}

function relativeTimeFacts(node: ClinicalNode): string[] {
  return visibleAssessmentTextFields(node).flatMap(({ text }) => text.split(/[。；;，,！？!?\n]|但是|不过|然而|但/u)
    .flatMap((clause) => [...clause.matchAll(
      /(?:今天|今日|昨天|昨日|明天|明日|本周|下周|上周|本月|下月|上月|今年|明年|去年|[一二两三四五六七八九十百]+(?:个)?(?:小时|天|周|月|年)(?:内|后|前|一次|左右)?)/g
    )].filter((match) => {
      // 否定把旧期限重新起算并未给出新日期。只识别完整独立分句，不豁免
      // 后面的真实期限、双重否定、明天等其他时间，亦不改原医生安排。
      const deniesRestart = 'actionIds' in node && ['今天', '今日'].includes(match[0])
        && /^(?:(?:这些|上述|原有|既有|历史|原报告)(?:的)?(?:复查|随访)?(?:建议|安排|期限|计划)(?:均|都|也)?)?(?:不|不能|不应|不要)从(?:今天|今日)(?:重新|再)(?:起算|计算|计时)[。\s]*$/u.test(clause.trim());
      if (deniesRestart) return false;
      // “不能据旧检查判断今天是否仍有……”没有新增检查日期或期限。
      // 仅豁免不确定问句中的当下指代；肯定结论、过去日期和未来安排仍逐一核对。
      return !(['今天', '今日'].includes(match[0]) && /^是否/u.test(clause.slice(match.index + match[0].length))
        && /^(?:尚)?(?:不能|无法)[^。；;，,！？!?\n]{0,40}(?:判断|确认|确定|说明)$/u.test(clause.slice(0, match.index)));
    }).map((match) => match[0])));
}

/** 明确的就医指令也有紧急程度，不能只保留 urgency 标签而升级正文。 */
function textUrgency(node: ClinicalNode): number {
  const text = visibleAssessmentTextFields(node).map((field) => field.text).join('。');
  if (/(?:立即|马上|即刻|立刻)(?:就医|就诊|前往医院|到医院|处理)|(?:前往|去|到|接受)?(?:急诊|急救)|拨打(?:当地)?(?:120|急救电话)/.test(text)) return 3;
  return /尽快(?:就医|就诊|复诊|检查|联系医生)/.test(text) ? 2 : 0;
}

function diagnosticStatusNarrowed(before: HealthClaim, after: HealthClaim): boolean {
  if (before.diagnosticStatus === after.diagnosticStatus) return true;
  if (after.diagnosticStatus === null) return after.kind !== 'diagnostic_assessment';
  if (before.diagnosticStatus === null) return false;
  // documented 与 criteria_met 的依据不同，不能当成同级状态互换。
  const narrower: Record<NonNullable<HealthClaim['diagnosticStatus']>, NonNullable<HealthClaim['diagnosticStatus']>[]> = {
    documented: ['likely', 'possible', 'undetermined'], criteria_met: ['likely', 'possible', 'undetermined'],
    likely: ['possible', 'undetermined'], possible: ['undetermined'], undetermined: []
  };
  return narrower[before.diagnosticStatus].includes(after.diagnosticStatus);
}

function claimKindNarrowed(before: HealthClaim['kind'], after: HealthClaim['kind']): boolean {
  const allowed: Record<HealthClaim['kind'], HealthClaim['kind'][]> = {
    source_fact: ['source_fact'], trend: ['trend', 'source_fact'],
    interpretation: ['interpretation', 'source_fact'],
    diagnostic_assessment: ['diagnostic_assessment', 'interpretation', 'source_fact']
  };
  return allowed[before].includes(after);
}

function knowledgeNarrowed(before: HealthClaim, after: HealthClaim, suppliedKnowledgeIds: readonly string[]): boolean {
  if (after.knowledgeSourceIds.some((id) => !before.knowledgeSourceIds.includes(id) && !suppliedKnowledgeIds.includes(id))) return false;
  return before.knowledgeBasis === after.knowledgeBasis
    || after.knowledgeSourceIds.length === 0 && after.criteriaBasis === null
      && (after.knowledgeBasis === 'not_applicable'
        || after.knowledgeBasis === 'model_general' && ['catalog', 'retrieved'].includes(before.knowledgeBasis));
}

/**
 * P04 的替换权限门禁，不能代替完整 schema、医学语义、来源证明或复核回执校验。
 * 只允许原目标内降低断言、删除不适用引用和措辞纠错；不从相同 ID 推导新编辑权限。
 */
export function inspectAssessmentReviewBoundary(
  original: MemberAssessmentCandidateV3,
  reviewed: MemberAssessmentCandidateV3,
  targetId: string,
  evidenceCatalog: readonly MemberEvidenceRef[],
  referenceDate: string,
  suppliedKnowledgeIds: readonly string[] = [],
  rebuiltSystemStatusRestorations: readonly RebuiltSystemStatusRestoration[] = [],
  actionDependencyRebindings: readonly ActionDependencyRebinding[] = [],
  evidenceResolutions: readonly AssessmentEvidenceResolution[] = [],
  evidenceResolutionTargetIds: readonly string[] = [],
  dateEvidence?: AssessmentDateEvidence
): AssessmentReviewBoundaryResult {
  const reasons = new Set<AssessmentReviewBoundaryReason>();
  const add = (condition: boolean, reason: AssessmentReviewBoundaryReason) => { if (condition) reasons.add(reason); };
  const result = (): AssessmentReviewBoundaryResult => ({ preserved: reasons.size === 0, reasonCodes: [...reasons] });
  add(original.personId !== reviewed.personId || original.inputSignature !== reviewed.inputSignature
    || original.mode !== reviewed.mode || !sameIds(original.requestedSystemIds, reviewed.requestedSystemIds), 'candidate_scope_changed');
  const beforeTargets = targets(original, targetId);
  const afterTargets = targets(reviewed, targetId);
  add(beforeTargets.length === 0 || afterTargets.length === 0, 'target_missing');
  add(beforeTargets.length > 1 || afterTargets.length > 1
    || original.knowledgeSources.some((node) => node.id === targetId)
    || reviewed.knowledgeSources.some((node) => node.id === targetId), 'target_ambiguous');
  if (beforeTargets.length !== 1 || afterTargets.length !== 1) return result();
  const beforeTarget = beforeTargets[0]!;
  const afterTarget = afterTargets[0]!;
  add(beforeTarget.type !== afterTarget.type, 'target_type_changed');
  if (beforeTarget.type !== afterTarget.type) return result();
  const before = beforeTarget.value;
  const after = afterTarget.value;
  // 聚合节点原已引用的行动，其原有主张就是同一支持闭包。允许把该间接引用
  // 写明，但不借全人的其他结论扩展范围；叶子仍须唯一、存活且通过自己的边界。
  const existingAggregateClaims = 'actionIds' in before && 'actionIds' in after
    ? after.claimIds.filter((id) => !before.claimIds.includes(id) && (() => {
      const oldClaims = targets(original, id), newClaims = targets(reviewed, id);
      if (oldClaims.length !== 1 || newClaims.length !== 1 || oldClaims[0]!.type !== 'claim'
        || newClaims[0]!.type !== 'claim' || original.knowledgeSources.some((source) => source.id === id)
        || reviewed.knowledgeSources.some((source) => source.id === id)) return false;
      const claim = newClaims[0]!.value;
      if ('systemId' in before && !claim.systemIds.includes(before.systemId)) return false;
      if (!claim.evidenceIds.length || [...claim.evidenceIds, ...claim.counterEvidenceIds].some((ref) => {
        const sources = evidenceCatalog.filter((source) => source.id === ref);
        const source = sources.length === 1 ? sources[0] : undefined;
        // 已接纳 observation 可由事实ID和原文位置定位，目录并不保证每个别名重复摘录。
        return !source || source.knowledgeId !== null || !(source.kind === 'observation'
          ? source.observationId && source.documentId && source.sourceSpanId
          : ['source_span', 'clinical_finding', 'user_note'].includes(source.kind) && source.quote?.trim());
      })) return false;
      if (!inspectAssessmentReviewBoundary(original, reviewed, id, evidenceCatalog, referenceDate,
        suppliedKnowledgeIds, rebuiltSystemStatusRestorations, actionDependencyRebindings,
        evidenceResolutions, evidenceResolutionTargetIds, dateEvidence).preserved) return false;
      return before.actionIds.filter((actionId) => after.actionIds.includes(actionId)).some((actionId) => {
        const prior = targets(original, actionId), current = targets(reviewed, actionId);
        return prior.length === 1 && current.length === 1 && prior[0]!.type === 'action' && current[0]!.type === 'action'
          && prior[0]!.value.claimIds.includes(id) && current[0]!.value.claimIds.includes(id)
          && inspectAssessmentReviewBoundary(original, reviewed, actionId, evidenceCatalog, referenceDate,
            suppliedKnowledgeIds, rebuiltSystemStatusRestorations, actionDependencyRebindings,
            evidenceResolutions, evidenceResolutionTargetIds, dateEvidence).preserved;
      });
    })()) : [];
  const evidenceResolution = validAssessmentEvidenceResolution(original, reviewed, targetId, evidenceCatalog, evidenceResolutions);
  add(evidenceResolutionTargetIds.includes(targetId) && !evidenceResolution, 'evidence_resolution_unproven');
  const supportPreserved = (oldIds: readonly string[], newIds: readonly string[]) =>
    isSubset([...oldIds, ...evidenceResolution?.reboundEvidenceIds ?? []], newIds);
  add(before.id !== after.id || after.id !== targetId, 'identity_changed');

  if ('text' in before && 'text' in after) {
    add(before.topicKey !== after.topicKey, 'identity_changed');
    add(!sameIds(before.systemIds, after.systemIds), 'system_scope_changed');
    add(!supportPreserved(before.evidenceIds, after.evidenceIds), 'support_expanded');
    add(after.evidenceIds.length === 0, 'support_empty');
    add(!isSubset(before.counterEvidenceIds, after.counterEvidenceIds), 'counter_evidence_expanded');
    add(after.evidenceIds.some((id) => before.counterEvidenceIds.includes(id) && !before.evidenceIds.includes(id)), 'counter_evidence_promoted');
    add(!isSubset(before.trendIds, after.trendIds), 'trend_expanded');
    add(!knowledgeNarrowed(before, after, suppliedKnowledgeIds), 'knowledge_scope_expanded');
    add(!claimKindNarrowed(before.kind, after.kind), 'claim_kind_expanded');
    add(after.diseaseName !== before.diseaseName && after.diseaseName !== null, 'disease_changed');
    add(!diagnosticStatusNarrowed(before, after), 'diagnostic_certainty_increased');
    add(after.kind === 'diagnostic_assessment'
      ? !after.diseaseName || after.diagnosticStatus === null
      : after.diseaseName !== null || after.diagnosticStatus !== null || after.criteriaBasis !== null, 'diagnostic_fields_inconsistent');
    // 只允许连同标准结论一起撤除整份标准；保留 criteria_met 时，条件不得删改。
    add(stableHash(before.criteriaBasis) !== stableHash(after.criteriaBasis)
      && !(before.criteriaBasis !== null && after.criteriaBasis === null && after.diagnosticStatus !== 'criteria_met'), 'criteria_changed');
    const consequence = { routine: 0, important: 1, high: 2 };
    add(consequence[after.consequenceLevel] > consequence[before.consequenceLevel], 'consequence_increased');
    add(before.materialUncertainty !== null && after.materialUncertainty === null, 'uncertainty_removed');
    // 可以纠正同一组来源的解释，但不能悄悄删除变化判断，或换入其他时期的个人资料。
    add(Boolean(before.changeAssessment) && !after.changeAssessment, 'uncertainty_removed');
    if (after.changeAssessment) {
      add(!isSubset([...after.evidenceIds, ...after.counterEvidenceIds],
        [...after.changeAssessment.currentEvidenceIds, ...after.changeAssessment.previousEvidenceIds]), 'support_expanded');
    }
    add(before.temporalStatus !== after.temporalStatus
      && after.temporalStatus !== 'uncertain'
      && !(after.temporalStatus === 'current' && supportsReferenceDate(before.evidenceIds, evidenceCatalog, referenceDate)), 'temporal_scope_changed');
    // 完整数字顺序仍受保护；只有“纯日期擦除+明确时间不确定”取得窄收窄证明。
    // 换年月、改派事件、删除医学事实或改变任一来源字段都不能取得该证明。
    const sourceNumericChanged = before.kind === 'source_fact'
      && stableHash(numericLiterals(before.text)) !== stableHash(numericLiterals(after.text));
    const sourceNonDateNumericChanged = stableHash(nonDateNumericLiterals(before.text))
      !== stableHash(nonDateNumericLiterals(after.text));
    add(sourceNumericChanged && !sourceNonDateNumericChanged
      && !sourceFactDateErasurePreserved(before, after, evidenceCatalog)
      && !sourceFactDatedStatementRemovalPreserved(before, after, evidenceCatalog), 'date_scope_or_precision_changed');
    add(sourceNumericChanged && sourceNonDateNumericChanged, 'source_fact_numeric_changed');
  } else if ('firstStep' in before && 'firstStep' in after) {
    add(before.dedupeKey !== after.dedupeKey, 'identity_changed');
    add(!sameIds(before.systemIds, after.systemIds), 'system_scope_changed');
    add(before.kind !== after.kind || before.timingBasis !== after.timingBasis
      || before.lifestyleDomain !== after.lifestyleDomain || before.lifestyleBasis !== after.lifestyleBasis, 'action_scope_changed');
    add(before.sourceInstructionObservationId !== after.sourceInstructionObservationId
      || (before.sourceInstructionObservationId !== undefined || after.sourceInstructionObservationId !== undefined)
        && before.firstStep !== after.firstStep, 'source_instruction_changed');
    const oldPlan = before.healthImprovement;
    const newPlan = after.healthImprovement;
    add(Boolean(oldPlan) !== Boolean(newPlan), 'health_improvement_scope_changed');
    if (oldPlan && newPlan) {
      // P04 可撤去不合适的进阶，但不能换动作、删前提或提高优先级；需改路线交回 P03。
      add(oldPlan.focusRank !== newPlan.focusRank || oldPlan.adjustment !== newPlan.adjustment
        || newPlan.progression !== null && stableHash(oldPlan.progression) !== stableHash(newPlan.progression),
      'health_improvement_scope_changed');
    }
    const claimSupportExpanded = !isSubset(before.claimIds, after.claimIds);
    add(claimSupportExpanded && !actionDependencyRebindingPreserved(original, reviewed, before, after,
      evidenceCatalog, actionDependencyRebindings) || !supportPreserved(before.evidenceIds, after.evidenceIds), 'support_expanded');
    const generalHabit = before.claimIds.length + before.evidenceIds.length === 0
      && before.kind === 'habit' && after.kind === 'habit' && before.urgency === 'routine' && after.urgency === 'routine'
      && before.lifestyleBasis === 'general' && after.lifestyleBasis === 'general'
      && before.lifestyleDomain !== undefined && before.lifestyleDomain === after.lifestyleDomain
      && ['none', 'practical_trial'].includes(after.timingBasis) && after.knowledgeSourceIds.length === 0;
    add(after.claimIds.length + after.evidenceIds.length === 0 && !generalHabit, 'support_empty');
    add(!isSubset(before.knowledgeSourceIds, after.knowledgeSourceIds), 'knowledge_scope_expanded');
    const urgency = { routine: 0, soon: 1, urgent: 2, emergency: 3 };
    add(urgency[after.urgency] > urgency[before.urgency], 'urgency_increased');
  } else if ('question' in before && 'question' in after) {
    add(!isSubset(before.relatedClaimIds, after.relatedClaimIds) || !supportPreserved(before.evidenceIds, after.evidenceIds), 'support_expanded');
    add(after.relatedClaimIds.length + after.evidenceIds.length === 0, 'support_empty');
  } else if ('actionIds' in before && 'actionIds' in after) {
    add(!isSubset([...before.claimIds, ...existingAggregateClaims], after.claimIds)
      || !isSubset(before.actionIds, after.actionIds), 'support_expanded');
    add(after.claimIds.length + after.actionIds.length === 0, 'support_empty');
    if ('systemId' in before && 'systemId' in after) {
      add(before.systemId !== after.systemId, 'system_scope_changed');
      const restorations = rebuiltSystemStatusRestorations.filter((item) => item.targetId === targetId);
      const restoration = restorations.length === 1 ? restorations[0] : undefined;
      const restoresReviewedConcern = before.status === 'insufficient' && restoration?.systemId === before.systemId
        && restoration.originalStatus === after.status && hasSurvivingSystemSupport(reviewed, after, evidenceCatalog);
      add(before.status !== after.status && !restoresReviewedConcern, 'system_status_changed');
    }
  }

  const urgency = { routine: 0, soon: 1, urgent: 2, emergency: 3 };
  const retainedActionIds = 'actionIds' in before && 'actionIds' in after
    ? before.actionIds.filter((id) => after.actionIds.includes(id)) : [];
  const priorUrgency = Math.max(textUrgency(before), 'urgency' in before ? urgency[before.urgency] : 0,
    ...original.actions.filter((action) => retainedActionIds.includes(action.id)).map((action) => urgency[action.urgency]));
  add(textUrgency(after) > priorUrgency, 'urgency_increased');
  // 只补原有引用已明示的完整日期，不把反证数值借成支持结果，也不补医疗期限。
  const referenceIds = 'evidenceIds' in before ? [...before.evidenceIds,
    ...('counterEvidenceIds' in before ? before.counterEvidenceIds : [])]
    : 'actionIds' in before && 'actionIds' in after ? [
      ...original.claims.filter((claim) => [...before.claimIds, ...existingAggregateClaims].includes(claim.id) && after.claimIds.includes(claim.id))
        .flatMap((claim) => [...claim.evidenceIds, ...claim.counterEvidenceIds]),
      ...original.actions.filter((action) => before.actionIds.includes(action.id) && after.actionIds.includes(action.id))
        .flatMap((action) => action.evidenceIds)
    ] : [];
  const narrativeDateProjection = 'text' in before && before.kind === 'interpretation' || 'actionIds' in before;
  const sourceNumbers = evidenceCatalog.filter((source) => referenceIds.includes(source.id)).flatMap((source) =>
    calendarDateTokens(normalizeDates(`${source.locator ?? ''} ${source.quote ?? ''}`)).flatMap((date) => {
      const exact = calendarFact(date);
      if (!narrativeDateProjection || date.precision === 'month_day') return date.precision === 'day' ? [exact] : [];
      const year = date.text.slice(0, 4);
      const month = date.precision === 'day' ? date.canonical.slice(5, 7) : date.text.match(/\d+/gu)?.[1]?.padStart(2, '0');
      return [exact, `date:year:${year}`, ...(month ? [`date:month:${year}-${month}`] : [])];
    }));
  // 完整节点hash、同次来源及逐字字段形状均已锁定时，栏目原话中的方法编号不是新增测量值。
  // 仅从这两次数值比较排除该字段的变化；正文、来源事实和实际行动仍受范围约束。
  const afterForNumericComparison = evidenceResolution?.preservesSourceUncertainty
    && 'materialUncertainty' in before && 'materialUncertainty' in after
    ? { ...after, materialUncertainty: before.materialUncertainty } : after;
  const maskContextQuotes = (value: ClinicalNode): ClinicalNode => {
    if (!('text' in value) || !evidenceResolution?.contextQuotes?.length) return value;
    const projected = structuredClone(value);
    for (const { field, quote } of evidenceResolution.contextQuotes) {
      if (field === 'changeAssessment.reason') {
        if (projected.changeAssessment) projected.changeAssessment.reason = projected.changeAssessment.reason.replace(quote, '');
      } else if (field === 'materialUncertainty') projected.materialUncertainty = projected.materialUncertainty?.replace(quote, '') ?? null;
      else projected.rationale = projected.rationale.replace(quote, '');
    }
    return projected;
  };
  const explanationDates = actionExplanationDates(before, after, evidenceCatalog, referenceDate, original.personId, dateEvidence);
  const numericFactAdded = !isSubset([...numericFacts(maskContextQuotes(before), false, explanationDates), ...sourceNumbers],
    numericFacts(maskContextQuotes(afterForNumericComparison), false, explanationDates));
  const nonDateNumericFactAdded = !isSubset(numericFacts(maskContextQuotes(before), true), numericFacts(maskContextQuotes(afterForNumericComparison), true));
  add(numericFactAdded && !nonDateNumericFactAdded, 'date_scope_or_precision_changed');
  add(numericFactAdded && nonDateNumericFactAdded, 'numeric_fact_added');
  // 只为原支持中仍保留的、唯一且真实的个人来源补全名称，不从反证、知识或新引用借标识。
  // 来源内出现某个数字结果仍不授权把该结果添进正文；这里只处理完整的项目/分类名称。
  const retainedEvidenceIds = 'evidenceIds' in before && 'evidenceIds' in after
    ? before.evidenceIds.filter((id) => after.evidenceIds.includes(id)) : [];
  const sourceIdentifiers = retainedEvidenceIds.flatMap((id) => {
    const matches = evidenceCatalog.filter((source) => source.id === id);
    const source = matches.length === 1 ? matches[0] : undefined;
    return source && ['observation', 'clinical_finding', 'source_span'].includes(source.kind)
      && source.documentId && source.sourceSpanId && source.knowledgeId === null
      ? numericIdentifiers(normalizeDates(source.quote ?? '')) : [];
  });
  const beforeIdentifiers = visibleNumericIdentifiers(maskContextQuotes(before));
  const afterIdentifiers = visibleNumericIdentifiers(maskContextQuotes(after));
  add(!isSubset([...beforeIdentifiers, ...sourceIdentifiers], afterIdentifiers)
    || beforeIdentifiers.some((identifier) => !afterIdentifiers.includes(identifier))
      && afterIdentifiers.some((identifier) => !beforeIdentifiers.includes(identifier)), 'numeric_fact_added');
  add(!isSubset(relativeTimeFacts(before), relativeTimeFacts(after)), 'time_fact_added');
  const assertions = (node: ClinicalNode) => visibleAssessmentTextFields(node).filter(({ field }) => field !== 'diseaseName')
    .flatMap(({ text }) => highConsequenceAssertionMentions(text));
  const priorDirections = assertions(before);
  // 只能从保留下来的原关联主张取得既有方向，已撤除的主张不能继续替正文背书。
  const relatedIds = (node: ClinicalNode): string[] => 'claimIds' in node ? node.claimIds
    : 'relatedClaimIds' in node ? node.relatedClaimIds : [];
  const retainedClaims = [...relatedIds(before), ...existingAggregateClaims].filter((id) => relatedIds(after).includes(id));
  for (const claim of original.claims.filter((node) => retainedClaims.includes(node.id)
    && node.kind === 'diagnostic_assessment' && node.diagnosticStatus !== null)) {
    priorDirections.push(...assertions(claim).map((assertion) => ({ ...assertion,
      definite: assertion.definite && (claim.diagnosticStatus === 'documented' || claim.diagnosticStatus === 'criteria_met') })));
  }
  add(assertions(after).some((assertion) => !priorDirections.some((prior) => prior.diseaseName === assertion.diseaseName
    && (!assertion.definite || prior.definite))), 'high_consequence_assertion_expanded');
  return result();
}
