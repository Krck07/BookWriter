import { nowMs, uuidv7, type Doc } from '@bookwriter/shared';
import { chunkDoc } from '@bookwriter/core';
import type { Db } from '../db';
import { indexChunkFts } from './fts';
import { parseJson } from './util';

export interface RevisionChunkRow {
  id: string;
  revisionId: string;
  seq: number;
  text: string;
  blockIds: string[];
  tokenEstimate: number;
  contentHash: string;
  createdAt: number;
}

export function mapChunkRow(row: any): RevisionChunkRow {
  return {
    id: row.id,
    revisionId: row.revision_id,
    seq: row.seq,
    text: row.text,
    blockIds: parseJson<string[]>(row.block_ids_json, []),
    tokenEstimate: row.token_estimate,
    contentHash: row.content_hash,
    createdAt: row.created_at,
  };
}

export function listRevisionChunks(db: Db, revisionId: string): RevisionChunkRow[] {
  return db
    .all<any>('SELECT * FROM revision_chunks WHERE revision_id = ? ORDER BY seq ASC', [revisionId])
    .map(mapChunkRow);
}

/** Materializes deterministic revision chunks + FTS rows if not yet present. */
export function ensureRevisionChunks(db: Db, revisionId: string): RevisionChunkRow[] {
  const existing = listRevisionChunks(db, revisionId);
  if (existing.length) return existing;
  const rev = db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [revisionId]);
  if (!rev) return [];
  let doc: Doc = [];
  try {
    doc = JSON.parse(rev.doc_json);
  } catch {
    doc = [];
  }
  const chunks = chunkDoc(doc);
  const now = nowMs();
  const rows: RevisionChunkRow[] = [];
  db.tx(() => {
    chunks.forEach((c, seq) => {
      const id = uuidv7();
      const row = {
        id,
        revisionId,
        seq,
        text: c.text,
        blockIds: c.blockIds,
        tokenEstimate: c.tokenEstimate,
        contentHash: c.contentHash,
        createdAt: now,
      };
      db.run(
        'INSERT INTO revision_chunks (id, revision_id, seq, text, block_ids_json, token_estimate, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, revisionId, seq, c.text, JSON.stringify(c.blockIds), c.tokenEstimate, c.contentHash, now],
      );
      indexChunkFts(db, { id, revision_id: revisionId, text: c.text });
      rows.push(row);
    });
  });
  return rows;
}

/** Deletes old chunks (and their chunk embeddings) and rebuilds them deterministically. */
export function rebuildRevisionChunks(db: Db, revisionId: string): RevisionChunkRow[] {
  const old = listRevisionChunks(db, revisionId);
  db.tx(() => {
    for (const c of old) {
      db.run("DELETE FROM embeddings WHERE owner_kind = 'revision_chunk' AND owner_id = ?", [c.id]);
    }
    db.run('DELETE FROM fts_chunks WHERE revision_id = ?', [revisionId]);
    db.run('DELETE FROM revision_chunks WHERE revision_id = ?', [revisionId]);
  });
  return ensureRevisionChunks(db, revisionId);
}
