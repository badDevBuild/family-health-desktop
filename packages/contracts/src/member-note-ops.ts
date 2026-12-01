import { z } from 'zod';

/** 成员生理性别上下文枚举（同时兼容 <= 120 字符的历史/自由短背景文本） */
export const personGenderEnumSchema = z.enum(['female', 'male', 'other', 'unknown']);
export const personGenderContextSchema = z.union([
  personGenderEnumSchema,
  z.string().trim().min(1).max(120)
]);
export type PersonGenderContext = 'female' | 'male' | 'other' | 'unknown' | (string & {});

/** 新建成员扩展输入（支持生理性别与常用报告姓名别名） */
export const createPersonExtendedInputSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  relation: z.string().trim().max(40).nullable().optional(),
  birthYear: z.number().int().min(1900).max(2100).nullable().optional(),
  genderContext: personGenderContextSchema.nullable().optional(),
  reportedNameAliases: z.array(z.string().trim().min(1).max(80)).max(20).optional()
});
export type CreatePersonExtendedInput = z.infer<typeof createPersonExtendedInputSchema>;

/** 更新成员档案扩展输入（支持生理性别与常用报告姓名别名） */
export const updatePersonProfileInputSchema = z.object({
  personId: z.string().min(1),
  displayName: z.string().trim().min(1).max(80),
  relation: z.string().trim().min(1).max(40),
  birthYear: z.number().int().min(1900).max(2100).nullable(),
  genderContext: personGenderContextSchema.nullable().optional(),
  reportedNameAliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  expectedDisplayRevision: z.number().int().min(0)
});
export type UpdatePersonProfileInput = z.infer<typeof updatePersonProfileInputSchema>;

/** 彻底删除已归档成员输入与回执 */
export const deleteArchivedPersonInputSchema = z.object({
  personId: z.string().min(1)
});
export type DeleteArchivedPersonInput = z.infer<typeof deleteArchivedPersonInputSchema>;

export const deleteArchivedPersonReceiptSchema = z.object({
  personId: z.string().min(1),
  deletedDocumentCount: z.number().int().min(0),
  deletedAt: z.string().min(1)
});
export type DeleteArchivedPersonReceipt = z.infer<typeof deleteArchivedPersonReceiptSchema>;

/** 本人补充（ManualNote）分类枚举 */
export const manualNoteKindSchema = z.enum([
  'history',
  'allergy',
  'medication',
  'self_measurement',
  'goal',
  'constraint',
  'free_text'
]);
export type ManualNoteKind = z.infer<typeof manualNoteKindSchema>;

/** 更新本人补充（ManualNote）输入契约 */
export const updateManualNoteInputSchema = z.object({
  noteId: z.string().min(1),
  personId: z.string().min(1).optional(),
  kind: manualNoteKindSchema.optional(),
  immutableText: z.string().trim().min(1).max(4000),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  structuredFields: z.record(z.string(), z.string()).optional(),
  expectedContextRevision: z.number().int().min(0).optional(),
  expectedRevision: z.number().int().min(1).optional()
});
export type UpdateManualNoteInput = z.infer<typeof updateManualNoteInputSchema>;

/** 删除本人补充（ManualNote）输入与回执契约 */
export const deleteManualNoteObjectInputSchema = z.object({
  noteId: z.string().min(1),
  personId: z.string().min(1).optional(),
  expectedContextRevision: z.number().int().min(0).optional()
});
export const deleteManualNoteInputSchema = z.union([
  z.string().min(1),
  deleteManualNoteObjectInputSchema
]);
export type DeleteManualNoteInput = z.infer<typeof deleteManualNoteInputSchema>;

export const deleteManualNoteReceiptSchema = z.object({
  noteId: z.string().min(1),
  personId: z.string().min(1),
  clinicalContextRevision: z.number().int().min(0),
  deletedAt: z.string().min(1)
});
export type DeleteManualNoteReceipt = z.infer<typeof deleteManualNoteReceiptSchema>;

/** 脱敏排障诊断包扩展结构 */
export const failedJobErrorCodeCountSchema = z.object({
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
  count: z.number().int().min(1)
});
export type FailedJobErrorCodeCount = z.infer<typeof failedJobErrorCodeCountSchema>;

export const sanitizedLifecycleEventSchema = z.object({
  at: z.string().nullable(),
  event: z.string().min(1).max(80),
  status: z.string().max(60).nullable(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/).nullable()
});
export type SanitizedLifecycleEvent = z.infer<typeof sanitizedLifecycleEventSchema>;

export const extendedDiagnosticFieldsSchema = z.object({
  appVersion: z.string().min(1),
  platform: z.string().min(1),
  arch: z.string().min(1),
  electronVersion: z.string().nullable(),
  schemaVersion: z.number().int().min(0),
  recentFailedErrorCodes: z.array(failedJobErrorCodeCountSchema),
  recentLifecycleEvents: z.array(sanitizedLifecycleEventSchema).max(30)
});
export type ExtendedDiagnosticFields = z.infer<typeof extendedDiagnosticFieldsSchema>;
