import { describe, expect, it } from 'vitest';
import type { DirectOriginalReadingResult, DirectOriginalSourceExcerpt, ObservationCandidate } from '@contracts';
import { bindReviewedFlatScanRows } from './direct-original-reviewed-row-echo.js';
import { locateScanTableContinuation } from './direct-original-scan-table-crop.js';

const doc = 'fictitious';
const page = 'p_1';
const ref = (sourceSpanId: string, quote: string | null = null) => ({ sourceSpanId, quote, sourceRole: 'primary' as const });
const excerpt = (localKey: string, role: DirectOriginalSourceExcerpt['role'], quote: string): DirectOriginalSourceExcerpt =>
  ({ localKey, pageSourceSpanId: page, role, quote, clarity: 'clear' });

function receipts(name = '合成比值') {
  const candidate: ObservationCandidate = {
    localKey: 'c_1', originalName: name, standardNameCandidate: null,
    value: { kind: 'numeric', rawText: '12.3', decimal: '12.3', comparator: 'eq' }, unitRaw: 'mg/L',
    referenceRangeRaw: '10–20', reportedAbnormalFlag: null, clinicalDate: null, bodySite: null, method: '光度法',
    specimen: null, issues: [], evidence: [ref('row')],
    sourceBinding: { headingEvidence: [ref('heading')], findingEvidence: [ref('row')], structuredSlot: {
      version: 1, kind: 'table_cell', contextEvidence: [ref('heading')], rowEvidence: [ref('label')],
      columnEvidence: [ref('result')], axes: [], component: null
    } }
  };
  const sources = [excerpt('row', 'finding', name + ' 12.3 mg/L 10–20 光度法'),
    excerpt('heading', 'heading', '项目 结果 提示 单位 参考区间 检测方法'), excerpt('label', 'finding', name),
    excerpt('result', 'heading', '结果')];
  const first: DirectOriginalReadingResult = {
    schemaVersion: 1, documentId: doc, sourceExcerpts: sources, pageReadings: [{ sourceSpanId: page, status: 'read' }],
    extraction: { schemaVersion: 1, documentId: doc, coveredSourceSpanIds: [page],
      subject: { reportedName: null, confidence: 'absent', evidence: [] }, reportMetadata: null, candidates: [candidate] }
  };
  const reread = structuredClone(first);
  reread.sourceExcerpts[2]!.quote = '12.3';
  const next = reread.extraction.candidates[0]!;
  next.value = { kind: 'numeric', rawText: '12.3 eq', decimal: '12.3', comparator: 'eq' };
  next.clinicalContext = { version: 1, status: 'complete', conditions: [] };
  next.sourceBinding = { headingEvidence: [], findingEvidence: [ref('row')] };
  next.evidence = [ref('label')];
  return { first, reread, candidate, next };
}

describe('扫描行段逐字引用修复', () => {
  it('只还原协议误写的 eq，项目名中的 eq 和印刷区间照原样保留', () => {
    const { first, reread } = receipts('合成项目 eq');
    const repaired = bindReviewedFlatScanRows(first,reread,new Set(['c_1']));
    expect(repaired.extraction.candidates[0]).toMatchObject({
      originalName: '合成项目 eq', referenceRangeRaw: '10–20', value: { rawText: '12.3', comparator: 'eq' },
      sourceBinding: { headingEvidence: [ref('row','合成项目 eq')], findingEvidence: [ref('row','12.3')] }
    });
  });

  it('保留真正的比较符、空值、未做及其他未经证明的临床改动', () => {
    const cases: Array<(sample: ReturnType<typeof receipts>) => void> = [
      ({ candidate,next }) => {
        candidate.value = { kind: 'numeric', rawText: '<12.3', decimal: '12.3', comparator: 'lt' };
        next.value = { kind: 'numeric', rawText: '<12.3 eq', decimal: '12.3', comparator: 'lt' };
      },
      ({ next }) => { next.referenceRangeRaw = '11–20'; },
      ({ next }) => { next.unitRaw = 'g/L'; },
      ({ next }) => { next.value = { kind: 'unknown', reason: 'not_printed', rawText: null }; },
      ({ next }) => { next.value = { kind: 'unknown', reason: 'not_performed', rawText: '未做' }; },
      ({ next }) => { next.clinicalContext?.conditions.push({ sourceSpanId: 'row', quote: '仅空腹采样' }); },
      ({ reread }) => { reread.sourceExcerpts[2]!.quote = '10–20'; },
      ({ reread }) => { reread.sourceExcerpts[1]!.pageSourceSpanId = 'p_2'; },
      ({ first }) => { first.extraction.candidates.push({ ...first.extraction.candidates[0]!, localKey: 'c_2' }); }
    ];
    for (const change of cases) {
      const sample = receipts();
      change(sample);
      expect(bindReviewedFlatScanRows(sample.first,sample.reread,new Set(['c_1']))).toBe(sample.reread);
    }
  });
});

describe('扫描表头及余下行段裁图', () => {
  it('仅选唯一的表头框和紧邻下一段的正文，多个可能表头时保留待核', () => {
    const width=600, height=800;
    const pixels=new Uint8ClampedArray(width*height*4).fill(255);
    const block=(left:number,top:number,right:number,bottom:number)=>{
      for(let y=top;y<bottom;y++) pixels.fill(0,(y*width+left)*4,(y*width+right)*4);
    };
    block(45,100,555,101);
    block(45,123,555,124);
    for(let column=0;column<6;column++) block(55+column*81,106,85+column*81,118);
    for(let row=305;row<380;row+=8) block(65,row,390,row+4);
    block(50,500,440,515);
    const leading={top:0,bottom:300};
    const pending={top:300,bottom:800};
    expect(locateScanTableContinuation(pixels,width,height,leading,pending)).toEqual([
      {left:42,right:558,top:97,bottom:127},{left:42,right:558,top:302,bottom:384}
    ]);
    block(45,200,555,201);
    block(45,223,555,224);
    expect(locateScanTableContinuation(pixels,width,height,leading,pending)).toBeUndefined();
  });
});
