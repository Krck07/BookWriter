import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  APP_NAME,
  APP_VERSION,
  AppError,
  ChatMessageScopeSchema,
  ConfirmMentionSchema,
  ContextPinSchema,
  CoverCompositionInputSchema,
  CreateBookSchema,
  CreateChapterSchema,
  CreateEntitySchema,
  DemoJobSchema,
  EmbeddingSettingsSchema,
  ExportRequestSchema,
  ForkBranchSchema,
  GenerateBeatsSchema,
  GenerateDraftSchema,
  GenerateIdeasSchema,
  GenerateOutlinesSchema,
  IdeaInputSchema,
  ImageDefaultsSchema,
  ManualMentionSchema,
  MergeEntitiesSchema,
  ModelProfileSchema,
  OpenRouterKeySchema,
  OutlineInputSchema,
  PostChatMessageSchema,
  PutModelProfilesSchema,
  RegenerateEntitySchema,
  RelationInputSchema,
  RestoreRevisionSchema,
  SaveRevisionSchema,
  SceneBriefRequestSchema,
  SceneGenerateSchema,
  ThreadInputSchema,
  UpdateBookSchema,
  UpdateChapterSchema,
  UpdateEntitySchema,
  WorldAssistRequestSchema,
  WorldProfileInputSchema,
  WorldSeedRequestSchema,
  nowMs,
  uuidv7,
  type ContextManifest,
} from '@bookwriter/shared';
import type { AppContext } from '../context';
import type { RunEventEnvelope } from '../jobs/hub';
import { mapJobRow, mapRunRow } from '../jobs/runner';
import { parseJsonBody, parseQueryNumber, requireProfile, textLane, assertBook, assertBranch } from './helpers';
import { PROMPT_TEMPLATES, PROMPT_VERSIONS } from '../prompts/tasks';

const PatchIdeaSchema = z.object({ text: z.string().min(1).max(4000) });
const RestoreEntitySchema = z.object({ versionId: z.string().min(1) });
const PatchRelationSchema = RelationInputSchema.partial();
const PatchThreadSchema = ThreadInputSchema.partial();
const CreateThreadSchema = z.object({ title: z.string().max(200).optional().nullable() });
const LibrarySwitchSchema = z.object({ path: z.string().min(1) });
const ProviderUrlsSchema = z.object({
  ollamaBaseUrl: z.string().url().optional(),
  comfyuiBaseUrl: z.string().url().optional(),
  openrouterBaseUrl: z.string().url().optional(),
});
const RestoreBackupSchema = z.object({ backupName: z.string().min(1) });
const ActionBodySchema = z.object({}).passthrough().optional();
const EmbeddingDefaultPutSchema = z.union([
  z.object({ default: EmbeddingSettingsSchema.nullable() }),
  EmbeddingSettingsSchema,
]);
const WorldAssistMessageThread = z.object({
  message: z.string().min(1),
  threadId: z.string().optional(),
  selectedEntityId: z.string().optional(),
  selectedField: z.string().optional(),
});
const EntityLinkingStartSchema = z.object({ mentions: z.array(z.any()).optional() });
const CoverGenerateSchema = z.object({ prompt: z.string().max(8000).optional(), negativePrompt: z.string().max(2000).optional() }).optional();
const MemoryRefreshSchema = z.object({}).optional();
const SelectBodySchema = z.object({}).optional();
const EmptyBodySchema = z.object({}).passthrough().optional();

export function registerRoutes(app: Hono, ctx: AppContext, opts: { onShutdown?: () => void } = {}): void {
  const db = () => ctx.db;

  // ---------------- Session / app ----------------
  app.post('/api/session', async (c) => {
    const body = await parseJsonBody(c, z.object({ token: z.string().min(1) }));
    const session = ctx.session.exchange(body.token);
    if (!session) throw new AppError('auth_failed', 'Invalid launch token');
    c.header('Set-Cookie', ctx.session.sessionCookieHeader());
    return c.json({ ok: true, app: APP_NAME, version: APP_VERSION });
  });

  app.get('/api/health', (c) => c.json({ ok: true, app: APP_NAME, version: APP_VERSION, time: nowMs() }));

  app.get('/api/app/info', (c) => {
    const settings = ctx.services.settings;
    return c.json({
      app: APP_NAME,
      version: APP_VERSION,
      platform: process.platform,
      libraryPath: ctx.library.root,
      configFile: ctx.paths.configFile,
      logsDir: ctx.library.logsDir,
      backupsDir: ctx.library.backupsDir,
      exportsDir: ctx.library.exportsDir,
      allowMock: ctx.allowMock,
      onboardingComplete: settings.getSetting<boolean>('onboarding_complete', false) === true,
      providerUrls: {
        ollamaBaseUrl: ctx.config.ollamaBaseUrl,
        comfyuiBaseUrl: ctx.config.comfyuiBaseUrl,
        openrouterBaseUrl: ctx.config.openrouterBaseUrl,
      },
    });
  });

  app.post('/api/library', async (c) => {
    const body = await parseJsonBody(c, LibrarySwitchSchema);
    const res = ctx.switchLibrary(body.path);
    return c.json({ ok: true, ...res, library: { root: ctx.library.root } });
  });

  app.post('/api/app/quit', (c) => {
    if (opts.onShutdown) setTimeout(() => opts.onShutdown!(), 150);
    return c.json({ ok: true });
  });

  // ---------------- Settings ----------------
  app.get('/api/settings/app', (c) => {
    const all = ctx.services.settings.getAllSettings();
    return c.json({
      ...all,
      providerUrls: {
        ollamaBaseUrl: ctx.config.ollamaBaseUrl,
        comfyuiBaseUrl: ctx.config.comfyuiBaseUrl,
        openrouterBaseUrl: ctx.config.openrouterBaseUrl,
      },
    });
  });

  app.put('/api/settings/app', async (c) => {
    const body = await parseJsonBody(c, z.record(z.unknown()));
    const ui = body.ui_preferences ?? body.uiPreferences;
    const patch: Record<string, unknown> = { ...body };
    delete patch.ui_preferences;
    delete patch.uiPreferences;
    delete patch.library_path;
    delete patch.providerUrls;
    if (Object.keys(patch).length) ctx.services.settings.updateAppSettings(patch);
    if (ui && typeof ui === 'object') ctx.services.settings.updateUiPreferences(ui as Record<string, unknown>);
    return c.json(ctx.services.settings.getAllSettings());
  });

  app.put('/api/settings/provider-urls', async (c) => {
    const body = await parseJsonBody(c, ProviderUrlsSchema);
    const config = ctx.services.settings.updateProviderUrls(body);
    return c.json({ providerUrls: { ollamaBaseUrl: config.ollamaBaseUrl, comfyuiBaseUrl: config.comfyuiBaseUrl, openrouterBaseUrl: config.openrouterBaseUrl } });
  });

  app.get('/api/settings/model-profiles', (c) => c.json({ profiles: ctx.services.settings.listModelProfiles() }));

  app.put('/api/settings/model-profiles', async (c) => {
    const body = await parseJsonBody(c, PutModelProfilesSchema);
    const profiles = ctx.services.settings.putModelProfiles(body.profiles);
    return c.json({ profiles });
  });

  app.get('/api/settings/embeddings-default', (c) => c.json({ default: ctx.services.settings.getEmbeddingDefault() }));

  app.put('/api/settings/embeddings-default', async (c) => {
    const body = await parseJsonBody(c, EmbeddingDefaultPutSchema);
    const def = 'default' in body ? body.default : body;
    const saved = ctx.services.settings.setEmbeddingDefault(def ? { provider: def.provider, model: def.model, dim: def.dim } : null);
    return c.json({ default: saved });
  });

  app.get('/api/settings/image-defaults', (c) => c.json({ defaults: ctx.services.settings.getImageDefaults() }));

  app.put('/api/settings/image-defaults', async (c) => {
    const body = await parseJsonBody(c, ImageDefaultsSchema);
    const defaults = ctx.services.settings.setImageDefaults({ ...body, aspectScene: body.aspectScene ?? '3:2' });
    return c.json({ defaults });
  });

  // ---------------- Providers ----------------
  app.get('/api/providers/status', async (c) => c.json(await ctx.services.providers.getStatus()));

  app.put('/api/providers/openrouter/key', async (c) => {
    const body = await parseJsonBody(c, OpenRouterKeySchema);
    const info = await ctx.services.providers.putOpenRouterKey(body.key);
    return c.json({ configured: info.configured, last4: info.last4 });
  });

  app.delete('/api/providers/openrouter/key', async (c) => {
    const info = await ctx.services.providers.deleteOpenRouterKey();
    return c.json(info);
  });

  app.post('/api/providers/openrouter/test', async (c) => {
    let key: string | undefined;
    try {
      const body = await c.req.json();
      if (body && typeof body.key === 'string') key = body.key;
    } catch {
      /* optional body */
    }
    const res = await ctx.services.providers.testOpenRouterKey(key);
    return c.json(res);
  });

  app.get('/api/providers/ollama/models', async (c) => c.json(await ctx.services.providers.ollamaModels()));

  app.get('/api/providers/openrouter/models', async (c) => {
    const kind = (c.req.query('kind') ?? 'text') as 'text' | 'embedding' | 'image';
    if (!['text', 'embedding', 'image'].includes(kind)) throw new AppError('validation_failed', 'kind must be text, embedding, or image');
    return c.json(await ctx.services.providers.openrouterModels(kind));
  });

  app.post('/api/providers/comfyui/check', async (c) => c.json(await ctx.services.providers.comfyuiCheck()));
  app.get('/api/providers/comfyui/object-info', async (c) => c.json(await ctx.services.providers.comfyuiObjectInfo()));
  app.get('/api/providers/mock/models', async (c) => c.json(await ctx.services.providers.mockModels()));

  // ---------------- Books / branches ----------------
  app.get('/api/books', (c) => c.json({ books: ctx.services.books.listBooks() }));

  app.post('/api/books', async (c) => {
    const body = await parseJsonBody(c, CreateBookSchema);
    const book = ctx.services.books.createBook({ title: body.title, authorName: body.authorName });
    return c.json({ book }, 201);
  });

  app.get('/api/books/:bookId', (c) => c.json({ book: ctx.services.books.getBook(c.req.param('bookId')) }));

  app.patch('/api/books/:bookId', async (c) => {
    const body = await parseJsonBody(c, UpdateBookSchema);
    const book = ctx.services.books.updateBook(c.req.param('bookId'), body as any);
    return c.json({ book });
  });

  app.delete('/api/books/:bookId', (c) => c.json(ctx.services.books.deleteBook(c.req.param('bookId'))));

  app.get('/api/books/:bookId/branches', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json({ branches: ctx.services.books.listBranches(bookId) });
  });

  app.patch('/api/books/:bookId/branches/:branchId', async (c) => {
    const body = await parseJsonBody(c, z.object({ name: z.string().min(1).max(100) }));
    const branch = ctx.services.books.renameBranch(c.req.param('bookId'), c.req.param('branchId'), body.name);
    return c.json({ branch });
  });

  app.post('/api/books/:bookId/branches/fork', async (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const body = await parseJsonBody(c, ForkBranchSchema);
    const res = ctx.services.branching.startFork(bookId, body);
    return c.json({ ...res, status: 'queued' }, 202);
  });

  // Context pins
  app.get('/api/books/:bookId/context-pins', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const branchId = c.req.query('branchId');
    const rows = branchId
      ? db().all<any>('SELECT * FROM context_pins WHERE book_id = ? AND branch_id = ? ORDER BY created_at DESC', [bookId, branchId])
      : db().all<any>('SELECT * FROM context_pins WHERE book_id = ? ORDER BY created_at DESC', [bookId]);
    return c.json({
      pins: rows.map((r) => ({ id: r.id, bookId: r.book_id, branchId: r.branch_id, targetKind: r.target_kind, targetId: r.target_id ?? null, mode: r.mode, note: r.note ?? null, createdAt: r.created_at })),
    });
  });

  app.post('/api/books/:bookId/context-pins', async (c) => {
    const bookId = c.req.param('bookId');
    const body = await parseJsonBody(c, ContextPinSchema);
    assertBranch(ctx, bookId, body.branchId);
    const now = nowMs();
    let id: string | null = null;
    db().tx(() => {
      const targetId = body.targetId ?? null;
      if (body.targetKind !== 'note' && !targetId) throw new AppError('validation_failed', 'targetId is required for non-note pins');
      const existingSame = targetId
        ? db().get<any>('SELECT * FROM context_pins WHERE branch_id = ? AND target_kind = ? AND target_id = ? AND mode = ?', [body.branchId, body.targetKind, targetId, body.mode])
        : null;
      if (existingSame) {
        id = existingSame.id;
        return;
      }
      if (targetId) {
        db().run('DELETE FROM context_pins WHERE branch_id = ? AND target_kind = ? AND target_id = ? AND mode != ?', [body.branchId, body.targetKind, targetId, body.mode]);
      }
      id = uuidv7();
      db().run('INSERT INTO context_pins (id, book_id, branch_id, target_kind, target_id, mode, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        bookId,
        body.branchId,
        body.targetKind,
        body.targetKind === 'note' ? null : targetId,
        body.mode,
        body.note ?? null,
        now,
      ]);
    });
    const row = db().get<any>('SELECT * FROM context_pins WHERE id = ?', [id]);
    return c.json({ pin: { id: row.id, bookId: row.book_id, branchId: row.branch_id, targetKind: row.target_kind, targetId: row.target_id ?? null, mode: row.mode, note: row.note ?? null, createdAt: row.created_at } }, 201);
  });

  app.delete('/api/books/:bookId/context-pins/:pinId', (c) => {
    const bookId = c.req.param('bookId');
    const pinId = c.req.param('pinId');
    const row = db().get<any>('SELECT * FROM context_pins WHERE id = ? AND book_id = ?', [pinId, bookId]);
    if (!row) throw new AppError('not_found', 'Context pin not found');
    db().run('DELETE FROM context_pins WHERE id = ?', [pinId]);
    return c.json({ deleted: true });
  });

  // Embedding settings/status per book
  app.get('/api/books/:bookId/embedding-settings', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json({ settings: ctx.services.settings.getBookEmbeddingSettings(bookId), status: ctx.services.embeddings.getStatus(bookId) });
  });

  app.put('/api/books/:bookId/embedding-settings', async (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const body = await parseJsonBody(c, EmbeddingSettingsSchema);
    const res = ctx.services.settings.setBookEmbedding(bookId, body);
    return c.json({ settings: ctx.services.settings.getBookEmbeddingSettings(bookId), ...res });
  });

  app.get('/api/books/:bookId/embeddings/status', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json(ctx.services.embeddings.getStatus(bookId, c.req.query('branchId') ?? null));
  });

  app.post('/api/books/:bookId/embeddings/reembed', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const settings = ctx.services.settings.getBookEmbeddingSettings(bookId);
    if (!settings) throw new AppError('not_configured', 'No embedding model is configured for this book.');
    ctx.services.settings.validateEmbeddingSetting(settings);
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'embed_book',
      lane: ctx.services.embeddings.laneForProvider(settings.provider),
      payload: { bookId, branchId: null, force: true },
      task: 'embed_book',
      provider: settings.provider,
      model: settings.model,
      promptTemplate: 'embed_book',
      promptVersion: 'v1',
      bookId,
    });
    return c.json({ jobId, runId }, 202);
  });

  // ---------------- Branch-scoped world routes ----------------
  const checkBranch = (c: Context) => {
    const bookId = c.req.param('bookId') as string;
    const branchId = c.req.param('branchId') as string;
    assertBranch(ctx, bookId, branchId);
    return { bookId, branchId };
  };

  app.get('/api/books/:bookId/branches/:branchId/world', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json({ world: ctx.services.world.getWorld(bookId, branchId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/world/seed', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, WorldSeedRequestSchema);
    const profile = requireProfile(ctx, 'world_seed');
    const world = ctx.services.world.getWorld(bookId, branchId);
    if (world.mode === 'canon') throw new AppError('conflict_stale', 'The world is already committed to canon.');
    if (world.entities.length > 0 || world.profile.summary.trim()) {
      throw new AppError('conflict_stale', 'Staging already contains world content. Edit it, or start with an empty draft.');
    }
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'world_seed',
      lane: textLane(ctx, 'world_seed'),
      payload: { bookId, branchId, seedText: body.seedText ?? '', guidance: body.guidance ?? {} },
      task: 'world_seed',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.world_seed,
      promptVersion: PROMPT_VERSIONS.world_seed,
      bookId,
      branchId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.post('/api/books/:bookId/branches/:branchId/world/commit', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const result = ctx.services.world.commitToCanon(bookId, branchId);
    return c.json(result);
  });

  app.post('/api/books/:bookId/branches/:branchId/entities', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, CreateEntitySchema);
    const entity = ctx.services.world.createEntity(bookId, branchId, body as any);
    return c.json({ entity }, 201);
  });

  app.post('/api/books/:bookId/branches/:branchId/entities/merge', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, MergeEntitiesSchema);
    const result = ctx.services.world.mergeEntities(bookId, branchId, body);
    return c.json(result);
  });

  app.patch('/api/books/:bookId/branches/:branchId/entities/:entityId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, UpdateEntitySchema);
    const entity = ctx.services.world.updateEntity(bookId, branchId, c.req.param('entityId'), body as any);
    return c.json({ entity });
  });

  app.delete('/api/books/:bookId/branches/:branchId/entities/:entityId', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json(ctx.services.world.deleteEntity(bookId, branchId, c.req.param('entityId')));
  });

  app.post('/api/books/:bookId/branches/:branchId/entities/:entityId/regenerate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, RegenerateEntitySchema);
    const entityId = c.req.param('entityId');
    ctx.services.world.getEntityView(branchId, entityId);
    const profile = requireProfile(ctx, 'world_assist');
    const world = ctx.services.world.getWorld(bookId, branchId);
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'world_assist',
      lane: textLane(ctx, 'world_assist'),
      payload: { bookId, branchId, mode: world.mode === 'canon' ? 'canon' : 'draft', action: 'regenerate', entityId, field: body.field ?? null, instruction: body.instruction ?? '' },
      task: 'world_assist',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: 'world_assist',
      promptVersion: PROMPT_VERSIONS.world_assist,
      bookId,
      branchId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/entities/:entityId/history', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json({ history: ctx.services.world.entityHistory(bookId, branchId, c.req.param('entityId')) });
  });

  app.post('/api/books/:bookId/branches/:branchId/entities/:entityId/restore', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, RestoreEntitySchema);
    const entity = ctx.services.world.restoreEntityVersion(bookId, branchId, c.req.param('entityId'), body.versionId);
    return c.json({ entity });
  });

  app.post('/api/books/:bookId/branches/:branchId/relations', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, RelationInputSchema);
    const relation = ctx.services.world.createRelation(bookId, branchId, body);
    return c.json({ relation }, 201);
  });

  app.patch('/api/books/:bookId/branches/:branchId/relations/:relationId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, PatchRelationSchema);
    const relation = ctx.services.world.updateRelation(bookId, branchId, c.req.param('relationId'), body);
    return c.json({ relation });
  });

  app.delete('/api/books/:bookId/branches/:branchId/relations/:relationId', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json(ctx.services.world.deleteRelation(bookId, branchId, c.req.param('relationId')));
  });

  app.post('/api/books/:bookId/branches/:branchId/threads', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, ThreadInputSchema);
    const thread = ctx.services.world.createThread(bookId, branchId, body);
    return c.json({ thread }, 201);
  });

  app.patch('/api/books/:bookId/branches/:branchId/threads/:threadId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, PatchThreadSchema);
    const thread = ctx.services.world.updateThread(bookId, branchId, c.req.param('threadId'), body);
    return c.json({ thread });
  });

  app.delete('/api/books/:bookId/branches/:branchId/threads/:threadId', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json(ctx.services.world.deleteThread(bookId, branchId, c.req.param('threadId')));
  });

  app.patch('/api/books/:bookId/branches/:branchId/profile', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, WorldProfileInputSchema);
    const profile = ctx.services.world.updateProfile(bookId, branchId, body);
    return c.json({ profile });
  });

  app.post('/api/books/:bookId/branches/:branchId/world/assist', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, WorldAssistMessageThread);
    const profile = requireProfile(ctx, 'world_assist');
    const world = ctx.services.world.getWorld(bookId, branchId);
    let threadId = body.threadId;
    if (threadId) {
      const t = ctx.services.chapters.verifyThread(threadId, bookId);
      if (t.scope !== 'world_assist' || t.branch_id !== branchId) throw new AppError('not_found', 'World assist thread not found');
    } else {
      const created = ctx.services.chapters.createThread(bookId, branchId, { scope: 'world_assist', title: body.message.slice(0, 60) });
      threadId = created.thread.id;
    }
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'world_assist',
      lane: textLane(ctx, 'world_assist'),
      payload: { bookId, branchId, mode: world.mode === 'canon' ? 'canon' : 'draft', threadId, message: body.message, selectedEntityId: body.selectedEntityId ?? null, selectedField: body.selectedField ?? null },
      task: 'world_assist',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: 'world_assist',
      promptVersion: PROMPT_VERSIONS.world_assist,
      bookId,
      branchId,
    });
    return c.json({ jobId, runId, threadId }, 202);
  });

  // Branch threads list (world assist etc.)
  app.get('/api/books/:bookId/branches/:branchId/threads', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const scope = c.req.query('scope');
    return c.json({ threads: ctx.services.chapters.listThreads(bookId, branchId, { scope, chapterId: c.req.query('chapterId') }) });
  });

  // ---------------- Planning ----------------
  app.post('/api/books/:bookId/branches/:branchId/book-premise/generate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const bodyRaw = await c.req.json().catch(() => ({}));
    const body = GenerateIdeasSchema.parse(bodyRaw ?? {});
    const worldProfile = db().get<any>('SELECT canon_status, summary FROM world_profiles WHERE branch_id = ?', [branchId]);
    const canonCount = db().get<{ c: number }>("SELECT COUNT(DISTINCT entity_id) AS c FROM entity_versions WHERE branch_id = ? AND status = 'canon'", [branchId])?.c ?? 0;
    if (!worldProfile || worldProfile.canon_status !== 'canon' || (canonCount === 0 && !String(worldProfile.summary ?? '').trim())) {
      throw new AppError('validation_failed', 'Commit your world to canon (with a summary or at least one entity) before generating book premise ideas.');
    }
    const profile = requireProfile(ctx, 'book_premise');
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'book_premise',
      lane: textLane(ctx, 'book_premise'),
      payload: { bookId, branchId, steerNote: body.steerNote ?? '' },
      task: 'book_premise',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.book_premise,
      promptVersion: PROMPT_VERSIONS.book_premise,
      bookId,
      branchId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/ideas', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const parentRaw = c.req.query('parentChapterId');
    const parent = parentRaw === undefined ? undefined : parentRaw === 'null' || parentRaw === '' ? null : parentRaw;
    return c.json({ ideas: ctx.services.planning.listIdeas(bookId, branchId, { kind: c.req.query('kind'), parentChapterId: parent }) });
  });

  app.post('/api/books/:bookId/branches/:branchId/ideas', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, IdeaInputSchema);
    const idea = ctx.services.planning.createIdea(bookId, branchId, body);
    return c.json({ idea }, 201);
  });

  app.patch('/api/books/:bookId/branches/:branchId/ideas/:ideaId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, PatchIdeaSchema);
    const idea = ctx.services.planning.getIdea(c.req.param('ideaId'));
    if (idea.branchId !== branchId || idea.bookId !== bookId) throw new AppError('not_found', 'Idea not found');
    return c.json({ idea: ctx.services.planning.updateIdea(idea.id, body, bookId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/ideas/:ideaId/select', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const idea = ctx.services.planning.getIdea(c.req.param('ideaId'));
    if (idea.branchId !== branchId || idea.bookId !== bookId) throw new AppError('not_found', 'Idea not found');
    const res = ctx.services.planning.selectIdea(idea.id, bookId);
    return c.json(res);
  });

  app.post('/api/books/:bookId/branches/:branchId/chapter-premise/generate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const bodyRaw = await c.req.json().catch(() => ({}));
    const body = GenerateIdeasSchema.parse(bodyRaw ?? {});
    const profile = requireProfile(ctx, 'chapter_premise');
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'chapter_premise',
      lane: textLane(ctx, 'chapter_premise'),
      payload: { bookId, branchId, steerNote: body.steerNote ?? '', parentChapterId: body.parentChapterId ?? null },
      task: 'chapter_premise',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.chapter_premise,
      promptVersion: PROMPT_VERSIONS.chapter_premise,
      bookId,
      branchId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.post('/api/books/:bookId/branches/:branchId/outlines/generate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, GenerateOutlinesSchema);
    const task = body.kind === 'ending' ? 'ending_ideas' : 'arc_outline';
    const profile = requireProfile(ctx, task);
    const { jobId, runId } = ctx.jobs.startJob({
      kind: task,
      lane: textLane(ctx, task),
      payload: { bookId, branchId, steerNote: body.steerNote ?? '', endingId: body.endingId ?? null },
      task,
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES[task],
      promptVersion: PROMPT_VERSIONS[task],
      bookId,
      branchId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/outlines', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json({ outlines: ctx.services.planning.listOutlines(bookId, branchId, c.req.query('kind')) });
  });

  app.post('/api/books/:bookId/branches/:branchId/outlines', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, z.object({ kind: z.enum(['ending', 'arc']), text: z.string().optional(), content: z.any().optional(), activate: z.boolean().optional() }));
    const outline = ctx.services.planning.createOutline(bookId, branchId, body as any);
    return c.json({ outline }, 201);
  });

  app.patch('/api/books/:bookId/branches/:branchId/outlines/:outlineId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, OutlineInputSchema);
    const existing = ctx.services.planning.getOutline(c.req.param('outlineId'));
    if (existing.branchId !== branchId || existing.bookId !== bookId) throw new AppError('not_found', 'Outline not found');
    return c.json({ outline: ctx.services.planning.updateOutline(existing.id, body as any, bookId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/outlines/:outlineId/activate', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const existing = ctx.services.planning.getOutline(c.req.param('outlineId'));
    if (existing.branchId !== branchId || existing.bookId !== bookId) throw new AppError('not_found', 'Outline not found');
    return c.json({ outline: ctx.services.planning.activateOutline(existing.id, bookId) });
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json({ chapters: ctx.services.chapters.listChapters(bookId, branchId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const body = await parseJsonBody(c, CreateChapterSchema);
    const chapter = ctx.services.chapters.createChapter(bookId, branchId, body);
    return c.json({ chapter }, 201);
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ chapter: ctx.services.chapters.getChapter(chapterId, bookId) });
  });

  app.patch('/api/books/:bookId/branches/:branchId/chapters/:chapterId', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, UpdateChapterSchema);
    return c.json({ chapter: ctx.services.chapters.updateChapter(chapterId, body as any) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/beats/generate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, GenerateBeatsSchema.partial());
    const profile = requireProfile(ctx, 'chapter_beats');
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'chapter_beats',
      lane: textLane(ctx, 'chapter_beats'),
      payload: { bookId, branchId, chapterId, steerNote: body.steerNote ?? '' },
      task: 'chapter_beats',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.chapter_beats,
      promptVersion: PROMPT_VERSIONS.chapter_beats,
      bookId,
      branchId,
      chapterId,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/beat-candidates', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ candidates: ctx.services.chapters.listBeatCandidates(chapterId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/beat-candidates/:candidateId/select', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const cand = db().get<any>('SELECT * FROM beat_candidates WHERE id = ? AND chapter_id = ?', [c.req.param('candidateId'), chapterId]);
    if (!cand) throw new AppError('not_found', 'Beat candidate not found');
    return c.json({ chapter: ctx.services.chapters.selectBeatCandidate(cand.id, bookId) });
  });

  // ---------------- Writing / revisions / proposals ----------------
  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/revisions', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, SaveRevisionSchema);
    const res = ctx.services.chapters.saveManualRevision(chapterId, body.docJson, body.label ?? null);
    return c.json(res, res.created ? 201 : 200);
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/revisions', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ revisions: ctx.services.chapters.listRevisions(chapterId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/restore-revision', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, RestoreRevisionSchema);
    return c.json(ctx.services.chapters.restoreRevision(chapterId, body.revisionId));
  });

  app.get('/api/revisions/:revisionId', (c) => c.json({ revision: ctx.services.chapters.getRevision(c.req.param('revisionId')) }));

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/draft', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    const { chapter } = ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, GenerateDraftSchema);
    const profile = requireProfile(ctx, 'chapter_draft');
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'chapter_draft',
      lane: textLane(ctx, 'chapter_draft'),
      payload: { bookId, branchId, chapterId, steerNote: body.steerNote ?? '' },
      task: 'chapter_draft',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.chapter_draft,
      promptVersion: PROMPT_VERSIONS.chapter_draft,
      bookId,
      branchId,
      chapterId,
      revisionId: chapter.active_revision_id ?? null,
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/proposals', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ proposals: ctx.services.chapters.listProposals(chapterId) });
  });

  app.get('/api/edit-proposals/:proposalId', (c) => c.json({ proposal: ctx.services.chapters.getProposal(c.req.param('proposalId'), c.req.query('bookId')) }));

  app.post('/api/edit-proposals/:proposalId/accept', (c) => {
    const res = ctx.services.chapters.acceptProposal(c.req.param('proposalId'), c.req.query('bookId'));
    return c.json(res);
  });

  app.post('/api/edit-proposals/:proposalId/reject', (c) => {
    const res = ctx.services.chapters.rejectProposal(c.req.param('proposalId'), c.req.query('bookId'));
    return c.json(res);
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/memory/refresh', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const jobs = ctx.services.memory.startMemoryJobsForChapter(bookId, branchId, chapterId, {});
    return c.json({ jobs }, 202);
  });

  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/memory', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ memory: ctx.services.memory.getMemoryStatus(chapterId) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/mentions/entity-linking', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, EntityLinkingStartSchema);
    const profile = requireProfile(ctx, 'entity_linking');
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'entity_linking',
      lane: textLane(ctx, 'entity_linking'),
      payload: { bookId, branchId, chapterId, mentions: body.mentions },
      task: 'entity_linking',
      provider: profile.provider,
      model: profile.model,
      promptTemplate: PROMPT_TEMPLATES.entity_linking,
      promptVersion: PROMPT_VERSIONS.entity_linking,
      bookId,
      branchId,
      chapterId,
    });
    return c.json({ jobId, runId }, 202);
  });

  // Chapter chat threads
  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/threads', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    return c.json({ threads: ctx.services.chapters.listThreads(bookId, branchId, { scope: 'chapter_edit', chapterId }) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/threads', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, CreateThreadSchema).catch(() => ({ title: undefined }));
    const thread = ctx.services.chapters.createThread(bookId, branchId, { scope: 'chapter_edit', chapterId, title: body.title ?? 'Chapter chat' });
    return c.json({ thread: thread.thread }, 201);
  });

  app.get('/api/threads/:threadId', (c) => {
    const thread = ctx.services.chapters.verifyThread(c.req.param('threadId'), c.req.query('bookId'));
    if (thread.chapter_id && thread.scope === 'chapter_edit') {
      // ensure the chapter still exists / ownership intact
      ctx.services.chapters.verifyChapter(thread.chapter_id, thread.book_id);
    }
    return c.json(ctx.services.chapters.getThread(thread.id, c.req.query('bookId')));
  });

  app.post('/api/threads/:threadId/messages', async (c) => {
    const body = await parseJsonBody(c, PostChatMessageSchema);
    const res = ctx.services.chapters.postChatMessage(c.req.param('threadId'), body as any, c.req.query('bookId'));
    return c.json(res, 202);
  });

  // Mentions
  app.get('/api/books/:bookId/branches/:branchId/chapters/:chapterId/mentions', (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const revision = c.req.query('revision') === 'all' ? 'all' : 'active';
    return c.json({ mentions: ctx.services.memory.listChapterMentions(chapterId, { status: c.req.query('status'), revision }) });
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/mentions', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, ManualMentionSchema);
    const mention = ctx.services.memory.addManualMention(chapterId, body);
    return c.json({ mention }, 201);
  });

  app.post('/api/mentions/:mentionId/confirm', async (c) => {
    const body = await parseJsonBody(c, ConfirmMentionSchema);
    return c.json({ mention: ctx.services.memory.confirmMention(c.req.param('mentionId'), body.entityId) });
  });

  app.post('/api/mentions/:mentionId/reject', (c) => c.json({ mention: ctx.services.memory.rejectMention(c.req.param('mentionId')) }));

  // ---------------- Change sets / review inbox ----------------
  app.get('/api/books/:bookId/branches/:branchId/change-sets', (c) => {
    const { bookId, branchId } = checkBranch(c);
    return c.json({
      changeSets: ctx.services.changeSets.listChangeSets(bookId, branchId, {
        status: c.req.query('status'),
        scope: c.req.query('scope'),
        chapterId: c.req.query('chapterId'),
        includeChanges: c.req.query('includeChanges') === '1' || c.req.query('includeChanges') === 'true',
      }),
    });
  });

  app.get('/api/change-sets/:changeSetId', (c) => c.json({ changeSet: ctx.services.changeSets.getChangeSet(c.req.param('changeSetId'), c.req.query('bookId')) }));

  app.post('/api/change-sets/:changeSetId/changes/:changeId/accept', (c) => {
    const bookId = c.req.query('bookId');
    return c.json(ctx.services.changeSets.acceptChange(c.req.param('changeSetId'), c.req.param('changeId'), bookId));
  });

  app.post('/api/change-sets/:changeSetId/changes/:changeId/reject', (c) => {
    const bookId = c.req.query('bookId');
    return c.json(ctx.services.changeSets.rejectChange(c.req.param('changeSetId'), c.req.param('changeId'), bookId));
  });

  app.post('/api/change-sets/:changeSetId/accept', (c) => c.json(ctx.services.changeSets.acceptSet(c.req.param('changeSetId'), c.req.query('bookId'))));
  app.post('/api/change-sets/:changeSetId/reject', (c) => c.json(ctx.services.changeSets.rejectSet(c.req.param('changeSetId'), c.req.query('bookId'))));

  app.get('/api/books/:bookId/review-inbox', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json(ctx.services.memory.getReviewInbox(bookId, c.req.query('branchId') ?? null));
  });

  // ---------------- Runs / jobs / SSE ----------------
  app.post('/api/demo/stream', async (c) => {
    const body = await parseJsonBody(c, DemoJobSchema.partial().transform((v) => ({ scenario: v.scenario ?? 'ok', delayMs: v.delayMs ?? 60 })));
    const { jobId, runId } = ctx.jobs.startJob({
      kind: 'demo_stream',
      lane: 'maintenance',
      payload: { scenario: body.scenario, delayMs: body.delayMs },
      task: 'demo_stream',
      provider: 'mock',
      model: 'demo',
      promptTemplate: 'demo_stream',
      promptVersion: 'v1',
    });
    return c.json({ jobId, runId }, 202);
  });

  app.get('/api/runs', (c) => {
    const where: string[] = [];
    const params: any[] = [];
    for (const [q, col] of [
      ['bookId', 'book_id'],
      ['branchId', 'branch_id'],
      ['chapterId', 'chapter_id'],
      ['task', 'task'],
      ['status', 'status'],
    ] as const) {
      const v = c.req.query(q);
      if (v) {
        where.push(`${col} = ?`);
        params.push(v);
      }
    }
    const limit = Math.max(1, Math.min(200, parseQueryNumber(c, 'limit', 30) ?? 30));
    const sql = `SELECT * FROM generation_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);
    const rows = db().all<any>(sql, params);
    return c.json({ runs: rows.map((r) => ctx.jobs.getRun(r.id) ?? mapRunRow(r)) });
  });

  app.get('/api/runs/:runId/events', (c) => {
    const runId = c.req.param('runId');
    const run = ctx.jobs.getRun(runId);
    if (!run) throw new AppError('not_found', 'Run not found');
    const headerAfter = c.req.header('last-event-id');
    const after = Math.max(0, Number(c.req.query('after') ?? headerAfter ?? 0) || 0);
    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let unsub: (() => void) | null = null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        let last = after;
        const send = (ev: RunEventEnvelope) => {
          const payload = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
          controller.enqueue(encoder.encode(payload));
        };
        const close = () => {
          if (closed) return;
          closed = true;
          if (heartbeat) clearInterval(heartbeat);
          if (unsub) unsub();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        cleanup = close;
        const stored = ctx.hub.eventsSince(runId, after);
        let terminalSent = false;
        for (const ev of stored) {
          send(ev);
          last = Math.max(last, ev.seq);
          if (ctx.hub.isTerminalEvent(ev.type)) terminalSent = true;
        }
        let cur = ctx.jobs.getRun(runId);
        if (cur && ['completed', 'failed', 'cancelled', 'interrupted'].includes(cur.status)) {
          if (!terminalSent) {
            // Synthesize a terminal event for runs interrupted without one (e.g. legacy/crash).
            const err = cur.error ?? new AppError('interrupted', 'Run is no longer active').toJSON();
            const type = cur.status === 'completed' ? 'run.completed' : cur.status === 'cancelled' ? 'run.cancelled' : 'run.failed';
            const data = type === 'run.failed' ? { status: 'failed', error: err, partialAvailable: Boolean(cur.partialOutput) } : type === 'run.cancelled' ? { status: 'cancelled', partialAvailable: Boolean(cur.partialOutput) } : { status: 'completed', result: {} };
            ctx.hub.emit(runId, type, data as Record<string, unknown>);
            for (const ev of ctx.hub.eventsSince(runId, last)) {
              send(ev);
              last = ev.seq;
            }
          }
          close();
          return;
        }
        unsub = ctx.hub.subscribe(runId, (ev) => {
          if (closed) return;
          if (ev.seq <= last) return;
          last = ev.seq;
          try {
            send(ev);
          } catch {
            close();
            return;
          }
          if (ctx.hub.isTerminalEvent(ev.type)) close();
        });
        heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            close();
          }
        }, 15000);
        if (typeof (heartbeat as any).unref === 'function') (heartbeat as any).unref();
      },
      cancel() {
        if (cleanup) cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.get('/api/runs/:runId', (c) => {
    const run = ctx.jobs.getRun(c.req.param('runId'));
    if (!run) throw new AppError('not_found', 'Run not found');
    return c.json({ run });
  });

  app.post('/api/runs/:runId/cancel', (c) => c.json(ctx.jobs.cancelByRunId(c.req.param('runId'))));

  app.post('/api/runs/:runId/keep-partial', (c) => c.json(ctx.services.chapters.keepPartialRun(c.req.param('runId'))));

  app.get('/api/jobs/:jobId', (c) => {
    const jobId = c.req.param('jobId');
    const job = ctx.jobs.getJob(jobId);
    if (!job) throw new AppError('not_found', 'Job not found');
    const runRow = db().get<any>('SELECT * FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [jobId]);
    const jobRow = db().get<any>('SELECT * FROM jobs WHERE id = ?', [jobId]);
    return c.json({ job: { ...job, progress: jobRow?.progress_json ? JSON.parse(jobRow.progress_json) : null, error: jobRow?.error_json ? JSON.parse(jobRow.error_json) : null }, runId: runRow?.id ?? null, run: runRow ? mapRunRow(runRow) : null });
  });

  app.post('/api/jobs/:jobId/cancel', (c) => c.json(ctx.jobs.cancelJob(c.req.param('jobId'))));
  app.post('/api/jobs/:jobId/retry', (c) => c.json(ctx.jobs.retryJob(c.req.param('jobId')), 202));

  // ---------------- Covers / images ----------------
  app.post('/api/books/:bookId/cover/generate', async (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const body = await parseJsonBody(c, CoverGenerateSchema);
    const res = ctx.services.covers.startCoverGeneration(bookId, { prompt: body?.prompt, negativePrompt: body?.negativePrompt });
    return c.json(res, 202);
  });

  app.get('/api/books/:bookId/cover', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json(ctx.services.covers.getCover(bookId));
  });

  app.put('/api/books/:bookId/cover/composition', async (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new AppError('validation_failed', 'Request body must be valid JSON');
    }
    const res = ctx.services.covers.putComposition(bookId, raw);
    return c.json(res, 202);
  });

  app.post('/api/books/:bookId/cover/prompts/preview', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json(ctx.services.covers.previewBrief(bookId));
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/images/brief', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, SceneBriefRequestSchema.partial());
    const res = ctx.services.images.startSceneBrief(bookId, branchId, chapterId, { blockIds: body.blockIds, instruction: body.instruction, aspectRatio: body.aspectRatio });
    return c.json(res, 202);
  });

  app.post('/api/books/:bookId/branches/:branchId/chapters/:chapterId/images/generate', async (c) => {
    const { bookId, branchId } = checkBranch(c);
    const chapterId = c.req.param('chapterId');
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const body = await parseJsonBody(c, SceneGenerateSchema);
    const res = ctx.services.images.startSceneImage(bookId, branchId, chapterId, body as any);
    return c.json(res, 202);
  });

  app.get('/api/books/:bookId/images', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const images = ctx.services.images.listImages(bookId, {
      kind: c.req.query('kind'),
      chapterId: c.req.query('chapterId'),
      status: c.req.query('status'),
      includeArchived: c.req.query('includeArchived') === '1' || c.req.query('includeArchived') === 'true',
    });
    return c.json({ images });
  });

  app.get('/api/images/:imageId/file', (c) => {
    const file = ctx.services.images.getImageFile(c.req.param('imageId'));
    return new Response(file.bytes as any, {
      headers: {
        'Content-Type': file.mime,
        'Content-Length': String(file.bytes.length),
        'Content-Disposition': `inline; filename="${file.fileName}"`,
        'Cache-Control': 'private, max-age=60',
      },
    });
  });

  app.get('/api/images/:imageId', (c) => c.json({ image: ctx.services.images.getImage(c.req.param('imageId'), c.req.query('bookId')) }));

  app.post('/api/images/:imageId/archive', (c) => c.json({ image: ctx.services.images.archiveImage(c.req.param('imageId'), c.req.query('bookId')) }));
  app.post('/api/images/:imageId/activate', (c) => c.json(ctx.services.images.activateImage(c.req.param('imageId'), c.req.query('bookId'))));

  // ---------------- Exports / backups / maintenance ----------------
  app.post('/api/books/:bookId/export', async (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const bodyRaw = await c.req.json().catch(() => null);
    if (!bodyRaw) throw new AppError('validation_failed', 'Request body must be valid JSON');
    const res = ctx.services.exports.startExport(bookId, bodyRaw);
    return c.json(res, 202);
  });

  app.get('/api/books/:bookId/exports', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    return c.json({ exports: ctx.services.exports.listExports(bookId) });
  });

  app.get('/api/books/:bookId/exports/:fileName', (c) => {
    const bookId = c.req.param('bookId');
    assertBook(ctx, bookId);
    const file = ctx.services.exports.getExportFile(bookId, c.req.param('fileName'));
    return new Response(file.bytes as any, {
      headers: {
        'Content-Type': file.mime,
        'Content-Length': String(file.bytes.length),
        'Content-Disposition': `attachment; filename="${c.req.param('fileName')}"`,
      },
    });
  });

  app.post('/api/maintenance/backup', (c) => c.json({ backup: ctx.services.backups.createBackup() }, 201));
  app.get('/api/maintenance/backups', (c) => c.json({ backups: ctx.services.backups.listBackups() }));

  app.post('/api/maintenance/restore', async (c) => {
    const body = await parseJsonBody(c, RestoreBackupSchema);
    const res = await ctx.services.backups.restoreBackup(body.backupName);
    return c.json(res);
  });

  app.post('/api/maintenance/rebuild-derived', async (c) => {
    let bookId: string | null = null;
    try {
      const body = await c.req.json();
      if (body && typeof body.bookId === 'string') bookId = body.bookId;
    } catch {
      /* optional body */
    }
    const res = ctx.services.backups.startRebuildDerived(bookId);
    return c.json(res, 202);
  });

  app.post('/api/maintenance/prune', (c) => c.json(ctx.services.backups.startPrune(), 202));
  app.get('/api/maintenance/diagnostics', (c) => c.json(ctx.services.backups.diagnostics()));

  app.get('/api/logs/tail', (c) => {
    const lines = Math.max(1, Math.min(500, parseQueryNumber(c, 'lines', 100) ?? 100));
    try {
      const fs = require('node:fs') as typeof import('node:fs');
      const path = require('node:path') as typeof import('node:path');
      const dir = ctx.library.logsDir;
      if (!fs.existsSync(dir)) return c.json({ lines: [] });
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
      if (!files.length) return c.json({ lines: [] });
      const content = fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8').trimEnd().split('\n');
      return c.json({ lines: content.slice(-lines), file: files[files.length - 1] });
    } catch {
      return c.json({ lines: [] });
    }
  });
}
