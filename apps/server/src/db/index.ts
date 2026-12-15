import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { nowMs } from '@bookwriter/shared';
import initSql from './migrations/0000_init.sql' with { type: 'text' };
import embeddingDimSql from './migrations/0001_embedding_dim_auto.sql' with { type: 'text' };
import timelineSourceKindSql from './migrations/0002_timeline_source_kind.sql' with { type: 'text' };

export interface Migration {
  version: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  { version: '0000_init', sql: initSql },
  { version: '0001_embedding_dim_auto', sql: embeddingDimSql },
  { version: '0002_timeline_source_kind', sql: timelineSourceKindSql },
];

export class Db {
  raw: Database;
  readonly path: string;
  private txDepth = 0;

  constructor(filePath: string) {
    this.path = filePath;
    if (filePath !== ':memory:') {
      const dir = resolve(filePath, '..');
      mkdirSync(dir, { recursive: true });
    }
    this.raw = new Database(filePath, { create: true });
    this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this.raw.exec('PRAGMA synchronous = NORMAL;');
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, params: SQLQueryBindings[] = []): { changes: number; lastInsertRowid: number | bigint } {
    const res = this.raw.query(sql).run(...params);
    return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
  }

  get<T = Record<string, unknown>>(sql: string, params: SQLQueryBindings[] = []): T | null {
    const row = this.raw.query(sql).get(...params) as T | null | undefined;
    return row ?? null;
  }

  all<T = Record<string, unknown>>(sql: string, params: SQLQueryBindings[] = []): T[] {
    return this.raw.query(sql).all(...params) as T[];
  }

  /**
   * Runs a synchronous transaction. Nested calls use savepoints so services can compose
   * atomically. Never perform network/provider calls inside a transaction.
   */
  tx<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.raw.exec('BEGIN IMMEDIATE');
      this.txDepth++;
      try {
        const out = fn();
        this.raw.exec('COMMIT');
        return out;
      } catch (e) {
        try {
          this.raw.exec('ROLLBACK');
        } catch {
          /* ignore rollback errors */
        }
        throw e;
      } finally {
        this.txDepth--;
      }
    }
    const sp = `bw_sp_${this.txDepth}`;
    this.raw.exec(`SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const out = fn();
      this.raw.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      try {
        this.raw.exec(`ROLLBACK TO ${sp}`);
        this.raw.exec(`RELEASE ${sp}`);
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      /* ignore */
    }
  }
}

export interface MigrateResult {
  applied: string[];
  backupPath: string | null;
}

function tableExists(db: Db, name: string): boolean {
  return Boolean(db.get(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]));
}

function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function backupDatabase(db: Db, backupsDir: string, prefix = 'library'): string {
  mkdirSync(backupsDir, { recursive: true });
  let name = `${prefix}-${timestampSlug()}.db`;
  let target = join(backupsDir, name);
  let i = 1;
  while (existsSync(target)) {
    name = `${prefix}-${timestampSlug()}-${i}.db`;
    target = join(backupsDir, name);
    i++;
  }
  const escaped = target.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return target;
}

export function migrate(
  db: Db,
  opts: { migrations?: Migration[]; backupsDir?: string; allowBackup?: boolean } = {},
): MigrateResult {
  const migrations = opts.migrations ?? MIGRATIONS;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL,
    checksum TEXT NULL
  )`);
  const appliedRows = db.all<{ version: string }>('SELECT version FROM schema_migrations');
  const appliedSet = new Set(appliedRows.map((r) => r.version));
  const pending = migrations.filter((m) => !appliedSet.has(m.version));
  if (!pending.length) return { applied: [], backupPath: null };
  let backupPath: string | null = null;
  const existingTables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'");
  if (opts.allowBackup !== false && db.path !== ':memory:' && existingTables.length > 0 && opts.backupsDir) {
    try {
      backupPath = backupDatabase(db, opts.backupsDir, 'library-pre-migration');
    } catch {
      backupPath = null;
    }
  }
  const applied: string[] = [];
  for (const m of pending) {
    db.tx(() => {
      db.exec(m.sql);
      db.run('INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (?, ?, ?)', [m.version, nowMs(), null]);
    });
    applied.push(m.version);
  }
  return { applied, backupPath };
}

export function openLibraryDb(libraryDir: string, opts: { migrations?: Migration[] } = {}): { db: Db; migrateResult: MigrateResult } {
  const db = new Db(join(libraryDir, 'library.db'));
  const migrateResult = migrate(db, { migrations: opts.migrations, backupsDir: join(libraryDir, 'backups') });
  return { db, migrateResult };
}

export function runDailyBackupIfDue(db: Db, libraryDir: string): string | null {
  if (db.path === ':memory:') return null;
  const backupsDir = join(libraryDir, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const daily = readdirSync(backupsDir)
    .filter((f) => /^library-\d{8}-\d{6}/.test(f))
    .map((f) => ({ f, mtime: statSync(join(backupsDir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (daily.length > 0 && Date.now() - daily[0].mtime < 24 * 60 * 60 * 1000) return null;
  const path = backupDatabase(db, backupsDir, 'library');
  // Keep last 7 daily backups.
  const after = readdirSync(backupsDir)
    .filter((f) => /^library-\d{8}-\d{6}/.test(f))
    .map((f) => ({ f, mtime: statSync(join(backupsDir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const old of after.slice(7)) {
    try {
      rmSync(join(backupsDir, old.f), { force: true });
    } catch {
      /* ignore */
    }
  }
  return path;
}

export function tableExistsInDb(db: Db, name: string): boolean {
  return tableExists(db, name);
}
