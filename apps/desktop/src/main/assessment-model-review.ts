import { containsEditorialInstruction, containsProcessNarrative, healthActionTextFields,
  memberAssessmentCandidateV3Schema, sourceInstructionActionMatches,
  type AssessmentRepairReplacement, type ClinicalFocusedReviewV1, type MemberAssessmentCandidateV3,
  type MemberEvidencePackageV3 } from '@contracts';
import { assessmentAuditNode } from './assessment-review-audit.js';

const NEGATED_DIAGNOSIS_CLAUSE_RE = /(?:不能|无法|不可|不足以|不作为|尚不能|尚无法|并非|不是|不等于|未|没有)[^，。；\n]{0,16}(?:确诊|诊断为)/gu;
const DOCUMENTED_ATTRIBUTION_RE = /(?:原报告|既往|曾|病历|出院|病理|诊断栏|小结)[^，。；\n]{0,16}(?:记载|提示|诊断|写明|显示)/u;
const HARD_NOVEL_DIAGNOSIS_RE = /(?:可确诊为|明确诊断为|直接诊断为|你有[^，。；\n]{0,12}(?:冠心病|恶性肿瘤|癌症|糖尿病|高血压病|肝硬化|肾衰竭))/u;
const SAFE_MEDICATION_CAUTION_CLAUSE_RE = /(?:不要|切勿|不可|暂不|请勿|不能|勿|不建议)[^，。；\n]{0,10}(?:自行|擅自|盲目)[^，。；\n]*/gu;
const HARD_PRESCRIPTION_DIRECTIVE_RE = /(?:(?:建议|应当|必须|请|立即|开始|改为)(?:服用|口服|注射|外用|使用|停用|停药|加量|减量|换药|换用)[^，。；\n]{0,18}(?:\d+\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)|阿托伐他汀|瑞舒伐他汀|二甲双胍|氨氯地平|硝苯地平|厄贝沙坦|缬沙坦|左甲状腺素|优甲乐|阿莫西林|头孢|左氧氟沙星|奥美拉唑|雷贝拉唑|非布司他|别嘌醇|华法林|阿司匹林|氯吡格雷)|(?:建议|应当|必须|请|立即)(?:自行)?(?:停药|加药|减药|换药|(?:药物|药量|剂量|服药)[^，。；\n]{0,6}(?:加量|减量)))/iu;

/**
 * 精简模型复核路径的发布前硬安全底线：
 * 只拦截明确的软件过程/编辑指令外露、无原报告依据的新增确诊断言、以及非原医嘱的处方/调药指令。
 */
export function hasHardSafetyViolation(replacement: AssessmentRepairReplacement): boolean {
  if (replacement.nodeType === 'knowledge_source') return false;
  const allowDocumentedDiagnosis = replacement.nodeType === 'claim' && replacement.value.diagnosticStatus === 'documented';
  const isDocumentedPlan = replacement.nodeType === 'action'
    && (replacement.value.kind === 'documented_plan' || Boolean(replacement.value.sourceInstructionObservationId));
  const texts: Array<{ field: string; text: string }> = replacement.nodeType === 'claim'
    ? [
      ['title', replacement.value.title ?? null],
      ['text', replacement.value.text],
      ['rationale', replacement.value.rationale],
      ['materialUncertainty', replacement.value.materialUncertainty],
      ['changeAssessment.summary', replacement.value.changeAssessment?.summary ?? null],
      ['changeAssessment.reason', replacement.value.changeAssessment?.reason ?? null]
    ].flatMap(([field, text]) => text ? [{ field: field!, text }] : [])
    : replacement.nodeType === 'action'
      ? healthActionTextFields(replacement.value)
      : replacement.nodeType === 'question'
        ? [{ field: 'question', text: replacement.value.question }, { field: 'whyItMatters', text: replacement.value.whyItMatters }]
        : [
          { field: 'headline', text: replacement.value.headline },
          { field: 'summary', text: replacement.value.summary },
          ...replacement.value.limitations.map((text, index) => ({ field: `limitations[${index}]`, text }))
        ];

  for (const { field, text } of texts) {
    if (containsProcessNarrative(text) || containsEditorialInstruction(text)) return true;
    if (!allowDocumentedDiagnosis && !DOCUMENTED_ATTRIBUTION_RE.test(text)) {
      const stripped = text.replace(NEGATED_DIAGNOSIS_CLAUSE_RE, '');
      if (HARD_NOVEL_DIAGNOSIS_RE.test(stripped)) return true;
    }
    const isVerbatimDoctorPlanField = isDocumentedPlan && (field === 'firstStep' || field === 'timing');
    if (!isVerbatimDoctorPlanField) {
      const stripped = text.replace(SAFE_MEDICATION_CAUTION_CLAUSE_RE, '');
      if (HARD_PRESCRIPTION_DIRECTIVE_RE.test(stripped)) return true;
    }
  }
  return false;
}

/** 新流程只校验协议、归属、引用图和用户要求保留的原安排；不从文字判断医学含义。 */
export function validateModelReviewedAssessment(candidate: MemberAssessmentCandidateV3,
  evidence: MemberEvidencePackageV3, expected: Pick<MemberAssessmentCandidateV3, 'personId' | 'inputSignature' | 'mode' | 'requestedSystemIds'>,
  heldInstructionObservationIds?: ReadonlySet<string>): string[] {
  const issues: string[] = [];
  if (!memberAssessmentCandidateV3Schema.safeParse(candidate).success) return ['assessment_schema_invalid'];
  if (candidate.personId !== expected.personId || candidate.personId !== evidence.identity.personId
    || candidate.inputSignature !== expected.inputSignature || candidate.mode !== expected.mode) issues.push('scope_mismatch');
  const sameSet = (left: readonly string[], right: readonly string[]) => new Set(left).size === left.length
    && left.length === right.length && left.every(id => right.includes(id));
  if (!sameSet(candidate.requestedSystemIds, expected.requestedSystemIds)
    || !sameSet(candidate.systems.map(node => node.systemId), expected.requestedSystemIds)
    || candidate.systems.some(node => node.id !== `system:${node.systemId}`)) issues.push('system_scope_mismatch');
  const nodes = [candidate.overview, ...candidate.systems, ...candidate.claims, ...candidate.actions, ...candidate.questions];
  const allIds = [...nodes, ...candidate.knowledgeSources].map(node => node.id);
  if (new Set(allIds).size !== allIds.length) issues.push('duplicate_node_id');
  const refs = new Set(evidence.evidenceCatalog.map(ref => ref.id));
  const claims = new Set(candidate.claims.map(node => node.id));
  const actions = new Set(candidate.actions.map(node => node.id));
  const knowledge = new Set([...evidence.knowledge.map(node => node.id), ...candidate.knowledgeSources.map(node => node.id)]);
  const observationIds = new Set(evidence.facts.map(fact => fact.observationId));
  const trends = new Set(evidence.trends.map(trend => trend.id));
  for (const node of nodes) {
    if ('systemIds' in node && node.systemIds.some(id => !expected.requestedSystemIds.includes(id))) issues.push(`system_outside_scope:${node.id}`);
    if ('evidenceIds' in node && [...node.evidenceIds, ...('counterEvidenceIds' in node ? node.counterEvidenceIds : [])]
      .some(id => !refs.has(id))) issues.push(`unknown_evidence:${node.id}`);
    const dependencies = 'claimIds' in node ? node.claimIds : 'relatedClaimIds' in node ? node.relatedClaimIds : [];
    if (dependencies.some(id => !claims.has(id))) issues.push(`unknown_claim:${node.id}`);
    if ('actionIds' in node && node.actionIds.some(id => !actions.has(id))) issues.push(`unknown_action:${node.id}`);
    if ('knowledgeSourceIds' in node && node.knowledgeSourceIds.some(id => !knowledge.has(id))) issues.push(`unknown_knowledge:${node.id}`);
    if ('trendIds' in node && node.trendIds.some(id => !trends.has(id))) issues.push(`unknown_trend:${node.id}`);
    if ('criteriaBasis' in node && node.criteriaBasis) {
      if (!knowledge.has(node.criteriaBasis.sourceId)) issues.push(`unknown_knowledge:${node.id}`);
      if (node.criteriaBasis.requirements.some(requirement => requirement.evidenceIds.some(id => !refs.has(id)))) {
        issues.push(`unknown_evidence:${node.id}`);
      }
    }
    if ('sourceInstructionObservationId' in node && node.sourceInstructionObservationId
      && !observationIds.has(node.sourceInstructionObservationId)) issues.push(`unknown_instruction:${node.id}`);
    if ('changeAssessment' in node && node.changeAssessment
      && [...node.changeAssessment.currentEvidenceIds, ...node.changeAssessment.previousEvidenceIds].some(id => !refs.has(id))) {
      issues.push(`unknown_comparison_evidence:${node.id}`);
    }
  }
  // 原医生安排是保存承诺：要求逐项存在且冻结原句/原期限，不靠模型重新推断历史原话。
  for (const request of evidence.sourceInstructionRequests ?? []) {
    if (heldInstructionObservationIds?.has(request.observationId)) continue;
    const matches = candidate.actions.filter(action => action.sourceInstructionObservationId === request.observationId);
    if (matches.length !== 1 || !sourceInstructionActionMatches(matches[0]!, request)) {
      issues.push(`source_instruction_preservation:${request.observationId}`);
    }
  }
  return [...new Set(issues)];
}

/** 一轮模型复核可以直接纠正正文；程序不再按数字、否定、日期词或风险词另判一次。 */
export function applyModelAssessmentReview(original: MemberAssessmentCandidateV3, review: ClinicalFocusedReviewV1,
  targetIds: readonly string[]): { candidate: MemberAssessmentCandidateV3; heldTargetIds: string[] } | null {
  if (review.personId !== original.personId || review.inputSignature !== original.inputSignature
    || review.results.length !== targetIds.length || new Set(review.results.map(item => item.targetId)).size !== targetIds.length
    || review.results.some(item => !targetIds.includes(item.targetId))) return null;
  const nodes = new Map(targetIds.map(id => [id, assessmentAuditNode(original, id)]));
  const held = new Set<string>();
  for (const result of review.results) {
    const before = nodes.get(result.targetId);
    if (!before) return null;
    if (result.verdict === 'replace') {
      if (before.nodeType === 'knowledge_source' || !result.replacement || result.replacement.nodeType !== before.nodeType
        || result.replacement.value.id !== result.targetId) return null;
      if (before.nodeType === 'action' && result.replacement.nodeType === 'action' && before.value.sourceInstructionObservationId) {
        result.replacement = {
          nodeType: 'action',
          value: {
            ...result.replacement.value,
            kind: before.value.kind,
            sourceInstructionObservationId: before.value.sourceInstructionObservationId,
            firstStep: before.value.firstStep,
            timing: before.value.timing,
            timingBasis: before.value.timingBasis,
            evidenceIds: [...new Set([...result.replacement.value.evidenceIds, ...before.value.evidenceIds])]
          }
        };
      }
      nodes.set(result.targetId, result.replacement);
    } else if (result.replacement) return null;
    if (result.verdict === 'hold') held.add(result.targetId);
  }
  for (const [id, current] of nodes) {
    if (!current || held.has(id)) continue;
    if (hasHardSafetyViolation(current)) held.add(id);
  }
  // 没有模型确认或违反安全底线的总述不由程序拼接替代；保留上一次综合并明确本次未发布。
  if (held.has(original.overview.id) || original.systems.some(node => held.has(node.id))) return null;
  for (const action of original.actions) {
    if (held.has(action.id)) continue;
    const current = (nodes.get(action.id)?.value ?? action) as typeof action;
    const remainingClaims = current.claimIds.filter(id => !held.has(id));
    if (current.claimIds.length > 0 && remainingClaims.length === 0 && current.evidenceIds.length === 0
      && current.lifestyleBasis !== 'general' && current.kind !== 'documented_plan' && !current.sourceInstructionObservationId) {
      held.add(action.id);
    }
  }
  const validClaimIds = new Set(original.claims.filter(node => !held.has(node.id)).map(node => node.id));
  const validActionIds = new Set(original.actions.filter(node => !held.has(node.id)).map(node => node.id));
  const validKnowledgeIds = new Set(original.knowledgeSources.filter(node => !held.has(node.id)).map(node => node.id));
  const validSystemIds = new Set(original.requestedSystemIds);
  const next = <T extends { id: string }>(node: T): T => (nodes.get(node.id)?.value ?? node) as T;
  const overview = next(original.overview);
  const candidate = {
    ...original,
    overview: {
      ...overview,
      id: original.overview.id,
      claimIds: overview.claimIds.filter(id => validClaimIds.has(id)),
      actionIds: overview.actionIds.filter(id => validActionIds.has(id))
    },
    systems: original.systems.map(raw => {
      const system = next(raw);
      return {
        ...system,
        id: raw.id,
        systemId: raw.systemId,
        claimIds: system.claimIds.filter(id => validClaimIds.has(id)),
        actionIds: system.actionIds.filter(id => validActionIds.has(id))
      };
    }),
    claims: original.claims.filter(node => !held.has(node.id)).map(raw => {
      const claim = next(raw);
      const filteredSystems = claim.systemIds.filter(id => validSystemIds.has(id));
      return {
        ...claim,
        systemIds: filteredSystems.length > 0 ? filteredSystems : raw.systemIds,
        knowledgeSourceIds: claim.knowledgeSourceIds.filter(id => validKnowledgeIds.has(id))
      };
    }),
    actions: original.actions.filter(node => !held.has(node.id)).map(raw => {
      const action = next(raw);
      const filteredSystems = action.systemIds.filter(id => validSystemIds.has(id));
      return {
        ...action,
        systemIds: filteredSystems.length > 0 ? filteredSystems : raw.systemIds,
        claimIds: action.claimIds.filter(id => validClaimIds.has(id)),
        knowledgeSourceIds: action.knowledgeSourceIds.filter(id => validKnowledgeIds.has(id))
      };
    }),
    questions: original.questions.filter(node => !held.has(node.id)).map(raw => {
      const question = next(raw);
      return {
        ...question,
        relatedClaimIds: question.relatedClaimIds.filter(id => validClaimIds.has(id))
      };
    }),
    knowledgeSources: original.knowledgeSources.filter(node => !held.has(node.id)).map(next)
  };
  return { candidate, heldTargetIds: [...held] };
}
