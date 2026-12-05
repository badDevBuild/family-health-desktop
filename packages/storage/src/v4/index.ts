import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  type DocType,
  type DocumentStatus,
  type V4SchedulerStore
} from '@engine';
import { AssessmentsRepositoryV4 } from './assessments-repo.js';
import { ChatRepositoryV4 } from './chat-repo.js';
import { DocumentsRepositoryV4 } from './documents-repo.js';
import { FactsRepositoryV4 } from './facts-repo.js';
import { JobsRepositoryV4 } from './jobs-repo.js';
import { MembersRepositoryV4 } from './members-repo.js';
import { openV4Database } from './schema.js';
import { V4Vault } from './vault.js';

export * from './schema.js';
export * from './vault.js';
export * from './members-repo.js';
export * from './facts-repo.js';
export * from './assessments-repo.js';
export * from './jobs-repo.js';
export * from './documents-repo.js';
export * from './chat-repo.js';
export * from './legacy-v3-importer.js';

/** V4 精简存储总入口（单 SQLite 文件 + Vault 保险箱 + 6 领域仓储） */
export interface V4HealthStore {
  readonly workspaceDir: string;
  readonly dbPath: string;
  readonly db: Database.Database;
  readonly vault: V4Vault;
  readonly members: MembersRepositoryV4;
  readonly documents: DocumentsRepositoryV4;
  readonly facts: FactsRepositoryV4;
  readonly assessments: AssessmentsRepositoryV4;
  readonly jobs: JobsRepositoryV4;
  readonly chat: ChatRepositoryV4;
  close(): void;
}

export function openV4HealthStore(params: { workspaceDir: string; dbPath?: string }): V4HealthStore {
  const vault = new V4Vault(params.workspaceDir);
  const dbPath = params.dbPath ?? join(vault.workspaceDir, 'health-v4.db');
  const db = openV4Database(dbPath);

  const members = new MembersRepositoryV4(db);
  const jobs = new JobsRepositoryV4(db);
  const documents = new DocumentsRepositoryV4(db, vault, members, jobs);
  const facts = new FactsRepositoryV4(db);
  const assessments = new AssessmentsRepositoryV4(db);
  const chat = new ChatRepositoryV4(db, vault);
  chat.flushPendingAttachmentCleanups();

  return {
    workspaceDir: vault.workspaceDir,
    dbPath,
    db,
    vault,
    members,
    documents,
    facts,
    assessments,
    jobs,
    chat,
    close() {
      db.close();
    }
  };
}

/** 将 V4HealthStore 适配为引擎持久化调度器所需的窄接口 */
export function createSchedulerStoreAdapter(store: V4HealthStore): V4SchedulerStore {
  return {
    recoverInterruptedJobsOnStartup() {
      store.jobs.recoverInterruptedJobsOnStartup();
    },

    requeueExpiredLeases() {
      store.jobs.requeueExpiredExtractionLeases();
      store.jobs.requeueExpiredAssessmentLeases();
    },

    claimNextExtractionJobs(workerId, limit, leaseMs) {
      return store.jobs.claimNextExtractionJobs(workerId, limit, leaseMs).map((j) => ({
        id: j.id,
        documentId: j.documentId,
        attemptCount: j.attemptCount,
        callsMade: j.callsMade
      }));
    },

    renewExtractionLease(jobId, workerId, leaseMs, attemptCount) {
      return store.jobs.renewExtractionLease(jobId, workerId, leaseMs, attemptCount);
    },

    hasActiveExtractionLease(jobId, workerId, attemptCount) {
      return store.jobs.hasActiveExtractionLease(jobId, { leaseOwner: workerId, attemptCount });
    },

    getExtractionContext(documentId) {
      const doc = store.documents.getDocument(documentId);
      if (!doc || !doc.memberId) return null;
      const expected = store.members.getMember(doc.memberId);
      if (!expected) return null;
      const allMembers = store.members.listMembers();
      const filePath = store.vault.resolveSafePath(doc.vaultRelPath);
      return {
        document: {
          documentId: doc.id,
          displayName: doc.displayName,
          filePath,
          memberId: doc.memberId,
          sha256: doc.sha256,
          excluded: doc.excluded
        },
        expectedMember: {
          id: expected.id,
          displayName: expected.displayName,
          aliases: expected.aliases,
          birthYear: expected.birthYear
        },
        allMembers: allMembers.map((m) => ({
          id: m.id,
          displayName: m.displayName,
          aliases: m.aliases
        }))
      };
    },

    savePreparedPages(documentId, prepared, lease) {
      const leaseGuard = lease
        ? () => store.jobs.hasActiveExtractionLease(lease.jobId, { leaseOwner: lease.leaseOwner, attemptCount: lease.attemptCount })
        : undefined;
      store.documents.savePreparedPages(documentId, prepared, leaseGuard);
    },

    async getCachedChunk(key) {
      return store.documents.getCachedChunk(key);
    },

    async listCachedChunks(filter) {
      return store.documents.listCachedChunks(filter);
    },

    async saveCachedChunk(entry, lease) {
      if (!lease) {
        store.documents.saveCachedChunk(entry);
        return;
      }
      const tx = store.db.transaction(() => {
        if (!store.jobs.hasActiveExtractionLease(lease.jobId, { leaseOwner: lease.leaseOwner, attemptCount: lease.attemptCount })) {
          throw new Error('WORKER_LEASE_LOST: extraction lease expired before saving cached chunk');
        }
        store.documents.saveCachedChunk(entry);
      });
      tx();
    },

    commitExtractionSuccess(params) {
      const fence = { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount };
      const nowIso = new Date().toISOString();
      const tx = store.db.transaction(() => {
        const jobRow = store.db
          .prepare('SELECT status, document_id, lease_owner, attempt_count, lease_expires_at FROM extraction_jobs WHERE id = ?')
          .get(params.jobId) as {
            status: string;
            document_id: string;
            lease_owner: string | null;
            attempt_count: number;
            lease_expires_at: string | null;
          } | undefined;
        const currentDoc = store.documents.getDocument(params.documentId);
        // 严格要求当前仍是该 worker 本轮未过期的 running 租约且同文档
        if (
          !jobRow
          || jobRow.status !== 'running'
          || jobRow.document_id !== params.documentId
          || jobRow.lease_owner !== params.leaseOwner
          || jobRow.attempt_count !== params.attemptCount
          || !jobRow.lease_expires_at
          || jobRow.lease_expires_at <= nowIso
        ) {
          return {
            memberId: currentDoc?.memberId ?? params.expectedMemberId,
            documentStatus: currentDoc?.status ?? ('failed' as DocumentStatus),
            memberDataVersion: 0,
            applied: false,
            reassigned: false
          };
        }
        if (!currentDoc) {
          store.jobs.completeExtractionJob(params.jobId, params.callsMadeDelta, fence, nowIso);
          return {
            memberId: params.expectedMemberId,
            documentStatus: 'failed' as DocumentStatus,
            memberDataVersion: 0,
            applied: false,
            reassigned: false
          };
        }
        if (currentDoc.memberId && currentDoc.memberId !== params.expectedMemberId) {
          const finalized = store.jobs.finalizeReassignedExtractionJob(params.jobId, params.callsMadeDelta, fence, nowIso);
          if (!finalized) {
            return {
              memberId: currentDoc.memberId,
              documentStatus: currentDoc.status,
              memberDataVersion: 0,
              applied: false,
              reassigned: false
            };
          }
          const updatedDoc = store.documents.commitExtractionResult({
            documentId: params.documentId,
            expectedMemberId: params.expectedMemberId,
            result: params.result
          });
          const newMember = store.members.getMember(currentDoc.memberId);
          return {
            memberId: currentDoc.memberId,
            documentStatus: updatedDoc.status,
            memberDataVersion: newMember?.dataVersion ?? 1,
            applied: false,
            reassigned: true
          };
        }

        // 先声明完成并核验租约围栏，确认未失租再提交文档事实写入，避免后检时序空窗
        const completed = store.jobs.completeExtractionJob(params.jobId, params.callsMadeDelta, fence, nowIso);
        if (!completed) {
          return {
            memberId: params.expectedMemberId,
            documentStatus: currentDoc.status,
            memberDataVersion: 0,
            applied: false,
            reassigned: false
          };
        }
        const updatedDoc = store.documents.commitExtractionResult({
          documentId: params.documentId,
          expectedMemberId: params.expectedMemberId,
          result: params.result
        });
        const member = store.members.getMember(params.expectedMemberId);
        return {
          memberId: params.expectedMemberId,
          documentStatus: updatedDoc.status,
          memberDataVersion: member?.dataVersion ?? 1,
          applied: true,
          reassigned: false
        };
      });
      return tx();
    },

    scheduleExtractionRetry(params) {
      return store.jobs.scheduleExtractionRetry(
        params.jobId,
        params.delayMs,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount }
      );
    },

    parkExtractionWaitingAuth(params) {
      return store.jobs.parkExtractionWaitingAuth(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount }
      );
    },

    failExtractionJob(params) {
      return store.jobs.failExtractionJob(
        params.jobId,
        params.documentId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount }
      );
    },

    scheduleDebouncedAssessment(memberId, dataVersion, debounceMs) {
      store.jobs.scheduleDebouncedAssessment(memberId, dataVersion, debounceMs);
    },

    claimDueAssessmentJobs(workerId, limit, leaseMs) {
      return store.jobs.claimDueAssessmentJobs(workerId, limit, leaseMs).map((j) => ({
        id: j.id,
        memberId: j.memberId,
        triggerDataVersion: j.triggerDataVersion,
        attemptCount: j.attemptCount,
        callsMade: j.callsMade
      }));
    },

    renewAssessmentLease(jobId, workerId, leaseMs, attemptCount) {
      return store.jobs.renewAssessmentLease(jobId, workerId, leaseMs, attemptCount);
    },

    hasActiveAssessmentLease(jobId, workerId, attemptCount) {
      return store.jobs.hasActiveAssessmentLease(jobId, { leaseOwner: workerId, attemptCount });
    },

    getAssessmentContext(memberId) {
      const member = store.members.getMember(memberId);
      if (!member) return null;

      const usableDocs = store.documents
        .listDocuments({ memberId, includeExcluded: false })
        .filter((d) => d.status === 'ready' || d.status === 'ready_with_attention');
      const allLabs = store.facts.listLabResults(memberId, { includeExcluded: false });
      const allFindings = store.facts.listClinicalFindings(memberId, { includeExcluded: false });
      const notes = store.members.listNotes(memberId);
      const publishedView = store.assessments.getPublishedSnapshot(memberId);

      const labsByDoc = new Map<string, typeof allLabs>();
      for (const lab of allLabs) {
        const arr = labsByDoc.get(lab.documentId) ?? [];
        arr.push(lab);
        labsByDoc.set(lab.documentId, arr);
      }

      const findingsByDoc = new Map<string, typeof allFindings>();
      for (const finding of allFindings) {
        const arr = findingsByDoc.get(finding.documentId) ?? [];
        arr.push(finding);
        findingsByDoc.set(finding.documentId, arr);
      }

      const documents = usableDocs.map((d) => ({
        documentId: d.id,
        docType: d.docType as DocType,
        title: d.title ?? d.docType,
        examDate: d.examDate,
        pageCount: Math.max(1, d.pageCount),
        labResults: labsByDoc.get(d.id) ?? [],
        clinicalFindings: findingsByDoc.get(d.id) ?? []
      }));

      const knownNames = store.members
        .listMembers({ includeArchived: true })
        .flatMap((m) => [m.displayName, ...m.aliases]);

      return {
        member: {
          relation: member.relation,
          birthYear: member.birthYear,
          genderContext: member.genderContext,
          ...(member.familyContextNote ? { familyContextNote: member.familyContextNote } : {})
        },
        currentDataVersion: member.dataVersion,
        documents,
        trends: store.facts.getNormalizedLabTrends(memberId),
        notes: notes.map((n) => ({
          noteId: n.id,
          kind: n.kind,
          effectiveDate: n.effectiveDate,
          text: n.content
        })),
        knownNames,
        previousPublished: publishedView
          ? {
            version: publishedView.snapshot.version,
            publishedAt: publishedView.snapshot.publishedAt,
            reviewStatus: publishedView.snapshot.reviewStatus,
            draft: publishedView.snapshot.draft,
            callsMade: publishedView.snapshot.callsMade,
            safetyRemovedCount: publishedView.snapshot.safetyRemovedCount
          }
          : null,
        hasNewMaterial: !publishedView || publishedView.isOutdated
      };
    },

    getMemberSemanticMergeInput(memberId) {
      return {
        baseTrends: store.facts.getNormalizedLabTrends(memberId, { applySemanticMerges: false }),
        cached: store.facts.getSemanticLabMergeCache(memberId)
      };
    },

    saveMemberSemanticMergeCache(memberId, cache) {
      store.facts.saveSemanticLabMergeCache(memberId, cache);
    },

    getMemberNormalizedLabTrends(memberId) {
      return store.facts.getNormalizedLabTrends(memberId);
    },

    publishAssessmentSuccess(params) {
      const fence = { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount };
      const nowIso = new Date().toISOString();
      const tx = store.db.transaction(() => {
        const jobRow = store.db
          .prepare('SELECT status, member_id, trigger_data_version, lease_owner, attempt_count, lease_expires_at FROM assessment_jobs WHERE id = ?')
          .get(params.jobId) as {
            status: string;
            member_id: string;
            trigger_data_version: number;
            lease_owner: string | null;
            attempt_count: number;
            lease_expires_at: string | null;
          } | undefined;
        // 严格租约围栏：仅允许当前持有未过期 running 租约且轮次一致的 worker 发布或收尾任务
        if (
          !jobRow
          || jobRow.status !== 'running'
          || jobRow.member_id !== params.memberId
          || jobRow.lease_owner !== params.leaseOwner
          || jobRow.attempt_count !== params.attemptCount
          || !jobRow.lease_expires_at
          || jobRow.lease_expires_at <= nowIso
        ) {
          return { published: false, applied: false };
        }
        const memberRow = store.members.getMember(params.memberId);
        const latestVer = Math.max(jobRow.trigger_data_version, memberRow?.dataVersion ?? 0);
        // 综合运行期间若已有新资料入账，绝不发布已过期旧快照，直接补排新版任务
        if (latestVer > params.basedOnDataVersion) {
          const completed = store.jobs.completeAssessmentJob(
            params.jobId,
            params.callsMadeDelta,
            fence,
            params.basedOnDataVersion,
            nowIso
          );
          return { published: false, applied: completed };
        }
        // 先核验并完成综合任务租约，确认成功后再发布快照，防止失效租约写入权威快照
        const completed = store.jobs.completeAssessmentJob(
          params.jobId,
          params.callsMadeDelta,
          fence,
          params.basedOnDataVersion,
          nowIso
        );
        if (!completed) {
          return { published: false, applied: false };
        }
        store.assessments.publishSnapshot({
          memberId: params.memberId,
          basedOnDataVersion: params.basedOnDataVersion,
          reviewStatus: params.snapshot.reviewStatus,
          modelId: params.assessModelId,
          reviewModelId: params.reviewModelId ?? null,
          callsMade: params.snapshot.callsMade,
          safetyRemovedCount: params.snapshot.safetyRemovedCount,
          draft: params.snapshot.draft,
          sourceRefMap: params.sourceRefMap,
          noteRefMap: params.noteRefMap,
          publishedAt: params.snapshot.publishedAt
        });
        return { published: true, applied: true };
      });
      return tx();
    },

    scheduleAssessmentRetry(params) {
      return store.jobs.scheduleAssessmentRetry(
        params.jobId,
        params.delayMs,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount }
      );
    },

    parkAssessmentWaitingAuth(params) {
      return store.jobs.parkAssessmentWaitingAuth(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount }
      );
    },

    failAssessmentJob(params) {
      return store.jobs.failAssessmentJob(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage,
        { leaseOwner: params.leaseOwner, attemptCount: params.attemptCount },
        params.basedOnDataVersion
      );
    },

    getEarliestWakeDelayMs() {
      const extRetry = store.db
        .prepare("SELECT next_retry_at AS ts FROM extraction_jobs WHERE status = 'retry_wait' ORDER BY next_retry_at ASC LIMIT 1")
        .get() as { ts: string | null } | undefined;
      const extQueued = store.db
        .prepare("SELECT 1 FROM extraction_jobs WHERE status = 'queued' LIMIT 1")
        .get();
      if (extQueued) return 0;

      const assessDue = store.db
        .prepare(
          `SELECT MIN(ts) AS ts FROM (
            SELECT debounce_until AS ts FROM assessment_jobs WHERE status = 'queued'
            UNION ALL
            SELECT next_retry_at AS ts FROM assessment_jobs WHERE status = 'retry_wait'
          )`
        )
        .get() as { ts: string | null } | undefined;

      const timestamps: number[] = [];
      for (const candidate of [extRetry?.ts, assessDue?.ts]) {
        if (candidate) {
          const ms = Date.parse(candidate);
          if (Number.isFinite(ms)) timestamps.push(ms);
        }
      }
      if (timestamps.length === 0) return null;
      const earliest = Math.min(...timestamps);
      return Math.max(0, earliest - Date.now());
    },

    appendSanitizedLog(event) {
      store.vault.appendEventLog(event);
    }
  };
}
