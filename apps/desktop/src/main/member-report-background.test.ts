import { describe, expect, it } from 'vitest';
import { memberEvidencePackageV3Schema, type MemberAssessmentCandidateV3, type SourceManifest, type SourceSpan } from '@contracts';
import type { WorkspaceStore } from '@storage';
import { buildMemberReportBackground } from './member-report-background.js';
import { readEventDateSources, type EventDateSource } from './event-date-projection.js';
import { buildMemberAggregatePackage, buildMemberSystemPartitions } from './member-assessment-partition.js';
import { buildMemberAnalysisPackage, createMemberAnalysisTransport } from './member-analysis-package.js';
import { expandMemberEvidence } from './member-evidence-transport.js';
import { focusedReviewSourceContext } from './member-assessment-pipeline.js';

function fixture(documentId = 'synthetic-report', quote = '年龄：42岁'): EventDateSource {
  const page: SourceSpan = { id: `page:${documentId}`, documentId, spanKind: 'page', page: 1,
    blockId: 'direct-original-page:1', lineStart: null, lineEnd: null, quote: null, readability: 'clear' };
  const manifest: SourceManifest = { id: `manifest:${documentId}`, sourceObjectId: `object:${documentId}`,
    sha256: 'a'.repeat(64), mediaType: 'application/pdf', originalDisplayName: 'synthetic.pdf', totalUnits: 1,
    coveredUnitIndexes: [0], spans: [page], normalizerVersion: 'direct-original-v1', conversionWarnings: [], createdAt: '2026-01-01T00:00:00Z' };
  const excerpt = (id: string, role: 'identity' | 'date', text: string): SourceSpan => ({
    ...page, id: `${id}:${documentId}`, spanKind: 'block', blockId: `model-original-excerpt:${page.id}`, quote: text,
    modelEvidence: { version: 1, engine: 'codex-original-reading-v1', modelId: 'synthetic-model', threadId: 'synthetic-thread',
      turnId: 'synthetic-turn', originalSha256: manifest.sha256, originalSourceObjectId: manifest.sourceObjectId,
      parentSourceSpanId: page.id, inputKind: 'image', role, clarity: 'clear' }
  });
  const age = excerpt('age', 'identity', quote); const date = excerpt('date', 'date', '报告日期：2024-06-12');
  manifest.spans.push(age, date);
  return { manifest, report: { documentId, reportId: `report:${documentId}`, eventId: `event:${documentId}`,
    title: '合成报告', reportKind: 'checkup', organization: null, reportDate: '2024-06-12', department: null,
    metadataStatus: 'inferred', metadataRevision: 1, clinicalTime: { value: null, precision: 'unknown' }, canUndo: false,
    extracted: { reportKind: null, title: null, organization: null, campus: null, department: null, reportNumber: null, examItems: [],
      times: [{ value: '2024-06-12', precision: 'day', role: 'report_issued', evidence: [{ sourceSpanId: date.id, quote: date.quote }] }] } } };
}

describe('综合中的报告年龄背景', () => {
  it('未接纳的单行结果即使标为heading也不能借背景进入综合', () => {
    const source = fixture('synthetic-heading', '合成指标 2.4 mmol/L');
    source.manifest!.spans[1]!.modelEvidence!.role = 'heading';
    expect(buildMemberReportBackground([source]).reportBackground).toEqual([]);
  });
  it('整表context不绕过正式事实；已接纳的窄方法或条件仍保留', () => {
    const source = fixture('synthetic-table', '生化检查\n方法：合成方法\n项目甲 2.4 mmol/L\n项目乙 5.1 mmol/L');
    const span = source.manifest!.spans[1]!;
    span.modelEvidence!.role = 'context';
    expect(buildMemberReportBackground([source]).reportBackground).toEqual([]);
    const result = buildMemberReportBackground([source], [{ documentId: source.report.documentId,
      sourceSpanId: span.id, quote: '方法：合成方法' }]);
    expect(result.reportBackground.map(item => item.quote)).toEqual(['方法：合成方法']);
    expect(result.evidenceCatalog.some(ref => /2\.4|5\.1/u.test(ref.quote ?? ''))).toBe(false);
    expect(span.quote).toContain('项目甲 2.4 mmol/L');
  });
  it.each(['heading', 'context'] as const)('已有检查方法的%s原句进入P02和P04背景，不写回事实method', role => {
    const source = fixture('synthetic-method', '示例呼气试验方法');
    source.manifest!.spans[1]!.modelEvidence!.role = role;
    const before = structuredClone(source);
    const result = buildMemberReportBackground([source], [{ documentId: source.report.documentId,
      sourceSpanId: source.manifest!.spans[1]!.id, quote: '示例呼气试验方法' }]);
    expect(result.reportBackground[0]).toMatchObject({ sourceRole: role, quote: '示例呼气试验方法' });
    expect(result.evidenceCatalog.some(ref => ref.quote === '示例呼气试验方法')).toBe(true);
    expect(source).toEqual(before);
  });
  it('完整保留报告年龄和有来源的日期，不推算写入出生年，不把签发日变成检查日', () => {
    const source = fixture(); const before = structuredClone(source);
    const result = buildMemberReportBackground([source]);
    expect(result.reportBackground).toEqual([expect.objectContaining({ quote: '年龄：42岁', sourceRole: 'identity',
      sourceTime: expect.objectContaining({ value: '2024-06-12', basis: 'report', role: 'report_issued' }) })]);
    expect(result.evidenceCatalog).toHaveLength(2);
    expect(source).toEqual(before);
    expect(result).not.toHaveProperty('birthYear');
  });

  it('保留报告明确记载的受检者性别背景（含中英文与单行身份摘录），但仍拦截纯姓名或说明文字', () => {
    const femaleReport = fixture('synthetic-gender-cn', '性别：女');
    const englishReport = fixture('synthetic-gender-en', 'Sex: Male');
    englishReport.manifest!.spans[1]!.modelEvidence!.role = 'context';
    const compactIdentity = fixture('synthetic-gender-cell', '女');
    const nameOnly = fixture('synthetic-name-only', '姓名：测试甲');

    const result = buildMemberReportBackground([femaleReport, englishReport, compactIdentity, nameOnly]);
    expect(result.reportBackground.map((item) => item.quote)).toEqual(['性别：女', 'Sex: Male', '女']);
  });

  it('有日期没有年龄不构造年龄，科普说明角色不冒充本人背景', () => {
    const source = fixture('synthetic-no-age', '姓名：合成成员');
    expect(buildMemberReportBackground([source]).reportBackground).toEqual([]);
    source.manifest!.spans[1]!.quote = '随着年龄增加，参考范围可能变化。';
    source.manifest!.spans[1]!.modelEvidence!.role = 'instruction';
    expect(buildMemberReportBackground([source]).reportBackground).toEqual([]);
  });

  it('无日期或只有不可信文件名日期，仍保留原报告年龄但不补当前年龄', () => {
    const source = fixture(); source.report.extracted!.times = [];
    source.report.title = '2026-10-12 synthetic.pdf';
    expect(buildMemberReportBackground([source]).reportBackground[0]).toMatchObject({ quote: '年龄：42岁', sourceTime: null });
  });

  it('不同报告冲突、context角色和原文空格原样保留供模型判断，不择一计算', () => {
    const a = fixture('synthetic-a', ' 年龄：42 岁 '); const b = fixture('synthetic-b', '年龄：31岁');
    b.manifest!.spans[1]!.modelEvidence!.role = 'context';
    const result = buildMemberReportBackground([a, b]);
    expect(result.reportBackground.map(item => item.quote)).toEqual([' 年龄：42 岁 ', '年龄：31岁']);
    expect(new Set(result.evidenceCatalog.map(item => item.id)).size).toBe(4);
  });

  it.each(['hash', 'foreign-document', 'unclear', 'missing-parent'] as const)('%s不能提供背景证明', mode => {
    const source = fixture(); const age = source.manifest!.spans[1]!;
    if (mode === 'hash') age.modelEvidence!.originalSha256 = 'b'.repeat(64);
    if (mode === 'foreign-document') age.documentId = 'other-person-report';
    if (mode === 'unclear') age.modelEvidence!.clarity = 'uncertain';
    if (mode === 'missing-parent') age.modelEvidence!.parentSourceSpanId = 'absent';
    expect(buildMemberReportBackground([source]).reportBackground).toEqual([]);
  });

  it('资料读取入口排除其他成员，不能借同文件标题引入年龄', () => {
    const source = fixture();
    const store = { getDocumentExtractionBundle: () => ({ personId: 'other-person', documentId: source.report.documentId,
      manifest: source.manifest }) } as unknown as WorkspaceStore;
    const sources = readEventDateSources(store, 'synthetic-person', [source.report]);
    expect(buildMemberReportBackground(sources).reportBackground).toEqual([]);
  });

  it('P02精简传输、分区聚合和P04都带相同背景与证据，空出生年不丢掉原件年龄', () => {
    const background = buildMemberReportBackground([fixture()]);
    const input = memberEvidencePackageV3Schema.parse({ identity: { personId: 'synthetic-person', birthYear: null,
      genderContext: null, source: 'user_profile' }, ...background, facts: [], trends: [], personalContext: [],
      unresolvedScope: [], existingActions: [], knowledge: [], criteriaSets: [], partitionResults: [] });
    const before = structuredClone(input);
    const transport = createMemberAnalysisTransport(input);
    expect(expandMemberEvidence(transport.packet, transport.referenceIds)).toEqual(buildMemberAnalysisPackage(input));
    expect(buildMemberAnalysisPackage(input).reportBackground).toEqual(input.reportBackground);
    for (const part of buildMemberSystemPartitions(input, ['cardiovascular', 'digestive'])) {
      expect(part.evidencePackage.reportBackground).toEqual(input.reportBackground);
      expect(part.evidencePackage.evidenceCatalog).toEqual(input.evidenceCatalog);
    }
    expect(buildMemberAggregatePackage(input, []).evidenceCatalog).toEqual(input.evidenceCatalog);
    const candidate: MemberAssessmentCandidateV3 = { schemaVersion: 3, personId: input.identity.personId,
      inputSignature: 'b'.repeat(64), mode: 'full', requestedSystemIds: [],
      overview: { id: 'overview', headline: '合成总述', summary: '合成说明', claimIds: [], actionIds: [], limitations: [] },
      systems: [], claims: [], actions: [], questions: [], knowledgeSources: [] };
    const review = focusedReviewSourceContext(candidate, ['overview'], input, '2026-06-12');
    expect(review.reportBackground).toEqual(input.reportBackground);
    expect(review.identity.birthYear).toBeNull();
    expect(review.evidenceCatalog).toEqual(input.evidenceCatalog);
    expect(input).toEqual(before);
  });
});
