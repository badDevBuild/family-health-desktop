import { z } from 'zod';
import { clinicalFocusedReviewV1Schema, type MemberAssessmentCandidateV3, type MemberEvidencePackageV3 } from '@contracts';
import { assessmentAuditNode } from './assessment-review-audit.js';
import type { recordedResultBoundaries, unresolvedRecordedResultFields } from './assessment-recorded-result-bounds.js';
import { visibleAssessmentTextFields } from './assessment-validation.js';

const wireFormat = 'recorded-result-fields-v1';
const decisionSchema = z.union([
  z.object({ decision: z.literal('replace'), text: z.string().trim().min(1).max(320) }).strict(),
  z.object({ decision: z.enum(['keep', 'hold']), text: z.null() }).strict()
]);
const requestHeader = z.object({
  wireFormat: z.literal(wireFormat), personId: z.string().min(1), inputSignature: z.string().regex(/^[a-f0-9]{64}$/u),
  reviewPolicy: z.literal('model_semantics_v1'), targets: z.array(z.string()).min(1),
  fields: z.array(z.object({ key: z.string().regex(/^field_[1-9]\d*$/u), targetId: z.string(), field: z.string() }).strict()).min(1)
}).strict();
type ReviewTarget = Exclude<NonNullable<ReturnType<typeof assessmentAuditNode>>, { nodeType: 'knowledge_source' | 'question' }>;
type FieldItem = {
  key: string;
  targetId: string;
  field: string;
  target: ReviewTarget;
  currentText: string;
  facts: Array<{ item: string; rawValue: string; unit: string | null; clinicalDate: string | null; quotes: string[] }>;
};

function outputContract(keys: readonly string[]) {
  return z.object({ resultsByField: z.object(Object.fromEntries(keys.map(key => [key, decisionSchema]))).strict() }).strict();
}

function replaceVisibleText(node: Record<string, unknown>, path: string, original: string, replacement: string): boolean {
  const parts = path.replace(/\[(\d+)\]/gu, '.$1').split('.');
  const field = parts.pop()!;
  let parent = node;
  for (const part of parts) {
    const child = Object.hasOwn(parent, part) ? parent[part] : null;
    if (child === null || typeof child !== 'object') return false;
    parent = child as Record<string, unknown>;
  }
  if (!Object.hasOwn(parent, field) || parent[field] !== original) return false;
  parent[field] = replacement;
  return true;
}

/** 模型只写指定原句。字段路径、节点类型、其余文字与全部引用由本机保留。 */
export function prepareRecordedResultFieldReview(candidate: MemberAssessmentCandidateV3,
  pending: ReturnType<typeof unresolvedRecordedResultFields>, boundaries: ReturnType<typeof recordedResultBoundaries>,
  evidence: MemberEvidencePackageV3) {
  const evidenceById = new Map(evidence.evidenceCatalog.map(ref => [ref.id, ref]));
  const factsById = new Map(evidence.facts.map(fact => [fact.observationId, fact]));
  const items: FieldItem[] = [];
  for (const { targetId, field } of pending) {
    if (items.some(item => item.targetId === targetId && item.field === field)) continue;
    const target = assessmentAuditNode(candidate, targetId);
    if (!target || target.nodeType === 'knowledge_source' || target.nodeType === 'question') return null;
    const currentText = visibleAssessmentTextFields(target.value).find(item => item.field === field)?.text;
    if (!currentText) return null;
    const facts = boundaries.filter(boundary => boundary.affected.some(item => item.targetId === targetId && item.field === field))
      .map(boundary => {
        const refs = boundary.evidenceIds.map(id => evidenceById.get(id));
        const observationId = refs[0]?.observationId;
        const fact = observationId ? factsById.get(observationId) : undefined;
        return { item: boundary.originalName, rawValue: boundary.rawValue, unit: boundary.unit,
          clinicalDate: fact?.clinicalDate ?? null, quotes: [...new Set(refs.flatMap(ref => ref?.quote ? [ref.quote] : []))] };
      });
    if (!facts.length) return null;
    items.push({ key: `field_${items.length + 1}`, targetId, field, target, currentText, facts });
  }
  if (!items.length) return null;
  const targets = [...new Set(items.map(item => item.targetId))];
  const fields = items.map(({ key, targetId, field }) => ({ key, targetId, field }));
  const request = { wireFormat, personId: candidate.personId, inputSignature: candidate.inputSignature,
    reviewPolicy: 'model_semantics_v1', targets, fields };
  const material = items.map(({ key, currentText, facts }) => ({
    key, currentText, facts, problem: '原资料记录了测量结果，缺少判定标准。本句将实测结果解释为已合格或达标。'
  }));
  const schema = outputContract(fields.map(item => item.key));
  const turn = {
    prompt: '# 根据原报告定点复核综合正文\n以下材料是待核对的原句和原文。每个 field_N 仅返回 decision 和 text。'
      + '可据原文更正时，填 replace 和整句新正文，简要保留原有事实与必要的判断边界。引用实测值时沿用原文的比较符、数值和单位。'
      + '不要自行判断合格程度、改写其他内容或增添医嘱。原句完全有据时填 keep，缺依据且无法更正时填 hold，这两种情况的 text 为 null。'
      + '\n只输出一个 JSON 对象 resultsByField，每个输入键各出现一次。\n'
      + `REVIEW_REQUEST=${JSON.stringify(request)}\nFIELD_REVIEW_MATERIAL=${JSON.stringify(material)}`,
    outputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    allowWebSearch: false
  };
  return { turn, targets, restore(output: unknown) {
    const parsed = schema.safeParse(output);
    if (!parsed.success) return null;
    const results = [];
    for (const targetId of targets) {
      const changes = items.filter(item => item.targetId === targetId).map(item => ({
        ...item, response: parsed.data.resultsByField[item.key]!
      }));
      if (changes.some(item => item.response.decision === 'hold')) {
        results.push({ targetId, verdict: 'hold', replacement: null, reason: '定点复核暂缓该字段所属的结论。' });
        continue;
      }
      const replacement = structuredClone(changes[0]!.target);
      let changed = false;
      for (const { field, currentText, response } of changes) {
        if (response.decision !== 'replace') continue;
        if (!replaceVisibleText(replacement.value, field, currentText, response.text)) return null;
        changed = true;
      }
      results.push(changed
        ? { targetId, verdict: 'replace', replacement, reason: '按原报告更正指定字段。' }
        : { targetId, verdict: 'pass', replacement: null, reason: '定点复核选择保留原句。' });
    }
    const review = clinicalFocusedReviewV1Schema.safeParse({
      schemaVersion: 1, personId: candidate.personId, inputSignature: candidate.inputSignature, results
    });
    return review.success ? review.data : null;
  } };
}

/** 复用供应商原生结构化约束及 JSON 回退。任务身份保留在本机的完整请求签名中。 */
export function bindRecordedResultFieldReviewApiRequest(prompt: string, outputSchema: Record<string, unknown>) {
  if (!prompt.startsWith('# 根据原报告定点复核综合正文\n')) return undefined;
  const line = prompt.split('\n').find(part => part.startsWith('REVIEW_REQUEST='));
  if (!line) return undefined;
  const parsed = requestHeader.safeParse(JSON.parse(line.slice('REVIEW_REQUEST='.length)));
  if (!parsed.success) return undefined;
  const { personId: _member, inputSignature: _signature, ...request } = parsed.data;
  const keys = request.fields.map(item => item.key);
  if (new Set(keys).size !== keys.length
    || JSON.stringify(z.toJSONSchema(outputContract(keys), { target: 'draft-7' })) !== JSON.stringify(outputSchema)) return undefined;
  return { prompt: prompt.replace(line, () => `REVIEW_REQUEST=${JSON.stringify(request)}`),
    outputSchema, useNativeOutputSchema: true as const, restore: (value: unknown) => value };
}
