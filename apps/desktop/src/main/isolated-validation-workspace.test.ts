import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { PersonalWorkspaceService } from './workspace-service.js';
import { prepareIsolatedValidationWorkspace } from './isolated-validation-workspace.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-isolated-validation-')); roots.push(root);
  const source = new PersonalWorkspaceService(join(root, 'source'), '合成正式库', () => new Date('2026-01-01T00:00:00.000Z'));
  const person = source.store.createPerson({ displayName: '合成成员', relation: '本人', birthYear: 1980, genderContext: '合成背景' });
  source.store.confirmPersonNameAlias({ personId: person.id, reportedName: '合成别名' });
  source.createManualNote({ personId: person.id, kind: 'goal', immutableText: '合成目标，保留原日期。', effectiveDate: '2025-12-30',
    structuredFields: {}, expectedContextRevision: 0 });
  await source.importFiles([{ path: 'synthetic.txt', bytes: Buffer.from('合成资料，仅验证原件导入。') }], person.id);
  const document = source.store.listImportedDocuments()[0]!;
  const original = source.store.getDocumentOriginalSource(document.id);
  const input = { sourceSnapshot: source.store.databasePath, originalsRoot: source.store.vaultDirectory,
    destination: join(root, 'validation'), workspaceName: '合成隔离验证' };
  source.close();
  return { root, person, document, original, input };
}
describe('隔离全流程的输入准备', () => {
  it('完整复制原件和有日期的用户背景，使用新ID且没有旧结果或模型请求，正式库逐字不变', async () => {
    const f = await fixture();
    const before = readFileSync(f.input.sourceSnapshot);
    const receipt = await prepareIsolatedValidationWorkspace(f.input);
    expect(receipt).toMatchObject({ documentCount: 1, memberCount: 1, noteCount: 1, aliasCount: 1, modelRequestsStarted: false });
    expect(receipt.memberIds[f.person.id]).not.toBe(f.person.id);
    expect(readFileSync(f.input.sourceSnapshot)).toEqual(before);
    const db = new Database(join(receipt.destination, 'health.db'), { readonly: true });
    try {
      for (const table of ['observations', 'observation_revisions', 'jobs', 'ai_transmissions', 'member_assessment_snapshots_v3']) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
      expect(db.prepare('SELECT recorded_at,effective_date,immutable_text FROM user_notes').get()).toEqual({
        recorded_at: '2026-01-01T00:00:00.000Z', effective_date: '2025-12-30', immutable_text: '合成目标，保留原日期。' });
      const copied = db.prepare('SELECT vault_relative_path,sha256 FROM source_objects').get() as { vault_relative_path: string; sha256: string };
      expect(createHash('sha256').update(readFileSync(join(receipt.destination, 'vault', copied.vault_relative_path))).digest('hex')).toBe(f.original.sha256);
      expect(copied.sha256).toBe(f.original.sha256);
    } finally { db.close(); }
    await expect(prepareIsolatedValidationWorkspace(f.input)).rejects.toThrow('ISOLATED_VALIDATION_DESTINATION_NOT_NEW');
  });
  it('原件哈希变化时不建立验证库，不用新的字节冒充原报告', async () => {
    const f = await fixture(); writeFileSync(f.original.sourcePath, '不同字节');
    await expect(prepareIsolatedValidationWorkspace(f.input)).rejects.toThrow('ISOLATED_VALIDATION_ORIGINAL_HASH_MISMATCH');
    expect(existsSync(f.input.destination)).toBe(false);
  });
  it('经路径或符号链接指向正式库的目标被拒绝', async () => {
    const f = await fixture(); symlinkSync(join(f.root, 'source'), join(f.root, 'alias'));
    for (const destination of [join(f.root, 'source', 'new'), join(f.root, 'alias', 'new'), f.root]) {
      await expect(prepareIsolatedValidationWorkspace({ ...f.input, destination })).rejects.toThrow('ISOLATED_VALIDATION_DESTINATION_NOT_NEW');
    }
  });
});
