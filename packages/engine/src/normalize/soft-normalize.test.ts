import { describe, expect, it } from 'vitest';
import { inferSpecimenGroup, stripRedundantTrailingUnit } from '@contracts';
import { conceptDictionary } from './concept-dictionary.js';
import type { ExtractedLabResult } from '../contracts.js';
import {
  buildNormalizedLabTrends,
  normalizeMechanicalConceptKey,
  softNormalizeClinicalFinding,
  softNormalizeLabResult,
  TOP_12_UNIT_CONVERSIONS
} from './soft-normalize.js';

function makeLab(overrides: Partial<ExtractedLabResult>): ExtractedLabResult {
  return {
    rawName: '空腹血糖',
    valueText: '5.5',
    numericValue: 5.5,
    comparator: 'eq',
    unit: 'mmol/L',
    refLow: 3.9,
    refHigh: 6.1,
    refText: '3.9-6.1',
    abnormalFlag: 'normal',
    examDate: '2026-03-18',
    specimen: '血清',
    method: null,
    pageNumber: 1,
    regionHint: null,
    needsAttention: false,
    attentionReason: null,
    ...overrides
  };
}

describe('软标准化、单位换算对齐、参考区间同步与同日去重边界', () => {
  it('换算表全部 conceptIds 100% 真实存在于 conceptDictionary 中', () => {
    const validIds = new Set(conceptDictionary.map((c) => c.id));
    for (const rule of TOP_12_UNIT_CONVERSIONS) {
      for (const id of rule.conceptIds) {
        expect(validIds.has(id)).toBe(true);
      }
    }
  });

  it('精确换算英文缩写指标(FPG/TC/25(OH)D)并同步换算 refLow/refHigh 与保留比较符，同时区分 BUN 与 Urea 系数', () => {
    const fpg = softNormalizeLabResult('doc-1', makeLab({
      rawName: 'FPG',
      valueText: '<108',
      numericValue: 108,
      comparator: 'lt',
      unit: 'mg/dL',
      refLow: 70,
      refHigh: 110,
      refText: '70-110'
    }));
    expect(fpg.canonicalCode).toBe('metabolic-fasting-glucose');
    expect(fpg.convertedFromUnit).toBe('mg/dl');
    expect(fpg.normalizedUnit).toBe('mmol/l');
    expect(fpg.normalizedValue).toBeCloseTo(5.99, 1);
    expect(fpg.normalizedRefLow).toBeCloseTo(3.88, 1);
    expect(fpg.normalizedRefHigh).toBeCloseTo(6.1, 1);

    const trends = buildNormalizedLabTrends([fpg]);
    expect(trends[0]!.points[0]!.valueText).toMatch(/^<5\.99/);

    // 尿素 vs 尿素氮 2.14倍差异校验
    const bun = softNormalizeLabResult('doc-2', makeLab({
      rawName: '尿素氮',
      valueText: '14',
      numericValue: 14,
      unit: 'mg/dL',
      refLow: 7,
      refHigh: 20
    }));
    const urea = softNormalizeLabResult('doc-3', makeLab({
      rawName: '尿素',
      valueText: '30',
      numericValue: 30,
      unit: 'mg/dL',
      refLow: 15,
      refHigh: 45
    }));
    expect(bun.normalizedValue).toBeCloseTo(5.0, 1);
    expect(urea.normalizedValue).toBeCloseTo(5.0, 1);

    // 英文 Blood Urea Nitrogen 必须走尿素氮 0.357 倍率而非尿素 0.1665 倍率
    const englishBun = softNormalizeLabResult('doc-bun-en', makeLab({
      rawName: 'Blood Urea Nitrogen',
      valueText: '20',
      numericValue: 20,
      unit: 'mg/dL'
    }));
    const englishUrea = softNormalizeLabResult('doc-urea-en', makeLab({
      rawName: 'Urea',
      valueText: '20',
      numericValue: 20,
      unit: 'mg/dL'
    }));
    expect(englishBun.normalizedValue).toBeCloseTo(7.14, 2);
    expect(englishUrea.normalizedValue).toBeCloseTo(3.33, 2);

    // 单位换算时保留严格小于('<')上限语义，不得退化成 '<='
    const strictUpperGlucose = softNormalizeLabResult('doc-strict-lt', makeLab({
      rawName: '空腹血糖',
      valueText: '90',
      numericValue: 90,
      unit: 'mg/dL',
      refLow: null,
      refHigh: 90,
      refText: '<90'
    }));
    expect(strictUpperGlucose.normalizedRefText).toMatch(/^<\d/);

    // 罕见项不丢弃，且不触发 Creatine 误命中肌酐
    const creatine = softNormalizeLabResult('doc-4', makeLab({
      rawName: 'Creatine',
      valueText: '10',
      numericValue: 10,
      unit: 'mg/dL'
    }));
    expect(creatine.convertedFromUnit).toBeNull();
  });

  it('采用词典权威器官归属（总胆固醇不入肝胆、ACR入肾脏）且严格隔离尿液标本与同文档复测', () => {
    const tc = softNormalizeLabResult('doc-tc', makeLab({
      rawName: 'TC',
      valueText: '200',
      numericValue: 200,
      unit: 'mg/dL'
    }));
    expect(tc.systemIds).toEqual(['cardiovascular']);
    expect(tc.convertedFromUnit).toBe('mg/dl');

    const acr = softNormalizeLabResult('doc-acr', makeLab({
      rawName: '尿白蛋白/肌酐比值',
      valueText: '12',
      numericValue: 12,
      unit: 'mg/g',
      specimen: '尿液'
    }));
    expect(acr.systemIds[0]).toBe('renal_urinary');

    // 尿液肌酐绝不能和血清肌酐混进一条线
    const serumCr = softNormalizeLabResult('doc-s', makeLab({
      rawName: '肌酐',
      valueText: '80',
      numericValue: 80,
      unit: 'umol/L',
      specimen: '血清'
    }));
    const urineCr = softNormalizeLabResult('doc-u', makeLab({
      rawName: '肌酐',
      valueText: '8000',
      numericValue: 8000,
      unit: 'umol/L',
      specimen: '尿液'
    }));
    expect(urineCr.canonicalCode).toBeNull();
    const enUrineCr = softNormalizeLabResult('doc-u-en', makeLab({
      rawName: 'Creatinine',
      valueText: '120',
      numericValue: 120,
      unit: 'mg/dL',
      specimen: '24h Urine'
    }));
    expect(enUrineCr.convertedFromUnit).toBeNull();
    const crTrends = buildNormalizedLabTrends([serumCr, urineCr, enUrineCr]);
    expect(crTrends.filter((t) => t.points.some((p) => p.sourceDocIds.includes('doc-s')))).toHaveLength(1);
    expect(crTrends.every((t) => !(t.points.some((p) => p.sourceDocIds.includes('doc-s')) && t.points.some((p) => p.sourceDocIds.includes('doc-u-en'))))).toBe(true);
  });

  it('同日跨文档一致项折叠并升级清晰标志，但同文档复测或方向冲突保留独立点', () => {
    const items = [
      softNormalizeLabResult('doc-pdf', makeLab({
        rawName: 'LDL-C',
        valueText: '4.2',
        numericValue: 4.2,
        unit: 'mmol/L',
        abnormalFlag: 'unknown',
        needsAttention: true,
        examDate: '2026-03-18'
      })),
      softNormalizeLabResult('doc-shot', makeLab({
        rawName: '低密度脂蛋白胆固醇',
        valueText: '4.20',
        numericValue: 4.2,
        unit: 'mmol/L',
        abnormalFlag: 'high',
        needsAttention: false,
        examDate: '2026-03-18'
      })),
      // 同文档同日复测不折叠
      softNormalizeLabResult('doc-shot', makeLab({
        rawName: '低密度脂蛋白胆固醇',
        valueText: '4.21',
        numericValue: 4.21,
        unit: 'mmol/L',
        abnormalFlag: 'high',
        examDate: '2026-03-18'
      }))
    ];

    const trends = buildNormalizedLabTrends(items);
    expect(trends).toHaveLength(1);
    expect(trends[0]!.points).toHaveLength(2);
    expect(trends[0]!.points[0]!.sourceDocIds).toEqual(['doc-pdf', 'doc-shot']);
    expect(trends[0]!.points[0]!.abnormalFlag).toBe('high');
    expect(trends[0]!.points[0]!.needsAttention).toBe(false);
  });

  it('胃镜与肠镜结论含“未见胆汁反流”“结肠肝曲”时仍准确归属消化系统而非肝胆系统', () => {
    const gastro = softNormalizeClinicalFinding('doc-gi-1', {
      kind: 'imaging',
      title: '无痛电子胃镜检查',
      department: '消化内镜中心',
      bodyPart: '胃',
      examDate: '2026-07-02',
      startPage: 1,
      endPage: 1,
      findings: '胃体见微小息肉已冷切除，胃窦粘膜充血伴糜烂，幽门未见胆汁反流',
      impression: '1. 慢性浅表性胃炎伴糜烂 2. 胃息肉（已切除）',
      recommendations: '定期复查',
      keyMetrics: {},
      severityHint: 'attention',
      needsAttention: false,
      attentionReason: null
    });
    expect(gastro.systemIds[0]).toBe('digestive');
    expect(gastro.systemIds).not.toContain('hepatobiliary');

    const colon = softNormalizeClinicalFinding('doc-gi-2', {
      kind: 'imaging',
      title: '无痛肠镜检查',
      department: '消化内镜中心',
      bodyPart: '结肠及回肠末端',
      examDate: '2026-07-02',
      startPage: 1,
      endPage: 1,
      findings: '盲肠、结肠肝曲、横结肠、直肠粘膜光滑未见肿物',
      impression: '所见结肠、直肠粘膜未见明显异常',
      recommendations: null,
      keyMetrics: {},
      severityHint: 'normal',
      needsAttention: false,
      attentionReason: null
    });
    expect(colon.systemIds[0]).toBe('digestive');
    expect(colon.systemIds).not.toContain('hepatobiliary');

    const pathology = softNormalizeClinicalFinding('doc-gi-3', {
      kind: 'pathology',
      title: '常规病理',
      department: '消化内镜室',
      bodyPart: '胃窦',
      examDate: '2026-07-07',
      startPage: 1,
      endPage: 1,
      findings: '胃窦粘膜活检组织一粒',
      impression: '轻度慢性胃炎，活动性（1+）',
      recommendations: null,
      keyMetrics: {},
      severityHint: 'attention',
      needsAttention: false,
      attentionReason: null
    });
    expect(pathology.systemIds[0]).toBe('digestive');
  });

  it('带括号缩写后缀的检验名（如血清促甲状腺激素(TSH)、谷丙转氨酶(ALT)）精准合并同一趋势序列且不误合餐后血糖', () => {
    const tshPlain = softNormalizeLabResult('doc-tsh-1', makeLab({
      rawName: '促甲状腺激素',
      valueText: '6.87',
      numericValue: 6.87,
      unit: 'mIU/L',
      refLow: 0.27,
      refHigh: 4.2,
      abnormalFlag: 'high',
      examDate: '2022-06-11'
    }));
    const tshBracket = softNormalizeLabResult('doc-tsh-2', makeLab({
      rawName: '血清促甲状腺激素(TSH)',
      valueText: '4.458',
      numericValue: 4.458,
      unit: 'mIU/L',
      refLow: 0.27,
      refHigh: 4.2,
      abnormalFlag: 'high',
      examDate: '2026-10-15'
    }));
    expect(tshPlain.canonicalCode).toBe('thyroid-tsh');
    expect(tshBracket.canonicalCode).toBe('thyroid-tsh');
    const tshTrends = buildNormalizedLabTrends([tshPlain, tshBracket]);
    expect(tshTrends).toHaveLength(1);
    expect(tshTrends[0]!.points).toHaveLength(2);

    const altPlain = softNormalizeLabResult('doc-alt-1', makeLab({
      rawName: '丙氨酸氨基转移酶',
      valueText: '25',
      numericValue: 25,
      unit: 'U/L',
      examDate: '2026-10-15'
    }));
    const altBracket = softNormalizeLabResult('doc-alt-2', makeLab({
      rawName: '谷丙转氨酶(ALT)',
      valueText: '97.3',
      numericValue: 97.3,
      unit: 'U/L',
      abnormalFlag: 'high',
      examDate: '2025-12-24'
    }));
    const altTrends = buildNormalizedLabTrends([altPlain, altBracket]);
    expect(altTrends).toHaveLength(1);
    expect(altTrends[0]!.canonicalCode).toBe('liver-alt');
    expect(altTrends[0]!.points).toHaveLength(2);

    // 餐后2小时括号不得被误剥离为普通血糖
    const ppg = softNormalizeLabResult('doc-glu', makeLab({
      rawName: '葡萄糖(餐后2小时)',
      valueText: '6.8',
      numericValue: 6.8,
      unit: 'mmol/L'
    }));
    expect(ppg.canonicalCode).not.toBe('metabolic-fasting-glucose');
  });

  it('修复单位符号变体、方括号别名、超敏CRP归属、分泌物隔离与同文档跨页摘要去重', () => {
    // 1. m^2 与 10~9/L OCR 变体统一 + BMI/方括号/APOE/胃泌素17（不混入总胃泌素）
    const bmiFormula = softNormalizeLabResult('doc-a', makeLab({
      rawName: 'BMI(体重/身高的平方)',
      valueText: '24.16',
      numericValue: 24.16,
      unit: 'kg/m^2',
      specimen: null
    }));
    expect(bmiFormula.canonicalCode).toBe('vital-bmi');
    expect(bmiFormula.normalizedUnit).toBe('kg/m2');

    const wbcBracket = softNormalizeLabResult('doc-a', makeLab({
      rawName: '白细胞计数[WBC]',
      valueText: '5.10',
      numericValue: 5.1,
      unit: '10~9/L',
      specimen: '全血'
    }));
    expect(wbcBracket.canonicalCode).toBe('cbc-wbc');
    expect(wbcBracket.normalizedUnit).toBe('10^9/l');

    const hsCrp = softNormalizeLabResult('doc-a', makeLab({
      rawName: 'C反应蛋白(超敏)',
      valueText: '2.02mg/L',
      numericValue: 2.02,
      unit: 'mg/L',
      specimen: '血清'
    }));
    expect(hsCrp.canonicalCode).toBe('inflam-hs-crp');

    const g17 = softNormalizeLabResult('doc-a', makeLab({
      rawName: '胃泌素 17 测定',
      valueText: '9.82',
      numericValue: 9.82,
      unit: 'pmol/L',
      specimen: null
    }));
    const gTotal = softNormalizeLabResult('doc-a', makeLab({
      rawName: '胃泌素测定',
      valueText: '22.60',
      numericValue: 22.6,
      unit: 'pg/ml',
      specimen: '血液'
    }));
    expect(g17.canonicalCode).toBe('digestive-g17');
    expect(gTotal.canonicalCode).toBeNull();

    // 2. 分泌物白细胞 (个/HP) 绝不误归血常规 cbc-wbc 或血液免疫系统
    expect(inferSpecimenGroup(null, '白带清洁度')).toBe('secretion');
    const swabWbc = softNormalizeLabResult('doc-swab', makeLab({
      rawName: '白细胞',
      valueText: '> 30 个/HP',
      numericValue: 30,
      comparator: 'gt',
      unit: '个/HP',
      specimen: null
    }));
    const dischargeWbc = softNormalizeLabResult('doc-swab', makeLab({
      rawName: '镜检白细胞',
      valueText: '>30',
      numericValue: 30,
      comparator: 'gt',
      unit: '/HP',
      specimen: '白带'
    }));
    expect(swabWbc.canonicalCode).toBeNull();
    expect(dischargeWbc.canonicalCode).toBeNull();
    expect(dischargeWbc.systemIds[0]).toBe('reproductive');
    expect(dischargeWbc.systemIds).not.toContain('hematology_immune');

    // 3. 机械空白归一：未进词典项目按零猜测机械清洗聚合
    expect(normalizeMechanicalConceptKey('OD<右眼> 球镜')).toBe(normalizeMechanicalConceptKey('OD<右眼>球镜'));

    // 4. 剥离 valueText 尾部重复单位并做同文档跨页同日 + 检查日/报告日去重
    expect(stripRedundantTrailingUnit('430umol/L', 'umol/l')).toBe('430');
    expect(stripRedundantTrailingUnit('72bpm', '次/分')).toBe('72');
    expect(stripRedundantTrailingUnit('5.15x10^12/L', '10^12/l')).toBe('5.15');
    expect(stripRedundantTrailingUnit('4.1?', 'mmol/l')).toBe('4.1?');
    expect(stripRedundantTrailingUnit('122/76', 'mmhg')).toBe('122/76');

    const apoeDetail = {
      ...softNormalizeLabResult('doc-checkup-1', makeLab({
        rawName: '载脂蛋白 E',
        valueText: '5.7',
        numericValue: 5.7,
        unit: 'mg/dL',
        refLow: 3,
        refHigh: 5,
        refText: '3-5',
        abnormalFlag: 'high',
        examDate: '2026-01-26',
        specimen: null,
        sourceRole: 'detail',
        pageNumber: 27
      })),
      id: 'lab-detail-27',
      docExamDate: '2026-02-03',
      docReportDate: '2026-02-03'
    };
    const apoeIntro = {
      ...softNormalizeLabResult('doc-checkup-1', makeLab({
        rawName: '血清载脂蛋白 E',
        valueText: '5.7',
        numericValue: 5.7,
        unit: 'mg/dL',
        refLow: 3,
        refHigh: 5,
        refText: '3-5',
        abnormalFlag: 'high',
        examDate: '2026-01-26',
        specimen: null,
        pageNumber: 6
      })),
      id: 'lab-intro-6',
      docExamDate: '2026-02-03',
      docReportDate: '2026-02-03'
    };
    const apoeSummary = {
      ...softNormalizeLabResult('doc-checkup-1', makeLab({
        rawName: '载脂蛋白E',
        valueText: '5.7',
        numericValue: 5.7,
        unit: 'mg/dL',
        refLow: null,
        refHigh: null,
        refText: null,
        abnormalFlag: 'high',
        examDate: '2026-02-03',
        specimen: null,
        sourceRole: 'summary',
        pageNumber: 4
      })),
      id: 'lab-summary-4',
      docExamDate: '2026-02-03',
      docReportDate: '2026-02-03'
    };
    const apoeTrends = buildNormalizedLabTrends([apoeSummary, apoeIntro, apoeDetail]);
    expect(apoeTrends).toHaveLength(1);
    expect(apoeTrends[0]!.points).toHaveLength(1);
    expect(apoeTrends[0]!.points[0]!.date).toBe('2026-01-26');
    expect(apoeTrends[0]!.points[0]!.sourceLabIds?.[0]).toBe('lab-detail-27');
  });
});
