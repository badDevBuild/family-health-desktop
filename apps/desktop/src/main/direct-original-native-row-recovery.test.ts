import { describe, expect, it } from 'vitest';
import { directOriginalReadingResultSchema } from '@contracts';
import { mergeNativeRowRegionRecovery } from './direct-original-native-row-recovery.js';

const documentId = 'synthetic-document';
const pageId = 'synthetic-page';

function reading(rows: readonly (readonly [id: string, name: string, result: string])[]) {
  return directOriginalReadingResultSchema.parse({ schemaVersion: 1, documentId,
    extraction: { schemaVersion: 1, documentId, subject: { reportedName: null, confidence: 'absent', evidence: [] },
      reportMetadata: null, coveredSourceSpanIds: [pageId], candidates: rows.map(([id, originalName, rawText]) => ({
        localKey: `c_${id}`, originalName, standardNameCandidate: null, value: { kind: 'text', rawText },
        evidence: [{ sourceSpanId: `e_${id}`, quote: null }],
        unitRaw: null, referenceRangeRaw: null, reportedAbnormalFlag: null, specimen: null, method: null,
        bodySite: null, clinicalDate: null, issues: []
      })) },
    sourceExcerpts: rows.map(([id, name, result]) => ({ localKey: `e_${id}`, pageSourceSpanId: pageId,
      role: 'finding', clarity: 'clear', quote: `${name}\t${result}` })),
    pageReadings: [{ sourceSpanId: pageId, status: 'read', resultInventory: rows.map(([id]) => ({
      sourceSpanId: `e_${id}`, candidateKeys: [`c_${id}`]
    })) }]
  });
}

describe('将裁图证明接回原页读稿', () => {
  it('旧错读原样留存，两个新行各自绑定原格并保留已证的原回包全文', () => {
    const old = reading([['old','Unrelated old label','Previous text']]);
    const recovered = reading([['a','Sample one','Absent'],['b','Sample two','Absent']]);
    const quote = 'Sample one | Absent\nSample two | Absent';
    recovered.sourceExcerpts.unshift({ localKey: 'e_block', pageSourceSpanId: pageId, role: 'context', clarity: 'clear', quote });
    const state = mergeNativeRowRegionRecovery(old, { reading: recovered, candidateKeys: ['c_a','c_b'], locations: new Map([
      ['e_a', { version: 1, top: 50, bottom: 50 }], ['e_b', { version: 1, top: 70, bottom: 70 }],
      ['e_block', { version: 1, top: 50, bottom: 70 }]
    ]) }, pageId, 2)!;
    expect(state.reading.extraction.candidates[0]).toEqual(old.extraction.candidates[0]);
    expect(state.reading.sourceExcerpts[0]).toEqual(old.sourceExcerpts[0]);
    expect(state.reading.sourceExcerpts.find(source => source.quote === quote)?.role).toBe('context');
    expect(state.reading.pageReadings[0]!.resultInventory?.flatMap(item => item.candidateKeys)).toEqual(state.candidateKeys);
    expect(state.reading.extraction.candidates.slice(1).map(candidate =>
      state.locations.get(candidate.evidence[0]!.sourceSpanId)?.top)).toEqual([50,70]);
  });

  it('其中一行的证据闭包缺失，只保留另一行并把页面留作部分读取', () => {
    const old = reading([['old','Previous row','Previous text']]);
    const recovered = reading([['a','Sample one','Absent'],['b','Sample two','Present']]);
    recovered.extraction.candidates[1]!.sourceBinding = { headingEvidence: [{ sourceSpanId: 'unproven', quote: null }],
      findingEvidence: [{ sourceSpanId: 'e_b', quote: null }] };
    const state = mergeNativeRowRegionRecovery(old, { reading: recovered, candidateKeys: ['c_a','c_b'], locations: new Map([
      ['e_a', { version: 1, top: 50, bottom: 50 }], ['e_b', { version: 1, top: 70, bottom: 70 }]
    ]) }, pageId, 2)!;
    expect(state.reading.extraction.candidates.map(item => item.originalName)).toEqual(['Previous row','Sample one']);
    expect(state.reading.pageReadings[0]!.status).toBe('partial');
    expect(state.reading.pageReadings[0]!.resultInventory).toHaveLength(1);
  });
});
