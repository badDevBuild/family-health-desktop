import { mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupOwnedTemporaryEntries } from './cleanup-service.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('本应用临时资料清理', () => {
  it('只删除达到期限的本应用目录，不触碰相邻目录或近期任务', async () => {
    const root = await mkdtemp(join(tmpdir(), 'family-health-cleanup-test-'));
    roots.push(root);
    const oldOwned = join(root, 'family-health-preview-old');
    const recentOwned = join(root, 'family-health-pdf-recent');
    const external = join(root, 'unrelated-canary');
    await Promise.all([mkdir(oldOwned), mkdir(recentOwned), mkdir(external)]);
    await utimes(oldOwned, new Date('2026-08-01T00:00:00Z'), new Date('2026-08-01T00:00:00Z'));
    const removed = await cleanupOwnedTemporaryEntries({
      temporaryRoot: root,
      olderThan: new Date('2026-09-11T00:00:00Z')
    });
    expect(removed).toBe(1);
    await expect(stat(oldOwned)).rejects.toThrow();
    await expect(stat(recentOwned)).resolves.toBeDefined();
    await expect(stat(external)).resolves.toBeDefined();
  });

  it('清理过期的高清页图、文档转换及空闲 runtime-work/agy-turn-* 临时目录，保留近期活跃目录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'family-health-cleanup-extended-'));
    roots.push(root);
    const tempDir = join(root, 'tmp');
    const workspaceDir = join(root, 'workspace');
    const runtimeWorkDir = join(workspaceDir, 'runtime-work');
    await Promise.all([mkdir(tempDir, { recursive: true }), mkdir(runtimeWorkDir, { recursive: true })]);

    const oldDirectOriginal = join(tempDir, 'family-health-direct-original-expired');
    const oldDocConvert = join(tempDir, 'family-health-doc-convert-expired');
    const recentDirectOriginal = join(tempDir, 'family-health-direct-original-active');
    const oldAgyTurn = join(runtimeWorkDir, 'agy-turn-expired-001');
    const recentAgyTurn = join(runtimeWorkDir, 'agy-turn-active-002');
    const keepOtherRuntimeDir = join(runtimeWorkDir, 'codex-home');

    await Promise.all([
      mkdir(oldDirectOriginal),
      mkdir(oldDocConvert),
      mkdir(recentDirectOriginal),
      mkdir(oldAgyTurn),
      mkdir(recentAgyTurn),
      mkdir(keepOtherRuntimeDir)
    ]);

    const expiredDate = new Date('2026-08-01T00:00:00Z');
    await Promise.all([
      utimes(oldDirectOriginal, expiredDate, expiredDate),
      utimes(oldDocConvert, expiredDate, expiredDate),
      utimes(oldAgyTurn, expiredDate, expiredDate),
      utimes(keepOtherRuntimeDir, expiredDate, expiredDate)
    ]);

    const removed = await cleanupOwnedTemporaryEntries({
      temporaryRoot: tempDir,
      workspaceRoot: workspaceDir,
      olderThan: new Date('2026-09-11T00:00:00Z')
    });

    expect(removed).toBe(3);
    await expect(stat(oldDirectOriginal)).rejects.toThrow();
    await expect(stat(oldDocConvert)).rejects.toThrow();
    await expect(stat(oldAgyTurn)).rejects.toThrow();
    await expect(stat(recentDirectOriginal)).resolves.toBeDefined();
    await expect(stat(recentAgyTurn)).resolves.toBeDefined();
    await expect(stat(keepOtherRuntimeDir)).resolves.toBeDefined();
  });
});
