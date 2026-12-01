import { describe, expect, it } from 'vitest';
import { directOriginalReadingResultSchema, type DirectOriginalReadingRepair, type DirectOriginalReadingResult } from '@contracts';
import { proveDirectOriginalPdfPageText } from '@ingestion';
import { bindNativePdfRowRegion, bindReviewedNativePdfRows, planNativePdfRowRegion,
  reviewedNativeRowFindings, type NativePdfRowRegion } from './direct-original-native-row-region.js';

const labels = [
  ['Cartilage', 'Negative'],
  ['Eye movement', 'Negative'],
  ['Recorded impression', 'No apparent abnormalities']
] as const;
const doc = 'synthetic-sparse-document';
const page = 'synthetic-sparse-page';
const textAt = (text: string, left: number, bottom: number, mode = 0) =>
  `BT /F1 9 Tf ${mode} Tr ${left} ${bottom} Td (${text}) Tj ET`;

function originalGrid(options: { rows?: readonly (readonly string[])[]; after?: string; thirdCell?: boolean;
  shiftLast?: boolean; missingRule?: boolean; withImage?: boolean; hidden?: boolean } = {}) {
  const lines = ['0.65 G 0.5 w', ...[240, 219, 198, 177].map(y => `35 ${y} m 460 ${y} l S`),
    ...[35, 160, 347, 460].filter(x => !options.missingRule || x !== 160).map(x => `${x} 177 m ${x} 240 l S`)];
  const text = (options.rows ?? labels).flatMap((row, index) => row.map((value, column) =>
    textAt(value, column === 0 ? 45 : options.shiftLast && index === 2 ? 200 : 175, 226 - index * 21,
      options.hidden && index === 1 && column === 1 ? 3 : 0)));
  if (options.thirdCell) text.push(textAt('Required', 360, 226));
  if (options.withImage) text.push('q 55 0 0 55 330 72 cm /IMG Do Q');
  const commands = [...text, ...lines, options.after ?? ''].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 340] /Resources << /Font << /F1 4 0 R >> /XObject << /IMG 6 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
    '<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 9 >>\nstream\nFF0000FF>\nendstream'
  ];
  let content = '%PDF-1.4\n';
  const offsets = objects.map((value, index) => {
    const offset = content.length;
    content += `${index + 1} 0 obj\n${value}\nendobj\n`;
    return offset;
  });
  const xref = content.length;
  content += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  content += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  content += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(content,'ascii');
}

function reading(rows: readonly (readonly [string, string])[] = labels): DirectOriginalReadingResult {
  return directOriginalReadingResultSchema.parse({
    schemaVersion: 1, documentId: doc,
    pageReadings: [{ sourceSpanId: page, status: 'read',
      resultInventory: rows.map((_, index) => ({ sourceSpanId: `e_${index}`, candidateKeys: [`c_${index}`] })) }],
    sourceExcerpts: rows.map(([label, value], index) => ({
      localKey: `e_${index}`, pageSourceSpanId: page, role: 'finding', clarity: 'clear', quote: `${label}: ${value}`
    })),
    extraction: {
      schemaVersion: 1, documentId: doc, subject: { confidence:'absent', reportedName: null, evidence:[] },
      reportMetadata: null, coveredSourceSpanIds: [page],
      candidates: rows.map(([label, value], index) => ({
        localKey: `c_${index}`, originalName: label, standardNameCandidate: null,
        value: index < 2 ? { kind:'qualitative', rawText:value, category:'negative' } : { kind:'text', rawText:value },
        unitRaw:null, referenceRangeRaw:null, reportedAbnormalFlag:null, specimen:null, method:null,
        bodySite:null, clinicalDate:null, issues:[], evidence:[{sourceSpanId:`e_${index}`, quote:null}]
      }))
    }
  });
}

async function fixture(): Promise<NativePdfRowRegion> {
  const region = planNativePdfRowRegion(await proveDirectOriginalPdfPageText(originalGrid(),1));
  expect(region).toBeDefined();
  return region!;
}

function reviewedFindings(paragraphs: string[] = ['Cartilage Negative\nEye movement Negative',
  'Recorded impression No apparent abnormalities']) {
  const result = reading();
  result.extraction.candidates = [];
  result.sourceExcerpts = paragraphs.map((quote, index) => ({
    localKey: 'literal-' + index, pageSourceSpanId: page, role: 'finding', clarity: 'clear', quote
  }));
  const reviewedPage = { sourceSpanId: page, status: 'read' as const, pageRole: 'results' as const,
    resultInventory: result.sourceExcerpts.map(source => ({ sourceSpanId: source.localKey, candidateKeys: [] })) };
  result.pageReadings = [reviewedPage];
  const repair: DirectOriginalReadingRepair = {
    schemaVersion: 1, documentId: doc, originalReadingHash: 'a'.repeat(64),
    results: [{ targetId: page, action: 'replace', replacement: { nodeType: 'page', value: structuredClone(reviewedPage) } },
      ...result.sourceExcerpts.map(source => ({ targetId: source.localKey, action: 'replace' as const,
        replacement: { nodeType: 'excerpt' as const, value: structuredClone(source) } }))]
  };
  return { result, repair };
}

describe('已复核原页字句恢复定性同行候选', () => {
  it('只拆本轮明确更正的三条原字，保留原段和每行位置，日期等未读字段留空', async () => {
    const { result, repair } = reviewedFindings();
    const region = await fixture();
    const findings = reviewedNativeRowFindings(result, repair, page);
    expect(findings).toHaveLength(2);
    const verified = bindReviewedNativePdfRows(result, page, region, findings!);
    expect(verified?.reading.extraction.candidates.map(candidate => ({
      name: candidate.originalName, value: candidate.value, date: candidate.clinicalDate, mark: candidate.reportedAbnormalFlag
    }))).toEqual(labels.map(([name, rawText]) => ({ name, value: { kind: 'qualitative', rawText, category: null }, date: null, mark: null })));
    const pageReading = verified?.reading.pageReadings[0];
    expect(pageReading?.resultInventory).toHaveLength(3);
    expect(pageReading?.resultInventory?.map(item => verified?.locations.get(item.sourceSpanId)))
      .toEqual(region.rows.map(row => ({ version: 1, top: row.baseline, bottom: row.baseline, uniqueNameResultCells: true })));
    expect(verified?.reading.sourceExcerpts.slice(0, 2))
      .toEqual(result.sourceExcerpts.map(source => ({ ...source, role: 'context' })));
    expect(verified?.locations.get('literal-0')).toEqual({
      version: 1, top: region.rows[0]!.baseline, bottom: region.rows[1]!.baseline
    });
  });

  it.each([
    ['项目错字', ['Cartilages Negative\nEye movement Negative', 'Recorded impression No apparent abnormalities']],
    ['结果错字', ['Cartilage Positive\nEye movement Negative', 'Recorded impression No apparent abnormalities']],
    ['错序', ['Eye movement Negative\nCartilage Negative', 'Recorded impression No apparent abnormalities']],
    ['多空行', ['Cartilage Negative\n\nEye movement Negative', 'Recorded impression No apparent abnormalities']],
    ['空白结果', ['Cartilage\nEye movement Negative', 'Recorded impression No apparent abnormalities']],
    ['未做', ['Cartilage Not performed\nEye movement Negative', 'Recorded impression No apparent abnormalities']],
    ['跨行补字', ['Cartilage Negative\nEye movement', 'Negative\nRecorded impression No apparent abnormalities']]
  ])('%s 继续待核', async (_reason, paragraphs) => {
    const { result, repair } = reviewedFindings(paragraphs);
    const findings = reviewedNativeRowFindings(result, repair, page);
    expect(findings).toHaveLength(2);
    expect(bindReviewedNativePdfRows(result, page, await fixture(), findings!)).toBeUndefined();
  });

  it.each(['仅初读', '不清', '非 finding', '越界', '无授权页面', '有独立候选', '额外读据'])('%s 不允许补候选', (reason) => {
    const { result, repair } = reviewedFindings();
    const source = result.sourceExcerpts[0]!;
    switch (reason) {
      case '仅初读':
        repair.results[1] = { targetId: source.localKey, action: 'unchanged', replacement: null };
        break;
      case '不清': source.clarity = 'uncertain'; break;
      case '非 finding': source.role = 'heading'; break;
      case '越界': source.pageSourceSpanId = 'other-page'; break;
      case '无授权页面': repair.results.shift(); break;
      case '有独立候选': result.extraction.candidates = reading().extraction.candidates; break;
      case '额外读据': result.sourceExcerpts.push({ ...source, localKey: 'unaccounted' }); break;
    }
    expect(reviewedNativeRowFindings(result, repair, page)).toBeUndefined();
  });

  it('同名、空格、遮挡或未做选项即使模型照抄也没有唯一可见原格', async () => {
    for (const pdf of [
      originalGrid({ rows: [labels[0], labels[0], labels[2]] }),
      originalGrid({ rows: [labels[0], ['Eye movement', ''], labels[2]] }),
      originalGrid({ rows: [labels[0], ['Eye movement', 'Not performed'], labels[2]] }),
      originalGrid({ hidden: true })
    ]) {
      expect(planNativePdfRowRegion(await proveDirectOriginalPdfPageText(pdf, 1))).toBeUndefined();
    }
  });
});

function sharedReading(lines = labels.map(([item,value]) => `${item} | ${value}`)): DirectOriginalReadingResult {
  const result = reading();
  const quote = lines.join('\n');
  result.sourceExcerpts = [{ localKey:'whole-table', pageSourceSpanId:page, quote, role:'finding', clarity:'clear' }];
  result.pageReadings[0]!.resultInventory = labels.map((_,index) => ({sourceSpanId:'whole-table',candidateKeys:[`c_${index}`]}));
  for (const [index, candidate] of result.extraction.candidates.entries()) {
    const [item,value] = labels[index]!;
    candidate.evidence = [{ sourceSpanId:'whole-table', quote:`${item} | ${value}` }];
    candidate.sourceBinding = { headingEvidence:[], findingEvidence:[{sourceSpanId:'whole-table',quote:value}],
      structuredSlot:{version:1,kind:'table_cell',contextEvidence:[{sourceSpanId:'whole-table',quote}],
        rowEvidence:[{sourceSpanId:'whole-table',quote:item}],columnEvidence:[],axes:[],component:null}
    };
  }
  return result;
}

function sharedReadingWithPositions(): DirectOriginalReadingResult {
  const reading = sharedReading();
  const lines = reading.sourceExcerpts[0]!.quote.split('\n');
  for (const [index, candidate] of reading.extraction.candidates.entries()) {
    const slot = candidate.sourceBinding!.structuredSlot!;
    const rawText = labels[index]![1];
    slot.columnEvidence = [{ sourceSpanId:'whole-table',quote:rawText }];
    slot.columnPosition = { before:`${labels[index]![0]} | `,label:rawText,after:'' };
    slot.rowPosition = { before:index ? lines.slice(0,index).join('\n')+'\n' : '',row:lines[index]!,
      after:lines[index+1] ? '\n'+lines[index+1] : '' };
  }
  return reading;
}

describe('可见两列表格的原页裁图与行绑定', () => {
  it('裁紧实际原格，分别保留重复结果的原行和回执短引', async () => {
    const region = await fixture();
    expect(region.rows.map(row => [row.item.text,row.result.text])).toEqual(labels);
    expect(region.bounds).toMatchObject({ left: 32/500, top: 97/340, bottom: 166/340 });
    for (const row of region.rows) {
      expect(row.item.bounds.right).toBeLessThan(row.result.bounds.left);
      expect(region.bounds.right).toBeGreaterThan(row.result.bounds.right);
    }
    const initial = reading();
    initial.extraction.candidates[0]!.sourceBinding = {
      headingEvidence: [{ sourceSpanId: 'e_0', quote: 'Cartilage' }],
      findingEvidence: [{ sourceSpanId: 'e_0', quote: 'Negative' }],
      structuredSlot: { version:1, kind:'table_cell', contextEvidence:[{sourceSpanId:'e_0',quote:null}],
        rowEvidence:[{sourceSpanId:'e_0',quote:'Cartilage'}], columnEvidence:[], axes:[],
        component:{ kind:'qualitative', evidence:[{sourceSpanId:'e_0',quote:'Negative'}] } }
    };
    const bound = bindNativePdfRowRegion(initial, page, region)!;
    expect(bound.candidateKeys).toEqual(['c_0','c_1','c_2']);
    expect(directOriginalReadingResultSchema.safeParse(bound.reading).success).toBe(true);
    expect(bound.reading.sourceExcerpts.slice(0,3)).toEqual(initial.sourceExcerpts);
    const findings = bound.reading.extraction.candidates.map(candidate => candidate.sourceBinding!.findingEvidence[0]!.sourceSpanId);
    expect(new Set(findings).size).toBe(3);
    expect(findings.map(id=>bound.locations.get(id)?.top)).toEqual(region.rows.map(row=>row.baseline));
    expect(findings.map(id=>bound.reading.sourceExcerpts.find(e=>e.localKey===id)!.quote))
      .toEqual(labels.map(row=>row.join('\t')));
  });

  it('已印检出和反应性可建立无表头结果列', async () => {
    const rows = [['Antigen screen','Reactive'], ['Filter culture','Not detected'], ['Serum control','Negative']] as const;
    const proof = await proveDirectOriginalPdfPageText(originalGrid({rows}),1);
    const region = planNativePdfRowRegion(proof)!;
    expect(region.rows.map(row => row.result.text)).toEqual(rows.map(row => row[1]));
    const result = reading(rows);
    result.extraction.candidates[0]!.value = {kind:'qualitative',rawText:'Reactive',category:'positive'};
    expect(bindNativePdfRowRegion(result,page,region)?.candidateKeys).toEqual(['c_0','c_1','c_2']);
  });

  it('明确项目与结果列头允许数字，比较符仍须逐字一致', async () => {
    const rows = [['Calcium','<2.50'], ['Creatinine','3.2']] as const;
    const proof = await proveDirectOriginalPdfPageText(originalGrid({rows:[['Test','Result'],...rows]}),1);
    const region = planNativePdfRowRegion(proof)!;
    expect(region.resultHeader).toBe('Result');
    const result = reading(rows);
    result.extraction.candidates[0]!.value = {kind:'numeric',rawText:'<2.50',decimal:'2.50',comparator:'lt'};
    result.extraction.candidates[1]!.value = {kind:'numeric',rawText:'3.2',decimal:'3.2',comparator:'eq'};
    expect(bindNativePdfRowRegion(result,page,region)?.candidateKeys).toEqual(['c_0','c_1']);
    result.extraction.candidates[0]!.value.comparator = 'eq';
    expect(bindNativePdfRowRegion(result,page,region)?.candidateKeys).toEqual(['c_1']);
  });

  it('完整连续引文按每条候选的逐字整行证据拆分，重复值引用只在该行定位', async () => {
    const initial = sharedReading();
    const region = await fixture();
    const bound = bindNativePdfRowRegion(initial,page,region)!;
    expect(bound.candidateKeys).toEqual(['c_0','c_1','c_2']);
    expect(bound.reading.sourceExcerpts[0]).toEqual({...initial.sourceExcerpts[0],role:'context'});
    expect(bound.locations.get('whole-table')).toMatchObject({top:region.rows[0]!.baseline,bottom:region.rows[2]!.baseline});
    const entries = bound.reading.pageReadings[0]!.resultInventory!;
    expect(new Set(entries.map(entry => entry.sourceSpanId)).size).toBe(3);
    for (const [index, candidate] of bound.reading.extraction.candidates.entries()) {
      const ref = {sourceSpanId:entries[index]!.sourceSpanId,quote:null};
      expect(candidate.evidence).toEqual([ref]);
      expect(candidate.sourceBinding?.findingEvidence).toEqual([ref]);
      expect(bound.reading.sourceExcerpts.find(source => source.localKey===ref.sourceSpanId)?.quote).toBe(labels[index]!.join('\t'));
    }
    expect(directOriginalReadingResultSchema.safeParse(bound.reading).success).toBe(true);
  });

  it('同行结果格和真实邻行坐标可消除重复角色，保留正确原结果', async () => {
    const input = sharedReadingWithPositions();
    expect(bindNativePdfRowRegion(input,page,await fixture())?.candidateKeys).toEqual(['c_0','c_1','c_2']);
  });

  it.each([
    ['邻行坐标跳过中间行', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.sourceBinding!.structuredSlot!.rowPosition!.after = '\nRecorded impression | No apparent abnormalities';
    }],
    ['同值列坐标属于另一行', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.sourceBinding!.structuredSlot!.columnPosition!.before = 'Eye movement | ';
    }],
    ['把完整行当成一个结果格', (result: DirectOriginalReadingResult) => {
      const slot = result.extraction.candidates[0]!.sourceBinding!.structuredSlot!;
      slot.columnEvidence[0]!.quote = 'Cartilage | Negative';
      slot.columnPosition = {before:'',label:'Cartilage | Negative',after:''};
    }]
  ] as const)('共享引文%s时保留该候选待核', async (_label, modify) => {
    const input = sharedReadingWithPositions();
    modify(input);
    expect(bindNativePdfRowRegion(input,page,await fixture())?.candidateKeys).toEqual(['c_1','c_2']);
  });

  it.each([
    ['顺序反了',['Eye movement | Negative','Cartilage | Negative','Recorded impression | No apparent abnormalities']],
    ['行数不足',['Cartilage | Negative','Eye movement | Negative']],
    ['原表行和其它表拼接',['Cartilage | Negative','Special survey | Negative','Recorded impression | No apparent abnormalities']],
    ['无明确分隔符',['CartilageNegative','Eye movementNegative','Recorded impressionNo apparent abnormalities']]
  ] as const)('共享引文%s时保留全部待核', async (_label, lines) => {
    expect(bindNativePdfRowRegion(sharedReading([...lines]),page,await fixture())).toBeUndefined();
  });

  it.each([
    ['完整引文串到另一行', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.evidence[0]!.quote = 'Eye movement | Negative';
    }],
    ['只有重复的结果引文', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.evidence[0]!.quote = 'Negative';
    }],
    ['结构化行锚指向另一行', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.sourceBinding!.structuredSlot!.rowEvidence[0]!.quote = 'Eye movement';
    }],
    ['把单行当完整表框', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.sourceBinding!.structuredSlot!.contextEvidence[0]!.quote = 'Cartilage | Negative';
    }],
    ['来源标成重复来源', (result: DirectOriginalReadingResult) => {
      result.extraction.candidates[0]!.sourceBinding!.findingEvidence[0]!.sourceRole = 'duplicate_source';
    }]
  ] as const)('共享引文%s时只保全独立证明的两行', async (_label, modify) => {
    const input = sharedReading();
    modify(input);
    const bound = bindNativePdfRowRegion(input,page,await fixture())!;
    expect(bound.candidateKeys).toEqual(['c_1','c_2']);
    expect(bound.reading.extraction.candidates[0]).toBe(input.extraction.candidates[0]);
  });

  it.each([
    ['第三个有字格', { thirdCell:true }],
    ['结果移到相邻列', { shiftLast:true }],
    ['缺少项目和结果间的栏线', { missingRule:true }],
    ['参考值表', { rows:[['Item','Reference'],['Cartilage','Negative'],['Recorded impression','No apparent abnormalities']] }],
    ['编号与说明', { rows:[['Code','701'],['Printed date','2024-03-05'],['Instructions','Complete before filing']] }],
    ['只有孤立的无', { rows:[['Contrasts','No'],['Controls','No'],['Extra fields','No']] }],
    ['用药史和既往史', { rows:[['Medication history','No'],['Prior history','No'],['Recorded impression','No apparent abnormalities']] }],
    ['待选选项', { rows:[['Choice A','Yes / No'],['Choice B','Negative'],['Choice C','No apparent abnormalities']] }],
    ['标题重名', { rows:[['Cartilage','Negative'],['Cartilage','Negative'],['Recorded impression','No apparent abnormalities']] }],
    ['页外同名', { after:textAt('Cartilage',41,75) }],
    ['白色遮罩', { after:'1 g 171 202 105 12 re f' }],
    ['隐藏字层', { hidden:true }],
    ['含嵌图的原件', { withImage:true }],
    ['矢量标注', { after:'0 g 120 80 m 125 70 132 67 138 62 c S' }]
  ] as const)('%s 不生成候选裁图', async (_name, options) => {
    const proof = await proveDirectOriginalPdfPageText(originalGrid(options),1);
    expect(planNativePdfRowRegion(proof)).toBeUndefined();
  });

  it.each([
    ['另一行同值的完整摘录', (value: DirectOriginalReadingResult) => {
      value.sourceExcerpts[0]!.quote = 'Eye movement: Negative';
    }],
    ['另一个相同结果的窄引用', (value: DirectOriginalReadingResult) => {
      value.extraction.candidates[0]!.evidence.push({sourceSpanId:'e_1',quote:'Negative'});
    }],
    ['单独结果没有本行原引', (value: DirectOriginalReadingResult) => {
      value.sourceExcerpts[0]!.quote = 'Negative';
    }],
    ['模型替换原测值', (value: DirectOriginalReadingResult) => {
      value.extraction.candidates[0]!.value = {kind:'qualitative',rawText:'Positive',category:null};
    }],
    ['假定了定性相反含义', (value: DirectOriginalReadingResult) => {
      value.extraction.candidates[0]!.value = {kind:'qualitative',rawText:'Negative',category:'positive'};
    }],
    ['模型添加参考或时间', (value: DirectOriginalReadingResult) => {
      value.extraction.candidates[0]!.referenceRangeRaw = 'Negative';
      value.extraction.candidates[0]!.clinicalDate = '2024-01-20';
    }],
    ['两模型候选抢同一行', (value: DirectOriginalReadingResult) => {
      value.extraction.candidates.push({...value.extraction.candidates[0]!,localKey:'duplicate'});
    }],
    ['摘录不清晰或候选未由此行盘点', (value: DirectOriginalReadingResult) => {
      value.sourceExcerpts[0]!.clarity = 'uncertain';
      value.pageReadings[0]!.resultInventory![0]!.candidateKeys = [];
    }]
  ] as const)('%s 只保留其它两条原行', async (_name, modify) => {
    const initial = reading();
    modify(initial);
    const result = bindNativePdfRowRegion(initial, page, await fixture())!;
    expect(result.candidateKeys).toEqual(['c_1','c_2']);
    expect(result.reading.extraction.candidates[0]).toBe(initial.extraction.candidates[0]);
  });

  it('新读回仍不可读、引用其他物理页或缺候选时保持待核', async () => {
    const region = await fixture();
    const initial = reading();
    expect(bindNativePdfRowRegion(initial, 'another-page', region)).toBeUndefined();
    initial.pageReadings[0]!.status = 'unreadable';
    expect(bindNativePdfRowRegion(initial, page, region)).toBeUndefined();
    initial.pageReadings[0]!.status = 'read';
    initial.extraction.candidates = [];
    expect(bindNativePdfRowRegion(initial, page, region)).toBeUndefined();
  });
});
