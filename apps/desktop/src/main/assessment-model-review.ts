import { containsEditorialInstruction, containsProcessNarrative, healthActionTextFields,
  memberAssessmentCandidateV3Schema, sourceInstructionActionMatches,
  type AssessmentRepairReplacement, type ClinicalFocusedReviewV1, type MemberAssessmentCandidateV3,
  type MemberEvidencePackageV3 } from '@contracts';
import { assessmentAuditNode } from './assessment-review-audit.js';
import { reviewNodeDependencies } from './assessment-review-partition.js';
import { retainedAssessmentNarrative } from './assessment-presentation.js';

const NEGATED_DIAGNOSIS_CLAUSE_RE = /(?:不能|无法|不可|不足以|不作为|尚不能|尚无法|并非|不是|不等于|未|没有)[^，。；\n]{0,16}(?:确诊|诊断为)/gu;
const DOCUMENTED_ATTRIBUTION_RE = /(?:原报告|既往|曾|病历|出院|病理|诊断栏|小结)[^，。；\n]{0,16}(?:记载|提示|诊断|写明|显示)/u;
const DOCUMENTED_CLAUSE_RE = /(?:原报告|既往|曾|病历|出院|病理|诊断栏|小结)[^，。；\n]{0,16}(?:记载|提示|诊断|写明|显示)[^。；\n]*/gu;
const HARD_NOVEL_DIAGNOSIS_RE = /(?:可确诊为|明确诊断为|直接诊断为|你有[^，。；\n]{0,12}(?:冠心病|恶性肿瘤|癌症|糖尿病|高血压病|肝硬化|肾衰竭))/u;
const SAFE_MEDICATION_CAUTION_CLAUSE_RE = /(?:不要|切勿|不可|暂不|请勿|不能|勿|不建议|无需|不必|避免)[^，。；\n]{0,16}(?:自行|擅自|盲目|随意|私自|服用|口服|注射|使用|停药|加量|减量|换药|中药|中成药|偏方|方剂|汤剂|草药|泡水|代茶饮)[^，。；\n]*/gu;
const HARD_PRESCRIPTION_DIRECTIVE_RE = /(?:(?:建议|推荐|应当|必须|请|立即|开始|改为|可考虑|可以)(?:自行)?(?:服用|口服|皮下注射|静脉注射|注射|外用|使用|加用|联用|停用|停药|加量|减量|换药|换用)[^，。；\n]{0,20}(?:\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)|阿托伐他汀|瑞舒伐他汀|匹伐他汀|普伐他汀|辛伐他汀|依折麦布|非诺贝特|依洛尤单抗|二甲双胍|司美格鲁肽|利拉鲁肽|替尔泊肽|度拉糖肽|达格列净|恩格列净|卡格列净|西格列汀|利格列汀|阿卡波糖|格列美脲|格列齐特|胰岛素|氨氯地平|硝苯地平|非洛地平|厄贝沙坦|缬沙坦|氯沙坦|替米沙坦|奥美沙坦|沙库巴曲缬沙坦|诺欣妥|美托洛尔|比索洛尔|螺内酯|非奈利酮|左甲状腺素|优甲乐|甲巯咪唑|赛治|阿莫西林|头孢|左氧氟沙星|莫西沙星|环丙沙星|阿奇霉素|克拉霉素|罗红霉素|多西环素|甲硝唑|奥司他韦|玛巴洛沙韦|速福达|恩替卡韦|替诺福韦|奥美拉唑|雷贝拉唑|泮托拉唑|艾司奥美拉唑|伏诺拉生|非布司他|别嘌醇|苯溴马隆|秋水仙碱|华法林|阿司匹林|氯吡格雷|替格瑞洛|利伐沙班|达比加群|泼尼松|甲泼尼龙)|(?:建议|推荐|应当|必须|请|立即)(?:自行)?(?:停药|加药|减药|换药|(?:药物|药量|剂量|服药)[^，。；\n]{0,6}(?:加量|减量)))/iu;
const HARD_TCM_DIRECTIVE_RE = /(?:(?:建议|推荐|应当|可以|可考虑|不妨|适合|宜|日常可|平时可|每天用|可用)[^，。；\n]{0,14}(?:(?:服用|口服|吃|喝|抓|配|煎服|冲服|泡水|代茶饮|使用|采用|进行|看中医开)?[^，。；\n]{0,10}(?:中药|中成药|中药方|方剂|汤剂|汤药|膏方|中草药)(?:调理|治疗|干预|改善|活血|疏肝|补肾|健脾|清热|祛湿|养胃|护肝)?|六味地黄丸|知柏地黄丸|杞菊地黄丸|金匮肾气丸|逍遥丸|加味逍遥丸|柴胡疏肝散|龙胆泻肝丸|归脾丸|人参归脾丸|补中益气丸|参苓白术散|香砂六君丸|保和丸|藿香正气|连花清瘟|双黄连|血府逐瘀|丹参滴丸|复方丹参片|速效救心丸|通心络|稳心颗粒|麝香保心丸|三七粉|安宫牛黄丸|乌鸡白凤丸|益母草颗粒|坤泰胶囊|(?:黄芪|党参|西洋参|太子参|当归|丹参|三七|柴胡|白术|茯苓|决明子|茵陈|蒲公英|金银花|麦冬|石斛|五味子|何首乌|淫羊藿|肉苁蓉|杜仲|天麻)[^，。；\n]{0,8}(?:泡水|代茶饮|煮水|煎水|冲服|打粉|调理)))/iu;

export type AssessmentSafetyHold = 'presentation' | 'clinical';

/** 摘要已有可核查依据时，移除指向不存在节点的链接，原摘要须经完整 P04 核对。 */
export function pruneUnboundModelAggregateReferences(candidate: MemberAssessmentCandidateV3): {
  candidate: MemberAssessmentCandidateV3; affectedIds: string[];
} {
  const actionIds = new Set(candidate.actions.map(action => action.id));
  const claimIds = new Set(candidate.claims.map(claim => claim.id));
  const affectedIds: string[] = [];
  const prune = <T extends { id: string; actionIds: string[]; claimIds: string[] }>(node: T): T => {
    const survivingClaims = node.claimIds.filter(id => claimIds.has(id));
    const survivingActions = node.actionIds.filter(id => actionIds.has(id));
    if (survivingClaims.length === node.claimIds.length && survivingActions.length === node.actionIds.length
      || !survivingClaims.length && !survivingActions.length
      || survivingClaims.length < node.claimIds.length && !survivingClaims.length) return node;
    affectedIds.push(node.id);
    return { ...node, claimIds: survivingClaims, actionIds: survivingActions };
  };
  return { candidate: { ...candidate, overview: prune(candidate.overview), systems: candidate.systems.map(prune) }, affectedIds };
}

/** 有存活主张的问题仍须完整 P04 核对，原问题的正文、依据与作用域保持原样。 */
export function pruneUnboundModelQuestionReferences(candidate: MemberAssessmentCandidateV3): {
  candidate: MemberAssessmentCandidateV3; affectedIds: string[];
} {
  const claimIds = new Set(candidate.claims.map(claim => claim.id));
  const affectedIds: string[] = [];
  const questions = candidate.questions.map(question => {
    const surviving = question.relatedClaimIds.filter(id => claimIds.has(id));
    if (!surviving.length || surviving.length === question.relatedClaimIds.length) return question;
    affectedIds.push(question.id);
    return { ...question, relatedClaimIds: surviving };
  });
  return { candidate: affectedIds.length ? { ...candidate, questions } : candidate, affectedIds };
}

/**
 * 精简模型复核路径的发布前硬安全底线：
 * 拦截明确的软件过程/编辑指令外露、无原报告依据的新增确诊断言、非原医嘱的处方/调药指令，
 * 以及违反项目医疗边界的中药/中成药/方剂/汤剂调理推荐。
 */
export function assessmentSafetyHold(replacement: AssessmentRepairReplacement): AssessmentSafetyHold | null {
  if (replacement.nodeType === 'knowledge_source') return null;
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

  let hasPresentationIssue = false;
  for (const { field, text } of texts) {
    if (containsProcessNarrative(text) || containsEditorialInstruction(text)) hasPresentationIssue = true;
    if (!allowDocumentedDiagnosis && !DOCUMENTED_ATTRIBUTION_RE.test(text)) {
      const stripped = text.replace(NEGATED_DIAGNOSIS_CLAUSE_RE, '');
      if (HARD_NOVEL_DIAGNOSIS_RE.test(stripped)) return 'clinical';
    }
    const isVerbatimDoctorPlanField = isDocumentedPlan && (field === 'firstStep' || field === 'timing');
    if (!isVerbatimDoctorPlanField) {
      const stripped = text.replace(DOCUMENTED_CLAUSE_RE, '').replace(SAFE_MEDICATION_CAUTION_CLAUSE_RE, '');
      if (HARD_PRESCRIPTION_DIRECTIVE_RE.test(stripped) || HARD_TCM_DIRECTIVE_RE.test(stripped)) return 'clinical';
    }
  }
  return hasPresentationIssue ? 'presentation' : null;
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

function nodeDependencies(node: AssessmentRepairReplacement | null): string[] {
  return node
    ? [...reviewNodeDependencies(node.value), ...(node.nodeType === 'claim' && node.value.criteriaBasis
      ? [node.value.criteriaBasis.sourceId] : [])]
    : [];
}

function preserveDocumentedActionFields(
  before: AssessmentRepairReplacement,
  replacement: AssessmentRepairReplacement
): AssessmentRepairReplacement {
  if (before.nodeType === 'action' && replacement.nodeType === 'action' && before.value.sourceInstructionObservationId) {
    return {
      nodeType: 'action',
      value: {
        ...replacement.value,
        kind: before.value.kind,
        sourceInstructionObservationId: before.value.sourceInstructionObservationId,
        firstStep: before.value.firstStep,
        timing: before.value.timing,
        timingBasis: before.value.timingBasis,
        evidenceIds: [...new Set([...replacement.value.evidenceIds, ...before.value.evidenceIds])]
      }
    };
  }
  return replacement;
}

function buildPrunedCandidateFromReviewState(
  original: MemberAssessmentCandidateV3,
  nodes: ReadonlyMap<string, AssessmentRepairReplacement | null>,
  held: ReadonlySet<string>
): { candidate: MemberAssessmentCandidateV3; heldTargetIds: string[] } | null {
  if (held.has(original.overview.id) || original.systems.some(node => held.has(node.id))) return null;
  const validClaimIds = new Set(original.claims.filter(node => !held.has(node.id)).map(node => node.id));
  const validActionIds = new Set(original.actions.filter(node => !held.has(node.id)).map(node => node.id));
  const validKnowledgeIds = new Set(original.knowledgeSources.filter(node => !held.has(node.id)).map(node => node.id));
  const validSystemIds = new Set(original.requestedSystemIds);
  const next = <T extends { id: string }>(node: T): T => (nodes.get(node.id)?.value ?? node) as T;
  const overview = next(original.overview);
  const candidate: MemberAssessmentCandidateV3 = {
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

type RecheckedHeldPremises = ReadonlyMap<string, ReadonlySet<string>>;

function inspectModelReview(original: MemberAssessmentCandidateV3, review: ClinicalFocusedReviewV1, targetIds: readonly string[],
  recheckedHeldPremises?: RecheckedHeldPremises) {
  if (review.personId !== original.personId || review.inputSignature !== original.inputSignature
    || review.results.length !== targetIds.length || new Set(review.results.map(item => item.targetId)).size !== targetIds.length
    || review.results.some(item => !targetIds.includes(item.targetId))) return null;
  const nodes = new Map(targetIds.map(id => [id, assessmentAuditNode(original, id)]));
  const beforeNodes = new Map(nodes);
  const held = new Set<string>();
  for (const result of review.results) {
    const before = nodes.get(result.targetId);
    if (!before) return null;
    if (result.verdict === 'replace') {
      if (before.nodeType === 'knowledge_source' || !result.replacement || result.replacement.nodeType !== before.nodeType
        || result.replacement.value.id !== result.targetId) return null;
      nodes.set(result.targetId, preserveDocumentedActionFields(before, result.replacement));
    } else if (result.replacement) return null;
    if (result.verdict === 'hold') held.add(result.targetId);
  }
  const safetyHolds = new Map<string, AssessmentSafetyHold>();
  for (const [id, current] of nodes) {
    if (!current || held.has(id)) continue;
    const safetyHold = assessmentSafetyHold(current);
    if (safetyHold) { held.add(id); safetyHolds.set(id, safetyHold); }
  }
  // 原前提或替换后的前提被暂缓时，依赖正文也失去依据。直接证据、general 标签和删引用都不豁免。
  // 依赖闭包只传播到实际关联节点；没有有效总述时保留旧综合，不由程序拼接医学正文。
  const graph = new Map([...nodes].map(([id, current]) => [id, [...new Set([
    ...nodeDependencies(beforeNodes.get(id) ?? null).filter(dep => !recheckedHeldPremises?.get(id)?.has(dep)), ...nodeDependencies(current)
  ])]]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, related] of graph) {
      if (held.has(id)) continue;
      if (related.some(dependency => held.has(dependency))) {
        held.add(id);
        changed = true;
      }
    }
  }
  return { nodes, held, graph, safetyHolds };
}

const MAX_RECOVERY_TARGETS = 16;

/**
 * 仅在总述或系统摘要被拦住时，为本轮未通过的依赖闭包安排一次重新取舍：
 * - 若总述/系统摘要自身违反临床硬边界（clinical），直接拒绝恢复；
 * - 若只是局部叶子（claim/action/question/knowledge_source）证据不足或违反临床边界，
 *   将不可恢复的坏叶子锁定在永久剪枝集中，并允许恢复轮对证据不足的叶子维持 hold、
 *   对受影响的聚合摘要与可挽救节点做 replace 收窄，避免单条坏叶子导致整份解读死锁作废。
 */
export function prepareModelAssessmentReviewRecovery(original: MemberAssessmentCandidateV3, review: ClinicalFocusedReviewV1,
  targetIds: readonly string[], recheckedHeldPremises?: RecheckedHeldPremises) {
  const state = inspectModelReview(original, review, targetIds, recheckedHeldPremises);
  if (!state) return null;
  const { held, nodes, graph, safetyHolds } = state;
  const aggregateIds = new Set([original.overview.id, ...original.systems.map(node => node.id)]);
  const pending = [...aggregateIds].filter(id => held.has(id));
  if (!pending.length) return null;
  // 总述或系统摘要自身触发临床红线（新增确诊/处方药/中药调理）时不自动修补，保留旧综合。
  if ([...aggregateIds].some(id => safetyHolds.get(id) === 'clinical')) return null;

  const affected = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (affected.has(id)) continue;
    affected.add(id);
    pending.push(...(graph.get(id) ?? []).filter(related => held.has(related)));
  }
  // 与修正前提有关的其他目标也纳入关联集。
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, related] of graph) {
      if (!affected.has(id) && related.some(dependency => affected.has(dependency))) {
        affected.add(id);
        changed = true;
      }
    }
  }

  // 违反临床安全的叶子与不可替换的知识源永久剪枝，不进入恢复轮 targetIds，也不向原句放水。
  const permanentlyPrunedIds = new Set<string>();
  for (const id of affected) {
    if (aggregateIds.has(id)) continue;
    if (safetyHolds.get(id) === 'clinical' || nodes.get(id)?.nodeType === 'knowledge_source') {
      permanentlyPrunedIds.add(id);
    }
  }

  let recoveryTargets = targetIds.filter(id => affected.has(id) && !permanentlyPrunedIds.has(id));
  if (recoveryTargets.length > MAX_RECOVERY_TARGETS) {
    // 当级联叶子过多时，优先保障所有受影响的总述/系统摘要进入恢复轮，将超额叶子直接安全剪枝。
    const mustKeepAggregates = recoveryTargets.filter(id => aggregateIds.has(id));
    if (mustKeepAggregates.length > MAX_RECOVERY_TARGETS) return null;
    const leafBudget = MAX_RECOVERY_TARGETS - mustKeepAggregates.length;
    const candidateLeaves = recoveryTargets.filter(id => !aggregateIds.has(id));
    for (const prunedLeafId of candidateLeaves.slice(leafBudget)) {
      permanentlyPrunedIds.add(prunedLeafId);
    }
    recoveryTargets = targetIds.filter(id => affected.has(id) && !permanentlyPrunedIds.has(id));
  }
  if (!recoveryTargets.length) return null;

  const previousHolds = review.results.flatMap(({ targetId, verdict, reason }) => {
    if (!affected.has(targetId)) return [];
    if (verdict === 'hold') return [{ targetId, reason }];
    const safety = safetyHolds.get(targetId);
    if (safety === 'clinical') {
      return [{
        targetId,
        reason: '发布前临床安全门禁拦截：该条目包含非原医嘱的处方/调药、中药/中成药调理或新增确诊断言，已永久剔除；请上层摘要与关联节点移除对其的引用及相关表述。'
      }];
    }
    if (safety === 'presentation') {
      return [{
        targetId,
        reason: '发布前发现面向家人的文字包含应用处理过程或编辑指令。只改有问题的字段，保留原有事实、检查条件和影响判断的资料缺口。'
      }];
    }
    if (permanentlyPrunedIds.has(targetId)) {
      return [{ targetId, reason: '该依赖节点因关联前提未通过已安全剪除，请上层摘要移除对其的引用并收窄到已通过内容。' }];
    }
    return [];
  });
  if (!previousHolds.length) return null;

  const recoveryTargetSet = new Set(recoveryTargets);
  const includeInSource = (id: string) => !permanentlyPrunedIds.has(id) && (!held.has(id) || recoveryTargetSet.has(id));
  const sourceCandidate: MemberAssessmentCandidateV3 = {
    ...original,
    claims: original.claims.filter(node => includeInSource(node.id)).map(node => {
      const current = nodes.get(node.id);
      return current?.nodeType === 'claim' && !recoveryTargetSet.has(node.id) ? current.value : node;
    }),
    actions: original.actions.filter(node => includeInSource(node.id)).map(node => {
      const current = nodes.get(node.id);
      return current?.nodeType === 'action' && !recoveryTargetSet.has(node.id) ? current.value : node;
    }),
    questions: original.questions.filter(node => includeInSource(node.id)).map(node => {
      const current = nodes.get(node.id);
      return current?.nodeType === 'question' && !recoveryTargetSet.has(node.id) ? current.value : node;
    }),
    knowledgeSources: original.knowledgeSources.filter(node => includeInSource(node.id))
  };
  return {
    targetIds: recoveryTargets,
    previousHolds,
    sourceCandidate,
    permanentlyPrunedIds: [...permanentlyPrunedIds]
  };
}

/** 一轮模型复核可以直接纠正正文；程序不再按数字、否定、日期词或风险词另判一次。 */
export function applyModelAssessmentReview(original: MemberAssessmentCandidateV3, review: ClinicalFocusedReviewV1,
  targetIds: readonly string[], recheckedHeldPremises?: RecheckedHeldPremises): { candidate: MemberAssessmentCandidateV3; heldTargetIds: string[] } | null {
  const inspected = inspectModelReview(original, review, targetIds, recheckedHeldPremises);
  if (!inspected) return null;
  return buildPrunedCandidateFromReviewState(original, inspected.nodes, inspected.held);
}

/**
 * 合并恢复轮复核结果并执行坏叶子安全剪枝：
 * - 允许恢复轮对确实缺乏证据的叶子诚实维持 hold（绝不强迫改判 pass 也不因此整份作废）；
 * - 主轮原本处于 held 的节点若恢复轮仅返回 pass（未提供合法 replace 重写），严格维持 held 绝不放水；
 * - 对恢复轮显式合法 replace 且通过安全底线的节点，按其重写后的新依赖重算闭包；
 * - 只要重写后的 overview 与全部 systems 均健康存活，即安全剥离所有 held 坏叶子及其引用并发布。
 */
export function applyModelAssessmentReviewRecovery(
  original: MemberAssessmentCandidateV3,
  initialReview: ClinicalFocusedReviewV1,
  recoveryTargetIds: readonly string[],
  recoveryReview: ClinicalFocusedReviewV1 | null,
  allTargetIds: readonly string[],
  permanentlyPrunedIds: readonly string[] = [],
  recheckedHeldPremises?: RecheckedHeldPremises,
  locallyUnverifiedSystemIds: readonly string[] = []
): {
  candidate: MemberAssessmentCandidateV3;
  heldTargetIds: string[];
  effectiveReview: ClinicalFocusedReviewV1;
  unavailableSystemIds: string[];
} | null {
  const initial = inspectModelReview(original, initialReview, allTargetIds, recheckedHeldPremises);
  if (!initial) return null;
  if (!recoveryReview && recoveryTargetIds.length) return null;
  if (recoveryReview && (recoveryReview.personId !== original.personId
    || recoveryReview.inputSignature !== original.inputSignature
    || recoveryReview.results.length !== recoveryTargetIds.length
    || new Set(recoveryReview.results.map(item => item.targetId)).size !== recoveryTargetIds.length
    || recoveryReview.results.some(item => !recoveryTargetIds.includes(item.targetId)))) {
    return null;
  }

  const recoveryMap = new Map((recoveryReview?.results ?? []).map(item => [item.targetId, item]));
  const finalNodes = new Map(initial.nodes);
  const finalHeld = new Set<string>(permanentlyPrunedIds);
  const replacedInRecovery = new Set<string>();

  for (const id of allTargetIds) {
    if (finalHeld.has(id)) continue;
    const recoveryResult = recoveryMap.get(id);
    if (!recoveryResult) {
      if (initial.held.has(id)) finalHeld.add(id);
      continue;
    }
    const before = assessmentAuditNode(original, id);
    if (!before) return null;

    if (recoveryResult.verdict === 'hold') {
      if (recoveryResult.replacement !== null) return null;
      finalHeld.add(id);
      continue;
    }

    if (recoveryResult.verdict === 'pass') {
      if (recoveryResult.replacement !== null) return null;
      // 严守安全红线：主轮已判定暂缓或前提失效的节点，恢复轮未实质 replace 重写时绝不凭 pass 放行！
      if (initial.held.has(id)) {
        finalHeld.add(id);
        continue;
      }
      const existing = finalNodes.get(id);
      if (!existing || assessmentSafetyHold(existing) !== null) {
        finalHeld.add(id);
      }
      continue;
    }

    // verdict === 'replace'
    if (before.nodeType === 'knowledge_source'
      || !recoveryResult.replacement
      || recoveryResult.replacement.nodeType !== before.nodeType
      || recoveryResult.replacement.value.id !== id) {
      return null;
    }
    const replacement = preserveDocumentedActionFields(before, recoveryResult.replacement);
    if (assessmentSafetyHold(replacement) !== null) {
      finalHeld.add(id);
      continue;
    }
    finalNodes.set(id, replacement);
    replacedInRecovery.add(id);
  }

  // 重算依赖闭包：恢复轮显式 replace 重写的节点按新节点依赖校验；未重写节点仍受原依赖与当前依赖双重约束。
  const graph = new Map(allTargetIds.map(id => {
    const current = finalNodes.get(id) ?? null;
    if (replacedInRecovery.has(id)) {
      return [id, [...new Set(nodeDependencies(current))]] as const;
    }
    return [id, [...new Set([
      ...nodeDependencies(assessmentAuditNode(original, id)).filter(dep => !recheckedHeldPremises?.get(id)?.has(dep)),
      ...nodeDependencies(current)
    ])]] as const;
  }));

  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, related] of graph) {
      if (finalHeld.has(id)) continue;
      if (related.some(dependency => finalHeld.has(dependency))) {
        finalHeld.add(id);
        changed = true;
      }
    }
  }

  // 仍无已复核解读时只保留原报告入口，真实回包及本机拒绝各自留证。
  const fallback = retainedAssessmentNarrative([]);
  const supportedSystems = new Set([...finalNodes].flatMap(([id, node]) => !finalHeld.has(id)
    && (node?.nodeType === 'claim' || node?.nodeType === 'action') ? node.value.systemIds : []));
  const unavailableSystemIds = original.systems.filter(system => {
    if (!finalHeld.has(system.id) || system.claimIds.length || system.actionIds.length) return false;
    const modelHeld = recoveryMap.get(system.id)?.verdict === 'hold';
    const alreadyNeutral = system.status === 'insufficient' && system.headline === fallback.headline && system.summary === fallback.summary;
    const firstHeld = initialReview.results.some(result => result.targetId === system.id && result.verdict === 'hold');
    if (alreadyNeutral && firstHeld && modelHeld) return true;
    return initial.safetyHolds.get(system.id) === 'presentation' && !supportedSystems.has(system.systemId)
      && (system.status === 'insufficient' || system.status === 'no_signal_in_scope')
      && (modelHeld || locallyUnverifiedSystemIds.includes(system.id));
  }).map(system => system.id);
  for (const id of unavailableSystemIds) {
    const system = original.systems.find(node => node.id === id)!;
    finalHeld.delete(id);
    finalNodes.set(id, { nodeType: 'system', value: { ...system, ...fallback, status: 'insufficient', limitations: [] } });
  }
  const built = buildPrunedCandidateFromReviewState(original, finalNodes, finalHeld);
  if (!built) return null;

  const effectiveReview: ClinicalFocusedReviewV1 = {
    ...initialReview,
    results: initialReview.results.map(item => recoveryMap.get(item.targetId) ?? item)
  };
  return { ...built, effectiveReview, unavailableSystemIds };
}
