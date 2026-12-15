import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AppError,
  ImageBriefSchema,
  nowMs,
  uuidv7,
  type ImageDefaults,
  type ImageKind,
  type ImageProviderId,
  type JobLane,
} from '@bookwriter/shared';
import {
  aspectDimensions,
  buildDeterministicScenePrompt,
  enforceImageConstraints,
  readImageHeader,
  truncateText,
  docToPlainText,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { JobContext } from '../jobs/types';
import type { ImageProgressEvent, ImageRequest, ImageResult, ImageProvider } from '../providers/types';
import { buildMessages } from '../prompts/tasks';
import { mapProviderError } from './imageUtil';
import { resolveWithin } from '../security/pathGuard';
import { assertBranchOwned, parseJson } from './util';

export interface ImageProviderEntry {
  provider: ImageProviderId;
  model?: string | null;
  workflow?: string | null;
  checkpoint?: string | null;
}

export function mapImageRow(row: any) {
  return {
    id: row.id,
    bookId: row.book_id,
    branchId: row.branch_id ?? null,
    kind: row.kind as ImageKind,
    chapterId: row.chapter_id ?? null,
    entityId: row.entity_id ?? null,
    anchor: parseJson(row.anchor_json, null),
    provider: row.provider,
    model: row.model ?? null,
    prompt: row.prompt ?? null,
    negativePrompt: row.negative_prompt ?? null,
    params: parseJson(row.params_json, {}),
    filePath: row.file_path ?? null,
    mime: row.mime ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    status: row.status,
    jobId: row.job_id ?? null,
    usage: parseJson(row.usage_json, null),
    error: parseJson(row.error_json, null),
    url: row.status === 'completed' && row.file_path ? `/api/images/${row.id}/file` : null,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
    archivedAt: row.archived_at ?? null,
  };
}

export class ImageService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  private assertProviderReady(provider: ImageProviderId): void {
    if (provider === 'mock') {
      if (!this.ctx.allowMock) throw new AppError('not_configured', 'The mock image provider is only available in development/test builds.');
      return;
    }
    if (provider === 'openrouter') {
      if (!this.ctx.secrets.info('openrouterApiKey').configured) {
        throw new AppError('not_configured', 'OpenRouter API key is not configured. Add it in Settings → Providers.');
      }
      return;
    }
    if (provider === 'comfyui') return;
    throw new AppError('validation_failed', `Unknown image provider ${provider}`);
  }

  resolveChain(kind: 'cover' | 'scene', override?: { provider?: ImageProviderId; model?: string | null; workflow?: string | null; checkpoint?: string | null } | null): ImageProviderEntry[] {
    const defaults = this.ctx.services.settings.getImageDefaults();
    const cfg = (kind === 'cover' ? defaults.cover : defaults.scene) ?? {};
    const chain: ImageProviderEntry[] = [];
    const primaryProvider = override?.provider ?? cfg.provider ?? null;
    if (!primaryProvider) {
      throw new AppError('not_configured', `No image provider is configured for ${kind === 'cover' ? 'covers' : 'scene images'}. Configure one in Settings → Images.`);
    }
    const makeEntry = (provider: ImageProviderId, model?: string | null, workflow?: string | null, checkpoint?: string | null): ImageProviderEntry => ({
      provider,
      model: model ?? (provider === 'mock' ? 'mock-image' : null),
      workflow: workflow ?? null,
      checkpoint: checkpoint ?? null,
    });
    const primary = makeEntry(primaryProvider, override?.model ?? cfg.model, override?.workflow ?? cfg.workflow, override?.checkpoint ?? cfg.checkpoint);
    if (primary.provider === 'comfyui' && !primary.checkpoint) {
      // May be configured at defaults level; require checkpoint before queueing.
      throw new AppError('invalid_workflow', 'No ComfyUI checkpoint is selected. Choose one in Settings → Images.');
    }
    if (primary.provider === 'openrouter' && !primary.model) {
      throw new AppError('not_configured', 'No OpenRouter image model is selected. Choose one in Settings → Images.');
    }
    this.assertProviderReady(primary.provider);
    chain.push(primary);
    const fb = cfg.fallback;
    if (fb?.provider) {
      const fEntry = makeEntry(fb.provider, fb.model ?? null, fb.workflow ?? null, fb.checkpoint ?? null);
      try {
        this.assertProviderReady(fEntry.provider);
        if (fEntry.provider === 'comfyui' && !fEntry.checkpoint) {
          // Skip unusable fallback silently? Better require checkpoint at config.
        } else {
          chain.push(fEntry);
        }
      } catch {
        /* skip unconfigured fallback */
      }
    }
    return chain;
  }

  private adapterFor(provider: ImageProviderId): ImageProvider {
    return this.ctx.adapters.images[provider];
  }

  private fallbackAllowed(err: unknown): boolean {
    if (!(err instanceof AppError)) return true;
    if (err.code === 'cancelled') return false;
    return ['provider_unreachable', 'timeout', 'auth_failed', 'model_not_found', 'provider_error', 'invalid_workflow', 'payment_required'].includes(err.code);
  }

  async generateWithChain(
    chain: ImageProviderEntry[],
    requestBase: Omit<ImageRequest, 'model' | 'workflow' | 'checkpoint'>,
    opts: { signal?: AbortSignal; onProgress?: (p: ImageProgressEvent) => void; onPhase?: (label: string) => void },
  ): Promise<{ result: ImageResult; entry: ImageProviderEntry; attempts: number }> {
    let lastErr: unknown = null;
    for (let i = 0; i < chain.length; i++) {
      const entry = chain[i];
      if (opts.signal?.aborted) throw new AppError('cancelled', 'Image generation cancelled');
      try {
        opts.onPhase?.(i === 0 ? `Generating with ${entry.provider}…` : `Trying fallback provider ${entry.provider}…`);
        const adapter = this.adapterFor(entry.provider);
        const req: ImageRequest = {
          ...requestBase,
          model: entry.model ?? undefined,
          workflow: entry.workflow ?? undefined,
          checkpoint: entry.checkpoint ?? undefined,
        };
        const result = await adapter.generateImage(req, { signal: opts.signal, onProgress: opts.onProgress });
        return { result, entry, attempts: i + 1 };
      } catch (e) {
        lastErr = e;
        const mapped = mapProviderError(e, entry.provider);
        if (i < chain.length - 1 && this.fallbackAllowed(mapped)) {
          this.ctx.logger.warn('Image provider failed; trying fallback', { provider: entry.provider, fallback: chain[i + 1].provider, code: mapped.code });
          continue;
        }
        throw mapped;
      }
    }
    throw lastErr instanceof Error ? lastErr : new AppError('provider_error', 'Image generation failed');
  }

  /** Writes image bytes atomically into library assets and returns relative path + metadata. */
  storeImageBytes(imageId: string, bookId: string, bytes: Uint8Array, mimeHint: string, area: 'images' | 'covers' = 'images', extHint?: string): { filePath: string; mime: string; ext: string; width: number | null; height: number | null } {
    const assetsDir = this.ctx.library.assetsDir;
    const info = readImageHeader(bytes);
    const mime = info.mime !== 'application/octet-stream' ? info.mime : mimeHint || 'image/png';
    const extMap: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
    const ext = extHint ?? (extMap[mime] ?? 'bin');
    const dir = join(assetsDir, area, bookId);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(assetsDir, 'tmp'), { recursive: true });
    const tmp = join(assetsDir, 'tmp', `${imageId}-${Date.now()}.tmp`);
    const finalPath = join(dir, `${imageId}.${ext}`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, finalPath);
    return { filePath: `${area}/${bookId}/${imageId}.${ext}`, mime, ext, width: info.width, height: info.height };
  }

  readImageFileBytes(row: any): Uint8Array {
    if (!row.file_path) throw new AppError('not_found', 'Image file is not available');
    const full = resolveWithin(this.ctx.library.assetsDir, row.file_path);
    if (!existsSync(full)) throw new AppError('not_found', 'Image file is missing from the library');
    return new Uint8Array(readFileSync(full));
  }

  private async collectReferences(bookId: string, ids: string[] | undefined, signal?: AbortSignal) {
    const refs: Array<{ bytes: Uint8Array; mime: string; fileName: string }> = [];
    for (const id of (ids ?? []).slice(0, 4)) {
      const img = this.db().get<any>('SELECT * FROM images WHERE id = ? AND book_id = ?', [id, bookId]);
      if (!img) throw new AppError('validation_failed', 'Reference image not found in this book');
      if (img.status !== 'completed' || !img.file_path) throw new AppError('validation_failed', 'Reference image is not ready');
      const bytes = this.readImageFileBytes(img);
      const mime = img.mime || 'image/png';
      if (mime === 'image/svg+xml') throw new AppError('validation_failed', 'SVG images cannot be used as references');
      refs.push({ bytes, mime, fileName: `${img.id}.${mime.includes('jpeg') ? 'jpg' : 'png'}` });
    }
    return refs;
  }

  // ---------- Scene images ----------

  startSceneImage(bookId: string, branchId: string, chapterId: string, input: { prompt: string; negativePrompt?: string; provider?: ImageProviderId; model?: string | null; aspectRatio?: string; resolution?: string; referenceImageIds?: string[]; anchor?: { blockId: string; after?: boolean } }) {
    const db = this.db();
    assertBranchOwned(db, bookId, branchId);
    const { chapter } = this.ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const prompt = input.prompt.trim();
    if (!prompt) throw new AppError('validation_failed', 'Image prompt cannot be empty');
    const defaults = this.ctx.services.settings.getImageDefaults();
    const aspect = input.aspectRatio ?? defaults.aspectScene ?? '3:2';
    const chain = this.resolveChain('scene', {
      provider: input.provider,
      model: input.model ?? (input.provider ? (input.provider === (defaults.scene as any)?.provider ? (defaults.scene as any)?.model : null) : null),
    });
    if (input.anchor) {
      if (!chapter.active_revision_id) throw new AppError('validation_failed', 'Chapter has no active content to anchor an image to');
      const rev = db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [chapter.active_revision_id]);
      const doc = parseJson<any[]>(rev?.doc_json, []);
      if (!doc.some((b) => b.id === input.anchor!.blockId)) throw new AppError('validation_failed', 'Anchor block no longer exists in the active revision');
    }
    for (const refId of input.referenceImageIds ?? []) {
      const img = db.get<any>('SELECT id, status FROM images WHERE id = ? AND book_id = ?', [refId, bookId]);
      if (!img || img.status !== 'completed') throw new AppError('validation_failed', 'Reference image is not available');
    }
    const imageId = uuidv7();
    const now = nowMs();
    const primary = chain[0];
    const modelLabel = primary.model ?? primary.workflow ?? primary.checkpoint ?? null;
    const lane: JobLane = primary.provider === 'comfyui' ? 'image_comfyui' : 'image_remote';
    // Create the image row and its job atomically: a failure while enqueuing must not strand a queued image.
    const { jobId, runId } = db.tx(() => {
      db.run(
        `INSERT INTO images (id, book_id, branch_id, kind, chapter_id, anchor_json, provider, model, prompt, negative_prompt, params_json, status, created_at)
         VALUES (?, ?, ?, 'scene_insert', ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        [imageId, bookId, branchId, chapterId, input.anchor ? JSON.stringify({ blockId: input.anchor.blockId, after: input.anchor.after !== false }) : null, primary.provider, modelLabel, prompt, input.negativePrompt ?? '', JSON.stringify({ aspectRatio: aspect, resolution: input.resolution ?? null, referenceImageIds: input.referenceImageIds ?? [], providerChain: chain }), now],
      );
      const started = this.ctx.jobs.startJob({
        kind: 'image_scene',
        lane,
        payload: { imageId, bookId, branchId, chapterId, prompt, negativePrompt: input.negativePrompt ?? '', aspectRatio: aspect, resolution: input.resolution ?? null, referenceImageIds: input.referenceImageIds ?? [], chain },
        task: 'image_scene',
        provider: primary.provider,
        model: modelLabel,
        promptTemplate: 'image_scene',
        promptVersion: 'v1',
        params: { aspectRatio: aspect, resolution: input.resolution ?? null },
        bookId,
        branchId,
        chapterId,
      });
      db.run('UPDATE images SET job_id = ? WHERE id = ?', [started.jobId, imageId]);
      return started;
    });
    return { jobId, runId, imageId };
  }

  async handleSceneImageJob(jc: JobContext) {
    const db = this.db();
    const { imageId, bookId, prompt, negativePrompt, aspectRatio, resolution, referenceImageIds, chain } = jc.job.payload as any;
    const row = db.get<any>('SELECT * FROM images WHERE id = ?', [imageId]);
    if (!row) throw new AppError('not_found', 'Image record not found');
    const entries: ImageProviderEntry[] = Array.isArray(chain) ? chain : [];
    const now = nowMs();
    db.run("UPDATE images SET status = 'running', error_json = NULL WHERE id = ?", [imageId]);
    try {
      jc.phase('generating', 'Starting image generation…');
      const dimensions = aspectDimensions(aspectRatio ?? '3:2', 'scene_insert');
      const references = await this.collectReferences(bookId, referenceImageIds, jc.signal);
      const out = await this.generateWithChain(
        entries,
        {
          kind: 'scene',
          prompt,
          negativePrompt: negativePrompt ?? '',
          aspectRatio: aspectRatio ?? '3:2',
          resolution: resolution ?? undefined,
          referenceImageIds,
          references,
          taskInput: { aspectRatio },
        },
        {
          signal: jc.signal,
          onPhase: (label) => jc.phase('generating', label),
          onProgress: (p) => jc.progress({ stage: p.stage, label: p.label, current: p.current, total: p.total, fraction: p.fraction, indeterminate: p.indeterminate }),
        },
      );
      const bytes = out.result.bytes;
      const info = readImageHeader(bytes);
      const stored = this.storeImageBytes(imageId, bookId, bytes, out.result.mime || info.mime);
      db.run(
        `UPDATE images SET provider = ?, model = ?, file_path = ?, mime = ?, width = ?, height = ?, status = 'completed', usage_json = ?, completed_at = ?, error_json = NULL WHERE id = ?`,
        [out.entry.provider, out.entry.model ?? out.entry.workflow ?? out.entry.checkpoint ?? null, stored.filePath, stored.mime, out.result.width ?? stored.width ?? dimensions.width, out.result.height ?? stored.height ?? dimensions.height, JSON.stringify(out.result.usage ?? {}), nowMs(), imageId],
      );
      jc.progress({ stage: 'completed', label: 'Image ready', fraction: 1 });
      return { result: { imageId, status: 'completed', width: out.result.width ?? stored.width, height: out.result.height ?? stored.height }, outputJson: { imageId, provider: out.entry.provider } };
    } catch (e) {
      const err = mapProviderError(e, entries[0]?.provider ?? 'local');
      if (err.code === 'cancelled') {
        db.run("UPDATE images SET status = 'cancelled', error_json = ?, completed_at = ? WHERE id = ?", [JSON.stringify(err.toJSON()), nowMs(), imageId]);
      } else {
        db.run("UPDATE images SET status = 'failed', error_json = ?, completed_at = ? WHERE id = ?", [JSON.stringify(err.toJSON()), nowMs(), imageId]);
      }
      throw err;
    }
  }

  // ---------- Scene brief (image_brief job) ----------

  buildScenePromptInputs(bookId: string, branchId: string, chapterId: string, blockIds?: string[]) {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const { chapter } = this.ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const rev = chapter.active_revision_id ? db.get<any>('SELECT doc_json, plain_text FROM content_revisions WHERE id = ?', [chapter.active_revision_id]) : null;
    const doc = parseJson<any[]>(rev?.doc_json, []);
    let excerpt = '';
    if (blockIds?.length) {
      const texts = blockIds
        .map((id) => doc.find((b) => b.id === id))
        .filter(Boolean)
        .map((b) => (b.content ?? []).map((c: any) => (c.type === 'text' ? c.text : c.type === 'link' ? (c.content ?? []).map((t: any) => t.text).join('') : '')).join(''));
      excerpt = texts.join('\n\n');
    }
    if (!excerpt.trim()) {
      const plain = rev?.plain_text ?? '';
      excerpt = truncateText(plain.trim(), 1200);
    }
    const cutoff = Math.max(0, chapter.order_index - 1);
    // Canon as of the chapter's cutoff only (n - 1); never fall back to the current/future view.
    const cutoffEntities = this.ctx.services.world.canonEntitiesAt(branchId, cutoff);
    const present = cutoffEntities.filter((e: any) => {
      const names = [e.name, ...(e.aliases ?? [])].filter((n: string) => n && n.length >= 3);
      return names.some((n: string) => excerpt.toLowerCase().includes(n.toLowerCase()));
    });
    const characters = (present.length ? present : cutoffEntities.filter((e: any) => e.type === 'character').slice(0, 3)).map((e: any) => ({
      name: e.name,
      appearance: e.details?.appearance ?? '',
      summary: e.summary,
    }));
    const locEnt = present.find((e: any) => e.type === 'location') ?? cutoffEntities.find((e: any) => e.type === 'location');
    const location = locEnt ? { name: locEnt.name, atmosphere: locEnt.details?.atmosphere ?? '', features: locEnt.details?.features ?? '', summary: locEnt.summary } : null;
    return { book, chapter, excerpt, characters, location, artStyle: book.art_style_text ?? '' };
  }

  startSceneBrief(bookId: string, branchId: string, chapterId: string, input: { blockIds?: string[]; instruction?: string; aspectRatio?: string }) {
    const db = this.db();
    assertBranchOwned(db, bookId, branchId);
    this.ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const defaults = this.ctx.services.settings.getImageDefaults();
    const aspect = input.aspectRatio ?? defaults.aspectScene ?? '3:2';
    const inputs = this.buildScenePromptInputs(bookId, branchId, chapterId, input.blockIds);
    const deterministic = buildDeterministicScenePrompt({ excerpt: inputs.excerpt, characters: inputs.characters, location: inputs.location, artStyle: inputs.artStyle, aspectRatio: aspect });
    const taskInput = {
      kind: 'scene',
      excerpt: inputs.excerpt,
      characters: inputs.characters,
      location: inputs.location,
      artStyle: inputs.artStyle,
      aspectRatio: aspect,
      instruction: input.instruction ?? '',
    };
    const profile = this.ctx.gateway.getProfile('image_brief');
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'image_brief',
      lane: profile?.provider === 'openrouter' ? 'text_remote' : 'text_local',
      payload: { bookId, branchId, chapterId, blockIds: input.blockIds ?? [], instruction: input.instruction ?? '', aspectRatio: aspect, deterministic, taskInput },
      task: 'image_brief',
      provider: profile?.provider ?? 'local',
      model: profile?.model ?? null,
      promptTemplate: 'image_brief',
      promptVersion: 'v1',
      bookId,
      branchId,
      chapterId,
    });
    return { jobId, runId };
  }

  async handleSceneBriefJob(jc: JobContext) {
    const db = this.db();
    const payload = jc.job.payload;
    const profile = this.ctx.gateway.getProfile('image_brief');
    if (!profile) {
      throw new AppError('not_configured', 'Configure the "Image briefs" model profile in Settings to refine prompts with AI.');
    }
    jc.phase('preparing_context', 'Gathering scene details…');
    const text = [
      `Aspect ratio: ${payload.aspectRatio}`,
      `Art style: ${payload.taskInput?.artStyle || '(none specified)'}`,
      `Scene excerpt:\n${payload.taskInput?.excerpt || '(none)'}`,
      payload.taskInput?.characters?.length ? `Characters:\n${payload.taskInput.characters.map((c: any) => `- ${c.name}: ${c.appearance || c.summary || ''}`).join('\n')}` : '',
      payload.taskInput?.location ? `Location:\n${JSON.stringify(payload.taskInput.location)}` : '',
      payload.instruction ? `Author instruction: ${payload.instruction}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    jc.updateRun({ model: profile.model, provider: profile.provider });
    const messages = buildMessages('image_brief', [{ tag: 'image_context', text }], { kind: 'scene', aspectRatio: payload.aspectRatio });
    const res = await this.ctx.gateway.generateStructured({
      task: 'image_brief',
      messages,
      zod: ImageBriefSchema,
      signal: jc.signal,
      taskInput: payload.taskInput,
      profile: { provider: profile.provider, model: profile.model, fallbackProvider: profile.fallbackProvider, fallbackModel: profile.fallbackModel, params: profile.params, contextWindowOverride: profile.contextWindowOverride },
      onRawDelta: async (_d, full) => jc.checkpoint(full),
      onRepair: async () => jc.phase('repairing', 'Fixing brief format…'),
    });
    const brief = enforceImageConstraints({ prompt: res.value.prompt, negativePrompt: res.value.negativePrompt ?? '' }, 'scene');
    return { result: { prompt: brief.prompt, negativePrompt: brief.negativePrompt }, outputJson: brief, usage: res.usage, validation: { ok: true, attempts: 1 } };
  }

  // ---------- Listing / files / lifecycle ----------

  listImages(bookId: string, filters: { kind?: string; chapterId?: string; status?: string; includeArchived?: boolean } = {}) {
    const db = this.db();
    const book = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const where = ['book_id = ?'];
    const params: any[] = [bookId];
    if (filters.kind) {
      where.push('kind = ?');
      params.push(filters.kind);
    }
    if (filters.chapterId) {
      where.push('chapter_id = ?');
      params.push(filters.chapterId);
    }
    if (filters.status) {
      where.push('status = ?');
      params.push(filters.status);
    }
    if (!filters.includeArchived) where.push('archived_at IS NULL');
    const rows = db.all<any>(`SELECT * FROM images WHERE ${where.join(' AND ')} ORDER BY created_at DESC`, params);
    return rows.map(mapImageRow);
  }

  getImage(id: string, bookId?: string) {
    const row = this.db().get<any>('SELECT * FROM images WHERE id = ?', [id]);
    if (!row) throw new AppError('not_found', 'Image not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Image not found');
    const base = mapImageRow(row);
    const composition = this.db().get<any>('SELECT id, is_active FROM cover_compositions WHERE book_id = ? AND (art_image_id = ? OR rendered_image_id = ?) LIMIT 1', [row.book_id, id, id]);
    return { ...base, compositionId: composition?.id ?? null, compositionActive: composition ? Boolean(composition.is_active) : null };
  }

  getImageFile(id: string): { bytes: Uint8Array; mime: string; fileName: string } {
    const row = this.db().get<any>('SELECT * FROM images WHERE id = ?', [id]);
    if (!row) throw new AppError('not_found', 'Image not found');
    if (row.status !== 'completed' || !row.file_path) throw new AppError('not_found', 'Image file is not ready');
    const bytes = this.readImageFileBytes(row);
    const fileName = `${row.id}.${row.file_path.split('.').pop() ?? 'bin'}`;
    return { bytes, mime: row.mime || 'application/octet-stream', fileName };
  }

  archiveImage(id: string, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM images WHERE id = ?', [id]);
    if (!row) throw new AppError('not_found', 'Image not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Image not found');
    if (!['scene_insert', 'entity_reference', 'upload'].includes(row.kind)) {
      throw new AppError('validation_failed', 'Cover images are managed through cover compositions');
    }
    db.run('UPDATE images SET archived_at = ? WHERE id = ?', [nowMs(), id]);
    return mapImageRow(db.get<any>('SELECT * FROM images WHERE id = ?', [id]));
  }

  activateImage(id: string, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM images WHERE id = ?', [id]);
    if (!row) throw new AppError('not_found', 'Image not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Image not found');
    if (row.status !== 'completed') throw new AppError('validation_failed', 'Only completed images can be activated');
    if (row.kind === 'scene_insert') {
      const blockId = parseJson<any>(row.anchor_json, null)?.blockId ?? null;
      const siblings = db.all<any>("SELECT id, anchor_json FROM images WHERE chapter_id = ? AND kind = 'scene_insert' AND status = 'completed' AND archived_at IS NULL AND id != ?", [row.chapter_id, id]);
      const now = nowMs();
      db.tx(() => {
        for (const s of siblings) {
          const sb = parseJson<any>(s.anchor_json, null)?.blockId ?? null;
          if (sb === blockId) db.run('UPDATE images SET archived_at = ? WHERE id = ?', [now, s.id]);
        }
        db.run('UPDATE images SET archived_at = NULL WHERE id = ?', [id]);
      });
      return { ok: true, image: mapImageRow(db.get<any>('SELECT * FROM images WHERE id = ?', [id])) };
    }
    const comp = db.get<any>('SELECT * FROM cover_compositions WHERE book_id = ? AND (art_image_id = ? OR rendered_image_id = ?) LIMIT 1', [row.book_id, id, id]);
    if (!comp) throw new AppError('not_found', 'No cover composition references this image');
    const now = nowMs();
    db.tx(() => {
      db.run('UPDATE cover_compositions SET is_active = 0, updated_at = ? WHERE book_id = ? AND is_active = 1', [now, row.book_id]);
      db.run('UPDATE cover_compositions SET is_active = 1, updated_at = ? WHERE id = ?', [now, comp.id]);
    });
    return { ok: true, compositionId: comp.id };
  }
}
