import { describe, expect, it } from 'vitest';
import { constrainReviewReferenceEdits, REFERENCE_ESCALATION_HOLD_REASON } from './assessment-review-reference-guard.js';

const claim = {
  id: 'claim:ldl', evidenceIds: ['ev-1', 'ev-2'], counterEvidenceIds: [], systemIds: ['cardiovascular'],
  criteriaBasis: { requirements: [{ evidenceIds: ['ev-1'] }] },
  changeAssessment: { direction: 'up', currentEvidenceIds: ['ev-2'], previousEvidenceIds: ['ev-1'] }
};
const nodes = (id: string) => (id === claim.id ? claim : undefined);
const review = (edits: Array<{ field: string; value: unknown }>) => ({
  resultsByTarget: { [claim.id]: { targetId: claim.id, verdict: 'replace', reason: '修正', replacement: { nodeType: 'claim', edits } } }
});
const entryOf = (output: ReturnType<typeof review>) => output.resultsByTarget[claim.id] as {
  verdict: string; reason: string; replacement: { edits: unknown[] } | null;
};

describe('P04 引用修订只许删减', () => {
  it('删除错误引用的修订被保留，仍是 replace', () => {
    const output = review([{ field: 'evidenceIds', value: ['ev-1'] }, { field: 'text', value: '新正文' }]);
    constrainReviewReferenceEdits(output, nodes);
    expect(entryOf(output).verdict).toBe('replace');
    expect(entryOf(output).replacement?.edits).toHaveLength(2);
  });

  it('只改正文的修订不受影响', () => {
    const output = review([{ field: 'text', value: '新正文' }]);
    constrainReviewReferenceEdits(output, nodes);
    expect(entryOf(output).verdict).toBe('replace');
  });

  it('新增原节点没有的引用时整节点暂缓，绝不改判为 pass', () => {
    const output = review([{ field: 'evidenceIds', value: ['ev-1', 'ev-9'] }, { field: 'text', value: '依赖新证据的正文' }]);
    constrainReviewReferenceEdits(output, nodes);
    expect(entryOf(output)).toMatchObject({ verdict: 'hold', reason: REFERENCE_ESCALATION_HOLD_REASON, replacement: null });
  });

  it('依据中引入新证据、或两期对比证据越界，同样暂缓', () => {
    const basis = review([{ field: 'criteriaBasis', value: { requirements: [{ evidenceIds: ['ev-9'] }] } }]);
    constrainReviewReferenceEdits(basis, nodes);
    expect(entryOf(basis).verdict).toBe('hold');
    const change = review([{ field: 'changeAssessment', value: { direction: 'up', currentEvidenceIds: ['ev-9'], previousEvidenceIds: ['ev-1'] } }]);
    constrainReviewReferenceEdits(change, nodes);
    expect(entryOf(change).verdict).toBe('hold');
  });

  it('删除依据（置空）属于删减，允许', () => {
    const output = review([{ field: 'criteriaBasis', value: null }]);
    constrainReviewReferenceEdits(output, nodes);
    expect(entryOf(output).verdict).toBe('replace');
  });

  it('pass 与 hold 回执原样保留', () => {
    const output = { results: [{ targetId: claim.id, verdict: 'pass', reason: '一致', replacement: null }] };
    constrainReviewReferenceEdits(output, nodes);
    expect(output.results[0]).toMatchObject({ verdict: 'pass' });
  });

  it('聚合节点修订时自动将内部 claimIds/actionIds 裁剪回原节点子集并对齐 originalNodeHash', () => {
    const sysNode = { id: 'system:cardiovascular', systemId: 'cardiovascular', claimIds: ['c1', 'c2'], actionIds: ['a1'] };
    const output = {
      resultsByTarget: {
        'system:cardiovascular': {
          targetId: 'system:cardiovascular',
          verdict: 'replace',
          reason: '精简摘要',
          replacement: {
            nodeType: 'system',
            originalNodeHash: 'wrong-hash',
            edits: [
              { field: 'summary', value: '更新后的系统摘要' },
              { field: 'claimIds', value: ['c1', 'c3'] }
            ]
          }
        }
      }
    };
    constrainReviewReferenceEdits(output, (id) => (id === 'system:cardiovascular' ? sysNode : undefined));
    const entry = output.resultsByTarget['system:cardiovascular']!;
    expect(entry.verdict).toBe('replace');
    expect(entry.replacement?.originalNodeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(entry.replacement?.edits).toEqual([
      { field: 'summary', value: '更新后的系统摘要' },
      { field: 'claimIds', value: ['c1'] }
    ]);
  });

  it('传入本人真实证据池时允许在池内补绑证据，但引用池外虚构 ID 仍整节点暂缓', () => {
    const withinPool = review([{ field: 'evidenceIds', value: ['ev-1', 'ev-catalog-3'] }]);
    constrainReviewReferenceEdits(withinPool, nodes, { evidenceIds: new Set(['ev-1', 'ev-2', 'ev-catalog-3']) });
    expect(entryOf(withinPool).verdict).toBe('replace');

    const outsidePool = review([{ field: 'evidenceIds', value: ['ev-1', 'ev-hallucinated-999'] }]);
    constrainReviewReferenceEdits(outsidePool, nodes, { evidenceIds: new Set(['ev-1', 'ev-2', 'ev-catalog-3']) });
    expect(entryOf(outsidePool).verdict).toBe('hold');
  });
});
