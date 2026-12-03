import { describe, expect, it } from 'vitest';
import type { ModelClient, StructuredRequest, StructuredResponse } from '../ai/model-client.js';
import type { ExtractedLabResult } from '../contracts.js';
import {
  buildLabMergeCandidates,
  computeLabMergeFingerprint,
  hasPotentialSemanticMergeCandidates,
  resolveSemanticLabMerges,
  validateSemanticLabMerges,
  type LabMergeCandidate
} from './semantic-lab-merge.js';
import { buildNormalizedLabTrends, softNormalizeLabResult } from './soft-normalize.js';

function makeCandidate(overrides: Partial<LabMergeCandidate> & Pick<LabMergeCandidate, 'key' | 'displayName'>): LabMergeCandidate {
  return {
    canonicalCode: null,
    specimenGroup: 'blood',
    unit: null,
    sampleValues: ['10'],
    sampleNumericValues: [10],
    refText: null,
    pointCount: 1,
    ...overrides
  };
}

function makeLab(overrides: Partial<ExtractedLabResult>): ExtractedLabResult {
  return {
    rawName: '测试项',
    valueText: '5.0',
    numericValue: 5.0,
    comparator: 'eq',
    unit: 'mmol/L',
    refLow: null,
    refHigh: null,
    refText: null,
    abnormalFlag: 'normal',
    examDate: '2026-01-26',
    specimen: '血清',
    method: null,
    pageNumber: 1,
    regionHint: null,
    needsAttention: false,
    attentionReason: null,
    ...overrides
  };
}

describe('成员级大模型语义归并与 6 条安全红线守卫', () => {
  it('候选指纹稳定且简单全映射成员 0 调用跳过', () => {
    const t1 = buildNormalizedLabTrends([
      softNormalizeLabResult('d1', makeLab({ rawName: '空腹血糖', valueText: '5.1', numericValue: 5.1, unit: 'mmol/L' })),
      softNormalizeLabResult('d1', makeLab({ rawName: '总胆固醇', valueText: '4.5', numericValue: 4.5, unit: 'mmol/L' }))
    ]);
    const simpleCands = buildLabMergeCandidates(t1);
    expect(hasPotentialSemanticMergeCandidates(simpleCands)).toBe(false);

    const fp1 = computeLabMergeFingerprint(simpleCands);
    const fp2 = computeLabMergeFingerprint([...simpleCands].reverse());
    expect(fp1).not.toBe(fp2); // caller passes sorted buildLabMergeCandidates output
    expect(computeLabMergeFingerprint(buildLabMergeCandidates(t1))).toBe(fp1);

    const t2 = buildNormalizedLabTrends([
      softNormalizeLabResult('d1', makeLab({ rawName: '葡萄糖', valueText: '5.1', numericValue: 5.1, unit: 'mmol/L' })),
      softNormalizeLabResult('d2', makeLab({ rawName: '葡萄糖(Glu)', valueText: '5.2', numericValue: 5.2, unit: null }))
    ]);
    expect(hasPotentialSemanticMergeCandidates(buildLabMergeCandidates(t2))).toBe(true);
  });

  it('严格执行 6 条安全红线：拒绝跨标本、左右眼、不同Ig抗体、比值vs绝对值、纯定性并入数值、不同量纲单位', () => {
    const candidates: LabMergeCandidate[] = [
      // 合法同类组：甲状腺素 + 缺失单位
      makeCandidate({ key: '甲状腺素::blood::', displayName: '甲状腺素', unit: null, sampleValues: ['108'], sampleNumericValues: [108] }),
      makeCandidate({ key: '甲状腺素(t4)::blood::nmol/l', displayName: '甲状腺素(T4)', unit: 'nmol/l', sampleValues: ['89.31'], sampleNumericValues: [89.31] }),
      // 非法跨量纲：T4 ng/ml vs nmol/l
      makeCandidate({ key: '血清甲状腺素(t4)::blood::ng/ml', displayName: '血清甲状腺素(T4)', unit: 'ng/ml', sampleValues: ['9.12'], sampleNumericValues: [9.12] }),
      // 非法左右眼
      makeCandidate({ key: '右眼轴位::blood::°', displayName: '右眼轴位', unit: '°', sampleValues: ['175'], sampleNumericValues: [175] }),
      makeCandidate({ key: '左眼轴位::blood::°', displayName: '左眼轴位', unit: '°', sampleValues: ['15'], sampleNumericValues: [15] }),
      // 合法同侧眼合并
      makeCandidate({ key: '右眼白到白值(wtw)::blood::mm', displayName: '右眼白到白值(WTW)', unit: 'mm', sampleValues: ['12.8'], sampleNumericValues: [12.8] }),
      makeCandidate({ key: '右眼白到白值(odwtw)::blood::mm', displayName: '右眼白到白值(OD WTW)', unit: 'mm', sampleValues: ['12.7'], sampleNumericValues: [12.7] }),
      // 非法 IgG vs IgM
      makeCandidate({ key: '抗戊肝病毒抗体(hev-igg)::blood::s/co', displayName: '抗戊肝病毒抗体(HEV-IgG)', unit: 's/co', sampleValues: ['2.24'], sampleNumericValues: [2.24] }),
      makeCandidate({ key: '抗戊肝病毒抗体(hev-igm)::blood::s/co', displayName: '抗戊肝病毒抗体(HEV-IgM)', unit: 's/co', sampleValues: ['0.00'], sampleNumericValues: [0] }),
      // 非法跨标本
      makeCandidate({ key: '肌酐::blood::umol/l', displayName: '肌酐', specimenGroup: 'blood', unit: 'umol/l', sampleValues: ['80'], sampleNumericValues: [80] }),
      makeCandidate({ key: '肌酐::urine::umol/l', displayName: '肌酐', specimenGroup: 'urine', unit: 'umol/l', sampleValues: ['8000'], sampleNumericValues: [8000] }),
      // 非法百分比 vs 绝对值
      makeCandidate({ key: '嗜酸细胞::blood::%', displayName: '嗜酸细胞比值', unit: '%', sampleValues: ['3.1'], sampleNumericValues: [3.1] }),
      makeCandidate({ key: '嗜酸细胞::blood::10^9/l', displayName: '嗜酸细胞绝对值', unit: '10^9/l', sampleValues: ['0.2'], sampleNumericValues: [0.2] }),
      // 非法纯定性并入数值
      makeCandidate({ key: 'cea::blood::', displayName: '癌胚抗原', unit: null, sampleValues: ['未见异常'], sampleNumericValues: [] }),
      makeCandidate({ key: 'cea::blood::ng/ml', displayName: '癌胚抗原', unit: 'ng/ml', sampleValues: ['1.64'], sampleNumericValues: [1.64] }),
      // 合法 1:1 等价单位：PGI ng/ml + ug/l
      makeCandidate({ key: 'digestive-pg1::blood::ng/ml', displayName: '胃蛋白酶原I', canonicalCode: 'digestive-pg1', unit: 'ng/ml', sampleValues: ['44'], sampleNumericValues: [44] }),
      makeCandidate({ key: 'digestive-pg1::blood::ug/l', displayName: '胃蛋白酶原I', canonicalCode: 'digestive-pg1', unit: 'ug/l', sampleValues: ['97'], sampleNumericValues: [97] }),
      // 合法 TSH 机构误印单位 + 空单位吸附
      makeCandidate({ key: 'thyroid-tsh::blood::miu/l', displayName: '促甲状腺激素', canonicalCode: 'thyroid-tsh', unit: 'miu/l', sampleValues: ['4.458'], sampleNumericValues: [4.458], refText: '0.27-4.2' }),
      makeCandidate({ key: 'thyroid-tsh::blood::miu/ml', displayName: '促甲状腺激素', canonicalCode: 'thyroid-tsh', unit: 'miu/ml', sampleValues: ['5.96'], sampleNumericValues: [5.96], refText: '0.35-5.10' }),
      makeCandidate({ key: 'thyroid-tsh::blood::', displayName: '促甲状腺激素', canonicalCode: 'thyroid-tsh', unit: null, sampleValues: ['6.45'], sampleNumericValues: [6.45] })
    ];

    const rules = validateSemanticLabMerges([
      { displayName: '甲状腺素(T4)', sourceKeys: ['甲状腺素::blood::', '甲状腺素(t4)::blood::nmol/l'], confidence: 'high' },
      { displayName: '甲状腺素不同量纲', sourceKeys: ['甲状腺素(t4)::blood::nmol/l', '血清甲状腺素(t4)::blood::ng/ml'], confidence: 'high' },
      { displayName: '眼轴位', sourceKeys: ['右眼轴位::blood::°', '左眼轴位::blood::°'], confidence: 'high' },
      { displayName: '右眼白到白值(WTW)', sourceKeys: ['右眼白到白值(wtw)::blood::mm', '右眼白到白值(odwtw)::blood::mm'], confidence: 'high' },
      { displayName: '戊肝抗体', sourceKeys: ['抗戊肝病毒抗体(hev-igg)::blood::s/co', '抗戊肝病毒抗体(hev-igm)::blood::s/co'], confidence: 'high' },
      { displayName: '肌酐', sourceKeys: ['肌酐::blood::umol/l', '肌酐::urine::umol/l'], confidence: 'high' },
      { displayName: '嗜酸', sourceKeys: ['嗜酸细胞::blood::%', '嗜酸细胞::blood::10^9/l'], confidence: 'high' },
      { displayName: '癌胚抗原', sourceKeys: ['cea::blood::', 'cea::blood::ng/ml'], confidence: 'high' },
      { displayName: '胃蛋白酶原I', sourceKeys: ['digestive-pg1::blood::ng/ml', 'digestive-pg1::blood::ug/l'], confidence: 'high' },
      { displayName: '促甲状腺激素', sourceKeys: ['thyroid-tsh::blood::miu/l', 'thyroid-tsh::blood::miu/ml', 'thyroid-tsh::blood::'], confidence: 'high' },
      // 中等置信度应被拒
      { displayName: '低置信忽略', sourceKeys: ['甲状腺素::blood::', '血清甲状腺素(t4)::blood::ng/ml'], confidence: 'medium' }
    ], candidates);

    expect(rules.map((r) => r.displayName)).toEqual([
      '甲状腺素(T4)',
      '右眼白到白值(WTW)',
      '胃蛋白酶原I',
      '促甲状腺激素'
    ]);
    expect(rules.find((r) => r.displayName === '胃蛋白酶原I')?.targetUnit).toBe('ng/ml');
    expect(rules.find((r) => r.displayName === '促甲状腺激素')?.targetUnit).toBe('miu/l');
    expect(rules.find((r) => r.displayName === '促甲状腺激素')?.mergeKind).toBe('typo_unit');
  });

  it('端到端 resolveSemanticLabMerges 脱敏候选并通过 buildNormalizedLabTrends 合并出连续曲线', async () => {
    const labs = [
      softNormalizeLabResult('doc-2025', makeLab({
        rawName: '胃蛋白酶原I',
        valueText: '44.00',
        numericValue: 44,
        unit: 'ng/ml',
        examDate: '2025-04-10',
        abnormalFlag: 'low',
        refLow: 45,
        refText: '>45'
      })),
      softNormalizeLabResult('doc-2026', makeLab({
        rawName: '胃蛋白酶原Ⅰ',
        valueText: '97.0',
        numericValue: 97,
        unit: 'ug/L',
        examDate: '2026-01-26',
        abnormalFlag: 'normal',
        refLow: 70,
        refText: '>70'
      }))
    ];
    const baseTrends = buildNormalizedLabTrends(labs);
    expect(baseTrends).toHaveLength(2);

    const candidates = buildLabMergeCandidates(baseTrends, ['测试成员甲']);
    const recordedPurposes: string[] = [];
    const mockClient: ModelClient = {
      channelKey: 'mock',
      recipient: 'Mock AI',
      defaultConcurrency: 1,
      checkConnection: async () => ({ ok: true, latencyMs: 1, recipient: 'Mock', modelId: 'mock', message: 'ok' }),
      async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
        recordedPurposes.push(req.purpose);
        return {
          data: req.schema.parse({
            merges: [
              {
                displayName: '胃蛋白酶原I',
                targetUnit: 'ng/ml',
                sourceKeys: candidates.map((c) => c.key),
                mergeKind: 'equivalent_unit',
                confidence: 'high',
                reason: 'ng/ml 与 ug/L 为 1:1 等价质量浓度单位'
              }
            ]
          }),
          modelId: 'mock-normalizer',
          latencyMs: 5,
          httpCallsMade: 1
        };
      }
    };

    const res = await resolveSemanticLabMerges({ candidates, client: mockClient });
    expect(recordedPurposes).toEqual(['normalize']);
    expect(res.cache.rules).toHaveLength(1);

    const mergedTrends = buildNormalizedLabTrends(labs, { semanticMerges: res.cache.rules });
    expect(mergedTrends).toHaveLength(1);
    expect(mergedTrends[0]!.unit).toBe('ng/ml');
    expect(mergedTrends[0]!.points.map((p) => `${p.date}:${p.valueText}`)).toEqual([
      '2025-04-10:44.00',
      '2026-01-26:97.0'
    ]);
  });

  it('自动净化 reason 中的 Markdown 引用链接与裸 URL 且保留正常中文解释', () => {
    const candidates: LabMergeCandidate[] = [
      makeCandidate({ key: 'pd::blood::mm', displayName: '瞳距(PD)', unit: 'mm', sampleValues: ['58'], sampleNumericValues: [58] }),
      makeCandidate({ key: 'pupildist::blood::mm', displayName: '瞳孔距离', unit: 'mm', sampleValues: ['59'], sampleNumericValues: [59] })
    ];
    const rules = validateSemanticLabMerges([
      {
        displayName: '瞳距(PD)',
        sourceKeys: ['pd::blood::mm', 'pupildist::blood::mm'],
        confidence: 'high',
        reason: '均为瞳距缩写（见 [验光单说明](https://example.com/optometry) https://example.org/ref ），同为毫米单位'
      }
    ], candidates);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.reason).toBe('均为瞳距缩写（见 验光单说明 ），同为毫米单位');
    expect(rules[0]!.reason).not.toMatch(/https?:\/\//i);
  });
});
