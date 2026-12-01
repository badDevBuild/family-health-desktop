import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export interface MemberRecordV4 {
  id: string;
  displayName: string;
  relation: string;
  birthYear: number | null;
  genderContext: string | null;
  aliases: string[];
  familyContextNote: string | null;
  dataVersion: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberNoteRecordV4 {
  id: string;
  memberId: string;
  kind: string;
  effectiveDate: string | null;
  content: string;
  structured: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface MemberRow {
  id: string;
  display_name: string;
  relation: string;
  birth_year: number | null;
  gender_context: string | null;
  aliases_json: string;
  family_context_note: string | null;
  data_version: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MemberNoteRow {
  id: string;
  member_id: string;
  kind: string;
  effective_date: string | null;
  content: string;
  structured_json: string;
  created_at: string;
  updated_at: string;
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapMemberRow(row: MemberRow): MemberRecordV4 {
  const aliasesRaw = parseJsonSafe<unknown>(row.aliases_json, []);
  const aliases = Array.isArray(aliasesRaw)
    ? aliasesRaw.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
    : [];
  return {
    id: row.id,
    displayName: row.display_name,
    relation: row.relation,
    birthYear: row.birth_year,
    genderContext: row.gender_context,
    aliases,
    familyContextNote: row.family_context_note,
    dataVersion: row.data_version,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapNoteRow(row: MemberNoteRow): MemberNoteRecordV4 {
  const structuredRaw = parseJsonSafe<unknown>(row.structured_json, {});
  const structured = structuredRaw && typeof structuredRaw === 'object' && !Array.isArray(structuredRaw)
    ? (structuredRaw as Record<string, unknown>)
    : {};
  return {
    id: row.id,
    memberId: row.member_id,
    kind: row.kind,
    effectiveDate: row.effective_date,
    content: row.content,
    structured,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class MembersRepositoryV4 {
  constructor(private readonly db: Database.Database) {}

  createMember(input: {
    id?: string;
    displayName: string;
    relation?: string;
    birthYear?: number | null;
    genderContext?: string | null;
    aliases?: readonly string[];
    familyContextNote?: string | null;
    nowIso?: string;
  }): MemberRecordV4 {
    const now = input.nowIso ?? new Date().toISOString();
    const id = input.id ?? randomUUID();
    const displayName = input.displayName.trim();
    if (!displayName) throw new Error('成员姓名不能为空');

    const aliases = [...new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
    this.db
      .prepare(
        `INSERT INTO members (
          id, display_name, relation, birth_year, gender_context, aliases_json,
          family_context_note, data_version, archived_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`
      )
      .run(
        id,
        displayName,
        input.relation?.trim() || '家人',
        input.birthYear ?? null,
        input.genderContext?.trim() || null,
        JSON.stringify(aliases),
        input.familyContextNote?.trim() || null,
        now,
        now
      );
    return this.getMember(id)!;
  }

  getMember(memberId: string): MemberRecordV4 | null {
    const row = this.db.prepare('SELECT * FROM members WHERE id = ?').get(memberId) as MemberRow | undefined;
    return row ? mapMemberRow(row) : null;
  }

  listMembers(opts?: { includeArchived?: boolean }): MemberRecordV4[] {
    const sql = opts?.includeArchived
      ? 'SELECT * FROM members ORDER BY created_at ASC'
      : 'SELECT * FROM members WHERE archived_at IS NULL ORDER BY created_at ASC';
    const rows = this.db.prepare(sql).all() as MemberRow[];
    return rows.map(mapMemberRow);
  }

  updateMember(
    memberId: string,
    patch: {
      displayName?: string;
      relation?: string;
      birthYear?: number | null;
      genderContext?: string | null;
      aliases?: readonly string[];
      familyContextNote?: string | null;
    }
  ): MemberRecordV4 {
    const existing = this.getMember(memberId);
    if (!existing) throw new Error(`成员不存在：${memberId}`);
    const now = new Date().toISOString();
    const nextAliases = patch.aliases !== undefined
      ? [...new Set(patch.aliases.map((a) => a.trim()).filter(Boolean))]
      : existing.aliases;
    const contextChanged =
      patch.birthYear !== undefined
      || patch.genderContext !== undefined
      || patch.relation !== undefined
      || patch.familyContextNote !== undefined;

    this.db
      .prepare(
        `UPDATE members SET
          display_name = ?,
          relation = ?,
          birth_year = ?,
          gender_context = ?,
          aliases_json = ?,
          family_context_note = ?,
          data_version = data_version + ?,
          updated_at = ?
        WHERE id = ?`
      )
      .run(
        patch.displayName?.trim() || existing.displayName,
        patch.relation?.trim() || existing.relation,
        patch.birthYear !== undefined ? patch.birthYear : existing.birthYear,
        patch.genderContext !== undefined ? patch.genderContext : existing.genderContext,
        JSON.stringify(nextAliases),
        patch.familyContextNote !== undefined ? patch.familyContextNote : existing.familyContextNote,
        contextChanged ? 1 : 0,
        now,
        memberId
      );
    return this.getMember(memberId)!;
  }

  addAlias(memberId: string, alias: string): MemberRecordV4 {
    const cleaned = alias.trim();
    const existing = this.getMember(memberId);
    if (!existing) throw new Error(`成员不存在：${memberId}`);
    if (!cleaned || cleaned === existing.displayName || existing.aliases.includes(cleaned)) {
      return existing;
    }
    return this.updateMember(memberId, { aliases: [...existing.aliases, cleaned] });
  }

  archiveMember(memberId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE members SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, memberId);
  }

  incrementDataVersion(memberId: string): number {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(
        `UPDATE members
         SET data_version = data_version + 1, updated_at = ?
         WHERE id = ?
         RETURNING data_version`
      )
      .get(now, memberId) as { data_version: number } | undefined;
    if (!row) throw new Error(`成员不存在：${memberId}`);
    return row.data_version;
  }

  addNote(input: {
    id?: string;
    memberId: string;
    kind: string;
    effectiveDate?: string | null;
    content: string;
    structured?: Record<string, unknown>;
    nowIso?: string;
  }): MemberNoteRecordV4 {
    const now = input.nowIso ?? new Date().toISOString();
    const id = input.id ?? randomUUID();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO member_notes (id, member_id, kind, effective_date, content, structured_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.memberId,
          input.kind.trim() || 'self_note',
          input.effectiveDate ?? null,
          input.content.trim(),
          JSON.stringify(input.structured ?? {}),
          now,
          now
        );
      this.incrementDataVersion(input.memberId);
    });
    tx();
    return this.getNote(id)!;
  }

  getNote(noteId: string): MemberNoteRecordV4 | null {
    const row = this.db.prepare('SELECT * FROM member_notes WHERE id = ?').get(noteId) as MemberNoteRow | undefined;
    return row ? mapNoteRow(row) : null;
  }

  listNotes(memberId: string): MemberNoteRecordV4[] {
    const rows = this.db
      .prepare('SELECT * FROM member_notes WHERE member_id = ? ORDER BY COALESCE(effective_date, created_at) DESC, created_at DESC')
      .all(memberId) as MemberNoteRow[];
    return rows.map(mapNoteRow);
  }

  updateNote(
    noteId: string,
    patch: { kind?: string; effectiveDate?: string | null; content?: string; structured?: Record<string, unknown> }
  ): MemberNoteRecordV4 {
    const existing = this.getNote(noteId);
    if (!existing) throw new Error(`备注不存在：${noteId}`);
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE member_notes SET
            kind = ?, effective_date = ?, content = ?, structured_json = ?, updated_at = ?
          WHERE id = ?`
        )
        .run(
          patch.kind !== undefined ? patch.kind : existing.kind,
          patch.effectiveDate !== undefined ? patch.effectiveDate : existing.effectiveDate,
          patch.content !== undefined ? patch.content.trim() : existing.content,
          JSON.stringify(patch.structured !== undefined ? patch.structured : existing.structured),
          now,
          noteId
        );
      this.incrementDataVersion(existing.memberId);
    });
    tx();
    return this.getNote(noteId)!;
  }

  deleteNote(noteId: string): boolean {
    const existing = this.getNote(noteId);
    if (!existing) return false;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM member_notes WHERE id = ?').run(noteId);
      this.incrementDataVersion(existing.memberId);
    });
    tx();
    return true;
  }
}
