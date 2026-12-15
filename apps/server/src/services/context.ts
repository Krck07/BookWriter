import {
  AppError,
  ContextManifestSchema,
  StyleGuideSchema,
  type ContextManifest,
  type Doc,
  type StyleGuide,
  type TextTask,
  type Usage,
} from '@bookwriter/shared';
import {
  estimateTokens,
  lastTailByTokens,
  planDraftBudget,
  sha256Hex,
  truncateText,
  allocateBudget,
  canonicalHash,
  type BudgetSlotInput,
} from '@bookwriter/core';
import { buildMessages, buildSystemPrompt, type PromptSection } from '../prompts/tasks';
import type { ChatMessage } from '../providers/types';
import type { ModelCapability, ModelProfileRow } from '../providers/gateway';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { RankedCandidate } from './retrieval';
import { parseJson, headPosition, nowPosition } from './util';
import type { RevisionChunkRow } from './chunks';
import { ensureRevisionChunks } from './chunks';

export interface BuildContextOptions {
  task: TextTask;
  bookId: string;
  branchId: string;
  chapterId?: string | null;
  cutoff?: number | null;
  outputReserve?: number;
  signal?: AbortSignal;
  extraData?: Record<string, any>;
  /** Optional task input overrides (e.g. custom messages / instruction). */
  steerNote?: string;
  instruction?: string;
  targetBlockIds?: string[];
  queryTextOverride?: string[];
  skipRetrieval?: boolean;
}

export interface BuiltItem {
  kind: string;
  id?: string;
  title?: string;
  text: string;
  tokens: number;
  reason?: string;
  score?: number;
  rawScore?: number;
  band?: string;
  chapterOrder?: number;
  revisionId?: string;
  entityId?: string;
  threadId?: string;
  signals?: Record<string, unknown>;
  droppedOnly?: boolean;
}

interface BuiltSlotInput extends Omit<BudgetSlotInput, 'items' | 'dropped'> {
  items: BuiltItem[];
  dropped?: any[];
}

export interface BuiltContext {
  task: TextTask;
  profile: ModelProfileRow;
  capability: ModelCapability;
  cutoff: number | null;
  usable: number;
  outputReserve: number;
  manifest: ContextManifest;
  messages: ChatMessage[];
  sections: PromptSection[];
  promptData: Record<string, any>;
  taskInput: Record<string, any>;
  inputHash: string;
  notes: string[];
  overflow: boolean;
  extraUsage: Usage;
  outlineHint?: string | null;
  targetWords?: number | null;
  effectiveTargetWords?: number | null;
  draftBudgetNote?: string | null;
}

const SLOT_TAGS: Record<string, string> = {
  style_contract: 'style_contract',
  book_premise: 'book_premise',
  plan: 'plan',
  outline: 'outline',
  world_profile: 'world_profile',
  explicit_entities: 'canon',
  world_cast: 'canon',
  board: 'canon',
  selected_entity: 'canon',
  relations: 'relations',
  pinned: 'pinned',
  open_threads: 'threads',
  timeline_events: 'timeline',
  previous_summary: 'previous_chapter_summary',
  summaries: 'previous_summaries',
  arc_recap: 'arc_recap',
  previous_tail: 'previous_chapter_tail',
  retrieved_evidence: 'retrieved',
  chapter_text: 'chapter_text',
  target_text: 'selected_text',
  nearby_context: 'nearby_context',
  chat_history: 'chat_history',
  roster: 'candidate_entities',
  selected_entities: 'selected_entities',
  candidate_entities: 'candidate_entities',
  mention_context: 'mention_context',
  seed_input: 'seed_input',
  guidance: 'guidance',
};

function styleContractText(sg: StyleGuide, book: any): string {
  const lines: string[] = [];
  lines.push(`POV: ${sg.pov}${sg.pov_notes ? ` (${sg.pov_notes})` : ''}`);
  lines.push(`Tense: ${sg.tense}${sg.tense_notes ? ` (${sg.tense_notes})` : ''}`);
  if (sg.genre) lines.push(`Genre: ${sg.genre}`);
  if (sg.tone) lines.push(`Tone: ${sg.tone}`);
  if (sg.audience) lines.push(`Audience: ${sg.audience}`);
  if (sg.prose_rules.length) lines.push(`Prose rules:\n${sg.prose_rules.map((r) => `- ${r}`).join('\n')}`);
  if (sg.content_limits) lines.push(`Content limits: ${sg.content_limits}`);
  if (sg.custom_notes) lines.push(`Style notes: ${sg.custom_notes}`);
  lines.push('Language: English.');
  return lines.join('\n');
}

function entityFullText(e: any): string {
  const lines: string[] = [`${e.type}: ${e.name}${e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : ''}`];
  lines.push(`Summary: ${e.summary ?? ''}`);
  const details = e.details ?? {};
  for (const [k, v] of Object.entries(details)) {
    if (v !== undefined && v !== null && String(v).trim()) lines.push(`${k}: ${v}`);
  }
  return lines.join('\n');
}

function entityBriefText(e: any): string {
  return `${e.type}: ${e.name}${e.aliases?.length ? ` (${e.aliases.join(', ')})` : ''} — ${e.summary ?? ''}`;
}

function matchEntities(entities: any[], text: string): any[] {
  const lower = text.toLowerCase();
  const matched: any[] = [];
  for (const e of entities) {
    const names = [e.name, ...(e.aliases ?? [])].filter((n: string) => n && n.length >= 3);
    for (const n of names) {
      const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(lower)) {
        matched.push(e);
        break;
      }
    }
  }
  return matched;
}

function threadText(t: any): string {
  return `- [${t.state}] ${t.title}: ${t.description ?? ''}`;
}

function timelineText(e: any): string {
  return `[Ch ${e.position}] ${e.title}: ${e.summary ?? ''}`;
}

function outlineText(row: any): string {
  return row?.content_md ?? row?.content_json ?? '';
}

export class ContextBuilder {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  async build(opts: BuildContextOptions): Promise<BuiltContext> {
    const db = this.db();
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [opts.bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const branch = db.get<any>('SELECT * FROM branches WHERE id = ?', [opts.branchId]);
    if (!branch || branch.book_id !== opts.bookId) throw new AppError('not_found', 'Branch not found');
    const task = opts.task;
    const profile = this.ctx.gateway.requireProfile(task);
    const capability = await this.ctx.gateway.resolveCapability(profile, task);
    const styleGuide = StyleGuideSchema.parse(parseJson(book.style_guide_json, {}));
    const head = headPosition(db, opts.branchId);
    const extra = opts.extraData ?? {};
    const notes: string[] = [];
    let extraUsage: Usage = {};
    let outputReserve = opts.outputReserve ?? this.ctx.gateway.buildParams(profile, task, capability).maxOutputTokens;
    let targetWords: number | null = null;
    let effectiveTargetWords: number | null = null;
    let draftBudgetNote: string | null = null;
    if (task === 'chapter_draft') {
      const plan = planDraftBudget({
        bookTargetWords: book.target_word_count ?? 24000,
        bookTargetChapters: book.target_chapter_count ?? 10,
        modelContextWindow: capability.contextWindow,
        modelMaxOutputTokens: capability.maxOutputTokens,
        safetyMargin: 256,
      });
      outputReserve = plan.outputReserve;
      targetWords = plan.targetWords;
      effectiveTargetWords = plan.effectiveTargetWords;
      draftBudgetNote = plan.note;
      if (plan.note) notes.push(plan.note);
    }
    const usable = Math.max(512, capability.contextWindow - outputReserve - 256);

    let cutoff: number | null = null;
    let chapter: any = null;
    if (opts.chapterId) {
      chapter = db.get<any>('SELECT * FROM chapters WHERE id = ? AND branch_id = ?', [opts.chapterId, opts.branchId]);
      if (!chapter) throw new AppError('not_found', 'Chapter not found');
    }

    if (task === 'world_seed') cutoff = null;
    // World/planning tasks use the "current" view: base edits at 0 before chapters exist, else head + 1
    // (so manual world edits made after chapters exist are visible to book premise/ending/arc generation).
    else if (task === 'world_assist' || task === 'book_premise' || task === 'ending_ideas' || task === 'arc_outline') cutoff = nowPosition(db, opts.branchId);
    else if (opts.cutoff !== undefined && opts.cutoff !== null) cutoff = opts.cutoff;
    else if (chapter) cutoff = Math.max(0, chapter.order_index - 1);
    else cutoff = Math.max(0, head - 1);
    if (cutoff !== null) cutoff = Math.max(0, cutoff);

    const slots: BuiltSlotInput[] = [];
    const addSlot = (slot: string, priority: number, mandatory = false, capTokens?: number): BuiltSlotInput => {
      const s: BuiltSlotInput = { slot, priority, mandatory, capTokens, items: [], dropped: [], notes: [] };
      slots.push(s);
      return s;
    };
    const addItem = (slot: BuiltSlotInput, item: Omit<BuiltItem, 'tokens'> & { tokens?: number }) => {
      const tokens = item.tokens ?? estimateTokens(item.text);
      slot.items.push({ ...item, tokens });
    };

    // System slot (manifest accounting; exact text is built into messages).
    const systemSlot = addSlot('system', 100, true);
    addItem(systemSlot, { kind: 'task_instructions', id: task, title: 'Task instructions + output schema', text: buildSystemPrompt(task, {}), reason: 'mandatory' });

    const promptData: Record<string, any> = { task, ...extra };
    const taskInput: Record<string, any> = {};
    const excludeOwnerKeys = new Set<string>();
    const excludeEntityIds = new Set<string>();

    const bookPremise = (book.premise ?? '').trim();
    const styleSlot = () => {
      const s = addSlot('style_contract', 95, true);
      addItem(s, { kind: 'style_guide', id: 'style', title: 'Style contract', text: styleContractText(styleGuide, book), reason: 'always' });
    };
    const premiseSlot = (mandatory = true) => {
      if (!bookPremise) {
        notes.push('Book premise is not set yet.');
        return;
      }
      const s = addSlot('book_premise', 92, mandatory);
      addItem(s, { kind: 'book_premise', id: 'premise', title: 'Book premise', text: bookPremise, reason: 'always' });
    };
    const worldProfileSlot = (priority: number, mandatory: boolean) => {
      const p = opts.task === 'world_assist' ? this.ctx.services.world.getProfileRow(opts.branchId) : this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head);
      const summary = p?.summary ?? '';
      if (!p || (!summary && !p.genre && !p.tone)) return;
      const text = [`World profile`, summary, p.genre ? `Genre: ${p.genre}` : '', p.tone ? `Tone: ${p.tone}` : ''].filter(Boolean).join('\n');
      const s = addSlot('world_profile', priority, mandatory);
      addItem(s, { kind: 'world_profile', id: opts.branchId, title: 'World profile', text, reason: 'always' });
    };
    const activeOutlines = () => {
      const ending = db.get<any>("SELECT * FROM outlines WHERE branch_id = ? AND kind = 'ending' AND status = 'active' LIMIT 1", [opts.branchId]);
      const arc = db.get<any>("SELECT * FROM outlines WHERE branch_id = ? AND kind = 'arc' AND status = 'active' LIMIT 1", [opts.branchId]);
      return { ending, arc };
    };
    const outlineSlot = (mandatory: boolean) => {
      if (book.planning_mode !== 'outlined') return;
      const { ending, arc } = activeOutlines();
      if (!ending && !arc) return;
      const parts: string[] = [];
      if (ending) parts.push(`Ending:\n${outlineText(ending)}`);
      if (arc) parts.push(`Arc outline:\n${outlineText(arc)}`);
      const s = addSlot('outline', 88, mandatory);
      addItem(s, { kind: 'outline', id: arc?.id ?? ending?.id ?? 'outline', title: 'Active outline', text: parts.join('\n\n'), reason: 'outline' });
    };
    let outlineHint: string | null = null;
    const getPrevChapter = (order: number) => {
      if (order < 1) return null;
      return db.get<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index = ?', [opts.branchId, order]) ?? null;
    };
    const getMemory = (revisionId: string | null) => {
      if (!revisionId) return null;
      return this.ctx.services.memory.getMemoryForRevision(revisionId);
    };
    const addPreviousSummaryAndTail = (prev: any, summaryMandatory: boolean) => {
      if (!prev) return;
      const mem = getMemory(prev.active_revision_id);
      if (mem) {
        const s = addSlot('previous_summary', 72, summaryMandatory);
        addItem(s, {
          kind: 'revision_memory',
          id: prev.active_revision_id,
          title: `Previous chapter (${prev.order_index}) summary`,
          text: `Chapter ${prev.order_index} summary${prev.title ? ` (${prev.title})` : ''}:\n${mem.summary}`,
          reason: 'previous_chapter',
          chapterOrder: prev.order_index,
          revisionId: prev.active_revision_id,
        });
        excludeOwnerKeys.add(`revision_memory:${prev.active_revision_id}`);
      } else if (prev.active_revision_id) {
        notes.push(`Previous chapter (${prev.order_index}) has no summary yet.`);
      }
      if (prev.active_revision_id) {
        const rev = db.get<any>('SELECT plain_text FROM content_revisions WHERE id = ?', [prev.active_revision_id]);
        const plain = rev?.plain_text ?? '';
        if (plain.trim()) {
          const tail = lastTailByTokens(plain, 700);
          const s = addSlot('previous_tail', 70, false);
          addItem(s, { kind: 'previous_chapter_tail', id: prev.active_revision_id, title: 'Previous chapter closing', text: tail, reason: 'continuity', chapterOrder: prev.order_index, revisionId: prev.active_revision_id });
        }
      }
    };
    const addSummariesSlot = async (cutoffOrder: number, excludeRevisionIds: Set<string>) => {
      const chapters = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index <= ? AND active_revision_id IS NOT NULL ORDER BY order_index DESC', [opts.branchId, cutoffOrder]);
      const allSummaries: Array<{ orderIndex: number; revisionId: string; title: string; text: string }> = [];
      for (const ch of chapters) {
        if (excludeRevisionIds.has(ch.active_revision_id)) continue;
        const mem = getMemory(ch.active_revision_id);
        if (mem) allSummaries.push({ orderIndex: ch.order_index, revisionId: ch.active_revision_id, title: ch.title, text: mem.summary });
      }
      const cap = Math.min(1400, Math.max(300, Math.floor(usable * 0.18)));
      const slot = addSlot('summaries', 50, false, cap);
      let tokensUsed = 0;
      const included: typeof allSummaries = [];
      for (const s of allSummaries) {
        const text = `Chapter ${s.orderIndex} summary${s.title ? ` (${s.title})` : ''}:\n${s.text}`;
        const tokens = estimateTokens(text);
        if (tokensUsed + tokens <= cap && included.length < 6) {
          addItem(slot, { kind: 'revision_memory', id: s.revisionId, chapterOrder: s.orderIndex, revisionId: s.revisionId, title: `Chapter ${s.orderIndex} summary`, text, reason: 'recency', tokens });
          excludeOwnerKeys.add(`revision_memory:${s.revisionId}`);
          tokensUsed += tokens;
          included.push(s);
        }
      }
      const omitted = allSummaries.length - included.length;
      if (omitted > 0 && allSummaries.length >= 2) {
        // Compress all summaries up to cutoff into a cached arc recap.
        const recap = await this.ctx.services.recap.ensureRecap({
          bookId: opts.bookId,
          branchId: opts.branchId,
          cutoff: cutoffOrder,
          summaries: allSummaries,
          signal: opts.signal,
        });
        if (recap.usage) extraUsage = mergeUsage(extraUsage, recap.usage);
        if (recap.text) {
          const rs = addSlot('arc_recap', 35, false, Math.min(700, Math.max(200, Math.floor(usable * 0.1))));
          addItem(rs, { kind: 'arc_recap', id: `recap:${cutoffOrder}`, title: 'Arc recap', text: recap.text, reason: recap.cached ? 'cached_recap' : 'recap' });
        } else {
          notes.push(recap.note ?? 'Older summaries were omitted (no arc recap).');
        }
      }
    };
    const neverPins = {
      entity: new Set(db.all<any>("SELECT target_id FROM context_pins WHERE branch_id = ? AND target_kind = 'entity' AND mode = 'never_include' AND target_id IS NOT NULL", [opts.branchId]).map((r) => r.target_id as string)),
      thread: new Set(db.all<any>("SELECT target_id FROM context_pins WHERE branch_id = ? AND target_kind = 'thread' AND mode = 'never_include' AND target_id IS NOT NULL", [opts.branchId]).map((r) => r.target_id as string)),
      timeline_event: new Set(db.all<any>("SELECT target_id FROM context_pins WHERE branch_id = ? AND target_kind = 'timeline_event' AND mode = 'never_include' AND target_id IS NOT NULL", [opts.branchId]).map((r) => r.target_id as string)),
    };
    const addOpenThreadsSlot = (cutoffOrder: number) => {
      const threads = this.ctx.services.world.threadsAsOf(opts.branchId, cutoffOrder, true).filter((t) => t.state === 'open' && !neverPins.thread.has(t.id));
      if (!threads.length) return;
      const s = addSlot('open_threads', 60, false, Math.min(900, Math.floor(usable * 0.15)));
      for (const t of threads) {
        addItem(s, { kind: 'thread_version', id: t.versionId, title: t.title, text: threadText(t), reason: 'open_thread' });
        excludeOwnerKeys.add(`thread_version:${t.versionId}`);
      }
    };
    const addTimelineSlot = (cutoffOrder: number) => {
      const events = this.ctx.services.world.timelineEventsAsOf(opts.branchId, cutoffOrder).filter((e) => !neverPins.timeline_event.has(e.id));
      if (!events.length) return;
      const recent = events.slice(-6);
      const s = addSlot('timeline_events', 58, false, Math.min(700, Math.floor(usable * 0.12)));
      for (const e of recent) {
        addItem(s, { kind: 'timeline_event', id: e.id, title: e.title, text: timelineText(e), reason: 'recent_event' });
        excludeOwnerKeys.add(`timeline_event:${e.id}`);
      }
    };
    const addExplicitEntitiesSlot = (text: string, entities: any[], priority = 80, mandatory = false) => {
      const candidates = entities.filter((e) => !excludeEntityIds.has(e.id));
      const pinnedOut = candidates.filter((e) => neverPins.entity.has(e.id));
      if (pinnedOut.length) {
        notes.push(`Excluded by never_include pin: ${pinnedOut.map((e) => e.name).join(', ')}.`);
      }
      const matched = matchEntities(
        candidates.filter((e) => !neverPins.entity.has(e.id)),
        text,
      ).slice(0, 10);
      if (!matched.length) return matched;
      const s = addSlot('explicit_entities', priority, mandatory);
      for (const e of matched) {
        addItem(s, { kind: 'entity_version', id: e.versionId, entityId: e.id, title: e.name, text: entityFullText(e), reason: 'explicit_reference' });
        excludeEntityIds.add(e.id);
      }
      // One-hop relations among matched / all active canon relations touching them.
      const ids = new Set(matched.map((e) => e.id));
      const rels = this.ctx.services.world
        .relationsAsOf(opts.branchId, cutoff ?? head, true)
        .filter((r) => ids.has(r.fromEntityId) || ids.has(r.toEntityId));
      if (rels.length) {
        const rs = addSlot('relations', 79, false, Math.min(500, Math.floor(usable * 0.08)));
        const nameOf = new Map(entities.map((e) => [e.id, e.name]));
        for (const r of rels.slice(0, 8)) {
          addItem(rs, {
            kind: 'relation',
            id: r.id,
            title: `${nameOf.get(r.fromEntityId) ?? r.fromEntityId} ${r.kind} ${nameOf.get(r.toEntityId) ?? r.toEntityId}`,
            text: `- ${nameOf.get(r.fromEntityId) ?? r.fromEntityId} ${r.kind} ${nameOf.get(r.toEntityId) ?? r.toEntityId}: ${r.description ?? ''}`,
            reason: 'explicit_relation',
          });
        }
      }
      return matched;
    };
    const addRetrievalSlot = async (queries: string[]) => {
      if (opts.skipRetrieval || cutoff === null) return;
      if (!queries.some((q) => q && q.trim().length >= 3)) {
        notes.push('Retrieval skipped: no query terms derived from task input.');
        return;
      }
      let ret: any;
      try {
        ret = await this.ctx.services.retrieval.retrieve({
          bookId: opts.bookId,
          branchId: opts.branchId,
          cutoff,
          queries: queries.filter(Boolean).slice(0, 2),
          excludeOwnerKeys,
          excludeEntityIds,
          signal: opts.signal,
        });
      } catch (e) {
        notes.push(`Retrieval failed (${e instanceof Error ? e.message : String(e)}); continuing without it.`);
        return;
      }
      for (const fb of ret.fallbacks ?? []) notes.push(`Retrieval fallback: ${String(fb.leg)} (${String(fb.reason)})`);
      extra.retrievalFallbacks = [...(extra.retrievalFallbacks ?? []), ...(ret.fallbacks ?? [])];
      extra.pinsApplied = ret.pinsApplied ?? [];
      const pinned = ret.candidates.filter((c: RankedCandidate) => c.pinned);
      if (pinned.length) {
        const ps = addSlot('pinned', 78, false, Math.min(1000, Math.floor(usable * 0.16)));
        for (const c of pinned) {
          addItem(ps, {
            kind: c.kind,
            id: c.ownerId,
            entityId: c.entityId,
            threadId: c.threadId,
            title: c.title,
            text: `${c.title}: ${c.text}`,
            reason: 'pinned_always_include',
            score: 1,
            band: 'high',
          });
        }
      }
      const high = ret.candidates.filter((c: RankedCandidate) => c.band === 'high' && !c.pinned);
      const mid = ret.candidates.filter((c: RankedCandidate) => c.band === 'mid');
      const low = ret.candidates.filter((c: RankedCandidate) => c.band === 'low');
      const topK = this.ctx.services.settings.getRetrievalSettings(opts.bookId).topK;
      const rs = addSlot('retrieved_evidence', 30, false, Math.max(200, Math.floor(usable * 0.25)));
      for (const c of high.slice(0, topK)) {
        addItem(rs, {
          kind: c.kind,
          id: c.ownerId,
          entityId: c.entityId,
          threadId: c.threadId,
          title: c.title,
          text: `[${c.title}] ${c.text}`,
          reason: 'auto_include',
          score: c.score,
          rawScore: c.signals.vecRaw ?? c.signals.keyRaw,
          band: 'high',
          chapterOrder: c.chapterOrder,
          revisionId: c.revisionId,
          signals: { ...c.signals, reason: c.reason },
          tokens: c.tokens,
        });
      }
      for (const c of high.slice(topK)) {
        rs.dropped!.push({ kind: c.kind, id: c.ownerId, title: c.title, tokens: c.tokens, score: c.score, band: 'high', reason: 'top_k', snippet: c.snippet, signals: c.signals });
      }
      for (const c of mid.slice(0, 20)) {
        rs.dropped!.push({ kind: c.kind, id: c.ownerId, entityId: c.entityId, threadId: c.threadId, title: c.title, tokens: c.tokens, score: c.score, band: 'mid', reason: 'possibly_relevant', snippet: c.snippet, signals: c.signals, chapterOrder: c.chapterOrder });
      }
      for (const c of low.slice(0, 20)) {
        rs.dropped!.push({ kind: c.kind, id: c.ownerId, score: c.score, band: 'low', reason: c.reason || 'below_threshold', signals: { keyNorm: c.signals.keyNorm, vecRaw: c.signals.vecRaw } });
      }
    };

    const allCanonEntities = cutoff !== null || task === 'world_assist' ? this.ctx.services.world.canonEntitiesAt(opts.branchId, cutoff ?? head) : [];
    const blockTextsFromDoc = (doc: Doc): Array<{ id: string; text: string; block: any }> => {
      const out: Array<{ id: string; text: string; block: any }> = [];
      const walk = (blocks: any[]) => {
        for (const b of blocks) {
          let text = '';
          if (Array.isArray(b.content)) {
            for (const c of b.content) {
              if (c.type === 'text') text += c.text;
              else if (c.type === 'link') text += c.content.map((t: any) => t.text).join('');
            }
          } else if (typeof b.content === 'string') text = b.content;
          out.push({ id: b.id, text, block: b });
          if (Array.isArray(b.children) && b.children.length) walk(b.children);
        }
      };
      walk(doc);
      return out;
    };

    // ================= Task-specific slot assembly =================
    switch (task) {
      case 'world_seed': {
        const seedTextRaw = String(extra.seedText ?? '');
        let seedText = seedTextRaw.trim();
        const maxSeedChars = 16000;
        if (seedText.length > maxSeedChars) {
          seedText = seedText.slice(0, maxSeedChars);
          notes.push('Seed overview was truncated to ~4k tokens.');
        }
        const s = addSlot('seed_input', 90, true);
        addItem(s, { kind: 'seed_text', id: 'seed', text: seedText || '(No seed overview provided — invent a fresh world.)', reason: 'mandatory' });
        const g = extra.guidance ?? {};
        const guidanceLines: string[] = [];
        if (g.genre) guidanceLines.push(`Genre hint: ${g.genre}`);
        if (g.tone) guidanceLines.push(`Tone hint: ${g.tone}`);
        if (g.characterCount !== undefined) guidanceLines.push(`Characters: about ${g.characterCount}`);
        if (g.locationCount !== undefined) guidanceLines.push(`Locations: about ${g.locationCount}`);
        if (g.factionCount !== undefined) guidanceLines.push(`Factions: about ${g.factionCount}`);
        if (g.extras) guidanceLines.push(`Extras: ${g.extras}`);
        const gs = addSlot('guidance', 90, true);
        addItem(gs, { kind: 'guidance', id: 'guidance', text: guidanceLines.join('\n') || 'Use balanced counts: 3-5 characters, 2-4 locations, 1-3 factions, a few rules/items; avoid overstuffing.', reason: 'mandatory' });
        promptData.seedText = seedText;
        promptData.guidanceText = guidanceLines.join('\n');
        taskInput.seedText = seedText;
        taskInput.guidance = g;
        break;
      }
      case 'world_assist': {
        const world = this.ctx.services.world.getWorld(opts.bookId, opts.branchId);
        const mode = opts.extraData?.mode ?? (world.mode === 'canon' ? 'canon' : 'draft');
        const instruction = String(opts.instruction ?? opts.extraData?.message ?? '');
        promptData.mode = mode;
        promptData.instruction = instruction;
        if (extra.action) promptData.action = extra.action;
        if (extra.field) promptData.selectedField = extra.field;
        worldProfileSlot(84, true);
        // Board snapshot (mandatory so the assistant knows existing IDs/names).
        const boardLines: string[] = [];
        for (const e of world.entities) {
          const locks = e.lockedFields?.length ? ` [locked: ${e.lockedFields.join(', ')}]` : '';
          boardLines.push(`- [${e.type}] id=${e.id} "${e.name}"${e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : ''}${locks}: ${e.summary}`);
        }
        if (!world.entities.length) boardLines.push('(No entities yet.)');
        const bslot = addSlot('board', 85, true);
        addItem(bslot, { kind: 'world_board', id: 'board', title: 'World board', text: boardLines.join('\n'), reason: 'mandatory' });
        // Selected entity full details.
        const selectedId = extra.entityId ?? extra.selectedEntityId;
        const selected = selectedId ? world.entities.find((e: any) => e.id === selectedId) : null;
        if (selected) {
          const ss = addSlot('selected_entity', 86, true);
          addItem(ss, { kind: 'entity_version', id: selected.versionId, title: selected.name, text: entityFullText(selected), reason: 'selected_entity' });
        }
        if (world.relations?.length) {
          const names = new Map<string, string>(world.entities.map((e: any) => [e.id, e.name]));
          const relText = world.relations.slice(0, 30).map((r: any) => `- ${names.get(r.fromEntityId) ?? r.fromEntityId} ${r.kind} ${names.get(r.toEntityId) ?? r.toEntityId}: ${r.description ?? ''}`).join('\n');
          const rs = addSlot('relations', 80, false, Math.min(700, Math.floor(usable * 0.12)));
          addItem(rs, { kind: 'relations', id: 'relations', title: 'Relations', text: relText, reason: 'board' });
        }
        if (world.threads?.length) {
          const ts = addSlot('open_threads', 78, false, Math.min(700, Math.floor(usable * 0.12)));
          addItem(ts, { kind: 'threads', id: 'threads', title: 'Threads and hooks', text: world.threads.slice(0, 30).map((t: any) => `- [${t.state}] ${t.title}: ${t.description ?? ''}`).join('\n'), reason: 'board' });
        }
        // Chat history (last ~6 turns).
        const history: Array<{ role: string; content: string }> = extra.history ?? [];
        if (history.length) {
          const hs = addSlot('chat_history', 82, false, Math.min(900, Math.floor(usable * 0.18)));
          addItem(hs, { kind: 'chat_history', id: 'history', title: 'Recent conversation', text: history.slice(-6).map((m) => `${m.role === 'user' ? 'Author' : 'Assistant'}: ${m.content}`).join('\n'), reason: 'history' });
        }
        taskInput.mode = mode;
        taskInput.instruction = instruction;
        taskInput.board = {
          entities: world.entities.map((e: any) => ({ id: e.id, name: e.name, type: e.type, summary: e.summary, details: e.details, lockedFields: e.lockedFields })),
          threads: world.threads.map((t: any) => ({ id: t.id, title: t.title, description: t.description, state: t.state })),
          relations: world.relations.map((r: any) => ({ id: r.id, fromEntityId: r.fromEntityId, toEntityId: r.toEntityId, kind: r.kind, description: r.description })),
        };
        taskInput.entityId = selectedId ?? null;
        taskInput.field = extra.field ?? null;
        taskInput.action = extra.action ?? null;
        taskInput.selectedField = extra.field ?? null;
        if (mode === 'canon') {
          // Current canon world for mock board: getWorld already returns canon view.
        }
        break;
      }
      case 'book_premise': {
        worldProfileSlot(84, true);
        const s = addSlot('world_cast', 80, false, Math.min(1200, Math.floor(usable * 0.22)));
        const cast = allCanonEntities.filter((e) => ['character', 'faction', 'location'].includes(e.type)).slice(0, 12);
        if (cast.length) addItem(s, { kind: 'world_cast', id: 'cast', title: 'Main cast & places', text: cast.map(entityBriefText).join('\n'), reason: 'world_cast' });
        addOpenThreadsSlot(cutoff ?? 0);
        promptData.premise = bookPremise;
        promptData.genre = styleGuide.genre ?? '';
        taskInput.worldSummary = this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head)?.summary ?? '';
        taskInput.genre = this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head)?.genre ?? '';
        taskInput.tone = this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head)?.tone ?? '';
        taskInput.premise = bookPremise;
        break;
      }
      case 'ending_ideas': {
        styleSlot();
        premiseSlot(true);
        worldProfileSlot(84, true);
        outlineSlot(false);
        const s = addSlot('world_cast', 80, false, Math.min(1000, Math.floor(usable * 0.18)));
        const cast = allCanonEntities.filter((e) => e.type === 'character' || e.type === 'faction').slice(0, 10);
        if (cast.length) addItem(s, { kind: 'world_cast', id: 'cast', title: 'Main cast', text: cast.map(entityBriefText).join('\n'), reason: 'world_cast' });
        addOpenThreadsSlot(cutoff ?? 0);
        promptData.premise = bookPremise;
        taskInput.premise = bookPremise;
        taskInput.worldSummary = this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head)?.summary ?? '';
        break;
      }
      case 'arc_outline': {
        styleSlot();
        premiseSlot(true);
        worldProfileSlot(84, true);
        const endingText = extra.endingText ?? outlineText(activeOutlines().ending);
        if (endingText) {
          const es = addSlot('plan', 90, true);
          addItem(es, { kind: 'ending', id: 'ending', title: 'Selected ending', text: `Selected ending:\n${endingText}`, reason: 'mandatory' });
          promptData.ending = endingText;
          taskInput.ending = endingText;
        } else {
          throw new AppError('validation_failed', 'Select or write an ending before generating an arc outline.');
        }
        const s = addSlot('world_cast', 80, false, Math.min(1000, Math.floor(usable * 0.18)));
        const cast = allCanonEntities.filter((e) => ['character', 'faction', 'location'].includes(e.type)).slice(0, 12);
        if (cast.length) addItem(s, { kind: 'world_cast', id: 'cast', title: 'Main cast & places', text: cast.map(entityBriefText).join('\n'), reason: 'world_cast' });
        addOpenThreadsSlot(cutoff ?? 0);
        promptData.premise = bookPremise;
        promptData.targetChapters = book.target_chapter_count ?? null;
        taskInput.premise = bookPremise;
        taskInput.targetChapters = book.target_chapter_count ?? null;
        taskInput.ending = endingText;
        taskInput.worldSummary = this.ctx.services.world.getProfileAt(opts.branchId, cutoff ?? head)?.summary ?? '';
        break;
      }
      case 'chapter_premise': {
        styleSlot();
        premiseSlot(true);
        const parentOrder = opts.cutoff ?? head;
        const parent = parentOrder >= 1 ? getPrevChapter(parentOrder) : null;
        const { ending, arc } = activeOutlines();
        const planParts: string[] = [];
        let hint: string | null = null;
        if (book.planning_mode === 'outlined') {
          if (arc) {
            const content = parseJson<any>(arc.content_json, null);
            const milestones: any[] = Array.isArray(content?.milestones) ? content.milestones : [];
            if (milestones.length) {
              const targetCh = book.target_chapter_count ?? Math.max(milestones.length * 2, parentOrder + 1);
              const idx = Math.min(milestones.length - 1, Math.max(0, Math.floor((parentOrder / Math.max(1, targetCh)) * milestones.length) - (parentOrder > 0 ? 1 : 0)));
              const m = milestones[idx];
              hint = `${m.title}: ${m.summary}`;
            }
            planParts.push(`Arc outline:\n${outlineText(arc)}`);
          }
          if (ending) planParts.push(`Ending:\n${outlineText(ending)}`);
          planParts.push(hint ? `Next arc milestone to steer toward: ${hint}` : 'Advance the active arc toward its next milestone.');
        } else {
          planParts.push('Planning mode: discovery. No fixed outline — propose fresh, forward-moving possibilities. Do not resolve the whole book too early.');
        }
        const planSlot = addSlot('plan', 90, true);
        addItem(planSlot, { kind: 'plan', id: 'plan', text: planParts.join('\n\n'), reason: 'mandatory' });
        outlineHint = hint;
        if (parent) {
          addPreviousSummaryAndTail(parent, true);
          // Avoid duplicating previous summary in summaries slot.
          if (parent.active_revision_id) excludeOwnerKeys.add(`revision_memory:${parent.active_revision_id}`);
          await addSummariesSlot(Math.max(0, parentOrder - 1), new Set(parent.active_revision_id ? [parent.active_revision_id] : []));
        }
        const steer = String(opts.steerNote ?? extra.steerNote ?? '');
        promptData.steerNote = steer;
        addExplicitEntitiesSlot(`${bookPremise} ${steer} ${parent?.premise ?? ''}`, allCanonEntities);
        addOpenThreadsSlot(parentOrder);
        addTimelineSlot(parentOrder);
        await addRetrievalSlot([`${bookPremise} ${steer}`.trim(), hint ?? (steer || parent?.premise || '')]);
        promptData.premise = bookPremise;
        promptData.mode = book.planning_mode;
        taskInput.premise = bookPremise;
        taskInput.steerNote = steer;
        taskInput.outlined = book.planning_mode === 'outlined';
        taskInput.outlineHint = hint;
        taskInput.previousSummary = parent ? getMemory(parent.active_revision_id)?.summary ?? '' : '';
        taskInput.openThreads = this.ctx.services.world.threadsAsOf(opts.branchId, parentOrder, true).filter((t) => t.state === 'open').map((t) => t.title);
        taskInput.parentOrder = parentOrder;
        break;
      }
      case 'chapter_beats': {
        if (!chapter) throw new AppError('validation_failed', 'chapter_beats requires chapterId');
        styleSlot();
        premiseSlot(true);
        const planSlot = addSlot('plan', 90, true);
        addItem(planSlot, { kind: 'chapter_plan', id: chapter.id, text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''}\nPremise: ${chapter.premise}\nTarget words: ${extra.targetWords ?? effectiveTargetWords ?? 2500}`, reason: 'mandatory' });
        outlineSlot(false);
        worldProfileSlot(83, false);
        const prev = getPrevChapter(chapter.order_index - 1);
        addPreviousSummaryAndTail(prev, false);
        if (prev?.active_revision_id) excludeOwnerKeys.add(`revision_memory:${prev.active_revision_id}`);
        await addSummariesSlot(Math.max(0, chapter.order_index - 2), new Set(prev?.active_revision_id ? [prev.active_revision_id] : []));
        const steer = String(opts.steerNote ?? extra.steerNote ?? '');
        addExplicitEntitiesSlot(`${chapter.premise} ${chapter.title} ${steer}`, allCanonEntities);
        addOpenThreadsSlot(chapter.order_index - 1);
        addTimelineSlot(chapter.order_index - 1);
        await addRetrievalSlot([`${chapter.premise} ${chapter.title}`.trim(), steer]);
        promptData.chapterTitle = chapter.title;
        promptData.chapterNumber = chapter.order_index;
        promptData.steerNote = steer;
        taskInput.premise = chapter.premise;
        taskInput.chapterTitle = chapter.title;
        taskInput.steerNote = steer;
        break;
      }
      case 'chapter_draft': {
        if (!chapter) throw new AppError('validation_failed', 'chapter_draft requires chapterId');
        styleSlot();
        premiseSlot(true);
        const beats: Array<{ id: string; text: string }> = parseJson(chapter.beats_json, []);
        const planLines = [`Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''}`, `Premise: ${chapter.premise}`, `Target length: approximately ${effectiveTargetWords ?? 2500} words (${effectiveTargetWords ?? 2500} ±10%).`];
        if (beats.length) planLines.push(`Beats:\n${beats.map((b, i) => `${i + 1}. ${b.text}`).join('\n')}`);
        else planLines.push('Beats: (none selected — follow the premise and style.)');
        const planSlot = addSlot('plan', 90, true);
        addItem(planSlot, { kind: 'chapter_plan', id: chapter.id, text: planLines.join('\n'), reason: 'mandatory' });
        outlineSlot(false);
        worldProfileSlot(84, false);
        const prev = getPrevChapter(chapter.order_index - 1);
        addPreviousSummaryAndTail(prev, false);
        if (prev?.active_revision_id) excludeOwnerKeys.add(`revision_memory:${prev.active_revision_id}`);
        await addSummariesSlot(Math.max(0, chapter.order_index - 2), new Set(prev?.active_revision_id ? [prev.active_revision_id] : []));
        const prevTail = (() => {
          if (!prev?.active_revision_id) return '';
          const prevRev = db.get<any>('SELECT plain_text FROM content_revisions WHERE id = ?', [prev.active_revision_id]);
          const plain = prevRev?.plain_text ?? '';
          return plain.trim() ? lastTailByTokens(plain, 700) : '';
        })();
        const steer = String(opts.steerNote ?? extra.steerNote ?? '');
        const matched = addExplicitEntitiesSlot(`${chapter.premise} ${beats.map((b) => b.text).join(' ')} ${steer}`, allCanonEntities);
        addOpenThreadsSlot(chapter.order_index - 1);
        addTimelineSlot(chapter.order_index - 1);
        await addRetrievalSlot([`${chapter.premise} ${beats.slice(0, 3).map((b) => b.text).join(' ')}`.trim(), [steer, ...matched.slice(0, 3).map((e) => e.name)].filter(Boolean).join(' ')]);
        const characterNames = matched.filter((e: any) => e.type === 'character').map((e: any) => e.name);
        const fallbackNames = allCanonEntities.filter((e) => e.type === 'character').slice(0, 3).map((e) => e.name);
        promptData.chapterTitle = chapter.title;
        promptData.chapterNumber = chapter.order_index;
        promptData.premise = chapter.premise;
        promptData.targetWords = effectiveTargetWords ?? 2500;
        promptData.steerNote = steer;
        taskInput.title = chapter.title;
        taskInput.premise = chapter.premise;
        taskInput.beats = beats;
        taskInput.targetWords = effectiveTargetWords ?? 2500;
        taskInput.steerNote = steer;
        taskInput.characterNames = characterNames.length ? characterNames : fallbackNames;
        taskInput.previousTail = prevTail;
        break;
      }
      case 'chapter_chat_edit': {
        if (!chapter) throw new AppError('validation_failed', 'chapter_chat_edit requires chapterId');
        styleSlot();
        premiseSlot(false);
        const activeRevisionId: string | null = chapter.active_revision_id ?? null;
        const rev = activeRevisionId ? db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [activeRevisionId]) : null;
        const doc: Doc = rev ? parseJson(rev.doc_json, []) : [];
        const blocks = blockTextsFromDoc(doc);
        const scope: any = extra.scope ?? { scope: 'whole_chapter' };
        const targetIds: string[] = scope.scope === 'blocks' ? (scope.blockIds ?? opts.targetBlockIds ?? []) : [];
        let targetText = '';
        let nearbyBefore = '';
        let nearbyAfter = '';
        if (scope.scope === 'blocks') {
          const idxs = targetIds.map((id) => blocks.findIndex((b) => b.id === id));
          if (idxs.some((i) => i < 0)) throw new AppError('conflict_stale', 'Selected blocks are no longer present in the active revision.');
          const first = Math.min(...idxs);
          const last = Math.max(...idxs);
          targetText = blocks.slice(first, last + 1).map((b) => b.text).filter(Boolean).join('\n\n');
          nearbyBefore = blocks.slice(Math.max(0, first - 2), first).map((b) => b.text).filter(Boolean).join('\n\n');
          nearbyAfter = blocks.slice(last + 1, last + 3).map((b) => b.text).filter(Boolean).join('\n\n');
        } else if (scope.scope === 'insert') {
          let idx = blocks.length;
          if (scope.afterBlockId) {
            const i = blocks.findIndex((b) => b.id === scope.afterBlockId);
            if (i < 0) throw new AppError('conflict_stale', 'Insertion anchor block is no longer present in the active revision.');
            idx = i + 1;
          } else if (scope.beforeBlockId) {
            const i = blocks.findIndex((b) => b.id === scope.beforeBlockId);
            if (i < 0) throw new AppError('conflict_stale', 'Insertion anchor block is no longer present in the active revision.');
            idx = i;
          } else if (scope.position === 'start') idx = 0;
          nearbyBefore = blocks.slice(Math.max(0, idx - 2), idx).map((b) => b.text).filter(Boolean).join('\n\n');
          nearbyAfter = blocks.slice(idx, idx + 2).map((b) => b.text).filter(Boolean).join('\n\n');
          targetText = '';
        } else {
          targetText = rev?.plain_text ?? '';
        }
        const instruction = String(opts.instruction ?? extra.instruction ?? '');
        if (scope.scope !== 'insert' && !targetText.trim()) {
          notes.push('Target text is empty; the model will create new prose for this selection.');
        }
        promptData.chapterTitle = chapter.title;
        promptData.instruction = instruction;
        promptData.premise = chapter.premise;
        const targetSlot = addSlot('target_text', 85, true);
        addItem(targetSlot, {
          kind: scope.scope === 'whole_chapter' ? 'chapter_text' : 'selected_text',
          id: activeRevisionId ?? 'empty',
          title: scope.scope === 'whole_chapter' ? 'Whole chapter' : 'Selected passage',
          text: targetText || '(empty selection)',
          reason: 'mandatory',
          revisionId: activeRevisionId ?? undefined,
        });
        if (nearbyBefore || nearbyAfter) {
          const ns = addSlot('nearby_context', 73, false, Math.min(1200, Math.floor(usable * 0.2)));
          addItem(ns, { kind: 'nearby_context', id: 'nearby', text: [nearbyBefore && `Before:\n${nearbyBefore}`, nearbyAfter && `After:\n${nearbyAfter}`].filter(Boolean).join('\n\n'), reason: 'nearby' });
        }
        const prev = getPrevChapter(chapter.order_index - 1);
        addPreviousSummaryAndTail(prev, false);
        if (prev?.active_revision_id) excludeOwnerKeys.add(`revision_memory:${prev.active_revision_id}`);
        const matched = addExplicitEntitiesSlot(`${targetText} ${nearbyBefore} ${nearbyAfter} ${instruction}`, allCanonEntities);
        addOpenThreadsSlot(chapter.order_index - 1);
        await addRetrievalSlot([`${truncateText(targetText, 900)} ${instruction}`.trim(), instruction]);
        promptData.steerNote = undefined;
        taskInput.instruction = instruction;
        taskInput.targetText = targetText;
        taskInput.scope = scope.scope;
        taskInput.chapterTitle = chapter.title;
        taskInput.nearbyBefore = nearbyBefore;
        taskInput.nearbyAfter = nearbyAfter;
        taskInput.characterNames = matched.filter((e: any) => e.type === 'character').map((e: any) => e.name);
        break;
      }
      case 'chapter_summary': {
        if (!chapter) throw new AppError('validation_failed', 'chapter_summary requires chapterId');
        // A pinned revision from the job payload takes precedence: the job's results are stored under
        // that revision id, so the text sent to the model must be that revision (not whatever is active now).
        const activeRevisionId = (extra.revisionId as string | undefined) ?? chapter.active_revision_id;
        const chunks: RevisionChunkRow[] = activeRevisionId ? ensureRevisionChunks(db, activeRevisionId) : [];
        const text = chunks.map((c) => `[chunkId=${c.id}]\n${c.text}`).join('\n\n');
        const cs = addSlot('chapter_text', 90, true);
        addItem(cs, { kind: 'chapter_chunks', id: activeRevisionId ?? 'none', title: chapter.title, text: text || '(empty chapter)', reason: 'mandatory' });
        const planSlot = addSlot('plan', 90, true);
        addItem(planSlot, { kind: 'chapter_metadata', id: chapter.id, text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''}`, reason: 'mandatory' });
        const prev = getPrevChapter(chapter.order_index - 1);
        const prevMem = getMemory(prev?.active_revision_id);
        if (prevMem) {
          const ps = addSlot('previous_summary', 60, false);
          addItem(ps, { kind: 'revision_memory', id: prev.active_revision_id, text: `Previous chapter summary:\n${prevMem.summary}`, reason: 'names_continuity' });
        }
        promptData.chapterTitle = chapter.title;
        promptData.chapterNumber = chapter.order_index;
        taskInput.chapterTitle = chapter.title;
        taskInput.chunks = chunks.map((c) => ({ id: c.id, text: c.text }));
        taskInput.chapterOrder = chapter.order_index;
        break;
      }
      case 'canon_extraction': {
        if (!chapter) throw new AppError('validation_failed', 'canon_extraction requires chapterId');
        const activeRevisionId: string | null = (extra.revisionId as string | undefined) ?? chapter.active_revision_id ?? null;
        const rev = activeRevisionId ? db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [activeRevisionId]) : null;
        const doc: Doc = rev ? parseJson(rev.doc_json, []) : [];
        const blocks = blockTextsFromDoc(doc).map((b) => ({ id: b.id, text: b.text }));
        const chapterText = blocks.map((b) => b.text).filter(Boolean).join('\n\n');
        const cs = addSlot('chapter_text', 88, true);
        addItem(cs, { kind: 'chapter_text', id: activeRevisionId ?? 'none', title: chapter.title, text: chapterText || '(empty chapter)', reason: 'mandatory' });
        const planSlot = addSlot('plan', 90, true);
        addItem(planSlot, { kind: 'chapter_metadata', id: chapter.id, text: `Chapter ${chapter.order_index}${chapter.title ? `: ${chapter.title}` : ''}\nChapter premise: ${chapter.premise}`, reason: 'mandatory' });
        const rosterLines = allCanonEntities.map((e) => `- id=${e.id} [${e.type}] ${e.name}${e.aliases?.length ? ` (aliases: ${e.aliases.join(', ')})` : ''}${e.lockedFields?.length ? ` [locked: ${e.lockedFields.join(', ')}]` : ''} — ${truncateText(e.summary ?? '', 240)}`);
        const rs = addSlot('roster', 86, true);
        addItem(rs, { kind: 'entity_roster', id: 'roster', title: 'Canon roster', text: rosterLines.join('\n') || '(No canon entities exist yet — propose new entities with tempIds.)', reason: 'mandatory' });
        const mentioned = matchEntities(allCanonEntities, ` ${chapterText} `);
        if (mentioned.length) {
          const sel = addSlot('selected_entities', 80, false, Math.min(1800, Math.floor(usable * 0.3)));
          for (const e of mentioned.slice(0, 10)) {
            addItem(sel, { kind: 'entity_version', id: e.versionId, title: e.name, text: entityFullText(e), reason: 'mentioned_in_chapter' });
          }
        } else if (allCanonEntities.length) {
          const sel = addSlot('selected_entities', 80, false, Math.min(1200, Math.floor(usable * 0.2)));
          for (const e of allCanonEntities.filter((x) => x.type === 'character').slice(0, 4)) {
            addItem(sel, { kind: 'entity_version', id: e.versionId, title: e.name, text: entityFullText(e), reason: 'main_cast' });
          }
        }
        const rels = this.ctx.services.world.relationsAsOf(opts.branchId, chapter.order_index - 1, true);
        if (rels.length) {
          const names = new Map(allCanonEntities.map((e) => [e.id, e.name]));
          const rs = addSlot('relations', 76, false, Math.min(800, Math.floor(usable * 0.12)));
          addItem(rs, { kind: 'relations', id: 'relations', text: rels.slice(0, 25).map((r) => `- id=${r.id}: ${names.get(r.fromEntityId) ?? r.fromEntityId} ${r.kind} ${names.get(r.toEntityId) ?? r.toEntityId} — ${r.description ?? ''}`).join('\n'), reason: 'existing_relations' });
        }
        addOpenThreadsSlot(chapter.order_index - 1);
        addTimelineSlot(chapter.order_index - 1);
        promptData.chapterTitle = chapter.title;
        promptData.chapterNumber = chapter.order_index;
        taskInput.roster = allCanonEntities.map((e) => ({ id: e.id, name: e.name, type: e.type, aliases: e.aliases, summary: e.summary, lockedFields: e.lockedFields }));
        taskInput.chapterOrder = chapter.order_index;
        taskInput.chapterTitle = chapter.title;
        taskInput.blocks = blocks;
        taskInput.openThreads = this.ctx.services.world.threadsAsOf(opts.branchId, chapter.order_index - 1, true).filter((t) => t.state === 'open').map((t) => ({ id: t.id, title: t.title, description: t.description }));
        break;
      }
      case 'entity_linking': {
        const mentions: any[] = extra.mentions ?? [];
        const ms = addSlot('mention_context', 90, true);
        addItem(ms, { kind: 'mention_context', id: 'mentions', text: JSON.stringify(mentions.map((m) => ({ mentionId: m.id, text: m.text, context: m.context }))), reason: 'mandatory' });
        const cs = addSlot('candidate_entities', 85, true);
        const candidates = allCanonEntities.map((e) => `- id=${e.id} [${e.type}] ${e.name}${e.aliases?.length ? ` (${e.aliases.join(', ')})` : ''} — ${truncateText(e.summary ?? '', 160)}`);
        addItem(cs, { kind: 'entity_roster', id: 'candidates', text: candidates.join('\n') || '(none)', reason: 'mandatory' });
        taskInput.mentions = mentions;
        break;
      }
      case 'arc_recap': {
        const summaries: string[] = extra.summaries ?? [];
        const s = addSlot('summaries', 90, true);
        addItem(s, { kind: 'summaries', id: 'summaries', text: summaries.join('\n\n') || '(no summaries)', reason: 'mandatory' });
        taskInput.summaries = summaries;
        break;
      }
      case 'image_brief': {
        const s = addSlot('world_profile', 90, true);
        addItem(s, { kind: 'image_inputs', id: 'image_inputs', text: String(extra.text ?? ''), reason: 'mandatory' });
        taskInput.kind = extra.kind ?? 'scene';
        Object.assign(taskInput, extra.taskInput ?? {});
        break;
      }
      default:
        break;
    }

    // ================= Budget allocation =================
    const allocation = allocateBudget(slots as unknown as BudgetSlotInput[], usable);
    if (allocation.overBudget) {
      throw new AppError('context_overflow', 'Mandatory context (instructions, style, plan or selected text) exceeds the model context window. Shorten the selection or choose a larger-context model.', {
        details: { usable, mandatoryTokens: allocation.totalTokens, contextWindow: capability.contextWindow, outputReserve, task },
      });
    }
    const manifestSlots = allocation.slots.map((r) => {
      const items = r.items.map((it: any) => manifestItem(it, it.tokens));
      const dropped = [...r.dropped.map((d: any) => manifestDropped(d, d.band === 'low'))];
      return {
        slot: r.slot,
        priority: r.priority,
        included: r.included,
        tokens: r.tokens,
        items,
        ...(dropped.length ? { dropped } : {}),
        truncated: r.truncated || dropped.length > 0,
        ...(r.notes.length ? { notes: r.notes } : {}),
      };
    });
    const manifest: ContextManifest = ContextManifestSchema.parse({
      version: 1,
      task,
      branchId: opts.branchId,
      chapterId: opts.chapterId ?? null,
      cutoff,
      model: { provider: capability.provider, model: capability.model, contextWindow: capability.contextWindow, outputReserve, source: capability.source },
      budget: { contextWindow: capability.contextWindow, outputReserve, usable, estimatedUsed: allocation.totalTokens, safetyMargin: 256, estimator: 'chars/4' },
      slots: manifestSlots,
      pinsApplied: extra.pinsApplied ?? [],
      fallbacks: extra.retrievalFallbacks ?? [],
      notes,
    });

    const sections: PromptSection[] = [];
    for (const r of allocation.slots) {
      if (r.slot === 'system') continue;
      const tag = SLOT_TAGS[r.slot] ?? r.slot;
      const text = r.items.map((it: any) => it.text).filter(Boolean).join('\n\n');
      if (text) sections.push({ tag, text });
    }
    const messages = buildMessages(task, sections, { ...promptData, ...(extra.promptData ?? {}) });
    const inputHash = sha256Hex(canonicalHash({ task, messages }));
    return {
      task,
      profile,
      capability,
      cutoff,
      usable,
      outputReserve,
      manifest,
      messages,
      sections,
      promptData,
      taskInput,
      inputHash,
      notes,
      overflow: allocation.overBudget,
      extraUsage,
      outlineHint,
      targetWords,
      effectiveTargetWords,
      draftBudgetNote,
    };
  }
}

function manifestItem(it: BuiltItem, tokens: number) {
  const { text, ...rest } = it;
  return {
    ...rest,
    tokens,
    snippet: text.replace(/\s+/g, ' ').slice(0, 180),
  };
}

function manifestDropped(d: any, isLow: boolean) {
  if (isLow) {
    return { kind: d.kind, id: d.id, score: d.score, band: d.band, reason: d.reason, signals: d.signals };
  }
  return { ...d };
}

function mergeUsage(a: Usage, b: Usage): Usage {
  const out: Usage = { ...a };
  for (const k of ['promptTokens', 'completionTokens', 'totalTokens', 'costUsd'] as const) {
    if (b[k] !== undefined) out[k] = (Number(out[k] ?? 0) || 0) + Number(b[k]);
  }
  return out;
}

