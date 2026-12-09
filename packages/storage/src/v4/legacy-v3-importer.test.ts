import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importLegacyV3Database, openV4HealthStore, type LegacyV3ImportReceipt } from './index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('V3 -> V4 零丢失升级迁入器（冷备份、零拷贝 Vault 与幂等性）', () => {
  it('只读迁入旧版成员、别名、原件记录、化验、临床陈述、备注、已勾选行动项及旧版已发布解读，且二次调用幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-legacy-import-'));
    tempDirs.push(dir);
    const legacyDbPath = join(dir, 'health-v3.db');

    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE person_name_aliases (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, reported_name TEXT NOT NULL, revoked_at TEXT);
      CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
      CREATE TABLE source_occurrences (id TEXT PRIMARY KEY, source_object_id TEXT NOT NULL, display_name TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      CREATE TABLE source_spans (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, page_number INTEGER);
      CREATE TABLE observations (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, concept_key TEXT NOT NULL, original_name TEXT, current_revision INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE observation_revisions (observation_id TEXT NOT NULL, revision INTEGER NOT NULL, raw_text TEXT NOT NULL, decimal_value TEXT, qualifier TEXT, unit TEXT, reference_range TEXT, abnormal_flag TEXT NOT NULL, specimen TEXT, method TEXT, clinical_date TEXT, source_span_id TEXT NOT NULL, PRIMARY KEY(observation_id, revision));
      CREATE TABLE clinical_statements (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, document_id TEXT, statement_kind TEXT NOT NULL, text TEXT NOT NULL, reported_status TEXT, created_at TEXT NOT NULL);
      CREATE TABLE user_notes (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, recorded_at TEXT NOT NULL, effective_date TEXT, immutable_text TEXT NOT NULL, structured_fields_json TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, source_ref TEXT, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, due_text TEXT, user_schedule_text TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE member_assessment_snapshots_v3 (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, model_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    `);

    legacyDb.prepare("INSERT INTO persons VALUES ('p1', '测试旧版成员', '母亲', 1962, '女', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO person_name_aliases VALUES ('pa1', 'p1', '旧别名甲', NULL)").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so1', 'sha-v3-doc', 'application/pdf', 2048, 'vault/aa/sha-v3-doc.pdf')").run();
    legacyDb.prepare("INSERT INTO source_occurrences VALUES ('occ1', 'so1', '历史年度体检.pdf')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('d1', 'p1', 'checkup', 'ready', 0, '测试旧版成员', '2025-05-01T00:00:00Z', 'so1')").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp1', 'd1', 2)").run();
    legacyDb.prepare("INSERT INTO observations VALUES ('obs1', 'p1', 'metabolic-fasting-glucose', '空腹血糖', 1, '2025-05-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO observation_revisions VALUES ('obs1', 1, '108', '108', '=', 'mg/dL', '70-110', 'normal', '血清', NULL, '2025-05-01', 'sp1')").run();
    legacyDb.prepare("INSERT INTO clinical_statements VALUES ('cs1', 'p1', 'd1', 'imaging', '甲状腺右叶微小结节', 'TI-RADS 2类', '2025-05-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO user_notes VALUES ('un1', 'p1', '2025-06-01T00:00:00Z', '2025-06-01', '偶有清晨血压偏高', '{}')").run();
    legacyDb.prepare("INSERT INTO action_items VALUES ('ai1', 'p1', 'obs1', 'completed', '半年后复查甲状腺彩超', '挂内分泌或超声科', '6个月后', '2025年11月已完成', '2025-11-10T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap1', 'p1', 'gpt-test', ?, 'published', '2025-06-02T00:00:00Z')").run(
      JSON.stringify({
        overview: { headline: '整体基本平稳', summary: '血糖与甲状腺需温和定期观察。', limitations: [] },
        systems: [{ id: 'sys-1', systemId: 'endocrine_metabolic', status: 'attention', headline: '血糖留意饮食', summary: '空腹血糖处于正常偏高缘', claimIds: ['c1'], actionIds: [] }],
        claims: [{ id: 'c1', statement: '空腹血糖 108 mg/dL', evidenceIds: ['ev1'] }],
        actions: [{ id: 'act1', domain: 'review', priority: 'important', title: '复查空腹血糖', detail: '清晨空腹采血', dueText: '3个月后', evidenceIds: ['ev1'] }],
        evidenceCatalog: [{ id: 'ev1', kind: 'source_span', documentId: 'd1', sourceSpanId: 'sp1', label: '空腹血糖 108', locator: '第2页', quote: '108 mg/dL' }]
      })
    );
    legacyDb.close();

    const store = openV4HealthStore({ workspaceDir: join(dir, 'v4-workspace') });
    try {
      const receipt1 = importLegacyV3Database({ legacyDbPath, store });
      expect(receipt1.alreadyImported).toBe(false);
      expect(receipt1.backupDbPath && existsSync(receipt1.backupDbPath)).toBe(true);
      expect(receipt1.counts).toEqual({
        members: 1,
        documents: 1,
        labResults: 1,
        clinicalFindings: 1,
        memberNotes: 1,
        snapshots: 1,
        actionItems: 1
      });

      const member = store.members.getMember('p1')!;
      expect(member.aliases).toEqual(['旧别名甲']);

      const doc = store.documents.getDocument('d1')!;
      expect(doc.vaultRelPath).toBe('vault/aa/sha-v3-doc.pdf');
      expect(doc.displayName).toBe('历史年度体检.pdf');
      expect(doc.docType).toBe('checkup');

      const labs = store.facts.listLabResults('p1');
      expect(labs).toHaveLength(1);
      expect(labs[0]!.convertedFromUnit).toBe('mg/dl');
      expect(labs[0]!.normalizedUnit).toBe('mmol/l');

      const snapView = store.assessments.getPublishedSnapshot('p1')!;
      expect(snapView.snapshot.reviewStatus).toBe('legacy_imported');
      expect(snapView.snapshot.draft.overview.headline).toBe('整体基本平稳');
      expect(snapView.snapshot.sourceRefMap).toEqual({ D1: 'd1' });
      expect(snapView.snapshot.draft.systems[0]!.sourceRefs).toEqual(['D1#p2']);
      expect(snapView.snapshot.draft.actions[0]!.sourceRefs).toEqual(['D1#p2']);
      expect(snapView.isOutdated).toBe(false);

      const actions = store.assessments.listActionItems('p1');
      expect(actions[0]!.status).toBe('completed');
      expect(actions[0]!.sourceRefs).toEqual(['doc:d1#p2']);
      expect(actions[0]!.userScheduleText).toBe('2025年11月已完成');

      // 验证针对独立遗留行动项（snapshot_id IS NULL 且为 D1#p2 或 []）的幂等修补均统一升级为自包含 doc:d1#p2
      store.db.prepare("UPDATE action_items SET source_refs_json = '[]' WHERE id = 'ai1'").run();
      store.db.prepare("DELETE FROM app_settings WHERE key = 'legacy_v3_source_refs_repaired_v4'").run();
      importLegacyV3Database({ legacyDbPath, store });
      const repairedActions = store.assessments.listActionItems('p1');
      expect(repairedActions[0]!.status).toBe('completed');
      expect(repairedActions[0]!.sourceRefs).toEqual(['doc:d1#p2']);

      // 若后续重新生成并发布新快照（将 D1 重编为另一份文档 d2），独立历史行动项依然锁定在 doc:d1#p2，不被新映射误指
      store.documents.ingestDocument({
        id: 'd2',
        memberId: 'p1',
        displayName: '新检查.pdf',
        bytes: Buffer.from('%PDF-new-doc')
      });
      store.assessments.publishSnapshot({
        memberId: 'p1',
        basedOnDataVersion: 2,
        reviewStatus: 'verified_passed',
        modelId: 'gpt-new',
        callsMade: 1,
        safetyRemovedCount: 0,
        draft: snapView.snapshot.draft,
        sourceRefMap: { D1: 'd2' },
        publishedAt: '2026-01-01T00:00:00Z',
        syncActions: false
      });
      expect(store.assessments.listActionItems('p1')[0]!.sourceRefs).toEqual(['doc:d1#p2']);

      // 二次导入保持幂等
      const receipt2 = importLegacyV3Database({ legacyDbPath, store });
      expect(receipt2.alreadyImported).toBe(true);
      expect(store.members.listMembers()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('兼容真实 V3 生产库结构（status=current、无 vault/ 前缀、value_kind=text 拆入临床叙事、claims.text 与快照行动同步）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-legacy-real-shape-'));
    tempDirs.push(dir);
    const legacyDbPath = join(dir, 'health-real-shape.db');

    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
      CREATE TABLE source_manifests (document_id TEXT PRIMARY KEY, original_display_name TEXT NOT NULL, total_units INTEGER NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      CREATE TABLE report_records (id TEXT PRIMARY KEY, report_kind TEXT NOT NULL, title TEXT NOT NULL, organization TEXT, report_date TEXT);
      CREATE TABLE report_source_links (report_id TEXT NOT NULL, document_id TEXT NOT NULL);
      CREATE TABLE encounters (id TEXT PRIMARY KEY, clinical_date TEXT);
      CREATE TABLE source_spans (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, page_number INTEGER);
      CREATE TABLE observations (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, encounter_id TEXT, concept_key TEXT NOT NULL, original_name TEXT, current_revision INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE observation_revisions (observation_id TEXT NOT NULL, revision INTEGER NOT NULL, value_kind TEXT NOT NULL, raw_text TEXT NOT NULL, decimal_value TEXT, qualifier TEXT, unit TEXT, reference_range TEXT, abnormal_flag TEXT NOT NULL, specimen TEXT, method TEXT, clinical_date TEXT, source_span_id TEXT NOT NULL, PRIMARY KEY(observation_id, revision));
      CREATE TABLE action_items (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, source_ref TEXT, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, due_text TEXT, user_schedule_text TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE member_assessment_snapshots_v3 (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, model_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    `);

    legacyDb.prepare("INSERT INTO persons VALUES ('p1', '成员A', '本人', 1990, '男', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so1', 'abc123', 'application/pdf', 4096, '00/da/abc123.pdf')").run();
    legacyDb.prepare("INSERT INTO source_manifests VALUES ('d1', '2025体检.pdf', 8)").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('d1', 'p1', 'checkup', 'needs_review', 0, '成员A', '2025-06-01T00:00:00Z', 'so1')").run();
    legacyDb.prepare("INSERT INTO report_records VALUES ('rr1', 'checkup', '2025年度综合体检', '康安医院', '2025-06-01')").run();
    legacyDb.prepare("INSERT INTO report_source_links VALUES ('rr1', 'd1')").run();
    legacyDb.prepare("INSERT INTO encounters VALUES ('enc1', '2025-06-01')").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp1', 'd1', 3)").run();
    legacyDb.prepare("INSERT INTO observations VALUES ('obs-num', 'p1', 'enc1', 'loinc-like-ldl-c', '低密度脂蛋白胆固醇', 1, '2025-06-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO observation_revisions VALUES ('obs-num', 1, 'numeric', '4.1', '4.1', '=', 'mmol/L', '<3.4', 'high', '血清', NULL, NULL, 'sp1')").run();
    legacyDb.prepare("INSERT INTO observations VALUES ('obs-txt', 'p1', 'enc1', 'imaging-us', '肝胆彩超', 1, '2025-06-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO observation_revisions VALUES ('obs-txt', 1, 'text', '轻度脂肪肝回声改变', NULL, NULL, NULL, NULL, 'abnormal', NULL, NULL, '2025-06-01', 'sp1')").run();
    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap-cur', 'p1', 'argon', ?, 'current', '2025-06-02T00:00:00Z')").run(
      JSON.stringify({
        overview: { headline: '血脂与脂肪肝建议管理', summary: '建议调整饮食并三个月复查。', limitations: [] },
        systems: [
          { id: 's1', systemId: 'cardiovascular', status: 'monitor', headline: '血脂轻微升高', summary: 'LDL 4.1', claimIds: ['c1'], actionIds: ['a1'] },
          { id: 's2', systemId: 'respiratory', status: 'no_signal_in_scope', headline: '呼吸暂无异常信号', summary: '未见显著异常', claimIds: [], actionIds: [] }
        ],
        claims: [{ id: 'c1', text: '低密度脂蛋白胆固醇 4.1 mmol/L' }],
        actions: [
          { id: 'a1', kind: 'test_followup', urgency: 'soon', title: '复查血脂', firstStep: '空腹采血复查', why: '评估饮食干预效果', dueText: '3个月后' },
          { id: 'a2', kind: 'habit', urgency: 'routine', title: '每周快走四次', detail: '每次30分钟', timing: '每周' }
        ]
      })
    );
    legacyDb.close();

    const store = openV4HealthStore({ workspaceDir: join(dir, 'v4-workspace') });
    try {
      const receipt = importLegacyV3Database({ legacyDbPath, store });
      expect(receipt.counts).toEqual({
        members: 1,
        documents: 1,
        labResults: 1,
        clinicalFindings: 1,
        memberNotes: 0,
        snapshots: 1,
        actionItems: 2
      });

      const doc = store.documents.getDocument('d1')!;
      expect(doc.vaultRelPath).toBe('vault/00/da/abc123.pdf');
      expect(doc.displayName).toBe('2025体检.pdf');
      expect(doc.title).toBe('2025年度综合体检');
      expect(doc.organization).toBe('康安医院');
      expect(doc.pageCount).toBe(8);
      expect(doc.status).toBe('ready_with_attention');

      const labs = store.facts.listLabResults('p1');
      expect(labs).toHaveLength(1);
      expect(labs[0]!.examDate).toBe('2025-06-01');

      const findings = store.facts.listClinicalFindings('p1');
      expect(findings).toHaveLength(1);
      expect(findings[0]!.kind).toBe('imaging');
      expect(findings[0]!.findings).toContain('轻度脂肪肝');

      const snapView = store.assessments.getPublishedSnapshot('p1')!;
      expect(snapView.snapshot.reviewStatus).toBe('legacy_imported');
      expect(snapView.snapshot.draft.systems[0]!.keyFacts).toEqual(['低密度脂蛋白胆固醇 4.1 mmol/L']);
      expect(snapView.snapshot.draft.systems[1]!.status).toBe('no_data');

      const actions = store.assessments.listActionItems('p1');
      expect(actions).toHaveLength(2);
      expect(actions.map((a) => a.domain).sort()).toEqual(['lifestyle', 'review']);
      expect(actions.find((a) => a.domain === 'review')!.isTopPriority).toBe(true);
    } finally {
      store.close();
    }
  });

  it('旧库中尚未提取的 queued 报告迁入后保持 queued 并自动创建提取任务，不误标为已完成', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-legacy-queued-'));
    tempDirs.push(dir);
    const legacyDbPath = join(dir, 'health-queued.db');
    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
    `);
    legacyDb.prepare("INSERT INTO persons VALUES ('p1', '成员A', '本人', 1990, '男', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-q', 'sha-q', 'application/pdf', 1024, 'vault/q.pdf')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-b', 'sha-b', 'application/pdf', 2048, 'vault/b.pdf')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-q', 'p1', 'checkup', 'queued', 0, NULL, '2025-06-01T00:00:00Z', 'so-q')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-b', 'p1', 'checkup', 'blocked', 0, NULL, '2025-06-02T00:00:00Z', 'so-b')").run();
    legacyDb.close();

    const store = openV4HealthStore({ workspaceDir: join(dir, 'v4-ws-queued') });
    try {
      const receipt = importLegacyV3Database({ legacyDbPath, store });
      expect(receipt.counts.documents).toBe(2);
      expect(store.documents.getDocument('doc-q')?.status).toBe('queued');
      expect(store.documents.getDocument('doc-b')?.status).toBe('queued');
      const jobs = store.jobs.listExtractionJobs();
      expect(jobs.some((j) => j.documentId === 'doc-q' && j.status === 'queued')).toBe(true);
      expect(jobs.some((j) => j.documentId === 'doc-b' && j.status === 'queued')).toBe(true);

      // 模拟早期迁入器误将 queued/blocked 文档写为 ready 且无任务无事实记录，再次执行迁入时自动补齐入队
      store.db.prepare("DELETE FROM app_settings WHERE key = 'legacy_v3_pending_repair_v2'").run();
      store.db.prepare("DELETE FROM extraction_jobs WHERE document_id IN ('doc-q', 'doc-b')").run();
      store.db.prepare("UPDATE documents SET status = 'ready' WHERE id IN ('doc-q', 'doc-b')").run();
      const repairReceipt = importLegacyV3Database({ legacyDbPath, store });
      expect(repairReceipt.alreadyImported).toBe(true);
      expect(store.documents.getDocument('doc-q')?.status).toBe('queued');
      expect(store.documents.getDocument('doc-b')?.status).toBe('queued');
      expect(store.jobs.listExtractionJobs().some((j) => j.documentId === 'doc-q' && j.status === 'queued')).toBe(true);
      expect(store.jobs.listExtractionJobs().some((j) => j.documentId === 'doc-b' && j.status === 'queued')).toBe(true);

      // 删除最后一个 V4 引用时，若旧库 source_objects 仍引用该原件，不得删除共享磁盘原件
      const storedBlob = store.vault.storeBuffer(Buffer.from('%PDF-shared-legacy'), '.pdf');
      const legacySharedPath = join(dir, 'health-shared.db');
      const sharedDb = new Database(legacySharedPath);
      sharedDb.exec(`
        CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
        CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      `);
      sharedDb.prepare("INSERT INTO source_objects VALUES ('so-s', ?, 'application/pdf', 18, ?)").run(storedBlob.sha256, storedBlob.vaultRelPath);
      sharedDb.close();
      const wsDir = join(dir, 'v4-ws-shared');
      const storeShared = openV4HealthStore({ workspaceDir: wsDir });
      try {
        const ingestedShared = storeShared.documents.ingestDocument({
          id: 'doc-shared-v4',
          memberId: null,
          displayName: 'shared.pdf',
          bytes: Buffer.from('%PDF-shared-legacy')
        });
        const receiptWithSharedDb: LegacyV3ImportReceipt = {
          alreadyImported: true,
          importedAt: '2026-01-01T00:00:00Z',
          legacyDbPath: legacySharedPath,
          backupDbPath: null,
          counts: receipt.counts
        };
        storeShared.jobs.setSetting('legacy_v3_import_receipt', receiptWithSharedDb);
        expect(existsSync(storeShared.vault.resolveSafePath(ingestedShared.document.vaultRelPath))).toBe(true);
        storeShared.documents.deleteDocument('doc-shared-v4');
        expect(existsSync(storeShared.vault.resolveSafePath(ingestedShared.document.vaultRelPath))).toBe(true);
      } finally {
        storeShared.close();
      }

      // WAL 模式未 checkpoint 时写入的已提交记录，必须完整保留在迁入生成的冷备份中
      const walLegacyPath = join(dir, 'health-wal.db');
      const walWriter = new Database(walLegacyPath);
      walWriter.pragma('journal_mode = WAL');
      walWriter.exec(`
        CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
        CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      `);
      walWriter.prepare("INSERT INTO persons VALUES ('p-wal', 'WAL成员', '本人', 1988, '男', NULL, '2025-01-01T00:00:00Z')").run();
      const walStore = openV4HealthStore({ workspaceDir: join(dir, 'v4-ws-wal') });
      try {
        const walReceipt = importLegacyV3Database({ legacyDbPath: walLegacyPath, store: walStore });
        expect(walReceipt.counts.members).toBe(1);
        expect(walReceipt.backupDbPath).toBeTruthy();
        expect(existsSync(`${walReceipt.backupDbPath!}-wal`)).toBe(false);
        expect(existsSync(`${walReceipt.backupDbPath!}-shm`)).toBe(false);
        const backupVerifyDb = new Database(walReceipt.backupDbPath!, { readonly: true });
        try {
          expect(backupVerifyDb.pragma('quick_check')).toEqual([{ quick_check: 'ok' }]);
          const backupPersons = backupVerifyDb.prepare('SELECT id FROM persons').all() as Array<{ id: string }>;
          expect(backupPersons.map((p) => p.id)).toEqual(['p-wal']);
        } finally {
          backupVerifyDb.close();
        }
      } finally {
        walStore.close();
      }

      // 若源库含活跃 WAL 且 VACUUM INTO 失败（如临时备份文件占位冲突），必须整批失败中止，绝不降级拼接 .db/-wal 写入部分迁入
      const failBackupDir = join(dir, 'ro-backup-dir');
      mkdirSync(failBackupDir, { recursive: true });
      const failWalStore = openV4HealthStore({ workspaceDir: join(dir, 'v4-ws-wal-fail') });
      const isoSpy = vi.spyOn(Date.prototype, 'toISOString').mockReturnValueOnce('2026-06-01T00:00:00.000Z');
      try {
        const conflictTmpPath = join(failBackupDir, 'health-v3-backup-2026-06-01T00-00-00-000Z.db.tmp');
        writeFileSync(conflictTmpPath, 'conflict-non-sqlite');
        expect(() =>
          importLegacyV3Database({ legacyDbPath: walLegacyPath, store: failWalStore, backupDir: failBackupDir })
        ).toThrow('VACUUM INTO');
        expect(failWalStore.jobs.getSetting('legacy_v3_import_receipt')).toBeNull();
        expect(failWalStore.members.listMembers()).toEqual([]);
      } finally {
        isoSpy.mockRestore();
        failWalStore.close();
        walWriter.close();
      }
    } finally {
      store.close();
    }
  });

  it('兼容 main 缺 user_schedule_text 列的旧表结构，完整解析 assessment-v3: JSON，并为无快照成员生成自包含 doc:<id>#p<page> 引用', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-legacy-assessment-v3-'));
    tempDirs.push(dir);
    const legacyDbPath = join(dir, 'health-main-compat.db');

    const legacyDb = new Database(legacyDbPath);
    // 故意与 main 分支 CREATE TABLE action_items 保持一致：不建 user_schedule_text 列
    legacyDb.exec(`
      CREATE TABLE persons (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT, birth_year INTEGER, gender_context TEXT, archived_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE source_objects (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, vault_relative_path TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, person_id TEXT, document_kind TEXT NOT NULL, status TEXT NOT NULL, excluded_from_analysis INTEGER NOT NULL DEFAULT 0, confirmed_reported_name TEXT, created_at TEXT NOT NULL, source_object_id TEXT NOT NULL);
      CREATE TABLE source_spans (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, page_number INTEGER);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, origin TEXT NOT NULL, source_ref TEXT, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, due_date TEXT, due_text TEXT, user_revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE member_assessment_snapshots_v3 (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, model_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    `);

    // 成员 1：有已发布快照，但采纳了源自旧 superseded 快照的 assessment-v3: 行动项（含共享 dedupeKey 隔离 + due_date 保留验证）
    legacyDb.prepare("INSERT INTO persons VALUES ('p-snap', '有快照成员', '本人', 1985, '男', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-1', 'sha-s1', 'application/pdf', 1024, 'vault/s1.pdf')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-2', 'sha-s2', 'application/pdf', 2048, 'vault/s2.pdf')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-new3', 'sha-snew3', 'application/pdf', 2048, 'vault/snew3.pdf')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-snap-1', 'p-snap', 'checkup', 'ready', 0, '有快照成员', '2025-05-01T00:00:00Z', 'so-1')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-snap-2', 'p-snap', 'lab', 'ready', 0, '有快照成员', '2025-06-01T00:00:00Z', 'so-2')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-snap-3', 'p-snap', 'lab', 'ready', 0, '有快照成员', '2025-07-01T00:00:00Z', 'so-new3')").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp-s1', 'doc-snap-1', 2)").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp-s2', 'doc-snap-2', 4)").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp-s3', 'doc-snap-3', 8)").run();

    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap-old', 'p-snap', 'gpt-old', ?, 'superseded', '2025-06-01T00:00:00Z')").run(
      JSON.stringify({
        overview: { headline: '旧版解读', summary: '旧版摘要。', limitations: [] },
        systems: [{ id: 'sys-1', systemId: 'cardiovascular', status: 'normal', headline: '平稳', summary: '平稳', claimIds: [], actionIds: ['old-act-2'] }],
        claims: [],
        actions: [{ id: 'old-act-2', dedupeKey: 'dk-shared', domain: 'review', title: '复查血脂', firstStep: '空腹复查', timing: '3个月后', evidenceIds: ['ev-s2'] }],
        evidenceCatalog: [{ id: 'ev-s2', documentId: 'doc-snap-2', sourceSpanId: 'sp-s2', locator: '第4页' }]
      })
    );
    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap-cur', 'p-snap', 'gpt-cur', ?, 'published', '2025-07-01T00:00:00Z')").run(
      JSON.stringify({
        overview: { headline: '当前解读', summary: '当前摘要。', limitations: [] },
        systems: [{ id: 'sys-1', systemId: 'endocrine_metabolic', status: 'attention', headline: '关注血糖', summary: '留意血糖', claimIds: [], actionIds: [], evidenceIds: ['ev-s1'] }],
        claims: [],
        actions: [{ id: 'new-act-shared', dedupeKey: 'dk-shared', domain: 'review', title: '新快照同名复查', firstStep: '随访第8页', timing: '半年后', evidenceIds: ['ev-s3'] }],
        evidenceCatalog: [
          { id: 'ev-s1', documentId: 'doc-snap-1', sourceSpanId: 'sp-s1', locator: '第2页' },
          { id: 'ev-s3', documentId: 'doc-snap-3', sourceSpanId: 'sp-s3', locator: '第8页' }
        ]
      })
    );
    legacyDb.prepare("INSERT INTO action_items VALUES ('act-evref', 'p-snap', 'ai_proposed', ?, 'planned', '复查糖化', '内分泌科复查', '2026-08-15', NULL, 1, '2025-07-02T00:00:00Z')").run(
      `assessment-v3:${JSON.stringify({
        snapshotId: 'snap-deleted',
        actionId: 'deleted-act',
        dedupeKey: 'dk-evref',
        evidenceRefs: [{ id: 'er1', kind: 'source_span', observationId: null, eventId: null, documentId: 'doc-snap-2', sourceSpanId: null, knowledgeId: null, label: '第3页血脂', locator: '第 3 页', quote: null }],
        sourceDate: '2025-06-01'
      })}`
    );
    legacyDb.prepare("INSERT INTO action_items VALUES ('act-superseded', 'p-snap', 'ai_proposed', ?, 'planned', '按旧快照复查血脂', '心内科复查', '2026-09-01', '3个月后', 1, '2025-07-03T00:00:00Z')").run(
      `assessment-v3:${JSON.stringify({
        snapshotId: 'snap-old',
        actionId: 'old-act-renamed',
        dedupeKey: 'dk-shared',
        evidenceRefs: [],
        sourceDate: null
      })}`
    );
    legacyDb.prepare("INSERT INTO action_items VALUES ('act-gone-same-title', 'p-snap', 'ai_proposed', ?, 'planned', '新快照同名复查', '已删快照行动', NULL, '按需', 1, '2025-07-03T12:00:00Z')").run(
      `assessment-v3:${JSON.stringify({
        snapshotId: 'snap-deleted-2',
        actionId: 'deleted-act-2',
        dedupeKey: 'dk-deleted-2',
        evidenceRefs: [],
        sourceDate: null
      })}`
    );

    // 成员 2：无任何已发布快照，仅有独立 action_items（携带 assessment-v3: source_ref）
    legacyDb.prepare("INSERT INTO persons VALUES ('p-nosnap', '无快照成员', '母亲', 1960, '女', NULL, '2025-01-01T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO source_objects VALUES ('so-3', 'sha-s3', 'application/pdf', 1024, 'vault/s3.pdf')").run();
    legacyDb.prepare("INSERT INTO documents VALUES ('doc-ns-1', 'p-nosnap', 'checkup', 'ready', 0, '无快照成员', '2025-05-01T00:00:00Z', 'so-3')").run();
    legacyDb.prepare("INSERT INTO source_spans VALUES ('sp-ns-1', 'doc-ns-1', 2)").run();
    legacyDb.prepare("INSERT INTO action_items VALUES ('act-nosnap', 'p-nosnap', 'ai_proposed', ?, 'planned', '复查甲状腺', '超声复查', NULL, '半年后', 1, '2025-07-04T00:00:00Z')").run(
      `assessment-v3:${JSON.stringify({
        snapshotId: 'snap-gone',
        actionId: 'gone-act',
        dedupeKey: 'dk-gone',
        evidenceRefs: [{ id: 'er-ns', kind: 'source_span', observationId: null, eventId: null, documentId: 'doc-ns-1', sourceSpanId: 'sp-ns-1', knowledgeId: null, label: '甲状腺第2页', locator: '第2页', quote: null }],
        sourceDate: null
      })}`
    );
    legacyDb.close();

    const store = openV4HealthStore({ workspaceDir: join(dir, 'v4-workspace') });
    try {
      const receipt = importLegacyV3Database({ legacyDbPath, store });
      expect(receipt.alreadyImported).toBe(false);
      expect(receipt.counts.actionItems).toBe(4);

      // 成员 1 独立行动项一律存为自包含 doc:<id>#p<page>，不污染快照 sourceRefMap；绑定已删快照且与当前快照同名的旧行动项严禁按标题串入第8页
      const snapView = store.assessments.getPublishedSnapshot('p-snap')!;
      expect(snapView.snapshot.sourceRefMap).toEqual({ D1: 'doc-snap-1', D2: 'doc-snap-3' });
      const snapActions = store.assessments.listActionItems('p-snap');
      const actEvref = snapActions.find((a) => a.id === 'act-evref')!;
      expect(actEvref.sourceRefs).toEqual(['doc:doc-snap-2#p3']);
      expect(actEvref.timing).toBe('2026-08-15');
      expect(actEvref.userScheduleText).toBe('2026-08-15');
      const actSuperseded = snapActions.find((a) => a.id === 'act-superseded')!;
      expect(actSuperseded.sourceRefs).toEqual(['doc:doc-snap-2#p4']);
      expect(actSuperseded.timing).toBe('3个月后');
      expect(actSuperseded.userScheduleText).toBe('2026-09-01');
      const actGoneSameTitle = snapActions.find((a) => a.id === 'act-gone-same-title')!;
      expect(actGoneSameTitle.sourceRefs).toEqual([]);

      // 成员 2 无快照时不得生成孤立 D1#p2，而应生成自包含 doc:doc-ns-1#p2
      const noSnapActions = store.assessments.listActionItems('p-nosnap');
      expect(noSnapActions).toHaveLength(1);
      expect(noSnapActions[0]!.sourceRefs).toEqual(['doc:doc-ns-1#p2']);

      // 若旧数据库曾经留下无快照或有快照成员的孤立 D1#p2，触发 v4 幂等修补后均统一升级为自包含 doc:<id>#p<page>
      store.db.prepare(`UPDATE action_items SET source_refs_json = '["D1#p2"]' WHERE id = 'act-nosnap'`).run();
      store.db.prepare("DELETE FROM app_settings WHERE key = 'legacy_v3_source_refs_repaired_v4'").run();
      const repairReceipt = importLegacyV3Database({ legacyDbPath, store });
      expect(repairReceipt.alreadyImported).toBe(true);
      expect(store.assessments.listActionItems('p-nosnap')[0]!.sourceRefs).toEqual(['doc:doc-ns-1#p2']);
    } finally {
      store.close();
    }
  });
});
