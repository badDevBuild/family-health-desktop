import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { importLegacyV3Database, openV4HealthStore } from './index.js';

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
      CREATE TABLE action_items (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, due_text TEXT, user_schedule_text TEXT, updated_at TEXT NOT NULL);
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
    legacyDb.prepare("INSERT INTO action_items VALUES ('ai1', 'p1', 'completed', '半年后复查甲状腺彩超', '挂内分泌或超声科', '6个月后', '2025年11月已完成', '2025-11-10T00:00:00Z')").run();
    legacyDb.prepare("INSERT INTO member_assessment_snapshots_v3 VALUES ('snap1', 'p1', 'gpt-test', ?, 'published', '2025-06-02T00:00:00Z')").run(
      JSON.stringify({
        overview: { headline: '整体基本平稳', summary: '血糖与甲状腺需温和定期观察。', limitations: [] },
        systems: [{ id: 'sys-1', systemId: 'endocrine_metabolic', status: 'attention', headline: '血糖留意饮食', summary: '空腹血糖处于正常偏高缘', claimIds: ['c1'], actionIds: [] }],
        claims: [{ id: 'c1', statement: '空腹血糖 108 mg/dL' }],
        actions: [{ id: 'act1', domain: 'review', priority: 'important', title: '复查空腹血糖', detail: '清晨空腹采血', dueText: '3个月后' }]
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
      expect(snapView.isOutdated).toBe(false);

      const actions = store.assessments.listActionItems('p1');
      expect(actions[0]!.status).toBe('completed');
      expect(actions[0]!.userScheduleText).toBe('2025年11月已完成');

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
      CREATE TABLE action_items (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, due_text TEXT, user_schedule_text TEXT, updated_at TEXT NOT NULL);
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
});
