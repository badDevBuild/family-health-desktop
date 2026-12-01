import { describe, expect, it } from 'vitest';
import type { AccountState, ObservationCandidate, SourceManifest } from '@contracts';
import {
  canTransitionJob,
  determineInvalidation,
  evaluateObservationCandidate,
  healthAccountFingerprint,
  stableHash,
  validateCoverage
} from './index.js';

const manifest: SourceManifest = {
  id: 'manifest-1',
  sourceObjectId: 'source-1',
  sha256: 'a'.repeat(64),
  mediaType: 'application/pdf',
  originalDisplayName: '纯虚构报告.pdf',
  totalUnits: 2,
  coveredUnitIndexes: [0, 1],
  spans: [
    { id: 'span-1', documentId: 'doc-1', spanKind: 'page', page: 1, blockId: null, lineStart: null, lineEnd: null, quote: '2026-09-12 LDL 4.2 mmol/L', readability: 'clear' },
    { id: 'span-2', documentId: 'doc-1', spanKind: 'page', page: 2, blockId: null, lineStart: null, lineEnd: null, quote: null, readability: 'clear' }
  ],
  normalizerVersion: '1',
  conversionWarnings: [],
  createdAt: '2026-09-17T08:00:00+00:00'
};

const candidate: ObservationCandidate = {
  localKey: 'ldl',
  originalName: '低密度脂蛋白胆固醇',
  standardNameCandidate: 'LDL-C',
  value: { kind: 'numeric', rawText: '4.2', decimal: '4.2', comparator: 'eq' },
  unitRaw: 'mmol/L',
  referenceRangeRaw: '0-3.4',
  reportedAbnormalFlag: '↑',
  specimen: '血清',
  method: null,
  bodySite: null,
  clinicalDate: '2026-09-12',
  evidence: [{ sourceSpanId: 'span-1', quote: '2026-09-12 LDL 4.2 mmol/L' }],
  issues: []
};

describe('自动接纳规则', () => {
  it('stableHash 对 undefined 返回稳定 64 位哈希且不抛原生异常', () => {
    expect(stableHash(undefined)).toMatch(/^[a-f0-9]{64}$/);
    expect(stableHash(undefined)).toBe(stableHash(undefined));
  });

  it('拒绝不存在的证据引用', () => {
    const bad = { ...candidate, evidence: [{ sourceSpanId: 'made-up', quote: null }] };
    expect(evaluateObservationCandidate(bad, manifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['evidence_mismatch'] });
  });

  it('覆盖完整且引用有效时可接纳', () => {
    expect(evaluateObservationCandidate(candidate, manifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'accept', warnings: [] });
  });

  it('空值未知候选只算未解决来源，不能接纳为健康事实', () => {
    const unknown: ObservationCandidate = {
      ...candidate,
      originalName: '模糊来源单元',
      value: { kind: 'unknown', rawText: null, reason: '文字或图像无法辨认' },
      evidence: [{ sourceSpanId: 'span-2', quote: null }],
      issues: [{ code: 'SOURCE_CONTENT_MISSING', message: '合成来源无结果' }]
    };
    expect(evaluateObservationCandidate(unknown, manifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['value_unknown'] });
  });

  it.each([
    { kind: 'numeric' as const, rawText: '4.2', decimal: '4.2', comparator: 'eq' as const },
    { kind: 'text' as const, rawText: '检查正常' },
    { kind: 'qualitative' as const, rawText: '阴性', category: 'negative' }
  ])('纯图没有独立证据时不直接接纳 $kind 候选或它自报的错误日期', (value) => {
    const imageManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, spanKind: 'image', quote: null, readability: 'partial' }]
    };
    const imageCandidate: ObservationCandidate = {
      ...candidate, value, clinicalDate: '2023-02-02',
      evidence: [{ sourceSpanId: 'span-1', quote: '2023-02-02 LDL 4.2 检查正常 阴性' }]
    };
    expect(evaluateObservationCandidate(imageCandidate, imageManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['image_evidence_unverified'] });
  });

  it('可信本机 OCR 的图片引用仍核对日期，不能把模型错误年份写入', () => {
    const quote = '检查日期 2026/7/2 LDL 4.2 mmol/L';
    const imageManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, spanKind: 'image', quote, readability: 'clear' }]
    };
    const imageCandidate: ObservationCandidate = {
      ...candidate, clinicalDate: '2023-02-02', evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(imageCandidate, imageManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['clinical_date_not_in_evidence'] });
    expect(evaluateObservationCandidate({ ...imageCandidate, clinicalDate: '2026-07-02' }, imageManifest,
      { personConsistent: true, overwritesUserLockedValue: false })).toEqual({ decision: 'accept', warnings: [] });
  });

  it('数值必须和对应指标出现在同一证据行，不能借用邻项数字', () => {
    const rowManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{
        ...manifest.spans[0]!,
        quote: '低密度脂蛋白 4.2 mmol/L；甘油三酯 1.3 mmol/L'
      }]
    };
    const misplaced: ObservationCandidate = {
      ...candidate,
      originalName: '甘油三酯',
      standardNameCandidate: 'TG',
      referenceRangeRaw: null,
      clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote: '低密度脂蛋白 4.2 mmol/L；甘油三酯 1.3 mmol/L' }]
    };
    expect(evaluateObservationCandidate(misplaced, rowManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['numeric_value_not_in_evidence'] });
  });

  it('年度对比行中的相邻数值保持分隔，不会把 91 和 94 误拼为 9194', () => {
    const comparisonManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote: '体 重 91 94 ▲ --- kg' }]
    };
    const currentWeight: ObservationCandidate = {
      ...candidate,
      localKey: 'weight-current',
      originalName: '体重',
      standardNameCandidate: '体重',
      value: { kind: 'numeric', rawText: '94', decimal: '94', comparator: 'eq' },
      unitRaw: 'kg',
      referenceRangeRaw: '---',
      reportedAbnormalFlag: null,
      clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote: '体 重 91 94 ▲ --- kg' }]
    };
    expect(evaluateObservationCandidate(currentWeight, comparisonManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'accept', warnings: [] });
  });

  it('同一超声部位连续尺寸可共享前缀，但不会串用另一尺寸的数值', () => {
    const quote = '检查日期：2024-10-25 甲状腺左侧叶前后径：15.7mm，左右径：14.8mm；甲状腺右侧叶前后径：19.4mm，左右径：16.9mm';
    const ultrasoundManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const leftTransverse: ObservationCandidate = {
      ...candidate,
      localKey: 'thyroid-left-transverse',
      originalName: '甲状腺左侧叶左右径',
      standardNameCandidate: '甲状腺左叶左右径',
      value: { kind: 'numeric', rawText: '14.8mm', decimal: '14.8', comparator: 'eq' },
      unitRaw: 'mm',
      referenceRangeRaw: null,
      reportedAbnormalFlag: null,
      specimen: null,
      method: '甲状腺彩超',
      bodySite: '甲状腺左侧叶',
      clinicalDate: '2024-10-25',
      evidence: [{ sourceSpanId: 'span-1', quote }],
      issues: []
    };
    expect(evaluateObservationCandidate(leftTransverse, ultrasoundManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'accept_with_warnings', warnings: ['reference_range_not_provided'] });
    expect(evaluateObservationCandidate({
      ...leftTransverse,
      value: { kind: 'numeric', rawText: '16.9mm', decimal: '16.9', comparator: 'eq' }
    }, ultrasoundManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['numeric_value_not_in_evidence'] });
  });

  it('明确单位和比较符必须属于当前指标证据', () => {
    const pressureManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote: '收缩压 > 18 kPa' }]
    };
    const pressure: ObservationCandidate = {
      ...candidate,
      originalName: '收缩压',
      standardNameCandidate: '收缩压',
      value: { kind: 'numeric', rawText: '>18', decimal: '18', comparator: 'gt' },
      unitRaw: 'mmHg',
      referenceRangeRaw: null,
      clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote: '收缩压 > 18 kPa' }]
    };
    expect(evaluateObservationCandidate(pressure, pressureManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['unit_not_bound_to_measurement'] });
  });

  it('不把参考范围下限当成检验结果', () => {
    const quote = '葡萄糖 5.2 mmol/L，参考范围 3.9–6.1 mmol/L';
    const glucoseManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const glucose: ObservationCandidate = {
      ...candidate,
      localKey: 'glucose', originalName: '葡萄糖', standardNameCandidate: '空腹血糖',
      value: { kind: 'numeric', rawText: '3.9', decimal: '3.9', comparator: 'eq' },
      unitRaw: 'mmol/L', referenceRangeRaw: '3.9–6.1 mmol/L', clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(glucose, glucoseManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['numeric_value_not_in_evidence'] });
  });

  it('比较符必须和原文一致，不把小于值改成等于值', () => {
    const quote = '肌钙蛋白 <0.01 ng/mL';
    const troponinManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const troponin: ObservationCandidate = {
      ...candidate,
      localKey: 'troponin', originalName: '肌钙蛋白', standardNameCandidate: 'cTnI',
      value: { kind: 'numeric', rawText: '0.01', decimal: '0.01', comparator: 'eq' },
      unitRaw: 'ng/mL', referenceRangeRaw: null, clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(troponin, troponinManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['numeric_comparator_not_in_evidence'] });
    expect(evaluateObservationCandidate({
      ...troponin,
      value: { kind: 'numeric', rawText: '<0.01', decimal: '0.01', comparator: 'lt' }
    }, troponinManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'accept_with_warnings', warnings: ['reference_range_not_provided'] });
  });

  it.each([
    { raw: '<2.00E＋02', decimal: '200', comparator: 'lt' as const },
    { raw: '≥1.25e+3', decimal: '1250', comparator: 'gte' as const },
    { raw: '2.50E-03', decimal: '0.0025', comparator: 'eq' as const },
    { raw: '2.50 E - 03', decimal: '0.0025', comparator: 'eq' as const }
  ])('完整读取科学计数法 $raw，保留指数与比较符', ({ raw, decimal, comparator }) => {
    const quote = `采样日期 2026/1/10 HBV-DNA ${raw} IU/mL，参考范围 <2.00E+02 IU/mL`;
    const viralManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const viralCandidate: ObservationCandidate = {
      ...candidate, originalName: 'HBV-DNA', standardNameCandidate: 'HBV-DNA',
      value: { kind: 'numeric', rawText: raw, decimal, comparator },
      unitRaw: 'IU/mL', clinicalDate: '2026-01-10', referenceRangeRaw: '<2.00E+02 IU/mL',
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(viralCandidate, viralManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'accept', warnings: [] });
  });

  it.each([
    { quote: 'HBV-DNA <2.00E+02 IU/mL', decimal: '2', comparator: 'lt' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA <2.00E+02 IU/mL', decimal: '200', comparator: 'eq' as const, reason: 'numeric_comparator_not_in_evidence' },
    { quote: 'HBV-DNA 2.00E-02 IU/mL', decimal: '-2', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 2.00E+ IU/mL', decimal: '2', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 2.00E -  IU/mL', decimal: '2', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 2.00E+02.3 IU/mL', decimal: '200', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 1E-999 IU/mL', decimal: '0', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 2.0000000000000001E+02 IU/mL', decimal: '200', comparator: 'eq' as const, reason: 'numeric_value_not_in_evidence' },
    { quote: 'HBV-DNA 4.20E+02 IU/mL 参考范围 <2.00E+02 IU/mL', decimal: '200', comparator: 'lt' as const, reason: 'numeric_value_not_in_evidence' }
  ])('不借用科学计数法碎片、比较符或参考值：$quote', ({ quote, decimal, comparator, reason }) => {
    const viralManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const viralCandidate: ObservationCandidate = {
      ...candidate, originalName: 'HBV-DNA', standardNameCandidate: 'HBV-DNA',
      value: { kind: 'numeric', rawText: decimal, decimal, comparator },
      unitRaw: 'IU/mL', clinicalDate: null, referenceRangeRaw: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(viralCandidate, viralManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: [reason] });
  });

  it.each(['2026/1/10', '2026.1.10', '2026-1-10', '2026年1月10日'])('不补零的来源日期 %s 也可以支持相同临床日', (sourceDate) => {
    const quote = `检查日期 ${sourceDate} LDL 4.2 mmol/L`;
    const dateManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    expect(evaluateObservationCandidate({ ...candidate, clinicalDate: '2026-01-10', evidence: [{ sourceSpanId: 'span-1', quote }] },
      dateManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'accept', warnings: [] });
  });

  it('无效来源日期不能被滚动为另一临床日', () => {
    const quote = '检查日期 2026/2/30 LDL 4.2 mmol/L';
    const dateManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    expect(evaluateObservationCandidate({ ...candidate, clinicalDate: '2026-03-02', evidence: [{ sourceSpanId: 'span-1', quote }] },
      dateManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['clinical_date_not_in_evidence'] });
  });

  it('定性结果必须绑定当前项目，不借用相邻项的阳性', () => {
    const quote = '乙肝表面抗原 阴性；乙肝表面抗体 阳性';
    const hepatitisManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const antigen: ObservationCandidate = {
      ...candidate,
      localKey: 'hbsag', originalName: '乙肝表面抗原', standardNameCandidate: 'HBsAg',
      value: { kind: 'qualitative', rawText: '阳性', category: 'positive' },
      unitRaw: null, referenceRangeRaw: null, clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(antigen, hepatitisManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });
  });

  it('相邻指标数值不能借给当前项目', () => {
    const quote = '葡萄糖 5.2 mmol/L，尿酸 320 umol/L';
    const adjacentManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const glucose: ObservationCandidate = {
      ...candidate,
      localKey: 'glucose-adjacent', originalName: '葡萄糖', standardNameCandidate: '空腹血糖',
      value: { kind: 'numeric', rawText: '320', decimal: '320', comparator: 'eq' },
      unitRaw: 'mmol/L', referenceRangeRaw: null, clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(glucose, adjacentManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['numeric_value_not_in_evidence'] });
  });

  it('甲状腺激素的 pmol/L 单位不会被后续 mIU/mL 项目误判为单位冲突', () => {
    const quote = '血清游离三碘甲状原氨酸 (FT3) 4.80 pmol/l 2.76-6.45 血清促甲状腺激素 (TSH) 6.45 mIU/ml 0.35-5.1';
    const thyroidManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const ft3: ObservationCandidate = {
      ...candidate,
      localKey: 'ft3',
      originalName: '血清游离三碘甲状原氨酸 (FT3)',
      standardNameCandidate: '游离三碘甲状腺原氨酸',
      value: { kind: 'numeric', rawText: '4.80', decimal: '4.80', comparator: 'eq' },
      unitRaw: 'pmol/l',
      referenceRangeRaw: '2.76-6.45',
      reportedAbnormalFlag: null,
      specimen: '血清',
      clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(ft3, thyroidManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'accept', warnings: [] });
  });

  it('识别甲状腺常见的 mIU/L 与 IU/mL 单位并绑定到各自指标', () => {
    const cases: Array<{ name: string; value: string; unit: string }> = [
      { name: 'TSH', value: '4.8', unit: 'mIU/L' },
      { name: 'TPOAb', value: '88', unit: 'IU/mL' }
    ];
    for (const [index, item] of cases.entries()) {
      const quote = `2025-05-01 ${item.name} ${item.value} ${item.unit}`;
      const unitManifest: SourceManifest = {
        ...manifest,
        totalUnits: 1,
        coveredUnitIndexes: [0],
        spans: [{ ...manifest.spans[0]!, quote }]
      };
      const thyroidCandidate: ObservationCandidate = {
        ...candidate,
        localKey: `thyroid-unit-${index}`,
        originalName: item.name,
        standardNameCandidate: item.name,
        value: { kind: 'numeric', rawText: item.value, decimal: item.value, comparator: 'eq' },
        unitRaw: item.unit,
        referenceRangeRaw: null,
        clinicalDate: '2025-05-01',
        evidence: [{ sourceSpanId: 'span-1', quote }]
      };
      expect(evaluateObservationCandidate(thyroidCandidate, unitManifest, {
        personConsistent: true, overwritesUserLockedValue: false
      })).toEqual({ decision: 'accept_with_warnings', warnings: ['reference_range_not_provided'] });
    }
  });

  it('文字结果仅被 PDF 排版空格断开时仍可接纳，真实文字差异仍拒绝', () => {
    const textManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{
        ...manifest.spans[0]!,
        quote: '2023-10-09 小结 请结合实验室检 查'
      }]
    };
    const textCandidate: ObservationCandidate = {
      ...candidate,
      originalName: '小结',
      standardNameCandidate: '小结',
      value: { kind: 'text', rawText: '请结合实验室检查' },
      clinicalDate: '2023-10-09',
      evidence: [{ sourceSpanId: 'span-1', quote: '2023-10-09 小结 请结合实验室检 查' }]
    };
    expect(evaluateObservationCandidate(textCandidate, textManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toMatchObject({ decision: 'accept' });
    expect(evaluateObservationCandidate({
      ...textCandidate,
      value: { kind: 'text', rawText: '请结合实验室复查' }
    }, textManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });
  });

  it('2022 内科检查的多行项目结果可按原顺序连接，漏掉否定或限定词仍拒绝', () => {
    const first = '内科检查\n一般情况 正常\n心脏 心律齐';
    const second = '肺部 未见异常\n腹部 腹软，未触及包块';
    const rowManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [
        { ...manifest.spans[0]!, quote: first },
        { ...manifest.spans[1]!, quote: second }
      ]
    };
    const internalExam: ObservationCandidate = {
      ...candidate,
      localKey: '2022-internal-exam',
      originalName: '内科检查',
      standardNameCandidate: '内科检查',
      value: { kind: 'text', rawText: '一般情况：正常；心脏：心律齐；肺部：未见异常；腹部：腹软，未触及包块' },
      unitRaw: null,
      referenceRangeRaw: null,
      clinicalDate: null,
      evidence: [
        { sourceSpanId: 'span-1', quote: first },
        { sourceSpanId: 'span-2', quote: second }
      ]
    };
    expect(evaluateObservationCandidate(internalExam, rowManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'accept_with_warnings', warnings: ['reference_range_not_provided'] });
    expect(evaluateObservationCandidate({
      ...internalExam,
      value: { kind: 'text', rawText: '一般情况：正常；心脏：心律齐；肺部：见异常；腹部：腹软，未触及包块' }
    }, rowManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });
  });

  it('文字小结不能删去原文的考虑限定，也不能借用另一侧的正常结果', () => {
    const thyroidQuote = '甲状腺彩超 考虑桥本氏甲状腺炎超声改变';
    const thyroidManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote: thyroidQuote }]
    };
    const thyroid: ObservationCandidate = {
      ...candidate,
      originalName: '甲状腺彩超', standardNameCandidate: '甲状腺彩超',
      value: { kind: 'text', rawText: '桥本氏甲状腺炎超声改变' },
      unitRaw: null, referenceRangeRaw: null, clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote: thyroidQuote }]
    };
    expect(evaluateObservationCandidate(thyroid, thyroidManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });

    const eyeQuote = '左眼 异常；右眼 正常';
    const eyeManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote: eyeQuote }]
    };
    const leftEye: ObservationCandidate = {
      ...thyroid,
      originalName: '左眼', standardNameCandidate: '左眼',
      value: { kind: 'text', rawText: '正常' },
      evidence: [{ sourceSpanId: 'span-1', quote: eyeQuote }]
    };
    expect(evaluateObservationCandidate(leftEye, eyeManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });
    expect(evaluateObservationCandidate({
      ...leftEye,
      standardNameCandidate: '右眼',
      value: { kind: 'text', rawText: '右眼正常' }
    }, eyeManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['laterality_name_conflict'] });
  });

  it('同页文字结果只能来自对应项目，不能借用另一科室的小结', () => {
    const quote = '肝胆小结：肝囊肿；肾脏小结：未见异常';
    const sectionManifest: SourceManifest = {
      ...manifest, totalUnits: 1, coveredUnitIndexes: [0],
      spans: [{ ...manifest.spans[0]!, quote }]
    };
    const liver: ObservationCandidate = {
      ...candidate,
      originalName: '肝胆小结', standardNameCandidate: '肝胆小结',
      value: { kind: 'text', rawText: '未见异常' },
      unitRaw: null, referenceRangeRaw: null, clinicalDate: null,
      evidence: [{ sourceSpanId: 'span-1', quote }]
    };
    expect(evaluateObservationCandidate(liver, sectionManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toEqual({ decision: 'reject', reasons: ['reported_value_not_in_evidence'] });
    expect(evaluateObservationCandidate({
      ...liver, value: { kind: 'text', rawText: '肝囊肿' }
    }, sectionManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'accept_with_warnings', warnings: ['reference_range_not_provided'] });
  });

  it('证据摘录与 PDF 原文仅空白排版不同时仍可定位，字符变化仍拒绝', () => {
    const whitespaceManifest: SourceManifest = {
      ...manifest,
      totalUnits: 1,
      coveredUnitIndexes: [0],
      spans: [{
        ...manifest.spans[0]!,
        quote: '2023-10-09 肝胆脾胰 彩色多普 勒 小结 未见明显异常声像'
      }]
    };
    const whitespaceCandidate: ObservationCandidate = {
      ...candidate,
      originalName: '肝胆脾胰彩色多普勒小结',
      standardNameCandidate: '肝胆脾胰彩色多普勒小结',
      value: { kind: 'text', rawText: '未见明显异常声像' },
      unitRaw: null,
      referenceRangeRaw: null,
      reportedAbnormalFlag: null,
      clinicalDate: '2023-10-09',
      evidence: [{
        sourceSpanId: 'span-1',
        quote: '2023-10-09 肝胆脾胰 彩色多普勒 小结 未见明显异常声像'
      }]
    };
    expect(evaluateObservationCandidate(whitespaceCandidate, whitespaceManifest, {
      personConsistent: true, overwritesUserLockedValue: false
    })).toMatchObject({ decision: 'accept_with_warnings' });
    expect(evaluateObservationCandidate({
      ...whitespaceCandidate,
      evidence: [{ sourceSpanId: 'span-1', quote: '2023-10-09 肝胆脾胰 彩色多普勒 小结 发现异常声像' }]
    }, whitespaceManifest, { personConsistent: true, overwritesUserLockedValue: false }))
      .toEqual({ decision: 'reject', reasons: ['evidence_quote_mismatch:span-1'] });
  });

  it('缺页阻止自动接纳', () => {
    const incomplete = { ...manifest, coveredUnitIndexes: [0] };
    expect(validateCoverage(incomplete)).toEqual(['missing_unit:1']);
  });
});

describe('任务与失效规则', () => {
  it('成功任务不能重新进入运行态', () => {
    expect(canTransitionJob('succeeded', 'running')).toBe(false);
    expect(canTransitionJob('failed', 'queued')).toBe(true);
  });

  it('显示名不触发分析，临床背景只使派生结果失效', () => {
    expect(determineInvalidation('display')).toEqual({ facts: false, trends: false, derived: false });
    expect(determineInvalidation('clinical_context')).toEqual({ facts: false, trends: false, derived: true });
  });

  it('healthAccountFingerprint 细分 claude_code / gemini_cli / direct_api 且保持 codex 与 antigravity 既有哈希不变', () => {
    const baseState = (provider?: AccountState['provider']): AccountState => ({
      status: 'connected',
      displayLabel: 'test@example.com',
      quota: {
        status: 'available',
        primaryUsedPercent: null,
        secondaryUsedPercent: null,
        resetsAt: null
      },
      runtimeVersion: null,
      lastCheckedAt: '2026-10-01T00:00:00Z',
      ...(provider ? { provider } : {})
    });
    const codexHash = healthAccountFingerprint(baseState('codex'));
    const omittedHash = healthAccountFingerprint(baseState(undefined));
    const agyHash = healthAccountFingerprint(baseState('antigravity'));
    const claudeHash = healthAccountFingerprint(baseState('claude_code'));
    const geminiHash = healthAccountFingerprint(baseState('gemini_cli'));
    const directApiHash = healthAccountFingerprint(baseState('direct_api'));

    expect(codexHash).toBe(omittedHash);
    expect(codexHash).toBe(stableHash({ provider: 'codex-chatgpt', displayLabel: 'test@example.com' }));
    expect(agyHash).toBe(stableHash({ provider: 'google-antigravity-cli', displayLabel: 'test@example.com' }));
    expect(new Set([codexHash, agyHash, claudeHash, geminiHash, directApiHash]).size).toBe(5);
  });
});
