import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, JOB_LANES, nowMs, uuidv7 } from '@bookwriter/shared';
import { Db, backupDatabase, migrate, MIGRATIONS, openLibraryDb, runDailyBackupIfDue } from '../db';
import { resolvePaths, ensureLibraryLayout, libraryLayout } from '../runtime/paths';
import { loadConfig, saveConfig, defaultConfig } from '../runtime/config';
import { Logger } from '../logging/logger';
import { SecretStore, TestEncryptor, DpapiEncryptor } from '../security/secrets';
import { SessionManager, parseCookies, SESSION_COOKIE } from '../security/session';
import { acquireLibraryLock, releaseLibraryLock, readLibraryLock } from '../runtime/lock';
import { resolveWithin, safeFileName } from '../security/pathGuard';
import { RunEventHub } from '../jobs/hub';
import { JobService } from '../jobs/runner';
import { createTestEnv, configureMockProfiles, waitForRun, sleep } from '../test-helpers';

describe('Phase 0 — database and migrations', () => {
  test('fresh DB migration creates all tables, FTS5 tables, indexes and check constraints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-mig-'));
    try {
      const { db, migrateResult } = openLibraryDb(dir);
      expect(migrateResult.applied).toEqual(['0000_init', '0001_embedding_dim_auto', '0002_timeline_source_kind']);
      const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
      for (const t of [
        'app_settings', 'model_profiles', 'book_embedding_settings', 'context_pins', 'books', 'branches', 'world_profiles', 'entities', 'entity_versions',
        'relations', 'threads', 'thread_versions', 'timeline_events', 'change_sets', 'changes', 'outlines', 'ideas', 'chapters', 'beat_candidates',
        'content_revisions', 'chapter_revisions', 'edit_proposals', 'chat_threads', 'chat_messages', 'revision_memories', 'revision_chunks', 'embeddings',
        'mention_links', 'recaps', 'jobs', 'generation_runs', 'run_events', 'images', 'cover_compositions', 'fts_entities', 'fts_chunks', 'schema_migrations',
        'world_profile_versions',
      ]) {
        expect(tables).toContain(t);
      }
      // WAL + foreign keys pragma state
      expect(db.get<any>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
      // CHECK constraint rejects bad enum
      const now = nowMs();
      expect(() => db.run("INSERT INTO books (id, planning_mode, created_at, updated_at) VALUES (?, 'invalid', ?, ?)", [uuidv7(), now, now])).toThrow();
      db.run("INSERT INTO books (id, title, created_at, updated_at) VALUES ('b1', 'Book', ?, ?)", [now, now]);
      // One main branch per book
      db.run("INSERT INTO branches (id, book_id, name, is_main, created_at, updated_at) VALUES ('br1', 'b1', 'Main', 1, ?, ?)", [now, now]);
      expect(() => db.run("INSERT INTO branches (id, book_id, name, is_main, created_at, updated_at) VALUES ('br2', 'b1', 'Other', 1, ?, ?)", [now, now])).toThrow();
      // Case-insensitive unique branch names
      expect(() => db.run("INSERT INTO branches (id, book_id, name, is_main, created_at, updated_at) VALUES ('br3', 'b1', 'MAIN', 0, ?, ?)", [now, now])).toThrow();
      // Embedding settings allow dim = 0 (dimension not pinned yet) but reject negative dims
      expect(() => db.run("INSERT INTO book_embedding_settings (book_id, provider, model, dim, updated_at) VALUES ('b1', 'mock', 'mock-embed-64', 0, ?)", [now])).not.toThrow();
      expect(() => db.run("UPDATE book_embedding_settings SET dim = -1 WHERE book_id = 'b1'")).toThrow();
      db.run("DELETE FROM book_embedding_settings WHERE book_id = 'b1'");
      // One active outline per branch/kind
      const o1 = uuidv7();
      const o2 = uuidv7();
      db.run("INSERT INTO outlines (id, book_id, branch_id, kind, content_md, status, origin, created_at, updated_at) VALUES (?, 'b1', 'br1', 'ending', 'A', 'active', 'user', ?, ?)", [o1, now, now]);
      expect(() => db.run("INSERT INTO outlines (id, book_id, branch_id, kind, content_md, status, origin, created_at, updated_at) VALUES (?, 'b1', 'br1', 'arc', '{}', 'active', 'user', ?, ?)", [uuidv7(), now, now])).not.toThrow();
      // Unique active per kind; second ending fails, second arc fails
      expect(() => db.run("INSERT INTO outlines (id, book_id, branch_id, kind, content_md, status, origin, created_at, updated_at) VALUES (?, 'b1', 'br1', 'ending', 'B', 'active', 'user', ?, ?)", [o2, now, now])).toThrow();
      expect(() => db.run("INSERT INTO outlines (id, book_id, branch_id, kind, content_md, status, origin, created_at, updated_at) VALUES (?, 'b1', 'br1', 'arc', '{}', 'active', 'user', ?, ?)", [uuidv7(), now, now])).toThrow();
      // Partial unique context pin
      db.run("INSERT INTO context_pins (id, book_id, branch_id, target_kind, target_id, mode, created_at) VALUES ('p1', 'b1', 'br1', 'entity', 'e1', 'always_include', ?)", [now]);
      expect(() => db.run("INSERT INTO context_pins (id, book_id, branch_id, target_kind, target_id, mode, created_at) VALUES ('p2', 'b1', 'br1', 'entity', 'e1', 'always_include', ?)", [now])).toThrow();
      // Cover active partial unique
      db.run("INSERT INTO images (id, book_id, kind, provider, status, created_at) VALUES ('art1', 'b1', 'cover_art', 'mock', 'completed', ?)", [now]);
      db.run("INSERT INTO images (id, book_id, kind, provider, status, created_at) VALUES ('fin1', 'b1', 'cover_final', 'typst', 'completed', ?)", [now]);
      const lj = JSON.stringify({ title: 'T' });
      db.run("INSERT INTO cover_compositions (id, book_id, art_image_id, title, preset, layout_json, is_active, created_at, updated_at) VALUES ('c1', 'b1', 'art1', 'T', 'classic_serif', ?, 1, ?, ?)", [lj, now, now]);
      expect(() => db.run("INSERT INTO cover_compositions (id, book_id, art_image_id, title, preset, layout_json, is_active, created_at, updated_at) VALUES ('c2', 'b1', 'art1', 'T2', 'classic_serif', ?, 1, ?, ?)", [lj, now, now])).toThrow();
      // Embeddings expression unique index with null branch coalescing
      const blob = new Uint8Array(4);
      db.run("INSERT INTO embeddings (id, book_id, branch_id, owner_kind, owner_id, model, dim, content_hash, vector, created_at) VALUES ('em1', 'b1', NULL, 'revision_chunk', 'ch1', 'm', 1, 'h', ?, ?)", [blob, now]);
      expect(() => db.run("INSERT INTO embeddings (id, book_id, branch_id, owner_kind, owner_id, model, dim, content_hash, vector, created_at) VALUES ('em2', 'b1', NULL, 'revision_chunk', 'ch1', 'm', 1, 'h', ?, ?)", [blob, now])).toThrow();
      // FTS5 works
      db.run("INSERT INTO fts_chunks (revision_id, chunk_id, text) VALUES ('r1', 'c1', 'The sealed gate remembers every name')");
      const hit = db.get<any>("SELECT chunk_id FROM fts_chunks WHERE fts_chunks MATCH ?", ['"gate"']);
      expect(hit?.chunk_id).toBe('c1');
      // Migrations are idempotent
      const again = migrate(db, { allowBackup: false });
      expect(again.applied).toEqual([]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('upgrade path backs up existing DB before applying a new migration; rollback on failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-upgrade-'));
    try {
      const db = new Db(join(dir, 'library.db'));
      migrate(db, { migrations: [MIGRATIONS[0]], allowBackup: false });
      db.run("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('x', '1', 1)");
      const backupsDir = join(dir, 'backups');
      const res = migrate(db, {
        backupsDir,
        migrations: [...MIGRATIONS, { version: '9999_test', sql: 'CREATE TABLE extra (id TEXT PRIMARY KEY);' }],
      });
      expect(res.applied).toEqual(['0001_embedding_dim_auto', '0002_timeline_source_kind', '9999_test']);
      expect(res.backupPath).toBeTruthy();
      expect(existsSync(res.backupPath!)).toBe(true);
      // Failing migration rolls back its transaction and is not recorded
      expect(() =>
        migrate(db, { allowBackup: false, migrations: [...MIGRATIONS, { version: '9999_test', sql: 'SELECT 1;' }, { version: '9998_bad', sql: 'CREATE TABLE broken (x;' }] }),
      ).toThrow();
      const applied = db.all<{ version: string }>('SELECT version FROM schema_migrations').map((r) => r.version);
      expect(applied).toEqual(['0000_init', '0001_embedding_dim_auto', '0002_timeline_source_kind', '9999_test']);
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'broken'")).toBeNull();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('online backup, daily backup retention (7) and restore helper work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-backup-'));
    try {
      const lib = ensureLibraryLayout(dir);
      const { db } = openLibraryDb(dir);
      db.run("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('k', '1', 1)");
      // daily backup runs when none exists yet
      const first = runDailyBackupIfDue(db, dir);
      expect(first).toBeTruthy();
      // a second call within 24h is skipped
      expect(runDailyBackupIfDue(db, dir)).toBeNull();
      const path = backupDatabase(db, lib.backupsDir, 'library');
      expect(existsSync(path)).toBe(true);
      const backup = new Db(path);
      expect(backup.get<any>("SELECT value_json FROM app_settings WHERE key = 'k'")?.value_json).toBe('1');
      backup.close();
      db.close();
    } finally {
      await new Promise((r) => setTimeout(r, 50));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* Windows may briefly hold a SQLite handle; cleanup is best-effort in tests */
      }
    }
  });
});

describe('Phase 0 — runtime, config, secrets, logging, lock', () => {
  test('paths resolve under APPDATA/LOCALAPPDATA and library layout dirs are created', () => {
    const paths = resolvePaths({ APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L', USERPROFILE: 'C:\\U', BOOKWRITER_LIBRARY_DIR: undefined } as any);
    expect(paths.configFile).toContain('BookWriter');
    expect(paths.secretsFile).toContain('secrets.bin');
    expect(paths.defaultLibraryPath).toContain('Documents');
    const dir = mkdtempSync(join(tmpdir(), 'bw-layout-'));
    try {
      const layout = ensureLibraryLayout(dir);
      for (const d of [layout.assetsDir, layout.imagesDir, layout.coversDir, layout.tmpDir, layout.exportsDir, layout.backupsDir, layout.logsDir]) expect(existsSync(d)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('config load/save recovers from corrupt JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-cfg-'));
    try {
      const paths = resolvePaths({ BOOKWRITER_CONFIG_DIR: dir, BOOKWRITER_LIBRARY_DIR: join(dir, 'lib') } as any);
      const first = loadConfig(paths);
      expect(first.created).toBe(true);
      expect(existsSync(paths.configFile)).toBe(true);
      const cfg = { ...first.config, ollamaBaseUrl: 'http://127.0.0.1:9999' };
      saveConfig(paths, cfg);
      expect(loadConfig(paths).config.ollamaBaseUrl).toBe('http://127.0.0.1:9999');
      writeFileSync(paths.configFile, '{not valid json', 'utf8');
      const recovered = loadConfig(paths);
      expect(recovered.recoveredFromCorrupt).toBe(true);
      expect(recovered.config.ollamaBaseUrl).toBe('http://127.0.0.1:11434');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('secret store encrypts at rest, round-trips, reports last4 and handles tamper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-sec-'));
    try {
      const file = join(dir, 'secrets.bin');
      const store = new SecretStore(file, new TestEncryptor());
      await store.set('openrouterApiKey', 'sk-or-secret-12345678');
      expect(store.info('openrouterApiKey')).toEqual({ configured: true, last4: '5678' });
      const raw = readFileSync(file, 'utf8');
      expect(raw).not.toContain('sk-or-secret');
      const store2 = new SecretStore(file, new TestEncryptor());
      expect(await store2.get('openrouterApiKey')).toBe('sk-or-secret-12345678');
      // Tamper ciphertext
      const parsed = JSON.parse(raw);
      parsed.entries.openrouterApiKey.cipher = 'corrupted';
      writeFileSync(file, JSON.stringify(parsed));
      const store3 = new SecretStore(file, new TestEncryptor());
      await expect(store3.get('openrouterApiKey')).rejects.toMatchObject({ code: 'internal' });
      await store2.delete('openrouterApiKey');
      expect(store2.info('openrouterApiKey').configured).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('DPAPI round-trip works on Windows', async () => {
    if (process.platform !== 'win32') return;
    const enc = new DpapiEncryptor();
    const cipher = await enc.protect('hello-secret-42');
    expect(cipher).not.toContain('hello-secret-42');
    expect(await enc.unprotect(cipher)).toBe('hello-secret-42');
  }, 30000);

  test('logger redacts secrets, keys, tokens and launch query tokens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-log-'));
    try {
      const logger = new Logger({ dir, console: false });
      logger.registerSecret('sk-or-super-secret-value');
      logger.info('Calling provider', { authorization: 'Bearer abc', apiKey: 'sk-or-super-secret-value', note: 'failed with sk-or-super-secret-value', url: 'http://x/?launch=abc123' });
      const files = require('node:fs').readdirSync(dir);
      expect(files.length).toBe(1);
      const content = readFileSync(join(dir, files[0]), 'utf8');
      expect(content).not.toContain('sk-or-super-secret-value');
      expect(content).not.toContain('abc123');
      expect(content).toContain('[REDACTED]');
      const entry = JSON.parse(content.trim());
      expect(entry.authorization).toBe('[REDACTED]');
      expect(entry.apiKey).toBe('[REDACTED]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('single-instance lock blocks second live holder and recovers stale locks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bw-lock-'));
    try {
      const lockFile = join(dir, '.lock');
      const a = acquireLibraryLock(lockFile, { pid: process.pid, port: 12345 });
      expect(a.acquired).toBe(true);
      // Same process is allowed to reclaim (startup in tests); simulate other live pid
      writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, port: 2222, startedAt: Date.now() }));
      const b = acquireLibraryLock(lockFile, { pid: process.pid, port: 3333 });
      expect(b.acquired).toBe(false);
      expect(b.existing?.port).toBe(2222);
      // Stale lock (dead pid)
      writeFileSync(lockFile, JSON.stringify({ pid: 999999, port: 4444, startedAt: Date.now() }));
      const c = acquireLibraryLock(lockFile, { pid: process.pid, port: 5555 });
      expect(c.acquired).toBe(true);
      expect(c.staleRecovered?.pid).toBe(999999);
      expect(readLibraryLock(lockFile)?.port).toBe(5555);
      releaseLibraryLock(lockFile);
      expect(readLibraryLock(lockFile)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('path guards reject traversal and absolute paths; safeFileName strips bad chars', () => {
    expect(() => resolveWithin('C:\\lib\\assets', '../secrets.bin')).toThrow(AppError as any);
    expect(() => resolveWithin('C:\\lib\\assets', 'C:\\Windows\\win.ini')).toThrow();
    expect(() => resolveWithin('C:\\lib\\assets', 'ok/../../x')).toThrow();
    expect(safeFileName('My: Book/Title?')).toBe('My BookTitle');
    expect(safeFileName('   ', 'fallback')).toBe('fallback');
  });

  test('session token exchange, cookie and bearer validation', () => {
    const s = new SessionManager('launch-token-xyz');
    expect(s.validateBearer('Bearer launch-token-xyz')).toBe(true);
    expect(s.validateBearer('Bearer wrong')).toBe(false);
    expect(s.exchange('wrong')).toBeNull();
    const session = s.exchange('launch-token-xyz')!;
    expect(session).toBeTruthy();
    expect(s.validateCookieValue(session)).toBe(true);
    const parsed = parseCookies(`foo=bar; ${SESSION_COOKIE}=${session}`);
    expect(parsed[SESSION_COOKIE]!).toBe(session);
    expect(s.validateCookieHeader(`foo=bar; ${SESSION_COOKIE}=${session}`)).toBe(true);
    expect(s.validateCookieHeader('foo=bar')).toBe(false);
    const cookie = s.sessionCookieHeader();
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
  });
});

describe('Phase 0 — API security and conventions', () => {
  test('auth: health is public; other API routes require session or bearer; session sets HttpOnly cookie', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const health = await env.api('GET', '/api/health', undefined, { noAuth: true });
      expect(health.status).toBe(200);
      expect(health.body.ok).toBe(true);
      const unauth = await env.api('GET', '/api/app/info', undefined, { noAuth: true });
      expect(unauth.status).toBe(401);
      expect(unauth.body.error.code).toBe('auth_failed');
      const badSession = await env.api('POST', '/api/session', { token: 'wrong' }, { noAuth: true });
      expect(badSession.status).toBe(401);
      const good = await env.api('POST', '/api/session', { token: env.launchToken }, { noAuth: true });
      expect(good.status).toBe(200);
      const setCookie = good.headers.get('set-cookie')!;
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      const cookieValue = setCookie.split(';')[0];
      const viaCookie = await env.api('GET', '/api/app/info', undefined, { noAuth: true, headers: { Cookie: cookieValue } });
      expect(viaCookie.status).toBe(200);
      expect(viaCookie.body.libraryPath).toBeTruthy();
      // security headers present
      expect(viaCookie.headers.get('x-content-type-options')).toBe('nosniff');
      expect(viaCookie.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(viaCookie.headers.get('referrer-policy')).toBe('no-referrer');
      // no CORS wildcard
      expect(viaCookie.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      await env.close();
    }
  });

  test('host and origin checks reject cross-origin/cross-site mutations and bad hosts', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const evilOrigin = await env.api('POST', '/api/books', { title: 'X' }, { headers: { Origin: 'http://evil.example' } });
      expect(evilOrigin.status).toBe(403);
      const evilSite = await env.api('POST', '/api/books', { title: 'X' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      expect(evilSite.status).toBe(403);
      const badHost = await env.api('GET', '/api/health', undefined, { noAuth: true, headers: { Host: 'evil.example' } });
      expect(badHost.status).toBe(403);
      const ok = await env.api('POST', '/api/books', { title: 'Good' }, { headers: { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-origin' } });
      expect(ok.status).toBe(201);
    } finally {
      await env.close();
    }
  });

  test('validation errors are normalized with code validation_failed and details', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const bad = await env.api('POST', '/api/books', { title: 123 });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('validation_failed');
      expect(Array.isArray(bad.body.error.details)).toBe(true);
      const notFound = await env.api('GET', '/api/books/nope');
      expect(notFound.status).toBe(404);
      expect(notFound.body.error.code).toBe('not_found');
    } finally {
      await env.close();
    }
  });

  test('secrets API stores key encrypted and never returns plaintext; never appears in DB or logs', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      // fake openrouter base URL pointing at a test server that validates keys
      const fake = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname.endsWith('/key')) {
            if (req.headers.get('authorization') === 'Bearer sk-or-valid-key-98765') return Response.json({ data: { label: 'test' } });
            return Response.json({ error: { message: 'bad key' } }, { status: 401 });
          }
          return new Response('not found', { status: 404 });
        },
      });
      env.ctx.config = { ...env.ctx.config, openrouterBaseUrl: `http://127.0.0.1:${fake.port}/api/v1` };
      const bad = await env.api('PUT', '/api/providers/openrouter/key', { key: 'sk-or-invalid-key-00000' });
      expect(bad.status).toBe(401);
      expect(bad.body.error.code).toBe('auth_failed');
      const ok = await env.api('PUT', '/api/providers/openrouter/key', { key: 'sk-or-valid-key-98765' });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ configured: true, last4: '8765' });
      const status = await env.api('GET', '/api/providers/status');
      expect(status.status).toBe(200);
      expect(status.body.openrouter.configured).toBe(true);
      expect(JSON.stringify(status.body)).not.toContain('sk-or-valid-key');
      const testRes = await env.api('POST', '/api/providers/openrouter/test');
      expect(testRes.body.valid).toBe(true);
      const files = require('node:fs').readdirSync(env.ctx.library.root, { recursive: true }) as string[];
      for (const f of files) {
        if (!/\.(db|jsonl|json|bin)$/.test(f) && !f.endsWith('secrets.bin')) continue;
        const p = join(env.ctx.library.root, f);
        try {
          const st = require('node:fs').statSync(p);
          if (!st.isFile()) continue;
          const content = readFileSync(p);
          expect(content.includes(Buffer.from('sk-or-valid-key-98765'))).toBe(false);
        } catch {
          /* ignore */
        }
      }
      // secrets file itself is encrypted (TestEncryptor, not plaintext)
      const secretsRaw = readFileSync(env.ctx.paths.secretsFile, 'utf8');
      expect(secretsRaw).not.toContain('sk-or-valid-key-98765');
      const del = await env.api('DELETE', '/api/providers/openrouter/key');
      expect(del.body.configured).toBe(false);
      fake.stop(true);
    } finally {
      await env.close();
    }
  });

  test('settings and model profiles API: refuses unconfigured openrouter; mock allowed in dev/test', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const appSettings = await env.api('GET', '/api/settings/app');
      expect(appSettings.body.auto_cover_enabled).toBe(true);
      expect(appSettings.body.auto_memory_after_draft_accept).toBe(true);
      const put = await env.api('PUT', '/api/settings/app', { auto_cover_enabled: false, retrieval_top_k: 5 });
      expect(put.body.auto_cover_enabled).toBe(false);
      const refused = await env.api('PUT', '/api/settings/model-profiles', { profiles: [{ task: 'chapter_draft', provider: 'openrouter', model: 'x' }] });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('not_configured');
      const ok = await env.api('PUT', '/api/settings/model-profiles', { profiles: [{ task: 'chapter_draft', provider: 'mock', model: 'mock-text' }] });
      expect(ok.status).toBe(200);
      expect(ok.body.profiles).toHaveLength(1);
      const get = await env.api('GET', '/api/settings/model-profiles');
      expect(get.body.profiles[0].provider).toBe('mock');
    } finally {
      await env.close();
    }
  });

  test('onboarding flow: app info, library switch, profiles, demo streaming job, cancel, interrupt recovery', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 2 });
    try {
      configureMockProfiles(env.ctx);
      const info = await env.api('GET', '/api/app/info');
      expect(info.body.onboardingComplete).toBe(false);
      await env.api('PUT', '/api/settings/app', { onboarding_complete: true });
      expect((await env.api('GET', '/api/app/info')).body.onboardingComplete).toBe(true);

      // Switch library to a new folder
      const newLib = join(env.dir, 'library-2');
      const sw = await env.api('POST', '/api/library', { path: newLib });
      expect(sw.status).toBe(200);
      expect(existsSync(join(newLib, 'library.db'))).toBe(true);
      // After switch, settings are fresh (empty DB)
      expect((await env.api('GET', '/api/settings/model-profiles')).body.profiles).toHaveLength(0);
      // Reconfigure mock profiles in new library
      configureMockProfiles(env.ctx);

      // Start demo streaming job and verify SSE replay
      const start = await env.api('POST', '/api/demo/stream', { scenario: 'ok', delayMs: 5 });
      expect(start.status).toBe(202);
      const { jobId, runId } = start.body;
      // wait for completion
      const run = await waitForRun(env.ctx, runId);
      expect(run.status).toBe('completed');
      const events = env.ctx.hub.eventsSince(runId, 0);
      expect(events[0].type).toBe('run.started');
      expect(events[events.length - 1].type).toBe('run.completed');
      const seqs = events.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(events.some((e) => e.type === 'run.delta')).toBe(true);
      expect(events.some((e) => e.type === 'run.item')).toBe(true);
      expect(events.some((e) => e.type === 'run.progress')).toBe(true);
      const detail = await env.api('GET', `/api/jobs/${jobId}`);
      expect(detail.body.runId).toBe(runId);
      expect(detail.body.job.status).toBe('completed');

      // Cancel a slow run
      const slow = await env.api('POST', '/api/demo/stream', { scenario: 'slow', delayMs: 100 });
      await sleep(240);
      const cancel = await env.api('POST', `/api/runs/${slow.body.runId}/cancel`);
      expect(cancel.status).toBe(200);
      const cancelled = await waitForRun(env.ctx, slow.body.runId);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.partialOutput).toBeTruthy();
      const cancelledEvents = env.ctx.hub.eventsSince(slow.body.runId, 0);
      expect(cancelledEvents[cancelledEvents.length - 1].type).toBe('run.cancelled');
      // keep-partial is only for prose runs
      const keep = await env.api('POST', `/api/runs/${slow.body.runId}/keep-partial`);
      expect(keep.status).toBe(400);

      // Failure scenario yields normalized error and terminal run.failed
      const fail = await env.api('POST', '/api/demo/stream', { scenario: 'fail', delayMs: 2 });
      const failedRun = await waitForRun(env.ctx, fail.body.runId);
      expect(failedRun.status).toBe('failed');
      expect((failedRun.error as any).code).toBe('provider_error');
      const failEvents = env.ctx.hub.eventsSince(fail.body.runId, 0);
      expect(failEvents[failEvents.length - 1].type).toBe('run.failed');
    } finally {
      await env.close();
    }
  });

  test('startup recovery marks running jobs interrupted and preserves partial output', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const now = nowMs();
      const jobId = uuidv7();
      const runId = uuidv7();
      env.ctx.db.run(
        "INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at, started_at) VALUES (?, 'demo_stream', 'maintenance', '{}', 0, 'running', 1, 1, 0, ?, ?)",
        [jobId, now, now],
      );
      env.ctx.db.run(
        "INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, partial_output, created_at, started_at) VALUES (?, ?, 'demo_stream', 'mock', 'demo_stream', 'v1', 'h', 'running', 'some partial text', ?, ?)",
        [runId, jobId, now, now],
      );
      const queuedJob = uuidv7();
      env.ctx.db.run("INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at) VALUES (?, 'demo_stream', 'maintenance', ?, 0, 'queued', 0, 1, 0, ?)", [queuedJob, JSON.stringify({ scenario: 'ok', delayMs: 0 }), now]);
      env.ctx.db.run("INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, created_at) VALUES (?, ?, 'demo_stream', 'mock', 'demo_stream', 'v1', 'h', 'queued', ?)", [uuidv7(), queuedJob, now]);
      env.ctx.jobs.recoverInterrupted();
      const job = env.ctx.jobs.getJob(jobId);
      expect(job?.status).toBe('interrupted');
      const run = env.ctx.jobs.getRun(runId);
      expect(run?.status).toBe('interrupted');
      expect(run?.partialOutput).toBe('some partial text');
      const events = env.ctx.hub.eventsSince(runId, 0);
      expect(events[events.length - 1].type).toBe('run.failed');
      expect((events[events.length - 1].data.error as any).code).toBe('interrupted');
      expect(env.ctx.jobs.getJob(queuedJob)?.status).toBe('queued');
    } finally {
      await env.close();
    }
  });

  test('SSE endpoint replays events, resumes after seq, sends live events and closes on terminal', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 1 });
    const server = await env.startServer();
    try {
      configureMockProfiles(env.ctx);
      const start = await env.api('POST', '/api/demo/stream', { scenario: 'slow', delayMs: 120 });
      const { runId, jobId } = start.body;
      // Wait until at least one event is stored
      await sleep(60);
      const controller = new AbortController();
      const res = await fetch(`${server.url}/api/runs/${runId}/events?after=0`, {
        headers: { Authorization: `Bearer ${env.launchToken}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const received: Array<{ seq: number; type: string; data: any }> = [];
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (block.startsWith(':')) continue;
            let seq = 0;
            let type = '';
            let data: any = null;
            for (const line of block.split('\n')) {
              if (line.startsWith('id: ')) seq = Number(line.slice(4));
              else if (line.startsWith('event: ')) type = line.slice(7);
              else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
            }
            if (type) received.push({ seq, type, data });
            if (type === 'run.completed') {
              controller.abort();
              break;
            }
          }
        }
      } catch (e: any) {
        if (e?.name !== 'AbortError') throw e;
      } finally {
        clearTimeout(timeout);
      }
      expect(received.length).toBeGreaterThan(0);
      const seqs = received.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(received[received.length - 1].type).toBe('run.completed');
      // Resume from after=3 on completed run returns remaining events and closes
      const res2 = await fetch(`${server.url}/api/runs/${runId}/events?after=3`, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      const text2 = await res2.text();
      const events2 = text2.split('\n\n').filter((b) => b.includes('event:')).map((b) => {
        const lines = b.split('\n');
        return { seq: Number(lines.find((l) => l.startsWith('id: '))!.slice(4)), type: lines.find((l) => l.startsWith('event: '))!.slice(7) };
      });
      expect(events2.length).toBeGreaterThan(0);
      expect(events2[0].seq).toBeGreaterThan(3);
      expect(events2[events2.length - 1].type).toBe('run.completed');
      // Unknown run → 404
      const missing = await fetch(`${server.url}/api/runs/does-not-exist/events`, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      expect(missing.status).toBe(404);
    } finally {
      server.stop();
      await env.close();
    }
  });

  test('job lane concurrency and comfyui pause policy hook', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      configureMockProfiles(env.ctx);
      // Pause image_comfyui while local text job is running
      env.ctx.services.settings.setSetting('comfyui_pause_during_local', true);
      const now = nowMs();
      const localJob = uuidv7();
      env.ctx.db.run("INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at, started_at) VALUES (?, 'demo_stream', 'text_local', '{}', 0, 'running', 1, 1, 0, ?, ?)", [localJob, now, now]);
      env.ctx.db.run("INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, created_at) VALUES (?, ?, 'demo_stream', 'mock', 'demo_stream', 'v1', 'h', 'running', ?)", [uuidv7(), localJob, now]);
      const imgJob = uuidv7();
      env.ctx.db.run("INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at) VALUES (?, 'image_scene', 'image_comfyui', '{}', 0, 'queued', 0, 1, 0, ?)", [imgJob, now]);
      env.ctx.db.run("INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, created_at) VALUES (?, ?, 'image_scene', 'comfyui', 'image_scene', 'v1', 'h', 'queued', ?)", [uuidv7(), imgJob, now]);
      const remoteJob = uuidv7();
      env.ctx.db.run("INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at) VALUES (?, 'demo_stream', 'text_remote', ?, 0, 'queued', 0, 1, 0, ?)", [remoteJob, JSON.stringify({ scenario: 'ok', delayMs: 0 }), now]);
      env.ctx.db.run("INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, created_at) VALUES (?, ?, 'demo_stream', 'mock', 'demo_stream', 'v1', 'h', 'queued', ?)", [uuidv7(), remoteJob, now]);
      // Manually trigger tick via start(); local is running (not tracked in memory) so demo_stream remote completes; image_comfyui should stay queued while local active.
      env.ctx.jobs.recoverInterrupted(); // marks the seeded running local job interrupted! Re-seed as running after recovery for test.
      env.ctx.db.run("UPDATE jobs SET status='running', finished_at=NULL WHERE id = ?", [localJob]);
      env.ctx.db.run("UPDATE generation_runs SET status='running', finished_at=NULL WHERE job_id = ?", [localJob]);
      env.ctx.jobs.kick();
      await sleep(150);
      expect(env.ctx.jobs.getJob(remoteJob)?.status).toBe('completed');
      expect(env.ctx.jobs.getJob(imgJob)?.status).toBe('queued');
      // Once local job is no longer running, image job can be claimed (handler will fail since fake imageId, but status leaves queued)
      env.ctx.db.run("UPDATE jobs SET status='completed', finished_at=? WHERE id = ?", [nowMs(), localJob]);
      env.ctx.jobs.kick();
      await sleep(150);
      expect(env.ctx.jobs.getJob(imgJob)?.status).not.toBe('queued');
    } finally {
      await env.close();
    }
  });
});
