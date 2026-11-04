import { describe, expect, it } from 'vitest';
import type { MemberAssessmentCandidateV3, MemberEvidencePackageV3 } from '@contracts';
import { unresolvedScopeReviewContext, unresolvedScopeReviewTargets } from './assessment-unresolved-scope.js';
import { buildP04Prompt } from './prompts/lean.js';
import { projectReviewGroup, type ReviewInput } from './assessment-review-partition.js';

const candidate = { overview: { id: 'overview', headline: '综合', summary: '已纳入均值', claimIds: ['c'], actionIds: [] },
  claims: [{ id: 'c', evidenceIds: ['e'], counterEvidenceIds: [], text: '合成均值保持原样。' },
    { id: 'other', evidenceIds: ['other-e'], counterEvidenceIds: [] }],
  systems: [{ id: 'system:metabolic', claimIds: ['c'] }, { id: 'system:respiratory', claimIds: ['other'] }] } as unknown as MemberAssessmentCandidateV3;
const evidence = { unresolvedScope: [{ documentId: 'doc', reasonCodes: ['SOURCE_UNCONFIRMED'],
  affectedItemNames: ['高区间时长', '低区间比例'], potentialImpact: '尚未确认的分量' }],
  facts: [{ documentId: 'doc', observationId: 'fact', originalName: '均值', rawValue: '999', evidenceIds: ['e'] }],
  evidenceCatalog: [{ id: 'e', documentId: 'doc' }, { id: 'other-e', documentId: 'other-doc' }] } as unknown as MemberEvidencePackageV3;

describe('综合真实缺口与已有结果共同复核', () => {
  it('同一报告多个缺口只携带一次完整已有项目目录，不丢名称、顺序或引用', () => {
    const scopes = Array.from({ length: 40 }, (_, index) => ({ ...evidence.unresolvedScope[0]!,
      affectedItemNames: [`合成未确认项目${index}`] }));
    const facts = Array.from({ length: 100 }, (_, index) => ({ ...evidence.facts[0]!,
      observationId: `fact-${index}`, originalName: `完整原名称${index}`, evidenceIds: [`source-${index}`] }));
    const context = unresolvedScopeReviewContext(candidate, ['c'], { ...evidence, unresolvedScope: scopes, facts });
    expect(context.scopes).toEqual(scopes);
    expect(context.acceptedReports).toEqual([{ documentId: 'doc', acceptedItems: facts.map(fact => ({
      observationId: fact.observationId, originalName: fact.originalName, evidenceIds: fact.evidenceIds
    })) }]);
    expect(JSON.stringify(context).length).toBeLessThan(JSON.stringify(scopes.map(scope => ({
      ...scope, acceptedItems: context.acceptedReports[0]!.acceptedItems
    }))).length / 10);
  });
  it('按同原件引用路由解释、系统、总述，无同词跨文档扩散，且不修改已有正文', () => {
    const before = JSON.stringify(candidate);
    expect(unresolvedScopeReviewTargets(candidate, evidence)).toEqual(['overview', 'system:metabolic', 'c']);
    const context = unresolvedScopeReviewContext(candidate, ['c'], evidence);
    expect(context.targetIds).toEqual(['c']);
    expect(context.acceptedReports[0]!.acceptedItems[0]).toMatchObject({ observationId: 'fact', originalName: '均值' });
    expect(JSON.stringify(context)).not.toContain('999');
    expect(JSON.stringify(candidate)).toBe(before);
    expect(unresolvedScopeReviewTargets(candidate, { ...evidence, unresolvedScope: [] })).toEqual([]);
    expect(unresolvedScopeReviewTargets(candidate, { ...evidence, unresolvedScope: evidence.unresolvedScope.map(scope => ({
      ...scope, reasonCodes: ['FACT_SYSTEM_UNMAPPED']
    })) })).toEqual([]);
  });

  it('分组后完整保留缺项和同报告已纳入项目，后置复核也不能把部分结果当全量', () => {
    const unresolvedScope = unresolvedScopeReviewContext(candidate, ['overview', 'c'], evidence);
    const input: ReviewInput = { request: { personId: 'synthetic', inputSignature: 'a'.repeat(64), targets: ['c', 'overview'] },
      sourceContext: { unresolvedScope, readOnlyClaims: [candidate.claims[0]] },
      targetNodes: [{ id: 'c', node: candidate.claims[0] }, { id: 'overview', node: candidate.overview }] };
    const group = projectReviewGroup(input, ['overview'], [], 0);
    const prompt = buildP04Prompt(group.request, group.sourceContext, group.targetNodes);
    const sent = JSON.parse(prompt.split('SOURCE_CONTEXT=')[1]!.split('\n')[0]!);
    expect(sent.unresolvedScope.scopes).toEqual(unresolvedScope.scopes);
    expect(prompt).toContain('未确认范围逐项核对');
    expect(prompt).toContain('不能用均值、总量或部分指标掩盖比例、时长');
  });
});
