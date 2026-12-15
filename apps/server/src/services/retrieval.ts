import { RETRIEVAL_DEFAULTS, type EmbeddingOwnerKind } from '@bookwriter/shared';
import { estimateTokens } from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import {
  entityEmbeddingText,
  memoryEmbeddingText,
  threadEmbeddingText,
  timelineEventEmbeddingText,
  worldProfileEmbeddingText,
} from './embeddings';
import { ensureRevisionChunks } from './chunks';
import { parseJson } from './util';
import { blobToVector, cosineSimilarity } from '../providers/util';

export interface RankedCandidate {
  key: string;
  kind: EmbeddingOwnerKind | 'note';
  ownerId: string;
  branchId: string | null;
  title: string;
  text: string;
  snippet: string;
  tokens: number;
  chapterOrder?: number;
  revisionId?: string;
  entityId?: string;
  threadId?: string;
  signals: {
    keyRaw: number;
    keyNorm: number;
    vecRaw: number | null;
    vecNorm: number | null;
    importance: number;
    recency: number;
  };
  score: number;
  band: 'high' | 'mid' | 'low';
  pinned?: boolean;
  pinMode?: 'always_include' | 'never_include';
  reason: string;
}

export interface RetrievalResult {
  candidates: RankedCandidate[];
  fallbacks: Array<Record<string, unknown>>;
  pinsApplied: Array<{ targetKind: string; targetId: string | null; mode: string }>;
  notes: string[];
  vectorUsed: boolean;
  keywordUsed: boolean;
  thresholds: { high: number; low: number };
}

const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about', 'were', 'was', 'are', 'has', 'had', 'her', 'his', 'its', 'their', 'they', 'she', 'him', 'you', 'not', 'but', 'who', 'what', 'when', 'where', 'which', 'will', 'would', 'could', 'should', 'have', 'been', 'than', 'then', 'them', 'there', 'here', 'over', 'under', 'after', 'before']);

export function buildFtsQuery(queries: string[]): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const q of queries) {
    const words = (q || '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    for (const w of words) {
      if (STOPWORDS.has(w)) continue;
      if (seen.has(w)) continue;
      seen.add(w);
      tokens.push(w);
      if (tokens.length >= 16) break;
    }
    if (tokens.length >= 16) break;
  }
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

export class RetrievalService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  retrieve(opts: {
    bookId: string;
    branchId: string;
    cutoff: number;
    queries: string[];
    excludeOwnerKeys?: Set<string>;
    excludeEntityIds?: Set<string>;
    signal?: AbortSignal;
    topK?: number;
  }): Promise<RetrievalResult> {
    return this.retrieveInternal(opts);
  }

  private async retrieveInternal(opts: {
    bookId: string;
    branchId: string;
    cutoff: number;
    queries: string[];
    excludeOwnerKeys?: Set<string>;
    excludeEntityIds?: Set<string>;
    signal?: AbortSignal;
    topK?: number;
  }): Promise<RetrievalResult> {
    const db = this.db();
    const world = this.ctx.services.world;
    const cutoff = Math.max(0, opts.cutoff);
    const thresholds = this.ctx.services.settings.getRetrievalSettings(opts.bookId);
    const fallbacks: Array<Record<string, unknown>> = [];
    const notes: string[] = [];
    const pinsApplied: Array<{ targetKind: string; targetId: string | null; mode: string }> = [];
    const pinRows = db.all<any>('SELECT * FROM context_pins WHERE branch_id = ?', [opts.branchId]);
    const neverEntity = new Set<string>();
    const neverThread = new Set<string>();
    const neverEvent = new Set<string>();
    const alwaysEntity = new Set<string>();
    const alwaysThread = new Set<string>();
    const alwaysEvent = new Set<string>();
    const alwaysNotes: any[] = [];
    for (const p of pinRows) {
      pinsApplied.push({ targetKind: p.target_kind, targetId: p.target_id ?? null, mode: p.mode });
      const tid = p.target_id as string | null;
      if (p.target_kind === 'note') {
        if (p.mode === 'always_include' && p.note) alwaysNotes.push(p);
        continue;
      }
      if (!tid) continue;
      if (p.mode === 'never_include') {
        if (p.target_kind === 'entity') neverEntity.add(tid);
        else if (p.target_kind === 'thread') neverThread.add(tid);
        else if (p.target_kind === 'timeline_event') neverEvent.add(tid);
      } else {
        if (p.target_kind === 'entity') alwaysEntity.add(tid);
        else if (p.target_kind === 'thread') alwaysThread.add(tid);
        else if (p.target_kind === 'timeline_event') alwaysEvent.add(tid);
      }
    }
    const excludeOwnerKeys = opts.excludeOwnerKeys ?? new Set<string>();
    const excludeEntityIds = opts.excludeEntityIds ?? new Set<string>();
    const candidates = new Map<string, RankedCandidate>();
    const addCandidate = (c: Omit<RankedCandidate, 'tokens' | 'snippet'> & { snippetText?: string }) => {
      if (excludeOwnerKeys.has(c.key)) return;
      const tokens = estimateTokens(c.text);
      const snippet = (c.snippetText ?? c.text).replace(/\s+/g, ' ').slice(0, 180);
      candidates.set(c.key, {
        ...c,
        tokens,
        snippet,
        signals: { ...c.signals },
      });
    };
    const baseSignals = () => ({ keyRaw: 0, keyNorm: 0, vecRaw: null as number | null, vecNorm: null as number | null, importance: 0.5, recency: 0.3 });

    // --- Structurally allowed candidates (branch + cutoff) ---
    const entities = world.canonEntitiesAt(opts.branchId, cutoff);
    for (const e of entities) {
      if (excludeEntityIds.has(e.id) || neverEntity.has(e.id)) continue;
      const key = `entity_version:${e.versionId}`;
      addCandidate({
        key,
        kind: 'entity_version',
        ownerId: e.versionId,
        branchId: opts.branchId,
        entityId: e.id,
        title: `${e.type}: ${e.name}`,
        text: entityEmbeddingText(e),
        chapterOrder: e.effectivePos,
        signals: { ...baseSignals(), importance: 0.5, recency: cutoff > 0 ? Math.min(1, e.effectivePos / cutoff) : 0.2 },
        score: 0,
        band: 'low',
        pinned: alwaysEntity.has(e.id) || undefined,
        pinMode: alwaysEntity.has(e.id) ? 'always_include' : undefined,
        reason: 'candidate',
      });
    }
    const threads = world.threadsAsOf(opts.branchId, cutoff, true).filter((t) => t.state === 'open');
    for (const t of threads) {
      if (neverThread.has(t.id)) continue;
      const key = `thread_version:${t.versionId}`;
      addCandidate({
        key,
        kind: 'thread_version',
        ownerId: t.versionId,
        branchId: opts.branchId,
        threadId: t.id,
        title: `Open thread: ${t.title}`,
        text: threadEmbeddingText(t),
        chapterOrder: t.introducedPos,
        signals: { ...baseSignals(), importance: 0.45, recency: cutoff > 0 ? Math.min(1, (t.introducedPos ?? 0) / cutoff) : 0.4 },
        score: 0,
        band: 'low',
        pinned: alwaysThread.has(t.id) || undefined,
        pinMode: alwaysThread.has(t.id) ? 'always_include' : undefined,
        reason: 'candidate',
      });
    }
    const events = world.timelineEventsAsOf(opts.branchId, cutoff);
    for (const ev of events) {
      if (neverEvent.has(ev.id)) continue;
      const key = `timeline_event:${ev.id}`;
      addCandidate({
        key,
        kind: 'timeline_event',
        ownerId: ev.id,
        branchId: opts.branchId,
        title: `Event: ${ev.title}`,
        text: timelineEventEmbeddingText(ev),
        chapterOrder: ev.position,
        signals: { ...baseSignals(), importance: 0.42, recency: cutoff > 0 ? Math.min(1, ev.position / cutoff) : 0.3 },
        score: 0,
        band: 'low',
        pinned: alwaysEvent.has(ev.id) || undefined,
        pinMode: alwaysEvent.has(ev.id) ? 'always_include' : undefined,
        reason: 'candidate',
      });
    }
    const chapters = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index <= ? ORDER BY order_index ASC', [opts.branchId, cutoff]);
    for (const ch of chapters) {
      if (!ch.active_revision_id) continue;
      const chunks = ensureRevisionChunks(db, ch.active_revision_id);
      for (const chunk of chunks) {
        const key = `revision_chunk:${chunk.id}`;
        addCandidate({
          key,
          kind: 'revision_chunk',
          ownerId: chunk.id,
          branchId: null,
          revisionId: ch.active_revision_id,
          chapterOrder: ch.order_index,
          title: `Chapter ${ch.order_index}${ch.title ? `: ${ch.title}` : ''}`,
          text: chunk.text,
          signals: { ...baseSignals(), importance: 0.4, recency: cutoff > 0 ? Math.min(1, ch.order_index / cutoff) : 0.3 },
          score: 0,
          band: 'low',
          reason: 'candidate',
        });
      }
      const mem = db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [ch.active_revision_id]);
      if (mem) {
        const scenes = parseJson<any[]>(mem.scenes_json, []);
        const key = `revision_memory:${ch.active_revision_id}`;
        addCandidate({
          key,
          kind: 'revision_memory',
          ownerId: ch.active_revision_id,
          branchId: null,
          revisionId: ch.active_revision_id,
          chapterOrder: ch.order_index,
          title: `Chapter ${ch.order_index} summary${ch.title ? `: ${ch.title}` : ''}`,
          text: memoryEmbeddingText({ summary: mem.summary, scenes }),
          signals: { ...baseSignals(), importance: 0.45, recency: cutoff > 0 ? Math.min(1, ch.order_index / cutoff) : 0.3 },
          score: 0,
          band: 'low',
          reason: 'candidate',
        });
      }
    }
    const profileVersion = db.get<any>(
      'SELECT * FROM world_profile_versions WHERE branch_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
      [opts.branchId, cutoff],
    );
    if (profileVersion) {
      const key = `world_profile:${profileVersion.id}`;
      addCandidate({
        key,
        kind: 'world_profile',
        ownerId: profileVersion.id,
        branchId: opts.branchId,
        title: 'World profile',
        text: worldProfileEmbeddingText(profileVersion),
        signals: { ...baseSignals(), importance: 0.5, recency: 0.2 },
        score: 0,
        band: 'low',
        reason: 'candidate',
      });
    }
    // Always-include note pins.
    for (const p of alwaysNotes) {
      const key = `note:${p.id}`;
      addCandidate({
        key,
        kind: 'note',
        ownerId: p.id,
        branchId: opts.branchId,
        title: 'Pinned note',
        text: String(p.note ?? ''),
        signals: { ...baseSignals(), importance: 1, recency: 1 },
        score: 1,
        band: 'high',
        pinned: true,
        pinMode: 'always_include',
        reason: 'pinned_note',
      });
    }

    // --- Keyword leg (FTS5) ---
    const ftsQuery = buildFtsQuery(opts.queries);
    let keywordHits = 0;
    let maxKeyRaw = 0;
    if (ftsQuery) {
      try {
        const entHits = db.all<any>('SELECT version_id, bm25(fts_entities) AS rank FROM fts_entities WHERE fts_entities MATCH ? AND branch_id = ?', [ftsQuery, opts.branchId]);
        for (const h of entHits) {
          const c = candidates.get(`entity_version:${h.version_id}`);
          if (!c) continue;
          const raw = -Number(h.rank) || 0;
          if (raw > c.signals.keyRaw) c.signals.keyRaw = raw;
        }
        const chunkHits = db.all<any>('SELECT chunk_id, bm25(fts_chunks) AS rank FROM fts_chunks WHERE fts_chunks MATCH ?', [ftsQuery]);
        const chunkCandidates = new Set([...candidates.values()].filter((c) => c.kind === 'revision_chunk').map((c) => c.ownerId));
        for (const h of chunkHits) {
          if (!chunkCandidates.has(h.chunk_id)) continue;
          const c = candidates.get(`revision_chunk:${h.chunk_id}`);
          if (!c) continue;
          const raw = -Number(h.rank) || 0;
          if (raw > c.signals.keyRaw) c.signals.keyRaw = raw;
        }
        for (const c of candidates.values()) {
          if (c.signals.keyRaw > maxKeyRaw) maxKeyRaw = c.signals.keyRaw;
          if (c.signals.keyRaw > 0) keywordHits++;
        }
      } catch (e) {
        fallbacks.push({ leg: 'keyword', reason: 'fts_error', message: e instanceof Error ? e.message : String(e) });
      }
    }
    for (const c of candidates.values()) {
      c.signals.keyNorm = maxKeyRaw > 0 ? Math.max(0, Math.min(1, c.signals.keyRaw / maxKeyRaw)) : 0;
    }

    // --- Vector leg ---
    let vectorUsed = false;
    const settings = this.ctx.services.embeddings.settingsFor(opts.bookId);
    if (opts.queries.length && settings) {
      try {
        const emb = await this.ctx.services.embeddings.embedQuery(opts.bookId, opts.queries.slice(0, 2), opts.signal);
        if (!emb) {
          fallbacks.push({ leg: 'vector', reason: 'not_configured' });
        } else {
          const rows = db.all<any>(
            "SELECT owner_kind, owner_id, branch_id, vector FROM embeddings WHERE book_id = ? AND model = ? AND (branch_id IS NULL OR branch_id = ?)",
            [opts.bookId, settings.model, opts.branchId],
          );
          const byKey = new Map<string, Float32Array>();
          for (const r of rows) byKey.set(`${r.owner_kind}:${r.owner_id}`, blobToVector(new Uint8Array(r.vector)));
          let matchedAny = false;
          const vectorFloor = RETRIEVAL_DEFAULTS.vectorFloor;
          const vectorCeiling = RETRIEVAL_DEFAULTS.vectorCeiling;
          for (const c of candidates.values()) {
            if (c.pinned || c.kind === 'note') continue;
            const vec = byKey.get(`${c.kind}:${c.ownerId}`);
            if (!vec) continue;
            matchedAny = true;
            let best = -1;
            for (const qv of emb.vectors) {
              const cos = cosineSimilarity(qv, vec);
              if (cos > best) best = cos;
            }
            c.signals.vecRaw = best;
            c.signals.vecNorm = Math.max(0, Math.min(1, (best - vectorFloor) / (vectorCeiling - vectorFloor)));
          }
          if (matchedAny) vectorUsed = true;
          else fallbacks.push({ leg: 'vector', reason: 'no_embeddings', model: settings.model });
        }
      } catch (e) {
        fallbacks.push({ leg: 'vector', reason: 'embedding_unavailable', message: e instanceof Error ? e.message : String(e) });
      }
    } else {
      fallbacks.push({ leg: 'vector', reason: settings ? 'no_queries' : 'not_configured' });
    }

    // --- Score, band ---
    const W = RETRIEVAL_DEFAULTS.weights;
    const activeWeight = vectorUsed ? W.vector + W.keyword + W.importance + W.recency : W.keyword + W.importance + W.recency;
    for (const c of candidates.values()) {
      if (c.pinned) {
        c.score = 1;
        c.band = 'high';
        c.reason = 'pinned';
        continue;
      }
      const wv = vectorUsed ? W.vector * (c.signals.vecNorm ?? 0) : 0;
      const score = (wv + W.keyword * c.signals.keyNorm + W.importance * c.signals.importance + W.recency * c.signals.recency) / (activeWeight || 1);
      c.score = Number(score.toFixed(6));
      c.band = c.score >= thresholds.high ? 'high' : c.score <= thresholds.low ? 'low' : 'mid';
      c.reason = c.band === 'high' ? 'auto_include' : c.band === 'low' ? 'below_threshold' : 'possibly_relevant';
    }
    const sorted = [...candidates.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
    return {
      candidates: sorted,
      fallbacks,
      pinsApplied,
      notes,
      vectorUsed,
      keywordUsed: keywordHits > 0,
      thresholds,
    };
  }
}
