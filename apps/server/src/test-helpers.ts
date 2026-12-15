import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEXT_TASKS, type ProviderId, type TextTask } from '@bookwriter/shared';
import { AppContext } from './context';
import { createApp } from './app';
import { defaultConfig } from './runtime/config';
import { resolvePaths } from './runtime/paths';
import { TestEncryptor } from './security/secrets';
import { JobService } from './jobs/runner';
import type { Hono } from 'hono';

export interface TestEnv {
  ctx: AppContext;
  app: Hono;
  dir: string;
  launchToken: string;
  api: (method: string, path: string, body?: unknown, opts?: { headers?: Record<string, string>; raw?: boolean; noAuth?: boolean }) => Promise<{ status: number; body: any; text: string; headers: Headers }>;
  close: () => Promise<void>;
  startServer: () => Promise<{ url: string; port: number; stop: () => void }>;
}

let envCounter = 0;

export async function createTestEnv(opts: { startWorker?: boolean; mockDelayMs?: number; dsEnv?: Record<string, string | undefined>; libraryPath?: string } = {}): Promise<TestEnv> {
  envCounter++;
  const dir = mkdtempSync(join(tmpdir(), `bw-test-${envCounter}-`));
  const paths = resolvePaths({
    BOOKWRITER_CONFIG_DIR: join(dir, 'config'),
    BOOKWRITER_LOCAL_DIR: join(dir, 'local'),
    BOOKWRITER_LIBRARY_DIR: opts.libraryPath ?? join(dir, 'library'),
    APPDATA: join(dir, 'appdata'),
    LOCALAPPDATA: join(dir, 'localappdata'),
    USERPROFILE: dir,
    ...(opts.dsEnv ?? {}),
  });
  const config = defaultConfig(paths);
  const ctx = await AppContext.create({
    paths,
    config,
    allowMock: true,
    mockDelayMs: opts.mockDelayMs ?? 0,
    encryptor: new TestEncryptor(),
    quiet: true,
    startWorker: opts.startWorker !== false,
    launchToken: 'test-launch-token-123456',
    runDailyBackup: false,
  });
  const app = createApp(ctx);
  const launchToken = ctx.session.launchToken;
  const api: TestEnv['api'] = async (method, path, body, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (!o.noAuth) headers.Authorization = `Bearer ${launchToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await app.request(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, text, headers: res.headers };
  };
  const startServer = async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    ctx.port = server.port ?? null;
    return {
      url: `http://127.0.0.1:${server.port}`,
      port: server.port ?? 0,
      stop: () => server.stop(true),
    };
  };
  return {
    ctx,
    app,
    dir,
    launchToken,
    api,
    startServer,
    close: async () => {
      ctx.port = null;
      await ctx.dispose();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export function configureMockProfiles(
  ctx: AppContext,
  opts: { textProvider?: ProviderId; textModel?: string; tasks?: TextTask[]; includeImageBrief?: boolean; embedDim?: number; withEmbeddings?: boolean; withImages?: boolean; imageBriefTask?: boolean } = {},
) {
  const provider = opts.textProvider ?? 'mock';
  const model = opts.textModel ?? 'mock-text';
  const tasks = opts.tasks ?? (TEXT_TASKS as readonly TextTask[]);
  const profiles: any[] = [];
  for (const task of tasks) {
    if (task === 'image_brief' && opts.includeImageBrief === false) continue;
    if (opts.imageBriefTask === false && task === 'image_brief') continue;
    profiles.push({ task, provider, model, params: {}, fallbackProvider: null, fallbackModel: null });
  }
  ctx.services.settings.putModelProfiles(profiles);
  if (opts.withEmbeddings !== false) {
    const dim = opts.embedDim ?? 64;
    ctx.services.settings.setEmbeddingDefault({ provider: 'mock', model: `mock-embed-${dim}`, dim });
    ctx.services.settings.setSetting('embedding_default', { provider: 'mock', model: `mock-embed-${dim}`, dim });
  }
  if (opts.withImages !== false) {
    ctx.services.settings.setImageDefaults({
      cover: { provider: 'mock', model: 'mock-image' },
      scene: { provider: 'mock', model: 'mock-image' },
      aspectScene: '3:2',
    });
    ctx.services.settings.setSetting('auto_cover_enabled', true);
  }
  ctx.services.settings.setSetting('auto_memory_after_draft_accept', true);
}

export async function waitFor<T>(fn: () => T | null | undefined | false, opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const intervalMs = opts.intervalMs ?? 8;
  const start = Date.now();
  while (true) {
    const val = fn();
    if (val) return val as T;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out${opts.label ? `: ${opts.label}` : ''}`);
    await sleep(intervalMs);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitForRun(ctx: AppContext, runId: string, timeoutMs = 10000) {
  return waitFor(() => {
    const run = ctx.jobs.getRun(runId);
    if (run && ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run;
    return null;
  }, { timeoutMs, label: `run ${runId}` });
}

export async function waitForIdle(ctx: AppContext, timeoutMs = 15000) {
  await waitFor(() => {
    const row = ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued','running')");
    return (row?.c ?? 0) === 0;
  }, { timeoutMs, label: 'jobs idle' });
}

export async function waitForJob(ctx: AppContext, jobId: string, timeoutMs = 10000) {
  return waitForRun(ctx, ctx.db.get<any>('SELECT id FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [jobId])?.id ?? '', timeoutMs);
}

export async function createCanonBook(
  env: TestEnv,
  opts: { title?: string; withImages?: boolean; textModel?: string; style?: Record<string, unknown>; planningMode?: 'discovery' | 'outlined'; targetWords?: number; targetChapters?: number; autoMemory?: boolean } = {},
) {
  configureMockProfiles(env.ctx, { withImages: opts.withImages ?? false, textModel: opts.textModel });
  env.ctx.services.settings.setSetting('auto_cover_enabled', opts.withImages ? true : false);
  env.ctx.services.settings.setSetting('auto_memory_after_draft_accept', opts.autoMemory === true);
  const create = await env.api('POST', '/api/books', { title: opts.title ?? 'Canon Book', authorName: 'Test Author' });
  const bookId = create.body.book.id;
  const branchId = create.body.book.branches[0].id;
  const patch: Record<string, unknown> = {
    styleGuide: opts.style ?? { pov: 'third_limited', tense: 'past', tone: 'tense and lyrical', genre: 'fantasy', prose_rules: ['Avoid clichés'], audience: 'adult' },
    artStyleText: 'moody painterly digital illustration',
    targetWordCount: opts.targetWords ?? 4000,
    targetChapterCount: opts.targetChapters ?? 4,
    planningMode: opts.planningMode ?? 'discovery',
  };
  await env.api('PATCH', `/api/books/${bookId}`, patch);
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const seed = await env.api('POST', `${base}/world/seed`, { seedText: 'A sealed gate beneath a dying empire', guidance: { genre: 'fantasy', tone: 'grim' } });
  const seedRun = await waitForRun(env.ctx, seed.body.runId);
  expectStatus(seedRun.status, 'completed');
  const commit = await env.api('POST', `${base}/world/commit`);
  expectStatus(commit.status, 200);
  return { bookId, branchId, base };
}

function expectStatus(actual: string | number, expected: string | number) {
  if (actual !== expected) throw new Error(`Expected status ${expected}, got ${actual}`);
}

export async function createBookWithCanon(ctx: AppContext, env?: { api?: TestEnv['api'] }, title = 'Test Book') {
  // Uses services directly for speed unless api provided; creates book, seed/staging via direct manual world, commits.
  const book = ctx.services.books.createBook({ title, authorName: 'Test Author' });
  const branchId = book.branches[0].id;
  return { book, bookId: book.id, branchId };
}
