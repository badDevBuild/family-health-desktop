import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChunkExtractionOutputSchema,
  EXTRACTION_PROMPT_VERSION,
  MemberAssessmentDraftV4Schema
} from '@engine';
import { createSchedulerStoreAdapter, openV4HealthStore, V4_TABLE_NAMES } from './index.js';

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

describe('V4 15表 SQLite Schema、Vault 保险箱、行内微调、行动项状态继承、多会话对话与级联删除', () => {
  it('建表严格收敛至 15 张表、启用 WAL 与 FK、限制 0o600 权限且阻断目录穿越', () => {
    const store = createTempStore();
    try {
      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual([...V4_TABLE_NAMES].sort());
      expect(tables).toHaveLength(15);

      expect((store.db.pragma('journal_mode', { simple: true }) as string).toLowerCase()).toBe('wal');
      expect(store.db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(store.db.pragma('user_version', { simple: true })).toBe(3);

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

  it('改归属复用缓存时忽略仅用于跨批缝合的 ::seam-fuse 切片并在完整覆盖下叠加缝合成果，缺页则退回 queued', () => {
    const store = createTempStore();
    try {
      const m1 = store.members.createMember({ displayName: '张三', relation: '本人' });
      const m2 = store.members.createMember({ displayName: '李四', relation: '配偶' });

      const emptyPdf = Buffer.from('%PDF-1.4\n%fake');
      const { document } = store.documents.ingestDocument({
        id: 'doc-seam-reuse',
        memberId: m1.id,
        displayName: 'report.pdf',
        bytes: emptyPdf
      });
      store.db.prepare("UPDATE documents SET page_count = 4, status = 'needs_member' WHERE id = ?").run(document.id);

      const makeOut = (labs: Array<{ rawName: string; pageNumber: number; valueText: string; needsAttention?: boolean; attentionReason?: string | null }>) =>
        ChunkExtractionOutputSchema.parse({
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'checkup',
            title: '四页体检',
            organization: null,
            department: null,
            examDate: '2026-04-10',
            reportDate: null,
            patientName: '李四',
            patientGender: null,
            patientAge: null
          },
          labResults: labs.map((l) => ({
            rawName: l.rawName,
            valueText: l.valueText,
            numericValue: null,
            comparator: null,
            unit: null,
            refLow: null,
            refHigh: null,
            refText: null,
            abnormalFlag: l.needsAttention ? 'unknown' : 'normal',
            examDate: '2026-04-10',
            specimen: '血清',
            method: null,
            pageNumber: l.pageNumber,
            regionHint: null,
            needsAttention: Boolean(l.needsAttention),
            attentionReason: l.attentionReason ?? null
          })),
          clinicalFindings: []
        });

      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 1,
        endPage: 2,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([
          { rawName: '白细胞', pageNumber: 1, valueText: '6.2' },
          { rawName: '血糖', pageNumber: 2, valueText: '待核对', needsAttention: true, attentionReason: '跨页截断' }
        ])
      });
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 3,
        endPage: 4,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '肌酐', pageNumber: 4, valueText: '70' }])
      });
      // seam-fuse 晚于主批写入
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main::seam-fuse',
        startPage: 2,
        endPage: 3,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '血糖', pageNumber: 2, valueText: '5.1' }])
      });
      store.db.prepare("UPDATE extraction_chunks SET updated_at = '2026-04-10T10:00:00.000Z' WHERE document_id = ? AND model_id = 'm-main' AND start_page = 1").run(document.id);
      store.db.prepare("UPDATE extraction_chunks SET updated_at = '2026-04-10T10:00:01.000Z' WHERE document_id = ? AND model_id = 'm-main' AND start_page = 3").run(document.id);
      store.db.prepare("UPDATE extraction_chunks SET updated_at = '2026-04-10T10:00:05.000Z' WHERE document_id = ? AND model_id = 'm-main::seam-fuse'").run(document.id);

      const res = store.documents.reassignDocumentMember(document.id, m2.id);
      expect(res.reusedChunks).toBe(true);
      const labs = store.facts.listLabResults(m2.id);
      expect(labs.map((l) => `${l.rawName}:${l.valueText}`).sort()).toEqual(['白细胞:6.2', '肌酐:70', '血糖:5.1']);

      // 若缓存区间存在重叠 ([1,2] 与 [1,3] 与 [4,4])，改归属优先选出互不重叠覆盖 [1,3]+[4,4]，绝不重复落库第 1、2 页
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 1,
        endPage: 3,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '白细胞', pageNumber: 1, valueText: '6.2' }])
      });
      store.db.prepare("UPDATE extraction_chunks SET updated_at = '2026-04-10T10:00:02.000Z' WHERE document_id = ? AND model_id = 'm-main' AND start_page = 1 AND end_page = 3").run(document.id);
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 4,
        endPage: 4,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '肌酐', pageNumber: 4, valueText: '70' }])
      });
      const dedupedOverlapRes = store.documents.reassignDocumentMember(document.id, m2.id);
      expect(dedupedOverlapRes.reusedChunks).toBe(true);
      // 选用不重叠最小覆盖 [1,3]+[4,4] 再叠加 seam-fuse，绝不把 [1,2] 的白细胞与 [1,3] 的白细胞重复写入两份
      const labsAfterDedup = store.facts.listLabResults(m2.id);
      expect(labsAfterDedup.filter((l) => l.rawName === '白细胞')).toHaveLength(1);
      expect(labsAfterDedup.map((l) => l.rawName).sort()).toEqual(['白细胞', '肌酐', '血糖']);

      // 若缺少第 1~2 页主缓存且无互不重叠完整覆盖（如仅留 [1,2] 与 [2,4]），不得伪装整份复用
      store.db.prepare("DELETE FROM extraction_chunks WHERE document_id = ? AND model_id = 'm-main'").run(document.id);
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 1,
        endPage: 2,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '白细胞', pageNumber: 1, valueText: '6.2' }])
      });
      store.documents.saveCachedChunk({
        documentId: document.id,
        sourceSha256: document.sha256,
        modelId: 'm-main',
        startPage: 2,
        endPage: 4,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        output: makeOut([{ rawName: '肌酐', pageNumber: 4, valueText: '70' }])
      });
      const incompleteRes = store.documents.reassignDocumentMember(document.id, m1.id);
      expect(incompleteRes.reusedChunks).toBe(false);
      expect(incompleteRes.document.status).toBe('queued');
    } finally {
      store.close();
    }
  });

  it('updateLabResult 修改已换算单位项目的数值时不二次换算既有的参考区间上下限', () => {
    const store = createTempStore();
    try {
      const m1 = store.members.createMember({ displayName: '张三', relation: '本人' });
      const { document } = store.documents.ingestDocument({
        id: 'doc-conv',
        memberId: m1.id,
        displayName: 'glu.pdf',
        bytes: Buffer.from('%PDF-1.4\n%conv')
      });
      store.db.prepare(`
        INSERT INTO lab_results (
          id, document_id, member_id, raw_name, canonical_code, display_name, system_id,
          value_text, numeric_value, unit, normalized_value, normalized_unit, converted_from_unit,
          ref_low, ref_high, ref_text, abnormal_flag, exam_date, specimen, page_number,
          needs_attention, user_edited, created_at, updated_at
        ) VALUES (
          'lab-mgdl', ?, ?, '空腹血糖', 'metabolic-fasting-glucose', '空腹血糖', 'endocrine_metabolic',
          '100', 100, 'mg/dL', 5.55, 'mmol/l', 'mg/dl',
          3.89, 6.105, '3.89 - 6.105', 'normal', '2026-03-10', '血清', 1,
          1, 0, '2026-03-10', '2026-03-10'
        )
      `).run(document.id, m1.id);

      const updated = store.facts.updateLabResult('lab-mgdl', {
        valueText: '108',
        numericValue: 108,
        unit: 'mg/dl',
        abnormalFlag: 'normal'
      });
      expect(updated.refLow).toBeCloseTo(3.89, 2);
      expect(updated.refHigh).toBeCloseTo(6.105, 3);
      expect(updated.refText).toBe('3.89 - 6.105');
      expect(updated.normalizedValue).toBeCloseTo(108 / 18.018, 2);
      expect(updated.abnormalFlag).toBe('normal');

      // 即使调用方传入过时 abnormalFlag='normal'，将 108 mg/dL 改为 180 mg/dL（~9.99 mmol/L > 6.105）后仍自动重判为 high
      const escalated = store.facts.updateLabResult('lab-mgdl', {
        valueText: '180',
        numericValue: 180,
        unit: 'mg/dL',
        abnormalFlag: 'normal'
      });
      expect(escalated.abnormalFlag).toBe('high');

      // 单侧更新已换算记录的上限（refHigh=120 mg/dL -> ~6.66 mmol/L）不得对既已换算的另一侧下限（3.89）二次换算
      const oneSidedUpdate = store.facts.updateLabResult('lab-mgdl', {
        refHigh: 120,
        unit: 'mg/dL'
      });
      expect(oneSidedUpdate.refLow).toBeCloseTo(3.89, 2);
      expect(oneSidedUpdate.refHigh).toBeCloseTo(120 / 18.018, 2);
      expect(oneSidedUpdate.refText).toContain('3.89');

      // 比较符区间判定：<180 面对上界 <150 属于不确定区间（unknown），绝不能按精确值 180 判高；<100 才为 normal，>180 为 high
      const ltHighAmbiguous = store.facts.updateLabResult('lab-mgdl', {
        valueText: '<180',
        unit: 'mmol/L',
        refLow: null,
        refHigh: 150,
        refText: '<150'
      });
      expect(ltHighAmbiguous.numericValue).toBe(180);
      expect(ltHighAmbiguous.comparator).toBe('lt');
      expect(ltHighAmbiguous.abnormalFlag).toBe('unknown');

      const ltSafeNormal = store.facts.updateLabResult('lab-mgdl', {
        valueText: '<100',
        unit: 'mmol/L',
        refLow: null,
        refHigh: 150,
        refText: '<150'
      });
      expect(ltSafeNormal.abnormalFlag).toBe('normal');

      const gtHighFlag = store.facts.updateLabResult('lab-mgdl', {
        valueText: '>180',
        unit: 'mmol/L',
        refLow: null,
        refHigh: 150,
        refText: '<150'
      });
      expect(gtHighFlag.abnormalFlag).toBe('high');

      // 严格上限 '<5' 在只改日期时不得改写为 '<=5'，且边界值 5 仍保持 'high'
      const strictPre = store.facts.updateLabResult('lab-mgdl', {
        valueText: '5',
        unit: 'mmol/L',
        refLow: null,
        refHigh: 5,
        refText: '<5',
        examDate: '2026-03-01'
      });
      expect(strictPre.refText).toBe('<5');
      expect(strictPre.abnormalFlag).toBe('high');
      const strictDateOnly = store.facts.updateLabResult('lab-mgdl', {
        examDate: '2026-04-02'
      });
      expect(strictDateOnly.refText).toBe('<5');
      expect(strictDateOnly.abnormalFlag).toBe('high');

      // 当既有记录为 normal 时，修改数值并清空参考区间（即使传入原 normal 标记），绝不保留过时的“正常”标记，且同步去掉 '<' 比较符
      store.facts.updateLabResult('lab-mgdl', {
        valueText: '90',
        numericValue: 90,
        unit: 'mg/dL',
        refLow: 3.89,
        refHigh: 6.105,
        refText: '3.89 - 6.105',
        abnormalFlag: 'normal'
      });
      store.db.prepare("UPDATE lab_results SET comparator = 'lt', value_text = '<90' WHERE id = 'lab-mgdl'").run();
      const clearedRef = store.facts.updateLabResult('lab-mgdl', {
        valueText: '180',
        numericValue: 180,
        unit: 'mmol/L',
        refLow: null,
        refHigh: null,
        refText: null,
        abnormalFlag: 'normal'
      });
      expect(clearedRef.abnormalFlag).toBe('unknown');
      expect(clearedRef.comparator).toBeNull();
    } finally {
      store.close();
    }
  });

  it('旧归属提取回包绝不撤销或标坏新任务（含 A->B 与 A->B->A），waiting_auth 复位提取中状态，且综合任务拒绝过期快照并在失败时补排新版', () => {
    const store = createTempStore();
    try {
      const m1 = store.members.createMember({ displayName: '张三', relation: '本人' });
      const m2 = store.members.createMember({ displayName: '李四', relation: '配偶' });
      const { document } = store.documents.ingestDocument({
        id: 'doc-race',
        memberId: m1.id,
        displayName: 'race.pdf',
        bytes: Buffer.from('%PDF-1.4\n%race')
      });
      const claimedOld = store.jobs.claimNextExtractionJobs('w-old', 1, 60_000)[0]!;
      expect(claimedOld.documentId).toBe(document.id);

      // 改归成员李四后：旧任务即使触发 failExtractionJob，也不得把已归属新成员的文档标为 failed
      const reassignRes = store.documents.reassignDocumentMember(document.id, m2.id);
      expect(reassignRes.document.memberId).toBe(m2.id);
      expect(
        store.jobs.failExtractionJob(claimedOld.id, document.id, 1, 'OLD_ERR', '旧失败', {
          leaseOwner: 'w-old',
          attemptCount: claimedOld.attemptCount
        })
      ).toBe(false);
      expect(store.documents.getDocument(document.id)?.status).toBe('queued');

      // 若接着执行 B -> A 改回原成员并用 adapter 拦截旧 jobId（A->B->A），也严禁旧任务回包覆盖或落库
      const schedulerStore = createSchedulerStoreAdapter(store);
      const backToA = store.documents.reassignDocumentMember(document.id, m1.id);
      expect(backToA.document.memberId).toBe(m1.id);
      const staleAdapterRes = schedulerStore.commitExtractionSuccess({
        jobId: claimedOld.id,
        documentId: document.id,
        expectedMemberId: m1.id,
        leaseOwner: 'w-old',
        attemptCount: claimedOld.attemptCount,
        callsMadeDelta: 1,
        result: {
          documentId: document.id,
          isMedicalDocument: true,
          nonMedicalReason: null,
          pageCount: 1,
          preparationWarnings: [],
          documentMeta: {
            docType: 'lab',
            title: '旧回包',
            organization: null,
            department: null,
            examDate: '2026-03-10',
            reportDate: null,
            patientName: '张三',
            patientGender: null,
            patientAge: null
          },
          labResults: [{
            rawName: '肌酐',
            valueText: '80',
            numericValue: 80,
            comparator: null,
            unit: 'umol/L',
            refLow: null,
            refHigh: 104,
            refText: '<104',
            abnormalFlag: 'normal',
            examDate: '2026-03-10',
            specimen: '血清',
            method: null,
            pageNumber: 1,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '张三',
            reportedNames: ['张三'],
            matchedMemberId: m1.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(staleAdapterRes.applied).toBe(false);
      expect(store.facts.listLabResults(m1.id)).toEqual([]);

      // 同一文档租约过期后（即使尚未被后台回收），旧 worker 既不能靠心跳续活租约，也不能直接把报告写成 ready；被 w-lease-2 重领后旧轮次的返错/写库/分片缓存亦全部拦截
      const claimedAttempt1 = store.jobs.claimNextExtractionJobs('w-lease-1', 1, 1)[0]!;
      expect(claimedAttempt1.attemptCount).toBe(1);
      const expiredPastIso = new Date(Date.now() - 5_000).toISOString();
      store.db.prepare('UPDATE extraction_jobs SET lease_expires_at = ? WHERE id = ?').run(expiredPastIso, claimedAttempt1.id);
      // 尚未执行 requeueExpiredExtractionLeases 的空窗期内：心跳与提交全部被拒，文档绝不会变 ready
      expect(store.jobs.renewExtractionLease(claimedAttempt1.id, 'w-lease-1', 60_000, claimedAttempt1.attemptCount)).toBe(false);
      expect(schedulerStore.hasActiveExtractionLease?.(claimedAttempt1.id, 'w-lease-1', claimedAttempt1.attemptCount)).toBe(false);
      const expiredPreReclaimCommit = schedulerStore.commitExtractionSuccess({
        jobId: claimedAttempt1.id,
        documentId: document.id,
        expectedMemberId: m1.id,
        leaseOwner: 'w-lease-1',
        attemptCount: claimedAttempt1.attemptCount,
        callsMadeDelta: 1,
        result: {
          documentId: document.id,
          isMedicalDocument: true,
          nonMedicalReason: null,
          pageCount: 1,
          preparationWarnings: [],
          documentMeta: {
            docType: 'lab',
            title: '空窗期过期回包',
            organization: null,
            department: null,
            examDate: '2026-03-10',
            reportDate: null,
            patientName: '张三',
            patientGender: null,
            patientAge: null
          },
          labResults: [],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '张三',
            reportedNames: ['张三'],
            matchedMemberId: m1.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(expiredPreReclaimCommit.applied).toBe(false);
      expect(expiredPreReclaimCommit.reassigned).toBe(false);
      expect(store.documents.getDocument(document.id)?.status).toBe('extracting');

      const futureIso = new Date(Date.now() + 60_000).toISOString();
      expect(store.jobs.requeueExpiredExtractionLeases(futureIso)).toBe(1);
      const claimedAttempt2 = store.jobs.claimNextExtractionJobs('w-lease-2', 1, 60_000)[0]!;
      expect(claimedAttempt2.id).toBe(claimedAttempt1.id);
      expect(claimedAttempt2.attemptCount).toBe(2);
      expect(schedulerStore.hasActiveExtractionLease?.(claimedAttempt1.id, 'w-lease-1', claimedAttempt1.attemptCount)).toBe(false);
      const lateAttempt1Commit = schedulerStore.commitExtractionSuccess({
        jobId: claimedAttempt1.id,
        documentId: document.id,
        expectedMemberId: m1.id,
        leaseOwner: 'w-lease-1',
        attemptCount: claimedAttempt1.attemptCount,
        callsMadeDelta: 1,
        result: {
          documentId: document.id,
          isMedicalDocument: true,
          nonMedicalReason: null,
          pageCount: 1,
          preparationWarnings: [],
          documentMeta: {
            docType: 'lab',
            title: '过期租约旧回包',
            organization: null,
            department: null,
            examDate: '2026-03-10',
            reportDate: null,
            patientName: '张三',
            patientGender: null,
            patientAge: null
          },
          labResults: [],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '张三',
            reportedNames: ['张三'],
            matchedMemberId: m1.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(lateAttempt1Commit.applied).toBe(false);
      expect(lateAttempt1Commit.reassigned).toBe(false);
      expect(store.jobs.listExtractionJobs(document.id).find((j) => j.id === claimedAttempt2.id)?.status).toBe('running');
      expect(
        store.jobs.completeExtractionJob(claimedAttempt1.id, 1, {
          leaseOwner: 'w-lease-1',
          attemptCount: claimedAttempt1.attemptCount
        })
      ).toBe(false);
      expect(
        store.jobs.failExtractionJob(claimedAttempt1.id, document.id, 1, 'LATE_ERR', '过期失败', {
          leaseOwner: 'w-lease-1',
          attemptCount: claimedAttempt1.attemptCount
        })
      ).toBe(false);

      // 当前合法持有人 w-lease-2 (attempt 3) 提交成功后，租约完整收口
      const validAttempt2Commit = schedulerStore.commitExtractionSuccess({
        jobId: claimedAttempt2.id,
        documentId: document.id,
        expectedMemberId: m1.id,
        leaseOwner: 'w-lease-2',
        attemptCount: claimedAttempt2.attemptCount,
        callsMadeDelta: 1,
        result: {
          documentId: document.id,
          isMedicalDocument: true,
          nonMedicalReason: null,
          pageCount: 1,
          preparationWarnings: [],
          documentMeta: {
            docType: 'lab',
            title: '有效租约提交',
            organization: null,
            department: null,
            examDate: '2026-03-10',
            reportDate: null,
            patientName: '张三',
            patientGender: null,
            patientAge: null
          },
          labResults: [],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '张三',
            reportedNames: ['张三'],
            matchedMemberId: m1.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(validAttempt2Commit.applied).toBe(true);

      // parkExtractionWaitingAuth 立刻释放文档的 extracting 转圈状态为 queued
      const docAuth = store.documents.ingestDocument({
        id: 'doc-auth-release',
        memberId: m1.id,
        displayName: 'auth.pdf',
        bytes: Buffer.from('%PDF-1.4\n%auth')
      }).document;
      const activeJobB = store.jobs.claimNextExtractionJobs('w-auth', 1, 60_000)[0]!;
      expect(store.documents.getDocument(docAuth.id)?.status).toBe('extracting');
      expect(
        store.jobs.parkExtractionWaitingAuth(activeJobB.id, 1, 'auth_failed', '密钥无效', {
          leaseOwner: 'w-auth',
          attemptCount: activeJobB.attemptCount
        })
      ).toBe(true);
      expect(store.documents.getDocument(docAuth.id)?.status).toBe('queued');

      // 综合任务租约过期后（即使尚未被回收）无法靠心跳续租也不能发布快照；被回收回到 queued 后旧 worker 同样不得发布快照
      store.jobs.scheduleDebouncedAssessment(m2.id, 1, 0);
      const assessJob = store.jobs.claimDueAssessmentJobs('w-assess-1', 1, 1)[0]!;
      store.db.prepare('UPDATE assessment_jobs SET lease_expires_at = ? WHERE id = ?').run(expiredPastIso, assessJob.id);
      expect(store.jobs.renewAssessmentLease(assessJob.id, 'w-assess-1', 60_000, assessJob.attemptCount)).toBe(false);
      const preReclaimAssessPub = schedulerStore.publishAssessmentSuccess({
        jobId: assessJob.id,
        memberId: m2.id,
        leaseOwner: 'w-assess-1',
        attemptCount: assessJob.attemptCount,
        basedOnDataVersion: 1,
        callsMadeDelta: 1,
        assessModelId: 'm',
        snapshot: {
          version: 1,
          publishedAt: '2026-04-01T00:00:00Z',
          reviewStatus: 'verified_passed',
          draft: { overview: { headline: '过期空窗快照', summary: '应被拒绝', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
          callsMade: 1,
          safetyRemovedCount: 0
        },
        sourceRefMap: {},
        noteRefMap: {}
      });
      expect(preReclaimAssessPub).toEqual({ published: false, applied: false });
      expect(store.assessments.getPublishedSnapshot(m2.id)).toBeNull();
      expect(store.jobs.requeueExpiredAssessmentLeases(futureIso)).toBe(1);
      const staleQueuedPub = schedulerStore.publishAssessmentSuccess({
        jobId: assessJob.id,
        memberId: m2.id,
        leaseOwner: 'w-assess-1',
        attemptCount: assessJob.attemptCount,
        basedOnDataVersion: 1,
        callsMadeDelta: 1,
        assessModelId: 'm',
        snapshot: {
          version: 1,
          publishedAt: '2026-04-01T00:00:00Z',
          reviewStatus: 'verified_passed',
          draft: { overview: { headline: '租约失效快照', summary: '应被拒绝', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
          callsMade: 1,
          safetyRemovedCount: 0
        },
        sourceRefMap: {},
        noteRefMap: {}
      });
      expect(staleQueuedPub).toEqual({ published: false, applied: false });
      expect(store.assessments.getPublishedSnapshot(m2.id)).toBeNull();

      // 重新领取后若版本推进到 2，先验发布版本 1 应跳过 publishSnapshot 并直接补排版本 2
      const assessAttempt2 = store.jobs.claimDueAssessmentJobs('w-assess-1b', 1, 60_000)[0]!;
      store.jobs.scheduleDebouncedAssessment(m2.id, 2, 0);
      const pubRes = schedulerStore.publishAssessmentSuccess({
        jobId: assessAttempt2.id,
        memberId: m2.id,
        leaseOwner: 'w-assess-1b',
        attemptCount: assessAttempt2.attemptCount,
        basedOnDataVersion: 1,
        callsMadeDelta: 1,
        assessModelId: 'm',
        snapshot: {
          version: 1,
          publishedAt: '2026-04-01T00:00:00Z',
          reviewStatus: 'verified_passed',
          draft: { overview: { headline: '过期', summary: '过期', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
          callsMade: 1,
          safetyRemovedCount: 0
        },
        sourceRefMap: {},
        noteRefMap: {}
      });
      expect(pubRes).toEqual({ published: false, applied: true });
      expect(store.assessments.getPublishedSnapshot(m2.id)).toBeNull();

      // 迟到的 failAssessmentJob 绝不得把已成功的综合任务反写成 failed
      expect(
        store.jobs.failAssessmentJob(
          assessAttempt2.id,
          1,
          'LATE_FAIL',
          '迟到失败',
          { leaseOwner: 'w-assess-1b', attemptCount: assessAttempt2.attemptCount },
          1
        )
      ).toBe(false);
      expect(store.jobs.listAssessmentJobs(m2.id).find((j) => j.id === assessAttempt2.id)?.status).toBe('succeeded');

      const assessJobV2 = store.jobs.claimDueAssessmentJobs('w-assess-2', 1, 60_000)[0]!;
      // 若期间又更新至版本 3 且本轮终态 failed，仍必须补排版本 3 排队任务
      store.jobs.scheduleDebouncedAssessment(m2.id, 3, 0);
      expect(
        store.jobs.failAssessmentJob(
          assessJobV2.id,
          1,
          'REVIEW_REJECTED',
          '复核未通过',
          { leaseOwner: 'w-assess-2', attemptCount: assessJobV2.attemptCount },
          2
        )
      ).toBe(true);
      const queuedV3 = store.jobs.listAssessmentJobs(m2.id).filter((j) => j.status === 'queued');
      expect(queuedV3).toHaveLength(1);
      expect(queuedV3[0]!.triggerDataVersion).toBeGreaterThanOrEqual(3);
    } finally {
      store.close();
    }
  });

  it('savePreparedPages / saveCachedChunk 在事务内复核租约围栏，且成功提交严格遵循先认领完成再写库（Claim-First）', async () => {
    const store = createTempStore();
    try {
      const m = store.members.createMember({ displayName: '王五', relation: '父亲' });
      const { document } = store.documents.ingestDocument({
        id: 'doc-claim-first',
        memberId: m.id,
        displayName: 'claim-first.pdf',
        bytes: Buffer.from('%PDF-1.4\n%claim-first')
      });
      const schedulerStore = createSchedulerStoreAdapter(store);
      const job = store.jobs.claimNextExtractionJobs('w-cf-1', 1, 60_000)[0]!;

      const tempImgDir = mkdtempSync(join(tmpdir(), 'v4-prep-img-'));
      tempDirs.push(tempImgDir);
      const imgPath = join(tempImgDir, 'page1.png');
      writeFileSync(imgPath, Buffer.from('png-placeholder'));
      const prepared = {
        documentId: document.id,
        displayName: 'claim-first.pdf',
        kind: 'pdf' as const,
        sha256: document.sha256,
        pageCount: 1,
        batches: [],
        warnings: [],
        pages: [{
          pageNumber: 1,
          sourcePageNumber: 1,
          sliceIndex: 0,
          imagePath: imgPath,
          mediaType: 'image/png' as const,
          width: 100,
          height: 100,
          byteSize: 15,
          isOverlapSlice: false,
          nativeText: '空腹血糖 6.5 mmol/L'
        }]
      };

      // 1) 先提交一版合法页预览并记录物理文件；模拟第二次写预览在复制阶段失租：必须抛出异常且不得覆盖旧页字节，暂存 rev 目录同步清理
      const origImgPath = join(tempImgDir, 'orig-v1.png');
      writeFileSync(origImgPath, Buffer.from('ORIGINAL-BYTES-V1'));
      const committedPages = store.documents.savePreparedPages(document.id, {
        ...prepared,
        pages: [{ ...prepared.pages[0]!, imagePath: origImgPath }]
      });
      expect(committedPages).toHaveLength(1);
      const committedAbsPath = store.vault.resolveSafePath(committedPages[0]!.imageRelPath);
      expect(readFileSync(committedAbsPath).toString('utf8')).toBe('ORIGINAL-BYTES-V1');

      const corruptImgPath = join(tempImgDir, 'corrupt-v2.png');
      writeFileSync(corruptImgPath, Buffer.from('CORRUPT-STALE-V2'));
      let checks = 0;
      expect(() =>
        store.documents.savePreparedPages(
          document.id,
          {
            ...prepared,
            pages: [{ ...prepared.pages[0]!, imagePath: corruptImgPath }]
          },
          () => {
            checks += 1;
            return checks === 1;
          }
        )
      ).toThrow('WORKER_LEASE_LOST');
      const pagesAfterAbort = store.documents.listDocumentPages(document.id);
      expect(pagesAfterAbort).toHaveLength(1);
      expect(pagesAfterAbort[0]!.imageRelPath).toBe(committedPages[0]!.imageRelPath);
      expect(readFileSync(committedAbsPath).toString('utf8')).toBe('ORIGINAL-BYTES-V1');
      expect(store.documents.getDocument(document.id)?.pageCount).toBe(1);
      expect(readdirSync(join(store.vault.pagesDir, document.id)).filter((e) => e.startsWith('rev-'))).toHaveLength(1);

      // 2) 租约失效后调用 adapter.savePreparedPages / saveCachedChunk 均被拒绝且保持已提交快照不变
      expect(() =>
        schedulerStore.savePreparedPages(
          document.id,
          {
            ...prepared,
            pages: [{ ...prepared.pages[0]!, imagePath: corruptImgPath }]
          },
          {
            jobId: job.id,
            leaseOwner: 'wrong-worker',
            attemptCount: job.attemptCount
          }
        )
      ).toThrow('WORKER_LEASE_LOST');
      const staleChunk = ChunkExtractionOutputSchema.parse({
        isMedicalDocument: true,
        documentMeta: { docType: 'lab', title: '失租分片', examDate: '2026-04-02' },
        labResults: [],
        clinicalFindings: []
      });
      await expect(
        schedulerStore.saveCachedChunk!(
          {
            documentId: document.id,
            sourceSha256: document.sha256,
            modelId: 'm',
            promptVersion: EXTRACTION_PROMPT_VERSION,
            startPage: 1,
            endPage: 1,
            output: staleChunk
          },
          { jobId: job.id, leaseOwner: 'wrong-worker', attemptCount: job.attemptCount }
        )
      ).rejects.toThrow('WORKER_LEASE_LOST');
      expect(store.documents.listDocumentPages(document.id).map((p) => p.imageRelPath)).toEqual([
        committedPages[0]!.imageRelPath
      ]);
      expect(readFileSync(committedAbsPath).toString('utf8')).toBe('ORIGINAL-BYTES-V1');
      expect(
        store.documents.listCachedChunks({
          documentId: document.id,
          sourceSha256: document.sha256,
          modelId: 'm',
          promptVersion: EXTRACTION_PROMPT_VERSION
        })
      ).toEqual([]);

      // 3) 正常提交验证：completeExtractionJob / completeAssessmentJob 均先于业务表写入执行
      const callOrder: string[] = [];
      const origCompleteExtract = store.jobs.completeExtractionJob.bind(store.jobs);
      const origCommitExtract = store.documents.commitExtractionResult.bind(store.documents);
      vi.spyOn(store.jobs, 'completeExtractionJob').mockImplementation((...args) => {
        callOrder.push('completeExtractionJob');
        return origCompleteExtract(...args);
      });
      vi.spyOn(store.documents, 'commitExtractionResult').mockImplementation((...args) => {
        callOrder.push('commitExtractionResult');
        return origCommitExtract(...args);
      });

      const extractRes = schedulerStore.commitExtractionSuccess({
        jobId: job.id,
        documentId: document.id,
        expectedMemberId: m.id,
        leaseOwner: 'w-cf-1',
        attemptCount: job.attemptCount,
        callsMadeDelta: 1,
        result: {
          documentId: document.id,
          isMedicalDocument: true,
          nonMedicalReason: null,
          pageCount: 1,
          preparationWarnings: [],
          documentMeta: {
            docType: 'lab',
            title: '先认领测试',
            organization: null,
            department: null,
            examDate: '2026-04-02',
            reportDate: null,
            patientName: '王五',
            patientGender: null,
            patientAge: null
          },
          labResults: [{
            rawName: '空腹血糖',
            valueText: '6.5',
            numericValue: 6.5,
            comparator: null,
            unit: 'mmol/L',
            refLow: 3.9,
            refHigh: 6.1,
            refText: '3.9-6.1',
            abnormalFlag: 'high',
            examDate: '2026-04-02',
            specimen: '静脉血',
            method: null,
            pageNumber: 1,
            regionHint: null,
            needsAttention: false,
            attentionReason: null
          }],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '王五',
            reportedNames: ['王五'],
            matchedMemberId: m.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });
      expect(extractRes.applied).toBe(true);
      expect(callOrder).toEqual(['completeExtractionJob', 'commitExtractionResult']);

      store.jobs.scheduleDebouncedAssessment(m.id, extractRes.memberDataVersion, 0);
      const assessJob = store.jobs.claimDueAssessmentJobs('w-cf-assess', 1, 60_000)[0]!;
      const origCompleteAssess = store.jobs.completeAssessmentJob.bind(store.jobs);
      const origPublishAssess = store.assessments.publishSnapshot.bind(store.assessments);
      vi.spyOn(store.jobs, 'completeAssessmentJob').mockImplementation((...args) => {
        callOrder.push('completeAssessmentJob');
        return origCompleteAssess(...args);
      });
      vi.spyOn(store.assessments, 'publishSnapshot').mockImplementation((...args) => {
        callOrder.push('publishSnapshot');
        return origPublishAssess(...args);
      });

      const publishRes = schedulerStore.publishAssessmentSuccess({
        jobId: assessJob.id,
        memberId: m.id,
        leaseOwner: 'w-cf-assess',
        attemptCount: assessJob.attemptCount,
        basedOnDataVersion: extractRes.memberDataVersion,
        callsMadeDelta: 1,
        assessModelId: 'm',
        snapshot: {
          version: 1,
          publishedAt: '2026-04-02T00:00:00Z',
          reviewStatus: 'verified_passed',
          draft: { overview: { headline: '先认领综合', summary: '血糖偏高', limitations: [] }, systems: [], crossSystemInsights: [], actions: [] },
          callsMade: 1,
          safetyRemovedCount: 0
        },
        sourceRefMap: {},
        noteRefMap: {}
      });
      expect(publishRes).toEqual({ published: true, applied: true });
      expect(callOrder.slice(-2)).toEqual(['completeAssessmentJob', 'publishSnapshot']);
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });

  it('getRenormalizedLabResults 对已换算历史行绝不二次换算，且语义归并缓存读写不破坏 13 张表红线', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-store-renorm-'));
    tempDirs.push(dir);
    const store = openV4HealthStore({ workspaceDir: dir });
    try {
      const m = store.members.createMember({ displayName: '测试成员丙', relation: '家人' });
      const pdfA = join(dir, 'a.pdf');
      writeFileSync(pdfA, '%PDF-1.4 sample');
      const { document } = store.documents.ingestDocument({ memberId: m.id, filePath: pdfA, displayName: 'a.pdf' });

      store.documents.commitExtractionResult({
        documentId: document.id,
        expectedMemberId: m.id,
        result: {
          documentId: document.id,
          pageCount: 1,
          preparationWarnings: [],
          isMedicalDocument: true,
          nonMedicalReason: null,
          documentMeta: {
            docType: 'lab',
            title: '历史检验',
            organization: '测试医院',
            department: null,
            examDate: '2026-02-01',
            reportDate: null,
            patientName: '测试成员丙',
            patientGender: null,
            patientAge: null
          },
          labResults: [
            // 已换算行（mg/dl -> mmol/l）：读时绝不能再乘一次换算倍率
            {
              rawName: '空腹血糖',
              valueText: '108',
              numericValue: 108,
              comparator: 'eq',
              unit: 'mg/dL',
              refLow: 70,
              refHigh: 110,
              refText: '70-110',
              abnormalFlag: 'normal',
              examDate: '2026-02-01',
              specimen: '血清',
              method: null,
              pageNumber: 1,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            },
            // 旧未映射写法 + m^2 变体
            {
              rawName: 'BMI(体重/身高的平方)',
              valueText: '24.16',
              numericValue: 24.16,
              comparator: 'eq',
              unit: 'kg/m^2',
              refLow: null,
              refHigh: null,
              refText: null,
              abnormalFlag: 'high',
              examDate: '2026-02-01',
              specimen: null,
              method: null,
              pageNumber: 1,
              regionHint: null,
              needsAttention: false,
              attentionReason: null
            }
          ],
          clinicalFindings: [],
          identityResolution: {
            status: 'matched',
            reportedName: '测试成员丙',
            reportedNames: ['测试成员丙'],
            matchedMemberId: m.id,
            reason: null
          },
          needsAttentionCount: 0,
          callsMade: 1,
          chunksCompleted: 1
        }
      });

      // 模拟历史旧库中 BMI 尚未命中词典的原始行
      store.db.prepare("UPDATE lab_results SET canonical_code = NULL, normalized_unit = 'kg/m^2' WHERE raw_name = 'BMI(体重/身高的平方)'").run();

      const renormed = store.facts.getRenormalizedLabResults(m.id);
      const glu = renormed.find((r) => r.rawName === '空腹血糖')!;
      expect(glu.convertedFromUnit).toBe('mg/dl');
      expect(glu.normalizedUnit).toBe('mmol/l');
      expect(glu.normalizedValue).toBeCloseTo(5.99, 2);

      const bmi = renormed.find((r) => r.rawName === 'BMI(体重/身高的平方)')!;
      expect(bmi.canonicalCode).toBe('vital-bmi');
      expect(bmi.normalizedUnit).toBe('kg/m2');

      store.facts.saveSemanticLabMergeCache(m.id, {
        version: 'lab-semantic-merge-v1',
        fingerprint: 'fp-demo',
        updatedAt: '2026-02-01T00:00:00Z',
        modelId: 'mock-m',
        rules: []
      });
      expect(store.facts.getSemanticLabMergeCache(m.id)?.fingerprint).toBe('fp-demo');

      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual([...V4_TABLE_NAMES].sort());
    } finally {
      store.close();
    }
  });

  it('ChatRepositoryV4 支持按成员隔离的多会话 CRUD、附件存储清理与启动恢复中断流', () => {
    const store = createTempStore();
    try {
      const m1 = store.members.createMember({ id: 'm-chat-1', displayName: '成员甲', relation: '本人' });
      const m2 = store.members.createMember({ id: 'm-chat-2', displayName: '成员乙', relation: '配偶' });

      const t1 = store.chat.createThread(m1.id, '肠胃不适咨询');
      const t2 = store.chat.createThread(m1.id, '饮食建议咨询');
      const tOther = store.chat.createThread(m2.id, '成员乙的咨询');

      expect(store.chat.listThreads(m1.id).map((t) => t.id)).toEqual(expect.arrayContaining([t1.id, t2.id]));
      expect(store.chat.listThreads(m1.id)).toHaveLength(2);
      expect(store.chat.listThreads(m2.id)).toHaveLength(1);

      const attRel = store.vault.storeChatAttachmentBuffer(t1.id, Buffer.from('png-mock'), '.png');
      expect(existsSync(store.vault.resolveSafePath(attRel))).toBe(true);

      const uMsg = store.chat.appendMessage({
        threadId: t1.id,
        memberId: m1.id,
        role: 'user',
        content: '帮我看下这盒药',
        attachments: [{ id: 'att-1', displayName: 'box.png', mimeType: 'image/png', relPath: attRel }],
        status: 'completed'
      });
      const aMsg = store.chat.appendMessage({
        threadId: t1.id,
        memberId: m1.id,
        role: 'assistant',
        content: '生成中…',
        status: 'streaming'
      });
      expect(uMsg.attachments).toHaveLength(1);
      expect(store.chat.listMessages(t1.id)).toHaveLength(2);

      // 重启恢复中断中的 streaming 消息
      const recovered = store.chat.markInterruptedStreamsAborted();
      expect(recovered).toBe(1);
      expect(store.chat.getMessage(aMsg.id)?.status).toBe('aborted');

      // 删除 t1 同步级联删除消息与磁盘附图目录，且不影响 m2 的对话
      expect(store.chat.deleteThread(t1.id)).toBe(true);
      expect(existsSync(store.vault.resolveSafePath(attRel))).toBe(false);
      expect(store.chat.listMessages(t1.id)).toHaveLength(0);
      expect(store.chat.listThreads(m2.id).map((t) => t.id)).toEqual([tOther.id]);
    } finally {
      store.close();
    }
  });

  it('回归：复合外键防跨成员窜消息、v2→v3 迁移与高版本拒开、事务级联与清理队列重启补删', () => {
    const store = createTempStore();
    try {
      const m1 = store.members.createMember({ id: 'm-fk-1', displayName: '成员甲', relation: '本人' });
      const m2 = store.members.createMember({ id: 'm-fk-2', displayName: '成员乙', relation: '配偶' });

      const committed = store.chat.commitChatTurnPair({
        memberId: m1.id,
        threadId: null,
        newThreadId: 't-atomic-1',
        newThreadTitle: '血压提问',
        user: { content: '早起头晕', attachments: [], redFlagDetected: false },
        assistant: { modelId: 'm', redFlagDetected: false }
      });
      expect(committed.thread.id).toBe('t-atomic-1');
      expect(store.chat.listMessages('t-atomic-1', { limit: 1 })).toHaveLength(1);
      expect(store.chat.listMessages('t-atomic-1', { limit: 1 })[0]!.id).toBe(committed.assistantMessage.id);

      // 复合外键阻止跨成员写入 chat_messages
      expect(() =>
        store.chat.appendMessage({
          threadId: 't-atomic-1',
          memberId: m2.id,
          role: 'user',
          content: '越权消息',
          status: 'completed'
        })
      ).toThrow();

      // wrong memberId 无权获取或删除他人会话
      expect(store.chat.getThread('t-atomic-1', m2.id)).toBeNull();
      expect(store.chat.deleteThread('t-atomic-1', m2.id)).toBe(false);
      expect(store.chat.getThread('t-atomic-1', m1.id)).not.toBeNull();

      // 模拟清理失败写入 pending_chat_attachment_cleanups_v4 后，重启 store 自动补删残余目录
      const staleDir = store.vault.resolveSafePath('chat-attachments/t-orphan-dir');
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, 'leftover.jpg'), Buffer.from('jpg'));
      store.db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES ('pending_chat_attachment_cleanups_v4', ?, '2026-01-01T00:00:00Z')"
      ).run(JSON.stringify(['t-orphan-dir']));
      store.close();

      const reopened = openV4HealthStore({ workspaceDir: store.vault.workspaceDir });
      try {
        expect(existsSync(staleDir)).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }

    // 验证 schema v2 -> v3 迁移保留历史消息并启用复合 FK，以及高版本拒开
    const migDir = mkdtempSync(join(tmpdir(), 'v4-mig-v2-'));
    tempDirs.push(migDir);
    const dbPath = join(migDir, 'health-v4.db');
    const rawDb = new Database(dbPath);
    rawDb.pragma('foreign_keys = OFF');
    rawDb.exec(`
      CREATE TABLE members (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, relation TEXT NOT NULL DEFAULT '本人', birth_year INTEGER, gender_context TEXT, family_context_note TEXT, aliases_json TEXT NOT NULL DEFAULT '[]', archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO members (id, display_name, created_at, updated_at) VALUES ('m1', '测试甲', '2026-01-01', '2026-01-01'), ('m2', '测试乙', '2026-01-01', '2026-01-01');
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE, member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, role TEXT NOT NULL, content TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]', citations_json TEXT NOT NULL DEFAULT '[]', model_id TEXT, status TEXT NOT NULL DEFAULT 'completed', error_message TEXT, safety_flagged INTEGER NOT NULL DEFAULT 0, safety_notice TEXT, red_flag_detected INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES ('th-1', 'm1', '旧对话', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES ('th-orphan', 'm-missing', '无主孤儿对话', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO chat_messages (id, thread_id, member_id, role, content, created_at) VALUES ('msg-1', 'th-1', 'm1', 'user', '旧消息内容', '2026-01-01T00:00:00Z');
      INSERT INTO chat_messages (id, thread_id, member_id, role, content, created_at) VALUES ('msg-conflict', 'th-1', 'm2', 'user', '跨成员冲突历史消息', '2026-01-01T00:05:00Z');
      INSERT INTO chat_messages (id, thread_id, member_id, role, content, created_at) VALUES ('msg-orphan', 'th-orphan', 'm-missing', 'user', '无主线程消息', '2026-01-01T00:06:00Z');
    `);
    rawDb.pragma('user_version = 2');
    rawDb.close();

    const migrated = openV4HealthStore({ workspaceDir: migDir });
    try {
      expect(migrated.db.pragma('user_version', { simple: true })).toBe(3);
      expect(migrated.db.pragma('foreign_key_check')).toEqual([]);
      expect(migrated.chat.listMessages('th-1').map((m) => m.content)).toEqual(['旧消息内容']);
      expect(migrated.chat.getThread('th-orphan')).toBeNull();
      const quarantine = migrated.jobs.getSetting<Array<{
        orphanThreads?: Array<{ id: string }>;
        rows: Array<{ id: string; content: string }>;
      }>>(
        'v3_chat_migration_quarantine_v4'
      );
      expect(quarantine).toHaveLength(1);
      expect(quarantine![0]!.orphanThreads?.map((t) => t.id)).toEqual(['th-orphan']);
      expect(quarantine![0]!.rows.map((r) => r.content).sort()).toEqual(['无主线程消息', '跨成员冲突历史消息']);

      // commitChatTurnPair 事务内回读失败时整事务回滚，不留半提交线程或消息
      vi.spyOn(migrated.chat, 'getMessage').mockReturnValueOnce(null);
      expect(() =>
        migrated.chat.commitChatTurnPair({
          memberId: 'm1',
          newThreadTitle: '回滚事务测试',
          user: { content: '测试半提交', attachments: [], redFlagDetected: false },
          assistant: { modelId: 'mock', redFlagDetected: false }
        })
      ).toThrow(/CHAT_COMMIT_READBACK_FAILED/);
      expect(migrated.chat.listThreads('m1').some((t) => t.title === '回滚事务测试')).toBe(false);

      // updateMessage 事务内回读失败同样整体回滚，不留孤儿附件引用
      const origMsg = migrated.chat.getMessage('msg-1')!;
      vi.spyOn(migrated.chat, 'getMessage')
        .mockReturnValueOnce(origMsg)
        .mockReturnValueOnce(null);
      expect(() =>
        migrated.chat.updateMessage('msg-1', { content: '不应被部分提交的更新' })
      ).toThrow(/CHAT_UPDATE_READBACK_FAILED/);
      expect(migrated.chat.getMessage('msg-1')?.content).toBe('旧消息内容');

      expect(() =>
        migrated.chat.appendMessage({
          threadId: 'th-1',
          memberId: 'm2',
          role: 'user',
          content: '升级后禁止跨成员插入',
          status: 'completed'
        })
      ).toThrow();

      // 模拟已升至 v3 的旧库仍遗留无主孤儿线程/消息（含空字符串主键 ''）时，重新打开幂等隔离且不再重复写入审计批次
      migrated.db.pragma('foreign_keys = OFF');
      migrated.db
        .prepare("INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES ('th-v3-orphan', 'm-gone', '遗留孤儿', '2026-01-01', '2026-01-01')")
        .run();
      migrated.db
        .prepare("INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES ('', 'm-gone-empty', '空主键孤儿', '2026-01-01', '2026-01-01')")
        .run();
      migrated.db
        .prepare("INSERT INTO chat_messages (id, thread_id, member_id, role, content, status, created_at) VALUES ('msg-v3-orphan', 'th-v3-orphan', 'm-gone', 'user', '遗留孤儿消息', 'completed', '2026-01-01')")
        .run();
      migrated.close();

      const reopenedV3 = openV4HealthStore({ workspaceDir: migDir });
      try {
        expect(reopenedV3.db.pragma('foreign_key_check')).toEqual([]);
        expect(reopenedV3.chat.getThread('th-v3-orphan')).toBeNull();
        expect(reopenedV3.chat.getThread('')).toBeNull();
        expect(reopenedV3.jobs.getSetting<unknown[]>('v3_chat_migration_quarantine_v4')).toHaveLength(2);
      } finally {
        reopenedV3.close();
      }

      // 第二次重开已无遗留孤儿：审计批次保持 2 不增，foreign_key_check 仍为空；且写盘异常时不留 .tmp-*
      const reopenedAgain = openV4HealthStore({ workspaceDir: migDir });
      try {
        expect(reopenedAgain.db.pragma('foreign_key_check')).toEqual([]);
        expect(reopenedAgain.jobs.getSetting<unknown[]>('v3_chat_migration_quarantine_v4')).toHaveLength(2);

        const roRel = reopenedAgain.vault.storeChatAttachmentBuffer('th-ro', Buffer.from('ok-init'), '.jpg');
        expect(existsSync(reopenedAgain.vault.resolveSafePath(roRel))).toBe(true);

        const blockedThreadPath = join(reopenedAgain.vault.chatAttachmentsDir, 'th-blocked');
        writeFileSync(blockedThreadPath, 'occupy-thread-dir');
        try {
          expect(() =>
            reopenedAgain.vault.storeChatAttachmentBuffer('th-blocked', Buffer.from('fail-write'), '.jpg')
          ).toThrow();
          expect(readdirSync(reopenedAgain.vault.chatAttachmentsDir).some((f) => f.includes('.tmp-'))).toBe(false);
        } finally {
          rmSync(blockedThreadPath, { force: true });
        }

        const atomicFailDir = join(reopenedAgain.vault.pagesDir, 'doc-atomic-fail');
        const occupiedPageDir = join(atomicFailDir, 'page-001.jpg');
        mkdirSync(occupiedPageDir, { recursive: true });
        writeFileSync(join(occupiedPageDir, 'keep'), 'non-empty');
        try {
          expect(() =>
            reopenedAgain.vault.storePagePreviewBuffer('doc-atomic-fail', 1, Buffer.from('fail-rename'))
          ).toThrow();
          expect(readdirSync(atomicFailDir).some((f) => f.includes('.tmp-'))).toBe(false);
        } finally {
          rmSync(atomicFailDir, { recursive: true, force: true });
        }

        reopenedAgain.db.pragma('user_version = 999');
      } finally {
        reopenedAgain.close();
      }
      expect(() => openV4HealthStore({ workspaceDir: migDir })).toThrow(/高于当前应用支持范围/);
      return;
    } finally {
      try {
        migrated.close();
      } catch {
        // 已手动关闭
      }
    }
  });
});
