import { describe, expect, it } from 'vitest';
import {
  ChunkExtractionOutputSchema,
  MemberAssessmentDraftV4Schema,
  normalizeBodySystemId,
  parseStructuredJson
} from './contracts.js';

describe('V4 Contracts 容错解析与结构化提取', () => {
  it('容忍模型省略可空字段、数字字符串、符号 comparator 与混合类型 keyMetrics', () => {
    const raw = `
      <think>让我先核对第1页化验表...</think>
      这里包含一个说明 {仅供解析器避开}：
      \`\`\`json
      {
        "isMedicalDocument": true,
        "documentMeta": {
          "docType": "checkup",
          "patientAge": 58
        },
        "labResults": [
          {
            "rawName": "空腹血糖",
            "valueText": 5.6,
            "numericValue": "5.6",
            "comparator": "=",
            "unit": "mmol/L",
            "refLow": "3.9",
            "refHigh": "6.1",
            "pageNumber": "2"
          },
          {
            "rawName": "抗核抗体",
            "valueText": "阴性",
            "comparator": "≤",
            "abnormalFlag": "NEGATIVE",
            "pageNumber": 2
          },
          {
            "rawName": "残缺项目",
            "valueText": null
          }
        ],
        "clinicalFindings": [
          {
            "kind": "imaging",
            "title": "甲状腺彩超",
            "startPage": "1",
            "findings": "右叶低回声结节",
            "keyMetrics": {
              "最大径mm": 4.2,
              "分级": "TI-RADS 3类",
              "备注": null
            }
          }
        ]
      }
      \`\`\`
    `;

    const parsed = parseStructuredJson(raw, ChunkExtractionOutputSchema);
    expect(parsed.isMedicalDocument).toBe(true);
    expect(parsed.nonMedicalReason).toBeNull();
    expect(parsed.documentMeta.patientAge).toBe('58');
    expect(parsed.labResults).toHaveLength(3);
    expect(parsed.labResults[0]!.numericValue).toBe(5.6);
    expect(parsed.labResults[0]!.comparator).toBe('eq');
    expect(parsed.labResults[0]!.pageNumber).toBe(2);
    expect(parsed.labResults[1]!.comparator).toBe('lte');
    expect(parsed.labResults[1]!.abnormalFlag).toBe('negative');
    // 残缺单条降级为 needsAttention 占位，绝不拖死整批
    expect(parsed.labResults[2]!.needsAttention).toBe(true);
    expect(parsed.clinicalFindings[0]!.keyMetrics).toEqual({
      最大径mm: '4.2',
      分级: 'TI-RADS 3类'
    });
  });

  it('将未知或别名系统 ID 归一化为标准 12 系统或 other', () => {
    expect(normalizeBodySystemId('liver')).toBe('hepatobiliary');
    expect(normalizeBodySystemId('CARDIOVASCULAR')).toBe('cardiovascular');
    expect(normalizeBodySystemId('unknown_custom_tag')).toBe('other');

    const draft = parseStructuredJson(
      JSON.stringify({
        overview: { headline: '平稳', summary: '整体较好' },
        systems: [{ systemId: 'kidney', status: 'normal', headline: '正常', summary: '正常' }],
        crossSystemInsights: [{ id: 'i1', title: '关联', summary: '参考', relatedSystems: ['heart', 'metabolism'] }],
        actions: []
      }),
      MemberAssessmentDraftV4Schema
    );
    expect(draft.systems[0]!.systemId).toBe('renal_urinary');
    expect(draft.crossSystemInsights[0]!.relatedSystems).toEqual(['cardiovascular', 'endocrine_metabolic']);
  });

  it('仅含检查结论/印象、findings 为空的内镜截图记录可完整解析并保留结论与日期', () => {
    const raw = JSON.stringify({
      isMedicalDocument: true,
      documentMeta: {
        docType: 'imaging',
        title: '检查报告',
        examDate: '2021-05-17'
      },
      labResults: [],
      clinicalFindings: [
        {
          kind: 'imaging',
          title: '内镜检查',
          bodyPart: '胃',
          examDate: '2021-05-17',
          startPage: 1,
          findings: null,
          impression: '慢性浅表性胃炎',
          severityHint: 'attention'
        },
        {
          kind: 'invalid_kind_fallback',
          title: '结肠内镜',
          examDate: '2021-05-17',
          startPage: 1,
          findings: '',
          impression: '所见结肠粘膜未见明显异常',
          severityHint: 'normal'
        }
      ]
    });

    const parsed = parseStructuredJson(raw, ChunkExtractionOutputSchema);
    expect(parsed.clinicalFindings).toHaveLength(2);
    expect(parsed.clinicalFindings[0]!.findings).toBe('慢性浅表性胃炎');
    expect(parsed.clinicalFindings[0]!.impression).toBe('慢性浅表性胃炎');
    expect(parsed.clinicalFindings[0]!.examDate).toBe('2021-05-17');
    expect(parsed.clinicalFindings[1]!.findings).toBe('所见结肠粘膜未见明显异常');
    expect(parsed.clinicalFindings[1]!.impression).toBe('所见结肠粘膜未见明显异常');
  });
});
