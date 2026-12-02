import { z } from 'zod';

export const bodySystemIdSchema = z.enum([
  'cardiovascular',
  'endocrine_metabolic',
  'hepatobiliary',
  'renal_urinary',
  'digestive',
  'respiratory',
  'hematology_immune',
  'musculoskeletal',
  'neurological',
  'sensory_oral',
  'reproductive',
  'dermatological'
]);

export type BodySystemId = z.infer<typeof bodySystemIdSchema>;

export * from './ai-providers-catalog.js';
export * from './v4-ipc.js';
export * from './unit-conversions.js';

const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(?:api[_-]?key|key|token|secret|password|passwd|pwd|auth|bearer|jwt|credential|private[_-]?key|signature|session[_-]?(?:id|token))$|(?:api[_-]?key|access[_-]?token|client[_-]?secret|auth[_-]?token|refresh[_-]?token|id[_-]?token|secret[_-]?key|x-api-key)/i;

/** 检测接口 URL 是否内嵌了 userinfo（账号/密码）或疑似密钥查询参数，防止明文凭据进入配置或缓存键 */
export function hasUrlEmbeddedCredential(input: URL | string): boolean {
  let parsed: URL;
  if (typeof input === 'string') {
    try {
      parsed = new URL(input.trim());
    } catch {
      return false;
    }
  } else {
    parsed = input;
  }
  if (parsed.username || parsed.password) {
    return true;
  }
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key.trim())) {
      return true;
    }
  }
  return false;
}

/** 剥除历史配置 URL 中可能残留的 userinfo 与敏感查询参数后再回显给渲染层 */
export function sanitizeEndpointUrlForDisplay(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key.trim())) {
        parsed.searchParams.delete(key);
      }
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (parsed.protocol === 'cli:') {
      const cliHost = parsed.host || parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
      const cliPath = parsed.host ? cleanPath : '';
      return `cli://${cliHost}${cliPath}${parsed.search || ''}`;
    }
    return `${parsed.origin}${cleanPath}${parsed.search || ''}`;
  } catch {
    return trimmed;
  }
}
