import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceStore, pruneOrphanVaultFiles } from './index.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'family-health-storage-upgrades-'));
  roots.push(root);
  const store = new WorkspaceStore({
    rootDirectory: root,
    now: () => new Date('2026-10-20T08:00:00.000Z')
  });
  return { root, store };
}

describe('存储层加固与生命周期升级', () => {
  it('在非 Windows 下将 health.db 及 WAL/SHM 文件权限锁紧为 0o600', () => {
    const { root, store } = createTempWorkspace();
    store.createPerson({ displayName: '合成成员甲', relation: '本人' });
    if (process.platform !== 'win32') {
      expect(statSync(store.databasePath).mode & 0o777).toBe(0o600);
      for (const suffix of ['-wal', '-shm']) {
        const walPath = `${store.databasePath}${suffix}`;
        if (existsSync(walPath)) {
          expect(statSync(walPath).mode & 0o777).toBe(0o600);
        }
      }
    }
    store.close();

    if (process.platform !== 'win32') {
      chmodSync(join(root, 'health.db'), 0o644);
      const reopened = new WorkspaceStore({ rootDirectory: root });
      expect(statSync(reopened.databasePath).mode & 0o777).toBe(0o600);
      reopened.close();
    }
  });

  it('支持创建与更新成员生理性别背景及报告姓名别名，并在性别变化时递增临床背景版本', () => {
    const { store } = createTempWorkspace();
    const created = store.createPerson({
      displayName: '合成母亲',
      relation: '母亲',
      birthYear: 1962,
      genderContext: 'female',
      reportedNameAliases: ['王某兰', '王兰']
    });
    expect(created.genderContext).toBe('female');
    expect(store.listConfirmedPersonNameAliases(created.id))
      .toEqual(expect.arrayContaining(['王某兰', '王兰']));
    expect(store.getClinicalContextRevision(created.id)).toBe(0);

    const updatedSameGender = store.updatePersonDisplay({
      personId: created.id,
      displayName: '合成母亲（更新）',
      relation: '母亲',
      birthYear: 1962,
      genderContext: 'female',
      reportedNameAliases: ['王兰', '王小兰'],
      expectedDisplayRevision: created.displayRevision
    });
    expect(updatedSameGender.genderContext).toBe('female');
    expect(store.getClinicalContextRevision(created.id)).toBe(0);
    expect(store.listConfirmedPersonNameAliases(created.id).sort())
      .toEqual(['王兰', '王小兰'].sort());

    const updatedChangedGender = store.updatePersonDisplay({
      personId: created.id,
      displayName: '合成母亲（更新）',
      relation: '母亲',
      birthYear: 1962,
      genderContext: 'unknown',
      expectedDisplayRevision: updatedSameGender.displayRevision
    });
    expect(updatedChangedGender.genderContext).toBe('unknown');
    expect(store.getClinicalContextRevision(created.id)).toBe(1);

    // 兼容 <= 120 字符自由短背景文本、空串归一 null，超长拒绝
    const freeTextPerson = store.createPerson({
      displayName: '合成短背景成员',
      relation: '本人',
      genderContext: '  合成背景  '
    });
    expect(freeTextPerson.genderContext).toBe('合成背景');
    const blankGenderPerson = store.createPerson({
      displayName: '合成空串成员',
      relation: '本人',
      genderContext: '   '
    });
    expect(blankGenderPerson.genderContext).toBeNull();
    expect(() =>
      store.createPerson({
        displayName: '超长成员',
        relation: '本人',
        genderContext: '背'.repeat(121)
      })
    ).toThrow('GENDER_CONTEXT_INVALID');
    store.close();
  });

  it('支持手动补充记录的修改与删除，递增临床背景版本且审计摘要零隐私', () => {
    const { store } = createTempWorkspace();
    const person = store.createPerson({ displayName: '合成父亲', relation: '父亲' });
    const secretText = '合成私密慢病备注_不应出现在审计日志_9912';
    const note = store.createManualNote({
      personId: person.id,
      kind: 'history',
      immutableText: secretText,
      effectiveDate: '2026-05-01',
      structuredFields: { title: '既往血压记录' },
      expectedContextRevision: 0
    });
    const revAfterCreate = store.getClinicalContextRevision(person.id);
    expect(revAfterCreate).toBe(1);

    const updatedText = '合成修改后服药备注_同样不进审计_8848';
    const updated = store.updateManualNote({
      noteId: note.id,
      personId: person.id,
      kind: 'medication',
      immutableText: updatedText,
      effectiveDate: '2026-06-15',
      structuredFields: { title: '日常记录更新' },
      expectedContextRevision: 1
    });
    expect(updated).toMatchObject({
      id: note.id,
      kind: 'medication',
      immutableText: updatedText,
      effectiveDate: '2026-06-15',
      structuredFields: { title: '日常记录更新' }
    });
    expect(store.getClinicalContextRevision(person.id)).toBe(2);

    const receipt = store.deleteManualNote({
      noteId: note.id,
      personId: person.id,
      expectedContextRevision: 2
    });
    expect(receipt).toMatchObject({
      noteId: note.id,
      personId: person.id,
      clinicalContextRevision: 3
    });
    expect(store.listManualNotes(person.id)).toEqual([]);

    const auditDb = new Database(store.databasePath, { readonly: true });
    const auditSummaries = (auditDb.prepare('SELECT summary FROM audit_events').all() as Array<{ summary: string }>)
      .map((event) => event.summary)
      .join('\n');
    auditDb.close();
    expect(auditSummaries).not.toContain(secretText);
    expect(auditSummaries).not.toContain(updatedText);
    expect(auditSummaries).not.toContain('日常记录更新');
    store.close();
  });

  it('删除单份报告时保留已排期/已采纳/已完成复查事项，仅清理未排期的纯系统建议草稿', () => {
    const { store } = createTempWorkspace();
    const person = store.createPerson({ displayName: '合成长辈', relation: '母亲' });
    const source = store.putSourceObject({
      bytes: Buffer.from('合成单份体检报告文本'),
      displayName: '体检.txt',
      mediaType: 'text/plain'
    });
    const doc = store.registerImportedDocument({ sourceObjectId: source.id, personId: person.id });

    const db = new Database(store.databasePath);
    const insertAction = db.prepare(`
      INSERT INTO action_items (
        id, person_id, origin, source_ref, status, title, detail,
        due_date, due_text, user_schedule_text, user_revision, updated_at
      ) VALUES (?, ?, 'ai_proposed', ?, ?, ?, '合成复查说明', ?, '3个月后', NULL, 1, '2026-10-20T08:00:00.000Z')
    `);
    insertAction.run('act-planned', person.id, 'assessment-v3:snap1:a1', 'planned', '已采纳颈动脉超声复查', null);
    insertAction.run('act-completed', person.id, 'member_assessment_v3:snap1:a2', 'completed', '已完成血脂复查', null);
    insertAction.run('act-scheduled-suggested', person.id, 'assessment-v3:snap1:a3', 'suggested', '已手设日期的建议项', '2026-12-01');
    insertAction.run('act-draft-suggested', person.id, 'assessment-v3:snap1:a4', 'suggested', '纯系统未采纳草稿', null);
    insertAction.run('act-draft-legacy', person.id, 'member_assessment_v3:snap1:a5', 'suggested', '旧前缀未采纳草稿', null);
    db.close();

    store.deleteDocument({ documentId: doc.documentId, retainedByRecoveryPoint: false });

    const remainingIds = store.listActionItems(person.id).map((item) => item.id);
    expect(remainingIds).toEqual(expect.arrayContaining([
      'act-planned',
      'act-completed',
      'act-scheduled-suggested'
    ]));
    expect(remainingIds).not.toContain('act-draft-suggested');
    expect(remainingIds).not.toContain('act-draft-legacy');
    store.close();
  });

  it('跨日恢复点引用保护与 pruneOrphanVaultFiles 仅回收在主库和全部恢复点均无引用的孤儿原件', async () => {
    const { root, store } = createTempWorkspace();
    const recoveryDir = join(root, 'recovery-points');
    mkdirSync(recoveryDir, { recursive: true });

    const person = store.createPerson({ displayName: '合成成员乙', relation: '本人' });
    const docSource1 = store.putSourceObject({
      bytes: Buffer.from('第一份跨日保留再淘汰的旧版文档字节'),
      displayName: '报告1.doc',
      mediaType: 'application/msword'
    });
    const doc1 = store.registerImportedDocument({ sourceObjectId: docSource1.id, personId: person.id });
    const convSource1 = store.putSourceObject({
      bytes: Buffer.from('%PDF-1.4 转换后的PDF字节'),
      displayName: '转换1.pdf',
      mediaType: 'application/pdf'
    });
    store.registerDocumentConversion({
      documentId: doc1.documentId,
      convertedSourceObjectId: convSource1.id,
      converterId: 'libreoffice',
      converterVersion: '24.2',
      executableSha256: 'a'.repeat(64),
      warnings: []
    });

    const docSource2 = store.putSourceObject({
      bytes: Buffer.from('第二份仍在主库引用的原件'),
      displayName: '报告2.pdf',
      mediaType: 'application/pdf'
    });
    store.registerImportedDocument({ sourceObjectId: docSource2.id, personId: person.id });
    expect(store.listReferencedVaultFiles()).toHaveLength(3);

    // 生成恢复点快照（包含 doc1 与 convSource1）
    const snapshotPath = join(recoveryDir, 'daily-2026-10-19.db');
    await store.createDatabaseSnapshot(snapshotPath);

    // 在主库删除 doc1（由于恢复点仍存在，原件和转换件都必须保留！）
    const delReceipt = store.deleteDocument({
      documentId: doc1.documentId,
      retainedByRecoveryPoint: true
    });
    expect(delReceipt.rawObjectDeleted).toBe(false);

    const file1Path = join(store.vaultDirectory, docSource1.vaultRelativePath);
    const conv1Path = join(store.vaultDirectory, convSource1.vaultRelativePath);
    const file2Path = join(store.vaultDirectory, docSource2.vaultRelativePath);
    expect(existsSync(file1Path)).toBe(true);
    expect(existsSync(conv1Path)).toBe(true);

    // 恢复点仍在时跑 GC：绝不能删 file1Path 或 conv1Path！
    const gcWhileReferenced = await pruneOrphanVaultFiles(root, recoveryDir);
    expect(gcWhileReferenced.removedCount).toBe(0);
    expect(existsSync(file1Path)).toBe(true);
    expect(existsSync(conv1Path)).toBe(true);
    expect(existsSync(file2Path)).toBe(true);

    // 模拟 7 天后恢复点轮转淘汰，再运行 GC：file1Path 和 conv1Path 被物理回收，file2Path 完好无损！
    rmSync(snapshotPath, { force: true });
    const gcAfterRotation = await pruneOrphanVaultFiles(root, recoveryDir);
    expect(gcAfterRotation.removedCount).toBe(2);
    expect(existsSync(file1Path)).toBe(false);
    expect(existsSync(conv1Path)).toBe(false);
    expect(existsSync(file2Path)).toBe(true);
    expect(store.listDeletedDocuments()[0]?.rawObjectRetained).toBe(false);
    store.close();
  });

  it('仅允许物理删除已归档成员及其关联记录，拒绝直接删除活跃成员且保留被他人共享的原件', () => {
    const { store } = createTempWorkspace();
    const activeMember = store.createPerson({ displayName: '活跃成员', relation: '本人' });
    const targetMember = store.createPerson({ displayName: '待彻底移除成员', relation: '其他' });

    expect(() => store.deleteArchivedPerson({ personId: targetMember.id }))
      .toThrow('PERSON_NOT_ARCHIVED');

    const exclusiveSource = store.putSourceObject({
      bytes: Buffer.from('仅归档成员持有的原件字节'),
      displayName: '独占.txt',
      mediaType: 'text/plain'
    });
    const sharedSource = store.putSourceObject({
      bytes: Buffer.from('两位成员共享哈希的原件字节'),
      displayName: '共享.txt',
      mediaType: 'text/plain'
    });
    store.registerImportedDocument({ sourceObjectId: exclusiveSource.id, personId: targetMember.id });
    store.registerImportedDocument({ sourceObjectId: sharedSource.id, personId: targetMember.id });
    store.registerImportedDocument({ sourceObjectId: sharedSource.id, personId: activeMember.id });
    store.createManualNote({
      personId: targetMember.id,
      kind: 'self_measurement',
      immutableText: '合成自测记录内容',
      effectiveDate: null,
      structuredFields: {},
      expectedContextRevision: 0
    });

    const archived = store.archivePerson({
      personId: targetMember.id,
      expectedDisplayRevision: targetMember.displayRevision
    });
    expect(archived.archivedAt).not.toBeNull();

    const deleted = store.deleteArchivedPerson({ personId: targetMember.id });
    expect(deleted.personId).toBe(targetMember.id);
    expect(deleted.deletedDocumentCount).toBe(2);
    expect(existsSync(join(store.vaultDirectory, exclusiveSource.vaultRelativePath))).toBe(false);
    expect(existsSync(join(store.vaultDirectory, sharedSource.vaultRelativePath))).toBe(true);
    expect(store.listPersons().map((item) => item.id)).toEqual([activeMember.id]);
    expect(store.integrityCheck()).toBe('ok');
    store.close();
  });

  it('切换 AI 服务后 CONSENT_RECIPIENT_MISMATCH 任务展示温和提示并支持单任务及批量重授权恢复', () => {
    const { store } = createTempWorkspace();
    const person = store.createPerson({ displayName: '合成成员丙', relation: '本人' });
    const source1 = store.putSourceObject({ bytes: Buffer.from('资料1'), displayName: '1.txt', mediaType: 'text/plain' });
    const source2 = store.putSourceObject({ bytes: Buffer.from('资料2'), displayName: '2.txt', mediaType: 'text/plain' });
    const doc1 = store.registerImportedDocument({ sourceObjectId: source1.id, personId: person.id });
    const doc2 = store.registerImportedDocument({ sourceObjectId: source2.id, personId: person.id });

    const oldConsent1 = store.createManualProcessingConsent({
      documentIds: [doc1.documentId],
      personIds: [person.id],
      accountFingerprint: 'codex-fp-1',
      version: 1,
      recipient: 'OpenAI/Codex'
    });
    const oldConsent2 = store.createManualProcessingConsent({
      documentIds: [doc2.documentId],
      personIds: [person.id],
      accountFingerprint: 'codex-fp-1',
      version: 1,
      recipient: 'OpenAI/Codex'
    });

    const batch1 = store.createWaitingAuthBatch({
      cutoff: '2026-10-20T08:00:00.000Z',
      initialStatus: 'queued',
      consentId: oldConsent1,
      groups: [{ personId: person.id, documentIds: [doc1.documentId], inputSignature: '1'.repeat(64) }]
    });
    const batch2 = store.createWaitingAuthBatch({
      cutoff: '2026-10-20T08:01:00.000Z',
      initialStatus: 'queued',
      consentId: oldConsent2,
      groups: [{ personId: person.id, documentIds: [doc2.documentId], inputSignature: '2'.repeat(64) }]
    });

    const seenClaimedIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const claimed = store.claimNextQueuedJob('worker', 'codex-fp-1')!;
      seenClaimedIds.push(claimed.id);
      const attemptId = store.startJobAttempt(claimed.id, '0.160.1', 'gemini-3-flash', 'high');
      store.finishJobAttempt({
        attemptId,
        status: 'waiting_user',
        errorCode: 'CONSENT_RECIPIENT_MISMATCH'
      });
      store.finishJob(claimed.id, 'waiting_user');
    }
    expect(new Set(seenClaimedIds)).toEqual(new Set([batch1.jobIds[0]!, batch2.jobIds[0]!]));

    const listed = store.listStoredJobs();
    expect(listed.find((item) => item.id === batch1.jobIds[0])).toMatchObject({
      status: 'waiting_user',
      statusText: '已切换 AI 服务，确认新接收方后继续处理',
      recipientMismatch: true
    });

    // 单任务通过 retryFailedJob 第 4 参数重授权为自定义端点
    store.retryFailedJob(batch1.jobIds[0]!, undefined, undefined, {
      confirmedDataRecipient: 'OpenAI API / api.example.com',
      accountFingerprint: 'custom-api-fp',
      consentVersion: 2
    });
    const claimedAfterSingle = store.claimNextQueuedJob('worker', 'custom-api-fp')!;
    expect(claimedAfterSingle.id).toBe(batch1.jobIds[0]);
    expect(claimedAfterSingle.consentId).not.toBe(oldConsent1);
    expect(store.getConsentRecipient(claimedAfterSingle.consentId)).toBe('OpenAI API / api.example.com');
    const finishSingle = store.startJobAttempt(claimedAfterSingle.id, '0.160.1', 'gpt-4.1', 'medium');
    store.finishJobAttempt({ attemptId: finishSingle, status: 'succeeded' });
    store.finishJob(claimedAfterSingle.id, 'succeeded');

    // 批量通过 requeueRecipientMismatchJobs 恢复剩余任务
    expect(store.requeueRecipientMismatchJobs('Google/Antigravity', 'agy-fp-2', 2)).toBe(1);
    const claimedAfterBatch = store.claimNextQueuedJob('worker', 'agy-fp-2')!;
    expect(claimedAfterBatch.id).toBe(batch2.jobIds[0]);
    expect(store.getConsentRecipient(claimedAfterBatch.consentId)).toBe('Google/Antigravity');

    const errorStats = store.listRecentFailedJobErrorCodes(10);
    expect(errorStats).toContainEqual({ errorCode: 'CONSENT_RECIPIENT_MISMATCH', count: 2 });
    store.close();
  });

  it('温和化任务文案不再暴露 Codex、429 或内部技术术语', () => {
    const { store } = createTempWorkspace();
    const person = store.createPerson({ displayName: '合成成员丁', relation: '本人' });
    const source = store.putSourceObject({ bytes: Buffer.from('资料'), displayName: 'a.txt', mediaType: 'text/plain' });
    const doc = store.registerImportedDocument({ sourceObjectId: source.id, personId: person.id });
    const consentId = store.createManualProcessingConsent({
      documentIds: [doc.documentId],
      personIds: [person.id],
      accountFingerprint: 'fp-gentle',
      version: 1
    });
    const jobId = store.createWaitingAuthBatch({
      cutoff: '2026-10-20T08:00:00.000Z',
      initialStatus: 'waiting_auth',
      consentId,
      groups: [{ personId: person.id, documentIds: [doc.documentId], inputSignature: '3'.repeat(64) }]
    }).jobIds[0]!;

    expect(store.listStoredJobs()[0]?.statusText).toBe('等待连接 AI 服务');
    store.requeueWaitingJobs('waiting_auth', 'fp-gentle');

    const codes = [
      'CODEX_REQUEST_LIMITED_UNKNOWN',
      'CODEX_OUTPUT_SCHEMA_INVALID',
      'CODEX_OUTPUT_LIMIT_EXCEEDED',
      'CODEX_CONNECTION_FAILED'
    ] as const;

    for (const code of codes) {
      const claimed = store.claimNextQueuedJob('worker', 'fp-gentle')!;
      expect(claimed.id).toBe(jobId);
      const attemptId = store.startJobAttempt(jobId, '0.160.1', 'gpt-5.4', 'medium');
      store.finishJobAttempt({ attemptId, status: 'failed', errorCode: code });
      store.finishJob(jobId, 'failed');
      const statusText = store.listStoredJobs()[0]!.statusText;
      expect(statusText).not.toContain('Codex');
      expect(statusText).not.toContain('429');
      expect(statusText).not.toContain('结构化输出格式不兼容');
      expect(statusText).not.toContain('未能取得完整回包');
      expect(statusText).not.toContain('需要缩小未完成步骤的输出范围后继续');
      store.retryFailedJob(jobId);
    }
    store.close();
  });
});
