import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { V4ChatCitationView } from '@contracts';
import type { V4Vault } from './vault.js';

export type ChatMessageRole = 'user' | 'assistant';
export type ChatMessageStatus = 'completed' | 'streaming' | 'aborted' | 'failed';

export interface ChatAttachmentRecordV4 {
  id: string;
  displayName: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  relPath: string;
  thumbRelPath?: string;
}

const PENDING_ATTACHMENT_CLEANUP_KEY = 'pending_chat_attachment_cleanups_v4';

export interface ChatThreadRecordV4 {
  id: string;
  memberId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatThreadSummaryRecordV4 extends ChatThreadRecordV4 {
  messageCount: number;
  lastPreview: string | null;
}

export interface ChatMessageRecordV4 {
  id: string;
  threadId: string;
  memberId: string;
  role: ChatMessageRole;
  content: string;
  attachments: ChatAttachmentRecordV4[];
  citations: V4ChatCitationView[];
  modelId: string | null;
  status: ChatMessageStatus;
  errorMessage: string | null;
  safetyFlagged: boolean;
  safetyNotice: string | null;
  redFlagDetected: boolean;
  createdAt: string;
}

interface ChatThreadRow {
  id: string;
  member_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface ChatThreadSummaryRow extends ChatThreadRow {
  message_count: number;
  last_content: string | null;
  last_role: string | null;
}

interface ChatMessageRow {
  id: string;
  thread_id: string;
  member_id: string;
  role: ChatMessageRole;
  content: string;
  attachments_json: string;
  citations_json: string;
  model_id: string | null;
  status: ChatMessageStatus;
  error_message: string | null;
  safety_flagged: number;
  safety_notice: string | null;
  red_flag_detected: number;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapThreadRow(row: ChatThreadRow): ChatThreadRecordV4 {
  return {
    id: row.id,
    memberId: row.member_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMessageRow(row: ChatMessageRow): ChatMessageRecordV4 {
  const rawAtts = parseJsonSafe<unknown>(row.attachments_json, []);
  const attachments: ChatAttachmentRecordV4[] = Array.isArray(rawAtts)
    ? rawAtts.filter((item): item is ChatAttachmentRecordV4 => Boolean(
      item
      && typeof item === 'object'
      && typeof (item as ChatAttachmentRecordV4).id === 'string'
      && typeof (item as ChatAttachmentRecordV4).relPath === 'string'
    ))
    : [];

  const rawCitations = parseJsonSafe<unknown>(row.citations_json, []);
  const citations: V4ChatCitationView[] = Array.isArray(rawCitations)
    ? rawCitations.filter((item): item is V4ChatCitationView => Boolean(
      item
      && typeof item === 'object'
      && typeof (item as V4ChatCitationView).ref === 'string'
      && typeof (item as V4ChatCitationView).label === 'string'
    ))
    : [];

  return {
    id: row.id,
    threadId: row.thread_id,
    memberId: row.member_id,
    role: row.role,
    content: row.content,
    attachments,
    citations,
    modelId: row.model_id,
    status: row.status,
    errorMessage: row.error_message,
    safetyFlagged: row.safety_flagged === 1,
    safetyNotice: row.safety_notice,
    redFlagDetected: row.red_flag_detected === 1,
    createdAt: row.created_at
  };
}

function summarizePreview(raw: string | null): string | null {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
}

/** 成员健康对话多会话仓储 */
export class ChatRepositoryV4 {
  constructor(
    private readonly db: Database.Database,
    private readonly vault: V4Vault
  ) {}

  listThreads(memberId: string): ChatThreadSummaryRecordV4[] {
    const rows = this.db
      .prepare(
        `SELECT
          t.id,
          t.member_id,
          t.title,
          t.created_at,
          t.updated_at,
          (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS message_count,
          (SELECT m.content FROM chat_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_content,
          (SELECT m.role FROM chat_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_role
        FROM chat_threads t
        WHERE t.member_id = ?
        ORDER BY t.updated_at DESC, t.created_at DESC`
      )
      .all(memberId) as ChatThreadSummaryRow[];

    return rows.map((row) => ({
      ...mapThreadRow(row),
      messageCount: Number(row.message_count ?? 0),
      lastPreview: summarizePreview(row.last_content)
    }));
  }

  getThread(threadId: string, expectedMemberId?: string): ChatThreadSummaryRecordV4 | null {
    const sql = `SELECT
      t.id,
      t.member_id,
      t.title,
      t.created_at,
      t.updated_at,
      (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS message_count,
      (SELECT m.content FROM chat_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_content,
      (SELECT m.role FROM chat_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_role
    FROM chat_threads t
    WHERE t.id = ?${expectedMemberId !== undefined ? ' AND t.member_id = ?' : ''}`;

    const row = (expectedMemberId !== undefined
      ? this.db.prepare(sql).get(threadId, expectedMemberId)
      : this.db.prepare(sql).get(threadId)) as ChatThreadSummaryRow | undefined;

    if (!row) return null;
    return {
      ...mapThreadRow(row),
      messageCount: Number(row.message_count ?? 0),
      lastPreview: summarizePreview(row.last_content)
    };
  }

  createThread(memberId: string, title = '新健康咨询'): ChatThreadSummaryRecordV4 {
    const now = nowIso();
    const id = randomUUID();
    const cleanTitle = title.trim() || '新健康咨询';
    this.db
      .prepare('INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, memberId, cleanTitle, now, now);
    return {
      id,
      memberId,
      title: cleanTitle,
      messageCount: 0,
      lastPreview: null,
      createdAt: now,
      updatedAt: now
    };
  }

  updateThreadTitle(threadId: string, title: string): void {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    this.db
      .prepare('UPDATE chat_threads SET title = ?, updated_at = ? WHERE id = ?')
      .run(cleanTitle, nowIso(), threadId);
  }

  private readPendingAttachmentCleanups(): string[] {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(PENDING_ATTACHMENT_CLEANUP_KEY) as { value_json: string } | undefined;
    if (!row) return [];
    const parsed = parseJsonSafe<unknown>(row.value_json, []);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  }

  private writePendingAttachmentCleanups(threadIds: readonly string[]): void {
    const unique = [...new Set(threadIds)];
    if (unique.length === 0) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(PENDING_ATTACHMENT_CLEANUP_KEY);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(PENDING_ATTACHMENT_CLEANUP_KEY, JSON.stringify(unique), nowIso());
  }

  /** 启动或空闲时重放此前失败的聊天附件目录清理，杜绝失孤目录残留 */
  flushPendingAttachmentCleanups(): number {
    const pending = this.readPendingAttachmentCleanups();
    if (pending.length === 0) return 0;
    const stillFailed: string[] = [];
    let cleaned = 0;
    for (const tid of pending) {
      const stillExists = this.db.prepare('SELECT 1 FROM chat_threads WHERE id = ?').get(tid);
      if (stillExists) continue;
      if (this.vault.removeChatAttachmentThreadDir(tid)) {
        cleaned += 1;
      } else {
        stillFailed.push(tid);
      }
    }
    this.writePendingAttachmentCleanups(stillFailed);
    return cleaned;
  }

  deleteThread(threadId: string, expectedMemberId?: string): boolean {
    const row = (expectedMemberId !== undefined
      ? this.db.prepare('SELECT id FROM chat_threads WHERE id = ? AND member_id = ?').get(threadId, expectedMemberId)
      : this.db.prepare('SELECT id FROM chat_threads WHERE id = ?').get(threadId)) as { id: string } | undefined;
    if (!row) {
      return false;
    }

    // 在同一数据库事务内完成删行与“待清理附件目录”登记，消除两步间崩溃遗漏孤儿文件的窗口
    const deleteTx = this.db.transaction(() => {
      const res = this.db.prepare('DELETE FROM chat_threads WHERE id = ?').run(row.id);
      if (res.changes <= 0) return false;
      const pending = this.readPendingAttachmentCleanups();
      if (!pending.includes(row.id)) {
        this.writePendingAttachmentCleanups([...pending, row.id]);
      }
      return true;
    });

    const deleted = deleteTx();
    if (!deleted) {
      return false;
    }
    const removed = this.vault.removeChatAttachmentThreadDir(row.id);
    if (removed) {
      const nextPending = this.readPendingAttachmentCleanups().filter((id) => id !== row.id);
      this.writePendingAttachmentCleanups(nextPending);
    }
    return true;
  }

  listMessages(threadId: string, options?: { limit?: number }): ChatMessageRecordV4[] {
    if (options?.limit && options.limit > 0) {
      const rows = this.db
        .prepare(
          `SELECT * FROM (
            SELECT *, rowid AS _rid FROM chat_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
          ) ORDER BY created_at ASC, _rid ASC`
        )
        .all(threadId, options.limit) as ChatMessageRow[];
      return rows.map(mapMessageRow);
    }
    const rows = this.db
      .prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(threadId) as ChatMessageRow[];
    return rows.map(mapMessageRow);
  }

  getMessage(messageId: string): ChatMessageRecordV4 | null {
    const row = this.db
      .prepare('SELECT * FROM chat_messages WHERE id = ?')
      .get(messageId) as ChatMessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  private insertMessageStatement() {
    return this.db.prepare(
      `INSERT INTO chat_messages (
        id, thread_id, member_id, role, content, attachments_json, citations_json,
        model_id, status, error_message, safety_flagged, safety_notice, red_flag_detected, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
  }

  private assertThreadBelongsToMember(threadId: string, memberId: string): void {
    const ownerRow = this.db
      .prepare('SELECT member_id FROM chat_threads WHERE id = ?')
      .get(threadId) as { member_id: string } | undefined;
    if (!ownerRow) {
      throw new Error('对话线程不存在或已被删除');
    }
    if (ownerRow.member_id !== memberId) {
      throw new Error('禁止跨成员向其他成员的对话线程写入消息');
    }
  }

  appendMessage(input: {
    id?: string;
    threadId: string;
    memberId: string;
    role: ChatMessageRole;
    content: string;
    attachments?: readonly ChatAttachmentRecordV4[];
    citations?: readonly V4ChatCitationView[];
    modelId?: string | null;
    status: ChatMessageStatus;
    errorMessage?: string | null;
    safetyFlagged?: boolean;
    safetyNotice?: string | null;
    redFlagDetected?: boolean;
    createdAt?: string;
  }): ChatMessageRecordV4 {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? nowIso();
    const attachments = [...(input.attachments ?? [])];
    const citations = [...(input.citations ?? [])];

    const tx = this.db.transaction(() => {
      this.assertThreadBelongsToMember(input.threadId, input.memberId);
      this.insertMessageStatement().run(
        id,
        input.threadId,
        input.memberId,
        input.role,
        input.content,
        JSON.stringify(attachments),
        JSON.stringify(citations),
        input.modelId ?? null,
        input.status,
        input.errorMessage ?? null,
        input.safetyFlagged ? 1 : 0,
        input.safetyNotice ?? null,
        input.redFlagDetected ? 1 : 0,
        createdAt
      );
      this.db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(createdAt, input.threadId);
    });
    tx();

    return this.getMessage(id)!;
  }

  /** 在同一事务内原子落库（按需新建会话 + 更新新空会话标题 + 用户提问 + 助手占位消息） */
  commitChatTurnPair(input: {
    memberId: string;
    threadId?: string | null;
    newThreadId?: string;
    newThreadTitle: string;
    user: {
      content: string;
      attachments: readonly ChatAttachmentRecordV4[];
      redFlagDetected: boolean;
    };
    assistant: {
      modelId: string;
      redFlagDetected: boolean;
    };
  }): {
    thread: ChatThreadSummaryRecordV4;
    userMessage: ChatMessageRecordV4;
    assistantMessage: ChatMessageRecordV4;
  } {
    const baseMs = Date.now();
    const userTs = new Date(baseMs).toISOString();
    const assistantTs = new Date(baseMs + 1).toISOString();
    const userMsgId = randomUUID();
    const assistantMsgId = randomUUID();

    return this.db.transaction(() => {
      let tid = input.threadId ?? null;
      if (!tid) {
        tid = input.newThreadId?.trim() || randomUUID();
        const cleanTitle = input.newThreadTitle.trim() || '新健康咨询';
        this.db
          .prepare('INSERT INTO chat_threads (id, member_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run(tid, input.memberId, cleanTitle, userTs, userTs);
      } else {
        this.assertThreadBelongsToMember(tid, input.memberId);
        const row = this.db.prepare('SELECT title FROM chat_threads WHERE id = ?').get(tid) as { title: string };
        const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages WHERE thread_id = ?').get(tid) as { cnt: number };
        if (countRow.cnt === 0 && row.title === '新健康咨询') {
          const cleanTitle = input.newThreadTitle.trim();
          if (cleanTitle) {
            this.db.prepare('UPDATE chat_threads SET title = ? WHERE id = ?').run(cleanTitle, tid);
          }
        }
      }

      const stmt = this.insertMessageStatement();
      stmt.run(
        userMsgId,
        tid,
        input.memberId,
        'user',
        input.user.content,
        JSON.stringify([...input.user.attachments]),
        '[]',
        null,
        'completed',
        null,
        0,
        null,
        input.user.redFlagDetected ? 1 : 0,
        userTs
      );
      stmt.run(
        assistantMsgId,
        tid,
        input.memberId,
        'assistant',
        '',
        '[]',
        '[]',
        input.assistant.modelId,
        'streaming',
        null,
        0,
        null,
        input.assistant.redFlagDetected ? 1 : 0,
        assistantTs
      );
      this.db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(assistantTs, tid);

      const thread = this.getThread(tid, input.memberId);
      const userMessage = this.getMessage(userMsgId);
      const assistantMessage = this.getMessage(assistantMsgId);
      if (!thread || !userMessage || !assistantMessage) {
        throw new Error('CHAT_COMMIT_READBACK_FAILED');
      }
      return { thread, userMessage, assistantMessage };
    })();
  }

  updateMessage(
    messageId: string,
    patch: {
      content?: string;
      attachments?: readonly ChatAttachmentRecordV4[];
      citations?: readonly V4ChatCitationView[];
      modelId?: string | null;
      status?: ChatMessageStatus;
      errorMessage?: string | null;
      safetyFlagged?: boolean;
      safetyNotice?: string | null;
      redFlagDetected?: boolean;
    }
  ): ChatMessageRecordV4 | null {
    const existing = this.getMessage(messageId);
    if (!existing) return null;

    const now = nowIso();
    const nextContent = patch.content ?? existing.content;
    const nextAttachments = patch.attachments ? [...patch.attachments] : existing.attachments;
    const nextCitations = patch.citations ? [...patch.citations] : existing.citations;
    const nextModelId = patch.modelId !== undefined ? patch.modelId : existing.modelId;
    const nextStatus = patch.status ?? existing.status;
    const nextErrorMessage = patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage;
    const nextSafetyFlagged = patch.safetyFlagged ?? existing.safetyFlagged;
    const nextSafetyNotice = patch.safetyNotice !== undefined ? patch.safetyNotice : existing.safetyNotice;
    const nextRedFlag = patch.redFlagDetected ?? existing.redFlagDetected;

    return this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE chat_messages
          SET content = ?, attachments_json = ?, citations_json = ?, model_id = ?, status = ?, error_message = ?,
              safety_flagged = ?, safety_notice = ?, red_flag_detected = ?
          WHERE id = ?`
        )
        .run(
          nextContent,
          JSON.stringify(nextAttachments),
          JSON.stringify(nextCitations),
          nextModelId,
          nextStatus,
          nextErrorMessage,
          nextSafetyFlagged ? 1 : 0,
          nextSafetyNotice,
          nextRedFlag ? 1 : 0,
          messageId
        );
      this.db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(now, existing.threadId);
      const updated = this.getMessage(messageId);
      if (!updated) {
        throw new Error('CHAT_UPDATE_READBACK_FAILED');
      }
      return updated;
    })();
  }

  /** 启动时恢复上次应用异常退出遗留的未完成流式消息状态 */
  markInterruptedStreamsAborted(): number {
    const res = this.db
      .prepare(
        `UPDATE chat_messages
        SET status = 'aborted',
            error_message = COALESCE(error_message, '上次生成被中断，可重新提问')
        WHERE status = 'streaming'`
      )
      .run();
    return res.changes;
  }
}
