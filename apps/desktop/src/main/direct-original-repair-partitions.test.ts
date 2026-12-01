import { describe, expect, it } from 'vitest';
import { assembleDirectOriginalReadingRepair, type DirectOriginalReadingRepair, type DirectOriginalReadingResult,
  type DirectOriginalRepairTarget, type ObservationCandidate } from '@contracts';
import { omitEchoedImageReviewAdditions } from './direct-original-image-groups.js';
import { assertDirectOriginalRepairPageReferences, directOriginalRepairDependencyGroups, directOriginalRepairInputPages,
  planDirectOriginalRepairPartitions, projectNativeVerifiedRows, sliceDirectOriginalRepairPartition,
  type DirectOriginalRepairReadOnlyContext, type RepairPartitionRequest } from './direct-original-repair-partitions.js';

function fixture() {
  const candidates: ObservationCandidate[] = [1, 2, 3].map((index) => ({ localKey: `c${index}`,
    originalName: `合成项目${index}`, standardNameCandidate: null,
    value: { kind: 'numeric', rawText: '<2.50E＋02', decimal: '250', comparator: 'lt' }, unitRaw: 'U/L',
    referenceRangeRaw: null, reportedAbnormalFlag: null, specimen: null, method: null, bodySite: null,
    clinicalDate: null, clinicalContext: { version: 1, status: 'complete', conditions: [{ sourceSpanId: 'condition', quote: '未散瞳' }] },
    evidence: [{ sourceSpanId: `e${index}`, quote: null }, { sourceSpanId: 'date', quote: '检查日期 2026-01-02' }],
    sourceBinding: { headingEvidence: [], findingEvidence: [{ sourceSpanId: `e${index}`, quote: null }] }, issues: [] }));
  const reading: DirectOriginalReadingResult = { schemaVersion: 1, documentId: 'synthetic',
    pageReadings: [1, 2, 3].map((index) => ({ sourceSpanId: `p${index}`, status: 'read' })),
    sourceExcerpts: [...[1, 2, 3].map((index) => ({ localKey: `e${index}`, pageSourceSpanId: `p${index}`,
      quote: `合成项目${index} <2.50E＋02 U/L`, role: 'finding' as const, clarity: 'clear' as const })),
    { localKey: 'date', pageSourceSpanId: 'p1', quote: '检查日期 2026-01-02', role: 'date', clarity: 'clear' },
    { localKey: 'condition', pageSourceSpanId: 'p1', quote: '未散瞳', role: 'context', clarity: 'clear' }],
    extraction: { schemaVersion: 1, documentId: 'synthetic', subject: { reportedName: null, confidence: 'absent', evidence: [] },
      coveredSourceSpanIds: ['p1', 'p2', 'p3'], candidates, reportMetadata: null } };
  const targets: DirectOriginalRepairTarget[] = candidates.map((candidate) => ({ targetId: candidate.localKey, nodeType: 'candidate' }));
  const request: RepairPartitionRequest = { schemaVersion: 1, documentId: 'synthetic', originalReadingHash: 'a'.repeat(64),
    targets, issues: ['synthetic'], validationDiagnostics: [], allowedPageSourceSpanIds: ['p1', 'p2', 'p3'] };
  const context: DirectOriginalRepairReadOnlyContext = { schemaVersion: 1, targetPages: [],
    referencedExcerpts: reading.sourceExcerpts.map((value) => ({ localKey: value.localKey, access: 'immutable_non_target', value })),
    comparisonRecords: [], comparisonSourceExcerpts: [], reconciliationDiagnostics: [], reservedLocalKeys: ['p1', 'p2', 'p3', 'c1', 'c2', 'c3', 'e1', 'e2', 'e3', 'date', 'condition'] };
  return { reading, request, context };
}

describe('完整原件P03依赖安全分包', () => {
  it('已核行从待核清单移除，并在补丁校验后恢复为不可改的原记录', () => {
    const { reading, request } = fixture();
    const fixed = { sourceSpanId: 'e1', candidateKeys: ['c1'] };
    const pending = { sourceSpanId: 'pending', candidateKeys: [] };
    reading.pageReadings[0]!.resultInventory = [fixed, pending];
    const { reading: view, restore } = projectNativeVerifiedRows(reading, ['c1']);
    expect(view.extraction.candidates.map(candidate => candidate.localKey)).toEqual(['c2', 'c3']);
    expect(view.pageReadings[0]?.resultInventory).toEqual([pending]);
    const repair: DirectOriginalReadingRepair = { schemaVersion: 1, documentId: reading.documentId,
      originalReadingHash: request.originalReadingHash, results: [{ targetId: 'p1', action: 'replace', replacement: {
        nodeType: 'page', value: view.pageReadings[0]! } }] };
    const replacement = restore(repair).results[0]!.replacement;
    expect(replacement?.nodeType === 'page' && replacement.value.resultInventory).toEqual([fixed, pending]);
    repair.results[0]!.replacement = { nodeType: 'page', value: { ...view.pageReadings[0]!, resultInventory: [fixed] } };
    expect(() => restore(repair)).toThrow('DIRECT_ORIGINAL_REPAIR_NATIVE_ROW_OUTSIDE_TARGET');
  });

  it('原页仅合并与保留内容完全相同的重复项，冲突字句仍拒绝', () => {
    const { reading, request } = fixture();
    const oldExcerpt = reading.sourceExcerpts[0]!;
    const corrected = { ...oldExcerpt, quote: '合成项目一 <2.50E＋02 U/L' };
    const freshExcerpt = { ...oldExcerpt, localKey: 'context1', quote: '合成表格连续出处', role: 'context' as const };
    const patch: DirectOriginalReadingRepair = { schemaVersion: 1, documentId: reading.documentId,
      originalReadingHash: request.originalReadingHash, results: [
        { targetId: 'p1', action: 'replace', replacement: { nodeType: 'page', value: {
          ...reading.pageReadings[0]!, newExcerpts: [corrected, freshExcerpt],
          newCandidates: [reading.extraction.candidates[0]!] } } },
        { targetId: oldExcerpt.localKey, action: 'replace', replacement: { nodeType: 'excerpt', value: corrected } },
        { targetId: reading.extraction.candidates[0]!.localKey, action: 'unchanged', replacement: null }
      ] };
    const assemble = (repair: DirectOriginalReadingRepair) => assembleDirectOriginalReadingRepair({
      original: reading, repair, originalReadingHash: request.originalReadingHash,
      targets: [{ targetId: 'p1', nodeType: 'page' }, { targetId: oldExcerpt.localKey, nodeType: 'excerpt' },
        { targetId: reading.extraction.candidates[0]!.localKey, nodeType: 'candidate' }],
      allowedPageSourceSpanIds: ['p1']
    });
    expect(() => assemble(patch)).toThrow('DIRECT_ORIGINAL_REPAIR_PAGE_ADDITION_SCOPE_MISMATCH');
    const result = assemble(omitEchoedImageReviewAdditions(reading, patch));
    expect(result.sourceExcerpts.filter(excerpt => excerpt.localKey === oldExcerpt.localKey)).toEqual([corrected]);
    expect(result.sourceExcerpts).toContainEqual(freshExcerpt);
    expect(result.extraction.candidates).toEqual(reading.extraction.candidates);
    const page = patch.results[0]!.replacement;
    if (page?.nodeType !== 'page') throw new Error('TEST_EXPECTED_PAGE');
    page.value.newExcerpts = [oldExcerpt];
    expect(() => assemble(omitEchoedImageReviewAdditions(reading, patch)))
      .toThrow('DIRECT_ORIGINAL_REPAIR_PAGE_ADDITION_SCOPE_MISMATCH');
  });

  it('按页修复保留跨页只读条件；可变共享来源仍作为完整一组处理', () => {
    const f = fixture();
    const options = { ...f, maxBytes: 1_000_000, separatePages: true,
      buildPrompt: (packet: ReturnType<typeof sliceDirectOriginalRepairPartition>) => JSON.stringify(packet) };
    const packets = planDirectOriginalRepairPartitions(options);
    expect(packets).toHaveLength(3);
    expect(packets.flatMap(packet => packet.targets)).toEqual(f.request.targets);
    expect(packets[2]!.context.referencedExcerpts.map(item => item.localKey)).toContain('date');
    f.request.targets.push({ targetId: 'date', nodeType: 'excerpt' });
    expect(planDirectOriginalRepairPartitions(options)).toHaveLength(1);
  });
  it('补漏清单尚无候选的摘录也在只读闭包内，不因此授予片段改写权限', () => {
    const f = fixture();
    f.reading.sourceExcerpts.push({ localKey: 'missing-result', pageSourceSpanId: 'p1',
      quote: '合成待补项目 4 U/L', role: 'finding', clarity: 'clear' });
    f.reading.pageReadings[0]!.resultInventory = [{ sourceSpanId: 'missing-result', candidateKeys: [] }];
    const page: DirectOriginalRepairTarget = { targetId: 'p1', nodeType: 'page' };
    f.request.targets.push(page);
    const part = sliceDirectOriginalRepairPartition(f, [page]);
    expect(part.context.referencedExcerpts).toContainEqual({ localKey: 'missing-result', access: 'immutable_non_target',
      value: f.reading.sourceExcerpts.at(-1) });
    expect(part.targets).toEqual([page]);
    f.request.targets.push({ targetId: 'missing-result', nodeType: 'excerpt' });
    expect(directOriginalRepairDependencyGroups(f).some((group) =>
      group.some((target) => target.targetId === 'p1') && group.some((target) => target.targetId === 'missing-result'))).toBe(true);
  });
  it('可跨包复用只读日期与条件，保留完整原串、角色、引用和全局保留键', () => {
    const f = fixture(); const before = JSON.stringify(f);
    expect(directOriginalRepairDependencyGroups(f).map((group) => group.map((target) => target.targetId)))
      .toEqual([['c1'], ['c2'], ['c3']]);
    const part = sliceDirectOriginalRepairPartition(f, [f.request.targets[2]!]);
    expect(part.context.referencedExcerpts.map((item) => item.localKey)).toEqual(['e3', 'date', 'condition']);
    expect(part.targetItems[0]!.value).toEqual(f.reading.extraction.candidates[2]);
    expect(part.context.reservedLocalKeys).toEqual(f.context.reservedLocalKeys);
    expect(JSON.stringify(f)).toBe(before);
  });
  it('按页发送保留实际跨页条件，并拒绝引用本包未收到的已有摘录', () => {
    const f = fixture();
    const target = f.request.targets[2]!;
    const part = sliceDirectOriginalRepairPartition(f, [target]);
    const pages = directOriginalRepairInputPages(f.reading, part)!;
    expect(pages).toEqual(['p1', 'p3']);
    const candidate = f.reading.extraction.candidates[2]!;
    const patch = (value: ObservationCandidate) => ({ schemaVersion: 1 as const, documentId: f.reading.documentId,
      originalReadingHash: f.request.originalReadingHash, results: [{ targetId: target.targetId, action: 'replace' as const,
        replacement: { nodeType: 'candidate' as const, value } }] });
    expect(() => assertDirectOriginalRepairPageReferences(f.reading, patch(candidate), part, pages)).not.toThrow();
    expect(() => assertDirectOriginalRepairPageReferences(f.reading, patch({ ...candidate,
      evidence: [...candidate.evidence, { sourceSpanId: 'e2', quote: null }] }), part, pages))
      .toThrow('DIRECT_ORIGINAL_REPAIR_PAGE_REFERENCE_OUTSIDE_INPUT');
  });
  it('可变共享片段与全部引用者不可分割，超预算时不能截断或拆散', () => {
    const f = fixture(); f.request.targets.push({ targetId: 'date', nodeType: 'excerpt' });
    const groups = directOriginalRepairDependencyGroups(f);
    expect(groups).toHaveLength(1); expect(groups[0]).toHaveLength(4);
    expect(() => planDirectOriginalRepairPartitions({ ...f, maxBytes: 10,
      buildPrompt: (packet) => JSON.stringify(packet) })).toThrow('DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED');
  });
  it('分包数量有限且targets恰好覆盖一次，每包包含自己的全部诊断和对照', () => {
    const f = fixture();
    f.request.validationDiagnostics = f.request.targets.map((target) => ({ targetId: target.targetId,
      nodeType: 'candidate', reasonCode: 'synthetic_failure', fieldPath: 'value.decimal', constraint: '合成完整约束' }));
    const buildPrompt = (packet: ReturnType<typeof sliceDirectOriginalRepairPartition>) => JSON.stringify(packet);
    const maximumSingle = Math.max(...f.request.targets.map((target) => Buffer.byteLength(buildPrompt(sliceDirectOriginalRepairPartition(f, [target])))));
    const parts = planDirectOriginalRepairPartitions({ ...f, maxBytes: maximumSingle, buildPrompt });
    expect(parts).toHaveLength(3);
    expect(parts.flatMap((part) => part.targets)).toEqual(f.request.targets);
    expect(parts.every((part) => part.request.validationDiagnostics.length === 1)).toBe(true);
    expect(parts.map((part) => JSON.stringify(part))).toEqual(planDirectOriginalRepairPartitions({ ...f,
      maxBytes: maximumSingle, buildPrompt }).map((part) => JSON.stringify(part)));
  });
  it('同旧记录的只读对照可以被不同包完整复用，不能因此连成超大可变依赖组', () => {
    const f = fixture();
    f.context.reconciliationDiagnostics = ['c1', 'c2'].map((targetId) => ({ targetId, nodeType: 'candidate', kind: 'reconciliation',
      comparisonScope: 'stored_version', decision: 'held', reasonCodes: ['synthetic'], changedFields: [], comparisonRefs: ['ro_record_1'] }));
    expect(directOriginalRepairDependencyGroups(f).map((group) => group.map((target) => target.targetId))).toEqual([['c1'], ['c2'], ['c3']]);
    expect(sliceDirectOriginalRepairPartition(f, [f.request.targets[0]!]).context.reconciliationDiagnostics).toHaveLength(1);
    expect(sliceDirectOriginalRepairPartition(f, [f.request.targets[1]!]).context.reconciliationDiagnostics).toHaveLength(1);
    expect(sliceDirectOriginalRepairPartition(f, [f.request.targets[2]!]).context.reconciliationDiagnostics).toEqual([]);
  });
});
