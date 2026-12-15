import {
  AppError,
  CoverCompositionInputSchema,
  CoverLayoutSchema,
  StyleGuideSchema,
  nowMs,
  uuidv7,
  type CoverPreset,
} from '@bookwriter/shared';
import {
  buildDefaultLayout,
  buildDeterministicCoverPrompt,
  enforceImageConstraints,
  presetForGenreTone,
  renderCoverSvg,
  syncLayoutTexts,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { JobContext } from '../jobs/types';
import { buildMessages } from '../prompts/tasks';
import { ImageBriefSchema } from '@bookwriter/shared';
import { assertBranchOwned, parseJson } from './util';
import { mapImageRow } from './images';

export class CoverService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  private coverProviderConfigured(): boolean {
    const d = this.ctx.services.settings.getImageDefaults();
    const cfg = d.cover;
    if (!cfg?.provider) return false;
    if (cfg.provider === 'mock') return this.ctx.allowMock;
    if (cfg.provider === 'openrouter') return this.ctx.secrets.info('openrouterApiKey').configured;
    if (cfg.provider === 'comfyui') return Boolean(cfg.checkpoint);
    return false;
  }

  private mapComposition(row: any) {
    if (!row) return null;
    const db = this.db();
    const art = db.get<any>('SELECT * FROM images WHERE id = ?', [row.art_image_id]);
    const rendered = row.rendered_image_id ? db.get<any>('SELECT * FROM images WHERE id = ?', [row.rendered_image_id]) : null;
    return {
      id: row.id,
      bookId: row.book_id,
      title: row.title,
      subtitle: row.subtitle ?? null,
      author: row.author ?? null,
      preset: row.preset,
      layout: CoverLayoutSchema.parse(parseJson(row.layout_json, {})),
      artImageId: row.art_image_id,
      renderedImageId: row.rendered_image_id ?? null,
      isActive: Boolean(row.is_active),
      artUrl: art?.file_path ? `/api/images/${art.id}/file` : null,
      coverUrl: rendered?.file_path ? `/api/images/${rendered.id}/file` : null,
      art: art ? mapImageRow(art) : null,
      rendered: rendered ? mapImageRow(rendered) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getCover(bookId: string) {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const activeRow = db.get<any>('SELECT * FROM cover_compositions WHERE book_id = ? AND is_active = 1 LIMIT 1', [bookId]);
    const active = activeRow ? this.mapComposition(activeRow) : null;
    const compRows = db.all<any>('SELECT * FROM cover_compositions WHERE book_id = ? ORDER BY created_at DESC', [bookId]);
    const compositions = compRows.map((r) => this.mapComposition(r));
    const imageRows = db.all<any>("SELECT * FROM images WHERE book_id = ? AND kind IN ('cover_art','cover_final') ORDER BY created_at DESC", [bookId]);
    const images = imageRows.map(mapImageRow);
    const inFlight = db.get<any>(
      "SELECT j.id AS job_id, r.id AS run_id, j.status FROM jobs j JOIN generation_runs r ON r.job_id = j.id WHERE j.kind = 'image_cover' AND j.status IN ('queued','running') AND r.book_id = ? ORDER BY j.created_at DESC LIMIT 1",
      [bookId],
    );
    const lastFailed = db.get<any>(
      "SELECT j.id AS job_id, r.id AS run_id, j.error_json, j.finished_at FROM jobs j JOIN generation_runs r ON r.job_id = j.id WHERE j.kind = 'image_cover' AND j.status = 'failed' AND r.book_id = ? ORDER BY j.created_at DESC LIMIT 1",
      [bookId],
    );
    const configured = this.coverProviderConfigured();
    const autoCoverEnabled = this.ctx.services.settings.getSetting<boolean>('auto_cover_enabled', true) !== false;
    let state: 'ready' | 'generating' | 'not_configured' | 'failed' | 'empty' = 'empty';
    if (active) state = inFlight ? 'generating' : 'ready';
    else if (inFlight) state = 'generating';
    else if (!configured) state = 'not_configured';
    else if (lastFailed) state = 'failed';
    return {
      active,
      composition: active,
      history: { compositions, images },
      status: {
        state,
        jobId: inFlight?.job_id ?? null,
        runId: inFlight?.run_id ?? null,
        error: lastFailed ? parseJson(lastFailed.error_json, null) : null,
        providerConfigured: configured,
        autoCoverEnabled,
        defaults: this.ctx.services.settings.getImageDefaults().cover ?? null,
      },
      images,
      compositions,
      artUrl: active?.artUrl ?? null,
      coverUrl: active?.coverUrl ?? null,
    };
  }

  /** Auto-triggers the first cover once premise is set, if enabled/configured. Idempotent. */
  maybeAutoTriggerCover(bookId: string): { jobId: string; runId: string } | null {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) return null;
    if (!book.premise || !String(book.premise).trim()) return null;
    const enabled = this.ctx.services.settings.getSetting<boolean>('auto_cover_enabled', true) !== false;
    if (!enabled) return null;
    if (!this.coverProviderConfigured()) return null;
    try {
      return db.tx(() => {
        const existingComp = db.get<any>('SELECT id FROM cover_compositions WHERE book_id = ? LIMIT 1', [bookId]);
        if (existingComp) return null;
        const existingArt = db.get<any>("SELECT id FROM images WHERE book_id = ? AND kind IN ('cover_art','cover_final') LIMIT 1", [bookId]);
        if (existingArt) return null;
        const inFlight = db.get<any>("SELECT id FROM jobs WHERE kind = 'image_cover' AND status IN ('queued','running') AND json_extract(payload_json, '$.bookId') = ? LIMIT 1", [bookId]);
        if (inFlight) return null;
        return this.startCoverJob(bookId, { source: 'auto' });
      });
    } catch {
      return null;
    }
  }

  startCoverGeneration(bookId: string, opts: { prompt?: string; negativePrompt?: string } = {}) {
    return this.startCoverJob(bookId, { source: 'manual', promptOverride: opts.prompt, negativeOverride: opts.negativePrompt });
  }

  private startCoverJob(bookId: string, opts: { source: 'auto' | 'manual'; promptOverride?: string; negativeOverride?: string }) {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    if (!opts.promptOverride && (!book.premise || !String(book.premise).trim())) {
      throw new AppError('validation_failed', 'Set a book premise before generating a cover.');
    }
    const chain = this.ctx.services.images.resolveChain('cover');
    const primary = chain[0];
    const lane = primary.provider === 'comfyui' ? 'image_comfyui' : 'image_remote';
    // Check for an in-flight cover and enqueue atomically so rapid requests cannot double-enqueue.
    return db.tx(() => {
      const inFlight = db.get<any>("SELECT id FROM jobs WHERE kind = 'image_cover' AND status IN ('queued','running') AND json_extract(payload_json, '$.bookId') = ? LIMIT 1", [bookId]);
      if (inFlight) throw new AppError('conflict_stale', 'A cover is already being generated for this book.');
      return this.ctx.jobs.startJob({
        kind: 'image_cover',
        lane,
        payload: { bookId, source: opts.source, promptOverride: opts.promptOverride ?? null, negativeOverride: opts.negativeOverride ?? null },
        task: 'image_cover',
        provider: primary.provider,
        model: primary.model ?? primary.workflow ?? 'cover',
        promptTemplate: 'image_cover',
        promptVersion: 'v1',
        bookId,
        branchId: null,
      });
    });
  }

  private coverBriefContext(bookId: string) {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    const branch = db.get<any>('SELECT * FROM branches WHERE book_id = ? ORDER BY is_main DESC, created_at ASC LIMIT 1', [bookId]);
    const profile = branch ? db.get<any>('SELECT * FROM world_profiles WHERE branch_id = ?', [branch.id]) : null;
    const style = StyleGuideSchema.parse(parseJson(book?.style_guide_json, {}));
    return { book, branch, profile, style };
  }

  private minimalManifest(task: string, provider: string, model: string, notes: string[], fallbacks: any[] = []) {
    return {
      version: 1,
      task,
      branchId: null,
      chapterId: null,
      cutoff: null,
      model: { provider: provider === 'comfyui' ? 'comfyui' : provider, model, contextWindow: 0, outputReserve: 0 },
      budget: { contextWindow: 0, outputReserve: 0, usable: 0, estimatedUsed: 0 },
      slots: [],
      pinsApplied: [],
      fallbacks,
      notes,
    };
  }

  async handleImageCoverJob(jc: JobContext) {
    const db = this.db();
    const { bookId, promptOverride, negativeOverride, source } = jc.job.payload as any;
    const { book, profile, style } = this.coverBriefContext(bookId);
    if (!book) throw new AppError('not_found', 'Book not found');
    const defaults = this.ctx.services.settings.getImageDefaults();
    jc.phase('brief', 'Writing the cover brief…');
    const contextText = [
      `Title: ${book.title}`,
      book.author_name ? `Author: ${book.author_name}` : '',
      book.premise ? `Premise: ${book.premise}` : '',
      profile?.summary ? `World: ${profile.summary}` : '',
      profile?.genre ? `Genre: ${profile.genre}` : '',
      profile?.tone || style.tone ? `Tone: ${profile?.tone ?? ''} ${style.tone ?? ''}`.trim() : '',
      book.art_style_text ? `Art style: ${book.art_style_text}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const taskInput = {
      kind: 'cover',
      title: book.title,
      author: book.author_name,
      premise: book.premise,
      worldSummary: profile?.summary ?? '',
      genre: profile?.genre ?? style.genre,
      tone: profile?.tone,
      styleTone: style.tone,
      artStyle: book.art_style_text,
    };
    const notes: string[] = [];
    const fallbacks: any[] = [];
    let brief = buildDeterministicCoverPrompt({
      title: book.title,
      author: book.author_name,
      premise: book.premise,
      worldSummary: profile?.summary,
      genre: profile?.genre ?? style.genre,
      tone: profile?.tone,
      styleTone: style.tone,
      artStyle: book.art_style_text,
    });
    let briefSource = 'deterministic';
    const briefProfile = this.ctx.gateway.getProfile('image_brief');
    if (briefProfile) {
      try {
        const messages = buildMessages('image_brief', [{ tag: 'image_context', text: contextText }], { kind: 'cover' });
        const res = await this.ctx.gateway.generateStructured({
          task: 'image_brief',
          messages,
          zod: ImageBriefSchema,
          signal: jc.signal,
          taskInput,
          profile: { provider: briefProfile.provider, model: briefProfile.model, fallbackProvider: briefProfile.fallbackProvider, fallbackModel: briefProfile.fallbackModel, params: briefProfile.params, contextWindowOverride: briefProfile.contextWindowOverride },
          onRepair: async () => jc.phase('repairing', 'Fixing brief format…'),
        });
        if (res.value.prompt.trim()) {
          brief = { prompt: res.value.prompt, negativePrompt: res.value.negativePrompt ?? '' };
          briefSource = `${res.provider}/${res.model}`;
        }
      } catch (e) {
        if (e instanceof AppError && e.code === 'cancelled') throw e;
        notes.push('AI image brief failed; used deterministic prompt builder.');
        fallbacks.push({ leg: 'image_brief', reason: 'failed', message: e instanceof Error ? e.message : String(e) });
      }
    } else {
      notes.push('image_brief profile not configured; used deterministic prompt builder.');
      fallbacks.push({ leg: 'image_brief', reason: 'not_configured' });
    }
    let enforced = enforceImageConstraints(brief, 'cover');
    if (promptOverride && String(promptOverride).trim()) {
      enforced = enforceImageConstraints({ prompt: String(promptOverride), negativePrompt: negativeOverride ?? enforced.negativePrompt }, 'cover');
      briefSource = 'author_edit';
    } else if (negativeOverride && String(negativeOverride).trim()) {
      enforced = enforceImageConstraints({ prompt: enforced.prompt, negativePrompt: negativeOverride }, 'cover');
    }
    jc.progress({ stage: 'brief', label: 'Cover brief ready', fraction: 0.1 });
    jc.phase('generating', 'Generating cover art…');
    const chain = this.ctx.services.images.resolveChain('cover');
    const gen = await this.ctx.services.images.generateWithChain(
      chain,
      {
        kind: 'cover',
        prompt: enforced.prompt,
        negativePrompt: enforced.negativePrompt,
        aspectRatio: '2:3',
        resolution: defaults.resolution ?? undefined,
        taskInput: { kind: 'cover' },
      },
      {
        signal: jc.signal,
        onPhase: (label) => jc.phase('generating', label),
        onProgress: (p) => jc.progress({ stage: p.stage, label: p.label, current: p.current, total: p.total, fraction: p.fraction, indeterminate: p.indeterminate }),
      },
    );
    const artBytes = gen.result.bytes;
    const artId = uuidv7();
    const artStored = this.ctx.services.images.storeImageBytes(artId, bookId, artBytes, gen.result.mime || 'image/png');
    const now = nowMs();
    db.run(
      `INSERT INTO images (id, book_id, branch_id, kind, provider, model, prompt, negative_prompt, params_json, file_path, mime, width, height, status, job_id, usage_json, created_at, completed_at)
       VALUES (?, ?, NULL, 'cover_art', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`,
      [artId, bookId, gen.entry.provider, gen.entry.model ?? gen.entry.workflow ?? null, enforced.prompt, enforced.negativePrompt, JSON.stringify({ aspectRatio: '2:3', resolution: defaults.resolution ?? null, briefSource }), artStored.filePath, artStored.mime, gen.result.width ?? artStored.width, gen.result.height ?? artStored.height, jc.job.id, JSON.stringify(gen.result.usage ?? {}), now, nowMs()],
    );
    jc.progress({ stage: 'generating', label: 'Cover art complete', fraction: 0.75 });
    jc.phase('composing', 'Composing cover typography…');
    const preset = presetForGenreTone(profile?.genre ?? style.genre, profile?.tone ?? style.tone);
    const title = book.title || 'Untitled Book';
    const subtitle = '';
    const author = book.author_name ?? '';
    const layout = buildDefaultLayout({ preset, title, subtitle, author });
    const artHref = `data:${artStored.mime};base64,${Buffer.from(artBytes).toString('base64')}`;
    const svg = renderCoverSvg({ layout, artHref, width: 1600, height: 2400 });
    const finalId = uuidv7();
    const svgBytes = new TextEncoder().encode(svg);
    const finalStored = this.ctx.services.images.storeImageBytes(finalId, bookId, svgBytes, 'image/svg+xml', 'covers', 'svg');
    const finalNow = nowMs();
    const compId = uuidv7();
    db.tx(() => {
      db.run(
        `INSERT INTO images (id, book_id, branch_id, kind, provider, model, prompt, negative_prompt, params_json, file_path, mime, width, height, status, job_id, usage_json, created_at, completed_at)
         VALUES (?, ?, NULL, 'cover_final', 'typst', 'cover-svg-v1', NULL, NULL, ?, ?, 'image/svg+xml', 1600, 2400, 'completed', ?, '{}', ?, ?)`,
        [finalId, bookId, JSON.stringify({ layout, preset }), finalStored.filePath, jc.job.id, finalNow, finalNow],
      );
      db.run('UPDATE cover_compositions SET is_active = 0, updated_at = ? WHERE book_id = ? AND is_active = 1', [finalNow, bookId]);
      db.run(
        `INSERT INTO cover_compositions (id, book_id, art_image_id, title, subtitle, author, preset, layout_json, rendered_image_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [compId, bookId, artId, title, subtitle || null, author || null, preset, JSON.stringify(layout), finalId, finalNow, finalNow],
      );
    });
    jc.setManifest(this.minimalManifest('image_cover', gen.entry.provider, gen.entry.model ?? 'cover', notes, fallbacks));
    jc.progress({ stage: 'completed', label: 'Cover ready', fraction: 1 });
    return {
      result: { artImageId: artId, coverFinalImageId: finalId, compositionId: compId, source, briefSource },
      outputJson: { artImageId: artId, coverFinalImageId: finalId, compositionId: compId, brief: enforced, provider: gen.entry.provider, model: gen.entry.model ?? null, attempts: gen.attempts },
      usage: gen.result.usage ?? {},
    };
  }

  putComposition(bookId: string, rawInput: unknown) {
    const db = this.db();
    const input = CoverCompositionInputSchema.parse(rawInput);
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    let compRow: any = null;
    if (input.compositionId) {
      compRow = db.get<any>('SELECT * FROM cover_compositions WHERE id = ? AND book_id = ?', [input.compositionId, bookId]);
      if (!compRow) throw new AppError('not_found', 'Cover composition not found');
    } else {
      compRow = db.get<any>('SELECT * FROM cover_compositions WHERE book_id = ? AND is_active = 1 LIMIT 1', [bookId]);
      if (!compRow) throw new AppError('not_found', 'No cover exists yet. Generate a cover first.');
    }
    const preset = (input.preset ?? compRow.preset) as CoverPreset;
    const title = input.title !== undefined ? input.title : compRow.title;
    const subtitle = input.subtitle !== undefined ? input.subtitle : compRow.subtitle;
    const author = input.author !== undefined ? input.author : compRow.author;
    let layout;
    if (input.layout) {
      layout = CoverLayoutSchema.parse(input.layout);
    } else if (input.preset && input.preset !== compRow.preset) {
      layout = buildDefaultLayout({ preset, title, subtitle, author });
    } else {
      layout = CoverLayoutSchema.parse(parseJson(compRow.layout_json, buildDefaultLayout({ preset, title, subtitle, author })));
    }
    layout = syncLayoutTexts(layout, { title, subtitle, author });
    const now = nowMs();
    db.run('UPDATE cover_compositions SET title = ?, subtitle = ?, author = ?, preset = ?, layout_json = ?, updated_at = ? WHERE id = ?', [
      title,
      subtitle || null,
      author || null,
      preset,
      JSON.stringify(layout),
      now,
      compRow.id,
    ]);
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'image_compose',
      lane: 'maintenance',
      payload: { bookId, compositionId: compRow.id },
      task: 'image_compose',
      provider: 'typst',
      model: 'cover-svg-v1',
      promptTemplate: 'image_compose',
      promptVersion: 'v1',
      bookId,
    });
    return { jobId, runId, compositionId: compRow.id, composition: this.mapComposition(db.get<any>('SELECT * FROM cover_compositions WHERE id = ?', [compRow.id])) };
  }

  async handleImageComposeJob(jc: JobContext) {
    const db = this.db();
    const { bookId, compositionId } = jc.job.payload;
    const comp = db.get<any>('SELECT * FROM cover_compositions WHERE id = ? AND book_id = ?', [compositionId, bookId]);
    if (!comp) throw new AppError('not_found', 'Cover composition not found');
    const art = db.get<any>('SELECT * FROM images WHERE id = ?', [comp.art_image_id]);
    if (!art || art.status !== 'completed' || !art.file_path) throw new AppError('not_found', 'Cover art is missing');
    jc.phase('composing', 'Rendering cover overlay…');
    const layout = CoverLayoutSchema.parse(parseJson(comp.layout_json, {}));
    const artBytes = this.ctx.services.images.readImageFileBytes(art);
    const artHref = `data:${art.mime || 'image/png'};base64,${Buffer.from(artBytes).toString('base64')}`;
    const svg = renderCoverSvg({ layout, artHref, width: 1600, height: 2400 });
    const finalId = uuidv7();
    const stored = this.ctx.services.images.storeImageBytes(finalId, bookId, new TextEncoder().encode(svg), 'image/svg+xml', 'covers', 'svg');
    const now = nowMs();
    jc.progress({ stage: 'composing', label: 'Saving rendered cover', fraction: 0.9 });
    db.tx(() => {
      db.run(
        `INSERT INTO images (id, book_id, branch_id, kind, provider, model, prompt, negative_prompt, params_json, file_path, mime, width, height, status, job_id, usage_json, created_at, completed_at)
         VALUES (?, ?, NULL, 'cover_final', 'typst', 'cover-svg-v1', NULL, NULL, ?, ?, 'image/svg+xml', 1600, 2400, 'completed', ?, '{}', ?, ?)`,
        [finalId, bookId, JSON.stringify({ layout, compositionId, preset: comp.preset }), stored.filePath, jc.job.id, now, now],
      );
      db.run('UPDATE cover_compositions SET rendered_image_id = ?, updated_at = ? WHERE id = ?', [finalId, now, compositionId]);
    });
    jc.phase('composing', 'Cover updated');
    jc.progress({ stage: 'completed', label: 'Cover updated', fraction: 1 });
    return { result: { coverFinalImageId: finalId, compositionId, imageId: finalId }, outputJson: { coverFinalImageId: finalId, compositionId } };
  }

  previewBrief(bookId: string) {
    const { book, profile, style } = this.coverBriefContext(bookId);
    if (!book) throw new AppError('not_found', 'Book not found');
    const brief = buildDeterministicCoverPrompt({
      title: book.title,
      author: book.author_name,
      premise: book.premise,
      worldSummary: profile?.summary,
      genre: profile?.genre ?? style.genre,
      tone: profile?.tone,
      styleTone: style.tone,
      artStyle: book.art_style_text,
    });
    return enforceImageConstraints(brief, 'cover');
  }
}

export { assertBranchOwned };
