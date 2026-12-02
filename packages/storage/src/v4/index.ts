import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  buildNormalizedLabTrends,
  type DocType,
  type V4SchedulerStore
} from '@engine';
import { AssessmentsRepositoryV4 } from './assessments-repo.js';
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
export * from './legacy-v3-importer.js';

/** V4 精简存储总入口（单 SQLite 文件 + Vault 保险箱 + 5 领域仓储） */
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

    renewExtractionLease(jobId, workerId, leaseMs) {
      return store.jobs.renewExtractionLease(jobId, workerId, leaseMs);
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

    savePreparedPages(documentId, prepared) {
      store.documents.savePreparedPages(documentId, prepared);
    },

    async getCachedChunk(key) {
      return store.documents.getCachedChunk(key);
    },

    async listCachedChunks(filter) {
      return store.documents.listCachedChunks(filter);
    },

    async saveCachedChunk(entry) {
      store.documents.saveCachedChunk(entry);
    },

    commitExtractionSuccess(params) {
      const tx = store.db.transaction(() => {
        const updatedDoc = store.documents.commitExtractionResult({
          documentId: params.documentId,
          expectedMemberId: params.expectedMemberId,
          result: params.result
        });
        store.jobs.completeExtractionJob(params.jobId, params.callsMadeDelta);
        const member = store.members.getMember(params.expectedMemberId);
        return {
          memberId: params.expectedMemberId,
          documentStatus: updatedDoc.status,
          memberDataVersion: member?.dataVersion ?? 1
        };
      });
      return tx();
    },

    scheduleExtractionRetry(params) {
      store.jobs.scheduleExtractionRetry(
        params.jobId,
        params.delayMs,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
      );
    },

    parkExtractionWaitingAuth(params) {
      store.jobs.parkExtractionWaitingAuth(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
      );
    },

    failExtractionJob(params) {
      store.jobs.failExtractionJob(
        params.jobId,
        params.documentId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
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

    renewAssessmentLease(jobId, workerId, leaseMs) {
      return store.jobs.renewAssessmentLease(jobId, workerId, leaseMs);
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
        trends: buildNormalizedLabTrends(allLabs),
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

    publishAssessmentSuccess(params) {
      const tx = store.db.transaction(() => {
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
        store.jobs.completeAssessmentJob(params.jobId, params.callsMadeDelta);
      });
      tx();
    },

    scheduleAssessmentRetry(params) {
      store.jobs.scheduleAssessmentRetry(
        params.jobId,
        params.delayMs,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
      );
    },

    parkAssessmentWaitingAuth(params) {
      store.jobs.parkAssessmentWaitingAuth(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
      );
    },

    failAssessmentJob(params) {
      store.jobs.failAssessmentJob(
        params.jobId,
        params.callsMadeDelta,
        params.errorCode,
        params.errorMessage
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
