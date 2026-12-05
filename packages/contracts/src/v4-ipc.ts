import { z } from 'zod';
import type { AiHttpProtocol, V4CliProviderId } from './ai-providers-catalog.js';
export { V4_EVENT_CHANNELS, V4_IPC_CHANNELS } from './v4-channels.js';

export const V4_HTTP_API_PROTOCOLS: readonly AiHttpProtocol[] = [
  'openai_compatible',
  'openai_responses',
  'gemini',
  'anthropic'
] as const;

export const v4ApiProtocolSchema = z.enum([
  'openai_compatible',
  'openai_responses',
  'gemini',
  'anthropic',
  'cli_agent'
]);
export type V4ApiProtocol = z.infer<typeof v4ApiProtocolSchema>;

export const v4DocumentStatusSchema = z.enum([
  'unassigned',
  'queued',
  'extracting',
  'needs_member',
  'ready',
  'ready_with_attention',
  'failed',
  'non_medical'
]);
export type V4DocumentStatus = z.infer<typeof v4DocumentStatusSchema>;

export const v4JobStatusSchema = z.enum([
  'queued',
  'running',
  'retry_wait',
  'waiting_auth',
  'succeeded',
  'failed',
  'cancelled'
]);
export type V4JobStatus = z.infer<typeof v4JobStatusSchema>;

export const v4DocTypeSchema = z.enum([
  'checkup',
  'lab',
  'imaging',
  'pathology',
  'discharge',
  'outpatient',
  'prescription',
  'vaccination',
  'other'
]);
export type V4DocType = z.infer<typeof v4DocTypeSchema>;

export const v4AbnormalFlagSchema = z.enum([
  'normal',
  'high',
  'low',
  'positive',
  'negative',
  'abnormal',
  'unknown'
]);
export type V4AbnormalFlag = z.infer<typeof v4AbnormalFlagSchema>;

export const v4ClinicalFindingKindSchema = z.enum([
  'imaging',
  'pathology',
  'discharge_summary',
  'outpatient_note',
  'checkup_summary',
  'ecg_or_function',
  'medication_record',
  'procedure_or_vaccine',
  'other'
]);
export type V4ClinicalFindingKind = z.infer<typeof v4ClinicalFindingKindSchema>;

export const v4SeverityHintSchema = z.enum(['normal', 'attention', 'urgent', 'unknown']);
export type V4SeverityHint = z.infer<typeof v4SeverityHintSchema>;

export const v4ReviewStatusSchema = z.enum([
  'verified_passed',
  'verified_revised',
  'unverified_fallback',
  'legacy_imported'
]);
export type V4ReviewStatus = z.infer<typeof v4ReviewStatusSchema>;

export type V4Result<T> =
  | { ok: true; data: T }
  | {
    ok: false;
    error: {
      code: string;
      message: string;
      retryable: boolean;
      recipientLabel?: string;
      endpointUrl?: string;
      endpointKey?: string;
      consentScope?: 'documents' | 'chat' | 'chat_extract';
    };
  };

export const v4MemberSaveInputSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  displayName: z.string().trim().min(1).max(60),
  relation: z.string().trim().min(1).max(30).default('家人'),
  birthYear: z.number().int().min(1900).max(2100).nullable().optional(),
  genderContext: z.string().trim().max(30).nullable().optional(),
  aliases: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  familyContextNote: z.string().trim().max(400).nullable().optional()
});
export type V4MemberSaveInput = z.infer<typeof v4MemberSaveInputSchema>;

/** 校验健康档案日期（仅接受合法公历 YYYY、YYYY-MM 或 YYYY-MM-DD） */
export function isValidHealthDateString(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^\d{4}$/.test(trimmed)) {
    const year = Number(trimmed);
    return year >= 1900 && year <= 2100;
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    return year >= 1900 && year <= 2100 && month >= 1 && month <= 12;
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!ymd) return false;
  const year = Number(ymd[1]);
  const month = Number(ymd[2]);
  const day = Number(ymd[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const optionalHealthDateSchema = z
  .string()
  .trim()
  .max(20)
  .refine((v) => !v || isValidHealthDateString(v), {
    message: '日期格式或日历范围无效（支持 YYYY、YYYY-MM 或 YYYY-MM-DD）'
  })
  .nullable()
  .optional();

export const v4MemberNoteSaveInputSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  memberId: z.string().min(1).max(120),
  kind: z.string().trim().min(1).max(40).default('self_note'),
  effectiveDate: optionalHealthDateSchema,
  content: z.string().trim().min(1).max(2_000)
});
export type V4MemberNoteSaveInput = z.infer<typeof v4MemberNoteSaveInputSchema>;

export const v4FactsUpdateInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('lab_result'),
    id: z.string().min(1).max(120),
    delete: z.boolean().optional(),
    rawName: z.string().trim().min(1).max(120).optional(),
    valueText: z.string().trim().min(1).max(120).optional(),
    numericValue: z.number().finite().nullable().optional(),
    unit: z.string().trim().max(40).nullable().optional(),
    refLow: z.number().finite().nullable().optional(),
    refHigh: z.number().finite().nullable().optional(),
    refText: z.string().trim().max(120).nullable().optional(),
    abnormalFlag: v4AbnormalFlagSchema.optional(),
    examDate: optionalHealthDateSchema
  }),
  z.object({
    kind: z.literal('clinical_finding'),
    id: z.string().min(1).max(120),
    delete: z.boolean().optional(),
    title: z.string().trim().min(1).max(160).optional(),
    examDate: optionalHealthDateSchema,
    findings: z.string().trim().min(1).max(4_000).optional(),
    impression: z.string().trim().max(2_000).nullable().optional(),
    recommendations: z.string().trim().max(2_000).nullable().optional(),
    severityHint: v4SeverityHintSchema.optional()
  })
]);
export type V4FactsUpdateInput = z.infer<typeof v4FactsUpdateInputSchema>;

export const v4ActionUpdateInputSchema = z.object({
  actionId: z.string().min(1).max(120),
  status: z.enum(['open', 'completed', 'dismissed']).optional(),
  userScheduleText: z.string().trim().max(120).nullable().optional()
});
export type V4ActionUpdateInput = z.infer<typeof v4ActionUpdateInputSchema>;

export const v4DocumentsImportPathsInputSchema = z.object({
  memberId: z.string().min(1).max(120).nullable(),
  filePaths: z.array(z.string().min(1)).min(1).max(100),
  autoStart: z.boolean().optional()
});
export type V4DocumentsImportPathsInput = z.infer<typeof v4DocumentsImportPathsInputSchema>;

export const v4DocumentsReassignInputSchema = z.object({
  documentId: z.string().min(1).max(120),
  newMemberId: z.string().min(1).max(120),
  addReportedNameAsAlias: z.boolean().optional(),
  autoStartIfQueued: z.boolean().optional()
});
export type V4DocumentsReassignInput = z.infer<typeof v4DocumentsReassignInputSchema>;

export const v4QueueProcessAllInputSchema = z.object({
  consentAcceptedRecipient: z.string().trim().min(1).max(120).optional(),
  consentAcceptedEndpointKey: z.string().trim().min(1).max(500).optional(),
  includeFailed: z.boolean().optional(),
  triggerAssessmentForMemberId: z.string().min(1).max(120).optional()
});
export type V4QueueProcessAllInput = z.infer<typeof v4QueueProcessAllInputSchema>;

export const v4AiSaveAndTestInputSchema = z
  .object({
    protocol: v4ApiProtocolSchema,
    baseUrl: z.string().trim().min(1).max(400),
    model: z.string().trim().max(160),
    assessModel: z.string().trim().max(160).nullable().optional(),
    reviewModel: z.string().trim().max(160).nullable().optional(),
    concurrency: z.number().int().min(1).max(8).default(2),
    recipientLabel: z.string().trim().max(120).optional(),
    apiKey: z.string().max(512).optional(),
    clearStoredKey: z.boolean().optional(),
    cliExecutablePath: z.string().trim().max(400).nullable().optional(),
    runConnectionTest: z.boolean().optional()
  })
  .superRefine((val, ctx) => {
    if (val.protocol !== 'cli_agent' && val.model.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '请填写模型名称',
        path: ['model']
      });
    }
  });
export type V4AiSaveAndTestInput = z.infer<typeof v4AiSaveAndTestInputSchema>;

/** 聊天发送接口仅接受前端编码/选图转换后的受限 data URL，禁止渲染层直传本机任意文件路径 */
export const v4ChatAttachmentInputSchema = z.object({
  kind: z.literal('data_url'),
  dataUrl: z.string().trim().min(20).max(20_000_000),
  displayName: z.string().trim().min(1).max(200).optional()
});
export type V4ChatAttachmentInput = z.infer<typeof v4ChatAttachmentInputSchema>;

export const v4ChatThreadRefInputSchema = z.object({
  memberId: z.string().min(1).max(120),
  threadId: z.string().min(1).max(120)
});
export type V4ChatThreadRefInput = z.infer<typeof v4ChatThreadRefInputSchema>;

export const v4ChatGetAttachmentInputSchema = z.object({
  memberId: z.string().min(1).max(120),
  threadId: z.string().min(1).max(120),
  attachmentId: z.string().min(1).max(120)
});
export type V4ChatGetAttachmentInput = z.infer<typeof v4ChatGetAttachmentInputSchema>;

export const v4ChatCreateThreadInputSchema = z.object({
  memberId: z.string().min(1).max(120),
  title: z.string().trim().min(1).max(120).optional()
});
export type V4ChatCreateThreadInput = z.infer<typeof v4ChatCreateThreadInputSchema>;

export const MAX_CHAT_ATTACHMENTS = 10;

export const v4ChatSendMessageInputSchema = z
  .object({
    memberId: z.string().min(1).max(120),
    threadId: z.string().min(1).max(120).optional(),
    text: z.string().trim().max(4_000).default(''),
    attachments: z.array(v4ChatAttachmentInputSchema).max(MAX_CHAT_ATTACHMENTS).optional(),
    consentAcceptedRecipient: z.string().trim().min(1).max(120).optional(),
    consentAcceptedEndpointKey: z.string().trim().min(1).max(500).optional()
  })
  .superRefine((val, ctx) => {
    if (!val.text.trim() && (!val.attachments || val.attachments.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '请输入问题或添加至少一张图片后再发送',
        path: ['text']
      });
    }
  });
export type V4ChatSendMessageInput = z.infer<typeof v4ChatSendMessageInputSchema>;

export const V4_EXTRACTED_NOTE_KINDS = [
  '症状与习惯',
  '居家自测',
  '当前用药',
  '既往史',
  '过敏史'
] as const;
export const v4ExtractedNoteKindSchema = z.enum(V4_EXTRACTED_NOTE_KINDS);
export type V4ExtractedNoteKind = z.infer<typeof v4ExtractedNoteKindSchema>;

export const v4ChatExtractNotesInputSchema = z.object({
  memberId: z.string().min(1).max(120),
  threadId: z.string().min(1).max(120),
  consentAcceptedRecipient: z.string().trim().min(1).max(120).optional(),
  consentAcceptedEndpointKey: z.string().trim().min(1).max(500).optional()
});
export type V4ChatExtractNotesInput = z.infer<typeof v4ChatExtractNotesInputSchema>;

export interface V4ChatExtractedNoteCandidate {
  kind: V4ExtractedNoteKind;
  effectiveDate: string;
  content: string;
  sourceMessageId?: string;
  evidenceQuote?: string;
}

export interface V4ChatExtractNotesResult {
  memberId: string;
  threadId: string;
  modelId: string;
  items: V4ChatExtractedNoteCandidate[];
  reasonIfEmpty: string | null;
  truncatedOlderMessages?: number;
}

export interface V4ChatAttachmentPayload {
  attachmentId: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  dataUrl: string;
}

export interface V4MemberSummary {
  id: string;
  displayName: string;
  relation: string;
  birthYear: number | null;
  genderContext: string | null;
  aliases: string[];
  familyContextNote: string | null;
  dataVersion: number;
  documentCount: number;
  attentionCount: number;
  hasPublishedAssessment: boolean;
  assessmentOutdated: boolean;
}

export interface V4LabResultView {
  id: string;
  documentId: string;
  memberId: string;
  rawName: string;
  canonicalCode: string | null;
  displayName: string;
  systemId: string;
  valueText: string;
  numericValue: number | null;
  unit: string | null;
  normalizedValue: number | null;
  normalizedUnit: string | null;
  convertedFromUnit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  abnormalFlag: V4AbnormalFlag;
  examDate: string | null;
  specimen: string | null;
  pageNumber: number;
  regionHint: string | null;
  needsAttention: boolean;
  attentionReason: string | null;
  userEdited: boolean;
}

export interface V4LabTrendPointView {
  date: string;
  valueText: string;
  numericValue: number | null;
  unit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  abnormalFlag: V4AbnormalFlag;
  sourceDocIds: string[];
  sourceLabIds?: string[];
  needsAttention: boolean;
}

export interface V4LabTrendSeriesView {
  seriesKey: string;
  displayName: string;
  canonicalCode: string | null;
  systemIds: string[];
  unit: string | null;
  refLow: number | null;
  refHigh: number | null;
  refText: string | null;
  points: V4LabTrendPointView[];
  hasAbnormal: boolean;
}

export interface V4ClinicalFindingView {
  id: string;
  documentId: string;
  memberId: string;
  kind: V4ClinicalFindingKind;
  title: string;
  department: string | null;
  bodyPart: string | null;
  systemId: string;
  examDate: string | null;
  startPage: number;
  endPage: number | null;
  findings: string;
  impression: string | null;
  recommendations: string | null;
  keyMetrics: Record<string, string>;
  severityHint: V4SeverityHint;
  needsAttention: boolean;
  attentionReason: string | null;
  userEdited: boolean;
}

export interface V4MemberNoteView {
  id: string;
  memberId: string;
  kind: string;
  effectiveDate: string | null;
  content: string;
  createdAt: string;
}

export interface V4ActionItemView {
  id: string;
  memberId: string;
  domain: 'review' | 'watch' | 'lifestyle' | 'question';
  isTopPriority: boolean;
  title: string;
  firstStep: string;
  timing: string;
  department: string | null;
  caution: string | null;
  sourceRefs: string[];
  status: 'open' | 'completed' | 'dismissed';
  userScheduleText: string | null;
}

export type V4LifestyleDomain = 'diet' | 'exercise' | 'sleep' | 'daily_habits' | 'supplements';

export interface V4LifestyleGuideItemView {
  id: string;
  domain: V4LifestyleDomain;
  title: string;
  recommendation: string;
  why?: string | null;
  caution?: string | null;
  sourceRefs: string[];
}

export interface V4LifestyleGuideView {
  summary?: string | null;
  topPriorities: string[];
  items: V4LifestyleGuideItemView[];
}

export interface V4AssessmentSystemView {
  systemId: string;
  status: 'normal' | 'attention' | 'urgent' | 'no_data';
  headline: string;
  summary: string;
  keyFacts: string[];
  advice?: string | null;
  sourceRefs: string[];
}

export interface V4CrossSystemInsightView {
  id: string;
  title: string;
  summary: string;
  relatedSystems: string[];
  sourceRefs: string[];
}

export interface V4PublishedAssessmentView {
  id: string;
  version: number;
  basedOnDataVersion: number;
  currentDataVersion: number;
  isOutdated: boolean;
  reviewStatus: V4ReviewStatus;
  modelId: string;
  publishedAt: string;
  safetyRemovedCount: number;
  overview: {
    headline: string;
    summary: string;
    limitations: string[];
  };
  systems: V4AssessmentSystemView[];
  crossSystemInsights: V4CrossSystemInsightView[];
  lifestyleGuide?: V4LifestyleGuideView | null;
  sourceRefMap?: Record<string, string>;
}

export interface V4MemberDocumentSummaryView {
  id: string;
  displayName: string;
  docType: V4DocType;
  title: string | null;
  organization: string | null;
  department: string | null;
  examDate: string | null;
  pageCount: number;
  status: V4DocumentStatus;
  labCount: number;
  abnormalLabCount: number;
  findingCount: number;
  attentionFindingCount: number;
}

export interface V4AttentionItemView {
  id: string;
  memberId: string | null;
  documentId: string;
  itemType: 'needs_member' | 'lab_result' | 'clinical_finding' | 'document_meta';
  targetId: string | null;
  pageNumber: number;
  regionHint: string | null;
  title: string;
  reason: string;
  suggestedMemberId: string | null;
  status: 'open' | 'resolved' | 'dismissed';
}

export interface V4MemberOverview {
  member: V4MemberSummary;
  publishedAssessment: V4PublishedAssessmentView | null;
  assessmentJobStatus: V4JobStatus | null;
  assessmentJobError: string | null;
  documents?: V4MemberDocumentSummaryView[];
  labResults: V4LabResultView[];
  labTrends: V4LabTrendSeriesView[];
  clinicalFindings: V4ClinicalFindingView[];
  notes: V4MemberNoteView[];
  actions: V4ActionItemView[];
  openAttentions: V4AttentionItemView[];
}

export interface V4DocumentListItem {
  id: string;
  memberId: string | null;
  displayName: string;
  pageCount: number;
  docType: V4DocType;
  title: string | null;
  organization: string | null;
  examDate: string | null;
  reportedSubjectName: string | null;
  status: V4DocumentStatus;
  excluded: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  nonMedicalReason: string | null;
  jobStatus: V4JobStatus | null;
  openAttentionCount: number;
  suggestedMemberId: string | null;
  attentionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface V4QueueStats {
  totalCount: number;
  queuedCount: number;
  runningCount: number;
  needsMemberCount: number;
  needsAttentionCount: number;
  failedCount: number;
  readyCount: number;
  isProcessing: boolean;
}

export interface V4DocumentsQueuePayload {
  documents: V4DocumentListItem[];
  stats: V4QueueStats;
}

export interface V4PagePreviewPayload {
  documentId: string;
  pageNumber: number;
  totalPages: number;
  pageNumbers: number[];
  dataUrl: string;
  nativeText: string | null;
}

export interface V4DetectedCliView {
  id: V4CliProviderId;
  label: string;
  installed: boolean;
  executablePath: string | null;
  version: string | null;
  diagnostic?: string | null;
}

export interface V4AiSettingsView {
  configured: boolean;
  protocol: V4ApiProtocol;
  baseUrl: string;
  model: string;
  assessModel: string | null;
  reviewModel: string | null;
  concurrency: number;
  recipientLabel: string;
  hasStoredApiKey: boolean;
  consentedRecipient: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  lastTestLatencyMs: number | null;
  cliExecutablePath?: string | null;
  detectedClis?: V4DetectedCliView[];
}

export interface V4ImportFilesResult {
  importedCount: number;
  deduplicatedCount: number;
  rejected: Array<{ displayName: string; reason: string }>;
  startedProcessing: boolean;
}

export interface V4ProcessAllResult {
  started: boolean;
  queuedCount: number;
  resumedAuthCount: number;
  requeuedFailedCount: number;
}

export interface V4BootstrapPayload {
  platform: 'darwin' | 'win32' | 'linux';
  appVersion: string;
  members: V4MemberSummary[];
  activeMemberId: string | null;
  aiSettings: V4AiSettingsView;
  queueStats: V4QueueStats;
  legacyMigratedCount: number;
  reduceMotion?: boolean;
}

export interface V4ChatAttachmentView {
  id: string;
  displayName: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  dataUrl?: string;
}

export interface V4ChatCitationView {
  ref: string;
  targetType: 'document_page' | 'note';
  documentId?: string;
  pageNumber?: number;
  noteId?: string;
  label: string;
  provenanceOnly?: boolean;
}

export interface V4ChatMessageView {
  id: string;
  threadId: string;
  memberId: string;
  role: 'user' | 'assistant';
  content: string;
  contentMasked?: boolean;
  attachments: V4ChatAttachmentView[];
  citations: V4ChatCitationView[];
  modelId: string | null;
  status: 'completed' | 'streaming' | 'aborted' | 'failed';
  errorMessage: string | null;
  safetyFlagged: boolean;
  safetyNotice: string | null;
  redFlagDetected: boolean;
  createdAt: string;
}

export interface V4ChatThreadSummary {
  id: string;
  memberId: string;
  title: string;
  messageCount: number;
  lastPreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface V4ChatThreadDetail {
  thread: V4ChatThreadSummary;
  messages: V4ChatMessageView[];
  isStreaming: boolean;
}

export interface V4ChatSendAck {
  thread: V4ChatThreadSummary;
  userMessage: V4ChatMessageView;
  assistantMessage: V4ChatMessageView;
}

export interface V4PickedChatImage {
  displayName: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  dataUrl: string;
}

export interface V4ChatStreamEventPayload {
  memberId: string;
  threadId: string;
  messageId: string;
  phase: 'delta' | 'completed' | 'aborted' | 'failed';
  deltaText?: string;
  message?: V4ChatMessageView;
  threadTitle?: string;
}

export interface V4EventPayloadMap {
  documentUpdated: { documentId: string; memberId: string | null; status: V4DocumentStatus };
  jobUpdated: { kind: 'extract' | 'assess'; jobId: string; targetId: string; status: V4JobStatus; errorCode?: string };
  assessmentUpdated: { memberId: string; status: 'published' | 'failed'; version?: number; errorCode?: string };
  chatStreamEvent: V4ChatStreamEventPayload;
}

export interface HealthDesktopV4Bridge {
  bootstrap(): Promise<V4Result<V4BootstrapPayload>>;
  listMembers(): Promise<V4Result<V4MemberSummary[]>>;
  saveMember(input: V4MemberSaveInput): Promise<V4Result<V4MemberSummary>>;
  archiveMember(memberId: string): Promise<V4Result<{ memberId: string }>>;
  getMemberOverview(memberId: string): Promise<V4Result<V4MemberOverview>>;
  saveNote(input: V4MemberNoteSaveInput): Promise<V4Result<V4MemberNoteView>>;
  deleteNote(noteId: string): Promise<V4Result<{ deleted: boolean }>>;
  listDocuments(memberId?: string | null): Promise<V4Result<V4DocumentsQueuePayload>>;
  pickAndImportDocuments(memberId: string | null, autoStart?: boolean): Promise<V4Result<V4ImportFilesResult>>;
  importPaths(input: V4DocumentsImportPathsInput): Promise<V4Result<V4ImportFilesResult>>;
  importDroppedFiles(memberId: string | null, files: File[], autoStart?: boolean): Promise<V4Result<V4ImportFilesResult>>;
  reassignDocument(input: V4DocumentsReassignInput): Promise<V4Result<{ reusedChunks: boolean; status: V4DocumentStatus }>>;
  setDocumentExcluded(documentId: string, excluded: boolean): Promise<V4Result<{ documentId: string; excluded: boolean }>>;
  deleteDocument(documentId: string): Promise<V4Result<{ deleted: boolean }>>;
  getPagePreview(documentId: string, pageNumber?: number, expectedMemberId?: string): Promise<V4Result<V4PagePreviewPayload>>;
  updateFact(input: V4FactsUpdateInput): Promise<V4Result<{ updated: boolean }>>;
  updateAction(input: V4ActionUpdateInput): Promise<V4Result<V4ActionItemView>>;
  processAll(input?: V4QueueProcessAllInput): Promise<V4Result<V4ProcessAllResult>>;
  getAiSettings(): Promise<V4Result<V4AiSettingsView>>;
  saveAndTestAiSettings(input: V4AiSaveAndTestInput): Promise<V4Result<V4AiSettingsView>>;
  listChatThreads(memberId: string): Promise<V4Result<V4ChatThreadSummary[]>>;
  getChatThread(input: V4ChatThreadRefInput): Promise<V4Result<V4ChatThreadDetail>>;
  createChatThread(input: V4ChatCreateThreadInput): Promise<V4Result<V4ChatThreadSummary>>;
  deleteChatThread(input: V4ChatThreadRefInput): Promise<V4Result<{ deleted: boolean }>>;
  sendChatMessage(input: V4ChatSendMessageInput): Promise<V4Result<V4ChatSendAck>>;
  abortChatStream(input: V4ChatThreadRefInput): Promise<V4Result<{ aborted: boolean }>>;
  pickChatImages(): Promise<V4Result<V4PickedChatImage[]>>;
  getChatAttachment(input: V4ChatGetAttachmentInput): Promise<V4Result<V4ChatAttachmentPayload>>;
  extractChatNotes(input: V4ChatExtractNotesInput): Promise<V4Result<V4ChatExtractNotesResult>>;
  onDocumentUpdated(listener: (payload: V4EventPayloadMap['documentUpdated']) => void): () => void;
  onJobUpdated(listener: (payload: V4EventPayloadMap['jobUpdated']) => void): () => void;
  onAssessmentUpdated(listener: (payload: V4EventPayloadMap['assessmentUpdated']) => void): () => void;
  onChatStreamEvent(listener: (payload: V4EventPayloadMap['chatStreamEvent']) => void): () => void;
}
