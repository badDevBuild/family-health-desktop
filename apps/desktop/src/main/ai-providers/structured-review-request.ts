import type { AiApiProvider } from '../../../../../packages/contracts/src/ai-connection.js';
import { bindRecordedResultFieldReviewApiRequest } from '../assessment-recorded-result-review.js';
import { bindFocusedReviewApiRequest } from '../assessment-review-edits.js';
import { bindDirectOriginalApiRequest } from '../direct-original-wire.js';
import { toCodexOutputSchema } from '../structured-output-schema.js';

type JsonSchema = Record<string, unknown>;
type ReviewInput = { prompt: string; outputSchema: JsonSchema };
type ApiRequest = ReturnType<typeof bindDirectOriginalApiRequest> & {
  reviewResponseSchema?: JsonSchema;
};

function record(value: unknown): JsonSchema | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonSchema : undefined;
}

function adaptReviewResponseSchema(schema: JsonSchema, provider: 'gemini' | 'openai'): JsonSchema | undefined {
  if (schema.type !== 'object' || schema.$defs !== undefined) return undefined;
  const definitions = record(schema.definitions) ?? {};
  let supported = true;
  function visit(node: JsonSchema): JsonSchema {
    if (node.$ref !== undefined) {
      const name = typeof node.$ref === 'string' ? /^#\/definitions\/([\w-]+)$/u.exec(node.$ref)?.[1] : undefined;
      if (!name || !Object.hasOwn(definitions, name) || Object.keys(node).length !== 1) supported = false;
      return { $ref: `#/$defs/${name}` };
    }
    const { $schema: _dialect, definitions: _definitions, const: literal, ...rest } = node;
    if (Object.hasOwn(node, 'const')) {
      // Gemini 的原生约束用单值枚举表达判别值，真正的 null 用 JSON Schema 类型表达。
      if (literal === null && node.type === 'null') {
        return rest;
      }
      if ((typeof literal !== 'string' && typeof literal !== 'number') || node.enum !== undefined) supported = false;
      rest.enum = [literal];
    }
    if (node.type === 'object' && (node.additionalProperties !== false || !record(node.properties))) supported = false;
    // 摘要补核允许只填部分字段。OpenAI strict 会将全部字段变成必填；此类请求沿用原编辑协议。
    if (provider === 'openai' && node.minProperties !== undefined) supported = false;
    if (node.properties !== undefined) rest.properties = visitProperties(record(node.properties) ?? {});
    if (node.items !== undefined) rest.items = visit(record(node.items) ?? {});
    for (const union of ['anyOf', 'oneOf'] as const) {
      const branches = node[union];
      if (Array.isArray(branches)) rest[union] = branches.map(branch => visit(record(branch) ?? {}));
    }
    return rest;
  }
  function visitProperties(properties: JsonSchema): JsonSchema {
    return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, visit(record(value) ?? {})]));
  }
  const projected = visit(schema);
  if (Object.keys(definitions).length) projected.$defs = visitProperties(definitions);
  if (!supported) return undefined;
  return provider === 'openai' ? toCodexOutputSchema(projected) : projected;
}

function prepareReviewRequest(provider: AiApiProvider, input: ReviewInput): ApiRequest | undefined {
  if (provider === 'anthropic') return undefined;
  const request = bindRecordedResultFieldReviewApiRequest(input.prompt, input.outputSchema)
    ?? bindFocusedReviewApiRequest(input.prompt, input.outputSchema)
    ?? bindDirectOriginalApiRequest(input.prompt, input.outputSchema, undefined, true);
  if (!request.useNativeOutputSchema) return undefined;
  if (provider === 'openai_compatible') return request;
  const reviewResponseSchema = adaptReviewResponseSchema(request.outputSchema, provider);
  return reviewResponseSchema && { ...request, reviewResponseSchema };
}

export function prepareDirectApiRequest(provider: AiApiProvider, input: ReviewInput & { originalReadingDocumentId?: string }): ApiRequest {
  return prepareReviewRequest(provider, input)
    ?? bindDirectOriginalApiRequest(input.prompt, input.outputSchema, input.originalReadingDocumentId);
}

export function estimateDirectApiReviewInputBytes(provider: AiApiProvider, input: ReviewInput): number | undefined {
  const request = prepareReviewRequest(provider, input);
  if (!request) return undefined;
  const schemaBytes = Buffer.byteLength(JSON.stringify(request.outputSchema), 'utf8');
  const nativeSchemaBytes = request.reviewResponseSchema
    ? Buffer.byteLength(JSON.stringify(request.reviewResponseSchema), 'utf8') : 0;
  // 原生约束或 JSON 模式的格式说明只发一份，规划时取其中较大者。
  return Buffer.byteLength(request.prompt, 'utf8') + Math.max(schemaBytes, nativeSchemaBytes);
}
