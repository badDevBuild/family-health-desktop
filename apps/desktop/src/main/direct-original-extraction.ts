import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { assembleDirectOriginalReadingRepair, directOriginalReadingRepairSchema, directOriginalReadingResultSchema, directOriginalSourceExcerptSchema,
  hasLegacyVisualTranscription, observationStructuredSlotEvidence, pdfTextLocationSchema, reportReadingLedgerSchema,
  type DirectOriginalReadingResult, type DirectOriginalReadingRepair, type DirectOriginalRepairTarget,
  type ObservationCandidate, type PdfTextLocation, type ReportMetadataCandidate, type SourceManifest, type SourceSpan, type ReportReadingAudit } from '@contracts';
import { calendarDateOccurrences, evaluateDirectOriginalObservationCandidate, diagnoseDirectOriginalObservationCandidate, diagnoseDirectOriginalStructuredSlot,
  DIRECT_ORIGINAL_RANGE_REVIEW_REASON,
  type DirectOriginalCandidateDiagnostic, type DirectOriginalFieldAdmissionReview, isDirectOriginalConditionSourceRole,
  normalizedDirectOriginalAbnormalFlag, projectDirectOriginalCandidateFields, projectDirectOriginalMetadataFields,
  hasUniqueDirectOriginalReference, isDirectOriginalHeadingReferenceValid, directOriginalTimeEvidenceProblems,
  stableHash, validateDirectOriginalExtraction } from '@core';
import { nativeReviewGlyphsCover, originalReadOutputTarget, planOriginalPageRead, planPdfRowBands, planRasterRowBands, prepareDirectOriginalReport,
  proveDirectOriginalPdfPageText,
  renderDirectOriginalPdfRowBands, type DirectOriginalImageMapping, type OriginalPageReadPlan, type PdfRowBand,
  type PdfTextLayout, type PreparedOriginalModelInput } from '@ingestion';
import { accountReportReading, directOriginalSourceRefinementReviewSignature, directOriginalSourceRefinementPartSignature,
  assembleDirectOriginalRefinementParts, type DirectOriginalSourceRefinementReview,
  type DirectOriginalSourceRefinementContext, type DirectOriginalSourceRefinementPlanPart, type DirectOriginalSourceRefinementPart,
  type DirectOriginalAdmissionPreview, type DocumentExtractionBundle, type JobExecutionGuard,
  type PublishFactsInput, type WorkspaceStore } from '@storage';
import type { ExtractionPipelineResult } from './processing-pipeline.js';
import { DEVICE_SLEEP_BEFORE_SEND, DEVICE_SLEEP_DIRECT_API_ABORTED, HEALTH_MODEL_TURN_TIMEOUT_MS } from './ai-runtime-policy.js';
import { ACCEPTANCE_RULES_VERSION, EXTRACTION_PROMPT_VERSION } from './prompts/shared.js';
import { DirectOriginalDateCorrectionPipeline } from './direct-original-date-correction.js';
import { buildDirectOriginalReadPrompt, buildDirectOriginalRepairPrompt,
  buildDirectOriginalRepairPartitionPrompt } from './prompts/direct-original.js';
import { bindDirectOriginalApiRequest, decodeDirectOriginalReading, decodeDirectOriginalRepair, decodePartialFixedPdfBandReview,
  directOriginalReadingWireSchema, directOriginalRepairWireSchema, directOriginalRepairWithoutMappingsWireSchema,
  directOriginalFixedReviewWire, DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE,
  compactFixedReviewItemSchemas, directOriginalStructureFailureReason, type DirectOriginalStructureFailureReason } from './direct-original-wire.js';
import { directOriginalNoResultSourceKeys, diagnoseDirectOriginalNoResult, printedNonperformance,
  isDirectOriginalExplicitNoResult as explicitNoResult } from './direct-original-no-result.js';
import { diagnoseDirectOriginalSubjectSources } from './direct-original-subject-diagnostics.js';
import { originalPreparationScheduler } from './original-preparation-scheduler.js';
import { directOriginalReferenceObligations } from './direct-original-reference-obligations.js';
import { inspectDirectOriginalCoverage } from './direct-original-coverage.js';
import { buildVisualPagePrompt, visualPageInput, visualReviewOutputSchema, visualReviewCheckpointSchema, visualPageReviewSchema,
  validateVisualPageReview, visualReviewDiagnostics, type VisualReviewCheckpoint, type VisualPageReview } from './direct-original-visual-review.js';
import { diagnoseMissingDateBinding } from './direct-original-date-binding.js';
import { blindPolarityCheckpointSchema, blindPolaritySchema, blindPolarityPageInput, needsBlindPolarityReview,
  buildBlindPolarityPrompt, validateBlindPolarityReview, blindPolarityDiagnostics } from './direct-original-blind-polarity.js';
import { assertNoReadOnlyComparisonReferences, buildDirectOriginalRepairComparison } from './direct-original-comparison.js';
import { assertDirectOriginalRepairPageReferences, directOriginalRepairInputPages, planDirectOriginalRepairPartitions,
  projectNativeVerifiedRows, sliceDirectOriginalRepairPartition,
  type DirectOriginalRepairPartition, type DirectOriginalRepairReadOnlyContext,
  type RepairReadOnlyNode, type RepairPartitionRequest } from './direct-original-repair-partitions.js';
import { accountDeferredImageResults, bindDirectOriginalSlotPageReferences, bindReversedImageInventoryReferences, bindReviewedImageLiterals,
  imageGroupCapacityFailure, imageGroupRequestFits, mergeImageReadingGroups,
  omitEchoedImageReviewAdditions, sliceImageGroupReading, verifyImageReadingGroup,
  type ImageReadingGroup } from './direct-original-image-groups.js';
import { getCodexTurnFailureDetails } from './codex-turn-failure.js';
import { requestFitsTokenBudget, requestTokenBudget, type ModelTokenLimits } from './ai-request-budget.js';
import { applyDirectOriginalTableRepair, buildDirectOriginalTableRepairTurn, decodeDirectOriginalTableRepair,
  prepareDirectOriginalTableRepair } from './direct-original-table-repair.js';
import { bindReviewedTableRows, captureReviewedTableHeadings, captureReviewedTableRowFallbacks, prepareReviewedBandTableRepair, prepareReviewedTableRepair, preserveReviewedTableContext, retainReviewedTableMethods, verifiedBandTableReply,
  reviewedTableFindingFallbackSchema, reviewedTableHeadingFallbackSchema,
  type ReviewedTableFindingFallback } from './direct-original-reviewed-table-rows.js';
import { prepareDirectOriginalHeaderRepair } from './direct-original-header-repair.js';
import { applyReviewedTableColumns, applyReviewedTableColumnsWithPendingReference, buildReviewedTableColumnsTurn, cropReviewedTableRow,
  decodeReviewedTableColumns, decodeVerifiedTableColumnFields, decodeVerifiedTableColumns, needsIndependentColumnReference,
  prepareReviewedTableColumns, reviewedTableColumnProofSchema, stageReviewedFlatLimitColumns,
  type ReviewedTableColumnProof } from './direct-original-table-column-review.js';
import { bindNativePdfConditionReferences, bindNativePdfIntervalHeadings, bindPdfSummaryLiterals, bindPdfTableEvidence, bindReviewedDatedPdfBandRows,
  bindReviewedPdfBandEvidence, pdfTableExcerptKey, verifiedReviewedPdfBandPositions, coversNativePdfTableBand, pendingPdfBandText,
  verifiedRepeatedPdfSectionRows, verifyNativeDatedPdfRows, verifyNativePdfAdviceBand, verifyNativePdfTableCandidates } from './direct-original-pdf-evidence.js';
import { readPdfTableRows } from './direct-original-pdf-table.js';
import { DIRECT_ORIGINAL_PAGE_EVIDENCE_CONTRADICTED, findContradictedDirectOriginalCandidates } from './direct-original-page-evidence.js';
import { bindNativePdfRowRegion, bindReviewedNativePdfRows, planNativePdfRowRegion,
  reviewedNativeRowFindings } from './direct-original-native-row-region.js';
import { buildNativeRowRegionTurn, mergeNativeRowRegionRecovery } from './direct-original-native-row-recovery.js';
import { bindReviewedPdfMergedResults } from './direct-original-pdf-merged-result.js';
import { bindRepeatedPartialPdfRows, bindReviewedPdfTableRows, bindUnchangedInitialPdfRows,
  disjointUnlocatedPdfTableRows } from './direct-original-reviewed-pdf-table.js';
import { bindRepeatedImageTableRows, planReviewedImageRowQuotes, locateRepeatedResultsInPdfImageBand,
  restoreRepeatedImageExcerptPage } from './direct-original-reviewed-image-row.js';
import { planIsolatedRasterTableRowReview, planRasterTableRoleReview } from './direct-original-raster-table-role.js';
import { bindReviewedFlatScanRows, pendingScanTableRows, removeReviewedRowConditionEchoes } from './direct-original-reviewed-row-echo.js';
import { scanTableProofImages } from './direct-original-scan-table-crop.js';
import { preserveReportMonitoringWindow, restoreReviewedMonitoringPeriod } from './direct-original-cgm-context.js';
import { cropFocusedReviewImage, focusedNativePdfSource, focusedP03InputGuide,
  type FocusedNativePdfSource } from './direct-original-focused-source.js';
import { DIRECT_ORIGINAL_INPUT_V6_PROMPT_GUIDE } from './direct-original-input.js';
import { holdOccludedRasterReadings } from './direct-original-raster-occlusion.js';
import { bindRepeatedRasterConclusions, holdAliasedRasterConclusionDates,
  holdPreviouslyVerifiedRasterConclusions } from './direct-original-raster-conclusions.js';
import { holdUnprovenRecoveredRasterSites, mergeConfirmedRasterSummaries, preserveReviewedRasterApproximation,
  reconcileReviewedRasterLiterals } from './direct-original-raster-literals.js';
import { planRasterPageReview, type RasterReviewKind, type ReadRasterPageReview } from './direct-original-raster-review.js';

export const DIRECT_ORIGINAL_MODEL_ID = 'gpt-6.1-sol';
/** 共用调度器负责排队和 finally 释放；仅串行化接纳阶段，原件首次模型读取可并行。 */
export type WithSerializedDirectOriginalFinalization = <T>(operation: () => Promise<T>) => Promise<T>;
// 这是完整提示词的本地 UTF-8 传输预算，不是模型 token 上下文上限，
// 也不借用旧 OCR 分块的 source-package 限额。P01/P03 都只检查最终完整请求。
export const DIRECT_ORIGINAL_PROMPT_MAX_BYTES = 256 * 1024;
export function assertDirectOriginalPromptBudget(prompt: string, maxBytes = DIRECT_ORIGINAL_PROMPT_MAX_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('DIRECT_ORIGINAL_PROMPT_BUDGET_INVALID');
  if (Buffer.byteLength(prompt, 'utf8') > maxBytes) throw new Error('DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED');
  return prompt;
}
interface StructuredRuntime {
  runStructuredTurn(input: { prompt: string; imagePaths?: string[]; outputSchema: Record<string, unknown>;
    originalReadingDocumentId?: string;
    recoveryDocumentId?: string;
    allowWebSearch?: boolean; timeoutMs?: number; resumeOnly?: boolean }): Promise<{ threadId: string; turnId: string; output: unknown }>;
}
type Receipt = { threadId: string; turnId: string; inputKind?: 'native_text' | 'image' | undefined };
type ObservationColumnFields = {
  referenceRangeStatus: ReviewedTableColumnProof['referenceRangeStatus'];
  referenceRangeEvidence?: ObservationCandidate['evidence'];
  detectionLimitRaw: string;
  detectionLimitEvidence: ObservationCandidate['evidence'];
};
const REPAIR_TRANSPORT_ATTEMPT_LIMIT = 3;
const repairRecoverySchema = z.object({
  version: z.literal(1), requestSignature: z.string().regex(/^[a-f0-9]{64}$/u),
  originalReadingHash: z.string().regex(/^[a-f0-9]{64}$/u),
  scopeHistory: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(REPAIR_TRANSPORT_ATTEMPT_LIMIT).default([]),
  phase: z.enum(['in_flight', 'transport_unknown', 'response_saved', 'validated', 'exhausted']),
  transportAttempts: z.number().int().min(1).max(REPAIR_TRANSPORT_ATTEMPT_LIMIT),
  response: z.object({ threadId: z.string().min(1), turnId: z.string().min(1), output: z.unknown(),
    // 兼容曾随完整回包写入的运行统计，保留旧回执哈希所使用的字段顺序。
    metrics: z.record(z.string(), z.unknown()).optional(),
    transmissionId: z.string().min(1), inputSignature: z.string().regex(/^[a-f0-9]{64}$/u) }).strict().optional(),
  responseHash: z.string().regex(/^[a-f0-9]{64}$/u).optional()
}).strict().superRefine((state, context) => {
  const hasResponse = state.response !== undefined && state.responseHash !== undefined;
  if ((state.response === undefined) !== (state.responseHash === undefined)) {
    context.addIssue({ code: 'custom', message: 'DIRECT_ORIGINAL_REPAIR_RESPONSE_STATE_INVALID' });
  }
  if ((state.phase === 'response_saved') !== hasResponse && state.phase !== 'validated') {
    context.addIssue({ code: 'custom', message: 'DIRECT_ORIGINAL_REPAIR_RESPONSE_STATE_INVALID' });
  }
  if (state.response && stableHash(state.response) !== state.responseHash) {
    context.addIssue({ code: 'custom', message: 'DIRECT_ORIGINAL_REPAIR_RESPONSE_HASH_INVALID' });
  }
});
type RepairRecovery = z.infer<typeof repairRecoverySchema>;
type RepairResponse = NonNullable<RepairRecovery['response']>;
const repairTargetSchema = z.object({ targetId: z.string().min(1),
  nodeType: z.enum(['candidate', 'excerpt', 'metadata', 'subject', 'page']) }).strict();
const refinementTargetSchema = z.object({ comparisonRecordKey: z.string().min(1), candidateKey: z.string().min(1),
  recordId: z.string().min(1), recordRevision: z.number().int().positive(), recordHash: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const repairPlanPartSchema = z.object({ index: z.number().int().nonnegative(), targets: z.array(repairTargetSchema),
  refinementTargets: z.array(refinementTargetSchema), promptHash: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const repairPartSchema = z.object({ index: z.number().int().nonnegative(), repair: directOriginalReadingRepairSchema,
  repairTransmissionId: z.string().min(1), repairInputSignature: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const partitionRecoverySchema = z.object({ version: z.literal(1), requestSignature: z.string().regex(/^[a-f0-9]{64}$/u),
  pageScoped: z.literal(true).optional(),
  originalReadingHash: z.string().regex(/^[a-f0-9]{64}$/u), plan: z.array(repairPlanPartSchema).min(1),
  parts: z.array(z.object({ index: z.number().int().nonnegative(), recovery: repairRecoverySchema.optional(),
    contentRetry: repairRecoverySchema.optional() }).strict()).min(1)
}).strict().superRefine((state, context) => {
  if (state.plan.length !== state.parts.length || state.plan.some((part, index) => part.index !== index)
    || state.parts.some((part, index) => part.index !== index)) {
    context.addIssue({ code: 'custom', message: 'DIRECT_ORIGINAL_REPAIR_PARTITION_CHECKPOINT_INVALID' });
  }
});
interface ReadingCheckpoint {
  checkpointKind: 'direct_original_reading';
  reading: DirectOriginalReadingResult;
  receipt: Receipt;
  excerptReceipts: Record<string, Receipt>;
  repairAttempted: boolean;
  fixedReviewWire?: true | undefined;
  modelReviewHash?: string | undefined;
  visualReviews?: Record<string, VisualReviewCheckpoint> | undefined;
  blindPolarityReviews?: Record<string, z.infer<typeof blindPolarityCheckpointSchema>> | undefined;
  repairRecovery?: z.infer<typeof repairRecoverySchema> | undefined;
  repairContentRetry?: RepairRecovery | undefined;
  repairPartitionRecovery?: z.infer<typeof partitionRecoverySchema> | undefined;
  incompletePageSourceSpanIds: string[];
  firstReading?: DirectOriginalReadingResult | undefined;
  firstTransmissionId?: string | undefined;
  firstInputSignature?: string | undefined;
  sourceRefinementReview?: DirectOriginalSourceRefinementReview | undefined;
  dateCorrectionReview?: { readingHash: string; firstReceipt: Receipt; reviewReceipt: Receipt } | undefined;
}
const receiptSchema = z.object({ threadId: z.string().min(1), turnId: z.string().min(1),
  inputKind: z.enum(['native_text', 'image']).optional() }).strict();
const formatRecoveryCheckpointSchema = z.object({ checkpointKind: z.literal('direct_original_format_recovery'),
  attempted: z.literal(true), phase: z.enum(['in_flight', 'busy', 'transport_unknown', 'exhausted']).default('in_flight'),
  transportAttempts: z.number().int().min(0).max(REPAIR_TRANSPORT_ATTEMPT_LIMIT).optional(),
  requestSignature: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  receipt: receiptSchema.nullable(), reason: z.enum([
    'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_VERSION_MISMATCH',
    'DIRECT_ORIGINAL_STRUCTURE_WIRE_CONTRACT_MISMATCH', 'DIRECT_ORIGINAL_STRUCTURE_WIRE_PAYLOAD_INVALID',
    'DIRECT_ORIGINAL_STRUCTURE_CANONICAL_SCHEMA_INVALID', 'DIRECT_ORIGINAL_STRUCTURE_DOCUMENT_MISMATCH'
  ]) }).strict();
function isStructuredOutputFailure(error: unknown): boolean {
  return error instanceof Error && ['CODEX_STRUCTURED_OUTPUT_INVALID', 'CODEX_STRUCTURED_OUTPUT_MISSING',
    'CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED'].includes(error.message);
}
function isRepairRequestFailure(error: unknown): boolean {
  // 服务明确拒绝过大的复核输入后，可走同一目标的有界原页补核。
  return isStructuredOutputFailure(error) || imageGroupCapacityFailure(error);
}
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceRefinementReviewSchema: z.ZodType<DirectOriginalSourceRefinementReview> = z.object({
  reviewPolicy: z.literal('model_semantics_v1').optional(),
  sourceObjectId: z.string().min(1), originalSha256: hashSchema, factRevision: z.number().int().nonnegative(),
  firstReading: directOriginalReadingResultSchema, repair: directOriginalReadingRepairSchema,
  targets: z.array(z.object({ targetId: z.string().min(1),
    nodeType: z.enum(['candidate', 'excerpt', 'metadata', 'subject', 'page']) }).strict()),
  allowedPageSourceSpanIds: z.array(z.string().min(1)),
  refinementTargets: z.array(z.object({ comparisonRecordKey: z.string().min(1), candidateKey: z.string().min(1),
    recordId: z.string().min(1), recordRevision: z.number().int().positive(), recordHash: hashSchema }).strict()),
  firstTransmissionId: z.string().min(1), firstInputSignature: hashSchema,
  repairTransmissionId: z.string().min(1), repairInputSignature: hashSchema,
  repairPlan: z.array(repairPlanPartSchema).optional(), repairParts: z.array(repairPartSchema).optional()
}).strict();
const checkpointSchema: z.ZodType<ReadingCheckpoint> = z.object({ checkpointKind: z.literal('direct_original_reading'),
  reading: directOriginalReadingResultSchema, receipt: receiptSchema,
  excerptReceipts: z.record(z.string(), receiptSchema), repairAttempted: z.boolean(), repairRecovery: repairRecoverySchema.optional(),
  repairContentRetry: repairRecoverySchema.optional(),
  fixedReviewWire: z.literal(true).optional(),
  modelReviewHash: hashSchema.optional(),
  visualReviews: z.record(z.string(), visualReviewCheckpointSchema).optional(),
  blindPolarityReviews: z.record(z.string(), blindPolarityCheckpointSchema).optional(),
  repairPartitionRecovery: partitionRecoverySchema.optional(),
  incompletePageSourceSpanIds: z.array(z.string()).default([]),
  firstReading: directOriginalReadingResultSchema.optional(), firstTransmissionId: z.string().min(1).optional(),
  firstInputSignature: hashSchema.optional(), sourceRefinementReview: sourceRefinementReviewSchema.optional(),
  dateCorrectionReview: z.object({ readingHash: z.string(), firstReceipt: receiptSchema, reviewReceipt: receiptSchema }).strict().optional() }).strict();
const readingOutputSchema = directOriginalReadingWireSchema;
const repairOutputSchema = directOriginalRepairWireSchema;
const IMAGE_GROUP_PAGE_LIMIT = 3;
const ROW_BAND_HEADER_GUIDE =
  '图片上方灰线前是同一原表的定位片段。只在能看清实际列名或单位时用它辨认当前行的列，逐项盘点范围是灰线下方的行段。\n';

function pdfEvidenceBindingTargets(validation: { validationDiagnostics: readonly DirectOriginalCandidateDiagnostic[];
  candidateFailures: readonly { candidate: ObservationCandidate; reasons: readonly string[] }[] }, missing: ReadonlySet<string>): Set<string> {
  return new Set([
    ...validation.validationDiagnostics.filter(diagnostic => missing.has(diagnostic.targetId)
      && diagnostic.reasonCode === 'direct_original_structured_slot_invalid').map(diagnostic => diagnostic.targetId),
    ...validation.candidateFailures.filter(failure => failure.reasons.includes('direct_original_finding_source_required'))
      .map(failure => failure.candidate.localKey)
  ]);
}

/** 复核仍明确同一日期时，只采用本行段内原印标签、原日期与同一摘录都能对应的证据。 */
function recoverRepeatedPdfBandTimes(times: ReportMetadataCandidate['times'], reading: DirectOriginalReadingResult,
  pageId: string, layout: PdfTextLayout, bandRows: readonly PdfTextLayout['rows'][number][]) {
  const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt]));
  const locations = new Map<string, PdfTextLocation>();
  const additions = new Map<string, DirectOriginalReadingResult['sourceExcerpts'][number]>();
  const confirmed = new Map<string, ReportMetadataCandidate['times'][number]>();
  const pending: string[] = [];
  const compact = (text: string) => text.normalize('NFC').replace(/\s/gu, '');
  const same = (a: string | null | undefined, b: string | null | undefined) => compact(a ?? '') === compact(b ?? '');
  const baselines = new Set(bandRows.map(row => row.baseline));
  const rows = readPdfTableRows(layout);
  const panels = layout.rows.flatMap((row, index) => {
    const [label, date, examiner] = row.cells;
    if (row.cells.length === 3 && label && date && examiner && /^检查医生\s*[:：]/u.test(examiner.text)
      && /^(?:检查|检测)日期\s*[:：]/u.test(date.text)
      && calendarDateOccurrences(date.text).length === 1) return [{ row, index, label: label.text, date: date.text }];
    return [];
  });
  const anchors = times.flatMap(time => {
    if (time.role !== 'examined' || time.precision !== 'day' || time.evidence.length !== 1) return [];
    const reference = time.evidence[0]!;
    const source = sources.get(reference.sourceSpanId);
    if (source?.pageSourceSpanId !== pageId || source.role !== 'date' || source.clarity !== 'clear') return [];
    const quote = reference.quote ?? source.quote;
    return calendarDateOccurrences(quote).map(item => item.date).join() === time.value
      && hasUniqueDirectOriginalReference(source.quote, quote) ? [{ time, source, reference }] : [];
  });
  const candidates = reading.extraction.candidates.map(candidate => {
    const headingRef = candidate.sourceBinding?.headingEvidence[0];
    const findingRef = candidate.sourceBinding?.findingEvidence[0];
    const heading = headingRef && sources.get(headingRef.sourceSpanId);
    const finding = findingRef && sources.get(findingRef.sourceSpanId);
    if (heading?.pageSourceSpanId === pageId && heading.role === 'heading' && heading.clarity === 'clear'
      && finding?.pageSourceSpanId === pageId && finding.role === 'finding' && finding.clarity === 'clear'
      && candidate.sourceBinding?.headingEvidence.length === 1 && candidate.sourceBinding.findingEvidence.length === 1
      && [headingRef, findingRef].every(ref => ref?.sourceRole !== 'duplicate_source' && ref?.duplicateBasis == null)) {
      const label = headingRef!.quote ?? heading.quote;
      const quote = findingRef!.quote ?? finding.quote;
      const matchingPanels = panels.filter(panel => same(panel.label, label));
      const panel = matchingPanels[0];
      const matches = anchors.filter(anchor => {
        if (anchor.time.value !== candidate.clinicalDate || !panel || !same(anchor.source.quote, panel.date)) return false;
        const refs = candidate.evidence.filter(ref => ref.sourceSpanId === anchor.source.localKey);
        return refs.length > 0 && refs.every(ref => ref.sourceRole !== 'duplicate_source' && ref.duplicateBasis == null
          && (ref.quote === anchor.reference.quote || ref.quote === null));
      });
      const anchor = matches[0];
      if (panel && matchingPanels.length === 1 && bandRows.includes(panel.row)
        && (candidate.clinicalDate === null || matches.length === 1 && anchor)
        && hasUniqueDirectOriginalReference(heading.quote, label) && hasUniqueDirectOriginalReference(finding.quote, quote)) {
        const end = panels.find(item => item.index > panel.index)?.row.baseline ?? Infinity;
        const matches = rows.filter(row => row.tableTop > panel.row.baseline && row.baseline < end
          && same(row.cells.name, candidate.originalName));
        const row = matches[0];
        const cells = row?.cells;
        if (matches.length === 1 && row && cells?.result && baselines.has(row.baseline)
          && nativeReviewGlyphsCover(layout, panel.row.baseline, row.baseline) && same(cells.result, quote)
          && (same(cells.result, candidate.value.rawText) || cells.unit && same(cells.result + ' ' + cells.unit, candidate.value.rawText))
          && same(cells.unit, candidate.unitRaw) && same(cells.range, candidate.referenceRangeRaw) && same(cells.method, candidate.method)
          && normalizedDirectOriginalAbnormalFlag(cells.flag ?? null) === normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag)
          && reading.extraction.candidates.filter(item => item.sourceBinding?.findingEvidence.some(ref =>
            ref.sourceSpanId === finding.localKey)).length === 1) {
          locations.set(finding.localKey, { version: 1, top: row.baseline, bottom: row.baseline });
          if (!anchor) return candidate;
          const location = { version: 1 as const, top: panel.row.baseline, bottom: panel.row.baseline };
          const key = pdfTableExcerptKey(pageId, 'date', panel.date, location);
          if (!sources.has(key)) {
            locations.set(key, location);
            additions.set(key, { ...anchor.source, localKey: key, quote: panel.date });
            const reference = { sourceSpanId: key, quote: null };
            confirmed.set(key, { ...anchor.time, evidence: [reference] });
            return { ...candidate, evidence: candidate.evidence.map(ref => ref.sourceSpanId === anchor.source.localKey ? reference : ref) };
          }
        }
      }
    }
    pending.push(candidate.localKey);
    return candidate;
  });
  const reportMetadata: ReportMetadataCandidate | null = confirmed.size ? {
    reportKind: null, title: null, organization: null, campus: null, department: null, reportNumber: null,
    examItems: [], primaryClinicalTimeIndex: null, times: [...confirmed.values()]
  } : null;
  return { reading: { ...reading, sourceExcerpts: [...reading.sourceExcerpts, ...additions.values()],
    extraction: { ...reading.extraction, reportMetadata, candidates } }, pending, locations };
}

const scopedTurnCheckpointSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready') }).strict(),
  z.object({ status: z.literal('sending') }).strict(),
  z.object({ status: z.literal('returned'), response: repairRecoverySchema.shape.response.unwrap(), responseHash: hashSchema }).strict(),
  z.object({ status: z.enum(['capacity', 'invalid', 'unknown', 'output_limit']) }).strict()
]);
type ScopedTurnCheckpoint = z.infer<typeof scopedTurnCheckpointSchema>;
const verifiedImageGroupSchema = z.object({
  group: z.object({ pages: z.array(z.string()), reading: directOriginalReadingResultSchema, receipt: receiptSchema,
    excerptReceipts: z.record(z.string(), receiptSchema), review: reportReadingLedgerSchema.shape.modelReviews.unwrap().element.optional(),
    unreviewedCandidateKeys: z.array(z.string()).optional(), incompleteReview: z.literal(true).optional(),
    deferredTableFindings: z.array(reviewedTableFindingFallbackSchema).optional(),
    deferredTableHeadings: z.array(reviewedTableHeadingFallbackSchema).optional(),
    tableColumnProofs: z.array(reviewedTableColumnProofSchema).optional(),
    nativeVerification: z.object({ candidateKeys: z.array(z.string()), locations: z.record(z.string(), pdfTextLocationSchema) }).strict().optional() }).strict(),
  incomplete: z.array(z.string()),
  pages: z.array(z.object({ sourceSpanId: z.string(), candidateKeys: z.array(z.string()), hasGap: z.boolean() }).strict())
}).strict();
const verifiedImageGroupCheckpointSchema = z.object({ value: verifiedImageGroupSchema, hash: hashSchema }).strict();
const legacyDuplicatedPdfGroupSchema = z.looseObject({
  group: z.looseObject({
    reading: z.looseObject({ sourceExcerpts: z.array(directOriginalSourceExcerptSchema) }),
    nativeVerification: z.looseObject({ locations: z.record(z.string(), pdfTextLocationSchema) }),
    excerptReceipts: z.record(z.string(), receiptSchema),
    review: z.looseObject({ readingHash: hashSchema })
  })
});

/** 兼容旧版本把同一已核 PDF 表格摘录附加两次的断点。保留回执与所有原引用。 */
export function readVerifiedImageGroupCheckpoint(output: unknown) {
  const envelope = z.object({ value: z.unknown(), hash: hashSchema }).strict().parse(output);
  if (stableHash(envelope.value) !== envelope.hash) throw new Error('DIRECT_ORIGINAL_VERIFIED_PAGES_CHECKPOINT_INVALID');
  const parsed = verifiedImageGroupCheckpointSchema.safeParse(output);
  if (parsed.success) return { checkpoint: parsed.data, migrated: false };
  const legacy = legacyDuplicatedPdfGroupSchema.safeParse(envelope.value);
  if (!legacy.success) throw parsed.error;
  // 指纹对应存档原串的字段顺序，用已校验的原对象核对。
  const original = envelope.value as typeof legacy.data;
  const { group } = original;
  if (stableHash(group.reading) !== group.review.readingHash) throw parsed.error;
  const seen = new Map<string, string>();
  const sourceExcerpts = group.reading.sourceExcerpts.filter((excerpt, index) => {
    const { localKey } = excerpt;
    const fingerprint = stableHash(legacy.data.group.reading.sourceExcerpts[index]);
    if (!seen.has(localKey)) {
      seen.set(localKey, fingerprint);
      return true;
    }
    const location = group.nativeVerification.locations[localKey];
    if (seen.get(localKey) !== fingerprint || !location || location.rasterBand || !group.excerptReceipts[localKey]
      || localKey !== pdfTableExcerptKey(excerpt.pageSourceSpanId, excerpt.role, excerpt.quote, location)) throw parsed.error;
    return false;
  });
  if (sourceExcerpts.length === group.reading.sourceExcerpts.length) throw parsed.error;
  const reading = { ...group.reading, sourceExcerpts };
  const value = { ...original, group: { ...group, reading,
    review: { ...group.review, readingHash: stableHash(reading) } } };
  return { checkpoint: verifiedImageGroupCheckpointSchema.parse({ value, hash: stableHash(value) }), migrated: true };
}

function scopedImageTurnSignature(signature: string, stage: 'extract' | 'repair_extraction', prompt: string,
  outputSchema: Record<string, unknown>, images: PreparedOriginalModelInput['imageMappings']): string {
  return stableHash({ kind: 'direct_original_image_group_v1', signature, stage, prompt, outputSchema,
    images: images.map(({ path: _path, ...image }) => image) });
}
type ScopedGroupFailure = 'capacity' | 'invalid' | 'unknown' | 'scope' | 'output_limit' | 'split_for_page_review';
type ImageGroupInitial = { reading: DirectOriginalReadingResult; receipt: Receipt };
type RepairOutcome = 'schema_invalid' | 'scope_violation' | 'applied' | 'still_failed' | 'transport_exhausted';
type RepairRetryTrigger = Extract<RepairOutcome, 'schema_invalid' | 'scope_violation'>;
function decodeRepairResponse(result: RepairResponse | null | undefined, apiReply = false,
  previousMetadata?: DirectOriginalReadingResult['extraction']['reportMetadata']): DirectOriginalReadingRepair | undefined {
  if (!result) return undefined;
  try { return decodeDirectOriginalRepair(result.output, apiReply, previousMetadata); }
  catch (error) {
    if (directOriginalStructureFailureReason(error) === 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED') throw error;
    return undefined;
  }
}
const refKeys = (candidate: ObservationCandidate) => [...candidate.evidence,
  ...(candidate.sourceBinding?.headingEvidence ?? []), ...(candidate.sourceBinding?.findingEvidence ?? []),
  ...observationStructuredSlotEvidence(candidate), ...(candidate.clinicalContext?.conditions ?? [])].map((ref) => ref.sourceSpanId);
const exactScanContinuation = (reviews: string[][]) =>
  reviews.length === 2 && reviews[0]!.length > 0 && stableHash(reviews[0]) === stableHash(reviews[1]);

const legacyRasterKey = /^raster_(?:source|clinical_heading|opinion_heading|clinical_text|opinion_text|exam_date|report_date|opinion)_[a-f0-9]+$/u;
const legacyRasterHold = 'blocking_original_raster_model_review_required';

/** 早期断点可能缓存了本机 OCR 增补的原句。仅用原始两次模型回包重新组装，保留已消费的请求。 */
function removeLegacyRasterCheckpointEvidence(state: ReadingCheckpoint, pages: string[], apiReply: boolean) {
  const legacy = new Set(state.reading.sourceExcerpts.filter(source => legacyRasterKey.test(source.localKey)).map(source => source.localKey));
  if (!legacy.size) return state;
  const initial = state.firstReading && bindDirectOriginalSlotPageReferences(state.firstReading);
  const response = state.repairContentRetry?.response ?? state.repairRecovery?.response;
  const repair = decodeRepairResponse(response, apiReply, state.firstReading?.extraction.reportMetadata);
  if (state.fixedReviewWire && initial && response && repair && !repair.sourceMappings?.length) try {
    const targets: DirectOriginalRepairTarget[] = [{ targetId: 'subject', nodeType: 'subject' },
      { targetId: 'metadata', nodeType: 'metadata' },
      ...initial.pageReadings.map(page => ({ targetId: page.sourceSpanId, nodeType: 'page' as const })),
      ...initial.extraction.candidates.map(candidate => ({ targetId: candidate.localKey, nodeType: 'candidate' as const })),
      ...initial.sourceExcerpts.map(source => ({ targetId: source.localKey, nodeType: 'excerpt' as const }))];
    const patch = omitEchoedImageReviewAdditions(initial, repair);
    const assembled = bindDirectOriginalSlotPageReferences(assembleDirectOriginalReadingRepair({
      original: initial, repair: patch, originalReadingHash: stableHash(initial), targets, allowedPageSourceSpanIds: pages
    }));
    const reading = apiReply ? bindReviewedImageLiterals(initial, assembled,
      new Set(patch.results.map(item => item.targetId))) : assembled;
    const prior = new Map(state.reading.sourceExcerpts.map(source => [source.localKey, source]));
    if (reading.sourceExcerpts.some(source => legacyRasterKey.test(source.localKey) || !state.excerptReceipts[source.localKey]
      || prior.get(source.localKey)?.quote !== source.quote || prior.get(source.localKey)?.pageSourceSpanId !== source.pageSourceSpanId)) {
      throw new Error('DIRECT_ORIGINAL_LEGACY_RASTER_CHECKPOINT_SOURCE_CHANGED');
    }
    return { ...state, reading, modelReviewHash: stableHash(reading),
      excerptReceipts: Object.fromEntries(reading.sourceExcerpts.map(source => [source.localKey, state.excerptReceipts[source.localKey]!])) };
  } catch { /* 原回包不能完整重建时，只停用依赖受影响的候选。 */ }
  const pending = new Set(state.reading.extraction.candidates.filter(candidate =>
    refKeys(candidate).some(key => legacy.has(key))).map(candidate => candidate.localKey));
  const affectedPages = new Set(state.reading.sourceExcerpts.filter(source => legacy.has(source.localKey))
    .map(source => source.pageSourceSpanId));
  const reading: DirectOriginalReadingResult = { ...state.reading,
    sourceExcerpts: state.reading.sourceExcerpts.filter(source => !legacy.has(source.localKey)),
    pageReadings: state.reading.pageReadings.map(page => !page.resultInventory || !affectedPages.has(page.sourceSpanId) ? page : {
      ...page, status: page.status === 'read' ? 'partial' : page.status,
      resultInventory: page.resultInventory.filter(item => !legacy.has(item.sourceSpanId))
    }),
    extraction: { ...state.reading.extraction,
      ...(metadataRefs(state.reading.extraction.reportMetadata).some(key => legacy.has(key)) ? { reportMetadata: null } : {}),
      candidates: state.reading.extraction.candidates.map(candidate => !pending.has(candidate.localKey) ? candidate
        : { ...candidate, issues: [...candidate.issues, { code: legacyRasterHold, message: '旧断点的本机辅助出处需用原图重新核对。' }] }) } };
  return { ...state, reading, ...(state.modelReviewHash === stableHash(state.reading) ? { modelReviewHash: stableHash(reading) } : {}),
    excerptReceipts: Object.fromEntries(Object.entries(state.excerptReceipts).filter(([key]) => !legacy.has(key))) };
}
/** 补核扩展共同原文后，旧摘录仅在其中唯一定位且实际结果引用落在该段内时算已承载。 */
function excerptRepresentedInExpandedSource(excerpt: DirectOriginalReadingResult['sourceExcerpts'][number],
  reading: DirectOriginalReadingResult): boolean {
  const uniqueStart = (source: string, quote: string): number => {
    const start = quote.length ? source.indexOf(quote) : -1;
    return start >= 0 && source.indexOf(quote, start + 1) < 0 ? start : -1;
  };
  return reading.extraction.candidates.some((candidate) =>
    (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).some((ref) => {
      if (ref.sourceRole === 'duplicate_source') return false;
      const source = reading.sourceExcerpts.find((item) => item.localKey === ref.sourceSpanId);
      if (!source || source.pageSourceSpanId !== excerpt.pageSourceSpanId || source.clarity !== 'clear'
        || !['finding', 'instruction'].includes(source.role)) return false;
      const oldStart = uniqueStart(source.quote, excerpt.quote);
      const result = ref.quote ?? source.quote;
      const resultStart = uniqueStart(source.quote, result);
      return oldStart >= 0 && resultStart >= oldStart && resultStart + result.length <= oldStart + excerpt.quote.length;
    }));
}
const metadataRefs = (metadata: ReportMetadataCandidate | null | undefined): string[] => !metadata ? []
  : [...[metadata.reportKind, metadata.title, metadata.organization, metadata.campus, metadata.department,
    metadata.reportNumber, metadata.encounterIdentifier, ...(metadata.sampleIdentifiers ?? []), ...metadata.examItems]
    .filter((item) => item != null).flatMap((item) => item.evidence), ...metadata.times.flatMap((time) => time.evidence)]
    .map((ref) => ref.sourceSpanId);
const findingKeys = (candidate: ObservationCandidate, reading: DirectOriginalReadingResult): string[] =>
  (candidate.sourceBinding?.findingEvidence ?? candidate.evidence.filter((ref) => reading.sourceExcerpts.some((excerpt) =>
    excerpt.localKey === ref.sourceSpanId && ['finding', 'instruction'].includes(excerpt.role))))
    .map((ref) => ref.sourceSpanId);
const sourceAdmissionRepairCode = (code: string): boolean => code.startsWith('source_binding_')
  || code.startsWith('same_source_finding_') || code.startsWith('direct_original_binding_')
  || code === 'direct_original_finding_quote_not_unique' || code === 'direct_original_heading_quote_not_unique'
  || code === 'direct_original_structured_slot_invalid';

/** 只把明确的日期出处、角色和主要时间选择失败称为日期未证实；其他报告问题保留自身诊断。 */
export function directOriginalDateCorrectionReportHoldReason(reportIssues: readonly string[]):
  'DATE_CORRECTION_REPORT_DATE_UNPROVEN' | 'DATE_CORRECTION_REPORT_VALIDATION_FAILED' {
  return reportIssues.some((issue) => issue === 'report_metadata_date_evidence_unverified'
    || issue === 'report_metadata_date_role_unverified'
    || issue === 'report_metadata_primary_clinical_time_invalid'
    || issue === 'direct_original_primary_clinical_time_required'
    || issue === 'direct_original_primary_clinical_time_invalid')
    ? 'DATE_CORRECTION_REPORT_DATE_UNPROVEN' : 'DATE_CORRECTION_REPORT_VALIDATION_FAILED';
}

/** 目录只告知已有节点，不授权改写；目标主体仍只在 TARGET_ITEMS 中出现一次。 */
export function repairReadOnlyContext(reading: DirectOriginalReadingResult, prepared: PreparedOriginalModelInput,
  targets: DirectOriginalRepairTarget[], preview: DirectOriginalAdmissionPreview | null,
  mappedSourceIds: ReadonlyMap<string, string>): { context: DirectOriginalRepairReadOnlyContext;
    refinementTargets: DirectOriginalSourceRefinementReview['refinementTargets'] } {
  const targetIds = new Set(targets.map((target) => target.targetId));
  const targetPageIds = new Set(targets.filter((target) => target.nodeType === 'page').map((target) => target.targetId));
  const excerptsByKey = new Map(reading.sourceExcerpts.map((excerpt) => [excerpt.localKey, excerpt]));
  const includedCandidates = new Set<string>();
  const entry = <T extends { localKey: string }>(node: T): RepairReadOnlyNode<T> => targetIds.has(node.localKey)
    ? { localKey: node.localKey, access: 'authorized_target', targetId: node.localKey }
    : { localKey: node.localKey, access: 'immutable_non_target', value: node };
  const targetPages = prepared.manifest.spans.filter((span) => targetPageIds.has(span.id)).map((page) => ({
    pageSourceSpanId: page.id,
    candidates: reading.extraction.candidates.filter((candidate) => findingKeys(candidate, reading).some((key) =>
      excerptsByKey.get(key)?.pageSourceSpanId === page.id)).map((candidate) => {
      includedCandidates.add(candidate.localKey);
      return entry(candidate);
    })
  }));
  // 必要引用闭包跨页保留日期、栏目和检查条件，不展开其他页的无关候选或摘录。
  const referencedKeys = new Set(reading.extraction.candidates.filter((candidate) => includedCandidates.has(candidate.localKey)
    || targets.some((target) => target.nodeType === 'candidate' && target.targetId === candidate.localKey)).flatMap(refKeys));
  for (const target of targets) {
    if (target.nodeType === 'excerpt') referencedKeys.add(target.targetId);
    if (target.nodeType === 'page') for (const item of reading.pageReadings.find((page) => page.sourceSpanId === target.targetId)?.resultInventory ?? []) {
      referencedKeys.add(item.sourceSpanId);
      for (const ref of item.classification?.evidence ?? []) referencedKeys.add(ref.sourceSpanId);
      if (item.classification?.duplicateSourceSpanId) referencedKeys.add(item.classification.duplicateSourceSpanId);
    }
    if (target.nodeType === 'metadata') for (const key of metadataRefs(reading.extraction.reportMetadata)) referencedKeys.add(key);
    if (target.nodeType === 'subject') for (const ref of reading.extraction.subject.evidence) referencedKeys.add(ref.sourceSpanId);
  }
  const comparison = buildDirectOriginalRepairComparison({ reading, originalSha256: prepared.originalSha256,
    sourceObjectId: prepared.manifest.sourceObjectId, targets, mappedSourceIds, preview,
    reservedLocalKeys: [...new Set([...prepared.manifest.spans.map((span) => span.id),
      ...reading.pageReadings.map((page) => page.sourceSpanId), ...reading.sourceExcerpts.map((excerpt) => excerpt.localKey),
      ...reading.extraction.candidates.map((candidate) => candidate.localKey), 'subject', 'metadata'])] });
  return { context: { schemaVersion: 1, targetPages,
    referencedExcerpts: reading.sourceExcerpts.filter((excerpt) => referencedKeys.has(excerpt.localKey)).map(entry),
    // 所有原页和既有短key都保留占位，含目录外的节点；新补漏不能撞上不可见的非目标。
    ...comparison.context }, refinementTargets: comparison.refinementTargets };
}

/** 这里只映射应用分配的来源ID，不变更数值、单位、日期、原文或临床条件。 */
function mapSourceIds<T>(value: T, ids: Map<string, string>): T {
  if (Array.isArray(value)) return value.map((item) => mapSourceIds(item, ids)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    key === 'sourceSpanId' && typeof item === 'string' ? ids.get(item) ?? item : mapSourceIds(item, ids)])) as T;
}

function materialize(reading: DirectOriginalReadingResult, prepared: PreparedOriginalModelInput,
  current: SourceManifest, excerptReceipts: Record<string, Receipt>, modelId = DIRECT_ORIGINAL_MODEL_ID,
  pdfTextLocations?: ReadonlyMap<string, PdfTextLocation>) {
  const parents = new Map(prepared.manifest.spans.map((span) => [span.id, span]));
  const inputKinds = new Map(prepared.unitMappings.map((unit) => [unit.sourceSpanId, unit.inputKind]));
  const ids = new Map<string, string>();
  const excerpts = reading.sourceExcerpts.map((excerpt): SourceSpan => {
    const parent = parents.get(excerpt.pageSourceSpanId);
    const receipt = excerptReceipts[excerpt.localKey];
    if (!parent || !receipt || !inputKinds.has(parent.id)) throw new Error('DIRECT_ORIGINAL_EXCERPT_SCOPE_INVALID');
    const pdfTextLocation = pdfTextLocations?.get(excerpt.localKey);
    const id = `model-original-${stableHash({ documentId: reading.documentId, originalSha256: prepared.originalSha256,
      parentId: parent.id, localKey: excerpt.localKey, receipt, quote: excerpt.quote, role: excerpt.role,
      ...(pdfTextLocation ? { pdfTextLocation } : {}) }).slice(0, 40)}`;
    ids.set(excerpt.localKey, id);
    return { id, documentId: reading.documentId, spanKind: 'block', page: parent.page,
      blockId: `model-original-excerpt:${parent.id}`, lineStart: null, lineEnd: null, quote: excerpt.quote,
      readability: excerpt.clarity === 'clear' ? 'clear' : 'partial', modelEvidence: {
        version: 1, engine: 'codex-original-reading-v1', modelId,
        ...receipt, originalSha256: prepared.originalSha256, originalSourceObjectId: prepared.manifest.sourceObjectId,
        parentSourceSpanId: parent.id, inputKind: receipt.inputKind ?? inputKinds.get(parent.id)!, role: excerpt.role, clarity: excerpt.clarity,
        ...(pdfTextLocation ? { pdfTextLocation } : {}) } };
  });
  const spans = [...current.spans];
  for (const excerpt of excerpts) if (!spans.some((span) => span.id === excerpt.id)) spans.push(excerpt);
  return { manifest: { ...current, spans }, extraction: mapSourceIds(reading.extraction, ids), ids };
}

function normalizedName(name: string): string { return name.normalize('NFKC').replace(/[\s·•・]/gu, '').toLocaleLowerCase('zh-CN'); }
function userAssignedSubject(bundle: DocumentExtractionBundle): boolean {
  return bundle.personAssignmentBasis === 'user_selected' || bundle.personAssignmentBasis === 'identity_confirmed';
}
/** 原件身份识别与成员归属分开保留，明确选择成员不能成为模型抄写姓名的答案。 */
function reportedIdentityState(reading: DirectOriginalReadingResult, bundle: DocumentExtractionBundle): 'trusted' | 'conflict' | 'unproven' {
  const subject = reading.extraction.subject;
  if (subject.confidence === 'uncertain') return 'unproven';
  if (subject.confidence === 'absent') return 'unproven';
  if (!subject.reportedName || !subject.evidence.length) return 'unproven';
  const refs = subject.evidence.map((ref) => reading.sourceExcerpts.find((excerpt) => excerpt.localKey === ref.sourceSpanId));
  // 模型负责识别患者与工作人员角色，程序不凭“审核”关键词掩盖明确异名。
  if (refs.some((ref) => !ref || ref.clarity !== 'clear' || ref.role !== 'identity')) return 'unproven';
  const accepted = [bundle.personDisplayName, bundle.confirmedReportedName, ...bundle.confirmedPersonAliases]
    .filter((name): name is string => Boolean(name)).map(normalizedName);
  return accepted.includes(normalizedName(subject.reportedName)) ? 'trusted' : 'conflict';
}
function identityState(reading: DirectOriginalReadingResult, bundle: DocumentExtractionBundle): 'trusted' | 'conflict' | 'unproven' {
  if (userAssignedSubject(bundle)) return 'trusted';
  if (reading.extraction.subject.confidence === 'absent' && bundle.personAssignmentBasis === 'folder_binding') return 'trusted';
  return reportedIdentityState(reading, bundle);
}

function observation(candidate: ObservationCandidate, acceptanceId: string, documentId: string,
  manifest: SourceManifest): PublishFactsInput['observations'][number] {
  // 栏目、发现和解释条件都是模型明示的来源；正式记录汇合完整引用，不要求在 evidence 中重复填写。
  // 按完整引用去重，不能因同一来源ID就丢掉不同引文、重复来源角色或重复依据。
  const references: ObservationCandidate['evidence'] = [...candidate.evidence, ...(candidate.sourceBinding?.headingEvidence ?? []),
    ...(candidate.sourceBinding?.findingEvidence ?? []), ...observationStructuredSlotEvidence(candidate), ...(candidate.clinicalContext?.conditions ?? [])];
  const evidence = [...new Map(references.map((ref) => [stableHash({ sourceSpanId: ref.sourceSpanId,
      quote: ref.quote, sourceRole: ref.sourceRole, duplicateBasis: ref.duplicateBasis }), ref])).values()];
  // 主来源必须是已核验的结果/医生原话，不按general evidence的数组顺序选标题或日期。
  const primary = (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).find((ref) =>
    ref.sourceRole !== 'duplicate_source' && manifest.spans.some((span) => span.id === ref.sourceSpanId
      && span.modelEvidence && ['finding', 'instruction'].includes(span.modelEvidence.role)));
  if (!primary) throw new Error('DIRECT_ORIGINAL_PRIMARY_FINDING_REQUIRED');
  const abnormalFlag = normalizedDirectOriginalAbnormalFlag(candidate.reportedAbnormalFlag) ?? 'unknown';
  return { conceptKey: candidate.originalName, originalName: candidate.originalName,
    modelStandardNameCandidate: candidate.standardNameCandidate, rawText: candidate.value.rawText ?? '',
    valueKind: candidate.value.kind, decimalValue: candidate.value.kind === 'numeric' ? candidate.value.decimal : null,
    qualifier: candidate.value.kind === 'numeric' ? candidate.value.comparator
      : candidate.value.kind === 'qualitative' ? candidate.value.category : null,
    unit: candidate.unitRaw, referenceRange: candidate.referenceRangeRaw, clinicalDate: candidate.clinicalDate,
    abnormalFlag, documentId, sourceSpanId: primary.sourceSpanId, acceptanceId,
    specimen: candidate.specimen, method: candidate.method, bodySite: candidate.bodySite,
    clinicalContext: candidate.clinicalContext ?? null, evidence,
    sourceBinding: candidate.sourceBinding, candidate };
}

/** 原件读取、有限复核和有来源的事实接纳。 */
export class DirectOriginalExtractionPipeline {
  constructor(private readonly store: WorkspaceStore, private readonly runtime: StructuredRuntime,
    private readonly executionGuard?: JobExecutionGuard,
    private readonly options: { prepareOriginal?: typeof prepareDirectOriginalReport; maxContextBytes?: number;
      tokenLimits?: ModelTokenLimits;
      verifyOriginalPages?: boolean;
      semanticReviewPolicy?: 'legacy' | 'model';
      repartitionTimedOutApiGroups?: boolean;
      modelId?: string;
      withSerializedFinalization?: WithSerializedDirectOriginalFinalization } = {}) {}

  private get modelId(): string {
    return this.options.modelId ?? DIRECT_ORIGINAL_MODEL_ID;
  }

  private fitsTokens(stage: 'P01' | 'P03', prompt: string, outputSchema: Record<string, unknown>,
    images: PreparedOriginalModelInput['imageMappings']): boolean {
    const limits = this.options.tokenLimits;
    return !limits || requestFitsTokenBudget(requestTokenBudget(limits, stage), { prompt, outputSchema }, images);
  }

  private async reviewPages(documentId: string, signature: string, state: ReadingCheckpoint,
    prepared: PreparedOriginalModelInput, phase: 'before' | 'after'): Promise<VisualPageReview[]> {
    if (this.options.verifyOriginalPages === false) return [];
    const results: VisualPageReview[] = [];
    state.visualReviews ??= {};
    for (const image of prepared.imageMappings) {
      this.guard(documentId);
      const request = visualPageInput(state.reading, prepared, image.sourceSpanId);
      const prior: VisualReviewCheckpoint | undefined = state.visualReviews[`before:${image.sourceSpanId}`];
      // 未改动原页的相同完整输入复用已核回执；修改过的页最多再独立核对一次。
      const key = phase === 'after' && prior?.requestHash === request.inputHash ? `before:${image.sourceSpanId}` : `${phase}:${image.sourceSpanId}`;
      let saved = state.visualReviews[key];
      if (saved && saved.requestHash !== request.inputHash) throw new Error('DIRECT_ORIGINAL_VISUAL_REVIEW_SCOPE_CHANGED');
      if (saved?.rejected) throw new Error(saved.rejected.reason);
      if (!saved?.response) {
        if ((saved?.attempts ?? 0) >= 3) throw new Error('DIRECT_ORIGINAL_VISUAL_REVIEW_EXHAUSTED');
        saved = { requestHash: request.inputHash, attempts: (saved?.attempts ?? 0) + 1 };
        state.visualReviews[key] = saved;
        this.saveCheckpoint(documentId, signature, state);
        const response = await this.runTurn(documentId, 'review_original_page', {
          prompt: assertDirectOriginalPromptBudget(buildVisualPagePrompt(request), this.options.maxContextBytes),
          imagePaths: [request.imagePath], outputSchema: visualReviewOutputSchema(request),
          allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS }, request.inputHash);
        this.guard(documentId);
        let output: VisualPageReview;
        try { output = validateVisualPageReview(response.output, request); }
        catch {
          // 完整但越界的回包不是传输失败；保留原回执，重入不得重新发送来掩盖它。
          saved.rejected = { ...response, reason: 'DIRECT_ORIGINAL_VISUAL_REVIEW_SCOPE_INVALID' };
          this.saveCheckpoint(documentId, signature, state);
          throw new Error('DIRECT_ORIGINAL_VISUAL_REVIEW_SCOPE_INVALID');
        }
        // stableHash 使用规范字段顺序；重启后的 schema 解码也必须得到同一回执摘要。
        saved.response = { output, threadId: response.threadId, turnId: response.turnId,
          transmissionId: response.transmissionId, inputSignature: response.inputSignature };
        saved.responseHash = stableHash(saved.response);
        this.saveCheckpoint(documentId, signature, state);
      }
      this.store.assertOriginalVisualReceipt({ guard: this.guard(documentId), documentId, ...saved.response!,
        outputHash: stableHash(saved.response!.output) });
      results.push(validateVisualPageReview(saved.response!.output, request));
    }
    return results;
  }

  private async reviewPolarity(documentId: string, signature: string, state: ReadingCheckpoint,
    prepared: PreparedOriginalModelInput, validation: ReturnType<DirectOriginalExtractionPipeline['validate']>) {
    if (this.options.verifyOriginalPages === false) return;
    state.blindPolarityReviews ??= {};
    for (const image of prepared.imageMappings) {
      if (!needsBlindPolarityReview(state.reading, image.sourceSpanId)) continue;
      this.guard(documentId);
      const request = blindPolarityPageInput(prepared, image.sourceSpanId);
      let saved = state.blindPolarityReviews[image.sourceSpanId];
      if (saved && saved.requestHash !== request.inputHash) throw new Error('DIRECT_ORIGINAL_BLIND_POLARITY_SCOPE_CHANGED');
      if (saved?.rejected) throw new Error(saved.rejected.reason);
      if (!saved?.response) {
        if ((saved?.attempts ?? 0) >= 3) throw new Error('DIRECT_ORIGINAL_BLIND_POLARITY_EXHAUSTED');
        saved = { requestHash: request.inputHash, attempts: (saved?.attempts ?? 0) + 1 };
        state.blindPolarityReviews[image.sourceSpanId] = saved;
        this.saveCheckpoint(documentId, signature, state);
        const schema = blindPolaritySchema.extend({ documentId: z.literal(documentId),
          pageSourceSpanId: z.literal(image.sourceSpanId), inputHash: z.literal(request.inputHash) });
        const response = await this.runTurn(documentId, 'review_original_page', {
          prompt: buildBlindPolarityPrompt(request), imagePaths: [request.imagePath],
          outputSchema: z.toJSONSchema(schema, { target: 'draft-7' }), allowWebSearch: false,
          timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS }, request.inputHash);
        this.guard(documentId);
        try { saved.response = { ...response, output: validateBlindPolarityReview(response.output, request) }; }
        catch {
          saved.rejected = { ...response, reason: 'DIRECT_ORIGINAL_BLIND_POLARITY_SCOPE_INVALID' };
          this.saveCheckpoint(documentId, signature, state);
          throw new Error(saved.rejected.reason);
        }
        this.saveCheckpoint(documentId, signature, state);
      }
      this.store.assertOriginalVisualReceipt({ guard: this.guard(documentId), documentId, ...saved.response!,
        outputHash: stableHash(saved.response!.output) });
      const review = validateBlindPolarityReview(saved.response!.output, request);
      // 修复前后复用同一个不含候选的真实盲读回执；不为追求一致反复读取原页。
      this.applyVisualDiagnostic(validation, state.reading, blindPolarityDiagnostics(review, state.reading), image.sourceSpanId);
    }
  }

  private applyVisualDiagnostic(validation: ReturnType<DirectOriginalExtractionPipeline['validate']>,
    reading: DirectOriginalReadingResult, result: ReturnType<typeof visualReviewDiagnostics>, pageId: string) {
    validation.validationDiagnostics.push(...result.diagnostics);
    if (result.diagnostics.some(item => item.reasonCode === 'direct_original_visual_metadata_unverified')) {
      validation.reportIssues.push('direct_original_visual_metadata_unverified');
    }
    for (const failure of result.failures) {
      const existing = validation.candidateFailures.find(item => item.candidate.localKey === failure.candidateKey);
      if (existing) existing.reasons = [...new Set([...existing.reasons, failure.reason])];
      else validation.candidateFailures.push({ candidate: reading.extraction.candidates.find(item => item.localKey === failure.candidateKey)!, reasons: [failure.reason] });
    }
    if (result.gap) {
      validation.gapPageIds = [...new Set([...validation.gapPageIds, pageId])];
      validation.reportIssues = [...new Set([...validation.reportIssues, 'direct_original_visual_coverage_incomplete'])];
    }
  }

  private applyVisualReview(validation: ReturnType<DirectOriginalExtractionPipeline['validate']>,
    reading: DirectOriginalReadingResult, reviews: VisualPageReview[]) {
    for (const review of reviews) {
      this.applyVisualDiagnostic(validation, reading, visualReviewDiagnostics(review, reading), review.pageSourceSpanId);
    }
  }

  private guard(documentId: string): JobExecutionGuard {
    if (!this.executionGuard) throw new Error('DIRECT_ORIGINAL_EXECUTION_GUARD_REQUIRED');
    // 生命周期门禁必须先于任何 SQLite 读取；旧工作区的迟到回调不能靠数据库报错来停止。
    if (!this.store.isOpen()) throw new Error('WORKSPACE_CLOSED');
    this.store.assertJobExecutionActive(this.executionGuard, documentId);
    this.store.getJobReportSupplementScope(this.executionGuard, documentId);
    return this.executionGuard;
  }

  private async finalize(documentId: string, operation: () => Promise<ExtractionPipelineResult>): Promise<ExtractionPipelineResult> {
    const guarded = async () => {
      // 等待同成员前一份接纳期间任务可能被取消；拿到锁后必须重新检查，不能继续发送 P03 或保存结果。
      this.guard(documentId);
      return operation();
    };
    return this.options.withSerializedFinalization ? this.options.withSerializedFinalization(guarded) : guarded();
  }

  private async runTurn(documentId: string, stage: string, input: Parameters<StructuredRuntime['runStructuredTurn']>[0],
    signatureOverride?: string, decodeOutput?: (output: unknown) => unknown) {
    const guard = this.guard(documentId);
    const transmissionId = this.store.beginAiTransmission({ guard, documentId, stage });
    const inputSignature = signatureOverride ?? stableHash(input);
    let transmissionFinished = false;
    try {
      const localizedReading = input.prompt.startsWith('# DIRECT_ORIGINAL_P03\n')
        && input.prompt.includes('\nP03_NATIVE_ROW_REGION_PROOF=');
      const result = await this.runtime.runStructuredTurn({ ...input, recoveryDocumentId: documentId,
        ...(stage === 'extract' || localizedReading ? { originalReadingDocumentId: documentId } : {}) });
      this.guard(documentId);
      receiptSchema.parse({ threadId: result.threadId, turnId: result.turnId });
      let canonical: unknown;
      try { canonical = decodeOutput ? decodeOutput(result.output)
        : stage === 'repair_extraction' ? decodeDirectOriginalRepair(result.output) : decodeDirectOriginalReading(result.output); }
      catch { /* 不合法回包保留正常传输状态，但不能产生来源补齐证明。 */ }
      if (stage === 'review_original_page') {
        const visual = visualPageReviewSchema.safeParse(result.output);
        const polarity = blindPolaritySchema.safeParse(result.output);
        this.store.finishOriginalVisualTransmission({ guard, documentId, transmissionId, inputSignature,
          outputHash: stableHash(visual.success ? visual.data : polarity.success ? polarity.data : result.output),
          threadId: result.threadId, turnId: result.turnId });
      }
      else if (canonical) this.store.finishDirectOriginalTransmission({ guard, documentId, transmissionId, inputSignature,
        outputHash: stableHash(canonical), threadId: result.threadId, turnId: result.turnId,
        proofVersion: 'direct-original-source-refinement-v1' });
      else this.store.finishAiTransmission(transmissionId, 'completed');
      transmissionFinished = true;
      // 统计由任务运行器独立记录。提取断点只持久化核验回包所需的字段。
      return { threadId: result.threadId, turnId: result.turnId, output: result.output, transmissionId, inputSignature };
    } catch (error) {
      // 守住原始失败；未实际发出的派发暂停撤销占位，其余中断统一收敛为 unknown，避免残留 sending。
      if (!transmissionFinished && this.store.isOpen()) try {
        if (error instanceof Error && (['CODEX_REQUEST_DISPATCH_PAUSED', 'JOB_RUNNER_STOPPED', DEVICE_SLEEP_BEFORE_SEND].includes(error.message)
          || input.resumeOnly && error.message === 'CODEX_REVIEW_REPARTITION_REQUIRED')) {
          this.store.cancelUnsentAiTransmission(transmissionId);
        } else if (imageGroupCapacityFailure(error) || isStructuredOutputFailure(error)) {
          // 已确认空回包、格式错误或输出截断，与发送状态未知分开；没有结构化证明。
          this.store.finishAiTransmission(transmissionId, 'completed');
        } else {
          this.store.finishAiTransmission(transmissionId, 'unknown');
        }
      } catch { /* 传输已关闭或清理本身失败时，不用二次关闭异常掩盖原始原因。 */ }
      throw error;
    }
  }

  private async runScopedImageTurn(documentId: string, signature: string, stage: 'extract' | 'repair_extraction',
    prompt: string, outputSchema: Record<string, unknown>, images: PreparedOriginalModelInput['imageMappings'],
    decodeOutput?: (output: unknown) => unknown) {
    const requestSignature = scopedImageTurnSignature(signature, stage, prompt, outputSchema, images);
    const guard = this.guard(documentId);
    const cached = this.store.getExtractionChunkCheckpoint(guard, documentId, requestSignature);
    const saved = cached ? scopedTurnCheckpointSchema.parse(cached.output) : null;
    if (saved?.status === 'returned') {
      if (saved.response.inputSignature !== requestSignature || stableHash(saved.response) !== saved.responseHash) {
        throw new Error('DIRECT_ORIGINAL_IMAGE_GROUP_CHECKPOINT_INVALID');
      }
      return saved;
    }
    if (saved && saved.status !== 'ready' && saved.status !== 'sending') return saved;
    const save = (state: ScopedTurnCheckpoint) => {
      const receipt = state.status === 'returned' ? state.response : undefined;
      this.store.saveExtractionChunkCheckpoint({ guard: this.guard(documentId), documentId,
        signature: requestSignature, chunkIndex: 0, output: state, threadId: receipt?.threadId ?? '',
        turnId: receipt?.turnId ?? '', extractionTurnId: receipt?.turnId ?? '' });
      return state;
    };
    const resumeOnly = saved?.status === 'sending';
    if (!resumeOnly && (!imageGroupRequestFits(prompt, outputSchema, images, this.options.maxContextBytes ?? DIRECT_ORIGINAL_PROMPT_MAX_BYTES)
      || !this.fitsTokens(stage === 'extract' ? 'P01' : 'P03', prompt, outputSchema, images))) {
      // 本地规划会随端点配置改变，不把未发送的请求记成永久失败。
      return { status: 'capacity' as const };
    }
    if (!resumeOnly) save({ status: 'sending' });
    try {
      const response = await this.runTurn(documentId, stage, { prompt, outputSchema, imagePaths: images.map(image => image.path),
        allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS, ...(resumeOnly ? { resumeOnly } : {}) }, requestSignature, decodeOutput);
      return save({ status: 'returned', response, responseHash: stableHash(response) });
    } catch (error) {
      if (!this.store.isOpen()) throw error;
      this.guard(documentId);
      if (error instanceof Error && ['CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED'].includes(error.message)) {
        return save({ status: 'output_limit' });
      }
      if (imageGroupCapacityFailure(error)) return save({ status: 'capacity' });
      if (isStructuredOutputFailure(error)) return save({ status: 'invalid' });
      if (error instanceof Error && (resumeOnly && error.message === 'CODEX_REVIEW_REPARTITION_REQUIRED'
        || this.options.repartitionTimedOutApiGroups && error.message === 'CODEX_TURN_TIMEOUT')) {
        // 直连接口超时后没有可查询的回包。保留未知传输，后续只处理更小的原页范围。
        return save({ status: 'unknown' });
      }
      // 明确未发送、网关已拒绝或本机已中止直连时，续跑同一原页包。已发的中止仍占传输预算。
      if (!resumeOnly && (getCodexTurnFailureDetails(error)?.modelBusy || error instanceof Error
        && ['CODEX_REQUEST_DISPATCH_PAUSED', 'CODEX_RATE_LIMITED', 'CODEX_QUOTA_EXHAUSTED', 'JOB_RUNNER_STOPPED',
          DEVICE_SLEEP_BEFORE_SEND, DEVICE_SLEEP_DIRECT_API_ABORTED].includes(error.message))) {
        save({ status: 'ready' });
      }
      throw error;
    }
  }

  private async prepareNativeRowRegion(documentId: string, pageId: string, prepared: PreparedOriginalModelInput,
    originalPath: string) {
    const image = prepared.imageMappings.find(item => item.sourceSpanId === pageId && !item.rowBand);
    if (!image || prepared.manifest.mediaType !== 'application/pdf') return;
    this.guard(documentId);
    const proof = await proveDirectOriginalPdfPageText(readFileSync(originalPath), image.page).catch(() => undefined);
    const region = planNativePdfRowRegion(proof);
    if (!region || region.originalSha256 !== prepared.originalSha256) return;
    const turn = await buildNativeRowRegionTurn(image, region, documentId, prepared.manifest.sourceObjectId,
      prepared.totalUnits, prepared.tempRoot).catch(() => undefined);
    return turn && { ...turn, region };
  }

  private async recoverNativeRowRegion(documentId: string, signature: string, base: DirectOriginalReadingResult,
    plan: NonNullable<Awaited<ReturnType<DirectOriginalExtractionPipeline['prepareNativeRowRegion']>>>) {
    const pageId = plan.image.sourceSpanId;
    const decode = (output: unknown) => {
      const restored = this.options.repartitionTimedOutApiGroups
        ? bindDirectOriginalApiRequest(plan.prompt, readingOutputSchema, documentId).restore(output) : output;
      return decodeDirectOriginalReading(restored);
    };
    const pageTurn = stableHash([signature, 'native_row_region_v1', pageId]);
    const requestSignature = scopedImageTurnSignature(pageTurn, 'repair_extraction', plan.prompt, readingOutputSchema, [plan.image]);
    const intentSignature = stableHash([pageTurn, 'native_row_region_intent_v1']);
    const guard = this.guard(documentId);
    const intent = this.store.getExtractionChunkCheckpoint(guard, documentId, intentSignature);
    if (intent && intent.output !== requestSignature) return;
    if (!intent) this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: intentSignature, chunkIndex: 0,
      output: requestSignature, threadId: '', turnId: '', extractionTurnId: '' });
    const result = await this.runScopedImageTurn(documentId, pageTurn,
      'repair_extraction', plan.prompt, readingOutputSchema, [plan.image], decode);
    if (result.status !== 'returned') return;
    let decoded;
    try {
      decoded = decode(result.response.output);
      verifyImageReadingGroup(documentId, decoded, [pageId]);
    } catch { return; }
    const checked = bindNativePdfRowRegion(bindDirectOriginalSlotPageReferences(decoded), pageId, plan.region);
    const merged = checked && mergeNativeRowRegionRecovery(base, checked, pageId, plan.region.rows.length);
    if (!merged) return;
    const receipt = { threadId: result.response.threadId, turnId: result.response.turnId, inputKind: 'image' as const };
    return { ...merged, receipt, review: { policy: 'model_semantics_v1' as const, readingHash: stableHash(merged.reading),
      inputHash: result.response.inputSignature, outputHash: stableHash(decoded), threadId: receipt.threadId, turnId: receipt.turnId,
      transmissionId: result.response.transmissionId, targetIds: [pageId], pageSourceSpanIds: [pageId], candidateKeys: merged.candidateKeys } };
  }

  private async bindReviewedNativeRows(documentId: string, prepared: PreparedOriginalModelInput,
    image: DirectOriginalImageMapping, reading: DirectOriginalReadingResult, repair: DirectOriginalReadingRepair) {
    const pageId = image.sourceSpanId;
    if (prepared.manifest.mediaType !== 'application/pdf' || image.rowBand
      || !prepared.manifest.spans.some(span => span.id === pageId && span.page === image.page)) return;
    const findings = reviewedNativeRowFindings(reading, repair, pageId);
    if (!findings) return;
    const bundle = this.store.getDocumentExtractionBundle(documentId);
    const reported = reportedIdentityState(reading, bundle);
    const subject = reading.extraction.subject;
    if (identityState(reading, bundle) !== 'trusted' || reported !== 'trusted'
      && !(subject.confidence === 'absent' && subject.reportedName === null && subject.evidence.length === 0)) return;
    const otherRefs = new Set([...subject.evidence.map(ref => ref.sourceSpanId), ...metadataRefs(reading.extraction.reportMetadata)]);
    if (findings.some(finding => otherRefs.has(finding.localKey))) return;
    const original = this.store.getDocumentOriginalSource(documentId);
    if (original.documentId !== documentId || original.personId !== bundle.personId || original.mediaType !== 'application/pdf'
      || original.sourceObjectId !== prepared.manifest.sourceObjectId || original.sha256 !== prepared.originalSha256) return;
    this.guard(documentId);
    const proof = await Promise.resolve().then(() =>
      proveDirectOriginalPdfPageText(readFileSync(original.sourcePath), image.page)).catch(() => undefined);
    this.guard(documentId);
    const region = planNativePdfRowRegion(proof);
    if (region?.originalSha256 === prepared.originalSha256 && region.page === image.page) {
      return bindReviewedNativePdfRows(reading, pageId, region, findings);
    }
  }

  private async reviewImageGroup(documentId: string, signature: string, prepared: PreparedOriginalModelInput,
    images: PreparedOriginalModelInput['imageMappings'], sourcePackage: Record<string, unknown>, initial?: ImageGroupInitial,
    compactInitial = false):
    Promise<{ group: ImageReadingGroup; incomplete: string[] } | { reason: ScopedGroupFailure; initial?: ImageGroupInitial }> {
    const pages = images.map(image => image.sourceSpanId);
    const allowed = new Set(pages);
    const units = prepared.unitMappings.filter(unit => allowed.has(unit.sourceSpanId));
    const scopedSource = { ...sourcePackage, completeOriginal: false, readingScope: 'fresh_image_group',
      allowedPageSourceSpanIds: pages, units,
      images: images.map(({ path: _path, ...image }, imageIndex) => ({ ...image, imageIndex })) };
    const reviewSource = { ...scopedSource,
      images: scopedSource.images.map(({ rowBand: _rowBand, ...image }) => image) };
    const scopedPrepared = { ...prepared, unitMappings: units, imageMappings: images, imagePaths: images.map(image => image.path),
      manifest: { ...prepared.manifest, spans: prepared.manifest.spans.filter(span => allowed.has(span.id)) } };
    const layouts = new Map(prepared.pdfPageTexts?.flatMap(({ page, layout }) => {
      const image = images.find(item => item.page === page);
      return image && layout ? [[image.sourceSpanId, layout] as const] : [];
    }));
    const rowBand = images[0]?.rowBand;
    const layout = rowBand && layouts.get(pages[0]!);
    const bandRows = rowBand && layout?.rows.slice(rowBand.firstRow, rowBand.endRow);
    const rowBaselines = bandRows ? new Map([[pages[0]!, new Set(bandRows.map(row => row.baseline))]]) : undefined;
    const visibleLayouts = layout && bandRows ? new Map([[pages[0]!, { ...layout, rows: bandRows }]]) : layouts;
    const scopeNote = (rowBand ? '本轮图片是原页的一个连续行段。只盘点随附行段的结果，沿用该物理原页编号。只引行段内能看到的字句和条件。\n' : '')
      + (rowBand?.header ? ROW_BAND_HEADER_GUIDE : '');
    // 扫描行段先读候选，独立复核再按实物核对完整清单。
    const deferInventory = compactInitial || Boolean(rowBand && !layout);
    const readPrompt = this.buildImageReadPrompt(scopedSource, prepared, images, '', deferInventory);
    let first = initial?.receipt;
    let reading = initial?.reading;
    let reason: ScopedGroupFailure = 'invalid';
    let capacityRecovery = false;
    for (const retry of deferInventory ? [false] : [false, true]) {
      if (reading) break;
      const prompt = !retry ? readPrompt : capacityRecovery
        ? this.buildImageReadPrompt(scopedSource, prepared, images, '', true)
        : readPrompt.replace('# DIRECT_ORIGINAL_P01\n',
          '# DIRECT_ORIGINAL_P01\n本轮为唯一一次输出格式恢复。只读取随附原页并返回该范围的清单和摘录。\n');
      const result = await this.runScopedImageTurn(documentId, signature, 'extract', prompt, readingOutputSchema, images);
      if (result.status === 'capacity' && !retry && images.length === 1) { capacityRecovery = true; continue; }
      if (result.status === 'capacity' || result.status === 'unknown' || result.status === 'output_limit') return { reason: result.status };
      if (result.status !== 'returned') continue;
      try {
        // 旧断点可能保存了直连接口的原始 JSON。用当前适配器恢复后再验收，不重发已经收到的行段。
        const output = this.options.repartitionTimedOutApiGroups
          ? bindDirectOriginalApiRequest(prompt, readingOutputSchema, documentId).restore(result.response.output)
          : result.response.output;
        const decoded = decodeDirectOriginalReading(output);
        verifyImageReadingGroup(documentId, decoded, pages);
        reading = bindDirectOriginalSlotPageReferences(decoded);
        first = { threadId: result.response.threadId, turnId: result.response.turnId };
        break;
      } catch (error) {
        if (error instanceof Error && error.message === 'DIRECT_ORIGINAL_IMAGE_GROUP_SCOPE_INVALID') reason = 'scope';
        else if (directOriginalStructureFailureReason(error) === 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED') throw error;
      }
    }
    if (!reading || !first) return { reason };
    const initialReading = reading;
    const makeReview = (input: DirectOriginalReadingResult, proven: string[] = [], locations?: Map<string, PdfTextLocation>, legacy = false) => {
      const protectedKeys = new Set([...proven, ...input.extraction.candidates.filter(item => proven.includes(item.localKey)).flatMap(refKeys)]);
      const targets: DirectOriginalRepairTarget[] = [{ targetId: 'subject', nodeType: 'subject' },
        { targetId: 'metadata', nodeType: 'metadata' },
        ...pages.map(targetId => ({ targetId, nodeType: 'page' as const })),
        ...input.extraction.candidates.filter(item => !protectedKeys.has(item.localKey))
          .map(item => ({ targetId: item.localKey, nodeType: 'candidate' as const })),
        ...input.sourceExcerpts.filter(item => !protectedKeys.has(item.localKey))
          .map(item => ({ targetId: item.localKey, nodeType: 'excerpt' as const }))];
      const incomplete = pages.filter(pageId => !input.pageReadings.some(page => page.sourceSpanId === pageId
        && (page.status === 'read' || page.status === 'no_medical_content')));
      const validation = this.validate(input, scopedPrepared, this.store.getDocumentExtractionBundle(documentId),
        Object.fromEntries(input.sourceExcerpts.map(excerpt => [excerpt.localKey, first!])), incomplete, undefined, locations);
      if (proven.length && (validation.state !== 'trusted'
        || validation.candidateFailures.some(failure => protectedKeys.has(failure.candidate.localKey)))) return;
      const request = { schemaVersion: 1, documentId, originalReadingHash: stableHash(input), targets,
        issues: [...new Set([...validation.reportIssues, ...validation.candidateFailures.flatMap(item => item.reasons)])],
        validationDiagnostics: validation.validationDiagnostics.filter(item => !protectedKeys.has(item.targetId)),
        allowedPageSourceSpanIds: pages, reviewPolicy: 'model_semantics_v1' as const };
      const projection = proven.length && !legacy ? projectNativeVerifiedRows(input, proven) : undefined;
      const view = projection?.reading ?? input;
      const { context } = repairReadOnlyContext(view, scopedPrepared, targets, null, new Map());
      if (projection) context.reservedLocalKeys = [...new Set([...context.reservedLocalKeys, ...proven])];
      const packet = sliceDirectOriginalRepairPartition({ reading: view, request, context }, targets);
      const exposed = new Set(packet.context.referencedExcerpts.map(source => source.localKey));
      const baselines = new Set(input.extraction.candidates.filter(candidate => proven.includes(candidate.localKey))
        .flatMap(candidate => candidate.sourceBinding?.findingEvidence.flatMap(ref => {
          const location = locations?.get(ref.sourceSpanId);
          return location && location.top === location.bottom ? [location.top] : [];
        }) ?? []));
      const visibleLayout = images.length === 1 ? visibleLayouts.get(pages[0]!) : undefined;
      const nativeText = projection && visibleLayout && incomplete.length === 0
        ? pendingPdfBandText(visibleLayout, baselines, input.sourceExcerpts.filter(source => exposed.has(source.localKey))) : undefined;
      const originalSource = nativeText ? { ...reviewSource, images: [], nativeText, readingScope: 'selected_pdf_rows' } : reviewSource;
      const reviewScope = nativeText ? '只核对随包提供的原生文字；已核行不会出现在本轮输入中。\n'
        : `${scopeNote}本次只复核随附原页。仅使用本包看得见的身份和日期来源。其他原页由应用另行处理。\n`;
      const missingInventory = view.pageReadings.some(page => page.resultInventory === undefined && (page.status === 'read' || page.status === 'partial'));
      const inventoryNote = missingInventory
        ? '初读暂未生成清单。原件可读时必须为对应页面目标给出 replace，按原文补齐 resultInventory；候选没有改动时仍回 null。\n' : '';
      const reviewPrompt = buildDirectOriginalRepairPrompt(request, originalSource, packet.targetItems, packet.context, Boolean(nativeText))
        .replace('# DIRECT_ORIGINAL_P03\n', `# DIRECT_ORIGINAL_P03\n${reviewScope}${inventoryNote}`)
        + '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE;
      return { request, packet, targets, reviewPrompt, outputSchema: directOriginalFixedReviewWire(request), projection,
        reviewImages: nativeText ? [] : images, validation, incomplete, nativeText };
    };
    type ReviewSetup = NonNullable<ReturnType<typeof makeReview>>;
    let setup = makeReview(reading)!;
    let nativeVerification: ImageReadingGroup['nativeVerification'];
    let completeNativeGroup: ImageReadingGroup | undefined;
    let scheduledBeforeFocus = false;
    let focusedNative: FocusedNativePdfSource | undefined;
    const protectedDates = new Set<string>();
    const saved = (input: typeof setup) => this.store.getExtractionChunkCheckpoint(this.guard(documentId), documentId,
      scopedImageTurnSignature(signature, 'repair_extraction', input.reviewPrompt, input.outputSchema, input.reviewImages));
    const withDatedPdfRows = (setup: ReviewSetup, reading: DirectOriginalReadingResult,
      nativeVerification: ImageReadingGroup['nativeVerification']) => {
      const protectedDates = new Set<string>();
      const dated = verifyNativeDatedPdfRows(reading, layouts, rowBaselines, new Set(nativeVerification?.candidateKeys));
      if (dated) {
        const candidateKeys = [...(nativeVerification?.candidateKeys ?? []), ...dated.candidateKeys];
        const locations = new Map<string, PdfTextLocation>([...Object.entries(nativeVerification?.locations ?? {}), ...dated.locations]);
        const datedReview = makeReview(dated.reading, candidateKeys, locations);
        if (datedReview) {
          setup = datedReview;
          reading = dated.reading;
          nativeVerification = { candidateKeys, locations: Object.fromEntries(locations) };
          for (const source of reading.sourceExcerpts) {
            if (source.role === 'date' && dated.locations.has(source.localKey)) protectedDates.add(source.localKey);
          }
        }
      }
      return { setup, reading, nativeVerification, protectedDates };
    };
    const prepareCrops = () => Promise.all(images.map(input => cropFocusedReviewImage(input, prepared.tempRoot)));
    let cropsForPage: ReturnType<typeof prepareCrops> | undefined;
    const makeFocusedReview = async (setup: ReviewSetup, reading: DirectOriginalReadingResult,
      nativeVerification: ImageReadingGroup['nativeVerification'], protectedDates: ReadonlySet<string>, nativeBand = false) => {
      const { request, packet } = setup;
      const image = images.length === 1 ? images[0] : undefined;
      const visible = image && (nativeBand ? layouts : visibleLayouts).get(image.sourceSpanId);
      const exposed = new Set(packet.context.referencedExcerpts.map(source => source.localKey));
      const excludedRows = new Set(reading.extraction.candidates.filter(candidate => nativeVerification?.candidateKeys.includes(candidate.localKey))
        .flatMap(candidate => candidate.sourceBinding?.findingEvidence.flatMap(ref => {
          const location = nativeVerification?.locations[ref.sourceSpanId];
          return location && location.top === location.bottom ? [location.top] : [];
        }) ?? []));
      const focusedNative = image && visible ? focusedNativePdfSource(image.sourceSpanId, visible, excludedRows,
        reading.sourceExcerpts.filter(source => exposed.has(source.localKey)
          && !protectedDates.has(source.localKey)), nativeBand ? image.rowBand : undefined) : undefined;
      // 旧精简文字的适用范围不能扩大。新请求只有在原件范围可证明时才用文字替代像素。
      const crops = focusedNative ? [] : await (cropsForPage ??= prepareCrops());
      this.guard(documentId);
      const reviewImages = focusedNative ? [] : images.map((input, index) => crops[index]?.image ?? input);
      const source = { ...reviewSource,
        readingScope: focusedNative ? 'selected_pdf_rows' : 'fresh_image_group',
        units: focusedNative ? units.map(unit => ({ ...unit, inputKind: 'native_text' })) : units,
        images: reviewImages.map(({ path: _path, rowBand: _rowBand, ...metadata }, imageIndex) => ({ ...metadata, imageIndex })),
        ...(focusedNative ? { nativeText: focusedNative.nativeText } : {}) };
      const focusProof = focusedNative ? { nativeTextRowGroups: focusedNative.rowGroups,
        ...(nativeBand && image?.rowBand ? { nativeTextBand: image.rowBand } : {}),
        ...(protectedDates.size ? { nativeDatePositions: Object.fromEntries([...protectedDates].map(key =>
          [key, nativeVerification!.locations[key]])) } : {}) }
        : { imageCrops: crops.flatMap((crop, imageIndex) => crop ? [{ imageIndex, ...crop.proof }] : []),
          ...(image && visible?.pageHeight && excludedRows.size ? {
            verifiedPdfRows: { pageSourceSpanId: image.sourceSpanId, pageHeight: visible.pageHeight, baselines: [...excludedRows] }
          } : {}) };
      const focusNote = focusedNative
        ? '本轮只有本原页的可见原生文字。空行分开的文字组在原页不同位置，不能跨组拼引文。nativeTextRowGroups 按组给出原页每行的纵坐标及各列的横坐标。保留标题、日期、条件、列头及所有待核行，已核行在本地清单。把剩余可见行逐项盘点；只能补入实际提供的原文字句。\n'
        : `${scopeNote}只核对本包的原页像素及授权目标。imageCrops 标明裁图在原页的范围和来源；裁图保留该范围的全部可见内容。仅使用本次可见的身份、日期和表头。\n`;
      const inventoryNote = reading.pageReadings.some(page => page.resultInventory === undefined
        && (page.status === 'read' || page.status === 'partial'))
        ? '初读暂未生成清单。原件可读时为该页给出 replace，按原文补齐 resultInventory。\n' : '';
      const candidates = reading.extraction.candidates;
      const tableNote = image && !image.rowBand && !visible && request.validationDiagnostics.some(diagnostic =>
        diagnostic.reasonCode === 'direct_original_structured_slot_invalid' && candidates.some(candidate =>
          candidate.localKey === diagnostic.targetId && candidate.sourceBinding?.structuredSlot?.kind === 'table_cell'))
        ? '原图是同一张连续数值表时，每张表用对应页面目标的新 context 摘录记录实际列头和连续行。列之间用制表符，保留空单元格、参考区间和印刷方法。已有结果各字段正确时保留原候选。\n' : '';
      const dateNote = protectedDates.size ? '下列日期来源已按原表坐标核对，替换 metadata 时保留其原值、角色、精度和引用：'
        + `${[...protectedDates].join('、')}。\n` : '';
      const rowsNote = !focusedNative && 'verifiedPdfRows' in focusProof
        ? 'verifiedPdfRows 标明已核的 PDF 原页行基线。新增清单及候选时跳过这些行，应用会在本地保留。\n' : '';
      const headerNote = nativeBand && focusedNative && image?.rowBand?.header
        ? '第一组是本页较早位置的表头，仅用来解释下方各组的列。盘点只包含余下的当前行段。\n' : '';
      const reviewPrompt = buildDirectOriginalRepairPrompt(request, source, packet.targetItems, packet.context, Boolean(focusedNative))
        .replace('# DIRECT_ORIGINAL_P03\n', `# DIRECT_ORIGINAL_P03\n${focusNote}${headerNote}${inventoryNote}${dateNote}${rowsNote}`)
        .replace(DIRECT_ORIGINAL_INPUT_V6_PROMPT_GUIDE, focusedP03InputGuide)
        + `\nP03_SOURCE_PROOF=${JSON.stringify(focusProof)}`
        + '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE;
      const focused = { ...setup, reviewPrompt, reviewImages, nativeText: focusedNative?.nativeText };
      if (tableNote && !saved(focused)) {
        focused.reviewPrompt = reviewPrompt.replace('# DIRECT_ORIGINAL_P03\n', `# DIRECT_ORIGINAL_P03\n${tableNote}`);
      }
      return { setup: focused, focusedNative };
    };
    const advice = layout && bandRows && verifyNativePdfAdviceBand(reading, pages[0]!, { ...layout, rows: bandRows });
    const native = advice || verifyNativePdfTableCandidates(reading, layouts, rowBaselines);
    if (native && 'splitLabRows' in native && native.splitLabRows && !saved(setup)) {
      // 新表行证明可能改变复核目标。先按前一版同一输入重建焦点请求，已有回执仍用原哈希和原目标。
      const previous = verifyNativePdfTableCandidates(reading, layouts, rowBaselines, false);
      const previousLegacy = previous && makeReview(previous.reading, previous.candidateKeys, previous.locations, true);
      const previousProjection = previousLegacy && makeReview(previous.reading, previous.candidateKeys, previous.locations);
      const previousVerification = previousProjection && previous
        ? { candidateKeys: previous.candidateKeys, locations: Object.fromEntries(previous.locations) } : undefined;
      const previousCheckpoint = previousLegacy && saved(previousLegacy) ? previousLegacy
        : previousProjection && saved(previousProjection) ? previousProjection : undefined;
      if (previousCheckpoint && previous) {
        setup = previousCheckpoint;
        reading = previous.reading;
        nativeVerification = previousVerification;
        scheduledBeforeFocus = true;
      } else {
        const prior = withDatedPdfRows(previousProjection ?? setup, previousProjection && previous ? previous.reading : reading, previousVerification);
        const focused = await makeFocusedReview(prior.setup, prior.reading, prior.nativeVerification, prior.protectedDates);
        if (saved(focused.setup)) {
          ({ setup, focusedNative } = focused);
          reading = prior.reading;
          nativeVerification = prior.nativeVerification;
          for (const key of prior.protectedDates) protectedDates.add(key);
          scheduledBeforeFocus = true;
        }
      }
    }
    if (native && !scheduledBeforeFocus) {
      const legacy = makeReview(native.reading, native.candidateKeys, native.locations, true);
      if (legacy) {
        const verification = { candidateKeys: native.candidateKeys, locations: Object.fromEntries(native.locations) };
        const olderProjection = makeReview(native.reading, native.candidateKeys, native.locations)!;
        const unmodifiedCheckpoint = saved(setup);
        const existing = !unmodifiedCheckpoint && (saved(legacy) ? legacy : saved(olderProjection) ? olderProjection : undefined);
        const whole = !rowBand && images.length === 1 ? layouts.get(pages[0]!) : undefined;
        const completeRows = bandRows ?? (whole?.reviewTextCoverage === 'native_glyphs' ? whole.rows : undefined);
        const completeBand = layout && rowBand && (layout.reviewTextCoverage === 'native_glyphs'
          || focusedNativePdfSource(pages[0]!, layout, new Set(), [], rowBand));
        if (!unmodifiedCheckpoint && !existing && completeRows && (!rowBand || completeBand)
          && (advice || coversNativePdfTableBand(native, { rows: completeRows }))
          && !legacy.validation.gapPageIds.length && !legacy.validation.reportIssues.length
          && !legacy.validation.unrepresentedSourceCount && legacy.incomplete.length === 0
          && reportedIdentityState(native.reading, this.store.getDocumentExtractionBundle(documentId)) !== 'conflict') {
          completeNativeGroup = { reading: native.reading, pages, receipt: first, nativeVerification: verification,
            excerptReceipts: Object.fromEntries(native.reading.sourceExcerpts.map(excerpt => [excerpt.localKey, first])) };
        }
        // 已有请求按原输入签名恢复。新包仍用原 canonical 读据和同一授权目标。
        if (!unmodifiedCheckpoint) {
          setup = existing || olderProjection;
          scheduledBeforeFocus = Boolean(existing);
          reading = native.reading;
          nativeVerification = verification;
        }
      }
    }
    if (this.options.repartitionTimedOutApiGroups && images.length > 1
      && !saved(setup)
      && pages.every(page => sliceImageGroupReading(initialReading, [page]) !== null)) {
      // 保留这一包实际初读。能按原页拆开证据时，P03 不再为整组重发待核目录。
      return { reason: 'split_for_page_review', initial: { reading: initialReading, receipt: first } };
    }
    if (!scheduledBeforeFocus && !saved(setup)) {
      const dated = withDatedPdfRows(setup, reading, nativeVerification);
      reading = dated.reading;
      nativeVerification = dated.nativeVerification;
      for (const key of dated.protectedDates) protectedDates.add(key);
      ({ setup, focusedNative } = await makeFocusedReview(dated.setup, reading, nativeVerification, protectedDates));
      if (this.options.repartitionTimedOutApiGroups && rowBand && !focusedNative && !saved(setup)) {
        const narrowed = await makeFocusedReview(dated.setup, reading, nativeVerification, protectedDates, true);
        if (narrowed.focusedNative && this.fitsTokens('P03', narrowed.setup.reviewPrompt, narrowed.setup.outputSchema, [])) {
          ({ setup, focusedNative } = narrowed);
        }
      }
    }
    if (completeNativeGroup && !saved(setup)) return { group: completeNativeGroup, incomplete: [] };
    if (this.options.repartitionTimedOutApiGroups && !saved(setup)) {
      const compact = compactFixedReviewItemSchemas(setup.outputSchema);
      if (compact !== setup.outputSchema) setup = { ...setup, outputSchema: compact };
    }
    const { request, packet, targets, reviewPrompt, outputSchema, projection, reviewImages, nativeText } = setup;
    const locked = new Map(reading.extraction.candidates.filter(candidate => nativeVerification?.candidateKeys.includes(candidate.localKey))
      .map(candidate => [candidate.localKey, candidate]));
    const lockedFindings = new Set([...locked.values()].flatMap(candidate =>
      candidate.sourceBinding?.findingEvidence.map(ref => ref.sourceSpanId) ?? []));
    const inventoryDeferred = new Set(reading.pageReadings.filter(page => page.resultInventory === undefined
      && (page.status === 'read' || page.status === 'partial')).map(page => page.sourceSpanId));
    const pendingScanReviews: string[][] = [];
    const attempt = async (prompt: string): Promise<{ group: ImageReadingGroup; incomplete: string[] } | { reason: ScopedGroupFailure }> => {
      const result = await this.runScopedImageTurn(documentId, signature, 'repair_extraction', prompt, outputSchema, reviewImages);
      if (result.status !== 'returned') return {
        reason: result.status === 'capacity' || result.status === 'unknown' || result.status === 'output_limit' ? result.status : 'invalid'
      };
      const response = result.response;
      // 复核回包按原请求签名恢复。旧直连回包仍使用当前适配器处理等义的引用表示。
      const apiReply = this.options.repartitionTimedOutApiGroups;
      const exactImageBand = apiReply && !nativeText && rowBand && reviewImages.length === 1
        && reviewImages[0]?.rowBand === rowBand && reviewImages[0]?.sourceSpanId === pages[0];
      const decoded = decodeRepairResponse(response, apiReply);
      const repeatedExcerptOutput = !decoded && exactImageBand
        ? restoreRepeatedImageExcerptPage(response.output, reading, pages[0]!) : undefined;
      const ordinary = decoded ?? (repeatedExcerptOutput
        ? decodeRepairResponse({ ...response, output: repeatedExcerptOutput }, apiReply) : undefined);
      const partial = !ordinary && apiReply && layout && bandRows
        ? decodePartialFixedPdfBandReview(response.output, request,
          new Set([...pages, ...packet.context.referencedExcerpts.map(source => source.localKey)]),
          reading) : undefined;
      const patch = ordinary ?? partial?.repair;
      if (!patch) return { reason: 'invalid' };
      try {
        if (patch.sourceMappings?.length || (first.threadId === response.threadId && first.turnId === response.turnId)) {
          throw new Error('DIRECT_ORIGINAL_IMAGE_REVIEW_SCOPE_INVALID');
        }
        assertNoReadOnlyComparisonReferences(patch, packet.context);
        const verifiedPatch = exactImageBand && !partial ? removeReviewedRowConditionEchoes(reading, patch, pages) : patch;
        if (exactImageBand && !layout && !partial && verifiedPatch === patch) {
          const rows = pendingScanTableRows(reading, patch, pages[0]!);
          if (rows.length) {
            // 只用于证明这些回包缺独立列证，其余出界引用仍会中止，原回包不改。
            const inspection = { ...patch, results: patch.results.map(item => item.replacement?.nodeType === 'candidate'
              ? { ...item,replacement:{...item.replacement,value:{...item.replacement.value,clinicalContext:null}} } : item) };
            assertDirectOriginalRepairPageReferences(reading, inspection, packet, pages);
            pendingScanReviews.push(rows);
          }
        }
        const boundPatch = bindReversedImageInventoryReferences(reading, verifiedPatch);
        assertDirectOriginalRepairPageReferences(reading, boundPatch, packet, pages);
        let checked = bindDirectOriginalSlotPageReferences(assembleDirectOriginalReadingRepair({ original: reading,
          repair: omitEchoedImageReviewAdditions(reading, projection?.restore(boundPatch) ?? boundPatch),
          originalReadingHash: request.originalReadingHash, targets, allowedPageSourceSpanIds: pages }));
        if (partial && reportedIdentityState(checked, this.store.getDocumentExtractionBundle(documentId)) === 'conflict') {
          throw new Error('DIRECT_ORIGINAL_PARTIAL_REVIEW_SUBJECT_CONFLICT');
        }
        const recoveredLocations = new Map<string, PdfTextLocation>();
        const verifiedBeforeReview = new Set(nativeVerification?.candidateKeys);
        const unreviewed = new Set(checked.extraction.candidates.flatMap(candidate =>
          partial?.discarded.has(candidate.localKey) ? [candidate.localKey] : []));
        if (partial && unreviewed.size) {
          const pendingRefs = new Set(reading.extraction.candidates.filter(candidate => unreviewed.has(candidate.localKey)).flatMap(refKeys));
          const oldSources = new Map(reading.sourceExcerpts.map(source => [source.localKey, stableHash(source)]));
          if (checked.sourceExcerpts.some(source => pendingRefs.has(source.localKey) && oldSources.get(source.localKey) !== stableHash(source))) {
            throw new Error('DIRECT_ORIGINAL_PARTIAL_REVIEW_SOURCE_CONFLICT');
          }
        }
        if (partial?.discarded.has('metadata') && layout && bandRows) {
          const recovered = recoverRepeatedPdfBandTimes(partial.repeatedTimes, checked, pages[0]!, layout, bandRows);
          for (const [key, location] of recovered.locations) recoveredLocations.set(key, location);
          for (const key of recovered.pending) if (!locked.has(key)) unreviewed.add(key);
          checked = recovered.reading;
        }
        if (partial?.repeatedRows.size && rowBaselines) {
          // 同值回执若仍缺结果引用，只接受原表坐标能独立证明的原候选。
          const restoredRows = bindReviewedPdfTableRows(checked, layouts, partial.repeatedRows, rowBaselines);
          if (restoredRows) {
            for (const candidate of restoredRows.reading.extraction.candidates) {
              if (partial.repeatedRows.has(candidate.localKey)
                && candidate.sourceBinding?.findingEvidence.some(ref => restoredRows.locations.has(ref.sourceSpanId))) {
                unreviewed.delete(candidate.localKey);
                verifiedBeforeReview.add(candidate.localKey);
              }
            }
            for (const [key, location] of restoredRows.locations) recoveredLocations.set(key, location);
            checked = restoredRows.reading;
          }
        }
        if (partial && rowBaselines && unreviewed.size) {
          const discardedRows = new Set([...unreviewed].filter(key => partial.discarded.has(key)));
          const proof = bindRepeatedPartialPdfRows(response.output, checked, layouts, discardedRows, rowBaselines);
          if (proof) {
            for (const key of proof.candidateKeys) {
              unreviewed.delete(key);
              verifiedBeforeReview.add(key);
            }
            for (const [key, location] of proof.locations) recoveredLocations.set(key, location);
            checked = proof.reading;
          }
        }
        if (reading.extraction.reportMetadata?.times.some(time => {
          const anchors = time.evidence.filter(ref => protectedDates.has(ref.sourceSpanId));
          return anchors.length && !checked.extraction.reportMetadata?.times.some(current => current.role === time.role
            && current.value === time.value && current.precision === time.precision
            && anchors.every(ref => current.evidence.some(evidence => evidence.sourceSpanId === ref.sourceSpanId
              && evidence.quote === ref.quote && evidence.sourceRole !== 'duplicate_source' && evidence.duplicateBasis == null)));
        })) throw new Error('DIRECT_ORIGINAL_REVIEW_NATIVE_DATE_OUTSIDE_TARGET');
        if (projection && checked.extraction.candidates.some(candidate => !locked.has(candidate.localKey)
          && candidate.sourceBinding?.findingEvidence.some(ref => lockedFindings.has(ref.sourceSpanId)))) {
          throw new Error('DIRECT_ORIGINAL_REVIEW_NATIVE_ROW_OUTSIDE_TARGET');
        }
        const withTableContext = this.options.repartitionTimedOutApiGroups
          ? preserveReviewedTableContext(reading, checked, visibleLayouts) : checked;
        const withDeferredColumns = apiReply && !partial && !rowBand && !nativeText
          ? stageReviewedFlatLimitColumns(reading, withTableContext, layouts, new Set(patch.results.flatMap(item =>
            item.replacement?.nodeType === 'candidate' || item.replacement?.nodeType === 'excerpt' ? [item.targetId] : [])),
          new Set(patch.results.filter(item => item.action === 'unchanged').map(item => item.targetId))) : withTableContext;
        const reviewedCandidates = new Set(patch.results.flatMap(result =>
          result.replacement?.nodeType === 'candidate' ? [result.targetId] : []));
        const bandImage = images[0];
        const originalImage = bandImage && prepared.imageMappings.find(image => !image.rowBand && image.sourceSpanId === bandImage.sourceSpanId);
        const columnReceipts = new Map<string, Receipt>();
        const rowQuotes = apiReply && !partial && !nativeText && rowBand && reviewImages.length
          ? planReviewedImageRowQuotes(reading, withDeferredColumns, reviewedCandidates) : undefined;
        const locatedRows = exactImageBand && rowQuotes && layout && bandImage && originalImage
          ? await locateRepeatedResultsInPdfImageBand(reading, reviewedCandidates, layout, bandImage,
            originalImage,
            () => {
              const source = this.store.getDocumentOriginalSource(documentId);
              if (source.mediaType !== 'application/pdf' || source.sha256 !== prepared.originalSha256) return;
              const bytes = readFileSync(source.sourcePath);
              return createHash('sha256').update(bytes).digest('hex') === source.sha256 ? bytes : undefined;
            }, async (rows) => {
              const keys = new Set(rows.map(row => row.key));
              const preview = rowQuotes.bind(keys);
              const candidates = new Map(preview.extraction.candidates.flatMap((candidate, index) =>
                keys.has(candidate.localKey) && candidate !== withDeferredColumns.extraction.candidates[index] && !locked.has(candidate.localKey)
                  ? [[candidate.localKey, candidate] as const] : []));
              if (!candidates.size) return;
              const plan = await planRasterTableRoleReview(reading, originalImage, layout,
                rows.filter(row => candidates.has(row.key)), prepared.originalSha256, prepared.tempRoot).catch(() => undefined);
              if (!plan) return;
              this.guard(documentId);
              const result = await this.runScopedImageTurn(documentId, signature, 'repair_extraction', plan.prompt,
                plan.outputSchema, [plan.crop], plan.decode).catch(() => undefined);
              this.guard(documentId);
              if (result?.status !== 'returned') return;
              const proof = result.response;
              if ([first, response].some(prior => prior.threadId === proof.threadId && prior.turnId === proof.turnId)) return;
              const assessment = await plan.verify(proof.output).catch(() => undefined);
              const confirmed = new Set(assessment?.confirmed);
              for (const key of confirmed) {
                const ref = candidates.get(key)?.sourceBinding?.findingEvidence[0];
                if (ref) columnReceipts.set(ref.sourceSpanId, { threadId: proof.threadId, turnId: proof.turnId });
              }
              const unlocated = rows.find(row => row.key === assessment?.unlocatedTarget && candidates.has(row.key));
              if (!unlocated) return confirmed;
              const rowPlan = await planIsolatedRasterTableRowReview(reading, originalImage, layout, unlocated,
                prepared.originalSha256, prepared.tempRoot).catch(() => undefined);
              if (!rowPlan) return confirmed;
              const guard = this.guard(documentId);
              const partialSignature = stableHash(['verified_table_roles_before_row', signature, proof.inputSignature]);
              const progress = { checkpointKind: 'verified_table_roles_before_row', inputSignature: proof.inputSignature,
                accepted: rowQuotes.bind(confirmed).extraction.candidates
                  .filter(candidate => confirmed.has(candidate.localKey)),
                unlocatedTarget: unlocated.key };
              const savedProgress = this.store.getExtractionChunkCheckpoint(guard, documentId, partialSignature);
              if (savedProgress && stableHash(savedProgress.output) !== stableHash(progress)) return confirmed;
              if (!savedProgress) this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: partialSignature,
                chunkIndex: originalImage.page - 1, output: progress, threadId: proof.threadId, turnId: proof.turnId,
                extractionTurnId: first.turnId });
              const rowResult = await this.runScopedImageTurn(documentId, signature, 'repair_extraction', rowPlan.prompt,
                rowPlan.outputSchema, [rowPlan.crop], rowPlan.decode).catch(() => undefined);
              this.guard(documentId);
              if (rowResult?.status !== 'returned') return confirmed;
              const rowProof = rowResult.response;
              if ([first, response, proof].some(prior => prior.threadId === rowProof.threadId && prior.turnId === rowProof.turnId)) return confirmed;
              const verified = await Promise.resolve().then(() => rowPlan.verify(rowProof.output)).catch(() => false);
              const ref = candidates.get(unlocated.key)?.sourceBinding?.findingEvidence[0];
              if (verified && ref) {
                confirmed.add(unlocated.key);
                columnReceipts.set(ref.sourceSpanId, { threadId: rowProof.threadId, turnId: rowProof.turnId });
              }
              return confirmed;
            }, rowQuotes.wholeRowTargets)
          : undefined;
        const boundRowQuotes = rowQuotes?.bind(locatedRows) ?? withDeferredColumns;
        const scanRows = exactImageBand && !partial && !layout
          ? bindReviewedFlatScanRows(reading, boundRowQuotes, reviewedCandidates) : boundRowQuotes;
        if (scanRows !== boundRowQuotes && rowBand) {
          for (const [index,candidate] of scanRows.extraction.candidates.entries()) {
            const source=candidate.sourceBinding?.findingEvidence[0];
            if (candidate === boundRowQuotes.extraction.candidates[index] || !source?.quote) continue;
            recoveredLocations.set(source.sourceSpanId,{version:1,top:rowBand.top,bottom:rowBand.bottom,
              rasterBand:{pageImageSha256:rowBand.pageImageSha256,pageImageHeight:rowBand.pageImageHeight,
                rowLabelHash:stableHash(candidate.originalName.normalize('NFKC').replace(/\s/gu,'').toUpperCase())}});
          }
        }
        const withRowQuotes = scanRows;
        const withSharedRows = repeatedExcerptOutput && !partial
          ? bindRepeatedImageTableRows(reading, withRowQuotes, reviewedCandidates) : withRowQuotes;
        if (repeatedExcerptOutput && !partial) {
          for (const candidate of withSharedRows.extraction.candidates) {
            if (reviewedCandidates.has(candidate.localKey) && !candidate.sourceBinding
              && (candidate.value.kind === 'text' || candidate.value.kind === 'qualitative')) unreviewed.add(candidate.localKey);
          }
        }
        const literals = this.options.repartitionTimedOutApiGroups
          ? restoreReviewedMonitoringPeriod(bindReviewedImageLiterals(reading, withSharedRows,
            apiReply && !partial && !nativeText && !rowBand && reviewImages.length
              ? new Set(patch.results.map(item => item.targetId)) : undefined), reading) : checked;
        const preserved = apiReply && !partial && !nativeText && !rowBand && pages.length === 1
          ? preserveReviewedRasterApproximation(preserveReportMonitoringWindow(literals, reading), pages[0]!) : literals;
        const deferredTableFindings: ReviewedTableFindingFallback[] = [];
        const tableLiterals = this.options.repartitionTimedOutApiGroups && !visibleLayouts.size
          ? retainReviewedTableMethods(reading, preserved, deferredTableFindings) : preserved;
        const normalized = accountDeferredImageResults(bindPdfSummaryLiterals(tableLiterals, visibleLayouts), inventoryDeferred);
        let reviewed = { ...normalized, extraction: { ...normalized.extraction,
          candidates: normalized.extraction.candidates.map(candidate => locked.get(candidate.localKey) ?? candidate) } };
        if (apiReply && !partial && !nativeText && !rowBand && pages.length === 1 && reviewImages.length === 1
          && reviewImages[0]!.sourceSpanId === pages[0] && initialReading.extraction.candidates.length === 0) {
          const proof = await this.bindReviewedNativeRows(documentId, scopedPrepared, reviewImages[0]!, reviewed, boundPatch);
          if (proof) {
            reviewed = proof.reading;
            for (const [key, location] of proof.locations) recoveredLocations.set(key, location);
          }
        }
        const receipt = { threadId: response.threadId, turnId: response.turnId };
        const originalExcerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, stableHash(excerpt)]));
        const bindReceipt = (excerpt: DirectOriginalReadingResult['sourceExcerpts'][number]): Receipt =>
          columnReceipts.get(excerpt.localKey) ?? (originalExcerpts.get(excerpt.localKey) === stableHash(excerpt) ? first
            : nativeText ? { ...receipt, inputKind: 'native_text' } : receipt);
        if (apiReply && !partial && layout && bandRows && reviewImages.length === 1 && !nativeText) {
          const targets = new Set(patch.results.flatMap(item => item.replacement?.nodeType === 'candidate'
            && !locked.has(item.targetId) ? [item.targetId] : []));
          const bandBaselines = new Set(bandRows.map(row => row.baseline));
          const repeated = verifiedRepeatedPdfSectionRows(initialReading, reviewed, pages[0]!, layout, bandBaselines, targets);
          for (const [key, location] of repeated) recoveredLocations.set(key, location);
          const proof = bindReviewedDatedPdfBandRows(initialReading, reviewed, pages[0]!, layout,
            bandBaselines, targets);
          if (proof) {
            reviewed = proof.reading;
            for (const [key, location] of proof.locations) recoveredLocations.set(key, location);
          }
        }
        if (exactImageBand && !partial && layout && bandRows) {
          const proof = bindReviewedPdfMergedResults(initialReading, reviewed, pages[0]!, layout,
            new Set(bandRows.map(row => row.baseline)), reviewedCandidates);
          if (proof) {
            reviewed = proof.reading;
            for (const [key, location] of proof.locations) recoveredLocations.set(key, location);
          }
        }
        if (apiReply && !partial && [...layouts.values()].some(item => item.orderedGlyphBaselines?.length)) {
          const bundle = this.store.getDocumentExtractionBundle(documentId);
          const excerptReceipts = Object.fromEntries(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey, bindReceipt(excerpt)]));
          const locations = new Map([...Object.entries(nativeVerification?.locations ?? {}), ...recoveredLocations]);
          const before = this.validate(reviewed, scopedPrepared, bundle, excerptReceipts, [], undefined, locations, unreviewed);
          const missing = new Set(before.candidateFailures.map(failure => failure.candidate.localKey));
          const requested = pdfEvidenceBindingTargets(before, missing);
          for (const { candidate, reasons } of before.candidateFailures) {
            if (reasons.includes('direct_original_evidence_role_mismatch')
              || reasons.includes('direct_original_numeric_representation_conflict')) requested.add(candidate.localKey);
          }
          for (const key of locked.keys()) requested.delete(key);
          const bounds = rowBaselines ?? new Map([...layouts].map(([id, item]) => [id, new Set(item.rows.map(row => row.baseline))]));
          const current = bindReviewedPdfTableRows(reviewed, layouts, requested, bounds);
          const remaining = new Set([...requested].filter(key => !current?.candidateKeys.includes(key)));
          const previous = bindUnchangedInitialPdfRows(initialReading, current?.reading ?? reviewed, layouts, remaining, bounds);
          const proposed = previous ?? current;
          if (proposed) {
            const proofLocations = new Map([...current?.locations ?? [], ...previous?.locations ?? []]);
            const nextReceipts = Object.fromEntries(proposed.reading.sourceExcerpts.map(excerpt => [excerpt.localKey, bindReceipt(excerpt)]));
            const after = this.validate(proposed.reading, scopedPrepared, bundle, nextReceipts, [], undefined,
              new Map([...locations, ...proofLocations]), unreviewed);
            if (after.mapped && after.candidateFailures.length < before.candidateFailures.length
              && after.candidateFailures.every(failure => missing.has(failure.candidate.localKey))
              && after.reportIssues.every(issue => before.reportIssues.includes(issue))
              && after.gapPageIds.every(id => before.gapPageIds.includes(id))) {
              reviewed = proposed.reading;
              for (const [key, position] of proofLocations) recoveredLocations.set(key, position);
            }
          }
        }
        if (this.options.repartitionTimedOutApiGroups && rowBand && !visibleLayouts.size) {
          deferredTableFindings.push(...captureReviewedTableRowFallbacks(reading, reviewed, pages[0]!, deferredTableFindings));
        }
        const deferredTableHeadings = this.options.repartitionTimedOutApiGroups && rowBand && !visibleLayouts.size
          ? captureReviewedTableHeadings(reading, reviewed, pages[0]!) : [];
        verifyImageReadingGroup(documentId, reviewed, pages);
        const nativeLocations = recoveredLocations;
        if (nativeText && reviewed.sourceExcerpts.some(excerpt => {
          if (originalExcerpts.get(excerpt.localKey) === stableHash(excerpt) || recoveredLocations.has(excerpt.localKey)) return false;
          if (!focusedNative) return !hasUniqueDirectOriginalReference(nativeText, excerpt.quote);
          const location = focusedNative.locate(excerpt);
          if (location) nativeLocations.set(excerpt.localKey, location);
          return !location;
        })) throw new Error('DIRECT_ORIGINAL_REVIEW_NATIVE_QUOTE_OUTSIDE_INPUT');
        const excerptReceipts = Object.fromEntries(reviewed.sourceExcerpts.map(excerpt => [excerpt.localKey, bindReceipt(excerpt)]));
        const verification = nativeLocations.size ? { candidateKeys: [...verifiedBeforeReview],
          locations: { ...nativeVerification?.locations, ...Object.fromEntries(nativeLocations) } } : nativeVerification;
        return { group: { reading: reviewed, pages, receipt, excerptReceipts, ...(verification ? { nativeVerification: verification } : {}),
          ...(unreviewed.size ? { unreviewedCandidateKeys: [...unreviewed] } : {}),
          ...(partial ? { incompleteReview: true as const } : {}),
          ...(deferredTableFindings.length ? { deferredTableFindings } : {}),
          ...(deferredTableHeadings.length ? { deferredTableHeadings } : {}),
          review: { policy: 'model_semantics_v1', readingHash: stableHash(reviewed),
            inputHash: response.inputSignature, outputHash: stableHash(partial || repeatedExcerptOutput ? response.output : patch), ...receipt,
            transmissionId: response.transmissionId,
            targetIds: patch.results.filter(item => !partial?.discarded.has(item.targetId) && !unreviewed.has(item.targetId))
              .map(item => item.targetId) } },
        incomplete: partial ? pages : pages.filter(pageId => !reviewed.pageReadings.some(page => page.sourceSpanId === pageId
          && (page.status === 'read' || page.status === 'no_medical_content'))) };
      } catch { return { reason: 'scope' }; }
    };
    let reviewed = await attempt(reviewPrompt);
    const retainBand = Boolean(this.options.repartitionTimedOutApiGroups && layout && bandRows && images.length === 1);
    const canKeepNative = images.length === 1 && nativeVerification
      && reportedIdentityState(reading, this.store.getDocumentExtractionBundle(documentId)) !== 'conflict';
    if (!('group' in reviewed) && reviewed.reason !== 'capacity' && reviewed.reason !== 'unknown' && reviewed.reason !== 'output_limit'
      && (!canKeepNative || nativeVerification!.candidateKeys.length < reading.extraction.candidates.length)) {
      reviewed = await attempt(`${reviewPrompt}\n\n## P03 局部重试\n`
        + '只回传列出的目标和原哈希。新摘录只属于实际附带的原页。整页编号仅用于页面目标，候选和清单必须引用实际摘录。');
    }
    if ('group' in reviewed) return reviewed;
    if (reviewed.reason === 'scope' && exactScanContinuation(pendingScanReviews)
      && reportedIdentityState(reading, this.store.getDocumentExtractionBundle(documentId)) !== 'conflict') {
      const retained = accountDeferredImageResults({ ...reading, extraction:{...reading.extraction,reportMetadata:null} }, inventoryDeferred);
      return { group:{ reading:retained,pages,receipt:first,unreviewedCandidateKeys:pendingScanReviews[0]!,
        excerptReceipts:Object.fromEntries(retained.sourceExcerpts.map(source=>[source.localKey,first])),
        deferredTableFindings:retained.extraction.candidates.flatMap(candidate=>{
          const finding=candidate.sourceBinding?.findingEvidence[0];
          return finding && candidate.method ? [{candidateKey:candidate.localKey,candidateHash:stableHash(candidate),
            finding,method:candidate.method,wholeRow:true as const,needsBandTableProof:true as const}] : [];
        }) }, incomplete:pages };
    }
    if (!canKeepNative && !(retainBand && reportedIdentityState(reading, this.store.getDocumentExtractionBundle(documentId)) !== 'conflict')) {
      return { ...reviewed, initial: { reading: initialReading, receipt: first } };
    }
    // 行段初读仍可留下待核候选。只有具备独立原表证明的条目可进入正式接纳。
    const proven = new Set(nativeVerification?.candidateKeys ?? []);
    const candidates = reading.extraction.candidates.filter(candidate => retainBand || proven.has(candidate.localKey));
    const cited = new Set([...candidates.flatMap(refKeys), ...reading.extraction.subject.evidence.map(ref => ref.sourceSpanId)]);
    const sourceExcerpts = retainBand ? reading.sourceExcerpts : reading.sourceExcerpts.filter(excerpt => cited.has(excerpt.localKey));
    const retained: DirectOriginalReadingResult = { ...reading, sourceExcerpts,
      pageReadings: reading.pageReadings.map(page => ({ ...page, status: 'partial',
        ...(!retainBand ? { resultInventory: (page.resultInventory ?? [])
          .filter(item => item.candidateKeys.length === 1 && proven.has(item.candidateKeys[0]!)) } : {}) })),
      extraction: { ...reading.extraction, reportMetadata: null, candidates } };
    return { group: { reading: retained, pages, receipt: first,
      excerptReceipts: Object.fromEntries(sourceExcerpts.map(excerpt => [excerpt.localKey, first!])),
      ...(retainBand ? { unreviewedCandidateKeys: candidates.filter(candidate => !proven.has(candidate.localKey))
        .map(candidate => candidate.localKey) } : {}),
      nativeVerification: { candidateKeys: [...proven], locations: Object.fromEntries(
        Object.entries(nativeVerification?.locations ?? {}).filter(([key]) => retainBand || cited.has(key))) } }, incomplete: pages };
  }

  private buildImageReadPrompt(sourcePackage: unknown, prepared: PreparedOriginalModelInput,
    images = prepared.imageMappings, formatRetry = '', scopedFormatRecovery = false): string {
    const byPage = new Map(images.map(image => [image.page, image]));
    const pdfPageTexts = prepared.pdfPageTexts?.flatMap(({ page, nativeText, layout }) => {
      const image = byPage.get(page);
      if (!image || !layout) return [];
      const band = image.rowBand;
      const rows = band ? layout.rows.slice(band.firstRow, band.endRow) : [];
      const first = rows[0];
      const text = band
        ? first && nativeReviewGlyphsCover(layout, first.baseline, rows.at(-1)!.baseline)
          ? rows.map(row => row.cells.map(cell => cell.text).join('\t')).join('\n') : undefined
        : layout.reviewTextCoverage === 'native_glyphs' ? nativeText : undefined;
      return text ? [{ sourceSpanId: image.sourceSpanId, nativeText: text }] : [];
    });
    const band = images[0]?.rowBand;
    const scope = (band ? '本轮图片是原页的一个连续行段。只盘点随附行段的结果，沿用该物理原页编号，未显示的行段另行处理。\n' : '')
      + (band?.header ? ROW_BAND_HEADER_GUIDE : '');
    const build = (texts?: typeof pdfPageTexts) => {
      const prompt = buildDirectOriginalReadPrompt(sourcePackage, texts, scopedFormatRecovery);
      if (scopedFormatRecovery) return scope ? `${prompt}\n${scope}` : prompt;
      return prompt.replace('# DIRECT_ORIGINAL_P01\n', `# DIRECT_ORIGINAL_P01\n${scope}${formatRetry}`);
    };
    const prompt = build(pdfPageTexts);
    const maxBytes = this.options.maxContextBytes ?? DIRECT_ORIGINAL_PROMPT_MAX_BYTES;
    return pdfPageTexts?.length && (!imageGroupRequestFits(prompt, readingOutputSchema, images, maxBytes)
      || !this.fitsTokens('P01', prompt, readingOutputSchema, images)) ? build() : prompt;
  }

  private async reviewImageReport(documentId: string, signature: string, prepared: PreparedOriginalModelInput,
    sourcePackage: Record<string, unknown>, firstPageTruncated = false,
    initialPlan?: { maxOutputTokens: number; pages: ReadonlyMap<number, OriginalPageReadPlan> }) {
    const groups: ImageReadingGroup[] = [];
    const pendingPages = new Map<string, ScopedGroupFailure>();
    const incomplete: string[] = [];
    const layouts = new Map(prepared.pdfPageTexts?.map(page => [page.page, page.layout]));
    const bandPlan = (image: DirectOriginalImageMapping) => {
      if (image.rowBand) return [];
      if (initialPlan) return initialPlan.pages.get(image.page)?.bands ?? [];
      const layout = layouts.get(image.page);
      return this.options.repartitionTimedOutApiGroups && layout ? planPdfRowBands(layout, image.height) : [];
    };
    const outputTarget = initialPlan ? originalReadOutputTarget(initialPlan.maxOutputTokens) : Infinity;
    const bandedPages = new Set<string>();
    const review = async (images: PreparedOriginalModelInput['imageMappings'], initial?: ImageGroupInitial): Promise<void> => {
      const pageIds = images.map(image => image.sourceSpanId);
      const key = stableHash({ kind: 'direct_original_verified_pages_v1', signature,
        sources: images.map(image => [image.sourceSpanId, image.sha256]) });
      const guard = this.guard(documentId);
      const checkpoint = this.store.getExtractionChunkCheckpoint(guard, documentId, key);
      const restored = checkpoint ? readVerifiedImageGroupCheckpoint(checkpoint.output) : null;
      const saved = restored?.checkpoint;
      if (saved && (stableHash(saved.value.group.pages) !== stableHash(pageIds)
        || stableHash(saved.value.pages.map(page => page.sourceSpanId)) !== stableHash(pageIds))) {
        throw new Error('DIRECT_ORIGINAL_VERIFIED_PAGES_CHECKPOINT_INVALID');
      }
      if (!saved && !initial) {
        const denseIndex = images.findIndex(image => bandPlan(image).length > 0);
        if (denseIndex >= 0) {
          const image = images[denseIndex]!;
          if (denseIndex > 0) await review(images.slice(0, denseIndex));
          if (images.length > 1) await review([image]);
          else {
            bandedPages.add(image.sourceSpanId);
            const bands = await renderDirectOriginalPdfRowBands(image, bandPlan(image), prepared.tempRoot);
            for (const band of bands) await review([band]);
          }
          if (denseIndex + 1 < images.length) await review(images.slice(denseIndex + 1));
          return;
        }
        if (initialPlan && images.length > 1 && images.reduce((total, image) =>
          total + (initialPlan.pages.get(image.page)?.estimatedOutputTokens ?? 0), 0) > outputTarget) {
          const half = Math.ceil(images.length / 2);
          await review(images.slice(0, half));
          await review(images.slice(half));
          return;
        }
      }
      const completePage = images.length === 1 && !images[0]!.rowBand ? initialPlan?.pages.get(images[0]!.page) : undefined;
      // 只能读完整原表时先输出候选，让清单复核使用同一张有真实表头的原页。
      const compactWholePage = completePage !== undefined && completePage.estimatedOutputTokens > outputTarget;
      let result = saved?.value ?? (firstPageTruncated && !images[0]?.rowBand
        ? { reason: 'output_limit' as const }
        : await this.reviewImageGroup(documentId, signature, prepared, images, sourcePackage, initial, compactWholePage));
      const unreturnedScanPage = 'reason' in result && result.reason === 'unknown' && compactWholePage
        && !prepared.pdfPageTexts?.some(item => item.page === images[0]!.page && item.nativeText.trim());
      if ('reason' in result && images.length === 1 && !('initial' in result && result.initial)
        && (result.reason === 'output_limit' || unreturnedScanPage)) {
        const image = images[0]!;
        const layout = layouts.get(image.page);
        const original = image.rowBand ? prepared.imageMappings.find(item => item.page === image.page) : image;
        const narrower = !original ? [] : layout
          ? planPdfRowBands(layout, original.height, image.rowBand, true)
          : await planRasterRowBands(original, image.rowBand);
        if (original && narrower.length) {
          bandedPages.add(image.sourceSpanId);
          for (const band of await renderDirectOriginalPdfRowBands(original, narrower, prepared.tempRoot)) await review([band]);
          return;
        }
        // 找不到安全裁切点时，只补读更短的候选契约，由 P03 独立补清单。
        if (!unreturnedScanPage && !compactWholePage) {
          result = await this.reviewImageGroup(documentId, signature, prepared, images, sourcePackage, undefined, true);
        }
      }
      if ('group' in result) {
        const selected = new Set(pageIds);
        const scoped = { ...prepared, imageMappings: images, imagePaths: images.map(image => image.path),
          unitMappings: prepared.unitMappings.filter(unit => selected.has(unit.sourceSpanId)),
          manifest: { ...prepared.manifest, spans: prepared.manifest.spans.filter(span => selected.has(span.id)) } };
        const image = images[0]!;
        const rowBand = image.rowBand;
        const layout = rowBand && layouts.get(image.page);
        let group = result.group;
        if (rowBand && layout) {
          group = this.correctReviewedBand(group, scoped, layout, rowBand, result.incomplete);
        }
        if (group.incompleteReview && group.reading.pageReadings.some(page => page.status === 'read')) {
          const reading = { ...group.reading, pageReadings: group.reading.pageReadings.map(page =>
            page.status === 'read' ? { ...page, status: 'partial' as const } : page) };
          group = { ...group, reading, ...(group.review ? { review: { ...group.review, readingHash: stableHash(reading) } } : {}) };
        }
        if (images.length === 1 && !rowBand && !layouts.get(image.page)
          && this.options.repartitionTimedOutApiGroups && group.review) {
          const [recovered] = await this.recoverReviewedTableRows([group], scoped, signature, result.incomplete, !saved);
          group = recovered ?? group;
        }
        if (!rowBand && this.options.repartitionTimedOutApiGroups && group.review && !group.incompleteReview) {
          for (const originalPage of images) {
            group = await this.recoverReviewedTableColumns(group, scoped, originalPage, signature, result.incomplete);
          }
        }
        if (!saved || restored?.migrated || group !== result.group) {
          const { reading, receipt, excerptReceipts } = group;
          const checked = this.validate(reading, scoped, this.store.getDocumentExtractionBundle(documentId), excerptReceipts, result.incomplete,
            undefined, group.nativeVerification && new Map(Object.entries(group.nativeVerification.locations)),
            new Set(group.unreviewedCandidateKeys), new Map(group.tableColumnProofs?.map(proof => [proof.candidateKey, proof])));
          const held = new Set([...checked.candidateFailures.map(failure => failure.candidate.localKey),
            ...group.unreviewedCandidateKeys ?? []]);
          const sources = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt.pageSourceSpanId]));
          const keysByPage = new Map(pageIds.map(page => [page, [] as string[]]));
          if (checked.state === 'trusted') for (const candidate of reading.extraction.candidates) {
            if (held.has(candidate.localKey) || explicitNoResult(candidate, reading)) continue;
            const evidencePages = new Set(findingKeys(candidate, reading).map(id => sources.get(id)));
            if (evidencePages.size === 1) keysByPage.get(evidencePages.values().next().value ?? '')?.push(candidate.localKey);
          }
          const value = { ...result, group, pages: pageIds.map(sourceSpanId => ({ sourceSpanId,
            candidateKeys: keysByPage.get(sourceSpanId)!, hasGap: checked.gapPageIds.includes(sourceSpanId) })) };
          // 每个成功组先原子保存按页核对的结果及回执，下一次模型请求才可开始。
          this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: key, chunkIndex: images[0]!.page - 1,
            output: { value, hash: stableHash(value) }, ...receipt, extractionTurnId: receipt.turnId,
            ...(this.options.repartitionTimedOutApiGroups && value.pages.some(page => page.candidateKeys.length > 0)
              ? { verifiedProgress: true } : {}) });
        }
        groups.push(rowBand ? { ...group, rowBand } : group);
        incomplete.push(...result.incomplete);
        for (const image of images) if (!group.reading.pageReadings.some(page => page.sourceSpanId === image.sourceSpanId)) {
          pendingPages.set(image.sourceSpanId, 'scope');
        }
      } else if (images.length > 1) {
        // 已成功的其他组不再发送。仅把当前未完成的原页范围拆小。
        const half = Math.ceil(images.length / 2);
        for (const subset of [images.slice(0, half), images.slice(half)]) {
          // 已发送的旧组先复用真实初读。只有该组没有回包时才规划更窄的行段。
          const reading = result.initial && sliceImageGroupReading(result.initial.reading, subset.map(image => image.sourceSpanId));
          await review(subset, reading && result.initial ? { reading, receipt: result.initial.receipt } : undefined);
        }
      } else {
        const image = images[0]!;
        const layout = layouts.get(image.page);
        const original = !('initial' in result && result.initial) && image.rowBand
          && prepared.imageMappings.find(item => item.page === image.page);
        const narrower = original && layout ? planPdfRowBands(layout, original.height, image.rowBand) : [];
        if (original && narrower.length) {
          bandedPages.add(image.sourceSpanId);
          const bands = await renderDirectOriginalPdfRowBands(original, narrower, prepared.tempRoot);
          for (const band of bands) await review([band]);
        } else pendingPages.set(image.sourceSpanId, result.reason === 'output_limit' ? 'capacity' : result.reason);
      }
    };
    for (let offset = 0; offset < prepared.imageMappings.length; offset += IMAGE_GROUP_PAGE_LIMIT) {
      await review(prepared.imageMappings.slice(offset, offset + IMAGE_GROUP_PAGE_LIMIT));
    }
    for (const image of prepared.imageMappings) {
      if (layouts.get(image.page) || !bandedPages.has(image.sourceSpanId) || !this.options.repartitionTimedOutApiGroups) continue;
      const indexes = groups.flatMap((group, index) =>
        group.rowBand && group.review && group.pages[0] === image.sourceSpanId ? [index] : []);
      if (!indexes.length) continue;
      const scoped = { ...prepared, imageMappings: [image], imagePaths: [image.path],
        unitMappings: prepared.unitMappings.filter(unit => unit.sourceSpanId === image.sourceSpanId),
        manifest: { ...prepared.manifest, spans: prepared.manifest.spans.filter(span => span.id === image.sourceSpanId) } };
      // 已复核行段先落断点，再按同一物理原页合并仍缺列证的候选。
      const corrected = await this.recoverReviewedTableRows(indexes.map(index => groups[index]!), scoped, signature,
        incomplete.filter(page => page === image.sourceSpanId), true);
      indexes.forEach((index, offset) => { groups[index] = corrected[offset]!; });
      const pending = groups.flatMap((group,index)=>group.pages[0]===image.sourceSpanId && group.rowBand && !group.review
        && group.unreviewedCandidateKeys?.length && group.deferredTableFindings?.length ? [index] : []);
      if (pending.length===1) {
        const [index]=pending as [number];
        const group=groups[index]!;
        const previous=groups.filter(other=>other.review && other.rowBand && other.pages[0]===image.sourceSpanId
          && other.rowBand.bottom===group.rowBand!.top);
        if (previous.length===1) groups[index] = await this.verifyPendingScanTable(previous[0]!,group,scoped,signature);
      }
    }
    const merged = mergeImageReadingGroups(documentId, groups, [...pendingPages.keys()]);
    const isolatedBandCandidateKeys = new Set<string>();
    if (prepared.manifest.mediaType === 'application/pdf' && bandedPages.size) {
      let index = 0;
      const bandCandidates = groups.flatMap(group => group.reading.extraction.candidates.flatMap(original => {
        const candidate = merged.reading.extraction.candidates[index++]!;
        const band = group.rowBand;
        const pageId = group.pages[0]!;
        const image = prepared.imageMappings.find(item => item.sourceSpanId === pageId);
        const layout = image && layouts.get(image.page);
        const finding = original.sourceBinding?.findingEvidence;
        const slot = original.sourceBinding?.structuredSlot;
        if (!band || !group.review || !layout || band.pageImageSha256 !== image.sha256 || band.pageImageHeight !== image.height
          || original.value.kind === 'unknown' || slot && slot.kind !== 'table_cell' || finding?.length !== 1
          || finding[0]!.sourceRole === 'duplicate_source' || finding[0]!.duplicateBasis != null
          || merged.unreviewedCandidateKeys.has(candidate.localKey)) return [];
        const location = group.nativeVerification?.locations[finding[0]!.sourceSpanId];
        const row = original.value.kind === 'numeric' && location && !location.rasterBand && location.top === location.bottom
          && slot?.columnEvidence.length === 1 && slot.columnPosition && slot.rowPosition
          && layout.rows.slice(band.firstRow, band.endRow).some(row => row.baseline === location.top);
        return [{ candidate, pageId, band, location: row ? 'row' as const : location ? 'other' as const : 'missing' as const }];
      }));
      if (bandCandidates.some(entry => entry.location === 'row') && bandCandidates.some(entry => entry.location === 'missing')) {
        const bundle = this.store.getDocumentExtractionBundle(documentId);
        const validate = (unreviewed: ReadonlySet<string>) => this.validate(merged.reading, prepared, bundle,
          merged.excerptReceipts, [...incomplete, ...pendingPages.keys()], undefined, merged.pdfTextLocations, unreviewed, merged.columnProofs);
        const before = validate(merged.unreviewedCandidateKeys);
        const preview = before.admissionPreview;
        if (preview?.mode === 'publish') {
          const conflicts = new Map(preview.held.flatMap(({ candidate, reasons, diagnostic }) =>
            reasons.length === 1 && reasons[0] === 'source_binding_requires_unique_mapping'
              && diagnostic?.comparisonScope === 'current_reading'
              ? [[candidate.localKey, new Set(diagnostic.comparisons.map(item => item.candidate.localKey))] as const] : []));
          const rows = new Set(bandCandidates.filter(entry => entry.location === 'row' && conflicts.has(entry.candidate.localKey))
            .map(entry => entry.candidate.localKey));
          const isolated = disjointUnlocatedPdfTableRows(bandCandidates, conflicts);
          if (isolated.length) {
            const unreviewed = new Set([...merged.unreviewedCandidateKeys, ...isolated]);
            const after = validate(unreviewed);
            const oldFailures = new Set(before.candidateFailures.map(item => item.candidate.localKey));
            const newFailures = new Set(after.candidateFailures.map(item => item.candidate.localKey));
            if (after.admissionPreview && after.admissionPreview.acceptedCount > preview.acceptedCount
              && [...newFailures].every(key => oldFailures.has(key))
              && [...oldFailures].every(key => newFailures.has(key) || unreviewed.has(key) || rows.has(key))
              && after.reportIssues.every(issue => before.reportIssues.includes(issue))) {
              for (const key of isolated) {
                merged.unreviewedCandidateKeys.add(key);
                isolatedBandCandidateKeys.add(key);
              }
            }
          }
        }
      }
    }
    return { ...merged, incomplete, bandedPages, isolatedBandCandidateKeys,
      reasons: [...new Set([...pendingPages.values()].map(reason => `direct_original_image_group_${reason}`))],
      receipt: groups.at(-1)?.receipt };
  }

  private correctReviewedBand(group: ImageReadingGroup, prepared: PreparedOriginalModelInput,
    layout: PdfTextLayout, band: PdfRowBand, incomplete: string[]): ImageReadingGroup {
    const bundle = this.store.getDocumentExtractionBundle(group.reading.documentId);
    const oldLocations = new Map(Object.entries(group.nativeVerification?.locations ?? {}));
    const unreviewed = new Set(group.unreviewedCandidateKeys);
    let before = this.validate(group.reading, prepared, bundle, group.excerptReceipts, incomplete, undefined, oldLocations, unreviewed);
    const page = group.pages[0]!;
    // 连续原表的表头可能在上一个行段，已核结果也必须落在本行段坐标内。
    const baselines = new Set(layout.rows.slice(band.firstRow, band.endRow).map(row => row.baseline));
    const confirmed = verifiedReviewedPdfBandPositions(group.reading, page, layout, baselines, oldLocations);
    if (confirmed.size) {
      const locations = new Map([...oldLocations, ...confirmed]);
      const located = this.validate(group.reading, prepared, bundle, group.excerptReceipts, incomplete, undefined, locations, unreviewed);
      if (located.mapped && located.candidateFailures.every(failure => before.candidateFailures.some(prior =>
        prior.candidate.localKey === failure.candidate.localKey && failure.reasons.every(reason => prior.reasons.includes(reason))))
        && located.unrepresentedSourceCount <= before.unrepresentedSourceCount
        && located.reportIssues.every(issue => before.reportIssues.includes(issue))
        && located.gapPageIds.every(pageId => before.gapPageIds.includes(pageId))) {
        for (const [key, value] of confirmed) oldLocations.set(key, value);
        group = { ...group, nativeVerification: { candidateKeys: group.nativeVerification?.candidateKeys ?? [],
          locations: Object.fromEntries(locations) } };
        before = located;
      }
    }
    const missing = new Set(before.candidateFailures.map(failure => failure.candidate.localKey));
    const targets = pdfEvidenceBindingTargets(before, missing);
    const unresolvedPositions = new Set<string>();
    for (const failure of before.candidateFailures) {
      if (failure.reasons.includes('source_binding_requires_unique_mapping')) {
        targets.add(failure.candidate.localKey);
        unresolvedPositions.add(failure.candidate.localKey);
      }
    }
    for (const key of unreviewed) targets.delete(key);
    const layouts = new Map([[page, layout]]);
    const bounds = new Map([[page, baselines]]);
    // 行段内暂未发生冲突的整表行也需要列位置。同页其他行段合并后才会发生逐项对账。
    const candidatesForColumnProof = new Set(group.reading.extraction.candidates.flatMap(candidate => {
      const slot = candidate.sourceBinding?.structuredSlot;
      const unlocated = unresolvedPositions.has(candidate.localKey)
        && !candidate.sourceBinding?.findingEvidence.some(ref => oldLocations.has(ref.sourceSpanId));
      return candidate.value.kind === 'numeric' && slot?.kind === 'table_cell'
        && (unreviewed.has(candidate.localKey) || group.review && (!slot.columnEvidence.length || unlocated))
        ? [candidate.localKey] : [];
    }));
    const aligned = candidatesForColumnProof.size && bindReviewedPdfTableRows(group.reading, layouts, candidatesForColumnProof, bounds);
    for (const key of aligned ? aligned.candidateKeys : []) targets.delete(key);
    const recovered = targets.size && bindReviewedPdfBandEvidence(
      aligned ? aligned.reading : group.reading, layouts, targets, bounds, oldLocations);
    const correction = recovered && aligned ? { reading: recovered.reading,
      locations: new Map([...aligned.locations, ...recovered.locations]) } : recovered || aligned;
    if (!correction) return group;
    const provenInitial = aligned ? aligned.candidateKeys.filter(key => unreviewed.delete(key)) : [];
    const excerptReceipts = { ...group.excerptReceipts };
    for (const key of correction.locations.keys()) excerptReceipts[key] ??= group.receipt;
    const locations = new Map([...oldLocations, ...correction.locations]);
    const proposed: ImageReadingGroup = { ...group, reading: correction.reading, excerptReceipts,
      ...(provenInitial.length ? { unreviewedCandidateKeys: [...unreviewed] } : {}),
      nativeVerification: { candidateKeys: [...new Set([...(group.nativeVerification?.candidateKeys ?? []), ...provenInitial])],
        locations: Object.fromEntries(correction.reading.sourceExcerpts.flatMap(excerpt => {
          const location = locations.get(excerpt.localKey);
          return location ? [[excerpt.localKey, location]] : [];
        })) } };
    // 只有可选的本地增强能在这里回退。保留上一份页组回执，再按正常规则挂待核。
    if (!verifiedImageGroupSchema.shape.group.safeParse(proposed).success) return group;
    const after = this.validate(correction.reading, prepared, bundle, excerptReceipts, incomplete, undefined, locations, unreviewed);
    if (!after.mapped || !aligned && after.candidateFailures.length >= before.candidateFailures.length
      || after.candidateFailures.some(failure => !missing.has(failure.candidate.localKey))
      || after.reportIssues.some(issue => !before.reportIssues.includes(issue))
      || after.gapPageIds.some(page => !before.gapPageIds.includes(page))) return group;
    return { ...proposed, ...(group.review ? { review: { ...group.review, readingHash: stableHash(correction.reading) } } : {}) };
  }

  private async recoverReviewedTableRows(groups: ImageReadingGroup[], prepared: PreparedOriginalModelInput,
    signature: string, incomplete: string[], mayRequest: boolean): Promise<ImageReadingGroup[]> {
    const documentId = groups[0]!.reading.documentId;
    const pageId = groups[0]!.pages[0]!;
    const bundle = this.store.getDocumentExtractionBundle(documentId);
    type TableFrame = { quote: string; receipt: Receipt };
    const plan = (group: ImageReadingGroup) => {
      const locations = new Map(Object.entries(group.nativeVerification?.locations ?? {}));
      const before = this.validate(group.reading, prepared, bundle, group.excerptReceipts, incomplete, undefined, locations);
      const failed = new Set(before.candidateFailures.map(item => item.candidate.localKey));
      const includeMissingSlots = Boolean(group.rowBand && group.review);
      const unresolved = new Set(before.validationDiagnostics.filter(diagnostic => failed.has(diagnostic.targetId)
        && diagnostic.reasonCode === 'direct_original_structured_slot_invalid').map(diagnostic => diagnostic.targetId));
      if (includeMissingSlots) for (const { candidate, reasons } of before.candidateFailures) {
        if (!candidate.sourceBinding?.structuredSlot && reasons.includes('direct_original_finding_source_required')) {
          unresolved.add(candidate.localKey);
        }
      }
      const recoverableRows = new Set(includeMissingSlots
        ? group.deferredTableFindings?.filter(fallback => fallback.wholeRow).map(fallback => fallback.candidateKey) : []);
      // 误用表头当结果的候选须用已经收到的整表补证，不增加旧出站清单的目标。
      const localRows = before.candidateFailures.filter(({ candidate, reasons }) => recoverableRows.has(candidate.localKey)
        && reasons.includes('direct_original_evidence_role_mismatch')).map(({ candidate }) => candidate.localKey);
      return { group, before, failed, unresolved, includeMissingSlots, localRows,
        targets: prepareReviewedTableRepair(group.reading, pageId, unresolved, includeMissingSlots).targets };
    };
    const tryBind = ({ group, before, failed, unresolved, includeMissingSlots, targets, localRows }: ReturnType<typeof plan>, frames: TableFrame[]) => {
      if (!targets.length && !localRows.length) return group;
      const sources = [...group.reading.sourceExcerpts];
      const represented = new Set(sources.filter(excerpt => excerpt.clarity === 'clear'
        && (excerpt.role === 'context' || excerpt.role === 'finding')).map(excerpt => excerpt.quote));
      const excerptReceipts = { ...group.excerptReceipts };
      for (const { quote, receipt } of frames) {
        if (represented.has(quote)) continue;
        const key = `reviewed_table_${stableHash([pageId, quote]).slice(0, 32)}`;
        sources.push({ localKey: key, pageSourceSpanId: pageId, role: 'context', clarity: 'clear', quote });
        excerptReceipts[key] = receipt;
        represented.add(quote);
      }
      const repair = bindReviewedTableRows({ ...group.reading, sourceExcerpts: sources }, pageId, new Set([...unresolved, ...localRows]),
        group.deferredTableFindings, includeMissingSlots, group.deferredTableHeadings);
      if (!repair) return group;
      for (const [id, parent] of repair.sourceKeys) {
        const receipt = excerptReceipts[parent];
        if (!receipt) return group;
        excerptReceipts[id] = receipt;
      }
      const locations = new Map(Object.entries(group.nativeVerification?.locations ?? {}));
      const band = group.rowBand;
      const image = prepared.imageMappings.find(mapping => mapping.sourceSpanId === pageId);
      if (prepared.manifest.mediaType === 'application/pdf' && band && !band.header
        && image && !image.rowBand && band.pageImageSha256 === image.sha256
        && band.pageImageHeight === image.height && Number.isInteger(band.top) && Number.isInteger(band.bottom)
        && band.top >= 0 && band.top < band.bottom && band.bottom <= image.height) {
        for (const [id, rowLabelHash] of repair.bandFindings) {
          const origin = group.excerptReceipts[id];
          if (!origin || origin.inputKind === 'native_text' || locations.has(id)) continue;
          locations.set(id, { version: 1, top: band.top, bottom: band.bottom,
            rasterBand: { pageImageSha256: band.pageImageSha256, pageImageHeight: band.pageImageHeight, rowLabelHash } });
        }
      }
      const after = this.validate(repair.reading, prepared, bundle, excerptReceipts, incomplete, undefined, locations);
      if (!after.mapped || after.candidateFailures.length >= before.candidateFailures.length
        || after.candidateFailures.some(item => !failed.has(item.candidate.localKey))
        || after.unrepresentedSourceCount > before.unrepresentedSourceCount
        || after.reportIssues.some(issue => !before.reportIssues.includes(issue))
        || after.gapPageIds.some(page => !before.gapPageIds.includes(page))) return group;
      return { ...group, reading: repair.reading, excerptReceipts,
        ...(locations.size ? { nativeVerification: { candidateKeys: group.nativeVerification?.candidateKeys ?? [],
          locations: Object.fromEntries(locations) } } : {}),
        review: { ...group.review!, readingHash: stableHash(repair.reading) } };
    };
    const existingFrames = groups.flatMap(group => group.reading.sourceExcerpts.flatMap(excerpt => {
      const receipt = group.excerptReceipts[excerpt.localKey];
      return receipt && excerpt.clarity === 'clear' && (excerpt.role === 'finding' || excerpt.role === 'context')
        && excerpt.quote.includes('\t') && excerpt.quote.includes('\n') ? [{ quote: excerpt.quote, receipt }] : [];
    }));
    const plans = groups.map(plan);
    const staged = plans.map(item => tryBind(item, existingFrames));
    if (!mayRequest) return staged;
    const planRemaining = (current: ImageReadingGroup[]) => current.map((group, index) =>
      group === plans[index]!.group ? plans[index]! : plan(group));
    const verifyPendingHeadingBand = async (current: ImageReadingGroup[]) => {
      const image = prepared.imageMappings.find(mapping => mapping.sourceSpanId === pageId);
      if (!image || image.rowBand || prepared.manifest.mediaType !== 'application/pdf') return current;
      for (const [index, item] of planRemaining(current).entries()) {
        const { group, localRows } = item;
        const band = group.rowBand;
        if (!band || band.header || band.pageImageSha256 !== image.sha256 || band.pageImageHeight !== image.height
          || !Number.isSafeInteger(band.top) || !Number.isSafeInteger(band.bottom) || band.top < 0
          || band.bottom > image.height || band.top >= band.bottom || band.bottom - band.top >= image.height) continue;
        const unreviewed = new Set(group.unreviewedCandidateKeys);
        const targets = prepareReviewedBandTableRepair(group.reading, pageId, localRows.filter(key => !unreviewed.has(key)),
          group.deferredTableFindings ?? []);
        if (!targets.length) continue;
        const [crop] = await renderDirectOriginalPdfRowBands(image, [band], prepared.tempRoot);
        if (!crop) return current;
        const proof = { imageCrops: [{ imageIndex: 0, originalImageSha256: image.sha256, sourceImageSha256: crop.sha256,
          originalWidth: image.width, originalHeight: image.height, left: 0, right: image.width,
          top: band.top, bottom: band.bottom, method: 'row_band_v1' }] };
        const turn = buildDirectOriginalTableRepairTurn({ pageId, targets }, prepared.originalSha256);
        const prompt = turn.prompt.replace('# DIRECT_ORIGINAL_P03\n', '# DIRECT_ORIGINAL_P03\n随附图片只包含该原页的待核行段。'
          + '只录裁图内能看到的真实表头与所请求的行，每行逐列保留空格位，不从页外补齐。result 优先只写结果格字面，单列单位保留在表格内。\n')
          + `\nP03_SOURCE_PROOF=${JSON.stringify(proof)}`;
        const proofSignature = stableHash([signature, group.reading, 'reviewed_table_row_band_v1']);
        const result = await this.runScopedImageTurn(documentId, proofSignature, 'repair_extraction',
          prompt, turn.outputSchema, [crop], decodeDirectOriginalTableRepair);
        if (result.status !== 'returned') return current;
        const receipt = { threadId: result.response.threadId, turnId: result.response.turnId };
        if ([group.receipt, ...Object.values(group.excerptReceipts)]
          .some(prior => prior.threadId === receipt.threadId && prior.turnId === receipt.turnId)) return current;
        const reply = decodeDirectOriginalTableRepair(result.response.output);
        const verified = reply && verifiedBandTableReply(reply, pageId, targets);
        if (!verified?.keys.size) return current;
        const corrected = tryBind({ ...item, unresolved: new Set(), targets: [], localRows: [...verified.keys] },
          verified.frames.map(quote => ({ quote, receipt })));
        return corrected === group ? current : current.map((prior, offset) => offset === index ? corrected : prior);
      }
      return current;
    };
    const targetId = (band: number, key: string) => groups.length === 1 ? key : `band_${band}_${key}`;
    const requestTargets = (current: ReturnType<typeof plan>[]) => current.flatMap(({ targets }, band) =>
      targets.map(target => ({ ...target, candidate: { ...target.candidate,
        localKey: targetId(band, target.candidate.localKey) } })));
    const validateMerged = (parts: ImageReadingGroup[]) => {
      const merged = mergeImageReadingGroups(documentId, parts, []);
      return this.validate(merged.reading, prepared, bundle, merged.excerptReceipts, incomplete, undefined, merged.pdfTextLocations);
    };
    const verifyTable = async (current: ReturnType<typeof plan>[], targets: ReturnType<typeof requestTargets>,
      continuation: 'initial' | 'saved' | 'remaining' = 'initial') => {
      const inputGroups = current.map(item => item.group);
      const turn = buildDirectOriginalTableRepairTurn({ pageId, targets }, prepared.originalSha256);
      const { outputSchema } = turn;
      const prompt = continuation === 'remaining' ? turn.prompt.replace('\nTABLE_REPAIR_REQUEST=',
        '\n如原页是同一张连续表，table text 请逐字覆盖真实表头、已核行、待核行和其间全文。已核行只作对齐上下文，bindings 只填本次列出的目标。\n\nTABLE_REPAIR_REQUEST=')
        : turn.prompt;
      const proofSignature = stableHash([signature, inputGroups.map(group => group.reading)]);
      if (continuation === 'saved') {
        const checkpointKey = scopedImageTurnSignature(proofSignature, 'repair_extraction', prompt, outputSchema, prepared.imageMappings);
        const checkpoint = this.store.getExtractionChunkCheckpoint(this.guard(documentId), documentId, checkpointKey);
        // 旧槽位请求只能从同一作业、同一输入签名的真实回包续接。
        if (scopedTurnCheckpointSchema.safeParse(checkpoint?.output).data?.status !== 'returned') return null;
      }
      const result = await this.runScopedImageTurn(documentId, proofSignature, 'repair_extraction',
        prompt, outputSchema, prepared.imageMappings, decodeDirectOriginalTableRepair);
      if (result.status !== 'returned') return inputGroups;
      const receipt = { threadId: result.response.threadId, turnId: result.response.turnId };
      if (inputGroups.flatMap(group => [group.receipt, ...Object.values(group.excerptReceipts)])
        .some(ref => ref.threadId === receipt.threadId && ref.turnId === receipt.turnId)) return inputGroups;
      const reply = decodeDirectOriginalTableRepair(result.response.output);
      if (!reply?.tables.length) return inputGroups;
      const frames = reply.tables.map(table => ({ quote: table.text, receipt }));
      const authorized = new Set(targets.map(target => target.candidate.localKey));
      const corrected = current.map((item, band) => {
        const selected = item.targets.filter(target => authorized.has(targetId(band, target.candidate.localKey)));
        return tryBind({ ...item, targets: selected, unresolved: new Set(selected.map(target => target.candidate.localKey)) }, frames);
      });
      if (inputGroups.length === 1 || corrected.every((group, index) => group === inputGroups[index])) return corrected;
      // 分段各自成立时，仍以整页合并结果保证新回包不会让已核行失去唯一映射。
      const before = validateMerged(inputGroups);
      const after = validateMerged(corrected);
      const previouslyHeld = new Set(before.candidateFailures.map(item => item.candidate.localKey));
      return after.mapped && after.candidateFailures.length < before.candidateFailures.length
        && after.candidateFailures.every(item => previouslyHeld.has(item.candidate.localKey))
        && after.unrepresentedSourceCount <= before.unrepresentedSourceCount
        && after.reportIssues.every(issue => before.reportIssues.includes(issue))
        && after.gapPageIds.every(page => before.gapPageIds.includes(page)) ? corrected : inputGroups;
    };
    const remaining = planRemaining(staged);
    const targets = requestTargets(remaining);
    if (!targets.length) return verifyPendingHeadingBand(staged);
    const legacyTargets = targets.filter(target => !target.missingSlot);
    const previous = legacyTargets.length && legacyTargets.length < targets.length
      ? await verifyTable(remaining, legacyTargets, 'saved') : null;
    const first = previous ?? await verifyTable(remaining, targets) ?? staged;
    if (first.every((group, index) => group === staged[index])) return verifyPendingHeadingBand(first);
    const next = planRemaining(first);
    const nextTargets = requestTargets(next);
    const originalIds = new Set(targets.map(target => target.candidate.localKey));
    // 只续核一次有实际进展的原页，且目标严格缩小。
    if (!nextTargets.length || nextTargets.length >= targets.length
      || nextTargets.some(target => !originalIds.has(target.candidate.localKey))) return verifyPendingHeadingBand(first);
    return verifyPendingHeadingBand(await verifyTable(next, nextTargets, 'remaining') ?? first);
  }

  private async verifyPendingScanTable(leading: ImageReadingGroup, group: ImageReadingGroup, prepared: PreparedOriginalModelInput,
    signature: string): Promise<ImageReadingGroup> {
    const [image]=prepared.imageMappings;
    const [pageId]=group.pages;
    const { documentId }=group.reading;
    if (!pageId || !image || image.sourceSpanId!==pageId || !group.rowBand || !leading.rowBand) return group;
    const provenUpper = leading.reading.extraction.candidates.some(candidate=>candidate.value.kind==='numeric'
      && candidate.sourceBinding?.findingEvidence.length===1 && candidate.sourceBinding.findingEvidence[0]?.quote===candidate.value.rawText
      && candidate.sourceBinding.headingEvidence.length===1 && candidate.sourceBinding.headingEvidence[0]?.quote===candidate.originalName
      && candidate.sourceBinding.headingEvidence[0]?.sourceSpanId===candidate.sourceBinding.findingEvidence[0]?.sourceSpanId
      && leading.nativeVerification?.locations[candidate.sourceBinding.findingEvidence[0].sourceSpanId]?.rasterBand?.pageImageSha256===image.sha256);
    if (!provenUpper) return group;
    const targets=prepareReviewedBandTableRepair(group.reading,pageId,group.unreviewedCandidateKeys??[],group.deferredTableFindings??[]);
    if (!targets.length || targets.length>32) return group;
    const paired=await scanTableProofImages(image,leading.rowBand,group.rowBand,prepared.tempRoot).catch(()=>undefined);
    if (!paired) return group;
    const turn=buildDirectOriginalTableRepairTurn({pageId,targets},prepared.originalSha256);
    const prompt=turn.prompt.replace('# DIRECT_ORIGINAL_P03\n','# DIRECT_ORIGINAL_P03\n第一图是同一原页的表头，第二图只含其后的待核行。独立核实两图的实际列位置、含义和顺序一致。仅抄录两图可见的列头和目标行。列无法对应或同名行无法区分时省略绑定。\n')
      .replace('逐字抄录列标题、完整结果行及两者之间的文字，保留换行和原顺序。','逐字抄录图中列标题和完整目标行，保留换行和原顺序。')
      + '\nP03_SOURCE_PROOF='+JSON.stringify({imageCrops:paired.map(item=>item.proof)});
    const repairSignature=stableHash([signature,'scan_table_pending_v1',leading.review?.outputHash,group.reading]);
    const reply=await this.runScopedImageTurn(documentId,repairSignature,'repair_extraction',prompt,turn.outputSchema,
      paired.map(item=>item.image),decodeDirectOriginalTableRepair).catch((error: unknown)=>{
      if (getCodexTurnFailureDetails(error)?.code === 'CODEX_REQUEST_DISPATCH_PAUSED') return;
      throw error;
    });
    if (reply?.status!=='returned') return group;
    const receipt={threadId:reply.response.threadId,turnId:reply.response.turnId};
    if ([leading.receipt,group.receipt,...Object.values(group.excerptReceipts)].some(old=>
      old.threadId===receipt.threadId && old.turnId===receipt.turnId)) return group;
    const decoded=decodeDirectOriginalTableRepair(reply.response.output);
    const checked=decoded && verifiedBandTableReply(decoded,pageId,targets);
    if (!checked?.keys.size) return group;
    const frames=checked.frames.map(quote=>({localKey:`scan_table_${stableHash([pageId,quote]).slice(0,32)}`,
      pageSourceSpanId:pageId,role:'context' as const,clarity:'clear' as const,quote}));
    const projection={...group.reading,sourceExcerpts:[...group.reading.sourceExcerpts,...frames],
      extraction:{...group.reading.extraction,candidates:group.reading.extraction.candidates.map(candidate=>
        checked.keys.has(candidate.localKey) && candidate.sourceBinding
          ? {...candidate,sourceBinding:{...candidate.sourceBinding,structuredSlot:undefined}} : candidate)}};
    const repaired=bindReviewedTableRows(projection,pageId,checked.keys,[],true);
    if (!repaired) return group;
    const confirmed=new Set(repaired.candidateKeys);
    const priorCandidates=new Map(group.reading.extraction.candidates.map(candidate=>[candidate.localKey,candidate]));
    const reading={...repaired.reading,extraction:{...repaired.reading.extraction,
      candidates:repaired.reading.extraction.candidates.map(candidate=>confirmed.has(candidate.localKey)
        ? candidate : priorCandidates.get(candidate.localKey)!)}};
    const excerptReceipts={...group.excerptReceipts,...Object.fromEntries(frames.map(frame=>[frame.localKey,receipt]))};
    for (const [id,parent] of repaired.sourceKeys) {
      if (!excerptReceipts[parent]) return group;
      excerptReceipts[id]=excerptReceipts[parent]!;
    }
    const unreviewed=(group.unreviewedCandidateKeys??[]).filter(key=>!confirmed.has(key));
    const bundle=this.store.getDocumentExtractionBundle(documentId);
    const validate=(group:ImageReadingGroup)=>this.validate(group.reading,prepared,bundle,group.excerptReceipts,
      [pageId],undefined,new Map(Object.entries(group.nativeVerification?.locations??{})),new Set(group.unreviewedCandidateKeys));
    const before=validate(group);
    const locations={...group.nativeVerification?.locations};
    for (const [id,rowLabelHash] of repaired.bandFindings) {
      const band=group.rowBand;
      locations[id]={version:1,top:band.top,bottom:band.bottom,
        rasterBand:{pageImageSha256:band.pageImageSha256,pageImageHeight:band.pageImageHeight,rowLabelHash}};
    }
    if (repaired.bandFindings.size!==confirmed.size) return group;
    const proposed={...group,reading,excerptReceipts,unreviewedCandidateKeys:unreviewed,
      nativeVerification:{candidateKeys:group.nativeVerification?.candidateKeys??[],locations}};
    const after=validate(proposed);
    if (!after.mapped || after.candidateFailures.some(failure=>confirmed.has(failure.candidate.localKey)
      || !before.candidateFailures.some(old=>old.candidate.localKey===failure.candidate.localKey))
      || after.reportIssues.some(issue=>!before.reportIssues.includes(issue))
      || after.unrepresentedSourceCount>before.unrepresentedSourceCount) return group;
    return {...proposed,review:{policy:'model_semantics_v1',readingHash:stableHash(reading),
      inputHash:reply.response.inputSignature,outputHash:stableHash(reply.response.output),...receipt,
      transmissionId:reply.response.transmissionId,targetIds:[...confirmed]}};
  }

  private async recoverReviewedTableColumns(group: ImageReadingGroup, prepared: PreparedOriginalModelInput,
    image: DirectOriginalImageMapping, signature: string, incomplete: string[]): Promise<ImageReadingGroup> {
    const { reading } = group;
    const pageId = image.sourceSpanId;
    const layout = prepared.pdfPageTexts?.find(page => page.page === image.page)?.layout;
    const targets = prepareReviewedTableColumns(reading, pageId, layout);
    if (!targets.length) return group;
    const { documentId } = reading;
    const unreviewed = new Set(group.unreviewedCandidateKeys);
    const eligible = targets.filter(({ candidate }) => !unreviewed.has(candidate.localKey));
    if (!eligible.length) return group;
    const requestSignature = stableHash([signature, reading]);
    const crop = eligible.length === 1 && eligible[0]?.focused ? eligible[0].crop : undefined;
    const focusedRow = crop && await cropReviewedTableRow(image, crop, prepared.tempRoot).catch(() => undefined);
    if (crop && !focusedRow) return group;
    const images = focusedRow ? [focusedRow.image] : [image];
    const legacy = buildReviewedTableColumnsTurn(pageId, prepared.originalSha256, eligible);
    const evidence = eligible.length === 1 && eligible[0]?.focused
      ? buildReviewedTableColumnsTurn(pageId, prepared.originalSha256, eligible, 'evidence') : undefined;
    const key = scopedImageTurnSignature(requestSignature, 'repair_extraction', legacy.prompt, legacy.outputSchema, [image]);
    const checkpoint = this.store.getExtractionChunkCheckpoint(this.guard(documentId), documentId, key);
    const saved = checkpoint && scopedTurnCheckpointSchema.parse(checkpoint.output);
    const useLegacy = !evidence || !focusedRow && Boolean(saved && saved.status !== 'ready');
    let turn = !useLegacy && evidence ? evidence : legacy;
    if (focusedRow) turn = { ...turn, prompt: turn.prompt + '\nP03_SOURCE_PROOF=' + JSON.stringify({ imageCrops: [focusedRow.proof] }) };
    let decode = useLegacy ? decodeReviewedTableColumns : decodeVerifiedTableColumnFields;
    let result = await this.runScopedImageTurn(documentId, requestSignature, 'repair_extraction',
      turn.prompt, turn.outputSchema, images, decode);
    if (result.status !== 'returned') return group;
    const prior = [group.receipt, ...Object.values(group.excerptReceipts)];
    const alreadyUsed = ({ threadId, turnId }: Receipt) => prior.some(ref => ref.threadId === threadId && ref.turnId === turnId);
    if (alreadyUsed(result.response)) return group;
    const apply = (output: unknown, isLegacy: boolean) => {
      const full = (isLegacy ? decodeReviewedTableColumns : decodeVerifiedTableColumns)(output);
      const resolved = !focusedRow && full ? applyReviewedTableColumns(reading, pageId, eligible, full) : undefined;
      const columns = isLegacy ? full : decodeVerifiedTableColumnFields(output);
      return resolved ?? (columns && applyReviewedTableColumnsWithPendingReference(reading, pageId, eligible, columns));
    };
    let corrected = apply(result.response.output, useLegacy);
    const legacyReply = useLegacy ? decodeReviewedTableColumns(result.response.output) : undefined;
    if (!corrected && evidence && legacyReply && needsIndependentColumnReference(legacyReply, eligible)) {
      // 只对已返回且能确定是同一原行的参考栏矛盾补一次。新签名可正常续接。
      prior.push(result.response);
      turn = evidence;
      decode = decodeVerifiedTableColumnFields;
      result = await this.runScopedImageTurn(documentId, requestSignature, 'repair_extraction',
        turn.prompt, turn.outputSchema, [image], decode);
      if (result.status !== 'returned' || alreadyUsed(result.response)) return group;
      corrected = apply(result.response.output, false);
    }
    const { threadId, turnId } = result.response;
    if (!corrected) return group;
    const bundle = this.store.getDocumentExtractionBundle(documentId);
    const locations = new Map(Object.entries(group.nativeVerification?.locations ?? {}));
    const previousProof = new Map(group.tableColumnProofs?.map(proof => [proof.candidateKey, proof]));
    const columnProofs = new Map([...previousProof, ...corrected.proofs.map(proof => [proof.candidateKey, proof] as const)]);
    const before = this.validate(reading, prepared, bundle, group.excerptReceipts, incomplete, undefined, locations, unreviewed, previousProof);
    const excerptReceipts = { ...group.excerptReceipts,
      ...Object.fromEntries(corrected.added.map(id => [id, { threadId, turnId }])) };
    const after = this.validate(corrected.reading, prepared, bundle, excerptReceipts, incomplete, undefined, locations, unreviewed, columnProofs);
    if (!after.mapped || after.candidateFailures.length >= before.candidateFailures.length
      || after.candidateFailures.some(item => !before.candidateFailures.some(previous => previous.candidate.localKey === item.candidate.localKey))
      || after.unrepresentedSourceCount > before.unrepresentedSourceCount
      || after.reportIssues.some(issue => !before.reportIssues.includes(issue))
      || after.gapPageIds.some(page => !before.gapPageIds.includes(page))) return group;
    return { ...group, reading: corrected.reading, excerptReceipts,
      ...(columnProofs.size ? { tableColumnProofs: [...columnProofs.values()] } : {}),
      review: { ...group.review!, readingHash: stableHash(corrected.reading) } };
  }

  private async recoverSinglePageReferences(documentId: string, signature: string, state: ReadingCheckpoint,
    prepared: PreparedOriginalModelInput, bundle: DocumentExtractionBundle, validation: ReturnType<DirectOriginalExtractionPipeline['validate']>,
    pdfTextLocations?: ReadonlyMap<string, PdfTextLocation>) {
    if (!state.fixedReviewWire || state.repairContentRetry || prepared.imageMappings.length !== 1) return null;
    const pageId = prepared.imageMappings[0]!.sourceSpanId;
    const missing = new Set(validation.candidateFailures.map(failure => failure.candidate.localKey));
    const diagnostics = validation.validationDiagnostics.filter(diagnostic => missing.has(diagnostic.targetId)
      && diagnostic.reasonCode === 'direct_original_structured_slot_invalid');
    const reading = state.reading;
    const request = prepareDirectOriginalTableRepair(reading, pageId, new Set(diagnostics.map(diagnostic => diagnostic.targetId)));
    if (!request.targets.length) return this.recoverMissingHeader(documentId, signature, state, prepared, bundle, validation);
    const { prompt, outputSchema } = buildDirectOriginalTableRepairTurn(request, prepared.originalSha256);
    // 请求仍绑定未发送的完整候选快照，避免精简正文导致不同版本共用一份回执。
    const result = await this.runScopedImageTurn(documentId, stableHash([signature, reading]), 'repair_extraction',
      prompt, outputSchema, prepared.imageMappings, decodeDirectOriginalTableRepair);
    if (result.status !== 'returned') return null;
    const response = result.response;
    const reply = decodeDirectOriginalTableRepair(response.output);
    if (!reply || state.receipt.threadId === response.threadId && state.receipt.turnId === response.turnId
      || Object.values(state.excerptReceipts).some(receipt => receipt.threadId === response.threadId && receipt.turnId === response.turnId)) return null;
    const nativePageText = prepared.pdfPageTexts?.find(page => page.page === prepared.imageMappings[0]!.page
      && page.layout?.reviewTextCoverage === 'native_glyphs')?.nativeText;
    const applied = applyDirectOriginalTableRepair(reading, request, reply, nativePageText);
    if (!applied) return null;
    const corrected = applied.reading;
    const receipt = { threadId: response.threadId, turnId: response.turnId };
    const excerptReceipts = { ...state.excerptReceipts };
    for (const excerpt of corrected.sourceExcerpts) if (!Object.hasOwn(excerptReceipts, excerpt.localKey)) {
      excerptReceipts[excerpt.localKey] = receipt;
    }
    const checked = this.validate(corrected, prepared, bundle, excerptReceipts, state.incompletePageSourceSpanIds, undefined, pdfTextLocations);
    const remaining = new Set(checked.candidateFailures.map(failure => failure.candidate.localKey));
    const candidateKeys = applied.candidateKeys.filter(key => !remaining.has(key));
    if (!checked.mapped || [...remaining].some(key => !missing.has(key)) || !candidateKeys.length
      || checked.gapPageIds.some(page => !validation.gapPageIds.includes(page))
      || checked.reportIssues.some(issue => !validation.reportIssues.includes(issue))) return null;
    return { corrected, excerptReceipts, checked,
      review: { policy: 'model_semantics_v1' as const, readingHash: stableHash(corrected), inputHash: response.inputSignature,
        outputHash: stableHash(reply), ...receipt, transmissionId: response.transmissionId,
        targetIds: [pageId, ...request.targets.map(target => target.candidate.localKey)],
        pageSourceSpanIds: [pageId], candidateKeys } };
  }

  private async recoverMissingHeader(documentId: string, signature: string, state: ReadingCheckpoint,
    prepared: PreparedOriginalModelInput, bundle: DocumentExtractionBundle, baseline: ReturnType<DirectOriginalExtractionPipeline['validate']>) {
    if (!this.options.repartitionTimedOutApiGroups || !baseline.candidateFailures.some(failure =>
      failure.reasons.includes('direct_original_evidence_mismatch'))) return null;
    const pageId = prepared.imageMappings[0]!.sourceSpanId;
    const planned = prepareDirectOriginalHeaderRepair(state.reading, pageId, prepared.originalSha256);
    if (!planned) return null;
    const result = await this.runScopedImageTurn(documentId, stableHash([signature, state.reading]), 'repair_extraction',
      planned.prompt, planned.outputSchema, prepared.imageMappings, planned.decode);
    if (result.status !== 'returned') return null;
    const response = result.response;
    if (state.receipt.threadId === response.threadId && state.receipt.turnId === response.turnId
      || Object.values(state.excerptReceipts).some(receipt => receipt.threadId === response.threadId && receipt.turnId === response.turnId)) return null;
    const added = planned.complete(response.output);
    if (!added.length) return null;
    const corrected = { ...state.reading, sourceExcerpts: [...state.reading.sourceExcerpts, ...added] };
    const receipt = { threadId: response.threadId, turnId: response.turnId };
    const excerptReceipts = { ...state.excerptReceipts, ...Object.fromEntries(added.map(source => [source.localKey, receipt])) };
    const checked = this.validate(corrected, prepared, bundle, excerptReceipts, state.incompletePageSourceSpanIds);
    const missing = new Set(baseline.candidateFailures.map(failure => failure.candidate.localKey));
    const remaining = new Set(checked.candidateFailures.map(failure => failure.candidate.localKey));
    const candidateKeys = [...missing].filter(key => !remaining.has(key));
    if (!checked.mapped || checked.state !== 'trusted' || !candidateKeys.length || [...remaining].some(key => !missing.has(key))
      || checked.gapPageIds.some(page => !baseline.gapPageIds.includes(page))
      || checked.reportIssues.some(issue => !baseline.reportIssues.includes(issue))) return null;
    return { corrected, excerptReceipts, checked,
      review: { policy: 'model_semantics_v1' as const, readingHash: stableHash(corrected), inputHash: response.inputSignature,
        outputHash: stableHash(response.output), ...receipt, transmissionId: response.transmissionId,
        targetIds: planned.targets.map(target => target.id), pageSourceSpanIds: [pageId], candidateKeys } };
  }

  private validate(reading: DirectOriginalReadingResult, prepared: PreparedOriginalModelInput,
    bundle: DocumentExtractionBundle, receipts: Record<string, Receipt>, incompletePageSourceSpanIds: string[] = [],
    sourceRefinementReview?: DirectOriginalSourceRefinementReview, pdfTextLocations?: ReadonlyMap<string, PdfTextLocation>,
    unreviewedCandidateKeys?: ReadonlySet<string>, columnProofs?: ReadonlyMap<string, ReviewedTableColumnProof>) {
    const userAssigned = userAssignedSubject(bundle);
    const pageIds = new Set(prepared.manifest.spans.map((span) => span.id));
    const pageErrors = reading.pageReadings.filter((page) => !pageIds.has(page.sourceSpanId))
      .map(() => 'direct_original_page_unknown');
    if (reading.sourceExcerpts.some((excerpt) => !pageIds.has(excerpt.pageSourceSpanId))) {
      pageErrors.push('direct_original_excerpt_page_unknown');
      return { state: 'unproven' as const, userAssigned, reportIssues: pageErrors,
        candidateFailures: reading.extraction.candidates.map((candidate) => ({ candidate, reasons: pageErrors })),
        validationDiagnostics: [] as DirectOriginalCandidateDiagnostic[],
        gapPageIds: [...pageIds], unrepresentedSourceCount: 0, unrepresentedSourceKeys: [] as string[],
        mapped: null, admissionPreview: null, fieldReviews: [] as DirectOriginalFieldAdmissionReview[],
        columnFields: new Map<string, ObservationColumnFields>(),
        originalMappedExtraction: null };
    }
    const mapped = materialize(reading, prepared, bundle.manifest, receipts, this.modelId, pdfTextLocations);
    const originalExtraction = mapped.extraction;
    const modelPolicy = this.options.semanticReviewPolicy === 'model';
    const metadataProjection = modelPolicy ? { metadata: originalExtraction.reportMetadata ?? null, reviews: [] }
      : projectDirectOriginalMetadataFields(originalExtraction.reportMetadata, mapped.manifest, reading.documentId);
    const fieldReviews: DirectOriginalFieldAdmissionReview[] = metadataProjection.reviews.length
      ? [{ kind: 'metadata', original: originalExtraction.reportMetadata!, fields: metadataProjection.reviews }] : [];
    const columnFields = new Map<string, ObservationColumnFields>();
    const sources = new Map(reading.sourceExcerpts.map(source => [source.localKey, source]));
    mapped.extraction = { ...mapped.extraction, reportMetadata: metadataProjection.metadata,
      candidates: mapped.extraction.candidates.map((candidate, index) => {
        const proof = columnProofs?.get(candidate.localKey);
        const row = proof && sources.get(proof.rowSourceSpanId);
        const limit = proof && sources.get(proof.detectionLimitSourceSpanId);
        const rowReceipt = row && receipts[row.localKey];
        const limitReceipt = limit && receipts[limit.localKey];
        const rowId = row && mapped.ids.get(row.localKey);
        const limitId = limit && mapped.ids.get(limit.localKey);
        const verified = proof && rowId && limitId && row?.role === 'context' && limit?.role === 'context'
          && row.clarity === 'clear' && limit.clarity === 'clear' && row.pageSourceSpanId === proof.pageSourceSpanId
          && limit.pageSourceSpanId === proof.pageSourceSpanId && rowReceipt && limitReceipt
          && rowReceipt.inputKind !== 'native_text' && limitReceipt.inputKind !== 'native_text'
          && rowReceipt.turnId === limitReceipt.turnId && rowReceipt.threadId === limitReceipt.threadId
          && limit.quote.split('\t')[1] === proof.detectionLimitRaw
          && stableHash(reading.extraction.candidates[index]) === proof.candidateHash
          && !unreviewedCandidateKeys?.has(candidate.localKey);
        const referenceRangeReview = verified && proof.referenceRangeStatus === 'pending_review'
          ? { fieldPath: 'referenceRangeRaw', reasonCodes: [DIRECT_ORIGINAL_RANGE_REVIEW_REASON],
            evidence: [{ sourceSpanId: rowId, quote: null }] } : undefined;
        const projected = modelPolicy && !referenceRangeReview ? { candidate, reviews: [] }
          : projectDirectOriginalCandidateFields(candidate, mapped.manifest, {
          personConsistent: identityState(reading, bundle) === 'trusted', overwritesUserLockedValue: false,
          reportMetadata: originalExtraction.reportMetadata ?? null,
          ...(referenceRangeReview ? { referenceRangeReview } : {}) });
        if (verified && projected.candidate.referenceRangeRaw === null
          && (proof.referenceRangeStatus === 'not_printed' || projected.reviews.some(field => field.fieldPath === 'referenceRangeRaw'))) {
          columnFields.set(candidate.localKey, { referenceRangeStatus: proof.referenceRangeStatus,
            ...(proof.referenceRangeStatus === 'not_printed' ? { referenceRangeEvidence: [{ sourceSpanId: rowId, quote: null }] } : {}),
            detectionLimitRaw: proof.detectionLimitRaw, detectionLimitEvidence: [{ sourceSpanId: limitId, quote: proof.detectionLimitRaw }] });
        }
        if (projected.reviews.length) fieldReviews.push({ kind: 'candidate', original: candidate, fields: projected.reviews });
        return projected.candidate;
      }) };
    const state = identityState(reading, bundle);
    const reportIssues = [...pageErrors, ...validateDirectOriginalExtraction(mapped.extraction, mapped.manifest,
      { subjectPolicy: userAssigned ? 'user_assigned' : 'require_source_identity',
        allowedPrimarySourceSpanIds: [...pageIds], semanticPolicy: modelPolicy ? 'model' : 'legacy' })];
    for (const pageId of pageIds) if (!reading.pageReadings.some((page) => page.sourceSpanId === pageId)) {
      reportIssues.push('direct_original_page_reading_missing');
    }
    if (reading.pageReadings.some((page) => page.status === 'partial' || page.status === 'unreadable')) {
      reportIssues.push('direct_original_page_not_fully_read');
    }
    const contradictoryPageIds = new Set(reading.pageReadings.filter((page) =>
      (page.status === 'unreadable' || page.status === 'no_medical_content') && reading.sourceExcerpts.some((excerpt) =>
        excerpt.pageSourceSpanId === page.sourceSpanId && excerpt.clarity === 'clear'
        && ['finding', 'instruction'].includes(excerpt.role))).map((page) => page.sourceSpanId));
    if (contradictoryPageIds.size) reportIssues.push('direct_original_page_content_status_conflict');
    if (state !== 'trusted') reportIssues.push(state === 'conflict' ? 'person_conflict' : 'direct_original_subject_source_required');
    const validationDiagnostics: DirectOriginalCandidateDiagnostic[] = userAssigned ? [] : diagnoseDirectOriginalSubjectSources(reading);
    const dateBindingGaps = modelPolicy ? [] : reading.extraction.candidates.flatMap(candidate => explicitNoResult(candidate, reading)
      ? [] : diagnoseMissingDateBinding(candidate, reading));
    validationDiagnostics.push(...dateBindingGaps);
    reportIssues.push(...dateBindingGaps.map(diagnostic => diagnostic.reasonCode));
    const localSourceIds = new Map([...mapped.ids].map(([localKey, id]) => [id, localKey]));
    const candidateFailures = reading.extraction.candidates.flatMap((candidate, index) => {
      if (findingKeys(candidate, reading).some((key) => reading.sourceExcerpts.some((excerpt) =>
        excerpt.localKey === key && contradictoryPageIds.has(excerpt.pageSourceSpanId)))) {
        return [{ candidate, reasons: ['direct_original_page_content_status_conflict'] }];
      }
      if (explicitNoResult(candidate, reading)) return [];
      if (printedNonperformance(candidate.value)) return [{ candidate, reasons: ['direct_original_nonperformance_source_unresolved'] }];
      // 诊断只传字段位置与规则约束；模型原句仍复用目标及目录，不复制全文或永久来源ID。
      if (!modelPolicy) validationDiagnostics.push(...diagnoseDirectOriginalNoResult(candidate, reading));
      if (modelPolicy) validationDiagnostics.push(...diagnoseDirectOriginalStructuredSlot(mapped.extraction.candidates[index]!, mapped.manifest)
        .map(diagnostic => ({ ...diagnostic, ...(diagnostic.sourceSpanId
          ? { sourceSpanId: localSourceIds.get(diagnostic.sourceSpanId) ?? diagnostic.sourceSpanId } : {}) })));
      if (!modelPolicy) validationDiagnostics.push(...diagnoseDirectOriginalObservationCandidate(mapped.extraction.candidates[index]!, mapped.manifest,
        { personConsistent: state === 'trusted', overwritesUserLockedValue: false, reportMetadata: mapped.extraction.reportMetadata ?? null })
        .map((diagnostic) => ({ ...diagnostic, ...(diagnostic.sourceSpanId
          ? { sourceSpanId: localSourceIds.get(diagnostic.sourceSpanId) ?? diagnostic.sourceSpanId } : {}) })));
      const accepted = evaluateDirectOriginalObservationCandidate(mapped.extraction.candidates[index]!, mapped.manifest,
        { personConsistent: state === 'trusted', overwritesUserLockedValue: false, reportMetadata: mapped.extraction.reportMetadata ?? null,
          semanticPolicy: modelPolicy ? 'model' : 'legacy' });
      return accepted.decision === 'accept' || accepted.decision === 'accept_with_warnings' ? []
        : [{ candidate, reasons: accepted.reasons }];
    });
    // 读到了什么与能否覆盖旧事实是两项独立判断。后续业务暂存不能把清楚结果改称漏读。
    const structuralFailureKeys = new Set([...candidateFailures.map(({ candidate }) => candidate.localKey),
      ...unreviewedCandidateKeys ?? []]);
    let admissionPreview: DirectOriginalAdmissionPreview | null = null;
    if (state === 'trusted') {
      // 与正式保存共享只读决策。这里不保存来源、接纳决定或任何医疗值，临时ID只在内存使用。
      const observations = mapped.extraction.candidates.flatMap((candidate, index) =>
        structuralFailureKeys.has(candidate.localKey) || explicitNoResult(reading.extraction.candidates[index]!, reading) ? []
          : [{ ...observation(candidate, 'direct-original-admission-preview', reading.documentId, mapped.manifest),
            ...columnFields.get(candidate.localKey),
            candidate: originalExtraction.candidates[index]! }]);
      const preview = this.store.previewDirectOriginalAdmission({ personId: bundle.personId,
        documentId: reading.documentId, manifest: mapped.manifest, observations,
        fieldReviews,
        ...(this.executionGuard ? { executionGuard: this.executionGuard } : {}),
        reportMetadata: reportIssues.some((issue) => issue.startsWith('direct_original_evidence_')
          || issue.startsWith('direct_original_primary_clinical_time_')
          || issue === 'direct_original_reference_changed') ? null : mapped.extraction.reportMetadata ?? null,
        ...(sourceRefinementReview ? { sourceRefinementReview } : {}) });
      admissionPreview = preview;
      reportIssues.push(...preview.reportReasonCodes);
      for (const held of preview.held) {
        // 只按模型自身稳定localKey接回原候选；永久来源ID和正式记录绝不能混入P03请求。
        const candidate = reading.extraction.candidates.find((item) => item.localKey === held.candidate.localKey);
        if (!candidate) throw new Error('DIRECT_ORIGINAL_PREVIEW_CANDIDATE_SCOPE_INVALID');
        const existing = candidateFailures.find((failure) => failure.candidate.localKey === candidate.localKey);
        if (existing) existing.reasons = [...new Set([...existing.reasons, ...held.reasons])];
        else candidateFailures.push({ candidate, reasons: [...new Set(held.reasons)] });
        if (held.reasons.includes('source_binding_requires_unique_mapping')) {
          validationDiagnostics.push({ targetId: candidate.localKey, reasonCode: 'source_binding_requires_unique_mapping',
            fieldPath: 'sourceBinding', constraint: '仅靠字段名或同一页不能证明是不同结果。若本项与对照来自同页不同表格、汇总区或波形读数区，请从原图读取一条实际包含两处完整局部框架及中间原文的连续共同context摘录，并保留各自窄finding与行列位置；不要拼接已有摘录。若是同一格，则修正本轮重复候选的来源，不把整行和单格各当一次检查。无法确认时保持不确定。' });
        }
      }
    }
    const coverage = inspectDirectOriginalCoverage(reading, modelPolicy ? 'model' : 'legacy');
    validationDiagnostics.push(...coverage.diagnostics);
    const emptyReadPageIds = reading.pageReadings.filter((page) => page.status === 'read'
      && !(page.resultInventory?.length && page.resultInventory.every(item => coverage.classifiedSourceKeys.has(item.sourceSpanId)))
      && !reading.extraction.candidates.some((candidate) => (candidate.sourceBinding?.findingEvidence ?? candidate.evidence)
        .map((ref) => ref.sourceSpanId).some((key) =>
        reading.sourceExcerpts.some((excerpt) => excerpt.localKey === key && excerpt.pageSourceSpanId === page.sourceSpanId))))
      .map((page) => page.sourceSpanId);
    if (emptyReadPageIds.length) reportIssues.push('direct_original_empty_read_result');
    reportIssues.push(...coverage.issues);
    // 页面已读不等于摘录已完成对账。明确用于栏目、共同表格或报告时间的原句不是孤立结果；
    // 它们的用途仍由各字段独立核验，不据此授予结果接纳或缩小字段竞争范围。
    const represented = new Set([...reading.extraction.candidates.flatMap(refKeys),
      ...metadataRefs(reading.extraction.reportMetadata), ...reading.extraction.subject.evidence.map((ref) => ref.sourceSpanId)]);
    const unrepresentedSources = reading.sourceExcerpts.filter((excerpt) => excerpt.role === 'finding'
      && excerpt.clarity === 'clear' && !represented.has(excerpt.localKey)
      && !coverage.classifiedSourceKeys.has(excerpt.localKey)
      && !excerptRepresentedInExpandedSource(excerpt, reading));
    if (unrepresentedSources.length) reportIssues.push('direct_original_readable_source_not_accounted');
    // 漏读页的定点修复必须真正补到可定位的结果或空白出处，不能只翻转“已读”状态。
    const recoveryGapPageIds = incompletePageSourceSpanIds.filter((pageId) => reading.pageReadings.some((page) =>
      page.sourceSpanId === pageId && page.status === 'read') && !reading.extraction.candidates.some((candidate) =>
      !structuralFailureKeys.has(candidate.localKey) && [...new Set([...findingKeys(candidate, reading),
        ...directOriginalNoResultSourceKeys(candidate, reading)])].some((key) => reading.sourceExcerpts.some((excerpt) =>
        excerpt.localKey === key && excerpt.pageSourceSpanId === pageId && excerpt.clarity === 'clear'
        && (['finding', 'instruction'].includes(excerpt.role)
          || directOriginalNoResultSourceKeys(candidate, reading).includes(key))))));
    if (recoveryGapPageIds.length) reportIssues.push('direct_original_page_recovery_missing_results');
    const gapPageIds = [...new Set([...contradictoryPageIds, ...recoveryGapPageIds, ...emptyReadPageIds, ...coverage.pageIds,
      ...unrepresentedSources.map((excerpt) => excerpt.pageSourceSpanId),
      ...[...pageIds].filter((pageId) => !reading.pageReadings.some((page) => page.sourceSpanId === pageId)),
      ...reading.pageReadings.filter((page) => page.status === 'partial' || page.status === 'unreadable').map((page) => page.sourceSpanId)])];
    return { state, userAssigned, reportIssues: [...new Set(reportIssues)], candidateFailures,
      validationDiagnostics, gapPageIds, unrepresentedSourceCount: unrepresentedSources.length,
      unrepresentedSourceKeys: unrepresentedSources.map(excerpt => excerpt.localKey),
      mapped, admissionPreview, fieldReviews, columnFields, originalMappedExtraction: originalExtraction };
  }

  private targets(reading: DirectOriginalReadingResult, prepared: PreparedOriginalModelInput,
    validation: ReturnType<DirectOriginalExtractionPipeline['validate']>): DirectOriginalRepairTarget[] {
    const targets = new Map<string, DirectOriginalRepairTarget>();
    const add = (targetId: string, nodeType: DirectOriginalRepairTarget['nodeType']) => {
      const old = targets.get(targetId);
      if (old && old.nodeType !== nodeType) throw new Error('DIRECT_ORIGINAL_REPAIR_NODE_COLLISION');
      targets.set(targetId, { targetId, nodeType });
    };
    const pageIds = new Set(prepared.manifest.spans.map(page => page.id));
    const candidateIds = new Set(reading.extraction.candidates.map(candidate => candidate.localKey));
    const addSourceTarget = (key: string) => {
      // 整页误填在证据字段时，应复核真实原页，不能把它变成同编号的摘录。
      if (pageIds.has(key)) add(key, 'page');
      else if (key !== 'subject' && key !== 'metadata' && !candidateIds.has(key)) add(key, 'excerpt');
    };
    // 错误页号的摘录即便未被候选引用，也会使整份来源无法映射。必须把摘录本身交回模型纠正，
    // 不能只补真实页清单后保留这个坏引用，更不能由程序猜它属于哪一页。
    for (const excerpt of reading.sourceExcerpts) {
      if (!prepared.manifest.spans.some(page => page.id === excerpt.pageSourceSpanId)) add(excerpt.localKey, 'excerpt');
    }
    for (const { candidate, reasons } of validation.candidateFailures) {
      add(candidate.localKey, 'candidate');
      const repairSourceAdmission = reasons.some(sourceAdmissionRepairCode);
      const mappedCandidate = validation.mapped?.extraction.candidates.find((item) => item.localKey === candidate.localKey);
      for (const key of refKeys(candidate)) {
        const excerpt = reading.sourceExcerpts.find((item) => item.localKey === key);
        const isFinding = findingKeys(candidate, reading).includes(key);
        const isHeading = candidate.sourceBinding?.headingEvidence.some((ref) => ref.sourceSpanId === key);
        const mappedHeadingRefs = mappedCandidate?.sourceBinding?.headingEvidence.filter((ref) =>
          ref.sourceSpanId === validation.mapped?.ids.get(key)) ?? [];
        const headingValid = mappedCandidate && validation.mapped && mappedHeadingRefs.length > 0
          && mappedHeadingRefs.every((ref) => isDirectOriginalHeadingReferenceValid(mappedCandidate, validation.mapped!.manifest, ref));
        const isCondition = candidate.clinicalContext?.conditions.some((ref) => ref.sourceSpanId === key);
        if (!excerpt || excerpt.clarity !== 'clear'
          || isFinding && !['finding', 'instruction'].includes(excerpt.role)
          || isHeading && !headingValid
          || isCondition && !isDirectOriginalConditionSourceRole(excerpt.role)) addSourceTarget(key);
        if (repairSourceAdmission && excerpt && ['finding', 'instruction', 'heading', 'context'].includes(excerpt.role)) {
          // 分槽/重复引文问题可由模型从必要原页补栏目或新引用；不凭部位、方法或结果猜字段身份。
          add(key, 'excerpt');
          if (prepared.manifest.spans.some((span) => span.id === excerpt.pageSourceSpanId)) add(excerpt.pageSourceSpanId, 'page');
        }
      }
    }
    for (const review of validation.fieldReviews) {
      if (review.kind !== 'candidate' || !review.fields.some(field => field.fieldPath === 'clinicalDate')) continue;
      add(review.original.localKey, 'candidate');
      add('metadata', 'metadata');
      const local = reading.extraction.candidates.find(candidate => candidate.localKey === review.original.localKey);
      for (const key of local ? refKeys(local) : []) {
        const excerpt = reading.sourceExcerpts.find(item => item.localKey === key);
        if (excerpt && prepared.manifest.spans.some(span => span.id === excerpt.pageSourceSpanId)) {
          add(excerpt.pageSourceSpanId, 'page');
        }
      }
    }
    // 字段级来源失败可能需要从真实原页另读独立摘录，而不只是重命名混合来源。
    // 仅开放诊断点名的当前文件实际原页；现有引用闭包和非目标保护继续生效。
    for (const diagnostic of validation.validationDiagnostics) {
      if (diagnostic.reasonCode === 'direct_original_visual_metadata_unverified') {
        if (diagnostic.targetId === 'metadata') add('metadata', 'metadata');
        if (diagnostic.targetId === 'subject') add('subject', 'subject');
      }
      if (diagnostic.reasonCode === 'direct_original_clinical_date_binding_missing') {
        add(diagnostic.targetId, 'candidate');
        add('metadata', 'metadata');
      }
      if (!diagnostic.sourceSpanId) continue;
      const excerpt = reading.sourceExcerpts.find((item) => item.localKey === diagnostic.sourceSpanId);
      if (!excerpt || !prepared.manifest.spans.some((span) => span.id === excerpt.pageSourceSpanId)) continue;
      add(excerpt.localKey, 'excerpt');
      add(excerpt.pageSourceSpanId, 'page');
    }
    const untypedSubjectSource = reading.extraction.subject.confidence === 'explicit'
      && reading.extraction.subject.evidence.some((ref) => !reading.sourceExcerpts.some((excerpt) =>
        excerpt.localKey === ref.sourceSpanId && excerpt.role === 'identity' && excerpt.clarity === 'clear'));
    if (!validation.userAssigned && (validation.state !== 'trusted' || untypedSubjectSource
      || validation.reportIssues.some((issue) => issue.includes('subject')))) {
      add('subject', 'subject');
      for (const ref of reading.extraction.subject.evidence) if (!reading.sourceExcerpts.some((excerpt) =>
        excerpt.localKey === ref.sourceSpanId && excerpt.role === 'identity' && excerpt.clarity === 'clear')) addSourceTarget(ref.sourceSpanId);
    }
    const invalidDateSourceKeys = new Set((reading.extraction.reportMetadata?.times ?? []).flatMap((time, index) => {
      const mappedTime = validation.originalMappedExtraction?.reportMetadata?.times[index];
      const proven = validation.mapped && mappedTime
        && directOriginalTimeEvidenceProblems(mappedTime, validation.mapped.manifest, reading.documentId).length === 0;
      return proven ? [] : time.evidence.map((ref) => ref.sourceSpanId);
    }));
    const invalidMetadata = metadataRefs(reading.extraction.reportMetadata).some((key) => !reading.sourceExcerpts.some((excerpt) =>
      excerpt.localKey === key && excerpt.clarity === 'clear')) || invalidDateSourceKeys.size > 0;
    if (invalidMetadata || validation.fieldReviews.some((review) => review.kind === 'metadata'
      && review.fields.some((field) => field.fieldPath === 'reportMetadata.primaryClinicalTimeIndex'))
      || validation.reportIssues.some((issue) => issue.startsWith('report_metadata_')
      || issue.startsWith('direct_original_primary_clinical_time_'))
      || validation.candidateFailures.some(({ reasons }) => reasons.includes('direct_original_clinical_date_source_required')
        || reasons.includes('clinical_date_enrichment_unproven'))) {
      add('metadata', 'metadata');
      for (const key of metadataRefs(reading.extraction.reportMetadata)) {
        const excerpt = reading.sourceExcerpts.find((item) => item.localKey === key);
        if (!excerpt || excerpt.clarity !== 'clear' || invalidDateSourceKeys.has(key)) addSourceTarget(key);
      }
    }
    for (const parent of prepared.manifest.spans) {
      const page = reading.pageReadings.find((item) => item.sourceSpanId === parent.id);
      if (!page || page.status === 'partial' || page.status === 'unreadable'
        || validation.gapPageIds.includes(parent.id)
        || !reading.extraction.coveredSourceSpanIds.includes(parent.id)) add(parent.id, 'page');
      if (!page || page.status === 'partial' || page.status === 'unreadable' || validation.gapPageIds.includes(parent.id)) {
        // 首次漏读页可能包含身份、检查日期；授权结构节点由模型据同整份原件补证。
        if (!validation.userAssigned) add('subject', 'subject');
        add('metadata', 'metadata');
      }
    }
    // 来源片段修改的授权闭包包含所有引用者；非目标的原值和条件不得暗改。
    for (const target of [...targets.values()].filter((item) => item.nodeType === 'excerpt')) {
      for (const candidate of reading.extraction.candidates) if (refKeys(candidate).includes(target.targetId)) add(candidate.localKey, 'candidate');
      if (!validation.userAssigned && reading.extraction.subject.evidence.some((ref) => ref.sourceSpanId === target.targetId)) add('subject', 'subject');
      if (metadataRefs(reading.extraction.reportMetadata).includes(target.targetId)) add('metadata', 'metadata');
    }
    // 共享来源的所有引用者都要保留其职责，不能修结果角色却破坏已正确的身份或日期。
    // 有效引用的记录是保留义务而非新增失败；只授权已有目标引用的本文件真实原页。
    const protectedSourceKeys = new Set([...targets.values()].filter((target) => target.nodeType === 'excerpt').map((target) => target.targetId));
    const obligations = [...(validation.userAssigned ? [] : diagnoseDirectOriginalSubjectSources(reading, { protectedSourceKeys })),
      ...directOriginalReferenceObligations(reading, protectedSourceKeys)];
    const diagnosticKeys = new Set(validation.validationDiagnostics.map((diagnostic) => stableHash(diagnostic)));
    for (const obligation of obligations) {
      if (!diagnosticKeys.has(stableHash(obligation))) {
        validation.validationDiagnostics.push(obligation); diagnosticKeys.add(stableHash(obligation));
      }
      if (!obligation.sourceSpanId) continue;
      const excerpt = reading.sourceExcerpts.find((item) => item.localKey === obligation.sourceSpanId);
      if (excerpt && protectedSourceKeys.has(excerpt.localKey)
        && prepared.manifest.spans.some((span) => span.id === excerpt.pageSourceSpanId)) add(excerpt.pageSourceSpanId, 'page');
    }
    return [...targets.values()];
  }

  async process(documentId: string): Promise<ExtractionPipelineResult> {
    const guard = this.guard(documentId);
    const dateCorrection = this.store.isDateCorrectionJob(guard.jobId);
    // 日期专用流程在首次读取前冻结正式事实范围，因此整个流程共用接纳锁。
    if (dateCorrection) return this.finalize(documentId,
      () => new DirectOriginalDateCorrectionPipeline(this.store, this.runtime, guard, this.options).process(documentId));
    let bundle = this.store.getDocumentExtractionBundle(documentId);
    const originalSource = this.store.getDocumentOriginalSource(documentId);
    if (originalSource.documentId !== documentId || originalSource.personId !== bundle.personId
      || originalSource.sourceObjectId !== bundle.manifest.sourceObjectId || originalSource.sha256 !== bundle.manifest.sha256
      || originalSource.mediaType !== bundle.manifest.mediaType) throw new Error('DIRECT_ORIGINAL_SOURCE_IDENTITY_CHANGED');
    const convertedPdf = this.store.getDocumentConvertedView(documentId);
    if (convertedPdf && (convertedPdf.mediaType !== 'application/pdf' || convertedPdf.converterId !== 'libreoffice-headless')) {
      throw new Error('DIRECT_ORIGINAL_CONVERTED_VIEW_INVALID');
    }
    const supplement = this.store.getJobReportSupplementScope(guard, documentId);
    let prepared = await originalPreparationScheduler.run(() => this.guard(documentId),
      async () => (this.options.prepareOriginal ?? prepareDirectOriginalReport)({ documentId,
      sourceObjectId: originalSource.sourceObjectId, sha256: originalSource.sha256,
      displayName: originalSource.displayName, bytes: readFileSync(originalSource.sourcePath),
      createdAt: bundle.manifest.createdAt, ...(convertedPdf ? { convertedPdf: { ...convertedPdf,
        mediaType: 'application/pdf' as const, converterId: 'libreoffice-headless' as const } } : {}) }));
    try {
      this.guard(documentId);
      const replaceLegacy = hasLegacyVisualTranscription(bundle.manifest);
      const primary = replaceLegacy ? prepared.manifest.spans : bundle.manifest.spans.filter((span) => !span.modelEvidence);
      if (prepared.originalSha256 !== bundle.manifest.sha256 || prepared.manifest.totalUnits !== primary.length
        || stableHash(primary) !== stableHash(prepared.manifest.spans)
        || prepared.unitMappings.length !== primary.length
        || new Set(prepared.unitMappings.map((unit) => unit.sourceSpanId)).size !== primary.length
        || prepared.unitMappings.some((unit) => !primary.some((span) => span.id === unit.sourceSpanId))
        || prepared.imagePaths.length !== prepared.unitMappings.filter((unit) => unit.inputKind === 'image').length) {
        throw new Error('DIRECT_ORIGINAL_PREPARATION_STALE');
      }
      if (replaceLegacy) {
        if (supplement) throw new Error('DIRECT_ORIGINAL_LEGACY_MANIFEST_SCOPE_CHANGED');
        this.store.saveSourceManifest(prepared.manifest, { replaceLegacyVisualForJob: guard });
        bundle = this.store.getDocumentExtractionBundle(documentId);
      }
      const totalOriginalPages = prepared.totalUnits;
      if (supplement) {
        const selected = new Set(supplement.pageSourceSpanIds);
        if (prepared.nativeText !== undefined || prepared.unitMappings.some(unit => selected.has(unit.sourceSpanId) && unit.inputKind !== 'image')) {
          throw new Error('REPORT_SUPPLEMENT_IMAGE_SCOPE_REQUIRED');
        }
        const images = prepared.imageMappings.filter(image => selected.has(image.sourceSpanId));
        if (images.length !== selected.size) throw new Error('REPORT_SUPPLEMENT_SCOPE_CHANGED');
        prepared = { ...prepared, imagePaths: images.map(image => image.path), imageMappings: images,
          unitMappings: prepared.unitMappings.filter(unit => selected.has(unit.sourceSpanId)),
          manifest: { ...prepared.manifest, spans: prepared.manifest.spans.filter(span => selected.has(span.id)) } };
      }
      const sourcePackage = { documentId, sourceObjectId: prepared.manifest.sourceObjectId,
        originalSha256: prepared.originalSha256, totalUnits: prepared.totalUnits,
        completeOriginal: !supplement, units: prepared.unitMappings,
        ...(supplement ? { readingScope: 'selected_pages', allowedPageSourceSpanIds: supplement.pageSourceSpanIds,
          existingResultsPolicy: 'read_only_preserved_no_overwrite', baseAuditId: supplement.baseAuditId } : {}),
        images: prepared.imageMappings.map(({ path: _path, ...image }, imageIndex) => ({ ...image, imageIndex })),
        ...(prepared.nativeText === undefined ? {} : { nativeText: prepared.nativeText }),
        ...(prepared.convertedViewSha256 ? { convertedViewSha256: prepared.convertedViewSha256,
          conversionWarnings: prepared.manifest.conversionWarnings } : {}) };
      const ensureBudget = (prompt: string) => assertDirectOriginalPromptBudget(prompt, this.options.maxContextBytes);
      // wire 只改变 RPC 表示；断点仍为完整 canonical 回执，不能因短键换版丢失已用的修复次数。
      const signatureForRules = (rulesVersion: string, promptVersion = EXTRACTION_PROMPT_VERSION) => stableHash({ documentId, originalSha256: prepared.originalSha256,
        ...(supplement ? { supplement } : {}),
        ...(dateCorrection ? { purpose: 'date_correction', jobId: guard.jobId } : {}),
        modelId: this.modelId, promptVersion,
        rulesVersion, units: prepared.unitMappings,
        nativeTextHash: stableHash(prepared.nativeText ?? ''), convertedViewSha256: prepared.convertedViewSha256 ?? null });
      const signature = signatureForRules(ACCEPTANCE_RULES_VERSION);
      const cached = this.store.getExtractionChunkCheckpoint(guard, documentId, signature);
      let saved = checkpointSchema.safeParse(cached?.output);
      if (cached && !saved.success && cached.output && typeof cached.output === 'object'
        && ('repairRecovery' in cached.output || 'repairPartitionRecovery' in cached.output)) {
        throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_CHECKPOINT_INVALID', {
          cause: saved.error.issues.map(issue => ({ code: issue.code, path: issue.path })) });
      }
      // 来源位置对账升级不改变canonical读取契约。
      // 同授权、同原件、完整旧P01断点须按新规则重新校验，
      // 真实回执和已用的唯一 P03 不能因升级被重置；更近的损坏断点也不能被旧版掩盖。
      if (!dateCorrection && !cached) {
        for (const [previousPrompt, previousVersion] of [
          ['extract-direct-original-v28', 'direct-original-acceptance-v27'],
          ['extract-direct-original-v27', 'direct-original-acceptance-v26'],
          ['extract-direct-original-v26', 'direct-original-acceptance-v25'],
          ['extract-direct-original-v25', 'direct-original-acceptance-v24'],
          ['extract-direct-original-v24', 'direct-original-acceptance-v23'],
          ['extract-direct-original-v23', 'direct-original-acceptance-v22'],
          ['extract-direct-original-v22', 'direct-original-acceptance-v21'],
          ['extract-direct-original-v21', 'direct-original-acceptance-v20'],
          ['extract-direct-original-v20', 'direct-original-acceptance-v19'],
          ['extract-direct-original-v19', 'direct-original-acceptance-v18'],
          ['extract-direct-original-v18', 'direct-original-acceptance-v17'],
          ['extract-direct-original-v17', 'direct-original-acceptance-v16'],
          ['extract-direct-original-v16', 'direct-original-acceptance-v15'],
          ['extract-direct-original-v15', 'direct-original-acceptance-v14'],
          ['extract-direct-original-v15', 'direct-original-acceptance-v13'],
          ['extract-direct-original-v14', 'direct-original-acceptance-v12'],
          ['extract-direct-original-v14', 'direct-original-acceptance-v11'],
          ['extract-direct-original-v13', 'direct-original-acceptance-v10'],
          ['extract-direct-original-v13', 'direct-original-acceptance-v9'],
          ['extract-direct-original-v12', 'direct-original-acceptance-v9'],
          ['extract-direct-original-v11', 'direct-original-acceptance-v8'],
          ['extract-direct-original-v10', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v9', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v8', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v7', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v6', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v5', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v4', 'direct-original-acceptance-v7'],
          ['extract-direct-original-v3', 'direct-original-acceptance-v6'],
          ['extract-direct-original-v3', 'direct-original-acceptance-v5'],
          ['extract-direct-original-v3', 'direct-original-acceptance-v4']
        ]) {
          // 五页等补读旧断点必须带同一个 supplement 签名；更老版本没有这一契约。
          if (supplement && !['extract-direct-original-v22', 'extract-direct-original-v23', 'extract-direct-original-v24',
            'extract-direct-original-v25', 'extract-direct-original-v26', 'extract-direct-original-v27',
            'extract-direct-original-v28'].includes(previousPrompt!)) continue;
          const previous = this.store.getExtractionChunkCheckpoint(guard, documentId,
            signatureForRules(previousVersion!, previousPrompt!));
          if (!previous) continue;
          saved = checkpointSchema.safeParse(previous.output);
          if (saved.success) this.saveCheckpoint(documentId, signature, saved.data);
          break;
        }
      }
      let state: ReadingCheckpoint;
      let scopedReview: Awaited<ReturnType<DirectOriginalExtractionPipeline['reviewImageReport']>> | undefined;
      const modelPolicy = this.options.semanticReviewPolicy === 'model';
      const canUseScopedReading = !cached && modelPolicy && (supplement || !this.store.isDocumentCommitted(documentId))
        && prepared.nativeText === undefined && prepared.imageMappings.length > 0
        && prepared.imageMappings.length === prepared.unitMappings.length;
      let initialPlan: { maxOutputTokens: number; pages: Map<number, OriginalPageReadPlan> } | undefined;
      if (canUseScopedReading && !saved.success && this.options.repartitionTimedOutApiGroups) {
        const key = stableHash({ kind: 'direct_original_p01_layout_plan_v1', signature });
        const checkpoint = this.store.getExtractionChunkCheckpoint(guard, documentId, key);
        // 旧任务沿用已派发过的图像范围。新任务保存规划使用的预算，续跑结果与初次一致。
        if (checkpoint || !this.store.hasJobDocumentExtractionActivity(guard, documentId)) {
          const maxOutputTokens = checkpoint ? z.number().int().positive().parse(checkpoint.output)
            : requestTokenBudget(this.options.tokenLimits ?? {}, 'P01').maxOutputTokens;
          const pageTexts = new Map(prepared.pdfPageTexts?.map(text => [text.page, text]));
          const pages = new Map<number, OriginalPageReadPlan>();
          for (const image of prepared.imageMappings) {
            const text = pageTexts.get(image.page);
            pages.set(image.page, await planOriginalPageRead(image, maxOutputTokens, text?.layout, text?.nativeText));
          }
          initialPlan = { maxOutputTokens, pages };
          if (!checkpoint) this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: key, chunkIndex: 0,
            output: maxOutputTokens, threadId: '', turnId: '', extractionTurnId: '' });
        }
      }
      const timeoutScopeKey = stableHash({ kind: 'direct_original_timeout_scope_v1', signature });
      const readScoped = async (firstPageTruncated = false): Promise<{ state: ReadingCheckpoint } | { terminal: ExtractionPipelineResult }> => {
        scopedReview = await this.reviewImageReport(documentId, signature, prepared, sourcePackage, firstPageTruncated, initialPlan);
        if (!scopedReview.receipt) {
          const pages = prepared.unitMappings.map(unit => ({ sourceSpanId: unit.sourceSpanId,
            page: unit.page ?? null, status: 'unreadable' as const, inventory: null }));
          const pageIds = pages.map(page => page.sourceSpanId);
          // 只记录本次确实尝试过且没有取得可用结果的原页，不生成检查项目或模型复核回执。
          const { audit } = accountReportReading({ candidates: [], emptyCandidateKeys: [], failures: [],
            unrepresentedSourceCount: 0, pageGapCount: pageIds.length, coverage: {
              version: 1, scope: supplement ? 'selected_pages' : 'full_report',
              ...(supplement ? { baseAuditId: supplement.baseAuditId } : {}), totalOriginalPages,
              originalSha256: prepared.originalSha256, promptVersion: EXTRACTION_PROMPT_VERSION,
              rulesVersion: ACCEPTANCE_RULES_VERSION, pages, unrepresentedSources: [], gapPageSourceSpanIds: pageIds
            } }, [], []);
          return { terminal: await this.finalize(documentId, async () => this.hold(documentId,
            'DIRECT_ORIGINAL_MODEL_REVIEW_INCOMPLETE', pageIds, [], undefined, undefined, scopedReview!.reasons, audit)) };
        }
        return { state: { checkpointKind: 'direct_original_reading', reading: scopedReview.reading, receipt: scopedReview.receipt,
          excerptReceipts: scopedReview.excerptReceipts, repairAttempted: true, incompletePageSourceSpanIds: scopedReview.incomplete } };
      };
      const narrowerScope = canUseScopedReading && this.options.repartitionTimedOutApiGroups
        ? this.store.getExtractionChunkCheckpoint(guard, documentId, timeoutScopeKey)?.output : undefined;
      if (saved.success) state = removeLegacyRasterCheckpointEvidence(saved.data,
        prepared.manifest.spans.map(span => span.id), Boolean(this.options.repartitionTimedOutApiGroups));
      else if (canUseScopedReading
        && (prepared.imageMappings.length > IMAGE_GROUP_PAGE_LIMIT
          // 直连短报告也走同一路径。初读仍可并页，P03 能独立按页时直接拆开。
          || this.options.repartitionTimedOutApiGroups && prepared.imageMappings.length > 1
          || initialPlan && [...initialPlan.pages.values()].some(plan =>
            plan.estimatedOutputTokens > originalReadOutputTarget(initialPlan.maxOutputTokens))
          || prepared.imageMappings.length > 1 && !this.fitsTokens('P01', buildDirectOriginalReadPrompt(sourcePackage),
            readingOutputSchema, prepared.imageMappings)
          || this.options.repartitionTimedOutApiGroups && prepared.pdfPageTexts?.some(({ page, layout }) => {
            const image = prepared.imageMappings.find(item => item.page === page);
            return image && layout && (!initialPlan && planPdfRowBands(layout, image.height).length > 0 || readPdfTableRows(layout).length > 0);
          })
          || this.options.repartitionTimedOutApiGroups && (narrowerScope === true || narrowerScope === 'output_limit' || narrowerScope === 'format_invalid'
            || this.store.hasPriorSingleReportReadTimeout(guard, documentId)))) {
        const scoped = await readScoped(narrowerScope === 'output_limit' || narrowerScope === 'format_invalid');
        if ('terminal' in scoped) return scoped.terminal;
        state = scoped.state;
      }
      else {
        const recoverySignature = stableHash({ checkpointKind: 'direct_original_format_recovery', documentId,
          sourceObjectId: prepared.manifest.sourceObjectId, originalSha256: prepared.originalSha256, modelId: this.modelId });
        const cachedRecovery = this.store.getExtractionChunkCheckpoint(guard, documentId, recoverySignature);
        const recovered = formatRecoveryCheckpointSchema.safeParse(cachedRecovery?.output);
        if (cachedRecovery && !recovered.success) throw new Error('DIRECT_ORIGINAL_FORMAT_RECOVERY_CHECKPOINT_INVALID');
        if (recovered.success && (recovered.data.phase === 'exhausted'
          || recovered.data.phase === 'in_flight' && recovered.data.transportAttempts === undefined)) return await this.finalize(documentId, async () =>
          this.hold(documentId, 'DIRECT_ORIGINAL_STRUCTURE_INVALID', prepared.manifest.spans.map((span) => span.id),
            [], recovered.data.receipt ?? undefined, undefined, [recovered.data.reason]));
        let recoveryState = recovered.success ? recovered.data : null;
        const saveRecovery = () => {
          if (!recoveryState) throw new Error('DIRECT_ORIGINAL_FORMAT_RECOVERY_STATE_INVALID');
          this.store.saveExtractionChunkCheckpoint({ guard: this.guard(documentId), documentId,
            signature: recoverySignature, chunkIndex: 0, output: recoveryState,
            threadId: recoveryState.receipt?.threadId ?? '', turnId: recoveryState.receipt?.turnId ?? '',
            extractionTurnId: recoveryState.receipt?.turnId ?? '' });
        };
        let formatRecoveryAttempted = recovered.success;
        while (true) {
          let result: Awaited<ReturnType<DirectOriginalExtractionPipeline['runTurn']>> | null = null;
          let reason: DirectOriginalStructureFailureReason | null = null;
          try {
            const retryNote = formatRecoveryAttempted
              ? '本轮为唯一一次输出格式恢复。请重新查看同一完整原件，严格返回指定wire结构；不沿用无效回包，不删页、不删项目，不填造不确定结果。\n' : '';
            const build = (input: PreparedOriginalModelInput) =>
              this.buildImageReadPrompt(sourcePackage, input, prepared.imageMappings, retryNote);
            const signatureOf = (prompt: string) => stableHash({ recoverySignature, prompt, units: prepared.unitMappings });
            let prompt = build(prepared);
            // 已发出的旧格式重试可使用旧图像提示词续接，不改动已有调用身份。
            if (recoveryState?.requestSignature && recoveryState.requestSignature !== signatureOf(prompt) && prepared.pdfPageTexts?.length) {
              const { pdfPageTexts: _pdfPageTexts, ...imageOnly } = prepared;
              prompt = build(imageOnly);
            }
            prompt = ensureBudget(prompt);
            if (formatRecoveryAttempted && recoveryState) {
              const requestSignature = signatureOf(prompt);
              if (recoveryState.requestSignature && recoveryState.requestSignature !== requestSignature) {
                throw new Error('DIRECT_ORIGINAL_FORMAT_RECOVERY_SCOPE_CHANGED');
              }
              if ((recoveryState.transportAttempts ?? 1) >= REPAIR_TRANSPORT_ATTEMPT_LIMIT) {
                recoveryState.phase = 'exhausted'; saveRecovery();
                return await this.finalize(documentId, async () => this.hold(documentId, 'DIRECT_ORIGINAL_STRUCTURE_INVALID',
                  prepared.manifest.spans.map((span) => span.id), [], recoveryState!.receipt ?? undefined, undefined, [recoveryState!.reason]));
              }
              recoveryState = { ...recoveryState, phase: 'in_flight', requestSignature,
                transportAttempts: (recoveryState.transportAttempts ?? 1) + 1 };
              saveRecovery();
            }
            if (!formatRecoveryAttempted && !this.fitsTokens('P01', prompt, readingOutputSchema, prepared.imageMappings)) {
              return await this.finalize(documentId, async () => this.hold(documentId, 'DIRECT_ORIGINAL_MODEL_REVIEW_INCOMPLETE',
                prepared.manifest.spans.map(span => span.id), [], undefined, undefined, ['direct_original_image_group_capacity']));
            }
            result = await this.runTurn(documentId, 'extract', { prompt,
              imagePaths: prepared.imagePaths, outputSchema: readingOutputSchema, allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS });
            this.guard(documentId);
          } catch (error) {
            if (!this.store.isOpen()) throw error;
            this.guard(documentId);
            if (canUseScopedReading && this.options.repartitionTimedOutApiGroups && error instanceof Error
              && ['CODEX_TURN_TIMEOUT', 'CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_STRUCTURED_OUTPUT_LIMIT_EXCEEDED'].includes(error.message)) {
              const truncated = error.message !== 'CODEX_TURN_TIMEOUT';
              // 保留已截断的传输记录，唤醒后继续裁切范围，无需再发相同的整页。
              this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: timeoutScopeKey, chunkIndex: 0,
                output: truncated ? 'output_limit' : true, threadId: '', turnId: '', extractionTurnId: '' });
              const scoped = await readScoped(truncated);
              if ('terminal' in scoped) return scoped.terminal;
              state = scoped.state;
              break;
            }
            if (formatRecoveryAttempted && recoveryState && !isStructuredOutputFailure(error)) {
              const unsent = error instanceof Error && error.message === DEVICE_SLEEP_BEFORE_SEND;
              if (unsent) recoveryState.transportAttempts = Math.max(0, (recoveryState.transportAttempts ?? 1) - 1);
              recoveryState.phase = error instanceof Error && (unsent || error.message === 'CODEX_MODEL_BUSY') ? 'busy' : 'transport_unknown';
              saveRecovery();
            }
            if (!isStructuredOutputFailure(error)) throw error;
            reason = 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID';
          }
          let decoded: DirectOriginalReadingResult | null = null;
          if (result) {
            try { decoded = decodeDirectOriginalReading(result.output); }
            catch (error) {
              reason = directOriginalStructureFailureReason(error);
              if (reason === 'DIRECT_ORIGINAL_STRUCTURE_DECODE_UNEXPECTED') throw error;
            }
            if (decoded && decoded.documentId !== documentId) reason = 'DIRECT_ORIGINAL_STRUCTURE_DOCUMENT_MISMATCH';
          }
          if (result && decoded && !reason) {
            const receipt = { threadId: result.threadId, turnId: result.turnId };
            const fixedReviewWire = modelPolicy && prepared.imageMappings.length === 1 && !supplement && !this.store.isDocumentCommitted(documentId);
            const bound = fixedReviewWire ? bindDirectOriginalSlotPageReferences(decoded) : decoded;
            state = { checkpointKind: 'direct_original_reading', reading: bound, receipt,
              ...(fixedReviewWire ? { fixedReviewWire: true } : {}),
              firstReading: structuredClone(decoded), firstTransmissionId: result.transmissionId,
              firstInputSignature: result.inputSignature,
              excerptReceipts: Object.fromEntries(decoded.sourceExcerpts.map((excerpt) => [excerpt.localKey, receipt])), repairAttempted: false,
              incompletePageSourceSpanIds: prepared.manifest.spans.filter((span) => !decoded.pageReadings.some((page) =>
                page.sourceSpanId === span.id && (page.status === 'read' || page.status === 'no_medical_content'))).map((span) => span.id) };
            this.saveCheckpoint(documentId, signature, state);
            break;
          }
          if (!reason) throw new Error('DIRECT_ORIGINAL_FORMAT_RECOVERY_STATE_INVALID');
          const receipt = result ? { threadId: result.threadId, turnId: result.turnId } : null;
          if (formatRecoveryAttempted && reason === 'DIRECT_ORIGINAL_STRUCTURE_ENVELOPE_INVALID'
            && canUseScopedReading && this.options.repartitionTimedOutApiGroups && prepared.imageMappings.length === 1) {
            // 整页格式恢复仍无可解码回包。同一任务仅转向可裁行段或精简契约，续跑沿用分段断点。
            this.store.saveExtractionChunkCheckpoint({ guard, documentId, signature: timeoutScopeKey, chunkIndex: 0,
              output: 'format_invalid', threadId: receipt?.threadId ?? '', turnId: receipt?.turnId ?? '',
              extractionTurnId: receipt?.turnId ?? '' });
            const scoped = await readScoped(true);
            if ('terminal' in scoped) return scoped.terminal;
            state = scoped.state;
            break;
          }
          recoveryState = { checkpointKind: 'direct_original_format_recovery', attempted: true,
            phase: formatRecoveryAttempted ? 'exhausted' : 'in_flight', receipt, reason,
            transportAttempts: recoveryState?.transportAttempts ?? 0,
            ...(recoveryState?.requestSignature ? { requestSignature: recoveryState.requestSignature } : {}) };
          saveRecovery();
          if (formatRecoveryAttempted) return await this.finalize(documentId, async () =>
            this.hold(documentId, 'DIRECT_ORIGINAL_STRUCTURE_INVALID', prepared.manifest.spans.map((span) => span.id),
              [], receipt ?? undefined, undefined, [reason]));
          formatRecoveryAttempted = true;
        }
      }
      // P01 回执已持久化，之后整个阶段串行；P03 比较目录和 revision 必须在拿到锁后重新读取，
      // 并一直保护到正式发布，不能让另一份报告先提交而使来源补齐证明失效。
      return await this.finalize(documentId, async () => {
        bundle = this.store.getDocumentExtractionBundle(documentId);
        const acceptedNames = new Set([bundle.personDisplayName, bundle.confirmedReportedName, ...bundle.confirmedPersonAliases]
          .filter((name): name is string => Boolean(name)).map(normalizedName));
        const reportedNames = new Set(scopedReview?.reportedNames.map(normalizedName));
        if (reportedNames.size > 1 && [...reportedNames].some(name => !acceptedNames.has(name))) {
          return this.hold(documentId, 'PERSON_IDENTITY_NOT_CONFIRMED', prepared.manifest.spans.map(span => span.id), [], state.receipt);
        }
        let validation = this.validate(state.reading, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds,
          state.sourceRefinementReview, scopedReview?.pdfTextLocations, scopedReview?.unreviewedCandidateKeys, scopedReview?.columnProofs);
        const rowPlans = new Map<string, ReturnType<DirectOriginalExtractionPipeline['prepareNativeRowRegion']>>();
        const prepareRowPlan = (pageId: string) => {
          if (!rowPlans.has(pageId)) rowPlans.set(pageId, this.prepareNativeRowRegion(documentId, pageId, prepared, originalSource.sourcePath));
          return rowPlans.get(pageId)!;
        };
        const completedRows = new Set<string>();
        const localizedLocations = new Map<string, PdfTextLocation>();
        const localizedHolds = new Set<string>();
        const localizedReviews: NonNullable<z.infer<typeof reportReadingLedgerSchema>['modelReviews']> = [];
        const mayRecoverRows = modelPolicy && !dateCorrection && !state.sourceRefinementReview && Boolean(prepared.pdfPageTexts?.length);
        const unreadableSupplementPage = () => supplement?.pageSourceSpanIds.length === 1 && state.reading.pageReadings.some(page =>
          page.sourceSpanId === supplement.pageSourceSpanIds[0] && page.status === 'unreadable') ? supplement.pageSourceSpanIds[0] : undefined;
        const addNativeRows = async (pageId: string, excludedKeys: ReadonlySet<string>, wholeReportUnreviewed = false) => {
          if (!mayRecoverRows || state.sourceRefinementReview || completedRows.has(pageId) || validation.state !== 'trusted') return;
          completedRows.add(pageId);
          const plan = await prepareRowPlan(pageId);
          if (!plan) return;
          const original = state.reading;
          const base = wholeReportUnreviewed ? { ...original, extraction: { ...original.extraction, reportMetadata: null } } : original;
          const recovered = await this.recoverNativeRowRegion(documentId, signature, base, plan);
          if (!recovered) return;
          const excerpts = { ...state.excerptReceipts };
          for (const key of recovered.locations.keys()) excerpts[key] = recovered.receipt;
          const locations = new Map([...scopedReview?.pdfTextLocations ?? [], ...localizedLocations, ...recovered.locations]);
          const pending = new Set([...scopedReview?.unreviewedCandidateKeys ?? [], ...localizedHolds, ...excludedKeys]);
          const incomplete = recovered.reading.pageReadings.find(page => page.sourceSpanId === pageId)?.status === 'read'
            ? state.incompletePageSourceSpanIds?.filter(id => id !== pageId) : state.incompletePageSourceSpanIds;
          const next = this.validate(recovered.reading, prepared, bundle, excerpts, incomplete,
            undefined, locations, pending, scopedReview?.columnProofs);
          if (!next.mapped || next.state !== 'trusted' || recovered.candidateKeys.every(key =>
            next.candidateFailures.some(failure => failure.candidate.localKey === key))) return;
          state.reading = recovered.reading;
          state.excerptReceipts = excerpts;
          state.incompletePageSourceSpanIds = incomplete;
          validation = next;
          for (const [key, location] of recovered.locations) localizedLocations.set(key, location);
          for (const key of excludedKeys) localizedHolds.add(key);
          localizedReviews.push(recovered.review);
        };
        if (scopedReview) validation.reportIssues.push(...scopedReview.reasons);
        if (!modelPolicy && !state.repairAttempted) this.applyVisualReview(validation, state.reading,
          await this.reviewPages(documentId, signature, state, prepared, 'before'));
        if (!modelPolicy && !state.repairAttempted) await this.reviewPolarity(documentId, signature, state, prepared, validation);
        const targets = this.targets(state.reading, prepared, validation);
        if (modelPolicy && !state.repairAttempted) {
          // 一轮完整原图复核：模型直接保留、更正或注明不确定，不再叠加盲读和修后再复核。
          const required: DirectOriginalRepairTarget[] = [{ targetId: 'subject', nodeType: 'subject' },
            { targetId: 'metadata', nodeType: 'metadata' },
            ...state.reading.extraction.candidates.map(item => ({ targetId: item.localKey, nodeType: 'candidate' as const })),
            ...state.reading.sourceExcerpts.map(item => ({ targetId: item.localKey, nodeType: 'excerpt' as const })),
            ...state.reading.pageReadings.map(item => ({ targetId: item.sourceSpanId, nodeType: 'page' as const }))];
          for (const target of required) if (!targets.some(item => item.targetId === target.targetId)) targets.push(target);
        }
        if (dateCorrection && !state.repairAttempted) {
          // 显式日期替换必须独立看完整原件；干净的P01也不能跳过唯一一次P03。
          const required: DirectOriginalRepairTarget[] = [{ targetId: 'metadata', nodeType: 'metadata' },
            ...state.reading.extraction.candidates.map((candidate) => ({ targetId: candidate.localKey, nodeType: 'candidate' as const })),
            ...state.reading.sourceExcerpts.filter((excerpt) => excerpt.role === 'date')
              .map((excerpt) => ({ targetId: excerpt.localKey, nodeType: 'excerpt' as const }))];
          for (const target of required) if (!targets.some((item) => item.targetId === target.targetId)) targets.push(target);
        }
        if (!state.repairAttempted && targets.length > 0) {
          const firstReceipt = state.receipt;
          const originalReadingHash = stableHash(state.reading);
          const request = { schemaVersion: 1, documentId, originalReadingHash, targets,
            issues: [...new Set([...validation.reportIssues, ...validation.candidateFailures.flatMap((item) => item.reasons),
              ...validation.fieldReviews.flatMap((review) => review.fields.flatMap((field) => field.reasonCodes)),
              ...(dateCorrection ? ['explicit_date_correction_requires_independent_original_review'] : [])])],
            validationDiagnostics: validation.validationDiagnostics,
            ...(modelPolicy ? { reviewPolicy: 'model_semantics_v1' } : {}),
            allowedPageSourceSpanIds: prepared.manifest.spans.map((span) => span.id) };
          const targetItems = targets.map((target) => ({ ...target,
            value: target.nodeType === 'candidate' ? state.reading.extraction.candidates.find((candidate) => candidate.localKey === target.targetId)
              : target.nodeType === 'excerpt' ? state.reading.sourceExcerpts.find((excerpt) => excerpt.localKey === target.targetId) ?? null
              : target.nodeType === 'metadata' ? state.reading.extraction.reportMetadata ?? null
              : target.nodeType === 'subject' ? state.reading.extraction.subject
              : state.reading.pageReadings.find((page) => page.sourceSpanId === target.targetId) ?? null }));
          const comparison = repairReadOnlyContext(state.reading, prepared, targets, validation.admissionPreview,
            validation.mapped?.ids ?? new Map());
          // 永久记录 ID、修订及行哈希仅用于主进程强绑定，发送给模型的只有已脱敏的只读目录。
          const refinementContext = state.firstReading && state.firstTransmissionId && state.firstInputSignature
            && comparison.refinementTargets.length > 0 && stableHash(state.firstReading) === originalReadingHash ? {
              ...(modelPolicy ? { reviewPolicy: 'model_semantics_v1' as const } : {}),
              sourceObjectId: prepared.manifest.sourceObjectId, originalSha256: prepared.originalSha256,
              factRevision: this.store.getFactRevision(bundle.personId), firstReading: structuredClone(state.firstReading),
              targets: structuredClone(targets), allowedPageSourceSpanIds: prepared.manifest.spans.map((span) => span.id),
              refinementTargets: comparison.refinementTargets
            } : undefined;
          const fullRepairPrompt = buildDirectOriginalRepairPrompt(request, sourcePackage, targetItems, comparison.context);
          const fixed = state.fixedReviewWire && comparison.refinementTargets.length === 0;
          const repairPrompt = fixed ? fullRepairPrompt + '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE : fullRepairPrompt;
          const repairSchema = fixed ? directOriginalFixedReviewWire(request) : repairOutputSchema;
          let outcome: RepairOutcome;
          if (state.repairPartitionRecovery || this.options.verifyOriginalPages !== false && targets.filter(target => target.nodeType === 'page').length > 1
            || Buffer.byteLength(fullRepairPrompt, 'utf8') > (this.options.maxContextBytes ?? DIRECT_ORIGINAL_PROMPT_MAX_BYTES)
            || !state.repairRecovery && !this.fitsTokens('P03', repairPrompt, repairSchema, prepared.imageMappings)) {
            try {
              outcome = await this.repairInPartitions({ documentId, signature, state, prepared, sourcePackage, request,
              context: comparison.context, refinementContext: refinementContext ?? {
                sourceObjectId: prepared.manifest.sourceObjectId, originalSha256: prepared.originalSha256,
                factRevision: this.store.getFactRevision(bundle.personId), firstReading: state.reading,
                targets, allowedPageSourceSpanIds: prepared.manifest.spans.map((span) => span.id),
                refinementTargets: comparison.refinementTargets }, dateCorrection });
            } catch (error) {
              if (!this.options.tokenLimits || !(error instanceof Error) || error.message !== 'DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED') throw error;
              return this.hold(documentId, 'DIRECT_ORIGINAL_MODEL_REVIEW_INCOMPLETE', prepared.manifest.spans.map(span => span.id),
                state.reading.extraction.candidates, state.receipt, undefined, ['direct_original_image_group_capacity']);
            }
          } else {
          const repairInput = {
            prompt: ensureBudget(repairPrompt), imagePaths: prepared.imagePaths, outputSchema: repairSchema,
            allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS };
          // 请求身份不含本机临时图片路径；同一原件、目标及正式比较目录才可续接。
          // 旧版 repairAttempted=true 仍视为已用完内容机会，不因升级无限重开。
          const requestSignature = stableHash({ signature, request, sourcePackage, targetItems,
            comparison: comparison.context, refinement: refinementContext ?? null, prompt: repairInput.prompt });
          if (state.repairRecovery && state.repairRecovery.requestSignature !== requestSignature) {
            if (state.repairRecovery.response || state.repairRecovery.originalReadingHash !== originalReadingHash
              || !['transport_unknown', 'in_flight'].includes(state.repairRecovery.phase)) {
              throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_SCOPE_CHANGED');
            }
            // 同成员另一份资料可能在连接失败期间提交；重新核验新比较目录，但不能重置传输预算。
            state.repairRecovery.scopeHistory.push(state.repairRecovery.requestSignature);
            state.repairRecovery.requestSignature = requestSignature;
          }
          let result: RepairResponse | null = null;
          if (state.repairRecovery?.response) {
            // 回包先落盘，解码、合并或发布中断后仅重新校验，不重复发送完整原件。
            result = state.repairRecovery.response!;
          } else if (state.repairRecovery?.phase !== 'validated'
            && (state.repairRecovery?.transportAttempts ?? 0) < REPAIR_TRANSPORT_ATTEMPT_LIMIT) {
            state.repairRecovery = { version: 1, requestSignature, originalReadingHash,
              scopeHistory: state.repairRecovery?.scopeHistory ?? [], phase: 'in_flight',
              transportAttempts: (state.repairRecovery?.transportAttempts ?? 0) + 1 };
            this.saveCheckpoint(documentId, signature, state);
            try {
              result = await this.runTurn(documentId, 'repair_extraction', repairInput,
                refinementContext ? directOriginalSourceRefinementReviewSignature(refinementContext) : undefined);
              this.guard(documentId);
            } catch (error) {
              if (!this.store.isOpen()) throw error;
              this.guard(documentId);
              state.repairRecovery.phase = isRepairRequestFailure(error) ? 'validated' : 'transport_unknown';
              this.saveCheckpoint(documentId, signature, state);
              if (!isRepairRequestFailure(error)) throw error;
            }
            if (result) {
              state.repairRecovery = { ...state.repairRecovery, phase: 'response_saved',
                response: result, responseHash: stableHash(result) };
              this.saveCheckpoint(documentId, signature, state);
            }
          } else if (state.repairRecovery?.phase !== 'validated') {
            state.repairRecovery = { ...state.repairRecovery!, phase: 'exhausted' };
          }
          const apply = (response: RepairResponse | null, retryPages?: string[]): RepairOutcome => {
            const [image, ...otherImages] = prepared.imageMappings;
            const wholeRasterPage = image && !otherImages.length && !image.rowBand && prepared.manifest.mediaType.startsWith('image/');
            const initialMetadata = fixed && !dateCorrection && wholeRasterPage
              ? state.firstReading?.extraction.reportMetadata : undefined;
            const apiReply = fixed && this.options.repartitionTimedOutApiGroups;
            const ordinaryPatch = decodeRepairResponse(response, apiReply);
            const recoveredPatch = !ordinaryPatch && initialMetadata && apiReply
              ? decodeRepairResponse(response, true, initialMetadata) : undefined;
            const patch = ordinaryPatch ?? recoveredPatch;
            if (!patch || !response) return 'schema_invalid';
            try {
              if (retryPages && patch.sourceMappings?.length) throw new Error('DIRECT_ORIGINAL_SOURCE_REFINEMENT_TARGET_UNAUTHORIZED');
              assertNoReadOnlyComparisonReferences(patch, comparison.context);
              for (const mapping of patch.sourceMappings ?? []) {
                if (mapping.relation === 'same_original_field' && (!refinementContext
                  || !comparison.refinementTargets.some((target) => target.candidateKey === mapping.candidateKey
                    && target.comparisonRecordKey === mapping.comparisonRecordKey))) {
                  throw new Error('DIRECT_ORIGINAL_SOURCE_REFINEMENT_TARGET_UNAUTHORIZED');
                }
              }
              const appliedPatch = fixed ? omitEchoedImageReviewAdditions(state.reading, patch) : patch;
              const assembled = assembleDirectOriginalReadingRepair({ original: state.reading, repair: appliedPatch,
                originalReadingHash, targets, allowedPageSourceSpanIds: retryPages ?? request.allowedPageSourceSpanIds });
              const bound = fixed ? bindDirectOriginalSlotPageReferences(assembled) : assembled;
              const confirmContext = fixed && this.options.repartitionTimedOutApiGroups && !dateCorrection && !patch.sourceMappings?.length;
              const reviewLayouts = confirmContext && new Map(prepared.pdfPageTexts?.flatMap(({ page, layout }) => {
                const image = prepared.imageMappings.find(item => item.page === page);
                return image && layout ? [[image.sourceSpanId, layout] as const] : [];
              }));
              const withTableContext = reviewLayouts ? preserveReviewedTableContext(state.reading, bound, reviewLayouts) : bound;
              const reviewedReading = confirmContext
                ? restoreReviewedMonitoringPeriod(bindReviewedImageLiterals(state.reading, withTableContext,
                  wholeRasterPage ? new Set(patch.results.map(item => item.targetId)) : undefined), state.reading) : bound;
              let localizedReading = reviewedReading;
              if (recoveredPatch && state.firstReading && wholeRasterPage) {
                // 先核对复核返回的栏段，再将带近似词的原值收窄到逐字引用。
                const localized = holdUnprovenRecoveredRasterSites(reviewedReading, image.sourceSpanId, state.firstReading);
                localizedReading = mergeConfirmedRasterSummaries(state.firstReading, localized, image.sourceSpanId);
              }
              const nextReading = confirmContext && prepared.imageMappings.length === 1 && !prepared.imageMappings[0]!.rowBand
                ? preserveReviewedRasterApproximation(preserveReportMonitoringWindow(localizedReading, state.reading),
                  prepared.imageMappings[0]!.sourceSpanId) : localizedReading;
              const nextReview = refinementContext && patch.sourceMappings?.length && state.firstTransmissionId && state.firstInputSignature
                ? { ...refinementContext, repair: patch,
                  firstTransmissionId: state.firstTransmissionId, firstInputSignature: state.firstInputSignature,
                  repairTransmissionId: response.transmissionId, repairInputSignature: response.inputSignature } : undefined;
              const nextExcerptReceipts = { ...state.excerptReceipts };
              for (const entry of patch.results) if (entry.action === 'replace' && entry.replacement?.nodeType === 'excerpt') {
                nextExcerptReceipts[entry.replacement.value.localKey] = { threadId: response.threadId, turnId: response.turnId };
              }
              for (const entry of appliedPatch.results) if (entry.action === 'replace' && entry.replacement?.nodeType === 'page') {
                for (const excerpt of entry.replacement.value.newExcerpts ?? []) {
                  nextExcerptReceipts[excerpt.localKey] = { threadId: response.threadId, turnId: response.turnId };
                }
              }
              let nextDateCorrectionReview = state.dateCorrectionReview;
              if (dateCorrection && targets.filter((target) => target.nodeType === 'candidate' || target.nodeType === 'metadata'
                || target.nodeType === 'excerpt' && nextReading.sourceExcerpts.some((excerpt) =>
                  excerpt.localKey === target.targetId && excerpt.role === 'date')).every((target) =>
                patch.results.some((entry) => entry.targetId === target.targetId && entry.action === 'replace'))
                && firstReceipt.threadId !== response.threadId && firstReceipt.turnId !== response.turnId) {
                nextDateCorrectionReview = { readingHash: stableHash(nextReading), firstReceipt,
                  reviewReceipt: { threadId: response.threadId, turnId: response.turnId } };
              }
              state.reading = nextReading;
              state.excerptReceipts = nextExcerptReceipts;
              if (nextReview) state.sourceRefinementReview = nextReview;
              if (nextDateCorrectionReview) state.dateCorrectionReview = nextDateCorrectionReview;
              return 'applied';
            } catch { delete state.sourceRefinementReview; return 'scope_violation'; }
          };
          outcome = state.repairRecovery?.phase === 'exhausted' ? 'transport_exhausted' : apply(result);
          const unreadable = unreadableSupplementPage();
          // 已证原页可见时，下一次修复缩到实际原行。旧已发断点仍按原签名恢复。
          const useTightCrop = mayRecoverRows && unreadable && (outcome === 'schema_invalid' || outcome === 'scope_violation')
            && !state.repairContentRetry && await prepareRowPlan(unreadable);
          if (modelPolicy && !dateCorrection && comparison.refinementTargets.length === 0 && !useTightCrop
            && (outcome === 'schema_invalid' || outcome === 'scope_violation')) {
            const retried = await this.retryRepairContent({ documentId, signature, state, prepared, trigger: outcome,
              packet: { request, targets, targetItems, context: comparison.context },
              checkpoint: { read: () => state.repairContentRetry, write: (value) => { state.repairContentRetry = value; } } });
            if (retried) {
              result = retried.result;
              outcome = apply(result, retried.allowedPageSourceSpanIds);
            }
          }
          state.repairAttempted = true;
          if (result) state.receipt = { threadId: result.threadId, turnId: result.turnId };
          if (state.repairRecovery?.phase === 'response_saved') state.repairRecovery.phase = 'validated';
          if (modelPolicy && outcome === 'applied') state.modelReviewHash = stableHash(state.reading);
          this.saveCheckpoint(documentId, signature, state);
          }
          bundle = this.store.getDocumentExtractionBundle(documentId);
          validation = this.validate(state.reading, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds,
            state.sourceRefinementReview);
          if (outcome === 'applied' && validation.reportIssues.length + validation.candidateFailures.length > 0) outcome = 'still_failed';
          this.store.saveExtractionRepairDiagnostic({ documentId, chunkIndex: 0, triggerCodes: request.issues,
            targetCandidateCount: targets.filter((target) => target.nodeType === 'candidate').length,
            missingSourceCount: targets.filter((target) => target.nodeType === 'page').length,
            metadataTimeTargetCount: targets.filter((target) => target.nodeType === 'metadata').length,
            outcome, remainingFailureCount: validation.reportIssues.length + validation.candidateFailures.length,
            acceptedCount: state.reading.extraction.candidates.filter((candidate) => !explicitNoResult(candidate, state.reading)
              && !validation.candidateFailures.some((failure) => failure.candidate.localKey === candidate.localKey)).length, guard });
        }
        const wholeReportUnreviewed = modelPolicy && !scopedReview && state.modelReviewHash !== stableHash(state.reading);
        if (wholeReportUnreviewed) {
          const unreadable = unreadableSupplementPage();
          if (unreadable) await addNativeRows(unreadable, new Set(state.reading.extraction.candidates.map(item => item.localKey)), true);
          if (!localizedReviews.length) return this.hold(documentId, 'DIRECT_ORIGINAL_MODEL_REVIEW_INCOMPLETE',
            prepared.manifest.spans.map(span => span.id), state.reading.extraction.candidates, state.receipt);
        }
        const rasterReviews: NonNullable<z.infer<typeof reportReadingLedgerSchema>['modelReviews']> = [];
        const rasterReceipts = new Map<RasterReviewKind, Receipt>();
        const readRasterPage: ReadRasterPageReview = async (image, keys, kind, focus) => {
          if (dateCorrection || state.sourceRefinementReview || state.reading.extraction.candidates.some(candidate =>
            keys.includes(candidate.localKey) && candidate.issues.some(issue => issue.code === legacyRasterHold))) return;
          const plan = planRasterPageReview(state.reading, image, keys, kind, prepared.originalSha256, focus);
          if (!plan || createHash('sha256').update(readFileSync(image.path)).digest('hex') !== image.sha256) return;
          const result = await this.runScopedImageTurn(documentId, signature, 'repair_extraction', plan.prompt,
            plan.outputSchema, [image], plan.decode);
          if (result.status !== 'returned') return;
          const response = result.response;
          if (state.receipt.threadId === response.threadId && state.receipt.turnId === response.turnId
            || Object.values(state.excerptReceipts).some(receipt =>
              receipt.threadId === response.threadId && receipt.turnId === response.turnId)) return;
          let proof: ReturnType<typeof plan.decode>;
          try { proof = plan.decode(response.output); } catch { return; }
          if ((!proof.complete && kind !== 'occlusion') || !proof.lines.length) return;
          const receipt = { threadId: response.threadId, turnId: response.turnId };
          rasterReceipts.set(kind, receipt);
          rasterReviews.push({ policy: 'model_semantics_v1', readingHash: stableHash(state.reading),
            inputHash: response.inputSignature, outputHash: stableHash(proof), ...receipt, transmissionId: response.transmissionId,
            targetIds: plan.targets, pageSourceSpanIds: [image.sourceSpanId] });
          return { imageSize: plan.imageSize, lines: proof.lines,
            ...(proof.alternativeLines ? { alternativeLines: proof.alternativeLines } : {}) };
        };
        if (modelPolicy && !dateCorrection && !state.sourceRefinementReview && prepared.pdfPageTexts?.length) {
          const nativeText = new Map(prepared.pdfPageTexts.flatMap(({ page, nativeText, layout }) => {
            const image = prepared.imageMappings.find(item => item.page === page);
            return image && nativeText && layout?.reviewTextCoverage === 'native_glyphs' && !scopedReview?.bandedPages.has(image.sourceSpanId)
              ? [[image.sourceSpanId, nativeText] as const] : [];
          }));
          const conditions = bindNativePdfConditionReferences(state.reading, nativeText, state.firstReading);
          const headings = bindNativePdfIntervalHeadings(conditions?.reading ?? state.reading, nativeText);
          if (conditions || headings) {
            state.reading = (headings ?? conditions)!.reading;
            for (const key of [...conditions?.added ?? [], ...headings?.added ?? []]) {
              state.excerptReceipts[key] = { ...state.receipt, inputKind: 'native_text' };
            }
            validation = this.validate(state.reading, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds,
              undefined, new Map([...scopedReview?.pdfTextLocations ?? [], ...localizedLocations]),
              new Set([...scopedReview?.unreviewedCandidateKeys ?? [], ...localizedHolds]), scopedReview?.columnProofs);
          }
        }
        if (modelPolicy && !dateCorrection && !state.sourceRefinementReview && validation.admissionPreview?.mode === 'append'
          && validation.admissionPreview.acceptedCount > 0 && prepared.manifest.mediaType.startsWith('image/')
          && prepared.imageMappings.length === 1) {
          const existing = this.store.listAcceptedObservations(bundle.personId).filter(row => row.documentId === documentId);
          const guarded = holdPreviouslyVerifiedRasterConclusions(state.reading, bundle.manifest,
            prepared.imageMappings[0]!.sourceSpanId, existing);
          if (guarded !== state.reading) {
            state.reading = guarded;
            validation = this.validate(guarded, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds);
          }
        }
        if (modelPolicy && state.fixedReviewWire && !dateCorrection && !state.sourceRefinementReview
          && validation.state === 'trusted' && !this.store.isDocumentCommitted(documentId)
          && prepared.manifest.mediaType.startsWith('image/') && prepared.imageMappings.length === 1) {
          const image = prepared.imageMappings[0]!;
          const conflicts = new Set(validation.candidateFailures.filter(failure =>
            failure.reasons.includes('same_source_finding_batch_conflict')).map(failure => failure.candidate.localKey));
          const ambiguousDates = holdAliasedRasterConclusionDates(state.reading, image.sourceSpanId);
          if (conflicts.size >= 2 || ambiguousDates) {
            const proof = await bindRepeatedRasterConclusions(state.reading, image, ambiguousDates?.targets ?? conflicts, readRasterPage);
            this.guard(documentId);
            const corrected = proof?.reading ?? ambiguousDates?.reading;
            if (corrected) {
              const receipts = { ...state.excerptReceipts,
                ...Object.fromEntries((proof?.added ?? []).map(key => [key, rasterReceipts.get('cards')!])) };
              const checked = this.validate(corrected, prepared, bundle, receipts, state.incompletePageSourceSpanIds);
              const knownFailures = new Set(validation.candidateFailures.map(failure => failure.candidate.localKey));
              if (checked.mapped && (ambiguousDates || checked.candidateFailures.length < validation.candidateFailures.length)
                && checked.candidateFailures.every(failure => knownFailures.has(failure.candidate.localKey))
                && checked.reportIssues.every(issue => validation.reportIssues.includes(issue))
                && checked.gapPageIds.every(page => validation.gapPageIds.includes(page))) {
                state.reading = corrected;
                state.excerptReceipts = receipts;
                validation = checked;
              } else if (ambiguousDates) {
                return this.hold(documentId, 'DIRECT_ORIGINAL_VISUAL_METADATA_UNVERIFIED', [image.sourceSpanId],
                  state.reading.extraction.candidates, state.receipt);
              }
            }
          }
        }
        const checkedPdfEvidence = (reading: DirectOriginalReadingResult, receipts: Record<string, Receipt>,
          baseline: typeof validation) => {
          if (!modelPolicy || dateCorrection || state.sourceRefinementReview || !prepared.pdfPageTexts?.length) return;
          const layouts = new Map(prepared.pdfPageTexts.flatMap(({ page, layout }) => {
            const image = prepared.imageMappings.find(image => image.page === page);
            return image && layout && !scopedReview?.bandedPages.has(image.sourceSpanId) ? [[image.sourceSpanId, layout] as const] : [];
          }));
          const missing = new Set(baseline.candidateFailures.map(failure => failure.candidate.localKey));
          const targetKeys = pdfEvidenceBindingTargets(baseline, missing);
          const correction = bindPdfTableEvidence(reading, layouts, targetKeys, true, undefined, undefined,
            { existingLocations: new Map([...scopedReview?.pdfTextLocations ?? [], ...localizedLocations]),
              reviewedSplitLabPages: new Set(scopedReview?.reviews.flatMap(review => review.pageSourceSpanIds ?? [])) });
          if (!correction) return;
          const excerptReceipts = { ...receipts };
          const pageReceipts = new Map(scopedReview?.reviews.flatMap(review => (review.pageSourceSpanIds ?? [])
            .map(page => [page, { threadId: review.threadId, turnId: review.turnId }] as const)));
          for (const excerpt of correction.reading.sourceExcerpts) if (correction.locations.has(excerpt.localKey)) {
            // 摘录来自原件坐标，沿用该页真实读取回执，额外记录本机校验位置。
            excerptReceipts[excerpt.localKey] ??= pageReceipts.get(excerpt.pageSourceSpanId) ?? state.receipt;
          }
          const checked = this.validate(correction.reading, prepared, bundle, excerptReceipts, state.incompletePageSourceSpanIds,
            undefined, new Map([...scopedReview?.pdfTextLocations ?? [], ...localizedLocations, ...correction.locations]),
            new Set([...scopedReview?.unreviewedCandidateKeys ?? [], ...localizedHolds]), scopedReview?.columnProofs);
          return checked.mapped && checked.candidateFailures.every(failure => missing.has(failure.candidate.localKey))
            && checked.reportIssues.every(issue => baseline.reportIssues.includes(issue))
            && checked.gapPageIds.every(page => baseline.gapPageIds.includes(page))
            && (checked.candidateFailures.length < baseline.candidateFailures.length || checked.reportIssues.length < baseline.reportIssues.length)
            ? { ...correction, excerptReceipts, checked } : undefined;
        };
        const pdfCorrection = checkedPdfEvidence(state.reading, state.excerptReceipts, validation);
        // 部分可核查时，旧回包按原完整候选目标续接，避免改变已经发送过的补核签名。
        const referenceRecovery = modelPolicy && !scopedReview && !state.sourceRefinementReview
          && (!pdfCorrection || pdfCorrection.checked.candidateFailures.length > 0)
          ? await this.recoverSinglePageReferences(documentId, signature, state, prepared, bundle, validation) : null;
        if (referenceRecovery) {
          state.reading = referenceRecovery.corrected;
          state.excerptReceipts = referenceRecovery.excerptReceipts;
          validation = referenceRecovery.checked;
        }
        const finalPdfCorrection = referenceRecovery ? checkedPdfEvidence(state.reading, state.excerptReceipts, validation) : pdfCorrection;
        if (finalPdfCorrection) {
          state.reading = finalPdfCorrection.reading;
          state.excerptReceipts = finalPdfCorrection.excerptReceipts;
          validation = finalPdfCorrection.checked;
        }
        if (modelPolicy) {
          const textOnly = new Set(prepared.pdfPageTexts?.filter(page => page.layout?.reviewTextCoverage === 'native_glyphs')
            .map(page => page.page));
          const visibleReading = await holdOccludedRasterReadings(state.reading,
            prepared.imageMappings.filter(image => !textOnly.has(image.page)), readRasterPage);
          this.guard(documentId);
          if (visibleReading !== state.reading) {
            state.reading = visibleReading;
            validation = this.validate(state.reading, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds,
              state.sourceRefinementReview, new Map([...scopedReview?.pdfTextLocations ?? [], ...localizedLocations,
                ...finalPdfCorrection?.locations ?? []]),
              new Set([...scopedReview?.unreviewedCandidateKeys ?? [], ...localizedHolds]), scopedReview?.columnProofs);
            if (scopedReview) validation.reportIssues.push(...scopedReview.reasons);
            // 复核回包已单独保存。保留原读取断点，续跑用真实回包重新计算位置修正。
          }
        }
        if (modelPolicy && state.fixedReviewWire && !dateCorrection && !state.sourceRefinementReview
          && validation.state === 'trusted' && !this.store.isDocumentCommitted(documentId)
          && prepared.manifest.mediaType.startsWith('image/') && prepared.imageMappings.length === 1) {
          const corrected = await reconcileReviewedRasterLiterals(state.reading, prepared.imageMappings[0]!, readRasterPage);
          this.guard(documentId);
          let correctedReading = corrected.reading;
          if (corrected.newSourceOrigin) {
            const receipt = rasterReceipts.get('literals');
            if (receipt) {
              const existing = new Set(state.reading.sourceExcerpts.map(excerpt => excerpt.localKey));
              // 新摘录必须绑定实际读取该原图的定点回执。
              for (const excerpt of correctedReading.sourceExcerpts) if (!existing.has(excerpt.localKey)) {
                state.excerptReceipts[excerpt.localKey] = receipt;
              }
            } else correctedReading = corrected.newSourceOrigin.fallback;
          }
          if (correctedReading !== state.reading) {
            state.reading = correctedReading;
            validation = this.validate(correctedReading, prepared, bundle, state.excerptReceipts, state.incompletePageSourceSpanIds);
          }
        }
        const finalVisualReviews = modelPolicy ? [] : await this.reviewPages(documentId, signature, state, prepared, 'after');
        this.applyVisualReview(validation, state.reading, finalVisualReviews);
        if (!modelPolicy) await this.reviewPolarity(documentId, signature, state, prepared, validation);
        if (validation.reportIssues.includes('direct_original_visual_metadata_unverified')) return this.hold(documentId,
          'DIRECT_ORIGINAL_VISUAL_METADATA_UNVERIFIED', prepared.manifest.spans.map(span => span.id),
          state.reading.extraction.candidates, state.receipt);
        if (!validation.mapped) return this.hold(documentId, 'DIRECT_ORIGINAL_SOURCE_SCOPE_INVALID',
          prepared.manifest.spans.map((span) => span.id), state.reading.extraction.candidates, state.receipt);
        if (dateCorrection && !state.dateCorrectionReview) return this.hold(documentId, 'DATE_CORRECTION_INDEPENDENT_REVIEW_REQUIRED',
          prepared.manifest.spans.map((span) => span.id), state.reading.extraction.candidates, state.receipt);
        if (dateCorrection && validation.reportIssues.length > 0) return this.hold(documentId,
          directOriginalDateCorrectionReportHoldReason(validation.reportIssues),
          prepared.manifest.spans.map((span) => span.id), state.reading.extraction.candidates, state.receipt,
          undefined, validation.reportIssues);
        if (validation.state === 'trusted' && prepared.pdfPageTexts?.length) {
          const previouslyHeld = new Set(validation.candidateFailures.map(failure => failure.candidate.localKey));
          const eligible = validation.mapped.extraction.candidates.filter(candidate => !previouslyHeld.has(candidate.localKey)
            && !scopedReview?.unreviewedCandidateKeys.has(candidate.localKey) && !localizedHolds.has(candidate.localKey));
          const contradicted = await findContradictedDirectOriginalCandidates({
            candidates: eligible,
            manifest: validation.mapped.manifest, pdfPageTexts: prepared.pdfPageTexts,
            readOriginalBytes: () => readFileSync(originalSource.sourcePath)
          });
          if (mayRecoverRows && !wholeReportUnreviewed) {
            const unreadable = unreadableSupplementPage();
            if (unreadable) await addNativeRows(unreadable, new Set());
            const pageBySource = new Map(validation.mapped.manifest.spans.map(span => [span.id, span.page]));
            for (const image of prepared.imageMappings) {
              const belonging = eligible.filter(candidate => (candidate.sourceBinding?.findingEvidence ?? candidate.evidence)
                .some(ref => pageBySource.get(ref.sourceSpanId) === image.page));
              if (belonging.length && belonging.every(candidate => contradicted.has(candidate.localKey))) {
                await addNativeRows(image.sourceSpanId, new Set(belonging.map(item => item.localKey)));
              }
            }
          }
          // 即便同页重新找到了有据结果，旧错页候选仍按各自原回执进入待核。
          for (const candidate of state.reading.extraction.candidates) if (contradicted.has(candidate.localKey)) {
            const prior = validation.candidateFailures.find(failure => failure.candidate.localKey === candidate.localKey);
            if (prior) prior.reasons = [...new Set([...prior.reasons, DIRECT_ORIGINAL_PAGE_EVIDENCE_CONTRADICTED])];
            else validation.candidateFailures.push({ candidate, reasons: [DIRECT_ORIGINAL_PAGE_EVIDENCE_CONTRADICTED] });
          }
        }
        // 未通过原图核对的摘录保留原文，但不再作为可信背景绕过候选接纳。
        for (const item of finalVisualReviews.flatMap(review => review.excerpts).filter(item => item.verdict !== 'verified')) {
          const span = validation.mapped.manifest.spans.find(span => span.id === validation.mapped!.ids.get(item.id));
          if (span?.modelEvidence) { span.readability = 'partial'; span.modelEvidence.clarity = 'uncertain'; }
        }
        this.guard(documentId);
        this.store.saveDirectOriginalEvidenceForProcessing(validation.mapped.manifest, { executionGuard: guard });
        bundle = this.store.getDocumentExtractionBundle(documentId);
        if (userAssignedSubject(bundle)) {
          const reportedState = reportedIdentityState(state.reading, bundle);
          if (reportedState !== 'trusted') this.store.recordUserAssignedSubjectNotice({ documentId, jobId: guard.jobId,
            reason: reportedState === 'conflict' ? 'name_mismatch' : 'subject_unproven' });
        }
        if (validation.state !== 'trusted') {
          return this.hold(documentId, validation.state === 'conflict' ? 'PERSON_IDENTITY_NOT_CONFIRMED' : 'DIRECT_ORIGINAL_IDENTITY_UNPROVEN',
            validation.mapped.extraction.subject.evidence.map((ref) => ref.sourceSpanId), [], state.receipt,
            validation.state === 'conflict' ? state.reading.extraction.subject.reportedName ?? undefined : undefined);
        }
        const unreviewed = new Set([...scopedReview?.unreviewedCandidateKeys ?? [], ...localizedHolds]);
        const rejectedKeys = new Set(validation.candidateFailures.map((failure) => failure.candidate.localKey));
        const scopedCandidateReviews = new Map([...scopedReview?.reviews ?? [], ...localizedReviews].flatMap(review =>
          (review.candidateKeys ?? []).map(key => [key, review] as const)));
        const pairs = state.reading.extraction.candidates.flatMap((candidate, index) => {
          if (rejectedKeys.has(candidate.localKey) || unreviewed.has(candidate.localKey) || explicitNoResult(candidate, state.reading)) return [];
          const native = scopedReview?.nativeVerifiedCandidateKeys.has(candidate.localKey);
          const reviewReceipt = scopedCandidateReviews.get(candidate.localKey) ?? (scopedReview ? undefined
            : referenceRecovery?.review.candidateKeys.includes(candidate.localKey) ? referenceRecovery.review : state.receipt);
          const mapped = validation.mapped!.extraction.candidates[index]!;
          const nativeSource = native && mapped.sourceBinding?.findingEvidence.find(ref => validation.mapped!.manifest.spans
            .some(span => span.id === ref.sourceSpanId && span.modelEvidence?.pdfTextLocation));
          if (!reviewReceipt && !nativeSource) throw new Error('DIRECT_ORIGINAL_IMAGE_REVIEW_PROOF_MISSING');
          const accepted = evaluateDirectOriginalObservationCandidate(mapped, bundle.manifest,
            { personConsistent: true, overwritesUserLockedValue: false, reportMetadata: validation.mapped!.extraction.reportMetadata ?? null,
              semanticPolicy: modelPolicy ? 'model' : 'legacy' });
          if (accepted.decision !== 'accept' && accepted.decision !== 'accept_with_warnings') return [];
          const acceptanceId = this.store.saveAcceptanceDecision({ method: 'auto', actor: 'policy', rulesVersion: ACCEPTANCE_RULES_VERSION,
            inputSignature: stableHash({ documentId, originalSha256: prepared.originalSha256, mapped }),
            outputHash: stableHash({ candidate: mapped, accepted }),
            reviewRef: nativeSource ? `pdf-text:${nativeSource.sourceSpanId}` : `direct-original:${reviewReceipt!.turnId}`,
            decision: accepted.decision });
          const original = validation.fieldReviews?.find((review) => review.kind === 'candidate'
            && review.original.localKey === mapped.localKey);
          return [{ ...observation(mapped, acceptanceId, documentId, bundle.manifest),
            ...validation.columnFields.get(mapped.localKey),
            ...(original?.kind === 'candidate' ? { candidate: original.original } : {}) }];
        });
        const failureReasons = new Map(validation.candidateFailures.map(failure => [failure.candidate.localKey, failure.reasons]));
        const unresolved = validation.mapped.extraction.candidates.flatMap(candidate => {
          const reasons = failureReasons.get(candidate.localKey) ?? [];
          const pending = unreviewed.has(candidate.localKey);
          if (!reasons.length && !pending) return [];
          const pendingReason = scopedReview?.isolatedBandCandidateKeys.has(candidate.localKey)
            ? 'source_binding_requires_unique_mapping' : 'direct_original_model_review_incomplete';
          return [{ candidate, reasons: pending ? [...new Set([...reasons, pendingReason])] : reasons }];
        });
        const fieldReviews = validation.fieldReviews ?? [];
        const modelReviews = scopedReview?.reviews ?? (wholeReportUnreviewed ? [] : (state.repairPartitionRecovery?.parts
          .map(part => part.contentRetry?.response ?? part.recovery?.response)
          ?? [state.repairContentRetry?.response ?? state.repairRecovery?.response]).flatMap(response => {
          if (!response || !modelPolicy) return [];
          const initialMetadata = state.fixedReviewWire && !dateCorrection && prepared.manifest.mediaType.startsWith('image/')
            ? state.firstReading?.extraction.reportMetadata : undefined;
          const repair = decodeDirectOriginalRepair(response.output, state.fixedReviewWire && this.options.repartitionTimedOutApiGroups,
            initialMetadata);
          return [{ policy: 'model_semantics_v1' as const, readingHash: state.modelReviewHash!,
            inputHash: response.inputSignature, outputHash: stableHash(response.output),
            threadId: response.threadId, turnId: response.turnId, transmissionId: response.transmissionId,
            targetIds: repair.results.map(item => item.targetId) }];
        }));
        const emptyKeys = new Set(state.reading.extraction.candidates.filter(candidate =>
          !unreviewed.has(candidate.localKey) && !rejectedKeys.has(candidate.localKey) && explicitNoResult(candidate, state.reading))
          .map(candidate => candidate.localKey));
        const readingAccounting = { candidates: validation.mapped.extraction.candidates.map(candidate => {
          const literal = emptyKeys.has(candidate.localKey) && printedNonperformance(candidate.value);
          return literal ? { ...candidate, value: { kind: 'unknown' as const, rawText: literal, reason: 'not_performed' } } : candidate;
        }),
          emptyCandidateKeys: [...emptyKeys],
          failures: unresolved.map((item) => ({ localKey: item.candidate.localKey, reasons: item.reasons })),
          unrepresentedSourceCount: validation.unrepresentedSourceCount, pageGapCount: validation.gapPageIds.length,
          coverage: { version: 1 as const, scope: supplement ? 'selected_pages' as const : 'full_report' as const,
            ...(supplement ? { baseAuditId: supplement.baseAuditId } : {}), totalOriginalPages,
            originalSha256: prepared.originalSha256,
            promptVersion: EXTRACTION_PROMPT_VERSION, rulesVersion: ACCEPTANCE_RULES_VERSION,
            pages: state.reading.pageReadings.map(page => ({ sourceSpanId: page.sourceSpanId,
              page: prepared.manifest.spans.find(span => span.id === page.sourceSpanId)?.page ?? null,
              status: page.status, inventory: page.resultInventory?.map(item => ({
                sourceKey: item.sourceSpanId, sourceSpanId: validation.mapped!.ids.get(item.sourceSpanId) ?? null,
                candidateKeys: [...item.candidateKeys],
                ...(item.classification ? { classification: {
                  ...mapSourceIds(item.classification, validation.mapped!.ids),
                  duplicateSourceSpanId: item.classification.duplicateSourceSpanId
                    ? validation.mapped!.ids.get(item.classification.duplicateSourceSpanId) ?? null : null
                } } : {}) })) ?? null,
              ...(page.pageRole === undefined ? {} : { pageRole: page.pageRole }) })),
            unrepresentedSources: validation.unrepresentedSourceKeys.map(key => {
              const excerpt = state.reading.sourceExcerpts.find(item => item.localKey === key)!;
              const sourceSpanId = validation.mapped!.ids.get(key);
              if (!sourceSpanId) throw new Error('REPORT_READING_LEDGER_SOURCE_MISSING');
              return { sourceSpanId, pageSourceSpanId: excerpt.pageSourceSpanId,
                role: excerpt.role === 'instruction' ? 'instruction' as const : 'finding' as const, clarity: excerpt.clarity };
            }), gapPageSourceSpanIds: [...validation.gapPageIds],
            ...(modelPolicy ? { modelReviews: [...modelReviews, ...referenceRecovery ? [referenceRecovery.review] : [], ...rasterReviews, ...localizedReviews] } : {}),
            ...(state.blindPolarityReviews ? { blindPolarityReviews: Object.values(state.blindPolarityReviews).flatMap(saved => saved.response ? [{
              pageSourceSpanId: saved.response.output.pageSourceSpanId, inputHash: saved.requestHash,
              outputHash: stableHash(saved.response.output), threadId: saved.response.threadId,
              turnId: saved.response.turnId, transmissionId: saved.response.transmissionId,
              complete: saved.response.output.complete,
              failedCandidateKeys: blindPolarityDiagnostics(saved.response.output, state.reading).failures.map(item => item.candidateKey)
            }] : []) } : {}),
            ...(state.visualReviews ? { visualReviews: Object.entries(state.visualReviews).flatMap(([phasePage, saved]) => saved.response ? [{
              phase: phasePage.startsWith('before:') ? 'before' as const : 'after' as const,
              pageSourceSpanId: saved.response.output.pageSourceSpanId, inputHash: saved.requestHash,
              outputHash: stableHash(saved.response.output), threadId: saved.response.threadId, turnId: saved.response.turnId,
              transmissionId: saved.response.transmissionId, complete: saved.response.output.complete,
              candidateVerdicts: saved.response.output.candidates.map(item => ({ id: item.id, verdict: item.verdict })),
              excerptVerdicts: saved.response.output.excerpts.map(item => ({ id: item.id,
                sourceSpanId: validation.mapped!.ids.get(item.id) ?? null, verdict: item.verdict })),
              missingItems: saved.response.output.inventory.filter(item => ['result', 'instruction'].includes(item.disposition) && !item.candidateKeys.length)
                .map(item => ({ location: item.location, printedText: item.printedText }))
            }] : []) } : {})
          } };
        const reasonCodes = [...new Set([...validation.reportIssues, ...unresolved.flatMap((item) => item.reasons),
          ...fieldReviews.flatMap((review) => review.fields.map((field) => field.reasonCodes[0]!))])];
        const refs = [...new Set([...unresolved.flatMap((item) => refKeys(item.candidate)),
          ...validation.gapPageIds, ...fieldReviews.flatMap((review) => review.fields.flatMap((field) =>
            field.evidence.map((ref) => ref.sourceSpanId)))])];
        const safeMetadata = validation.mapped.extraction.reportMetadata ?? null;
        // 报告级结构未成立时不能把可疑元数据包装成正式报告；已确认候选仍可局部保存。
        const reportMetadata = validation.reportIssues.some((issue) => issue.startsWith('direct_original_evidence_')
          || issue.startsWith('direct_original_primary_clinical_time_')
          || issue === 'direct_original_reference_changed') ? null : safeMetadata;
        const committedIssue = this.store.isDocumentCommitted(documentId)
          ? this.store.listOpenExtractionReviewIssues().find((issue) => issue.documentId === documentId && issue.severity === 'warning' && issue.stage === 'extract') : undefined;
        if (this.store.isDocumentCommitted(documentId)) {
          const result = this.store.appendCommittedFacts({ personId: bundle.personId, documentId, readingAccounting,
            expectedRevision: this.store.getFactRevision(bundle.personId), summary: supplement ? '仅补读已绑定问题页并增量接纳' : '按整份原件直接重读并增量接纳', observations: pairs,
            reportMetadata: supplement ? null : reportMetadata, ...(supplement ? { readingMetadata: reportMetadata } : {}), reviewUpdate: { issueId: committedIssue?.id ?? null, reconciliationMode: 'source_proven',
              remainingCandidates: unresolved.map((item) => item.candidate),
              remainingReasonCodes: reasonCodes, remainingEvidenceRefs: refs, fieldReviews }, executionGuard: guard,
            ...(state.sourceRefinementReview ? { sourceRefinementReview: state.sourceRefinementReview } : {}) });
          if (!result.reviewResolved && !result.reviewIssueId) throw new Error('COMMITTED_REVIEW_RECEIPT_MISSING');
          this.store.clearExtractionChunkCheckpoints(guard, documentId);
          return result.reviewResolved ? { status: 'published', documentId, revision: result.revision,
            candidateCount: result.appendedCount, ...state.receipt } : { status: 'partial', documentId,
            revision: result.revision, candidateCount: result.appendedCount, issueId: result.reviewIssueId!,
            reason: 'REPORT_CONTENT_HELD', requiresUser: false, ...state.receipt };
        }
        const hasOnlyEmptyResults = (state.reading.extraction.candidates.length > 0
          && state.reading.extraction.candidates.every((candidate) => explicitNoResult(candidate, state.reading))
          || state.reading.pageReadings.every((page) => page.status === 'no_medical_content'))
          && !state.reading.sourceExcerpts.some((excerpt) => excerpt.role === 'instruction')
          && !state.reading.pageReadings.some((page) => page.status === 'partial' || page.status === 'unreadable');
        if (!pairs.length && (!hasOnlyEmptyResults || reasonCodes.length > 0)) return this.hold(documentId, 'DIRECT_ORIGINAL_NO_ACCEPTABLE_FACTS',
          refs.length ? refs : prepared.manifest.spans.map((span) => span.id), unresolved.map((item) => item.candidate), state.receipt,
          undefined, reasonCodes, accountReportReading(readingAccounting, [], []).audit);
        const result = this.store.publishFacts({ personId: bundle.personId, documentId, readingAccounting,
          documentCommitKey: stableHash({ documentId, originalSha256: prepared.originalSha256, promptVersion: EXTRACTION_PROMPT_VERSION,
            rulesVersion: ACCEPTANCE_RULES_VERSION, directOriginal: true }),
          expectedRevision: this.store.getFactRevision(bundle.personId), changeSetHash: stableHash({ reading: state.reading, rulesVersion: ACCEPTANCE_RULES_VERSION }),
          summary: pairs.length ? `从完整原件接纳 ${pairs.length} 条报告事实` : '原报告空白或未提供结果，保留原件和模型来源引用',
          reportMetadata, observations: pairs, ...(reasonCodes.length ? { unresolvedReview: {
            kind: unresolved.length || fieldReviews.length ? 'field_conflict' as const : 'coverage_gap' as const,
            evidenceRefs: refs.length ? refs : prepared.manifest.spans.map((span) => span.id),
            candidateOptions: unresolved.map((item) => item.candidate), reasonCodes, fieldReviews } } : {}), executionGuard: guard });
        this.store.clearExtractionChunkCheckpoints(guard, documentId);
        return result.reviewIssueId ? { status: 'partial', documentId, revision: result.revision,
          candidateCount: pairs.length - result.heldCount - result.duplicateCount, issueId: result.reviewIssueId,
          reason: 'REPORT_CONTENT_HELD', requiresUser: false, ...state.receipt } : { status: 'published', documentId,
          revision: result.revision, candidateCount: pairs.length - result.duplicateCount, ...state.receipt };
      });
    } finally { await prepared.cleanup(); }
  }

  private async retryRepairContent(input: {
    documentId: string; signature: string; state: ReadingCheckpoint; prepared: PreparedOriginalModelInput;
    packet: DirectOriginalRepairPartition; trigger: RepairRetryTrigger;
    checkpoint: { read: () => RepairRecovery | undefined; write: (value: RepairRecovery | undefined) => void };
    partition?: { index: number; total: number };
    scopedPages?: readonly string[];
  }): Promise<{ result: RepairResponse | null; allowedPageSourceSpanIds: string[] } | null> {
    const { documentId, signature, state, prepared, packet, checkpoint, partition } = input;
    const excerpts = new Map(state.reading.sourceExcerpts.map(item => [item.localKey, item.pageSourceSpanId]));
    const pages = new Set<string>();
    for (const target of packet.targets) {
      if (target.nodeType === 'page') { pages.add(target.targetId); continue; }
      const keys = target.nodeType === 'excerpt' ? [target.targetId] : target.nodeType === 'subject'
        ? state.reading.extraction.subject.evidence.map(ref => ref.sourceSpanId) : target.nodeType === 'metadata'
          ? metadataRefs(state.reading.extraction.reportMetadata)
          : state.reading.extraction.candidates.filter(candidate => candidate.localKey === target.targetId).flatMap(refKeys);
      for (const key of keys) {
        const page = excerpts.get(key);
        if (page) pages.add(page);
      }
    }
    const effectivePages = input.scopedPages ? new Set(input.scopedPages) : pages;
    const images = prepared.imageMappings.filter(image => effectivePages.has(image.sourceSpanId));
    // 无法从授权目标定位到实际原页时，不扩大范围重新发送。
    if (!effectivePages.size || images.length !== effectivePages.size || prepared.nativeText !== undefined) return null;
    const allowedPageSourceSpanIds = images.map(image => image.sourceSpanId);
    const sourcePackage = { documentId, sourceObjectId: prepared.manifest.sourceObjectId,
      originalSha256: prepared.originalSha256, totalUnits: prepared.totalUnits, completeOriginal: false,
      readingScope: 'repair_retry_pages', allowedPageSourceSpanIds,
      units: prepared.unitMappings.filter(unit => effectivePages.has(unit.sourceSpanId)),
      images: images.map(({ path: _path, ...image }, imageIndex) => ({ ...image, imageIndex })) };
    const request = { ...packet.request, allowedPageSourceSpanIds };
    const base = partition
      ? buildDirectOriginalRepairPartitionPrompt(request, sourcePackage, packet.targetItems, packet.context, partition.index, partition.total,
        Boolean(input.scopedPages))
      : buildDirectOriginalRepairPrompt(request, sourcePackage, packet.targetItems, packet.context);
    const maxContextBytes = this.options.maxContextBytes ?? DIRECT_ORIGINAL_PROMPT_MAX_BYTES;
    let prompt = assertDirectOriginalPromptBudget(`${base}\n\n## P03 局部重试\n` +
      `前一回包已结束但无法用于接纳（${input.trigger}）。这次仅收到 ORIGINAL_SOURCE_PACKAGE 列出的原页，` +
      '以上关于整份原件的说明仅指原始任务范围。只复核当前 targets，未提供页面的既有摘录仅可按原角色引用。' +
      '整页编号只放在页面节点，不可放在候选结果证据或 resultInventory 的摘录字段。' +
      '同页补读必须为每个新增候选绑定实际原句的摘录编号，结果清单使用同一摘录编号。' +
      '本次没有旧版本映射授权，省略 sourceMappings。只返回一个完整 JSON 补丁。'
      + (state.fixedReviewWire ? '\n' + DIRECT_ORIGINAL_FIXED_REVIEW_GUIDE : ''), maxContextBytes);
    let outputSchema = state.fixedReviewWire ? directOriginalFixedReviewWire(request) : directOriginalRepairWithoutMappingsWireSchema;
    const hashRetry = () => stableHash({ signature, prompt, outputSchema, kind: 'repair-content-retry-v1' });
    let requestSignature = hashRetry();
    const old = checkpoint.read();
    // 旧断点仍绑定已经发送的协议。新格式恢复只收窄各个授权键可替换的节点类型。
    if (state.fixedReviewWire && input.trigger === 'schema_invalid' && old?.requestSignature !== requestSignature) {
      prompt = assertDirectOriginalPromptBudget(prompt
        + '\n固定目标的 nt 与 schema 中该键对应的类型一致。metadata 的普通文字只用 {va,ev}，日期只用 {va,ev,pr,ro}。'
        + '其中 va 是原件文字，ev 是真实摘录引用数组。metadata 的 em 只列检查项目名称。'
        + '核对为原样保留时，直接将该目标的值写成 null。', maxContextBytes);
      outputSchema = directOriginalFixedReviewWire(request, undefined, true);
      requestSignature = hashRetry();
    }
    if (old && (old.requestSignature !== requestSignature || old.originalReadingHash !== request.originalReadingHash)) {
      throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_SCOPE_CHANGED');
    }
    if (old?.response || old?.phase === 'validated') return { result: old.response ?? null, allowedPageSourceSpanIds };
    if (old) throw new Error('DIRECT_ORIGINAL_REPAIR_RETRY_TRANSPORT_UNKNOWN');
    if (!this.fitsTokens('P03', prompt, outputSchema, images)) return null;
    const saved: RepairRecovery = { version: 1, requestSignature, originalReadingHash: request.originalReadingHash,
      scopeHistory: [], phase: 'in_flight', transportAttempts: 1 };
    checkpoint.write(saved);
    this.saveCheckpoint(documentId, signature, state);
    let result: RepairResponse;
    try {
      result = await this.runTurn(documentId, 'repair_extraction', { prompt, imagePaths: images.map(image => image.path),
        outputSchema, allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS }, requestSignature);
    } catch (error) {
      this.guard(documentId);
      const terminal = isRepairRequestFailure(error);
      const unsent = error instanceof Error && ['CODEX_REQUEST_DISPATCH_PAUSED', 'JOB_RUNNER_STOPPED', DEVICE_SLEEP_BEFORE_SEND].includes(error.message);
      const sleepAborted = error instanceof Error && error.message === DEVICE_SLEEP_DIRECT_API_ABORTED;
      checkpoint.write(unsent || sleepAborted ? undefined : { ...saved, phase: terminal ? 'validated' : 'transport_unknown' });
      this.saveCheckpoint(documentId, signature, state);
      if (!terminal) throw error;
      return { result: null, allowedPageSourceSpanIds };
    }
    checkpoint.write({ ...saved, phase: 'response_saved', response: result, responseHash: stableHash(result) });
    this.saveCheckpoint(documentId, signature, state);
    return { result, allowedPageSourceSpanIds };
  }

  private async repairInPartitions(input: {
    documentId: string; signature: string; state: ReadingCheckpoint; prepared: PreparedOriginalModelInput;
    sourcePackage: object; request: RepairPartitionRequest;
    context: DirectOriginalRepairReadOnlyContext; refinementContext: DirectOriginalSourceRefinementContext;
    dateCorrection: boolean;
  }): Promise<RepairOutcome> {
    const { documentId, signature, state, prepared, request, context, refinementContext } = input;
    const maxBytes = this.options.maxContextBytes ?? DIRECT_ORIGINAL_PROMPT_MAX_BYTES;
    // 已开始的分包保持原签名和回执，新任务才按原页构包。
    const pageScoped = state.repairPartitionRecovery ? state.repairPartitionRecovery.pageScoped === true
      : this.options.semanticReviewPolicy === 'model' && !input.dateCorrection && prepared.nativeText === undefined;
    const preparePacket = (packet: DirectOriginalRepairPartition, index: number, total: number) => {
      const mayNarrow = pageScoped && !refinementContext.refinementTargets.some(target =>
        packet.targets.some(item => item.nodeType === 'candidate' && item.targetId === target.candidateKey));
      const pages = mayNarrow ? directOriginalRepairInputPages(state.reading, packet) : null;
      const images = pages ? prepared.imageMappings.filter(image => pages.includes(image.sourceSpanId)) : [];
      const scoped = pages && images.length === pages.length && pages.length < prepared.imageMappings.length ? pages : null;
      const packetRequest = scoped ? { ...packet.request, allowedPageSourceSpanIds: scoped } : packet.request;
      const sourcePackage = scoped ? { ...input.sourcePackage, completeOriginal: false, readingScope: 'repair_pages',
        allowedPageSourceSpanIds: scoped, units: prepared.unitMappings.filter(unit => scoped.includes(unit.sourceSpanId)),
        images: images.map(({ path: _path, ...image }, imageIndex) => ({ ...image, imageIndex })) } : input.sourcePackage;
      return { scoped, images: scoped ? images : prepared.imageMappings, imagePaths: scoped ? images.map(image => image.path) : prepared.imagePaths,
        prompt: buildDirectOriginalRepairPartitionPrompt(packetRequest, sourcePackage, packet.targetItems,
          packet.context, index, total, Boolean(scoped)) };
    };
    const partitionInput = { reading: state.reading, request, context };
    const frozenPlan = state.repairPartitionRecovery?.plan;
    const targetKeys = (targets: DirectOriginalRepairTarget[]) => targets.map(target => JSON.stringify([target.targetId, target.nodeType])).sort();
    const packets = frozenPlan && stableHash(targetKeys(frozenPlan.flatMap(part => part.targets))) === stableHash(targetKeys(request.targets))
      ? frozenPlan.map(part => sliceDirectOriginalRepairPartition(partitionInput, part.targets))
      : planDirectOriginalRepairPartitions({ ...partitionInput, maxBytes,
      separatePages: this.options.verifyOriginalPages !== false,
      // 先保持原可改目标的分组，投影只改变传输的原页，便于比较旧回执的支持范围。
      buildPrompt: (packet, index, total) => buildDirectOriginalRepairPartitionPrompt(packet.request,
        input.sourcePackage, packet.targetItems, packet.context, index, total),
      ...(this.options.tokenLimits ? { fitsRequest: (packet: DirectOriginalRepairPartition, index: number, total: number) => {
        const built = preparePacket(packet, index, total);
        return this.fitsTokens('P03', built.prompt, repairOutputSchema, built.images);
      } } : {}) });
    const inputs = packets.map((packet, index) => {
      const built = preparePacket(packet, index, packets.length);
      return { ...built, prompt: assertDirectOriginalPromptBudget(built.prompt, maxBytes) };
    });
    const plan: DirectOriginalSourceRefinementPlanPart[] = packets.map((packet, index) => ({ index,
      targets: packet.targets, refinementTargets: refinementContext.refinementTargets.filter((target) =>
        packet.targets.some((item) => item.nodeType === 'candidate' && item.targetId === target.candidateKey)),
      promptHash: stableHash(inputs[index]!.prompt) }));
    const requestSignature = stableHash({ signature, request, sourcePackage: input.sourcePackage, context, refinementContext, plan });
    if (state.repairPartitionRecovery && (state.repairPartitionRecovery.requestSignature !== requestSignature
      || state.repairPartitionRecovery.originalReadingHash !== request.originalReadingHash
      || stableHash(state.repairPartitionRecovery.plan) !== stableHash(plan))) {
      const hasFrozenPart = state.repairPartitionRecovery.parts.some((part) => part.recovery?.response || part.contentRetry);
      if (hasFrozenPart || state.repairPartitionRecovery.originalReadingHash !== request.originalReadingHash) {
        // 已保存分包不能在授权、事实版本、规则或目标变化后冒充当前读取；保留断点等待正式恢复。
        throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_SCOPE_CHANGED');
      }
      const previousAttempts = new Map(state.repairPartitionRecovery.parts.map((part) => [part.index, part.recovery]));
      state.repairPartitionRecovery = {
        version: 1,
        ...(pageScoped ? { pageScoped: true as const } : {}),
        requestSignature,
        originalReadingHash: request.originalReadingHash,
        plan,
        parts: packets.map((_, index) => {
          const prior = previousAttempts.get(index);
          const partSignature = directOriginalSourceRefinementPartSignature(refinementContext, plan, index);
          return {
            index,
            ...(prior ? { recovery: { ...prior, requestSignature: partSignature } } : {})
          };
        })
      };
      this.saveCheckpoint(documentId, signature, state);
    }
    if (!state.repairPartitionRecovery) {
      if (state.repairRecovery?.response || state.repairContentRetry) throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_SCOPE_CHANGED');
      state.repairPartitionRecovery = { version: 1, requestSignature, originalReadingHash: request.originalReadingHash,
        ...(pageScoped ? { pageScoped: true as const } : {}), plan, parts: packets.map((_, index) => ({ index })) };
      this.saveCheckpoint(documentId, signature, state);
    }
    const partitionRecovery = state.repairPartitionRecovery;
    const allResults = new Map<string, DirectOriginalReadingRepair['results'][number]>();
    const mappings: NonNullable<DirectOriginalReadingRepair['sourceMappings']> = [];
    const completedParts: DirectOriginalSourceRefinementPart[] = [];
    const nextExcerptReceipts = { ...state.excerptReceipts };
    const originalReceipt = state.receipt;
    let lastReceipt: Receipt | undefined;
    let outcome: RepairOutcome = 'applied';
    for (const [index, packet] of packets.entries()) {
      const packetInput = inputs[index]!;
      const savedPart = partitionRecovery.parts[index]!;
      const partSignature = directOriginalSourceRefinementPartSignature(refinementContext, plan, index);
      let result: Awaited<ReturnType<DirectOriginalExtractionPipeline['runTurn']>> | undefined;
      const recovery = savedPart.recovery;
      if (recovery && (recovery.requestSignature !== partSignature || recovery.originalReadingHash !== request.originalReadingHash)) {
        throw new Error('DIRECT_ORIGINAL_REPAIR_RECOVERY_SCOPE_CHANGED');
      }
      if (recovery?.response) result = recovery.response;
      else if (recovery?.phase !== 'validated' && recovery?.phase !== 'exhausted') {
        // 旧单包发生过传输未知时，分包不把它的已用预算归零。
        const previousAttempts = recovery?.transportAttempts ?? state.repairRecovery?.transportAttempts ?? 0;
        if (previousAttempts >= REPAIR_TRANSPORT_ATTEMPT_LIMIT) {
          savedPart.recovery = { version: 1, requestSignature: partSignature, originalReadingHash: request.originalReadingHash,
            scopeHistory: [], phase: 'exhausted', transportAttempts: REPAIR_TRANSPORT_ATTEMPT_LIMIT };
        } else {
          savedPart.recovery = { version: 1, requestSignature: partSignature, originalReadingHash: request.originalReadingHash,
            scopeHistory: [], phase: 'in_flight', transportAttempts: previousAttempts + 1 };
          this.saveCheckpoint(documentId, signature, state);
          try {
            result = await this.runTurn(documentId, 'repair_extraction', { prompt: packetInput.prompt,
              imagePaths: packetInput.imagePaths, outputSchema: repairOutputSchema,
              allowWebSearch: false, timeoutMs: HEALTH_MODEL_TURN_TIMEOUT_MS }, partSignature);
            this.guard(documentId);
          } catch (error) {
            if (!this.store.isOpen()) throw error;
            this.guard(documentId);
            savedPart.recovery.phase = isRepairRequestFailure(error) ? 'validated' : 'transport_unknown';
            this.saveCheckpoint(documentId, signature, state);
            if (!isRepairRequestFailure(error)) throw error;
          }
          if (result) {
            savedPart.recovery = { ...savedPart.recovery, phase: 'response_saved', response: result, responseHash: stableHash(result) };
            // 每包回执先落盘；下包失败或合并前退出都不重发已经取得的有效内容。
            this.saveCheckpoint(documentId, signature, state);
          }
        }
      }
      let patch: DirectOriginalReadingRepair | undefined;
      const validatePart = (response: RepairResponse | undefined | null, retryPages?: string[]): RepairOutcome => {
        patch = decodeRepairResponse(response);
        if (!patch || !response) return 'schema_invalid';
        try {
          if (retryPages && patch.sourceMappings?.length) throw new Error('DIRECT_ORIGINAL_SOURCE_REFINEMENT_TARGET_UNAUTHORIZED');
          assertNoReadOnlyComparisonReferences(patch, packet.context);
          if (packetInput.scoped) assertDirectOriginalRepairPageReferences(state.reading, patch, packet, retryPages ?? packetInput.scoped);
          for (const mapping of patch.sourceMappings ?? []) if (mapping.relation === 'same_original_field'
            && !plan[index]!.refinementTargets.some((target) => target.candidateKey === mapping.candidateKey
              && target.comparisonRecordKey === mapping.comparisonRecordKey)) {
            throw new Error('DIRECT_ORIGINAL_SOURCE_REFINEMENT_TARGET_UNAUTHORIZED');
          }
          for (const entry of patch.results) if (entry.action === 'replace' && entry.replacement?.nodeType === 'page') {
            const added = [...entry.replacement.value.newExcerpts ?? [], ...entry.replacement.value.newCandidates ?? []];
            if (added.some((node) => !node.localKey.startsWith(`p03part_${index + 1}_`))) {
              throw new Error('DIRECT_ORIGINAL_REPAIR_PARTITION_KEY_SCOPE_INVALID');
            }
          }
          // 先核对本包边界，随后仍执行全报告合并和全部来源/同格冲突校验。
          assembleDirectOriginalRefinementParts({ firstReading: state.reading, targets: packet.targets,
            allowedPageSourceSpanIds: retryPages ?? packetInput.scoped ?? request.allowedPageSourceSpanIds,
            repairPlan: [{ ...plan[index]!, index: 0 }],
            repairParts: [{ index: 0, repair: patch, repairTransmissionId: response.transmissionId, repairInputSignature: response.inputSignature }] });
          return 'applied';
        } catch { return 'scope_violation'; }
      };
      let partOutcome = savedPart.recovery?.phase === 'exhausted' ? 'transport_exhausted' : validatePart(result);
      if (this.options.semanticReviewPolicy === 'model' && !input.dateCorrection && refinementContext.refinementTargets.length === 0
        && (partOutcome === 'schema_invalid' || partOutcome === 'scope_violation')) {
        const retried = await this.retryRepairContent({ documentId, signature, state, prepared, packet, trigger: partOutcome,
          ...(packetInput.scoped ? { scopedPages: packetInput.scoped } : {}),
          partition: { index, total: packets.length },
          checkpoint: { read: () => savedPart.contentRetry,
            write: (value) => { if (value) savedPart.contentRetry = value; else delete savedPart.contentRetry; } } });
        if (retried) {
          result = retried.result ?? undefined;
          partOutcome = validatePart(result, retried.allowedPageSourceSpanIds);
        }
      }
      if (result) lastReceipt = { threadId: result.threadId, turnId: result.turnId };
      if (partOutcome === 'applied' && patch && result) {
        for (const entry of patch.results) allResults.set(entry.targetId, entry);
        mappings.push(...patch.sourceMappings ?? []);
        completedParts.push({ index, repair: patch, repairTransmissionId: result.transmissionId, repairInputSignature: result.inputSignature });
        for (const entry of patch.results) if (entry.action === 'replace') {
          const changed = entry.replacement?.nodeType === 'excerpt' ? [entry.replacement.value]
            : entry.replacement?.nodeType === 'page' ? entry.replacement.value.newExcerpts ?? [] : [];
          for (const excerpt of changed) nextExcerptReceipts[excerpt.localKey] = { threadId: result.threadId, turnId: result.turnId };
        }
      } else {
        if (outcome !== 'scope_violation') outcome = partOutcome;
        for (const target of packet.targets) allResults.set(target.targetId, { targetId: target.targetId, action: 'unchanged', replacement: null });
      }
      if (savedPart.recovery?.phase === 'response_saved') savedPart.recovery.phase = 'validated';
      this.saveCheckpoint(documentId, signature, state);
    }
    const merged: DirectOriginalReadingRepair = { schemaVersion: 1, documentId, originalReadingHash: request.originalReadingHash,
      results: request.targets.map((target) => allResults.get(target.targetId)!), ...(mappings.length ? { sourceMappings: mappings } : {}) };
    try {
      const verifiedRepair = completedParts.length === packets.length
        ? assembleDirectOriginalRefinementParts({ firstReading: state.reading, targets: request.targets,
          allowedPageSourceSpanIds: request.allowedPageSourceSpanIds, repairPlan: plan, repairParts: completedParts }) : merged;
      const nextReading = assembleDirectOriginalReadingRepair({ original: state.reading, repair: verifiedRepair,
        originalReadingHash: request.originalReadingHash, targets: request.targets, allowedPageSourceSpanIds: request.allowedPageSourceSpanIds });
      if (completedParts.length === packets.length && state.firstReading && state.firstTransmissionId && state.firstInputSignature
        && stableHash(state.firstReading) === request.originalReadingHash && mappings.length) {
        state.sourceRefinementReview = { ...refinementContext, repair: verifiedRepair,
          firstTransmissionId: state.firstTransmissionId, firstInputSignature: state.firstInputSignature,
          repairTransmissionId: completedParts[0]!.repairTransmissionId,
          repairInputSignature: directOriginalSourceRefinementReviewSignature(refinementContext), repairPlan: plan, repairParts: completedParts };
      }
      const dateReviewTargets = request.targets.filter((target) => target.nodeType === 'candidate' || target.nodeType === 'metadata'
        || target.nodeType === 'excerpt' && nextReading.sourceExcerpts.some((excerpt) =>
          excerpt.localKey === target.targetId && excerpt.role === 'date'));
      if (input.dateCorrection && completedParts.length === packets.length && lastReceipt
        && dateReviewTargets.every((target) => verifiedRepair.results.some((entry) => entry.targetId === target.targetId && entry.action === 'replace'))
        && partitionRecovery.parts.every((part) => part.recovery?.response
          && originalReceipt.threadId !== part.recovery.response.threadId && originalReceipt.turnId !== part.recovery.response.turnId)) {
        state.dateCorrectionReview = { readingHash: stableHash(nextReading), firstReceipt: originalReceipt, reviewReceipt: lastReceipt };
      }
      state.reading = nextReading; state.excerptReceipts = nextExcerptReceipts;
    } catch { delete state.sourceRefinementReview; outcome = 'scope_violation'; }
    if (lastReceipt) state.receipt = lastReceipt;
    state.repairAttempted = true;
    if (this.options.semanticReviewPolicy === 'model' && outcome === 'applied') state.modelReviewHash = stableHash(state.reading);
    this.saveCheckpoint(documentId, signature, state);
    return outcome;
  }

  private saveCheckpoint(documentId: string, signature: string, state: ReadingCheckpoint): void {
    this.store.saveExtractionChunkCheckpoint({ guard: this.guard(documentId), documentId, signature, chunkIndex: 0,
      output: state, threadId: state.receipt.threadId, turnId: state.receipt.turnId, extractionTurnId: state.receipt.turnId });
  }

  private hold(documentId: string, reason: string, evidenceRefs: string[], candidateOptions: ObservationCandidate[],
    receipt?: Receipt, reportedName?: string, additionalReasons: string[] = [], readingAudit?: ReportReadingAudit): ExtractionPipelineResult {
    const guard = this.guard(documentId);
    const identity = Boolean(reportedName);
    if (!identity && this.store.isDateCorrectionJob(guard.jobId)) {
      const issueId = this.store.saveExtractionReviewIssue({ documentId, jobId: guard.jobId, attemptId: guard.attemptId,
        stage: 'extract', kind: 'field_conflict', severity: 'warning', preserveDocumentStatus: true,
        evidenceRefs, candidateOptions, reasonCodes: [...new Set([reason, ...additionalReasons])] });
      return { status: 'partial', documentId, candidateCount: 0, issueId, reason, requiresUser: false,
        revision: this.store.getFactRevision(this.store.getDocumentExtractionBundle(documentId).personId), ...receipt };
    }
    if (!identity && this.store.isDocumentCommitted(documentId)) {
      const existing = this.store.listOpenExtractionReviewIssues().find((issue) =>
        issue.documentId === documentId && issue.severity === 'warning' && issue.stage === 'extract');
      const bundle = this.store.getDocumentExtractionBundle(documentId);
      const candidates = [...new Map([...(existing?.candidateOptions ?? []), ...candidateOptions]
        .map((candidate) => [stableHash({ ...candidate, localKey: '' }), candidate])).values()];
      const result = this.store.appendCommittedFacts({ personId: bundle.personId, documentId,
        expectedRevision: this.store.getFactRevision(bundle.personId), observations: [],
        summary: '保留原有可靠事实，本次原件读取缺口暂不纳入', reviewUpdate: {
          issueId: existing?.id ?? null, remainingCandidates: candidates,
          remainingReasonCodes: [...new Set([...(existing?.reasonCodes ?? []), reason, ...additionalReasons])],
          remainingEvidenceRefs: [...new Set([...(existing?.evidenceRefs ?? []), ...evidenceRefs])] }, executionGuard: guard });
      if (!result.reviewIssueId) throw new Error('COMMITTED_REVIEW_RECEIPT_MISSING');
      return { status: 'partial', documentId, candidateCount: 0, issueId: result.reviewIssueId, reason,
        revision: result.revision, requiresUser: false, ...receipt };
    }
    const issueId = identity && this.store.isDocumentCommitted(documentId)
      ? this.store.saveCommittedIdentityReviewIssue({ documentId, reportedName: reportedName!, evidenceRefs,
        reasonCodes: [reason], executionGuard: guard })
      : this.store.saveExtractionReviewIssue({ documentId, jobId: guard.jobId, attemptId: guard.attemptId,
        stage: 'extract', kind: identity ? 'person_conflict' : 'coverage_gap', severity: 'blocking',
        evidenceRefs, candidateOptions, reasonCodes: [...new Set([reason, ...additionalReasons])],
        ...(readingAudit ? { readingAudit } : {}),
        ...(reportedName ? { reportedName } : {}) });
    return { status: 'partial', documentId, candidateCount: 0, issueId, reason, requiresUser: false, ...receipt };
  }
}
