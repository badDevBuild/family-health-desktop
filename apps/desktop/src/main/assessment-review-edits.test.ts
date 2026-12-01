import { describe, expect, it } from 'vitest';
import { stableHash } from '@core';
import type { MemberAssessmentCandidateV3 } from '@contracts';
import { bindFocusedReviewApiRequest, focusedReviewEditBindings, focusedReviewEditsSchema, materializeFocusedReviewEdits,
  focusedReviewPatchBinding, scopedFocusedReviewResultSchema } from './assessment-review-edits.js';
import { createCompleteFocusedReviewer, focusedReviewOutputSchema } from './assessment-review-coverage.js';
import { inspectAssessmentReviewBoundary } from './assessment-review-boundary.js';
import { AssessmentReviewAuditCollector } from './assessment-review-audit.js';
import { toCodexOutputSchema, restoreCodexOptionalFields } from './structured-output-schema.js';
import { z } from 'zod';
import { buildP04Prompt } from './prompts/lean.js';
import { expandReviewMaterial } from './assessment-review-transport.js';
import { FOCUSED_REVIEW_SOURCE_SCOPE } from './assessment-review-partition.js';

function candidate(): MemberAssessmentCandidateV3 {
  return { schemaVersion: 3, personId: 'synthetic-member', inputSignature: 'a'.repeat(64), mode: 'full', requestedSystemIds: [],
    overview: { id: 'overview', headline: '日常情况', summary: '原检查和历史安排。', claimIds: ['claim'], actionIds: [], limitations: [] },
    systems: [], actions: [], knowledgeSources: [], claims: [{ id: 'claim', topicKey: 'synthetic-change', systemIds: [],
      kind: 'interpretation', title: '指标变化', text: '指标有波动，需要结合年龄和原检查理解。', diseaseName: null,
      diagnosticStatus: null, temporalStatus: 'current', evidenceIds: ['result', 'age-background'], counterEvidenceIds: [],
      trendIds: [], knowledgeBasis: 'catalog', knowledgeSourceIds: ['knowledge'], criteriaBasis: null,
      rationale: '已有个人背景。', materialUncertainty: null, consequenceLevel: 'routine' }],
    questions: [{ id: 'question', question: '胃切除以后复查过吗？', whyItMatters: '需要了解已完成的随访。',
      relatedClaimIds: ['claim'], evidenceIds: ['procedure-source', 'history-context'] }] };
}
function patch(targetId: string, node: unknown, nodeType: string, edits: Array<{field: string;value: unknown}>) {
  return { schemaVersion: 1, personId: 'synthetic-member', inputSignature: 'a'.repeat(64), results: [{
    targetId, verdict: 'replace', reason: '只修实际需要的字段。',
    replacement: { nodeType, originalNodeHash: stableHash(node), edits }
  }] };
}
describe('复核字段补丁与完整节点绑定', () => {
  it('系统摘要定点补核只接收原类型的摘要字段，由应用绑定节点和哈希', () => {
    const before = candidate();
    const node = { id: 'system:cardiovascular', systemId: 'cardiovascular', status: 'monitor', headline: '原系统标题',
      summary: '原系统说明', claimIds: ['claim'], actionIds: [], limitations: ['原范围'] };
    const targetNodes = [{ id: node.id, node }];
    const request = { personId: before.personId, inputSignature: before.inputSignature, targets: [node.id],
      reviewPolicy: 'model_semantics_v1', sourceScope: FOCUSED_REVIEW_SOURCE_SCOPE,
      coverageRecovery: { invalidFormatTargetIds: [node.id] } };
    const sourceContext = {};
    const prompt = buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes);
    const api = bindFocusedReviewApiRequest(prompt, focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }, true))!;
    expect(api.prompt).toContain('SUMMARY_REPAIR_TARGETS=');
    const reply = (replacement: object) => ({ resultsByTarget: { [node.id]: { verdict: 'replace', reason: '补核已确认', replacement } } });
    const applied = materializeFocusedReviewEdits(api.restore(reply({ summary: '核对后的系统说明' })), targetNodes);
    expect(applied?.results[0]?.replacement).toEqual({ nodeType: 'system', value: { ...node, summary: '核对后的系统说明' } });
    const unusedProof = reply({ summary: '核对后的系统说明' });
    Object.assign(unusedProof.resultsByTarget[node.id]!, { evidenceResolutionProofs: [
      { kind: 'source_context_text', contextKind: 'method', evidenceId: 'evidence', sourceQuote: '原文', field: 'summary' }
    ] });
    expect(materializeFocusedReviewEdits(api.restore(unusedProof), targetNodes)).toEqual(applied);
    expect(unusedProof.resultsByTarget[node.id]).toHaveProperty('evidenceResolutionProofs');
    const generic = { nodeType: 'system', edits: [{ field: 'systemId', value: node.systemId },
      { field: 'summary', value: '核对后的系统说明' }] };
    expect(materializeFocusedReviewEdits(api.restore(reply(generic)), targetNodes)).toEqual(applied);
    expect(materializeFocusedReviewEdits(api.restore(reply({ ...generic,
      edits: [{ field: 'systemId', value: 'respiratory' }, generic.edits[1]!] })), targetNodes)).toBeNull();
    expect(materializeFocusedReviewEdits(api.restore(reply({ ...generic,
      edits: [...generic.edits, { field: 'summary', value: '冲突的第二个值' }] })), targetNodes)).toBeNull();
    expect(materializeFocusedReviewEdits(api.restore(reply({ text: '其他类型字段' })), targetNodes)).toBeNull();
    expect(materializeFocusedReviewEdits(api.restore(reply({ systemId: 'respiratory' })), targetNodes)).toBeNull();
  });
  it('两个同型决定共用输出约束，目标仍独立绑定自己的原节点', () => {
    const before = candidate();
    const claim = before.claims[0]!;
    const second = { ...claim, id: 'second', text: '另一个独立结果。' };
    const targetNodes = [claim, second].map(node => ({ id: node.id, node }));
    const request = { personId: before.personId, inputSignature: before.inputSignature, targets: targetNodes.map(item => item.id),
      reviewPolicy: 'model_semantics_v1' };
    const sourceContext = {};
    const build = (sourceScope?: string) => bindFocusedReviewApiRequest(buildP04Prompt({ ...request, sourceScope,
      replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes),
    focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }, true))!;
    const legacy = build(), scoped = build(FOCUSED_REVIEW_SOURCE_SCOPE);
    expect(JSON.stringify(scoped.outputSchema).length).toBeLessThan(JSON.stringify(legacy.outputSchema).length * 0.7);
    const props = scoped.outputSchema.properties as { resultsByTarget: { properties: Record<string, unknown> } };
    expect(props.resultsByTarget.properties.claim).toEqual(props.resultsByTarget.properties.second);
    const raw = { resultsByTarget: { claim: { verdict: 'pass', reason: '合成确认', replacement: null },
      second: { verdict: 'replace', reason: '合成编辑', replacement: { nodeType: 'claim', edits: [{ field: 'text', value: '改写第二条。' }] } } } };
    expect(scoped.restore(raw)).toEqual(legacy.restore(raw));
    const result = materializeFocusedReviewEdits(scoped.restore(raw), targetNodes);
    expect(result?.results[1]?.replacement?.value).toEqual({ ...second, text: '改写第二条。' });
  });
  it('直连 API 由本次请求绑定哈希、成员和目标，模型的医学编辑及原始回包不变', () => {
    const before = candidate();
    const node = before.questions[0]!;
    const targetNodes = [{ id: node.id, node }];
    const request = { personId: before.personId, inputSignature: before.inputSignature, targets: [node.id],
      reviewPolicy: 'model_semantics_v1' as const };
    const sourceContext = {};
    const prompt = buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes, true);
    const schema = focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }, true);
    const api = bindFocusedReviewApiRequest(prompt, schema)!;
    expect(api.prompt).not.toContain(stableHash(node));
    expect(JSON.stringify(api.outputSchema)).not.toMatch(/originalNodeHash|inputSignature|targetId/u);
    const raw = { resultsByTarget: { [node.id]: { verdict: 'replace', reason: '合成测试', replacement: {
      nodeType: 'question', edits: [{ field: 'question', value: '哪项复查已经完成？' }]
    } } } };
    const frozen = structuredClone(raw);
    const restored = api.restore(raw);
    expect(raw).toEqual(frozen);
    const review = materializeFocusedReviewEdits(restored, targetNodes);
    expect(review?.results[0]?.replacement?.value).toEqual({ ...node, question: '哪项复查已经完成？' });
    const wrong = structuredClone(raw);
    Object.assign(wrong.resultsByTarget[node.id]!.replacement, { originalNodeHash: 'b'.repeat(64) });
    expect(materializeFocusedReviewEdits(api.restore(wrong), targetNodes)).toBeNull();
    expect(materializeFocusedReviewEdits(api.restore({ ...raw, inputSignature: 'b'.repeat(64) }), targetNodes)).toBeNull();
  });
  it('P04 只把证据引用换成本轮短编号，嵌套比较及回包按同一目录还原', () => {
    const before = candidate();
    const claim = before.claims[0]!;
    const evidenceId = 'evidence-a028146f-71fd-4688-9946-65accd35d2e8';
    claim.evidenceIds = [evidenceId];
    const sourceContext = { evidenceCatalog: [{ id: evidenceId, kind: 'observation', observationId: 'ev:1',
      eventId: null, documentId: null, sourceSpanId: null, knowledgeId: null, label: '合成证据', locator: null, quote: `${evidenceId} $&` }],
    unresolvedScope: { scopes: [{ documentId: 'synthetic-doc', affectedItemNames: ['待核项'] }],
      acceptedReports: [{ documentId: 'synthetic-doc', acceptedItems: [
        { observationId: 'ev:1', originalName: '本组原名', evidenceIds: [evidenceId] },
        { observationId: 'ev:outside-group', originalName: '其他已接纳原名', evidenceIds: ['source-outside-group'] }
      ] }] } };
    const request = { personId: before.personId, inputSignature: before.inputSignature,
      targets: [claim.id], reviewPolicy: 'model_semantics_v1' };
    const targetNodes = [{ id: claim.id, node: claim }];
    const schema = focusedReviewOutputSchema(request, { request, sourceContext, targetNodes }, true);
    const prompt = buildP04Prompt({ ...request, replacementBindings: focusedReviewEditBindings(targetNodes) }, sourceContext, targetNodes, true);
    const apiRequest = bindFocusedReviewApiRequest(prompt, schema)!;
    const line = apiRequest.prompt.split('\n').find(line => line.startsWith('REVIEW_MATERIAL='))!;
    const packet = expandReviewMaterial<{ sourceContext: typeof sourceContext; targetNodes: typeof targetNodes }>(
      JSON.parse(line.slice('REVIEW_MATERIAL='.length)));
    expect(packet.sourceContext.evidenceCatalog[0]).toEqual({ ...sourceContext.evidenceCatalog[0], id: 'xev:1' });
    expect(packet.targetNodes[0]?.node.evidenceIds).toEqual(['xev:1']);
    expect(packet.sourceContext.unresolvedScope.scopes).toEqual(sourceContext.unresolvedScope.scopes);
    expect(packet.sourceContext.unresolvedScope.acceptedReports[0]?.acceptedItems).toEqual([
      { observationId: 'ev:1', originalName: '本组原名', evidenceIds: ['xev:1'] }, { originalName: '其他已接纳原名' }
    ]);
    expect(sourceContext.unresolvedScope.acceptedReports[0]?.acceptedItems[1]?.evidenceIds).toEqual(['source-outside-group']);
    const change = { direction: 'first_record', basis: 'insufficient', summary: '合成摘要', reason: '合成理由',
      currentEvidenceIds: ['xev:1'], previousEvidenceIds: [] };
    const out = { resultsByTarget: { [claim.id]: { verdict: 'replace', reason: '合成修正', replacement: {
      nodeType: 'claim', edits: [{ field: 'changeAssessment', value: change }]
    } } } };
    expect(JSON.stringify(apiRequest.outputSchema)).toContain('"enum":["xev:1"]');
    const parsed = materializeFocusedReviewEdits(apiRequest.restore(out), targetNodes);
    expect(parsed?.results[0]?.replacement?.value).toEqual({ ...claim, changeAssessment: { ...change, currentEvidenceIds: [evidenceId] } });
    expect(out.resultsByTarget[claim.id]?.replacement.edits[0]?.value.currentEvidenceIds).toEqual(['xev:1']);
  });
  it('输出契约只允许保留或撤去原来源，精确别名单独授权，不能补入同页其他结果', () => {
    const claim = candidate().claims[0]!;
    const schema = scopedFocusedReviewResultSchema(claim.id, claim, ['same-fact-alias'])!;
    const value = (ids: string[]) => patch(claim.id, claim, 'claim', [{ field: 'evidenceIds', value: ids }]).results[0];
    expect(schema.safeParse(value(['result'])).success).toBe(true);
    expect(schema.safeParse(value(['same-fact-alias', 'age-background'])).success).toBe(true);
    expect(schema.safeParse(value(['result', 'adjacent-cell'])).success).toBe(false);
    expect(schema.safeParse(patch(claim.id, claim, 'claim', [{field:'counterEvidenceIds',value:['same-fact-alias']}]).results[0]).success).toBe(false);
  });
  it('只改知识归属时保持年龄来源、正文和跨系统前提原样', () => {
    const before = candidate(), claim = before.claims[0]!;
    const raw = patch(claim.id, claim, 'claim', [{field:'knowledgeBasis',value:'model_general'}, {field:'knowledgeSourceIds',value:[]}]);
    const review = materializeFocusedReviewEdits(raw, [{id:claim.id,node:claim}])!;
    const replacement = review.results[0]!.replacement!;
    expect(replacement.value).toEqual({...claim,knowledgeBasis:'model_general',knowledgeSourceIds:[]});
    const after = {...before,claims:[replacement.value as typeof claim]};
    expect(inspectAssessmentReviewBoundary(before,after,claim.id,[],'2026-01-01').preserved).toBe(true);
    expect(claim.evidenceIds).toEqual(['result','age-background']);
    expect(raw.results[0]!.replacement).not.toHaveProperty('value');
  });
  it('更正操作对象与方法时不要求重抄引用，不改变真正未知', () => {
    const before = candidate(), question=before.questions[0]!;
    const raw = patch(question.id,question,'question',[{field:'question',value:'胃内局部病变经内镜切除以后复查过吗？'}]);
    const review=materializeFocusedReviewEdits(raw,[{id:question.id,node:question}])!;
    const replacement=review.results[0]!.replacement!.value as typeof question;
    expect(replacement.evidenceIds).toEqual(question.evidenceIds);
    expect(replacement.whyItMatters).toBe(question.whyItMatters);
    expect(inspectAssessmentReviewBoundary(before,{...before,questions:[replacement]},question.id,[],'2026-01-01').preserved).toBe(true);
  });
  it('明确新增的来源不会被偷偷还原或放行，仍进入原范围拒绝', () => {
    const before=candidate(),claim=before.claims[0]!;
    const review=materializeFocusedReviewEdits(patch(claim.id,claim,'claim',[
      {field:'evidenceIds',value:['result','report-number']}]),[{id:claim.id,node:claim}])!;
    const after={...before,claims:[review.results[0]!.replacement!.value as typeof claim]};
    expect(inspectAssessmentReviewBoundary(before,after,claim.id,[],'2026-01-01').reasonCodes).toContain('support_expanded');
  });
  it.each(['hash','target','type','duplicate','unknown-field','id','missing-value','pass-with-edit','mixed-full'])('拒绝不明确或错绑补丁：%s',(mode)=>{
    const node=candidate().questions[0]!;
    const raw=patch(node.id,node,'question',[{field:'question',value:'仍有哪项随访未完成？'}]);
    if(mode==='hash') raw.results[0]!.replacement.originalNodeHash='b'.repeat(64);
    if(mode==='target') raw.results[0]!.targetId='other';
    if(mode==='type') raw.results[0]!.replacement.nodeType='claim';
    if(mode==='duplicate') raw.results[0]!.replacement.edits.push(raw.results[0]!.replacement.edits[0]!);
    if(mode==='unknown-field') raw.results[0]!.replacement.edits[0]!.field='unexpected';
    if(mode==='id') raw.results[0]!.replacement.edits[0]!.field='id';
    if(mode==='missing-value') delete (raw.results[0]!.replacement.edits[0] as {value?:unknown}).value;
    if(mode==='pass-with-edit') raw.results[0]!.verdict='pass';
    if(mode==='mixed-full') Object.assign(raw.results[0]!.replacement,{value:node});
    expect(materializeFocusedReviewEdits(raw,[{id:node.id,node}])).toBeNull();
  });
  it('运行时严格schema保持字段值，未编辑字段不依赖可选null语义',()=>{
    const node=candidate().claims[0]!;
    const raw=patch(node.id,node,'claim',[{field:'materialUncertainty',value:null}]);
    const schema=z.toJSONSchema(focusedReviewEditsSchema,{target:'draft-7'});
    expect(toCodexOutputSchema(schema)).toBeTruthy();
    expect(restoreCodexOptionalFields(raw,schema)).toEqual(raw);
    expect(materializeFocusedReviewEdits(raw,[{id:node.id,node}])?.results[0]!.replacement!.value).toEqual(node);
  });
  it('一次P04和原回执哈希保留，审计单列补丁展开绑定',async()=>{
    const before=candidate(),node=before.questions[0]!;
    const raw=patch(node.id,node,'question',[{field:'question',value:'局部病变处理后已完成哪些随访？'}]);
    let calls=0;
    const outcome=await createCompleteFocusedReviewer(async ({prompt})=>{
      calls++;
      expect(prompt).toContain('replacementBindings');
      expect(prompt).toContain('未出现在 edits 中的所有字段逐字保留');
      return {threadId:'thread',turnId:'turn',output:raw};
    })({request:{personId:before.personId,inputSignature:before.inputSignature,targets:[node.id]},sourceContext:{},targetNodes:[{id:node.id,node}]});
    expect(calls).toBe(1);expect(outcome.ok).toBe(true);
    if(!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.receipts[0]!.response.output).toEqual(raw);
    const audit=new AssessmentReviewAuditCollector(before.personId,before.inputSignature,before,{stage:'p02',threadId:'p02',turnId:'p02',output:before});
    audit.record(before,'p04',{...outcome.receipts[0]!.response,stage:'p04'},outcome.review.results);
    const record=audit.finalize({heldTargetIds:[node.id],rebuiltNodeIds:[],evidenceCatalog:[]}).records[0]!;
    expect(record.receipt.outputHash).toBe(stableHash(raw));
    expect(record.replacementBinding).toEqual(focusedReviewPatchBinding(raw,node.id));
    expect(record.replacementBinding?.fields).toEqual(['question']);
  });
});
