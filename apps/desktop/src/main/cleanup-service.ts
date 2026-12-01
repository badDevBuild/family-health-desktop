import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pruneOrphanVaultFiles, type PruneOrphanVaultResult } from '@storage';

export const OWNED_TEMPORARY_PREFIXES = [
  'family-health-preview-',
  'family-health-export-',
  'family-health-image-',
  'family-health-pdf-',
  'family-health-backup-',
  'family-health-restore-',
  'family-health-direct-original-',
  'family-health-doc-convert-'
] as const;

const IDLE_RUNTIME_WORK_PREFIXES = [
  'agy-turn-'
] as const;

async function removeExpiredPrefixedDirectories(
  root: string,
  prefixes: readonly string[],
  olderThanMs: number
): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
    const targetPath = join(root, entry.name);
    const details = await stat(targetPath).catch(() => null);
    if (!details || details.mtimeMs >= olderThanMs) continue;
    await rm(targetPath, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

export async function cleanupIdleRuntimeTurnDirectories(input: {
  runtimeWorkRoot: string;
  olderThan: Date;
}): Promise<number> {
  return removeExpiredPrefixedDirectories(
    input.runtimeWorkRoot,
    IDLE_RUNTIME_WORK_PREFIXES,
    input.olderThan.getTime()
  );
}

export async function cleanupOwnedTemporaryEntries(input: {
  temporaryRoot: string;
  olderThan: Date;
  runtimeWorkRoot?: string;
  workspaceRoot?: string;
  recoveryPointsRoot?: string;
}): Promise<number> {
  const olderThanMs = input.olderThan.getTime();
  let removed = await removeExpiredPrefixedDirectories(
    input.temporaryRoot,
    OWNED_TEMPORARY_PREFIXES,
    olderThanMs
  );

  const effectiveRuntimeWorkRoot = input.runtimeWorkRoot
    ?? (input.workspaceRoot ? join(input.workspaceRoot, 'runtime-work') : null);
  if (effectiveRuntimeWorkRoot) {
    removed += await removeExpiredPrefixedDirectories(
      effectiveRuntimeWorkRoot,
      IDLE_RUNTIME_WORK_PREFIXES,
      olderThanMs
    );
  }

  if (input.workspaceRoot) {
    const recoveryDir = input.recoveryPointsRoot ?? join(input.workspaceRoot, 'recovery-points');
    const gcResult: PruneOrphanVaultResult = await pruneOrphanVaultFiles(input.workspaceRoot, recoveryDir);
    removed += gcResult.removedCount;
  }

  return removed;
}

export { pruneOrphanVaultFiles, type PruneOrphanVaultResult };
