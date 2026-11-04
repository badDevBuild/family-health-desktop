import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';
import { createManualNoteInputSchema } from '@contracts';
import { PersonalWorkspaceService } from './workspace-service.js';

const inside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** 从只读一致备份建立全新验证库；只导入原件及用户背景，不克隆、删除或注入检查结果。 */
export async function prepareIsolatedValidationWorkspace(input: {
  sourceSnapshot: string; originalsRoot: string; destination: string; workspaceName: string;
}) {
  const sourceSnapshot = realpathSync(input.sourceSnapshot);
  const originalsRoot = realpathSync(input.originalsRoot);
  const destination = resolve(realpathSync(dirname(input.destination)), input.destination.split(sep).at(-1)!);
  if (existsSync(destination) || inside(destination, sourceSnapshot) || inside(originalsRoot, destination)
    || inside(destination, originalsRoot) || inside(dirname(originalsRoot), destination)) {
    throw new Error('ISOLATED_VALIDATION_DESTINATION_NOT_NEW');
  }
  const source = new Database(sourceSnapshot, { readonly: true, fileMustExist: true });
  source.pragma('query_only = ON');
  let service: PersonalWorkspaceService | null = null;
  try {
    if (source.prepare('PRAGMA integrity_check').pluck().get() !== 'ok') throw new Error('ISOLATED_VALIDATION_SOURCE_INVALID');
    if (Number(source.prepare("SELECT count(*) FROM jobs WHERE status IN ('running','queued','retry_wait')").pluck().get())
      || Number(source.prepare('SELECT count(*) FROM job_attempts WHERE finished_at IS NULL').pluck().get())) {
      throw new Error('ISOLATED_VALIDATION_SOURCE_BUSY');
    }
    const people = source.prepare('SELECT * FROM persons ORDER BY created_at,id').all() as Array<{
      id: string; display_name: string; relation: string | null; birth_year: number | null;
      gender_context: string | null; archived_at: string | null;
    }>;
    const documents = source.prepare(`SELECT d.id,d.person_id,d.excluded_from_analysis,s.sha256,s.vault_relative_path,
      (SELECT display_name FROM source_occurrences WHERE source_object_id=s.id ORDER BY last_seen DESC LIMIT 1) AS original_display_name
      FROM documents d JOIN source_objects s ON s.id=d.source_object_id ORDER BY d.created_at,d.id`).all() as Array<{
        id: string; person_id: string; excluded_from_analysis: number; sha256: string; vault_relative_path: string; original_display_name: string;
      }>;
    if (!documents.length || documents.some(doc => !people.some(person => person.id === doc.person_id && !person.archived_at)
      || doc.excluded_from_analysis)) throw new Error('ISOLATED_VALIDATION_MEMBER_SCOPE_INVALID');
    const originals = [];
    for (const document of documents) {
      const path = realpathSync(join(originalsRoot, document.vault_relative_path));
      if (!inside(originalsRoot, path)) throw new Error('ISOLATED_VALIDATION_ORIGINAL_PATH_INVALID');
      const bytes = await readFile(path);
      if (createHash('sha256').update(bytes).digest('hex') !== document.sha256) throw new Error('ISOLATED_VALIDATION_ORIGINAL_HASH_MISMATCH');
      originals.push({ document, path });
    }
    mkdirSync(destination, { mode: 0o700 });
    let recordedAt: string | null = null;
    service = new PersonalWorkspaceService(destination, input.workspaceName, () => recordedAt ? new Date(recordedAt) : new Date());
    const memberIds: Record<string, string> = {};
    const documentIds: Record<string, string> = {};
    const noteIds: Record<string, string> = {};
    for (const person of people.filter(person => !person.archived_at)) {
      memberIds[person.id] = service.store.createPerson({ displayName: person.display_name, relation: person.relation,
        birthYear: person.birth_year, genderContext: person.gender_context }).id;
    }
    const aliases = source.prepare('SELECT person_id,reported_name FROM person_name_aliases WHERE revoked_at IS NULL').all() as Array<{
      person_id: string; reported_name: string;
    }>;
    for (const alias of aliases) {
      const personId = memberIds[alias.person_id];
      if (!personId) throw new Error('ISOLATED_VALIDATION_ALIAS_SCOPE_INVALID');
      service.store.confirmPersonNameAlias({ personId, reportedName: alias.reported_name });
    }
    const notes = source.prepare('SELECT * FROM user_notes ORDER BY recorded_at,id').all() as Array<{
      id: string; person_id: string; recorded_at: string; effective_date: string | null; immutable_text: string; structured_fields_json: string;
    }>;
    for (const note of notes) {
      const personId = memberIds[note.person_id];
      if (!personId) throw new Error('ISOLATED_VALIDATION_NOTE_SCOPE_INVALID');
      const { kind = 'free_text', ...structuredFields } = JSON.parse(note.structured_fields_json) as Record<string, string>;
      recordedAt = note.recorded_at;
      const saved = service.createManualNote(createManualNoteInputSchema.parse({ personId, kind, structuredFields,
        effectiveDate: note.effective_date, immutableText: note.immutable_text,
        expectedContextRevision: service.store.getClinicalContextRevision(personId) }));
      if (saved.immutableText !== note.immutable_text || saved.recordedAt !== note.recorded_at) {
        throw new Error('ISOLATED_VALIDATION_NOTE_CHANGED');
      }
      noteIds[note.id] = saved.id;
    }
    recordedAt = null;
    for (const { document, path } of originals) {
      const personId = memberIds[document.person_id]!;
      const receipt = await service.importFiles([{ path: document.original_display_name, bytes: async () => {
        const bytes = await readFile(path);
        if (createHash('sha256').update(bytes).digest('hex') !== document.sha256) throw new Error('ISOLATED_VALIDATION_ORIGINAL_CHANGED');
        return bytes;
      } }], personId);
      if (receipt.importedCount !== 1 || receipt.rejected.length || receipt.duplicateCount) throw new Error('ISOLATED_VALIDATION_IMPORT_INCOMPLETE');
      const imported = service.store.listImportedDocuments().filter(item => item.personId === personId
        && service!.store.getDocumentOriginalSource(item.id).sha256 === document.sha256);
      if (imported.length !== 1) throw new Error('ISOLATED_VALIDATION_IMPORT_MAPPING_AMBIGUOUS');
      documentIds[document.id] = imported[0]!.id;
    }
    if (Object.values(memberIds).some(id => service!.store.listAcceptedObservations(id).length !== 0 || service!.getMemberAssessment(id))) {
      throw new Error('ISOLATED_VALIDATION_MUST_START_WITHOUT_RESULTS');
    }
    return { destination, sourceSnapshot, documentCount: documents.length, memberCount: Object.keys(memberIds).length,
      noteCount: notes.length, aliasCount: aliases.length, memberIds, documentIds, noteIds, modelRequestsStarted: false as const };
  } finally { service?.close(); source.close(); }
}
