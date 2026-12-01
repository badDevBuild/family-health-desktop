import { stableHash } from '@core';
import { z } from 'zod';
import { isAssessmentContextLimit } from './member-evidence-transport.js';
import { DEVICE_SLEEP_BEFORE_SEND } from './ai-runtime-policy.js';

const structuredFailureCodeSchema = z.enum(['CODEX_STRUCTURED_OUTPUT_INVALID', 'CODEX_STRUCTURED_OUTPUT_MISSING',
  'CODEX_OUTPUT_LIMIT_EXCEEDED', 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID']);
const checkpointFailureCodeSchema = z.union([structuredFailureCodeSchema, z.literal('CODEX_CONTEXT_WINDOW_EXCEEDED')]);
export function terminalStructuredFailureCode(error: unknown): z.infer<typeof structuredFailureCodeSchema> | undefined {
  const result = structuredFailureCodeSchema.safeParse(error instanceof Error ? error.message : undefined);
  return result.success ? result.data : undefined;
}
const checkpointSchema = z.object({
  version: z.literal(1), signature: z.string(), attempts: z.number().int().min(0).max(3),
  phase: z.enum(['ready', 'in_flight', 'transport_unknown', 'response_saved', 'structured_output_failed']),
  failureCode: checkpointFailureCodeSchema.optional(),
  responseHash: z.string().nullable(),
  response: z.object({ threadId: z.string().min(1), turnId: z.string().min(1), output: z.unknown() }).nullable()
}).refine(checkpoint => checkpoint.phase === 'ready' ? checkpoint.attempts === 0 : checkpoint.attempts > 0);
type TurnResponse = { threadId: string; turnId: string; output: unknown };

/** 持久化完整请求的传输预算和回包；恢复时仍由原流水线重新做契约、来源及依赖校验。 */
export async function runCheckpointedAssessmentTurn(input: {
  signature: string;
  read: () => unknown;
  save: (state: z.infer<typeof checkpointSchema>) => void;
  assertActive: () => void;
  run: () => Promise<TurnResponse>;
  beforeFirstSend?: () => void;
  resumeOnly?: boolean;
  preserveStructuredFailure?: boolean;
  preserveOutputLimit?: boolean;
  preserveDraftFormatFailure?: boolean;
  preserveContextLimit?: boolean;
}): Promise<TurnResponse> {
  input.assertActive();
  const raw = input.read();
  const parsed = raw === null || raw === undefined ? null : checkpointSchema.safeParse(raw);
  if (parsed && (!parsed.success || parsed.data.signature !== input.signature)) {
    throw new Error('ASSESSMENT_CHECKPOINT_INVALID');
  }
  const prior = parsed?.success ? parsed.data : null;
  if (prior?.phase === 'response_saved') {
    // schema 仅验证必需结构；其投影会删除 metrics 等运行时字段并重排键。
    // 摘要必须核对原始持久回包，才能既复用完整结果，也继续拒绝任何内容篡改。
    const response = (raw as z.infer<typeof checkpointSchema>).response;
    if (!response || !Object.hasOwn(response, 'output') || prior.responseHash !== stableHash(response)) {
      throw new Error('ASSESSMENT_CHECKPOINT_INVALID');
    }
    input.assertActive();
    return response;
  }
  if (prior?.phase === 'structured_output_failed') {
    if (!prior.failureCode || prior.response || prior.responseHash) throw new Error('ASSESSMENT_CHECKPOINT_INVALID');
    throw new Error(prior.failureCode);
  }
  if (input.resumeOnly) {
    // 只查询旧请求不消耗发送次数，也不覆盖失败断点；有完整回包才保存。
    const result = await input.run();
    input.assertActive();
    if (!result.threadId || !result.turnId || !Object.hasOwn(result, 'output')) throw new Error('ASSESSMENT_TURN_RECEIPT_INVALID');
    input.save({ version: 1, signature: input.signature, attempts: Math.max(1, prior?.attempts ?? 1),
      phase: 'response_saved', response: result, responseHash: stableHash(result) });
    return result;
  }
  if (!prior || prior.phase === 'ready') input.beforeFirstSend?.();
  // 进程在发送后退出时，旧 in_flight 属于终态未知，仍消耗一次传输预算。
  if ((prior?.attempts ?? 0) >= 3) throw new Error('ASSESSMENT_STAGE_TRANSPORT_RETRY_EXHAUSTED');
  const active: z.infer<typeof checkpointSchema> = { version: 1, signature: input.signature,
    attempts: (prior?.attempts ?? 0) + 1, phase: 'in_flight', response: null, responseHash: null };
  input.save(active);
  input.assertActive();
  let result: TurnResponse;
  try {
    result = await input.run();
  } catch (error) {
    // 撤权/关闭后的迟到回调不再写缓存；原取消异常由执行门禁给出。
    input.assertActive();
    if (error instanceof Error && error.message === DEVICE_SLEEP_BEFORE_SEND) {
      input.save(prior ?? { ...active, attempts: 0, phase: 'ready' });
      throw error;
    }
    const terminalCode = terminalStructuredFailureCode(error);
    let failureCode: z.infer<typeof checkpointFailureCodeSchema> | undefined = input.preserveStructuredFailure
      || (input.preserveOutputLimit && terminalCode === 'CODEX_OUTPUT_LIMIT_EXCEEDED')
      || (input.preserveDraftFormatFailure && terminalCode === 'CODEX_ASSESSMENT_DRAFT_FORMAT_INVALID')
      ? terminalCode : undefined;
    if (input.preserveContextLimit && isAssessmentContextLimit(error)) failureCode = 'CODEX_CONTEXT_WINDOW_EXCEEDED';
    input.save(failureCode ? { ...active, phase: 'structured_output_failed', failureCode }
      : { ...active, phase: 'transport_unknown' });
    throw error;
  }
  input.assertActive();
  if (!result.threadId || !result.turnId || !Object.hasOwn(result, 'output')) throw new Error('ASSESSMENT_TURN_RECEIPT_INVALID');
  // 先存实际回包再解码或应用。后段失败重进本步骤只重校验，不再请求一次 P02/P04。
  input.save({ ...active, phase: 'response_saved', response: result, responseHash: stableHash(result) });
  return result;
}
