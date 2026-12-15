import { AppError, nowMs, uuidv7, type EmbeddingOwnerKind, type JobLane, type ProviderId } from '@bookwriter/shared';
import { sha256Hex } from '@bookwriter/core';
import type { AppContext } from '../context';
import type { JobContext } from '../jobs/types';
import { ensureRevisionChunks } from './chunks';
import { parseJson } from './util';
import { blobToVector, cosineSimilarity, vectorToBlob } from '../providers/util';

function truncate(s: string, max = 6000): string {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Cache key for an embedding vector. Scoped by provider *and* model because the same model name
 * can exist on multiple providers (e.g. Ollama and OpenRouter) with different vector spaces.
 */
export function embeddingContentHash(provider: ProviderId, model: string, text: string): string {
  return sha256Hex(`${provider}\n${model}\n${text}`);
}

export function entityEmbeddingText(v: { type: string; name: string; aliases: string[]; summary: string; details: Record<string, string> }): string {
  const lines = [`${v.type}: ${v.name}`, `Aliases: ${(v.aliases ?? []).join(', ')}`, `Summary: ${v.summary ?? ''}`];
  for (const [k, val] of Object.entries(v.details ?? {})) {
    if (val !== undefined && val !== null && val !== '') lines.push(`${k}: ${val}`);
  }
  return truncate(lines.join('\n'));
}

export function relationEmbeddingText(r: { kind: string; description: string; fromName?: string; toName?: string }): string {
  return truncate(`Relation (${r.kind}): ${r.fromName ?? '?'} -> ${r.toName ?? '?'}\n${r.description ?? ''}`);
}

export function threadEmbeddingText(t: { title: string; description: string; state: string }): string {
  return truncate(`Thread (${t.state}): ${t.title}\n${t.description ?? ''}`);
}

export function timelineEventEmbeddingText(e: { title: string; summary: string; participants?: string[] }): string {
  return truncate(`Event: ${e.title}\n${e.summary ?? ''}\nParticipants: ${(e.participants ?? []).join(', ')}`);
}

export function memoryEmbeddingText(m: { summary: string; scenes: Array<{ summary?: string }> }): string {
  const scenes = (m.scenes ?? []).map((s) => s.summary).filter(Boolean).join(' ');
  return truncate(`Chapter summary: ${m.summary}\nScenes: ${scenes}`);
}

export function worldProfileEmbeddingText(p: { summary: string; genre?: string | null; tone?: string | null }): string {
  return truncate(`World: ${p.summary ?? ''}\nGenre: ${p.genre ?? ''}\nTone: ${p.tone ?? ''}`);
}

export interface OwnerText {
  ownerKind: EmbeddingOwnerKind;
  ownerId: string;
  branchId: string | null;
  text: string;
}

export class EmbeddingService {
  constructor(private ctx: AppContext) {}

  private db() {
    return this.ctx.db;
  }

  laneForProvider(provider: ProviderId): JobLane {
    return provider === 'openrouter' ? 'embedding_remote' : 'embedding_local';
  }

  settingsFor(bookId: string) {
    return this.ctx.services.settings.getBookEmbeddingSettings(bookId);
  }

  enqueueBookEmbedding(bookId: string, branchId?: string | null): { jobId: string; runId: string } | null {
    const settings = this.settingsFor(bookId);
    if (!settings) return null;
    try {
      this.ctx.services.settings.validateEmbeddingSetting({ provider: settings.provider, model: settings.model });
    } catch {
      return null;
    }
    const existing = this.db().get<any>(
      "SELECT id FROM generation_runs WHERE task = 'embed_book' AND book_id = ? AND COALESCE(branch_id, '') = ? AND status IN ('queued','running') LIMIT 1",
      [bookId, branchId ?? ''],
    );
    if (existing) return null;
    const provider = settings.provider;
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'embed_book',
      lane: this.laneForProvider(provider),
      payload: { bookId, branchId: branchId ?? null },
      task: 'embed_book',
      provider,
      model: settings.model,
      promptTemplate: 'embed_book',
      promptVersion: 'v1',
      bookId,
      branchId: branchId ?? null,
    });
    return { jobId, runId };
  }

  /** Collects all owners that should be embedded for a branch (or all branches of a book). */
  collectOwners(bookId: string, branchId: string | null): OwnerText[] {
    const db = this.db();
    const branchIds = branchId
      ? [branchId]
      : db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bookId]).map((r) => r.id);
    const owners: OwnerText[] = [];
    const seen = new Set<string>();
    const add = (o: OwnerText) => {
      const key = `${o.ownerKind}|${o.ownerId}|${o.branchId ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      owners.push(o);
    };
    for (const bid of branchIds) {
      // Canon entity versions (all canonical versions so as-of cutoffs can retrieve older states).
      const entities = db.all<any>("SELECT * FROM entity_versions WHERE branch_id = ? AND status IN ('canon')", [bid]);
      for (const v of entities) {
        const e = db.get<any>('SELECT type FROM entities WHERE branch_id = ? AND id = ?', [bid, v.entity_id]);
        if (!e) continue;
        add({
          ownerKind: 'entity_version',
          ownerId: v.id,
          branchId: bid,
          text: entityEmbeddingText({
            type: e.type,
            name: v.name,
            aliases: parseJson(v.aliases_json, []),
            summary: v.summary ?? '',
            details: parseJson(v.details_json, {}),
          }),
        });
      }
      // Relations (all canon rows, including removed, for historical cutoffs).
      const rels = db.all<any>("SELECT * FROM relations WHERE branch_id = ? AND canon_status = 'canon'", [bid]);
      for (const r of rels) {
        const from = db.get<any>('SELECT v.name FROM entity_versions v WHERE v.branch_id = ? AND v.entity_id = ? ORDER BY v.effective_pos DESC, v.version_no DESC LIMIT 1', [bid, r.from_entity_id]);
        const to = db.get<any>('SELECT v.name FROM entity_versions v WHERE v.branch_id = ? AND v.entity_id = ? ORDER BY v.effective_pos DESC, v.version_no DESC LIMIT 1', [bid, r.to_entity_id]);
        add({ ownerKind: 'relation', ownerId: r.id, branchId: bid, text: relationEmbeddingText({ kind: r.kind, description: r.description ?? '', fromName: from?.name, toName: to?.name }) });
      }
      // Canon thread versions.
      const tvs = db.all<any>(
        "SELECT tv.* FROM thread_versions tv JOIN threads t ON t.branch_id = tv.branch_id AND t.id = tv.thread_id WHERE tv.branch_id = ? AND t.canon_status = 'canon'",
        [bid],
      );
      for (const tv of tvs) {
        add({ ownerKind: 'thread_version', ownerId: tv.id, branchId: bid, text: threadEmbeddingText({ title: tv.title, description: tv.description ?? '', state: tv.state }) });
      }
      // Timeline events.
      const events = db.all<any>('SELECT * FROM timeline_events WHERE branch_id = ?', [bid]);
      for (const e of events) {
        add({
          ownerKind: 'timeline_event',
          ownerId: e.id,
          branchId: bid,
          text: timelineEventEmbeddingText({ title: e.title, summary: e.summary ?? '', participants: parseJson(e.participants_json, []) }),
        });
      }
      // World profile versions.
      const versions = db.all<any>('SELECT * FROM world_profile_versions WHERE branch_id = ?', [bid]);
      for (const pv of versions) {
        add({
          ownerKind: 'world_profile',
          ownerId: pv.id,
          branchId: bid,
          text: worldProfileEmbeddingText({ summary: pv.summary ?? '', genre: pv.genre, tone: pv.tone }),
        });
      }
      // Chapters on this branch: active revisions chunks + memories.
      const chapters = db.all<any>('SELECT id, order_index, active_revision_id FROM chapters WHERE branch_id = ? ORDER BY order_index ASC', [bid]);
      for (const ch of chapters) {
        if (!ch.active_revision_id) continue;
        const chunks = ensureRevisionChunks(db, ch.active_revision_id);
        for (const c of chunks) {
          add({ ownerKind: 'revision_chunk', ownerId: c.id, branchId: null, text: c.text });
        }
        const mem = db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [ch.active_revision_id]);
        if (mem) {
          add({
            ownerKind: 'revision_memory',
            ownerId: ch.active_revision_id,
            branchId: null,
            text: memoryEmbeddingText({ summary: mem.summary, scenes: parseJson(mem.scenes_json, []) }),
          });
        }
      }
    }
    return owners;
  }

  private cacheLookup(model: string, contentHash: string, dim?: number) {
    const db = this.db();
    if (dim && dim > 0) {
      return db.get<any>('SELECT vector, dim FROM embeddings WHERE model = ? AND content_hash = ? AND dim = ? LIMIT 1', [model, contentHash, dim]);
    }
    return db.get<any>('SELECT vector, dim FROM embeddings WHERE model = ? AND content_hash = ? LIMIT 1', [model, contentHash]);
  }

  private upsertEmbedding(bookId: string, owner: OwnerText, model: string, dim: number, contentHash: string, vector: Uint8Array): void {
    const db = this.db();
    const existing = db.get<any>(
      "SELECT id FROM embeddings WHERE owner_kind = ? AND owner_id = ? AND model = ? AND COALESCE(branch_id, '') = ?",
      [owner.ownerKind, owner.ownerId, model, owner.branchId ?? ''],
    );
    if (existing) {
      db.run('UPDATE embeddings SET dim = ?, content_hash = ?, vector = ?, created_at = ? WHERE id = ?', [dim, contentHash, vector, nowMs(), existing.id]);
    } else {
      db.run(
        'INSERT INTO embeddings (id, book_id, branch_id, owner_kind, owner_id, model, dim, content_hash, vector, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [uuidv7(), bookId, owner.branchId, owner.ownerKind, owner.ownerId, model, dim, contentHash, vector, nowMs()],
      );
    }
  }

  async handleEmbedBook(jc: JobContext) {
    const app = this.ctx;
    const payload = jc.job.payload;
    const bookId = String(payload.bookId ?? '');
    const branchId: string | null = payload.branchId ?? null;
    if (!bookId) throw new AppError('validation_failed', 'embed_book requires bookId');
    let settings = this.settingsFor(bookId);
    if (!settings) {
      jc.phase('completed', 'No embedding model configured');
      return { result: { skipped: true, reason: 'not_configured' } };
    }
    this.ctx.services.settings.validateEmbeddingSetting({ provider: settings.provider, model: settings.model });
    jc.phase('preparing_context', 'Collecting text to embed…');
    jc.updateRun({ provider: settings.provider, model: settings.model });
    const owners = this.collectOwners(bookId, branchId);
    const model = settings.model;
    let pinnedDim = settings.dim || 0;
    let embedded = 0;
    let reused = 0;
    let skipped = 0;
    const pending: Array<{ owner: OwnerText; hash: string }> = [];
    for (const owner of owners) {
      const hash = embeddingContentHash(settings.provider, model, owner.text);
      const cached = this.cacheLookup(model, hash, pinnedDim || undefined);
      if (cached) {
        if (cached.dim !== pinnedDim && pinnedDim === 0) pinnedDim = cached.dim;
        this.upsertEmbedding(bookId, owner, model, cached.dim, hash, new Uint8Array(cached.vector));
        reused++;
        continue;
      }
      // Already embedded and current for this owner?
      const existing = this.db().get<any>(
        "SELECT id FROM embeddings WHERE owner_kind = ? AND owner_id = ? AND model = ? AND COALESCE(branch_id, '') = ? AND content_hash = ?",
        [owner.ownerKind, owner.ownerId, model, owner.branchId ?? '', hash],
      );
      if (existing) {
        skipped++;
        continue;
      }
      pending.push({ owner, hash });
    }
    const total = pending.length;
    jc.progress({ stage: 'embedding', label: `Embedding ${total} items…`, current: 0, total, fraction: 0 });
    const batchSize = 32;
    for (let i = 0; i < pending.length; i += batchSize) {
      if (jc.signal.aborted) throw new AppError('cancelled', 'Cancelled');
      const batch = pending.slice(i, i + batchSize);
      let res: { vectors: Float32Array[]; dim: number };
      try {
        res = await app.gateway.embedWithProfile(settings.provider, model, batch.map((b) => b.owner.text), jc.signal);
      } catch (e) {
        if (e instanceof AppError && e.code === 'cancelled') throw e;
        throw e instanceof AppError ? e : new AppError('provider_error', `Embedding failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (pinnedDim > 0 && res.dim !== pinnedDim) {
        throw new AppError('provider_error', `Embedding dimension mismatch: book is pinned to ${pinnedDim} dims but ${settings.provider}/${model} returned ${res.dim}.`);
      }
      if (pinnedDim === 0) {
        pinnedDim = res.dim;
        // Pin dimension (and model) on first successful embed.
        this.ctx.services.settings.pinBookEmbedding(bookId, settings.provider, model, res.dim);
      } else if (!settings.pinned) {
        this.ctx.services.settings.pinBookEmbedding(bookId, settings.provider, model, res.dim);
      }
      this.db().tx(() => {
        batch.forEach((b, idx) => {
          const vec = res.vectors[idx];
          this.upsertEmbedding(bookId, b.owner, model, res.dim, b.hash, vectorToBlob(vec));
        });
      });
      embedded += batch.length;
      const done = reused + skipped + embedded;
      const frac = owners.length ? Math.min(1, done / owners.length) : 1;
      jc.progress({ stage: 'embedding', label: `Embedded ${embedded} of ${total} items`, current: done, total: owners.length, fraction: frac });
      jc.checkpoint(JSON.stringify({ embedded, total, reused }));
    }
    jc.phase('completed', 'Embeddings up to date');
    return { result: { embedded, reused, skipped, total: owners.length, model, dim: pinnedDim } };
  }

  getStatus(bookId: string, branchId?: string | null) {
    const db = this.db();
    const settings = this.settingsFor(bookId);
    if (!settings) return { configured: false, settings: null, chunks: { total: 0, embedded: 0 }, owners: { total: 0, embedded: 0 }, complete: false };
    const branchIds = branchId ? [branchId] : db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bookId]).map((r) => r.id);
    let chunkTotal = 0;
    let chunkEmbedded = 0;
    for (const bid of branchIds) {
      const chapters = db.all<any>('SELECT active_revision_id FROM chapters WHERE branch_id = ? AND active_revision_id IS NOT NULL', [bid]);
      for (const ch of chapters) {
        const chunks = ensureRevisionChunks(db, ch.active_revision_id);
        chunkTotal += chunks.length;
        for (const c of chunks) {
          const hash = embeddingContentHash(settings.provider, settings.model, c.text);
          const found = db.get<any>("SELECT 1 AS x FROM embeddings WHERE owner_kind = 'revision_chunk' AND owner_id = ? AND model = ? AND content_hash = ?", [c.id, settings.model, hash]);
          if (found) chunkEmbedded++;
        }
      }
    }
    const owners = this.collectOwners(bookId, branchId ?? null);
    let ownerEmbedded = 0;
    for (const o of owners) {
      const hash = embeddingContentHash(settings.provider, settings.model, o.text);
      const found = db.get<any>(
        "SELECT 1 AS x FROM embeddings WHERE owner_kind = ? AND owner_id = ? AND model = ? AND COALESCE(branch_id, '') = ? AND content_hash = ?",
        [o.ownerKind, o.ownerId, settings.model, o.branchId ?? '', hash],
      );
      if (found) ownerEmbedded++;
    }
    const inFlight = db.get<any>(
      "SELECT COUNT(*) AS c FROM generation_runs WHERE task = 'embed_book' AND book_id = ? AND status IN ('queued','running')",
      [bookId],
    )?.c ?? 0;
    return {
      configured: true,
      settings,
      chunks: { total: chunkTotal, embedded: chunkEmbedded },
      owners: { total: owners.length, embedded: ownerEmbedded },
      complete: chunkEmbedded >= chunkTotal && ownerEmbedded >= owners.length,
      inFlightJobs: inFlight,
    };
  }

  /** Embeds arbitrary texts with the book's pinned model (used by retrieval query embedding). */
  async embedQuery(bookId: string, texts: string[], signal?: AbortSignal): Promise<{ vectors: Float32Array[]; dim: number; provider: ProviderId; model: string } | null> {
    const settings = this.settingsFor(bookId);
    if (!settings) return null;
    this.ctx.services.settings.validateEmbeddingSetting({ provider: settings.provider, model: settings.model });
    const res = await this.ctx.gateway.embedWithProfile(settings.provider, settings.model, texts, signal);
    return { vectors: res.vectors, dim: res.dim, provider: settings.provider, model: settings.model };
  }
}

export { blobToVector };
