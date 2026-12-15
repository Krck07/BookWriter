import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { AppError, nowMs } from '@bookwriter/shared';
import type { AppContext } from '../context';
import type { JobContext } from '../jobs/types';
import { backupDatabase, openLibraryDb } from '../db';
import { rebuildChunksFts, rebuildEntitiesFts } from './fts';
import { rebuildRevisionChunks } from './chunks';
import { resolveWithin, safeFileName } from '../security/pathGuard';

export class BackupService {
  constructor(private ctx: AppContext) {}

  private db() {
    return this.ctx.db;
  }

  private backupsDir(): string {
    return this.ctx.library.backupsDir;
  }

  listBackups() {
    const dir = this.backupsDir();
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.db'))
      .map((f) => {
        const st = statSync(join(dir, f));
        return { name: f, sizeBytes: st.size, modifiedAt: st.mtimeMs };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  createBackup() {
    const path = backupDatabase(this.ctx.db, this.backupsDir(), 'library');
    const name = path.split(/[\\/]/).pop()!;
    const st = statSync(path);
    return { name, sizeBytes: st.size, modifiedAt: st.mtimeMs };
  }

  async restoreBackup(backupName: string): Promise<{ restored: string; safetyBackup: string }> {
    const db = this.ctx.db;
    const active = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued','running')");
    if ((active?.c ?? 0) > 0) throw new AppError('conflict_stale', 'Cannot restore while jobs are active. Wait for them to finish or cancel them.');
    if (backupName !== safeFileName(backupName) || backupName !== backupName.split(/[\\/]/).pop()) throw new AppError('validation_failed', 'Invalid backup name');
    const dir = this.backupsDir();
    const src = resolveWithin(dir, backupName);
    if (!existsSync(src)) throw new AppError('not_found', 'Backup not found');
    // Validate integrity of the backup before touching the live DB.
    try {
      const testDb = new Database(src, { readonly: true });
      const check = testDb.query('PRAGMA integrity_check').get() as any;
      const val = check?.integrity_check;
      testDb.close();
      if (val !== 'ok') throw new Error(`integrity_check: ${JSON.stringify(check)}`);
    } catch (e) {
      throw new AppError('validation_failed', `Backup failed integrity check: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Safety backup of the current DB before restoring.
    const safetyPath = backupDatabase(db, dir, 'library-pre-restore');
    const safetyName = safetyPath.split(/[\\/]/).pop()!;
    const dbPath = join(this.ctx.library.root, 'library.db');
    const tmpPath = `${dbPath}.restore-tmp`;
    // Close DB, replace file atomically (copy to temp then rename), remove WAL/SHM, reopen.
    db.close();
    try {
      copyFileSync(src, tmpPath);
      for (const suffix of ['-wal', '-shm']) {
        try {
          rmSync(`${dbPath}${suffix}`, { force: true });
        } catch {
          /* ignore */
        }
      }
      renameSync(tmpPath, dbPath);
    } finally {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
    const reopened = openLibraryDb(this.ctx.library.root);
    this.ctx.swapDb(reopened.db);
    return { restored: backupName, safetyBackup: safetyName };
  }

  startRebuildDerived(bookId?: string | null) {
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'rebuild_derived',
      lane: 'maintenance',
      payload: { bookId: bookId ?? null },
      task: 'rebuild_derived',
      provider: 'local',
      promptTemplate: 'rebuild_derived',
      promptVersion: 'v1',
      bookId: bookId ?? null,
    });
    return { jobId, runId };
  }

  async handleRebuildDerived(jc: JobContext) {
    const db = this.db();
    const bookId: string | null = jc.job.payload.bookId ?? null;
    jc.phase('preparing_context', 'Rebuilding derived data…');
    let revisions = 0;
    let chunks = 0;
    const chapterRows = bookId
      ? db.all<any>('SELECT c.* FROM chapters c JOIN branches b ON b.id = c.branch_id WHERE b.book_id = ? AND c.active_revision_id IS NOT NULL', [bookId])
      : db.all<any>('SELECT * FROM chapters WHERE active_revision_id IS NOT NULL');
    // Also rebuild chunks for every chapter revision link (history is immutable and chunks are shared).
    const revRows = bookId
      ? db.all<any>('SELECT DISTINCT cr.revision_id FROM chapter_revisions cr JOIN chapters c ON c.id = cr.chapter_id JOIN branches b ON b.id = c.branch_id WHERE b.book_id = ?', [bookId])
      : db.all<any>('SELECT DISTINCT revision_id FROM chapter_revisions');
    let done = 0;
    for (const r of revRows) {
      const rc = rebuildRevisionChunks(db, r.revision_id);
      revisions++;
      chunks += rc.length;
      done++;
      jc.progress({ stage: 'rebuilding', label: `Rebuilding chunks (${done}/${revRows.length})`, current: done, total: revRows.length, fraction: revRows.length ? done / revRows.length : 1 });
    }
    jc.phase('applying', 'Rebuilding search indexes…');
    let entitiesIndexed = 0;
    if (bookId) {
      const branches = db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bookId]);
      for (const b of branches) entitiesIndexed += rebuildEntitiesFts(db, b.id);
    } else {
      entitiesIndexed = rebuildEntitiesFts(db);
    }
    const chunksIndexed = rebuildChunksFts(db);
    if (bookId) {
      db.run('DELETE FROM recaps WHERE branch_id IN (SELECT id FROM branches WHERE book_id = ?)', [bookId]);
    } else {
      db.run('DELETE FROM recaps');
    }
    // Clean embeddings whose owners no longer exist.
    db.run("DELETE FROM embeddings WHERE owner_kind = 'revision_chunk' AND owner_id NOT IN (SELECT id FROM revision_chunks)");
    db.run("DELETE FROM embeddings WHERE owner_kind = 'revision_memory' AND owner_id NOT IN (SELECT revision_id FROM revision_memories)");
    db.run("DELETE FROM embeddings WHERE owner_kind = 'entity_version' AND owner_id NOT IN (SELECT id FROM entity_versions)");
    // Enqueue re-embedding for affected branches if embeddings are configured.
    let embedJobs = 0;
    const bookIds = bookId ? [bookId] : db.all<{ id: string }>('SELECT id FROM books').map((b) => b.id);
    for (const bid of bookIds) {
      const branches = db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bid]);
      for (const b of branches) {
        const job = this.ctx.services.embeddings?.enqueueBookEmbedding?.(bid, b.id);
        if (job) embedJobs++;
      }
    }
    jc.progress({ stage: 'completed', label: 'Derived data rebuilt', fraction: 1 });
    const result = { revisions, chunks, entitiesIndexed, chunksIndexed, embedJobs, bookId };
    return { result, outputJson: result };
  }

  async handlePruneMaintenance(jc: JobContext) {
    const db = this.db();
    jc.phase('preparing_context', 'Pruning old events and temp files…');
    const cutoff = nowMs() - 24 * 60 * 60 * 1000;
    const oldRuns = db.all<{ id: string }>("SELECT id FROM generation_runs WHERE status IN ('completed','failed','cancelled','interrupted') AND finished_at IS NOT NULL AND finished_at < ?", [cutoff]);
    let eventsDeleted = 0;
    for (const r of oldRuns) {
      const res = db.run('DELETE FROM run_events WHERE run_id = ?', [r.id]);
      eventsDeleted += res.changes;
    }
    // Orphan tmp files older than 1 hour.
    let tmpDeleted = 0;
    try {
      const tmpDir = join(this.ctx.library.assetsDir, 'tmp');
      if (existsSync(tmpDir)) {
        for (const f of readdirSync(tmpDir)) {
          const full = join(tmpDir, f);
          try {
            if (nowMs() - statSync(full).mtimeMs > 60 * 60 * 1000) {
              rmSync(full, { force: true });
              tmpDeleted++;
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
    const result = { eventsDeleted, runsPruned: oldRuns.length, tmpFilesDeleted: tmpDeleted };
    return { result, outputJson: result };
  }

  startPrune() {
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'prune_maintenance',
      lane: 'maintenance',
      payload: {},
      task: 'prune_maintenance',
      provider: 'local',
      promptTemplate: 'prune_maintenance',
      promptVersion: 'v1',
    });
    return { jobId, runId };
  }

  diagnostics() {
    const db = this.db();
    const integrity = db.get<any>('PRAGMA integrity_check');
    const fk = db.all<any>('PRAGMA foreign_key_check');
    return {
      libraryPath: this.ctx.library.root,
      dbPath: this.ctx.library.dbPath,
      logsDir: this.ctx.library.logsDir,
      backupsDir: this.ctx.library.backupsDir,
      integrity: integrity?.integrity_check ?? 'unknown',
      foreignKeyViolations: fk.length,
      schemaMigrations: db.all<any>('SELECT version, applied_at FROM schema_migrations ORDER BY version'),
    };
  }
}
