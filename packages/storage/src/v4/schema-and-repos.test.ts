import { existsSync, statSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChunkExtractionOutputSchema,
  EXTRACTION_PROMPT_VERSION,
  MemberAssessmentDraftV4Schema
} from '@engine';
import { openV4HealthStore, V4_TABLE_NAMES } from './index.js';

const tempDirs: string[] = [];

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'v4-store-test-'));
  tempDirs.push(dir);
  return openV4HealthStore({ workspaceDir: dir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('V4 13表 SQLite Schema、Vault 保险箱、行内微调、行动项状态继承与级联删除', () => {
  it('建表严格收敛至 13 张表、启用 WAL 与 FK、限制 0o600 权限且阻断目录穿越', () => {
    const store = createTempStore();
    try {
      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual([...V4_TABLE_NAMES].sort());
      expect(tables).toHaveLength(13);

      expect((store.db.pragma('journal_mode', { simple: true }) as string).toLowerCase()).toBe('wal');
      expect(store.db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(store.db.pragma('user_version', { simple: true })).toBe(1);

      if (process.platform !== 'win32') {
        const mode = statSync(store.dbPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      expect(() => store.vault.resolveSafePath('../outside.txt')).toThrow(/VAULT_PATH_TRAVERSAL_BLOCKED/);
      expect(() => store.vault.resolveSafePath('/etc/passwd')).toThrow(/VAULT_INVALID_REL_PATH/);
    } finally {
      store.close();
    }
  });

  it('支持原件去重、chunk 0 重读改归属、原图抽屉行内微调清待核、跨快照行动保留与单 SQL 级联删除', () => {
    const store = createTempStore();
    try {
      const memberA = store.members.createMember({ id: 'm-a', displayName: '测试成员甲', relation: '本人' });
      const memberB = store.members.createMember({ id: 'm-b', displayName: '测试成员乙', relation: '家人' });

      const payloadBytes = Buffer.from('test-medical-content-bytes');
      const firstIngest = store.documents.ingestDocument({
        id: 'doc-1',
        memberId: memberA.id,
        bytes: payloadBytes,
        displayName: '体检单.pdf'
      });
      expect(firstIngest.deduplicated).toBe(false);
      expect(firstIngest.jobEnqueued).toBe(true);

      // 同成员同哈希去重，不重复入库也不重复排队
      const dupIngest = store.documents.ingestDocument({
        memberId: memberA.id,
        bytes: payloadBytes,
        displayName: '重复上传副本.pdf'
      });
      expect(dupIngest.deduplicated).toBe(true);
      expect(dupIngest.document.id).toBe('doc-1');

      // 模拟 chunk 缓存落盘并先提交为 needs_member（归属冲突）
      const chunk = ChunkExtractionOutputSchema.parse({
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', title: '血脂检验', examDate: '2026-04-01', patientName: '测试成员乙' },
        labResults: [
          {
            rawName: '低密度脂蛋白胆固醇',
            valueText: '4.1?',
            numericValue: null,
            unit: 'mmol/L',
            refHigh: 3.4,
            abnormalFlag: 'high',
            pageNumber: 1,
            regionHint: '第1页第3行',
            needsAttention: true,
            attentionReason: '小数点反光'
          }
        ],
        clinicalFindings: []
      });
      store.documents.saveCachedChunk({
        documentId: 'doc-1',
        sourceSha256: firstIngest.document.sha256,
        modelId: 'test-model',
        promptVersion: EXTRACTION_PROMPT_VERSION,
        startPage: 1,
        endPage: 1,
        output: chunk
      });

      const conflicted = store.documents.commitExtractionResult({
        documentId: 'doc-1',
        expectedMemberId: memberA.id,
        result: {
          documentId: 'doc-1',
          pageCount: 1,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: chunk.documentMeta,
          labResults: chunk.labResults,
          clinicalFindings: [],
          identityResolution: {
            status: 'needs_member',
            reportedName: '测试成员乙',
            reportedNames: ['测试成员乙'],
            matchedMemberId: memberB.id,
            reason: '姓名不匹配'
          },
          needsAttentionCount: 1,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(conflicted.status).toBe('needs_member');
      expect(store.facts.listLabResults(memberA.id)).toHaveLength(0);

      // 改归属至 memberB：0 LLM 重读直接复用 chunk 缓存产出 lab_results
      const reassigned = store.documents.reassignDocumentMember('doc-1', memberB.id);
      expect(reassigned.reusedChunks).toBe(true);
      expect(reassigned.callsMade).toBe(0);
      expect(reassigned.document.status).toBe('ready_with_attention');

      const labsB = store.facts.listLabResults(memberB.id);
      expect(labsB).toHaveLength(1);
      expect(labsB[0]!.needsAttention).toBe(true);

      // 行内微调清待核，文档状态自动收敛为 ready，且成员 dataVersion 递增
      const verBeforeEdit = store.members.getMember(memberB.id)!.dataVersion;
      store.facts.updateLabResult(labsB[0]!.id, { valueText: '4.1', numericValue: 4.1 });
      expect(store.documents.getDocument('doc-1')!.status).toBe('ready');
      expect(store.facts.listAttentionItems({ documentId: 'doc-1', status: 'open' })).toHaveLength(0);
      expect(store.members.getMember(memberB.id)!.dataVersion).toBe(verBeforeEdit + 1);

      // 原子快照发布 + 跨快照保留已完成行动项状态
      const draft1 = MemberAssessmentDraftV4Schema.parse({
        overview: { headline: '第1版', summary: '血脂偏高', limitations: [] },
        systems: [],
        crossSystemInsights: [],
        actions: [{ id: 'act-lipids', domain: 'review', isTopPriority: true, title: '心内科复查血脂', firstStep: '空腹复查', timing: '1个月内', sourceRefs: [] }]
      });
      const snap1 = store.assessments.publishSnapshot({
        memberId: memberB.id,
        basedOnDataVersion: store.members.getMember(memberB.id)!.dataVersion,
        reviewStatus: 'verified_passed',
        modelId: 'm1',
        callsMade: 2,
        safetyRemovedCount: 0,
        draft: draft1
      });
      const actions1 = store.assessments.listActionItems(memberB.id);
      expect(actions1).toHaveLength(1);
      store.assessments.updateActionItem(actions1[0]!.id, { status: 'completed', userScheduleText: '下周二上午' });

      // 新增备注使旧版标记 isOutdated=true，但旧版依然可读绝不变空
      store.members.addNote({ memberId: memberB.id, kind: 'self_note', content: '每天步行30分钟' });
      const viewWhileOutdated = store.assessments.getPublishedSnapshot(memberB.id)!;
      expect(viewWhileOutdated.snapshot.id).toBe(snap1.id);
      expect(viewWhileOutdated.isOutdated).toBe(true);

      // 发布第2版快照：第1版自动 archived（数据库仅1条 published），且用户勾选状态不丢
      store.assessments.publishSnapshot({
        memberId: memberB.id,
        basedOnDataVersion: store.members.getMember(memberB.id)!.dataVersion,
        reviewStatus: 'verified_passed',
        modelId: 'm1',
        callsMade: 2,
        safetyRemovedCount: 0,
        draft: draft1
      });
      const history = store.assessments.listSnapshotHistory(memberB.id);
      expect(history.filter((s) => s.status === 'published')).toHaveLength(1);
      expect(history.filter((s) => s.status === 'archived')).toHaveLength(1);
      const actions2 = store.assessments.listActionItems(memberB.id);
      expect(actions2[0]!.status).toBe('completed');
      expect(actions2[0]!.userScheduleText).toBe('下周二上午');

      // 级联删除文档：单 SQL 清空所有子表且回收孤儿原件
      const vaultFileAbs = store.vault.resolveSafePath(firstIngest.document.vaultRelPath);
      expect(existsSync(vaultFileAbs)).toBe(true);
      expect(store.documents.deleteDocument('doc-1')).toBe(true);
      expect(existsSync(vaultFileAbs)).toBe(false);
      expect(store.facts.listLabResults(memberB.id)).toHaveLength(0);
      expect(store.jobs.listExtractionJobs('doc-1')).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
