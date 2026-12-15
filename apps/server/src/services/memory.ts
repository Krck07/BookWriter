import {
  AppError,
  CanonExtractionSchema,
  ChapterSummaryOutputSchema,
  ENTITY_TYPES,
  nowMs,
  uuidv7,
  type ContextManifest,
  type Doc,
  type Usage,
} from '@bookwriter/shared';
import {
  canonicalHash,
  diffRecords,
  estimateTokens,
  markdownToDoc,
  normalizeAliases,
  normalizeName,
  stripLockedPaths,
  truncateText,
  docToPlainText,
  countWords,
  validateAndParseDoc,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { JobContext } from '../jobs/types';
import {
  buildMessages,
  PROMPT_TEMPLATES,
  PROMPT_VERSIONS,
  taskInstructions,
} from '../prompts/tasks';
import { ensureRevisionChunks, listRevisionChunks } from './chunks';
import { assertBranchOwned, absHashOrRecord, headPosition, parseJson, entityPayload, threadPayload, relationPayload, timelinePayload } from './util';
import { blobToVector, cosineSimilarity } from '../providers/util';

interface MentionCandidate {
  blockId: string;
  startOffset: number;
  endOffset: number;
  mentionText: string;
  entityId: string | null;
  confidence: number;
  method: 'alias_rule' | 'embedding_similarity' | 'llm_extraction' | 'user';
  status: 'auto' | 'pending' | 'confirmed' | 'rejected';
}

function blockPlainTexts(doc: Doc): Array<{ id: string; text: string }> {
  const out: Array<{ id: string; text: string }> = [];
  const textOf = (c: any[]): string =>
    (c ?? [])
      .map((x) => (x.type === 'text' ? x.text : x.type === 'link' ? (x.content ?? []).map((t: any) => t.text).join('') : ''))
      .join('');
  for (const b of doc) {
    out.push({ id: b.id, text: textOf(b.content as any[]) });
    if (b.children?.length) {
      for (const c of b.children) out.push({ id: c.id, text: textOf(c.content as any[]) });
    }
  }
  return out;
}

function bandStatus(confidence: number): 'auto' | 'pending' | 'ignore' {
  if (confidence >= 0.8) return 'auto';
  if (confidence >= 0.45) return 'pending';
  return 'ignore';
}

function ruleMentions(blocks: Array<{ id: string; text: string }>, roster: any[]): MentionCandidate[] {
  const matches: Array<{ blockId: string; start: number; end: number; text: string; entityIds: Set<string>; alias: string }> = [];
  for (const block of blocks) {
    if (!block.text) continue;
    const textLower = block.text.toLowerCase();
    const rawMatches: Array<{ start: number; end: number; text: string; entityId: string; alias: string }> = [];
    for (const e of roster) {
      const names = [e.name, ...(e.aliases ?? [])].filter((n: string) => n && n.length >= 3);
      for (const name of names) {
        const lower = name.toLowerCase();
        let from = 0;
        while (true) {
          const idx = textLower.indexOf(lower, from);
          if (idx < 0) break;
          const before = idx > 0 ? block.text[idx - 1] : '';
          const after = idx + name.length < block.text.length ? block.text[idx + name.length] : '';
          const boundaryOk = (!before || !/[A-Za-z0-9]/.test(before)) && (!after || !/[A-Za-z0-9]/.test(after));
          if (boundaryOk) rawMatches.push({ start: idx, end: idx + name.length, text: block.text.slice(idx, idx + name.length), entityId: e.id, alias: name });
          from = idx + Math.max(1, lower.length);
        }
      }
    }
    rawMatches.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
    let cursor = -1;
    for (const m of rawMatches) {
      if (m.start < cursor) continue;
      // Prefer longest match at a start; collect all same-span different entities for ambiguity.
      const sameSpan = rawMatches.filter((x) => x.start === m.start && x.end === m.end);
      const end = Math.max(...rawMatches.filter((x) => x.start === m.start).map((x) => x.end));
      if (end !== m.end) continue;
      const entityIds = new Set(sameSpan.map((x) => x.entityId));
      matches.push({ blockId: block.id, start: m.start, end: m.end, text: m.text, entityIds, alias: m.alias });
      cursor = m.end;
    }
  }
  const out: MentionCandidate[] = [];
  for (const m of matches) {
    if (m.entityIds.size === 1) {
      const entityId = [...m.entityIds][0];
      out.push({ blockId: m.blockId, startOffset: m.start, endOffset: m.end, mentionText: m.text, entityId, confidence: 1.0, method: 'alias_rule', status: 'auto' });
    } else {
      // Ambiguous alias shared by multiple entities → pending suggestion for the first, low confidence.
      const entityId = [...m.entityIds][0];
      out.push({ blockId: m.blockId, startOffset: m.start, endOffset: m.end, mentionText: m.text, entityId, confidence: 0.5, method: 'alias_rule', status: 'pending' });
    }
  }
  return out;
}

function findSpan(blocks: Array<{ id: string; text: string }>, text: string, blockId?: string): { blockId: string; start: number; end: number } | null {
  const search = (b: { id: string; text: string }) => {
    const idx = b.text.toLowerCase().indexOf(text.toLowerCase());
    return idx >= 0 ? { blockId: b.id, start: idx, end: idx + text.length } : null;
  };
  if (blockId) {
    const b = blocks.find((x) => x.id === blockId);
    if (b) {
      const r = search(b);
      if (r) return r;
    }
  }
  for (const b of blocks) {
    const r = search(b);
    if (r) return r;
  }
  return null;
}

export function mapMentionRow(row: any, entity?: any) {
  return {
    id: row.id,
    bookId: row.book_id,
    branchId: row.branch_id,
    chapterId: row.chapter_id,
    revisionId: row.revision_id,
    blockId: row.block_id,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    mentionText: row.mention_text,
    entityId: row.entity_id ?? null,
    confidence: row.confidence,
    method: row.method,
    status: row.status,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
    entity: entity ? { id: entity.id, name: entity.name, type: entity.type, summary: entity.summary } : null,
  };
}

export class MemoryService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  // ---------- Memory status ----------

  /**
   * Returns the cached memory for a revision. If the revision is a restore/new copy with the same
   * content hash as an already-summarized revision, the cached memory is reused and copied for it.
   */
  getMemoryForRevision(revisionId: string | null | undefined): any | null {
    if (!revisionId) return null;
    const db = this.db();
    const mem = db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [revisionId]);
    if (mem) return mem;
    const rev = db.get<any>('SELECT content_hash FROM content_revisions WHERE id = ?', [revisionId]);
    if (!rev) return null;
    const other = db.get<any>(
      'SELECT rm.* FROM revision_memories rm JOIN content_revisions r ON r.id = rm.revision_id WHERE r.content_hash = ? AND r.id != ? LIMIT 1',
      [rev.content_hash, revisionId],
    );
    if (!other) return null;
    try {
      db.run(
        'INSERT INTO revision_memories (revision_id, summary, scenes_json, origin_run_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(revision_id) DO NOTHING',
        [revisionId, other.summary, other.scenes_json, other.origin_run_id ?? null, nowMs()],
      );
    } catch {
      /* ignore cache copy race */
    }
    return db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [revisionId]) ?? other;
  }

  getMemoryStatus(chapterId: string) {
    const db = this.db();
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    const activeRevisionId: string | null = chapter.active_revision_id ?? null;
    const base = {
      chapterId,
      activeRevisionId,
      summary: null as string | null,
      scenes: [] as any[],
      memoryCreatedAt: null as number | null,
      pendingChangeSets: 0,
      pendingMentions: 0,
      inFlightJobs: 0,
      staleMemory: false,
      hasAnyMemory: false,
      lastFailedRun: null as any,
    };
    if (!activeRevisionId) return { ...base, state: 'no_content' as const };
    const db2 = this.db();
    const mem = this.getMemoryForRevision(activeRevisionId);
    const anyMem = mem ?? db2.get<any>(
      'SELECT rm.revision_id FROM revision_memories rm JOIN chapter_revisions cr ON cr.revision_id = rm.revision_id WHERE cr.chapter_id = ? LIMIT 1',
      [chapterId],
    );
    const pendingChangeSets =
      db2.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM change_sets cs WHERE cs.chapter_id = ? AND cs.scope = 'chapter_canon' AND (
           cs.status IN ('pending','conflict') OR (cs.status = 'partially_accepted' AND EXISTS (SELECT 1 FROM changes c WHERE c.change_set_id = cs.id AND c.status = 'pending'))
         )`,
        [chapterId],
      )?.c ?? 0;
    const pendingMentions =
      db2.get<{ c: number }>("SELECT COUNT(*) AS c FROM mention_links WHERE chapter_id = ? AND revision_id = ? AND status = 'pending'", [chapterId, activeRevisionId])?.c ?? 0;
    const inFlightJobs =
      db2.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM jobs WHERE kind IN ('chapter_summary','canon_extraction') AND status IN ('queued','running') AND json_extract(payload_json, '$.chapterId') = ?",
        [chapterId],
      )?.c ?? 0;
    const latestSummaryRun = db2.get<any>(
      "SELECT * FROM generation_runs WHERE chapter_id = ? AND task = 'chapter_summary' AND status IN ('failed','cancelled') ORDER BY created_at DESC LIMIT 1",
      [chapterId],
    );
    const latestExtractionRun = db2.get<any>(
      "SELECT * FROM generation_runs WHERE chapter_id = ? AND task = 'canon_extraction' AND status IN ('failed','cancelled') ORDER BY created_at DESC LIMIT 1",
      [chapterId],
    );
    const lastFailed = latestExtractionRun && (!latestSummaryRun || latestExtractionRun.created_at >= latestSummaryRun.created_at)
      ? latestExtractionRun
      : latestSummaryRun && !mem
        ? latestSummaryRun
        : null;
    let state: 'current' | 'missing' | 'stale' | 'needs_review' | 'pending' | 'failed';
    if (inFlightJobs > 0) state = 'pending';
    else if (!mem) state = anyMem ? 'stale' : lastFailed ? 'failed' : 'missing';
    else if (pendingChangeSets > 0 || pendingMentions > 0) state = 'needs_review';
    else state = 'current';
    return {
      ...base,
      state,
      summary: mem?.summary ?? null,
      scenes: mem ? parseJson(mem.scenes_json, []) : [],
      memoryCreatedAt: mem?.created_at ?? null,
      pendingChangeSets,
      pendingMentions,
      inFlightJobs,
      hasMemory: Boolean(mem),
      staleMemory: Boolean(anyMem && !mem),
      hasAnyMemory: Boolean(anyMem),
      lastFailedRun: lastFailRunInfo(lastFailed),
    };
  }

  // ---------- Memory jobs ----------

  startMemoryJobsForChapter(bookId: string, branchId: string, chapterId: string, opts: { auto?: boolean } = {}) {
    const db = this.db();
    const { chapter } = this.ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    if (!chapter.active_revision_id) throw new AppError('validation_failed', 'The chapter has no active revision yet. Write or accept a draft first.');
    const inFlight = db.all<any>(
      "SELECT r.id AS run_id, r.job_id, r.task FROM generation_runs r WHERE r.chapter_id = ? AND r.task IN ('chapter_summary','canon_extraction') AND r.status IN ('queued','running')",
      [chapterId],
    );
    if (inFlight.length) return [];
    const started: Array<{ jobId: string; runId: string; task: string }> = [];
    for (const task of ['chapter_summary', 'canon_extraction'] as const) {
      const profile = this.ctx.gateway.getProfile(task);
      const lane = profile?.provider === 'openrouter' ? 'text_remote' : 'text_local';
      const { jobId, runId } = this.ctx.jobs.startJob({
        kind: task,
        lane,
        payload: { bookId, branchId, chapterId, revisionId: chapter.active_revision_id, auto: Boolean(opts.auto) },
        task,
        provider: profile?.provider ?? 'local',
        model: profile?.model ?? null,
        promptTemplate: PROMPT_TEMPLATES[task],
        promptVersion: PROMPT_VERSIONS[task],
        bookId,
        branchId,
        chapterId,
        revisionId: chapter.active_revision_id,
      });
      started.push({ jobId, runId, task });
    }
    return started;
  }

  // ---------- chapter_summary handler ----------

  async handleChapterSummary(jc: JobContext) {
    const db = this.db();
    const { bookId, branchId, chapterId } = jc.job.payload;
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    const revisionId: string | null = jc.job.payload.revisionId ?? chapter.active_revision_id;
    if (!revisionId) throw new AppError('validation_failed', 'Chapter has no active revision');
    const rev = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]);
    if (!rev) throw new AppError('not_found', 'Revision not found');
    const chunks = ensureRevisionChunks(db, revisionId);
    if (!chunks.length) throw new AppError('validation_failed', 'Chapter has no text to summarize');
    const built = await this.ctx.services.contextBuilder.build({
      task: 'chapter_summary',
      bookId,
      branchId,
      chapterId,
      cutoff: Math.max(0, chapter.order_index - 1),
      signal: jc.signal,
      extraData: { revisionId },
    });
    jc.setManifest(built.manifest, built.inputHash);
    jc.updateRun({ model: built.profile.model, provider: built.profile.provider, contextManifest: built.manifest, inputHash: built.inputHash });
    const modelCap = built.capability;
    // Map-reduce fallback when chapter text exceeds a safe share of the usable window.
    const chunkTokens = chunks.reduce((a, c) => a + c.tokenEstimate, 0);
    let summary = '';
    let scenes: Array<{ chunkId: string; summary: string }> = [];
    let usage: Usage = {};
    if (chunkTokens > Math.floor(built.usable * 0.7)) {
      // Group chunks into batches that fit.
      const batches: Array<typeof chunks> = [];
      let cur: typeof chunks = [];
      let curTokens = 0;
      const budget = Math.max(1000, Math.floor(built.usable * 0.5));
      for (const c of chunks) {
        if (cur.length && curTokens + c.tokenEstimate > budget) {
          batches.push(cur);
          cur = [];
          curTokens = 0;
        }
        cur.push(c);
        curTokens += c.tokenEstimate;
      }
      if (cur.length) batches.push(cur);
      const groupSummaries: string[] = [];
      const allScenes: Array<{ chunkId: string; summary: string }> = [];
      let idx = 0;
      for (const batch of batches) {
        idx++;
        jc.phase('streaming', `Summarizing part ${idx} of ${batches.length}…`);
        const sections = [
          {
            tag: 'chapter_text',
            text: batch.map((c) => `[chunkId=${c.id}]\n${c.text}`).join('\n\n'),
          },
          { tag: 'plan', text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''}` },
        ];
        const messages = buildMessages('chapter_summary', sections, { chapterTitle: chapter.title, chapterNumber: chapter.order_index });
        const res = await this.ctx.gateway.generateStructured({
          task: 'chapter_summary',
          messages,
          zod: ChapterSummaryOutputSchema,
          signal: jc.signal,
          taskInput: { chapterTitle: chapter.title, chunks: batch.map((c) => ({ id: c.id, text: c.text })) },
          profile: built.profile,
          maxOutputTokens: 1000,
          onRawDelta: async (_d, full) => jc.checkpoint(full),
          onRepair: async () => jc.phase('repairing', 'Fixing summary format…'),
        });
        usage = addUsage(usage, res.usage);
        groupSummaries.push(res.value.summary);
        for (const s of res.value.scenes ?? []) if (batch.some((c) => c.id === s.chunkId)) allScenes.push(s);
      }
      jc.phase('validating', 'Combining group summaries…');
      const reduceMessages = buildMessages(
        'chapter_summary',
        [
          { tag: 'chapter_text', text: groupSummaries.map((s, i) => `[chunkId=group-${i + 1}]\n${s}`).join('\n\n') },
          { tag: 'plan', text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''} — combine these part summaries into one chapter summary.` },
        ],
        { chapterTitle: chapter.title, chapterNumber: chapter.order_index },
      );
      const reduced = await this.ctx.gateway.generateStructured({
        task: 'chapter_summary',
        messages: reduceMessages,
        zod: ChapterSummaryOutputSchema,
        signal: jc.signal,
        taskInput: { chapterTitle: chapter.title, chunks: groupSummaries.map((s, i) => ({ id: `group-${i + 1}`, text: s })) },
        profile: built.profile,
        maxOutputTokens: 1000,
        onRawDelta: async (_d, full) => jc.checkpoint(full),
        onRepair: async () => jc.phase('repairing', 'Fixing summary format…'),
      });
      usage = addUsage(usage, reduced.usage);
      summary = reduced.value.summary;
      scenes = allScenes;
    } else {
      const res = await this.ctx.gateway.generateStructured({
        task: 'chapter_summary',
        messages: built.messages,
        zod: ChapterSummaryOutputSchema,
        signal: jc.signal,
        taskInput: built.taskInput,
        profile: built.profile,
        maxOutputTokens: 1000,
        onRawDelta: async (_d, full) => jc.checkpoint(full),
        onRepair: async () => jc.phase('repairing', 'Fixing summary format…'),
      });
      usage = res.usage;
      summary = res.value.summary;
      scenes = res.value.scenes ?? [];
    }
    // Map scenes to block IDs; fill gaps deterministically.
    const byId = new Map(chunks.map((c) => [c.id, c]));
    const sceneMap = new Map<string, string>();
    for (const s of scenes) if (byId.has(s.chunkId) && s.summary?.trim()) sceneMap.set(s.chunkId, s.summary.trim());
    const finalScenes = chunks.map((c, i) => ({
      index: i,
      summary: sceneMap.get(c.id) ?? truncateText(c.text.replace(/\s+/g, ' '), 180),
      blockIds: c.blockIds,
    }));
    const now = nowMs();
    db.run(
      `INSERT INTO revision_memories (revision_id, summary, scenes_json, origin_run_id, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(revision_id) DO UPDATE SET summary = excluded.summary, scenes_json = excluded.scenes_json, origin_run_id = excluded.origin_run_id, created_at = excluded.created_at`,
      [revisionId, summary.trim(), JSON.stringify(finalScenes), jc.run.id, now],
    );
    jc.progress({ stage: 'completed', label: 'Summary saved', fraction: 1 });
    return {
      result: { revisionId, summary: summary.trim(), scenes: finalScenes.length, stale: chapter.active_revision_id !== revisionId },
      outputJson: { revisionId, summary: summary.trim(), sceneCount: finalScenes.length },
      usage,
      validation: { ok: true, attempts: 1 },
    };
  }

  // ---------- canon_extraction handler ----------

  private rosterAt(branchId: string, cutoff: number) {
    return this.ctx.services.world.canonEntitiesAt(branchId, cutoff);
  }

  async handleCanonExtraction(jc: JobContext) {
    const db = this.db();
    const { bookId, branchId, chapterId } = jc.job.payload;
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    const revisionId: string | null = jc.job.payload.revisionId ?? chapter.active_revision_id;
    if (!revisionId) throw new AppError('validation_failed', 'Chapter has no active revision');
    const rev = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]);
    if (!rev) throw new AppError('not_found', 'Revision not found');
    const cutoff = Math.max(0, chapter.order_index - 1);
    const built = await this.ctx.services.contextBuilder.build({
      task: 'canon_extraction',
      bookId,
      branchId,
      chapterId,
      cutoff,
      signal: jc.signal,
      extraData: { revisionId },
    });
    jc.setManifest(built.manifest, built.inputHash);
    jc.updateRun({ model: built.profile.model, provider: built.profile.provider, contextManifest: built.manifest, inputHash: built.inputHash });
    const canExtract = built.manifest.budget.estimatedUsed;
    // If the chapter text alone did not fit comfortably, run map-reduce over blocks.
    const doc: Doc = parseJson(rev.doc_json, []);
    const blocks = blockPlainTexts(doc);
    const totalTokens = blocks.reduce((a, b) => a + estimateTokens(b.text), 0);
    let extraction;
    let usage: Usage = {};
    if (totalTokens > Math.floor(built.usable * 0.55)) {
      // Map-reduce fallback.
      const roster = this.rosterAt(branchId, cutoff);
      const rosterInput = roster.map((e: any) => ({ id: e.id, name: e.name, type: e.type, aliases: e.aliases, summary: e.summary, lockedFields: e.lockedFields }));
      const openThreads = this.ctx.services.world.threadsAsOf(branchId, cutoff, true).filter((t: any) => t.state === 'open');
      const groups: Array<{ id: string; text: string }[][]> = [];
      let cur: Array<{ id: string; text: string }> = [];
      let curTokens = 0;
      const budget = Math.max(800, Math.floor(built.usable * 0.35));
      for (const b of blocks) {
        const t = estimateTokens(b.text);
        if (cur.length && curTokens + t > budget) {
          groups.push([cur]);
          cur = [];
          curTokens = 0;
        }
        cur.push(b);
        curTokens += t;
      }
      if (cur.length) groups.push([cur]);
      const merged: any = { mentions: [], timelineEvents: [], threadUpdates: [], canonChanges: [] };
      let gi = 0;
      for (const g of groups) {
        gi++;
        jc.phase('streaming', `Extracting story state (part ${gi} of ${groups.length})…`);
        const groupBlocks = g[0];
        const rosterText = rosterInput.map((e: any) => `- id=${e.id} [${e.type}] ${e.name}${e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : ''}${e.lockedFields?.length ? ` [locked: ${e.lockedFields.join(', ')}]` : ''} — ${truncateText(e.summary ?? '', 200)}`).join('\n');
        const messages = buildMessages(
          'canon_extraction',
          [
            { tag: 'plan', text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''} (part ${gi} of ${groups.length})` },
            { tag: 'chapter_text', text: groupBlocks.map((b) => b.text).filter(Boolean).join('\n\n') },
            { tag: 'candidate_entities', text: rosterText || '(no canon entities yet)' },
            { tag: 'threads', text: openThreads.map((t: any) => `- id=${t.id} [open] ${t.title}: ${t.description ?? ''}`).join('\n') || '(none)' },
          ],
          { chapterTitle: chapter.title, chapterNumber: chapter.order_index },
        );
        const res = await this.ctx.gateway.generateStructured({
          task: 'canon_extraction',
          messages,
          zod: CanonExtractionSchema,
          signal: jc.signal,
          taskInput: { roster: rosterInput, chapterOrder: chapter.order_index, chapterTitle: chapter.title, blocks: groupBlocks, openThreads: openThreads.map((t: any) => ({ id: t.id, title: t.title, description: t.description })) },
          profile: built.profile,
          maxOutputTokens: 3500,
          onRawDelta: async (_d, full) => jc.checkpoint(full),
          onRepair: async () => jc.phase('repairing', 'Fixing extraction format…'),
        });
        usage = addUsage(usage, res.usage);
        merged.mentions.push(...(res.value.mentions ?? []));
        merged.timelineEvents.push(...(res.value.timelineEvents ?? []));
        merged.threadUpdates.push(...(res.value.threadUpdates ?? []));
        merged.canonChanges.push(...(res.value.canonChanges ?? []));
      }
      extraction = CanonExtractionSchema.parse(merged);
    } else {
      const res = await this.ctx.gateway.generateStructured({
        task: 'canon_extraction',
        messages: built.messages,
        zod: CanonExtractionSchema,
        signal: jc.signal,
        taskInput: built.taskInput,
        profile: built.profile,
        maxOutputTokens: 3500,
        onRawDelta: async (_d, full) => jc.checkpoint(full),
        onRepair: async () => jc.phase('repairing', 'Fixing extraction format…'),
      });
      usage = res.usage;
      extraction = res.value;
    }
    jc.phase('applying', 'Preparing review proposals…');
    const processed = await this.processExtraction({ bookId, branchId, chapter, revisionId, extraction, runId: jc.run.id, builtTaskInput: built.taskInput });
    jc.progress({ stage: 'completed', label: 'Extraction complete', fraction: 1 });
    return {
      result: processed,
      outputJson: processed,
      usage,
      validation: { ok: true, attempts: 1 },
    };
  }

  /** Server-side validation + change set creation for CanonExtraction. */
  async processExtraction(input: {
    bookId: string;
    branchId: string;
    chapter: any;
    revisionId: string;
    extraction: any;
    runId: string;
    builtTaskInput?: any;
  }) {
    const db = this.db();
    const { bookId, branchId, revisionId, extraction, runId } = input;
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [input.chapter.id]) ?? input.chapter;
    const cutoff = Math.max(0, chapter.order_index - 1);
    const n = chapter.order_index;
    const roster = this.rosterAt(branchId, cutoff);
    const rosterById = new Map(roster.map((e) => [e.id, e]));
    const openThreads = this.ctx.services.world.threadsAsOf(branchId, cutoff, true).filter((t) => t.state === 'open');
    const openThreadIds = new Set(openThreads.map((t) => t.id));
    const rev = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]);
    const doc: Doc = parseJson(rev?.doc_json, []);
    const blocks = blockPlainTexts(doc);
    const notes: string[] = [];
    const dropped: Array<{ reason: string; item?: unknown }> = [];

    // ---- Mentions ----
    const currentActiveRevision = chapter.active_revision_id ?? null;
    const candidates: MentionCandidate[] = [];
    const keptRows = db.all<any>("SELECT * FROM mention_links WHERE revision_id = ? AND (status IN ('confirmed','rejected') OR method = 'user')", [revisionId]);
    const keptKeys = new Set(keptRows.map((r) => `${r.block_id}:${r.start_offset}:${r.end_offset}`));
    const rule = ruleMentions(blocks, roster);
    for (const m of rule) if (!keptKeys.has(`${m.blockId}:${m.startOffset}:${m.endOffset}`)) candidates.push(m);
    // LLM mentions.
    for (const raw of (extraction.mentions ?? []) as any[]) {
      const confBase = Math.max(0.75, Math.min(0.95, typeof raw.confidence === 'number' ? raw.confidence : 0.82));
      const entityId = typeof raw.entityId === 'string' && rosterById.has(raw.entityId) ? raw.entityId : null;
      if (typeof raw.entityId === 'string' && raw.entityId && !entityId) {
        dropped.push({ reason: `Mention references unknown entity ${raw.entityId}`, item: raw });
        continue;
      }
      const span = findSpan(blocks, String(raw.text ?? ''), raw.blockId || undefined);
      if (!span) {
        dropped.push({ reason: `Mention "${raw.text}" not found in chapter text`, item: raw });
        continue;
      }
      if (keptKeys.has(`${span.blockId}:${span.start}:${span.end}`)) continue;
      const existing = candidates.find((c) => c.blockId === span.blockId && c.startOffset === span.start && c.endOffset === span.end);
      const entity = entityId ? rosterById.get(entityId) : null;
      const aliasAgrees = entity && [entity.name, ...(entity.aliases ?? [])].some((a: string) => normalizeName(a) === normalizeName(String(raw.text ?? '')));
      const confidence = Math.min(0.99, confBase + (aliasAgrees ? 0.04 : 0));
      const band = bandStatus(confidence);
      if (band === 'ignore') continue;
      if (existing) {
        // Prefer the higher-confidence / more specific interpretation.
        if (confidence > existing.confidence && entityId) {
          existing.entityId = entityId;
          existing.confidence = confidence;
          existing.method = 'llm_extraction';
          existing.status = band;
        }
        continue;
      }
      candidates.push({ blockId: span.blockId, startOffset: span.start, endOffset: span.end, mentionText: String(raw.text), entityId, confidence, method: 'llm_extraction', status: band });
    }
    // Embedding-similarity leg for unresolved mentions (best-effort, never blocks extraction).
    const embeddingLeg: MentionCandidate[] = [];
    const settings = this.ctx.services.embeddings.settingsFor(bookId);
    if (settings && roster.length) {
      try {
        const unresolved = candidates.filter((c) => c.method === 'llm_extraction' && !c.entityId).slice(0, 6);
        if (unresolved.length) {
          const inputs = unresolved.map((m) => {
            const b = blocks.find((x) => x.id === m.blockId);
            return b ? b.text.slice(Math.max(0, m.startOffset - 80), Math.min(b.text.length, m.endOffset + 80)) : m.mentionText;
          });
          const emb = await this.ctx.services.embeddings.embedQuery(bookId, inputs);
          if (emb) {
            const rows = db.all<any>(
              "SELECT owner_id, vector FROM embeddings WHERE book_id = ? AND branch_id = ? AND owner_kind = 'entity_version' AND model = ?",
              [bookId, branchId, settings.model],
            );
            const vecByVersion = new Map<string, Float32Array>();
            for (const r of rows) vecByVersion.set(r.owner_id, blobToVector(new Uint8Array(r.vector)));
            for (let i = 0; i < unresolved.length; i++) {
              const m = unresolved[i];
              let best: { entityId: string; cos: number } | null = null;
              for (const e of roster) {
                const vec = vecByVersion.get(e.versionId);
                if (!vec) continue;
                const cos = cosineSimilarity(emb.vectors[i], vec);
                if (!best || cos > best.cos) best = { entityId: e.id, cos };
              }
              if (best && best.cos >= 0.5) {
                const confidence = Math.max(0.45, Math.min(0.79, 0.45 + (best.cos - 0.5) * 0.9));
                embeddingLeg.push({
                  blockId: m.blockId,
                  startOffset: m.startOffset,
                  endOffset: m.endOffset,
                  mentionText: m.mentionText,
                  entityId: best.entityId,
                  confidence,
                  method: 'embedding_similarity',
                  status: 'pending',
                });
              }
            }
          }
        }
      } catch {
        /* embedding leg is optional */
      }
    }
    for (const m of candidates) {
      if (!m.entityId && m.method === 'llm_extraction') {
        // Unmatched mention stays pending with null entity for author review.
        m.status = 'pending';
      }
    }
    const allMentionCandidates = [...candidates, ...embeddingLeg];

    // ---- Change proposals ----
    interface PendingChange {
      op: 'add' | 'update' | 'delete';
      targetKind: 'entity' | 'relation' | 'thread' | 'timeline_event' | 'world_profile';
      targetId: string | null;
      before: any;
      after: any;
      baseVersionId: string | null;
      confidence: number | null;
      rationale: string;
      excerpt: string | null;
    }
    const pending: PendingChange[] = [];
    const tempMap = new Map<string, string>();
    // Preallocate IDs for entity adds.
    for (const raw of (extraction.canonChanges ?? []) as any[]) {
      if (raw.targetKind === 'entity' && raw.op === 'add' && raw.tempId) {
        if (!tempMap.has(raw.tempId)) tempMap.set(raw.tempId, uuidv7());
      }
    }
    const resolveEntityRef = (ref: unknown): string | null => {
      if (typeof ref !== 'string' || !ref) return null;
      if (tempMap.has(ref)) return tempMap.get(ref)!;
      return ref;
    };
    const existsInRoster = (id: string | null): boolean => Boolean(id && rosterById.has(id));
    const addChange = (c: PendingChange) => {
      // Deduplicate same target: merge entity/world_profile updates if both update.
      const idx = pending.findIndex((p) => p.targetKind === c.targetKind && p.targetId === c.targetId);
      if (idx >= 0) {
        const prev = pending[idx];
        if (prev.op === 'add' || c.op === 'add') {
          dropped.push({ reason: `Duplicate proposal for ${c.targetKind} ${c.targetId}` });
          return;
        }
        if (prev.op === 'delete' || c.op === 'delete') {
          dropped.push({ reason: `Conflicting update/delete for ${c.targetKind} ${c.targetId}` });
          return;
        }
        const isObj = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
        if (c.targetKind === 'entity') {
          // Merge on top of the *previous proposal* (not the baseline), so a later duplicate update
          // cannot revert fields proposed by the earlier one.
          const prevDetails = isObj((prev.after as any)?.details) ? ((prev.after as any).details as Record<string, any>) : {};
          const nextDetails = isObj((c.after as any)?.details) ? ((c.after as any).details as Record<string, any>) : {};
          const mergedAfter = {
            ...(isObj(prev.before) ? prev.before : {}),
            ...(isObj(prev.after) ? prev.after : {}),
            ...(isObj(c.after) ? c.after : {}),
            details: { ...prevDetails, ...nextDetails },
          };
          prev.after = mergedAfter;
          prev.rationale = c.rationale || prev.rationale;
          return;
        }
        if (isObj(prev.after) && isObj(c.after)) {
          prev.after = { ...prev.after, ...c.after };
          prev.rationale = c.rationale || prev.rationale;
          return;
        }
        pending[idx] = c;
        return;
      }
      pending.push(c);
    };

    const baselines = this.ctx.services.changeSets;
    const getBaseline = (kind: any, id: string | null) => baselines.resolveBaseline('chapter_canon', branchId, kind, id, cutoff);

    for (const raw of (extraction.canonChanges ?? []) as any[]) {
      const conf = typeof raw.confidence === 'number' ? raw.confidence : null;
      if (conf !== null && conf < 0.35) {
        dropped.push({ reason: `Low-confidence proposal dropped (${conf.toFixed(2)})`, item: raw });
        continue;
      }
      try {
        const kind = raw.targetKind;
        const op = raw.op;
        const afterRaw = (raw.after && typeof raw.after === 'object' ? raw.after : {}) as Record<string, any>;
        const rationale = String(raw.rationale ?? '');
        const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt : null;
        if (kind === 'entity') {
          if (op === 'add') {
            if (!raw.tempId) {
              dropped.push({ reason: 'Entity add missing tempId', item: raw });
              continue;
            }
            if (!ENTITY_TYPES.includes(afterRaw.type)) {
              dropped.push({ reason: `Entity add has invalid type`, item: raw });
              continue;
            }
            if (typeof afterRaw.name !== 'string' || !afterRaw.name.trim()) {
              dropped.push({ reason: 'Entity add missing name', item: raw });
              continue;
            }
            const id = tempMap.get(raw.tempId) ?? uuidv7();
            tempMap.set(raw.tempId, id);
            addChange({
              op: 'add',
              targetKind: 'entity',
              targetId: id,
              before: null,
              after: {
                type: afterRaw.type,
                name: afterRaw.name.trim(),
                aliases: normalizeAliases(afterRaw.aliases),
                summary: String(afterRaw.summary ?? ''),
                details: sanitizeDetails(afterRaw.details),
                lockedFields: [],
              },
              baseVersionId: null,
              confidence: conf,
              rationale,
              excerpt,
            });
            continue;
          }
          const targetId = typeof raw.targetId === 'string' && existsInRoster(raw.targetId) ? raw.targetId : null;
          if (!targetId) {
            dropped.push({ reason: `Unknown entity target ${String(raw.targetId)}`, item: raw });
            continue;
          }
          const ent = rosterById.get(targetId)!;
          const before = getBaseline('entity', targetId);
          if (!before) {
            dropped.push({ reason: `Entity ${targetId} not available as-of cutoff`, item: raw });
            continue;
          }
          if (op === 'delete') {
            addChange({ op: 'delete', targetKind: 'entity', targetId, before, after: null, baseVersionId: ent.versionId, confidence: conf, rationale, excerpt });
            continue;
          }
          // update (partial merge; strip locked paths; ignore type)
          const locked: string[] = before.lockedFields ?? [];
          const patch: Record<string, any> = {};
          if (afterRaw.name !== undefined) patch.name = String(afterRaw.name);
          if (afterRaw.aliases !== undefined) patch.aliases = Array.isArray(afterRaw.aliases) ? normalizeAliases(afterRaw.aliases.map(String)) : before.aliases;
          if (afterRaw.summary !== undefined) patch.summary = String(afterRaw.summary);
          if (afterRaw.details !== undefined && afterRaw.details && typeof afterRaw.details === 'object') {
            patch.details = { ...(before.details ?? {}), ...sanitizeDetails(afterRaw.details) };
            // Remove keys explicitly nulled.
            for (const [k, v] of Object.entries(afterRaw.details as Record<string, unknown>)) {
              if (v === null || v === undefined) delete patch.details[k];
            }
          }
          const stripped = stripLockedPaths(patch, locked);
          if (stripped.stripped.length) notes.push(`Locked field(s) stripped from ${ent.name}: ${stripped.stripped.join(', ')}.`);
          const mergedAfter = entityPayload({
            name: String((stripped.patch as any).name ?? before.name).trim(),
            aliases: normalizeAliases((stripped.patch as any).aliases ?? before.aliases),
            summary: String((stripped.patch as any).summary ?? before.summary),
            details: sanitizeDetails((stripped.patch as any).details ?? before.details),
            lockedFields: before.lockedFields ?? [],
          });
          if (stableEq(mergedAfter, before)) {
            dropped.push({ reason: `No effective change for ${ent.name} (only locked/no-op fields)`, item: raw });
            continue;
          }
          const diffs = diffRecords(before, mergedAfter);
          const changedFields = new Set(diffs.map((d) => d.path.split('.')[0]));
          const addedWords = countWords(JSON.stringify(mergedAfter)) - countWords(JSON.stringify(before));
          let finalRationale = rationale;
          if (changedFields.size >= 4 && addedWords > 120) finalRationale = `${rationale} (large change — review carefully)`.trim();
          addChange({ op: 'update', targetKind: 'entity', targetId, before, after: mergedAfter, baseVersionId: ent.versionId, confidence: conf, rationale: finalRationale, excerpt });
        } else if (kind === 'relation') {
          if (op === 'add') {
            const fromEntityId = resolveEntityRef(afterRaw.from ?? afterRaw.fromEntityId);
            const toEntityId = resolveEntityRef(afterRaw.to ?? afterRaw.toEntityId);
            if (!fromEntityId || !toEntityId || fromEntityId === toEntityId) {
              dropped.push({ reason: 'Relation endpoints invalid', item: raw });
              continue;
            }
            const endpointsOk = (id: string) => existsInRoster(id) || [...tempMap.values()].includes(id);
            if (!endpointsOk(fromEntityId) || !endpointsOk(toEntityId)) {
              dropped.push({ reason: 'Relation endpoints not found in canon roster or new entities', item: raw });
              continue;
            }
            const kindStr = String(afterRaw.kind ?? '').trim().slice(0, 64);
            if (!kindStr) {
              dropped.push({ reason: 'Relation add missing kind', item: raw });
              continue;
            }
            addChange({
              op: 'add',
              targetKind: 'relation',
              targetId: uuidv7(),
              before: null,
              after: { fromEntityId, toEntityId, kind: kindStr, description: String(afterRaw.description ?? '') },
              baseVersionId: null,
              confidence: conf,
              rationale,
              excerpt,
            });
          } else {
            const targetId = typeof raw.targetId === 'string' ? raw.targetId : null;
            const before = targetId ? getBaseline('relation', targetId) : null;
            if (!targetId || !before) {
              dropped.push({ reason: `Unknown or inactive relation ${String(raw.targetId)}`, item: raw });
              continue;
            }
            if (op === 'delete') {
              addChange({ op: 'delete', targetKind: 'relation', targetId, before, after: null, baseVersionId: targetId, confidence: conf, rationale, excerpt });
            } else {
              const fromEntityId = afterRaw.from !== undefined || afterRaw.fromEntityId !== undefined ? resolveEntityRef(afterRaw.from ?? afterRaw.fromEntityId) : before.fromEntityId;
              const toEntityId = afterRaw.to !== undefined || afterRaw.toEntityId !== undefined ? resolveEntityRef(afterRaw.to ?? afterRaw.toEntityId) : before.toEntityId;
              if (!fromEntityId || !toEntityId || fromEntityId === toEntityId) {
                dropped.push({ reason: 'Relation update endpoints invalid', item: raw });
                continue;
              }
              const after = {
                fromEntityId,
                toEntityId,
                kind: String(afterRaw.kind ?? before.kind).slice(0, 64),
                description: String(afterRaw.description ?? before.description ?? ''),
              };
              if (stableEq(after, before)) continue;
              addChange({ op: 'update', targetKind: 'relation', targetId, before, after, baseVersionId: targetId, confidence: conf, rationale, excerpt });
            }
          }
        } else if (kind === 'thread') {
          if (op === 'add') {
            const title = String(afterRaw.title ?? '').trim();
            if (!title) {
              dropped.push({ reason: 'Thread add missing title', item: raw });
              continue;
            }
            const state = ['open', 'resolved', 'abandoned'].includes(afterRaw.state) ? afterRaw.state : 'open';
            addChange({
              op: 'add',
              targetKind: 'thread',
              targetId: uuidv7(),
              before: null,
              after: { title, description: String(afterRaw.description ?? ''), state },
              baseVersionId: null,
              confidence: conf,
              rationale,
              excerpt,
            });
          } else {
            const targetId = typeof raw.targetId === 'string' ? raw.targetId : null;
            const before = targetId ? getBaseline('thread', targetId) : null;
            if (!targetId || !before) {
              dropped.push({ reason: `Unknown thread ${String(raw.targetId)}`, item: raw });
              continue;
            }
            if (op === 'delete') {
              addChange({ op: 'delete', targetKind: 'thread', targetId, before, after: null, baseVersionId: latestThreadVersionId(db, branchId, targetId, cutoff), confidence: conf, rationale, excerpt });
            } else {
              const after = {
                title: String(afterRaw.title ?? before.title).trim(),
                description: String(afterRaw.description ?? before.description ?? ''),
                state: ['open', 'resolved', 'abandoned'].includes(afterRaw.state) ? afterRaw.state : before.state,
              };
              if (!after.title || stableEq(after, before)) continue;
              addChange({ op: 'update', targetKind: 'thread', targetId, before, after, baseVersionId: latestThreadVersionId(db, branchId, targetId, cutoff), confidence: conf, rationale, excerpt });
            }
          }
        } else if (kind === 'timeline_event') {
          if (op === 'add') {
            const title = String(afterRaw.title ?? '').trim();
            if (!title) {
              dropped.push({ reason: 'Timeline event add missing title', item: raw });
              continue;
            }
            const participants = (Array.isArray(afterRaw.participants) ? afterRaw.participants : []).map((p: any) => resolveEntityRef(p)).filter((p: string | null): p is string => Boolean(p && (existsInRoster(p) || [...tempMap.values()].includes(p))));
            addChange({
              op: 'add',
              targetKind: 'timeline_event',
              targetId: uuidv7(),
              before: null,
              after: { title, summary: String(afterRaw.summary ?? ''), participants, details: sanitizeDetails(afterRaw.details) },
              baseVersionId: null,
              confidence: conf,
              rationale,
              excerpt,
            });
          } else {
            const targetId = typeof raw.targetId === 'string' ? raw.targetId : null;
            const before = targetId ? getBaseline('timeline_event', targetId) : null;
            if (!targetId || !before) {
              dropped.push({ reason: `Unknown timeline event ${String(raw.targetId)}`, item: raw });
              continue;
            }
            if (op === 'delete') {
              addChange({ op: 'delete', targetKind: 'timeline_event', targetId, before, after: null, baseVersionId: targetId, confidence: conf, rationale, excerpt });
            } else {
              const after = {
                title: String(afterRaw.title ?? before.title),
                summary: String(afterRaw.summary ?? before.summary ?? ''),
                participants: Array.isArray(afterRaw.participants) ? afterRaw.participants.map(String).filter((p: string) => existsInRoster(p)) : before.participants,
                details: afterRaw.details ? sanitizeDetails(afterRaw.details) : before.details,
              };
              if (stableEq(after, before)) continue;
              addChange({ op: 'update', targetKind: 'timeline_event', targetId, before, after, baseVersionId: targetId, confidence: conf, rationale, excerpt });
            }
          }
        } else if (kind === 'world_profile') {
          if (op !== 'update') {
            dropped.push({ reason: 'World profile only supports update', item: raw });
            continue;
          }
          const before = getBaseline('world_profile', branchId) ?? { summary: '', genre: null, tone: null };
          const after = {
            summary: String(afterRaw.summary ?? before.summary ?? ''),
            genre: afterRaw.genre !== undefined ? (afterRaw.genre === null ? null : String(afterRaw.genre)) : (before.genre ?? null),
            tone: afterRaw.tone !== undefined ? (afterRaw.tone === null ? null : String(afterRaw.tone)) : (before.tone ?? null),
          };
          if (stableEq(after, before)) continue;
          addChange({ op: 'update', targetKind: 'world_profile', targetId: branchId, before, after, baseVersionId: null, confidence: conf, rationale, excerpt });
        }
      } catch (e) {
        dropped.push({ reason: e instanceof Error ? e.message : String(e), item: raw });
      }
    }

    // ---- Thread updates ----
    for (const raw of (extraction.threadUpdates ?? []) as any[]) {
      try {
        const action = raw.action;
        const desc = raw.description;
        if (action === 'open') {
          const title = String(raw.title ?? '').trim();
          if (!title) {
            dropped.push({ reason: 'Thread open missing title', item: raw });
            continue;
          }
          addChange({ op: 'add', targetKind: 'thread', targetId: uuidv7(), before: null, after: { title, description: String(desc ?? ''), state: 'open' }, baseVersionId: null, confidence: null, rationale: 'New thread opened in this chapter.', excerpt: null });
        } else {
          const threadId = typeof raw.threadId === 'string' ? raw.threadId : null;
          if (!threadId) {
            dropped.push({ reason: 'Thread update missing threadId', item: raw });
            continue;
          }
          if (action === 'resolve' && !openThreadIds.has(threadId)) {
            dropped.push({ reason: `Thread ${threadId} is not open as-of cutoff`, item: raw });
            continue;
          }
          const before = getBaseline('thread', threadId);
          if (!before) {
            dropped.push({ reason: `Unknown thread ${threadId}`, item: raw });
            continue;
          }
          const after = {
            title: String(raw.title ?? before.title).trim(),
            description: String(desc ?? before.description ?? ''),
            state: action === 'resolve' ? 'resolved' : action === 'abandon' ? 'abandoned' : before.state,
          };
          if (!after.title || stableEq(after, before)) continue;
          addChange({ op: 'update', targetKind: 'thread', targetId: threadId, before, after, baseVersionId: latestThreadVersionId(db, branchId, threadId, cutoff), confidence: 0.85, rationale: action === 'resolve' ? 'Thread resolved in this chapter.' : action === 'abandon' ? 'Thread abandoned in this chapter.' : 'Thread updated in this chapter.', excerpt: null });
        }
      } catch (e) {
        dropped.push({ reason: e instanceof Error ? e.message : String(e), item: raw });
      }
    }

    // ---- Timeline events ----
    for (const raw of (extraction.timelineEvents ?? []) as any[]) {
      const title = String(raw.title ?? '').trim();
      if (!title) {
        dropped.push({ reason: 'Timeline event missing title', item: raw });
        continue;
      }
      const participants = (raw.participants ?? []).map((p: any) => resolveEntityRef(p)).filter((p: string | null): p is string => Boolean(p && (existsInRoster(p) || [...tempMap.values()].includes(p))));
      addChange({
        op: 'add',
        targetKind: 'timeline_event',
        targetId: uuidv7(),
        before: null,
        after: { title, summary: String(raw.summary ?? ''), participants, details: sanitizeDetails(raw.details) },
        baseVersionId: null,
        confidence: 0.85,
        rationale: 'Event extracted from the chapter.',
        excerpt: null,
      });
    }

    const now = nowMs();
    const staleBase = currentActiveRevision !== revisionId;
    let changeSetId: string | null = null;
    let mentionCount = 0;
    db.tx(() => {
      // Record mention links for this revision (active or historical).
      db.run("DELETE FROM mention_links WHERE revision_id = ? AND status IN ('auto','pending') AND method != 'user'", [revisionId]);
      for (const m of allMentionCandidates) {
        if (!['auto', 'pending'].includes(m.status)) continue;
        const existing = db.get<any>('SELECT id FROM mention_links WHERE revision_id = ? AND block_id = ? AND start_offset = ? AND end_offset = ?', [revisionId, m.blockId, m.startOffset, m.endOffset]);
        if (existing) continue;
        db.run(
          `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, origin_run_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [uuidv7(), bookId, branchId, chapter.id, revisionId, m.blockId, m.startOffset, m.endOffset, m.mentionText, m.entityId, m.confidence, m.method, m.status, runId, now],
        );
        mentionCount++;
      }
      // Supersede existing pending/partial sets for this chapter before creating the new one.
      this.ctx.services.changeSets.supersedeAllPendingChapterSets(chapter.id);
      if (pending.length && !staleBase) {
        changeSetId = uuidv7();
        db.run(
          `INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, thread_id, status, summary, origin_run_id, created_at)
           VALUES (?, ?, ?, ?, 'chapter_canon', ?, ?, NULL, 'pending', ?, ?, ?)`,
          [changeSetId, bookId, branchId, chapter.id, n, revisionId, `Chapter ${n} memory pass`, runId, now],
        );
        pending.forEach((p, i) => {
          db.run(
            `INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_version_id, base_hash, confidence, rationale, excerpt, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
            [
              uuidv7(),
              changeSetId,
              i + 1,
              p.op,
              p.targetKind,
              p.targetId,
              p.before === null ? null : JSON.stringify(p.before),
              p.after === null ? null : JSON.stringify(p.after),
              p.baseVersionId,
              absHashOrRecord(p.before),
              p.confidence,
              p.rationale || null,
              p.excerpt,
              now,
            ],
          );
        });
      } else if (pending.length && staleBase) {
        dropped.push({ reason: 'Chapter revision changed during memory pass; proposals were not kept as pending.' });
      }
    });
    return {
      changeSetId,
      revisionId,
      mentionsCreated: mentionCount,
      changes: pending.length,
      dropped,
      notes,
      staleBase,
      changesCounts: {
        entities: pending.filter((p) => p.targetKind === 'entity').length,
        relations: pending.filter((p) => p.targetKind === 'relation').length,
        threads: pending.filter((p) => p.targetKind === 'thread').length,
        timelineEvents: pending.filter((p) => p.targetKind === 'timeline_event').length,
        worldProfile: pending.filter((p) => p.targetKind === 'world_profile').length,
      },
    };
  }

  // ---------- Mentions API ----------

  listChapterMentions(chapterId: string, opts: { status?: string; revision?: 'active' | 'all' } = {}) {
    const db = this.db();
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    const where = ['chapter_id = ?'];
    const params: any[] = [chapterId];
    if (opts.revision !== 'all') {
      where.push('revision_id = ?');
      params.push(chapter.active_revision_id ?? '');
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    const rows = db.all<any>(`SELECT * FROM mention_links WHERE ${where.join(' AND ')} ORDER BY block_id, start_offset ASC`, params);
    const branch = db.get<any>('SELECT book_id FROM branches WHERE id = ?', [chapter.branch_id]);
    const entities = branch ? this.ctx.services.world.canonEntitiesAt(chapter.branch_id, Number.MAX_SAFE_INTEGER) : [];
    const entMap = new Map(entities.map((e: any) => [e.id, e]));
    return rows.map((r) => mapMentionRow(r, r.entity_id ? entMap.get(r.entity_id) : undefined));
  }

  confirmMention(mentionId: string, entityId: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionId]);
    if (!row) throw new AppError('not_found', 'Mention not found');
    if (!['pending', 'auto', 'confirmed'].includes(row.status)) throw new AppError('conflict_stale', `Mention is already ${row.status}`);
    const entities = this.ctx.services.world.canonEntitiesAt(row.branch_id, Number.MAX_SAFE_INTEGER);
    const entity = entities.find((e: any) => e.id === entityId);
    if (!entity) throw new AppError('validation_failed', 'Entity not found in canon');
    const changed = row.entity_id !== entityId;
    db.run("UPDATE mention_links SET entity_id = ?, status = 'confirmed', method = ?, confidence = 1, decided_at = ? WHERE id = ?", [
      entityId,
      changed ? 'user' : row.method,
      nowMs(),
      mentionId,
    ]);
    return mapMentionRow(db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionId]), { id: entity.id, name: entity.name, type: entity.type, summary: entity.summary });
  }

  rejectMention(mentionId: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionId]);
    if (!row) throw new AppError('not_found', 'Mention not found');
    if (row.status === 'confirmed' && row.method === 'user') throw new AppError('conflict_stale', 'A manually added mention cannot be rejected');
    db.run("UPDATE mention_links SET status = 'rejected', decided_at = ? WHERE id = ?", [nowMs(), mentionId]);
    return mapMentionRow(db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionId]));
  }

  addManualMention(chapterId: string, input: { blockId: string; startOffset: number; endOffset: number; mentionText: string; entityId: string }) {
    const db = this.db();
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    if (!chapter.active_revision_id) throw new AppError('validation_failed', 'Chapter has no active revision');
    const rev = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [chapter.active_revision_id]);
    const doc: Doc = parseJson(rev?.doc_json, []);
    const blocks = blockPlainTexts(doc);
    const block = blocks.find((b) => b.id === input.blockId);
    if (!block) throw new AppError('validation_failed', 'Block not found in active revision');
    if (input.startOffset < 0 || input.endOffset > block.text.length || input.endOffset <= input.startOffset) {
      throw new AppError('validation_failed', 'Mention offsets are outside the block text');
    }
    if (block.text.slice(input.startOffset, input.endOffset) !== input.mentionText) {
      throw new AppError('validation_failed', 'Mention text does not match the selected span in the block');
    }
    const entities = this.ctx.services.world.canonEntitiesAt(chapter.branch_id, Number.MAX_SAFE_INTEGER);
    const entity = entities.find((e: any) => e.id === input.entityId);
    if (!entity) throw new AppError('validation_failed', 'Entity not found in canon');
    const branch = db.get<any>('SELECT book_id FROM branches WHERE id = ?', [chapter.branch_id]);
    const id = uuidv7();
    const now = nowMs();
    db.run(
      `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'user', 'confirmed', ?, ?)`,
      [id, branch.book_id, chapter.branch_id, chapterId, chapter.active_revision_id, input.blockId, input.startOffset, input.endOffset, input.mentionText, input.entityId, now, now],
    );
    return mapMentionRow(db.get<any>('SELECT * FROM mention_links WHERE id = ?', [id]), { id: entity.id, name: entity.name, type: entity.type, summary: entity.summary });
  }

  // ---------- Review inbox ----------

  getReviewInbox(bookId: string, branchId?: string | null) {
    const db = this.db();
    const book = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const branchIds = branchId ? [branchId] : db.all<{ id: string }>('SELECT id FROM branches WHERE book_id = ?', [bookId]).map((b) => b.id);
    const setRows: any[] = [];
    for (const bid of branchIds) {
      const rows = db.all<any>(
        `SELECT * FROM change_sets cs WHERE cs.branch_id = ? AND (
           cs.status IN ('pending','conflict') OR (cs.status = 'partially_accepted' AND EXISTS (SELECT 1 FROM changes c WHERE c.change_set_id = cs.id AND c.status = 'pending'))
         ) ORDER BY cs.created_at DESC`,
        [bid],
      );
      setRows.push(...rows);
    }
    const changeSets = setRows.map((s) => ({
      id: s.id,
      bookId: s.book_id,
      branchId: s.branch_id,
      chapterId: s.chapter_id ?? null,
      scope: s.scope,
      targetPos: s.target_pos,
      status: s.status,
      summary: s.summary,
      createdAt: s.created_at,
      changeCount: db.get<{ c: number }>('SELECT COUNT(*) AS c FROM changes WHERE change_set_id = ?', [s.id])?.c ?? 0,
      pendingCount: db.get<{ c: number }>('SELECT COUNT(*) AS c FROM changes WHERE change_set_id = ? AND status = ?', [s.id, 'pending'])?.c ?? 0,
      conflictCount: db.get<{ c: number }>('SELECT COUNT(*) AS c FROM changes WHERE change_set_id = ? AND status = ?', [s.id, 'conflict'])?.c ?? 0,
    }));
    const mentions: any[] = [];
    const staleMemories: any[] = [];
    const editProposals: any[] = [];
    for (const bid of branchIds) {
      const branch = db.get<any>('SELECT * FROM branches WHERE id = ?', [bid]);
      if (!branch) continue;
      const mRows = db.all<any>(
        `SELECT ml.*, c.title AS chapter_title, c.order_index, c.active_revision_id
         FROM mention_links ml JOIN chapters c ON c.id = ml.chapter_id
         WHERE ml.book_id = ? AND ml.branch_id = ? AND ml.status = 'pending' AND ml.revision_id = c.active_revision_id
         ORDER BY c.order_index ASC, ml.created_at DESC`,
        [bookId, bid],
      );
      const entities = this.ctx.services.world.canonEntitiesAt(bid, Number.MAX_SAFE_INTEGER);
      const entMap = new Map(entities.map((e: any) => [e.id, e]));
      for (const r of mRows) mentions.push({ ...mapMentionRow(r, r.entity_id ? entMap.get(r.entity_id) : undefined), chapterTitle: r.chapter_title, chapterOrderIndex: r.order_index });
      const chapters = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? AND active_revision_id IS NOT NULL ORDER BY order_index ASC', [bid]);
      for (const ch of chapters) {
        const mem = this.getMemoryForRevision(ch.active_revision_id);
        if (!mem) staleMemories.push({ chapterId: ch.id, chapterTitle: ch.title, orderIndex: ch.order_index, branchId: bid, activeRevisionId: ch.active_revision_id });
      }
      const pRows = db.all<any>(
        `SELECT ep.*, c.title AS chapter_title, c.order_index, c.active_revision_id
         FROM edit_proposals ep JOIN chapters c ON c.id = ep.chapter_id
         WHERE c.branch_id = ? AND ep.status = 'pending' ORDER BY ep.created_at DESC`,
        [bid],
      );
      for (const r of pRows) {
        editProposals.push({
          id: r.id,
          chapterId: r.chapter_id,
          chapterTitle: r.chapter_title,
          orderIndex: r.order_index,
          kind: r.kind,
          diffSummary: r.diff_summary ?? null,
          instruction: r.instruction ?? null,
          createdAt: r.created_at,
          stale: (r.base_revision_id ?? null) !== (r.active_revision_id ?? null),
          branchId: bid,
        });
      }
    }
    return { changeSets, mentions, staleMemories, editProposals, counts: { changeSets: changeSets.length, mentions: mentions.length, staleMemories: staleMemories.length, editProposals: editProposals.length } };
  }
}

function lastFailRunInfo(run: any) {
  if (!run) return null;
  return { id: run.id, task: run.task, status: run.status, error: parseJson(run.error_json, null), createdAt: run.created_at, finishedAt: run.finished_at ?? null };
}

function sanitizeDetails(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val === null || val === undefined) continue;
      out[k] = typeof val === 'string' ? val : JSON.stringify(val);
    }
  }
  return out;
}

function stableEq(a: unknown, b: unknown): boolean {
  return canonicalHash(a) === canonicalHash(b);
}

function latestThreadVersionId(db: Db, branchId: string, threadId: string, cutoff: number): string | null {
  const row = db.get<any>(
    'SELECT id FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
    [branchId, threadId, cutoff],
  );
  return row?.id ?? null;
}

function addUsage(a: Usage, b: Usage): Usage {
  const out: Usage = { ...a };
  for (const k of ['promptTokens', 'completionTokens', 'totalTokens', 'costUsd'] as const) {
    if (b[k] !== undefined) out[k] = (Number(out[k] ?? 0) || 0) + Number(b[k]);
  }
  return out;
}

export { taskInstructions };
