import type { Db } from '../db';
import { detailsText, parseJson } from './util';

/** Inserts an FTS entity row for a canon entity version. Old versions remain indexed for historical cutoffs. */
export function indexEntityVersionFts(db: Db, versionRow: any): void {
  if (!versionRow || versionRow.status !== 'canon') return;
  const details = parseJson<Record<string, unknown>>(versionRow.details_json, {});
  const aliases = parseJson<string[]>(versionRow.aliases_json, []);
  // Avoid duplicate rows if called twice for same version.
  db.run('DELETE FROM fts_entities WHERE branch_id = ? AND version_id = ?', [versionRow.branch_id, versionRow.id]);
  db.run(
    'INSERT INTO fts_entities (branch_id, entity_id, version_id, name, aliases, summary, details_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [versionRow.branch_id, versionRow.entity_id, versionRow.id, versionRow.name, aliases.join(', '), versionRow.summary ?? '', detailsText(details)],
  );
}

export function rebuildEntitiesFts(db: Db, branchId?: string): number {
  if (branchId) {
    db.run('DELETE FROM fts_entities WHERE branch_id = ?', [branchId]);
    const rows = db.all<any>("SELECT * FROM entity_versions WHERE branch_id = ? AND status = 'canon'", [branchId]);
    for (const r of rows) indexEntityVersionFts(db, r);
    return rows.length;
  }
  db.run('DELETE FROM fts_entities');
  const rows = db.all<any>("SELECT * FROM entity_versions WHERE status = 'canon'");
  for (const r of rows) indexEntityVersionFts(db, r);
  return rows.length;
}

export function indexChunkFts(db: Db, chunk: { id: string; revision_id: string; text: string }): void {
  db.run('DELETE FROM fts_chunks WHERE revision_id = ? AND chunk_id = ?', [chunk.revision_id, chunk.id]);
  db.run('INSERT INTO fts_chunks (revision_id, chunk_id, text) VALUES (?, ?, ?)', [chunk.revision_id, chunk.id, chunk.text]);
}

export function rebuildChunksFts(db: Db): number {
  db.run('DELETE FROM fts_chunks');
  const rows = db.all<any>('SELECT id, revision_id, text FROM revision_chunks');
  for (const r of rows) {
    db.run('INSERT INTO fts_chunks (revision_id, chunk_id, text) VALUES (?, ?, ?)', [r.revision_id, r.id, r.text]);
  }
  return rows.length;
}

/** Full derived rebuild for a book (or all books): FTS indexes. Returns counts. */
export function rebuildSearchIndexes(db: Db, bookId?: string): { entities: number; chunks: number } {
  if (!bookId) {
    return { entities: rebuildEntitiesFts(db), chunks: rebuildChunksFts(db) };
  }
  let entities = 0;
  const branches = db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bookId]);
  for (const b of branches) entities += rebuildEntitiesFts(db, b.id);
  // Chunks shared: rebuild all (cheap for personal libraries).
  const chunks = rebuildChunksFts(db);
  return { entities, chunks };
}
