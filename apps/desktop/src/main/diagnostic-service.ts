import { existsSync, readFileSync } from 'node:fs';
import type { DashboardSnapshot, DiagnosticBundle } from '@contracts';
import { diagnosticBundleSchema } from '@contracts';
import {
  WORKSPACE_SCHEMA_VERSION,
  extendedDiagnosticFieldsSchema,
  type ExtendedDiagnosticFields,
  type FailedJobErrorCodeCount,
  type SanitizedLifecycleEvent,
  type WorkspaceStore
} from '@storage';

export type ExtendedDiagnosticBundle = DiagnosticBundle & ExtendedDiagnosticFields;

const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T[0-9:.+-Z]{3,32}$/u;
const SAFE_EVENT_NAME_RE = /^[a-zA-Z0-9_.:-]{1,80}$/u;
const SAFE_STATUS_ENUM_RE = /^[a-zA-Z0-9_.:-]{1,60}$/u;
const SAFE_UPPER_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/u;

function counts(values: string[], key: 'status' | 'stage'): Array<Record<'count' | typeof key, string | number>> {
  const grouped = new Map<string, number>();
  for (const value of values) grouped.set(value, (grouped.get(value) ?? 0) + 1);
  return [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([value, count]) => ({ [key]: value, count })) as Array<Record<'count' | typeof key, string | number>>;
}

function extractSafeErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const head = raw.trim().split(':')[0]?.trim() ?? '';
  return SAFE_UPPER_ERROR_CODE_RE.test(head) ? head : null;
}

/**
 * 解析并脱敏 health-runtime-lifecycle.jsonl 最近 N 条状态事件。
 * 采用严格白名单枚举过滤：任何自由文本、路径、姓名、账号标签或报告内容一律丢弃。
 */
export function sanitizeLifecycleLogTail(rawContent: string, maxEntries = 30): SanitizedLifecycleEvent[] {
  const limit = Math.min(Math.max(Math.trunc(maxEntries), 0), 30);
  if (!rawContent || limit === 0) return [];
  const lines = rawContent.split(/\r?\n/u);
  const collected: SanitizedLifecycleEvent[] = [];

  for (let index = lines.length - 1; index >= 0 && collected.length < limit; index -= 1) {
    const line = lines[index]?.trim();
    if (!line || !line.startsWith('{')) continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      parsed = value as Record<string, unknown>;
    } catch {
      continue;
    }

    const rawTimestamp = parsed.at ?? parsed.timestamp ?? parsed.createdAt ?? parsed.ts;
    const at = typeof rawTimestamp === 'string' && SAFE_ISO_TIMESTAMP_RE.test(rawTimestamp.trim())
      ? rawTimestamp.trim()
      : null;

    const rawEvent = parsed.event ?? parsed.type ?? parsed.kind ?? parsed.action;
    const event = typeof rawEvent === 'string' && SAFE_EVENT_NAME_RE.test(rawEvent.trim())
      ? rawEvent.trim()
      : 'lifecycle_event';

    const rawStatus = parsed.status ?? parsed.state ?? parsed.phase;
    const status = typeof rawStatus === 'string' && SAFE_STATUS_ENUM_RE.test(rawStatus.trim())
      ? rawStatus.trim()
      : null;

    const errorCode = extractSafeErrorCode(parsed.errorCode ?? parsed.code);

    collected.push({
      at,
      event,
      status,
      errorCode
    });
  }

  return collected.reverse();
}

function readTailFromFile(filePath: string, maxBytes = 128 * 1024): string {
  try {
    if (!existsSync(filePath)) return '';
    const content = readFileSync(filePath, 'utf8');
    return content.length > maxBytes ? content.slice(-maxBytes) : content;
  } catch {
    return '';
  }
}

export function buildDiagnosticBundle(input: {
  snapshot: DashboardSnapshot;
  applicationVersion: string;
  platform: string;
  arch: string;
  electronVersion?: string | null;
  schemaVersion?: number;
  store?: Pick<WorkspaceStore, 'listRecentFailedJobErrorCodes'> | null;
  recentFailedErrorCodes?: FailedJobErrorCodeCount[];
  lifecycleLogPath?: string | null;
  lifecycleLogContent?: string | null;
  now?: Date;
}): ExtendedDiagnosticBundle {
  const { snapshot } = input;
  const base = diagnosticBundleSchema.parse({
    formatVersion: 1,
    generatedAt: (input.now ?? new Date()).toISOString(),
    application: {
      version: input.applicationVersion,
      platform: input.platform,
      arch: input.arch,
      runtimeVersion: snapshot.account.runtimeVersion,
      runtimeStatus: snapshot.account.status
    },
    workspace: {
      mode: snapshot.workspaceMode,
      personCount: snapshot.persons.length,
      documentCount: snapshot.inbox.length,
      pendingInboxCount: snapshot.pendingInboxCount,
      actionCount: snapshot.actions.length,
      openReviewCount: snapshot.openReviewCount,
      queuePaused: snapshot.queuePaused,
      scheduleEnabled: snapshot.scheduleEnabled
    },
    taskSummary: {
      total: snapshot.jobs.length,
      statuses: counts(snapshot.jobs.map((job) => job.status), 'status'),
      stages: counts(snapshot.jobs.map((job) => job.stage), 'stage')
    },
    privacy: {
      telemetryEnabled: false,
      containsHealthContent: false,
      containsFileNames: false,
      containsPaths: false,
      containsCredentials: false
    }
  });

  const errorCodes = input.recentFailedErrorCodes
    ?? (input.store ? input.store.listRecentFailedJobErrorCodes(50) : []);

  const rawLifecycle = input.lifecycleLogContent !== undefined && input.lifecycleLogContent !== null
    ? input.lifecycleLogContent
    : input.lifecycleLogPath
      ? readTailFromFile(input.lifecycleLogPath)
      : '';

  const extended = extendedDiagnosticFieldsSchema.parse({
    appVersion: input.applicationVersion,
    platform: input.platform,
    arch: input.arch,
    electronVersion: input.electronVersion !== undefined
      ? input.electronVersion
      : (process.versions.electron ?? null),
    schemaVersion: input.schemaVersion ?? WORKSPACE_SCHEMA_VERSION,
    recentFailedErrorCodes: errorCodes,
    recentLifecycleEvents: sanitizeLifecycleLogTail(rawLifecycle, 30)
  });

  return {
    ...base,
    ...extended
  };
}

export function renderDiagnosticBundle(bundle: DiagnosticBundle | ExtendedDiagnosticBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}
