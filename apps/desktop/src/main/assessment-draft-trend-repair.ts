import { z } from 'zod';
import { clinicalFocusedReviewV1Schema, healthClaimSchema, metricSeriesSummarySchema, type ClinicalFocusedReviewV1, type HealthClaim,
  type MemberAssessmentCandidateV3, type MemberEvidencePackageV3 } from '@contracts';
import { stableHash } from '@core';
import { compactReviewMaterialV2, REVIEW_TRANSPORT_V2_INSTRUCTIONS } from './assessment-review-transport.js';
import { focusedReviewFactContext } from './assessment-review-comparison-sources.js';

type Schema = Record<string, unknown>;
type ClaimDecision = ClinicalFocusedReviewV1['results'][number];
const comparisonJudgment = healthClaimSchema.shape.changeAssessment.unwrap().omit({ currentEvidenceIds: true, previousEvidenceIds: true });

/** 只给本轮实发的趋势编号，事实和引用的其它输出约束保持原契约。 */
export function scopeDraftTrendIds(schema: Schema, trendIds: readonly string[]): Schema {
  const properties = schema.properties as Record<string, Schema>;
  const claims = properties.claims!;
  const items = claims.items as Schema;
  const fields = items.properties as Record<string, Schema>;
  const trendField = fields.trendIds!;
  return { ...schema, properties: { ...properties, claims: { ...claims, items: { ...items, properties: { ...fields,
    trendIds: trendIds.length ? { ...trendField, items: { type: 'string', enum: [...new Set(trendIds)] } }
      : { ...trendField, maxItems: 0 }
  } } } } };
}

const directReferences = (claim: HealthClaim) => [...claim.evidenceIds, ...claim.counterEvidenceIds,
  ...claim.changeAssessment?.currentEvidenceIds ?? [], ...claim.changeAssessment?.previousEvidenceIds ?? [],
  ...claim.criteriaBasis?.requirements.flatMap(row => row.evidenceIds) ?? []];

function textFields(claim: HealthClaim) {
  return { text: claim.text, rationale: claim.rationale, comparison: claim.changeAssessment };
}

/** P03 只复核趋势出处无效的主张；P04 仍独立审核修改后的内容及依赖。 */
export function prepareDraftTrendRepair(candidate: MemberAssessmentCandidateV3, targetIds: readonly string[],
  evidence: MemberEvidencePackageV3, sentTrendIds: ReadonlySet<string>) {
  const catalog = new Map(evidence.evidenceCatalog.map(ref => [ref.id, ref]));
  const candidates = candidate.claims.filter(claim => targetIds.includes(claim.id));
  const targets = candidates.flatMap(claim => {
    const ids = new Set(directReferences(claim));
    const observations = (references: string[]) => new Set(references.flatMap(id => catalog.get(id)?.observationId ?? []));
    const supported = evidence.facts.some(fact => fact.evidenceIds.some(id => claim.evidenceIds.includes(id)));
    if (!supported || [...ids].some(id => !catalog.has(id))) return [];
    const current = observations(claim.changeAssessment?.currentEvidenceIds ?? []);
    const previous = observations(claim.changeAssessment?.previousEvidenceIds ?? []);
    // 新绑定必须由两期真实观测唯一定位。字号、数值、项目名称及模型编造的字符串均不参与匹配。
    const retained = evidence.trends.filter(trend => sentTrendIds.has(trend.id) && claim.trendIds.includes(trend.id));
    const paired = evidence.trends.filter(trend => {
      if (!sentTrendIds.has(trend.id) || !current.size || !previous.size) return false;
      const series = metricSeriesSummarySchema.safeParse(trend.payload);
      if (!series.success || series.data.points.some(point => !point.comparable || point.time.precision !== 'day' || !point.time.value)) return false;
      const points = new Map(series.data.points.map(point => [point.observationId, point.time.value!]));
      return points.size === series.data.points.length && points.size === current.size + previous.size
        && [...current, ...previous].every(id => points.has(id)) && ![...current].some(id => previous.has(id))
        && [...previous].every(id => [...current].every(next => points.get(id)! < points.get(next)!));
    });
    const matched = paired.length === 1 ? paired[0] : undefined;
    const trends = [...new Map([...retained, ...(matched ? [matched] : [])].map(trend => [trend.id, trend])).values()];
    return [{ id: claim.id, claim, trends, matchedId: matched?.id, ids }];
  });
  if (!targets.length) return null;
  const requested = { stage: 'assessment', personId: candidate.personId, inputSignature: candidate.inputSignature,
    targets: targets.map(item => item.id), originalCandidateHash: stableHash(candidate), issue: 'unknown_trend' };
  const ids = [...new Set(targets.flatMap(item => item.trends.map(trend => trend.id)))];
  const replacement = healthClaimSchema.pick({ title: true, text: true, rationale: true, materialUncertainty: true }).extend({
    trendIds: ids.length ? z.array(z.enum(ids)) : z.array(z.string()).max(0), changeAssessment: comparisonJudgment.nullable()
  });
  const binding = z.object({ personId: z.literal(candidate.personId), inputSignature: z.literal(candidate.inputSignature),
    originalCandidateHash: z.literal(requested.originalCandidateHash),
    results: z.array(z.looseObject({ targetId: z.enum(requested.targets) })).length(targets.length)
  }).strict();
  const result = z.object({ targetId: z.enum(requested.targets), verdict: z.enum(['replace', 'hold']),
    reason: clinicalFocusedReviewV1Schema.shape.results.element.shape.reason, replacement: replacement.nullable() }).strict();
  const schema = binding.extend({ results: z.array(result).length(targets.length) });
  const references = new Set(targets.flatMap(item => [...item.ids]));
  const source = { ...focusedReviewFactContext(evidence, references),
    evidenceCatalog: evidence.evidenceCatalog.filter(ref => references.has(ref.id)),
    targetClaims: targets.map(({ claim, trends }) => ({ claim, allowedTrends: trends })) };
  const prompt = `只修订本次 REPAIR_REQUEST 中趋势编号无来源的主张。逐条对照两期事实、检查时间和适用条件；保留原始引用、原医嘱和其它主张。不得新增诊断或处置。
仅可引用本目标 allowedTrends 中的编号。没有能支持的趋势编号时，必须同步收窄原正文、依据或变化判断，仅限本次给出的事实。只删除编号、照抄原判断不算修订。若两期无法比较，可写明不确定及原因；无法可靠说明时返回 hold 和 replacement=null。
replace 给出 title（原项有标题时）、text、rationale、materialUncertainty、trendIds、changeAssessment。原有两期引用由本机保留；changeAssessment 只写 direction、basis、summary、reason。原项没有比较字段时填写 null。每个目标恰有一个结果。
${REVIEW_TRANSPORT_V2_INSTRUCTIONS}
REPAIR_REQUEST=${JSON.stringify(requested)}
REPAIR_MATERIAL=${JSON.stringify(compactReviewMaterialV2(source))}`;
  return { turn: { prompt, outputSchema: z.toJSONSchema(schema, { target: 'draft-7' }), allowWebSearch: false },
    targetIds: requested.targets, originalCandidateHash: requested.originalCandidateHash,
    inspect(output: unknown): ClaimDecision[] | null {
      const parsed = binding.safeParse(output);
      if (!parsed.success || new Set(parsed.data.results.map(item => item.targetId)).size !== targets.length) return null;
      return parsed.data.results.flatMap((item): ClaimDecision[] => {
        const checked = result.safeParse(item);
        if (!checked.success) return [];
        const decision = checked.data;
        const target = targets.find(item => item.id === decision.targetId)!;
        const patch = decision.replacement;
        if (decision.verdict === 'hold') return patch === null ? [{ ...decision, replacement: null }] : [];
        if (!patch || Boolean(patch.changeAssessment) !== Boolean(target.claim.changeAssessment)
          || patch.trendIds.some(id => !target.trends.some(trend => trend.id === id))
          || target.trends.some(trend => target.claim.trendIds.includes(trend.id) && !patch.trendIds.includes(trend.id))) return [];
        const { changeAssessment: judgment, title, ...text } = patch;
        const next: HealthClaim = { ...target.claim, ...text, ...(title === undefined ? {} : { title }),
          ...(judgment && target.claim.changeAssessment
            ? { changeAssessment: { ...target.claim.changeAssessment, ...judgment } } : {}) };
        const newlyBoundTrend = target.matchedId && next.trendIds.includes(target.matchedId) && !target.claim.trendIds.includes(target.matchedId);
        if (!newlyBoundTrend && stableHash(textFields(target.claim)) === stableHash(textFields(next))) return [];
        return [{ ...decision, replacement: { nodeType: 'claim', value: next } }];
      });
    }
  };
}
