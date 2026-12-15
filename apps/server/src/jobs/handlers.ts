import {
  AppError,
  ArcOutlineInputSchema,
  BeatsOutputSchema,
  CanonExtractionSchema,
  EntityLinkingOutputSchema,
  IdeasOutputSchema,
  ImageBriefSchema,
  WorldAssistResultSchema,
  WorldDraftSchema,
  nowMs,
  uuidv7,
  type TextTask,
} from '@bookwriter/shared';
import type { z } from 'zod';
import {
  deriveDocFields,
  diffDocsSummary,
  diffReplacementSummary,
  docToPlainText,
  extractStringField,
  diffStreamedItems,
  countWords,
  markdownToDoc,
  applyEditProposalDoc,
  estimateTokens,
  normalizeAliases,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { BuiltContext } from '../services/context';
import type { JobContext, JobHandler } from './types';
import { assertBranchOwned, headPosition, parseJson, nowPosition } from '../services/util';
import { ensureRevisionChunks } from '../services/chunks';

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('cancelled', 'Cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AppError('cancelled', 'Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface StreamStructuredOpts<T> {
  jc: JobContext;
  built: BuiltContext;
  zod: z.ZodType<T>;
  task: TextTask;
  itemKeys?: string[];
  replyKey?: string;
  itemKindByKey?: Record<string, string>;
  maxOutputTokens?: number;
  onRepairReset?: () => void;
}

async function streamStructured<T>(opts: StreamStructuredOpts<T>) {
  const { jc, built, zod, task, itemKeys = [], replyKey, itemKindByKey = {}, onRepairReset } = opts;
  jc.setManifest(built.manifest, built.inputHash);
  jc.updateRun({
    model: built.profile.model,
    provider: built.profile.provider,
    contextManifest: built.manifest as any,
    inputHash: built.inputHash,
    params: { ...built.profile.params, maxOutputTokens: built.outputReserve, contextWindow: built.capability.contextWindow },
  });
  jc.phase('calling_model', 'Calling model…');
  let counts: Record<string, number> = {};
  let replyLen = 0;
  let itemCounter = 0;
  let streamed = false;
  const app = jc.app as AppContext;
  const res = await app.gateway.generateStructured<T>({
    task,
    messages: built.messages,
    zod,
    signal: jc.signal,
    taskInput: built.taskInput,
    profile: {
      provider: built.profile.provider,
      model: built.profile.model,
      fallbackProvider: built.profile.fallbackProvider,
      fallbackModel: built.profile.fallbackModel,
      params: built.profile.params,
      contextWindowOverride: built.profile.contextWindowOverride,
    },
    maxOutputTokens: opts.maxOutputTokens ?? built.outputReserve,
    onAttempt: async (info: { kind: string }) => {
      if (info.kind === 'repair') {
        jc.phase('repairing', 'Model output was invalid; repairing…');
      }
    },
    onRepair: async (errors: string[]) => {
      counts = {};
      replyLen = 0;
      itemCounter = 0;
      onRepairReset?.();
      jc.phase('repairing', 'Fixing output format…');
      jc.emit('run.phase', { phase: 'repairing', label: 'Fixing output format…', detail: errors.slice(0, 3).join('; ') });
    },
    onRawDelta: async (_delta: string, full: string) => {
      if (!streamed) {
        streamed = true;
        jc.phase('streaming', 'Streaming response…');
      }
      jc.checkpoint(full);
      if (replyKey) {
        const sf = extractStringField(full, replyKey);
        if (sf.found && sf.value.length > replyLen) {
          const delta = sf.value.slice(replyLen);
          replyLen = sf.value.length;
          if (delta) jc.delta(delta, 'reply');
        }
      }
      if (itemKeys.length) {
        const res2 = diffStreamedItems(counts, full, itemKeys);
        counts = res2.counts;
        for (const it of res2.items) {
          itemCounter++;
          jc.item(it.globalIndex, it.value, itemKindByKey[it.key] ?? it.key);
        }
      }
    },
  });
  jc.updateRun({ model: res.model, provider: res.provider });
  jc.phase('validating', 'Validating result…');
  return res;
}

async function streamProse<T extends Record<string, any>>(opts: {
  jc: JobContext;
  built: BuiltContext;
  task: TextTask;
  maxOutputTokens?: number;
}) {
  const { jc, built, task } = opts;
  jc.setManifest(built.manifest, built.inputHash);
  jc.updateRun({
    model: built.profile.model,
    provider: built.profile.provider,
    contextManifest: built.manifest as any,
    inputHash: built.inputHash,
    params: { ...built.profile.params, maxOutputTokens: opts.maxOutputTokens ?? built.outputReserve, contextWindow: built.capability.contextWindow },
  });
  jc.phase('calling_model', 'Calling model…');
  let streamed = false;
  const app = jc.app as AppContext;
  const res = await app.gateway.generateProse({
    task,
    messages: built.messages,
    signal: jc.signal,
    taskInput: built.taskInput,
    profile: {
      provider: built.profile.provider,
      model: built.profile.model,
      fallbackProvider: built.profile.fallbackProvider,
      fallbackModel: built.profile.fallbackModel,
      params: built.profile.params,
      contextWindowOverride: built.profile.contextWindowOverride,
    },
    maxOutputTokens: opts.maxOutputTokens ?? built.outputReserve,
    onAttempt: async () => {},
    onDelta: async (delta: string, full: string) => {
      if (!streamed) {
        streamed = true;
        jc.phase('streaming', 'Streaming prose…');
      }
      jc.delta(delta, 'text');
      jc.checkpoint(full);
    },
  });
  jc.updateRun({ model: res.model, provider: res.provider });
  return res;
}

export function createHandlers(ctx: AppContext): Record<string, JobHandler> {
  const handlers: Record<string, JobHandler> = {};

  handlers.demo_stream = async (jc) => {
    const scenario = jc.job.payload.scenario ?? 'ok';
    const delayMs = Number(jc.job.payload.delayMs ?? 80);
    let text = '';
    jc.phase('starting', 'Starting demo stream…');
    const steps = 20;
    for (let i = 1; i <= steps; i++) {
      if (jc.signal.aborted) throw new AppError('cancelled', 'Cancelled');
      await abortableSleep(scenario === 'slow' ? Math.max(delayMs, 150) : delayMs, jc.signal);
      if (scenario === 'fail' && i === 5) throw new AppError('provider_error', 'Demo failure: simulated provider error', { retryable: true });
      if (scenario === 'invalid' && i === 5) throw new AppError('invalid_output', 'Demo failure: simulated invalid structured output');
      const chunk = `Token ${i} — streaming works! `;
      text += chunk;
      jc.delta(chunk, 'text');
      jc.item(i - 1, { index: i, text: `Item ${i} is ready` }, 'demo_item');
      jc.progress({ stage: 'streaming', label: `Streaming demo ${i}/${steps}`, current: i, total: steps, fraction: i / steps });
      jc.checkpoint(text);
      if (i === 3) jc.phase('streaming', 'Streaming demo output…');
    }
    return { result: { message: 'Demo stream complete', count: steps, scenario }, outputText: text };
  };

  handlers.world_seed = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, seedText, guidance } = jc.job.payload;
    const branch = assertBranchOwned(db, bookId, branchId);
    const profile = db.get<any>('SELECT * FROM world_profiles WHERE branch_id = ?', [branchId]);
    if (profile?.canon_status === 'canon') throw new AppError('conflict_stale', 'The world is already committed to canon. Further edits happen in canon mode.');
    const existingEntities = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM entities WHERE branch_id = ?", [branchId])?.c ?? 0;
    const existingSummary = String(profile?.summary ?? '').trim();
    if (existingEntities > 0 || existingSummary) {
      throw new AppError('conflict_stale', 'Staging already contains world content. Edit it, or start from an empty draft.');
    }
    const built = await ctx.services.contextBuilder.build({ task: 'world_seed', bookId, branchId, extraData: { seedText, guidance } });
    if (!jc.run.model) {
      jc.updateRun({ model: built.profile.model, provider: built.profile.provider });
    }
    const res = await streamStructured({ jc, built, zod: WorldDraftSchema, task: 'world_seed', itemKeys: ['entities', 'relations', 'hooks'], itemKindByKey: { entities: 'world_entity', relations: 'world_relation', hooks: 'world_hook' } });
    const draft = res.value;
    jc.phase('applying', 'Saving draft world…');
    const now = nowMs();
    const idByTemp = new Map<string, string>();
    const counts = db.tx(() => {
      db.run('UPDATE world_profiles SET summary = ?, genre = ?, tone = ?, seed_text = ?, seed_guidance_json = ?, updated_at = ? WHERE branch_id = ?', [
        draft.worldSummary,
        draft.genre || null,
        draft.tone || null,
        seedText ?? null,
        guidance ? JSON.stringify(guidance) : null,
        now,
        branchId,
      ]);
      let entities = 0;
      for (const e of draft.entities ?? []) {
        const id = uuidv7();
        idByTemp.set(e.tempId, id);
        db.run('INSERT INTO entities (branch_id, id, type, created_at) VALUES (?, ?, ?, ?)', [branchId, id, e.type, now]);
        db.run(
          `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, origin_run_id, created_at)
           VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, 'proposed', '[]', 'ai_world_seed', ?, ?)`,
          [branchId, uuidv7(), id, e.name.trim(), JSON.stringify(normalizeAliases(e.aliases)), e.summary ?? '', JSON.stringify(e.details ?? {}), jc.run.id, now],
        );
        entities++;
      }
      let relations = 0;
      for (const r of draft.relations ?? []) {
        const fromId = idByTemp.get(r.from);
        const toId = idByTemp.get(r.to);
        if (!fromId || !toId || fromId === toId) continue;
        db.run(
          `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, origin_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'proposed', 0, NULL, 'ai_world_seed', ?, ?, ?)`,
          [branchId, uuidv7(), fromId, toId, r.kind.slice(0, 64), r.description ?? '', jc.run.id, now, now],
        );
        relations++;
      }
      let threads = 0;
      for (const h of draft.hooks ?? []) {
        const tid = uuidv7();
        db.run("INSERT INTO threads (branch_id, id, canon_status, introduced_pos, created_at) VALUES (?, ?, 'proposed', 0, ?)", [branchId, tid, now]);
        db.run(
          `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, origin_run_id, created_at)
           VALUES (?, ?, ?, 1, 0, ?, ?, 'open', 'ai_world_seed', ?, ?)`,
          [branchId, uuidv7(), tid, h.title.trim(), h.description ?? '', jc.run.id, now],
        );
        threads++;
      }
      return { entities, relations, threads };
    });
    return {
      result: { ...counts, worldSummary: draft.worldSummary, genre: draft.genre, tone: draft.tone },
      outputJson: draft,
      usage: res.usage,
      validation: res.validation,
    };
  };

  handlers.world_assist = async (jc) => {
    const db = ctx.db;
    const payload = jc.job.payload;
    const { bookId, branchId } = payload;
    assertBranchOwned(db, bookId, branchId);
    const action = payload.action === 'regenerate' ? 'regenerate' : 'assist';
    const world = ctx.services.world.getWorld(bookId, branchId);
    const mode: 'draft' | 'canon' = world.mode === 'canon' ? 'canon' : 'draft';
    let threadId: string | null = payload.threadId ?? null;
    let history: Array<{ role: string; content: string }> = [];
    let instruction = String(payload.message ?? '');
    let userMessageId: string | null = null;
    if (action === 'regenerate') {
      const field = payload.field ? String(payload.field) : '';
      instruction = `${payload.instruction || 'Regenerate this entry with fresh, compelling detail.'}${field ? ` (field: ${field})` : ''}`;
    } else {
      if (threadId) {
        const t = ctx.services.chapters.verifyThread(threadId, bookId);
        if (t.scope !== 'world_assist' || t.branch_id !== branchId) throw new AppError('not_found', 'World assist thread not found');
        const existing = db.all<any>('SELECT role, content FROM chat_messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 6', [threadId]).reverse();
        history = existing.map((m) => ({ role: m.role, content: m.content }));
      } else {
        const created = ctx.services.chapters.createThread(bookId, branchId, { scope: 'world_assist', title: (instruction || 'World assist').slice(0, 60) });
        threadId = created.thread.id;
      }
      const msg = ctx.services.chapters.addMessage(threadId!, 'user', instruction, { runId: jc.run.id });
      userMessageId = msg.id;
    }
    const built = await ctx.services.contextBuilder.build({
      task: 'world_assist',
      bookId,
      branchId,
      instruction,
      extraData: {
        mode,
        history,
        action: action === 'regenerate' ? 'regenerate' : null,
        entityId: payload.entityId ?? payload.selectedEntityId ?? null,
        field: payload.field ?? payload.selectedField ?? null,
      },
    });
    const res = await streamStructured({
      jc,
      built,
      zod: WorldAssistResultSchema,
      task: 'world_assist',
      itemKeys: ['changes'],
      itemKindByKey: { changes: 'change_preview' },
      replyKey: 'reply',
    });
    const processed = ctx.services.world.processWorldAssistChanges(bookId, branchId, mode, res.value.changes ?? [], {
      runId: jc.run.id,
      threadId,
      reply: res.value.reply ?? '',
    });
    let assistantMessageId: string | null = null;
    if (action === 'assist' && threadId) {
      let content = res.value.reply || 'No changes proposed.';
      if (processed.notes.length) content += `\n\n${processed.notes.join(' ')}`;
      if (processed.dropped.length) content += `\n\n(${processed.dropped.length} suggestion(s) dropped as invalid or locked.)`;
      const msg = ctx.services.chapters.addMessage(threadId, 'assistant', content, { runId: jc.run.id, changeSetId: processed.changeSetId });
      assistantMessageId = msg.id;
      if (userMessageId) db.run('UPDATE chat_messages SET run_id = ? WHERE id = ?', [jc.run.id, userMessageId]);
    } else if (action === 'regenerate' && processed.notes.length) {
      ctx.logger.info('Regenerate notes', { notes: processed.notes });
    }
    return {
      result: {
        changeSetId: processed.changeSetId,
        reply: res.value.reply ?? '',
        threadId,
        messageId: assistantMessageId,
        dropped: processed.dropped.length,
        notes: processed.notes,
        mode,
        action,
      },
      outputJson: res.value,
      usage: res.usage,
      validation: res.validation,
    };
  };

  handlers.book_premise = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, steerNote } = jc.job.payload;
    assertBranchOwned(db, bookId, branchId);
    const profile = db.get<any>('SELECT * FROM world_profiles WHERE branch_id = ?', [branchId]);
    const canonCount = db.get<{ c: number }>("SELECT COUNT(DISTINCT entity_id) AS c FROM entity_versions WHERE branch_id = ? AND status = 'canon'", [branchId])?.c ?? 0;
    if (!profile || profile.canon_status !== 'canon' || (canonCount === 0 && !String(profile.summary ?? '').trim())) {
      throw new AppError('validation_failed', 'Commit your world to canon (with a summary or at least one entity) before generating book premise ideas.');
    }
    const built = await ctx.services.contextBuilder.build({ task: 'book_premise', bookId, branchId, extraData: { steerNote } });
    if (steerNote) built.messages[built.messages.length - 1].content += `\n\nAuthor steer note: ${steerNote}`;
    const res = await streamStructured({ jc, built, zod: IdeasOutputSchema, task: 'book_premise', itemKeys: ['ideas'], itemKindByKey: { ideas: 'idea' } });
    const texts = res.value.ideas.map((i) => i.text.trim()).filter(Boolean);
    const saved: any[] = ctx.services.planning.saveIdeaCandidates(bookId, branchId, 'book_premise', null, texts, jc.run.id);
    return { result: { candidates: saved.map((i: any) => ({ id: i.id, text: i.text })), count: saved.length }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.ending_ideas = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, steerNote } = jc.job.payload;
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    assertBranchOwned(db, bookId, branchId);
    if (book?.planning_mode !== 'outlined') throw new AppError('validation_failed', 'Ending ideas are only available in outlined planning mode.');
    const built = await ctx.services.contextBuilder.build({ task: 'ending_ideas', bookId, branchId, extraData: { steerNote } });
    if (steerNote) built.messages[built.messages.length - 1].content += `\n\nAuthor steer note: ${steerNote}`;
    const res = await streamStructured({ jc, built, zod: IdeasOutputSchema, task: 'ending_ideas', itemKeys: ['ideas'], itemKindByKey: { ideas: 'ending' } });
    const texts = res.value.ideas.map((i) => i.text.trim()).filter(Boolean);
    const saved: any[] = ctx.services.planning.saveEndingCandidates(bookId, branchId, texts, jc.run.id);
    return { result: { candidates: saved.map((o: any) => ({ id: o.id, text: o.contentMd })), count: saved.length }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.arc_outline = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, endingId, steerNote } = jc.job.payload;
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    assertBranchOwned(db, bookId, branchId);
    if (book?.planning_mode !== 'outlined') throw new AppError('validation_failed', 'Arc outlines are only available in outlined planning mode.');
    let endingText = '';
    if (endingId) {
      const row = db.get<any>("SELECT * FROM outlines WHERE id = ? AND branch_id = ? AND kind = 'ending' AND status != 'rejected'", [endingId, branchId]);
      if (!row) throw new AppError('not_found', 'Ending not found');
      endingText = row.content_md;
    } else {
      const active = db.get<any>("SELECT * FROM outlines WHERE branch_id = ? AND kind = 'ending' AND status = 'active' LIMIT 1", [branchId]);
      endingText = active?.content_md ?? '';
    }
    if (!endingText.trim()) throw new AppError('validation_failed', 'Select or write an ending before generating an arc outline.');
    const built = await ctx.services.contextBuilder.build({ task: 'arc_outline', bookId, branchId, extraData: { endingText, steerNote } });
    if (steerNote) built.messages[built.messages.length - 1].content += `\n\nAuthor steer note: ${steerNote}`;
    const res = await streamStructured({ jc, built, zod: ArcOutlineInputSchema, task: 'arc_outline', itemKeys: ['milestones'], itemKindByKey: { milestones: 'milestone' } });
    const outline = ctx.services.planning.saveArcCandidate(bookId, branchId, res.value, jc.run.id);
    return { result: { outlineId: outline.id, outline }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.chapter_premise = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, steerNote, parentChapterId } = jc.job.payload;
    assertBranchOwned(db, bookId, branchId);
    const head = headPosition(db, branchId);
    const parent = head >= 1 ? db.get<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index = ?', [branchId, head]) : null;
    if (parentChapterId) {
      if (!parent || parent.id !== parentChapterId) {
        throw new AppError('conflict_stale', 'New chapters are appended at the branch head. Fork the branch to write an alternate continuation from an earlier chapter.', { details: { headChapterId: parent?.id ?? null } });
      }
    }
    const cutoff = parent ? parent.order_index : 0;
    const built = await ctx.services.contextBuilder.build({ task: 'chapter_premise', bookId, branchId, cutoff, steerNote: steerNote ?? '', extraData: { steerNote: steerNote ?? '' } });
    const res = await streamStructured({ jc, built, zod: IdeasOutputSchema, task: 'chapter_premise', itemKeys: ['ideas'], itemKindByKey: { ideas: 'idea' } });
    const texts = res.value.ideas.map((i) => i.text.trim()).filter(Boolean);
    if (!texts.length) throw new AppError('invalid_output', 'No chapter premise ideas were returned.');
    const saved: any[] = ctx.services.planning.saveIdeaCandidates(bookId, branchId, 'chapter_premise', parent?.id ?? null, texts, jc.run.id);
    return { result: { candidates: saved.map((i: any) => ({ id: i.id, text: i.text, parentChapterId: i.parentChapterId })), parentChapterId: parent?.id ?? null, count: saved.length }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.chapter_beats = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, chapterId, steerNote } = jc.job.payload;
    ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const built = await ctx.services.contextBuilder.build({ task: 'chapter_beats', bookId, branchId, chapterId, extraData: { steerNote: steerNote ?? '' } });
    const res = await streamStructured({ jc, built, zod: BeatsOutputSchema, task: 'chapter_beats', itemKeys: ['beats'], itemKindByKey: { beats: 'beat' } });
    const candidate = ctx.services.chapters.saveBeatCandidates(chapterId, res.value.beats, jc.run.id);
    return { result: { beatCandidateId: candidate.id, beats: candidate.beats, chapterId }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.chapter_draft = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, chapterId, steerNote } = jc.job.payload;
    const { chapter } = ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const built = await ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId, steerNote: steerNote ?? '', extraData: { steerNote: steerNote ?? '' } });
    const res = await streamProse({ jc, built, task: 'chapter_draft', maxOutputTokens: built.outputReserve });
    const text = res.text.trim();
    if (!text) throw new AppError('invalid_output', 'The model returned an empty draft.', { details: { rawOutput: res.text } });
    const doc = markdownToDoc(text);
    const fields = deriveDocFields(doc);
    if (fields.wordCount === 0) throw new AppError('invalid_output', 'The draft contained no usable prose.', { details: { rawOutput: res.text } });
    const freshChapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    const activeId: string | null = freshChapter.active_revision_id ?? null;
    const baseRev = activeId ? db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [activeId]) : null;
    const baseDoc = baseRev ? parseJson(baseRev.doc_json, []) : null;
    const summary = diffDocsSummary(baseDoc ? baseDoc : null, doc);
    const target = built.effectiveTargetWords ?? 2500;
    const short = fields.wordCount < target * 0.5;
    const diffSummary = `${summary.text}${short ? ` (short draft: ${fields.wordCount} words vs target ${target})` : ''}`;
    jc.phase('applying', 'Creating draft proposal…');
    const proposal = ctx.services.chapters.createProposal({
      chapterId,
      baseRevisionId: activeId,
      kind: 'full_draft',
      instruction: steerNote ?? null,
      target: null,
      proposal: doc,
      diffSummary,
      originRunId: jc.run.id,
    });
    return {
      result: { proposalId: proposal.id, chapterId, wordCount: fields.wordCount, targetWords: target, short, diffSummary, blockCount: doc.length },
      outputText: text,
      usage: res.usage,
      validation: { ok: true, attempts: res.attempts },
    };
  };

  handlers.chapter_chat_edit = async (jc) => {
    const db = ctx.db;
    const { threadId, messageId, chapterId, bookId, branchId, baseRevisionId, kind, target, instruction } = jc.job.payload;
    const thread = ctx.services.chapters.verifyThread(threadId, bookId);
    const { chapter } = ctx.services.chapters.verifyChapter(chapterId, bookId, branchId);
    const failStale = (reason: 'before_start' | 'during') => {
      const text = reason === 'before_start'
        ? 'The chapter changed before I could start, so this suggestion was not created. Send the request again to retry.'
        : 'The chapter changed while I was editing, so I discarded this suggestion. Send it again to retry.';
      const msg = ctx.services.chapters.addMessage(threadId, 'assistant', text, { runId: jc.run.id });
      ctx.logger.info('Chat edit stale', { threadId, chapterId, reason, messageId });
      return msg;
    };
    if ((chapter.active_revision_id ?? null) !== (baseRevisionId ?? null)) {
      failStale('before_start');
      return { error: new AppError('conflict_stale', 'The chapter revision changed before the edit started.') as any };
    }
    const built = await ctx.services.contextBuilder.build({
      task: 'chapter_chat_edit',
      bookId,
      branchId,
      chapterId,
      signal: jc.signal,
      instruction,
      extraData: { scope: target, instruction },
    });
    const res = await streamProse({ jc, built, task: 'chapter_chat_edit', maxOutputTokens: built.outputReserve });
    const text = res.text.trim();
    if (!text) throw new AppError('invalid_output', 'The model returned an empty edit.', { details: { rawOutput: res.text } });
    const fresh = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if ((fresh.active_revision_id ?? null) !== (baseRevisionId ?? null)) {
      failStale('during');
      return { error: new AppError('conflict_stale', 'The chapter revision changed during the edit.') as any };
    }
    const baseRev = baseRevisionId ? db.get<any>('SELECT doc_json, plain_text FROM content_revisions WHERE id = ?', [baseRevisionId]) : null;
    const baseDoc = baseRev ? parseJson(baseRev.doc_json, []) : [];
    const replacementBlocks = markdownToDoc(text);
    const replacementText = docToPlainText(replacementBlocks);
    const replacementWords = countWords(replacementText);
    let proposalBlocks = replacementBlocks;
    let diffSummary = '';
    if (kind === 'replace_selection') {
      const blockIds: string[] = target.blockIds ?? [];
      const targetTexts = blockIds
        .map((id) => baseDoc.find((b: any) => b.id === id))
        .filter(Boolean)
        .map((b: any) => docToPlainText([b]));
      const targetWords = countWords(targetTexts.join('\n'));
      diffSummary = diffReplacementSummary(targetWords, replacementWords, blockIds.length);
    } else if (kind === 'rewrite_chapter') {
      const base = baseDoc.length ? baseDoc : null;
      const diff = diffDocsSummary(base, replacementBlocks);
      diffSummary = diff.text;
    } else {
      diffSummary = `Inserts ${replacementBlocks.length} block${replacementBlocks.length === 1 ? '' : 's'} (${replacementWords} word${replacementWords === 1 ? '' : 's'})`;
    }
    let resultDoc;
    try {
      resultDoc = applyEditProposalDoc(baseDoc, kind, target, proposalBlocks);
    } catch (e) {
      throw new AppError('invalid_output', `The edit could not be applied: ${e instanceof Error ? e.message : String(e)}`);
    }
    const resultFields = deriveDocFields(resultDoc);
    if (resultFields.wordCount === 0 && kind === 'rewrite_chapter') throw new AppError('invalid_output', 'The edit produced an empty chapter.');
    jc.phase('applying', 'Creating edit proposal…');
    const proposal = ctx.services.chapters.createProposal({
      chapterId,
      threadId,
      baseRevisionId: baseRevisionId ?? null,
      kind,
      instruction,
      target,
      proposal: proposalBlocks,
      diffSummary,
      originRunId: jc.run.id,
    });
    const msg = ctx.services.chapters.addMessage(threadId, 'assistant', text, { runId: jc.run.id, editProposalId: proposal.id });
    db.run('UPDATE chat_messages SET run_id = ? WHERE id = ?', [jc.run.id, messageId]);
    return {
      result: { proposalId: proposal.id, messageId: msg.id, threadId, kind, diffSummary, wordCount: replacementWords },
      outputText: text,
      usage: res.usage,
      validation: { ok: true, attempts: res.attempts },
    };
  };

  handlers.chapter_summary = async (jc) => ctx.services.memory.handleChapterSummary(jc);
  handlers.canon_extraction = async (jc) => ctx.services.memory.handleCanonExtraction(jc);

  handlers.entity_linking = async (jc) => {
    const db = ctx.db;
    const { bookId, branchId, chapterId } = jc.job.payload;
    assertBranchOwned(db, bookId, branchId);
    const chapter = chapterId ? db.get<any>('SELECT * FROM chapters WHERE id = ? AND branch_id = ?', [chapterId, branchId]) : null;
    if (!chapter?.active_revision_id) return { result: { updated: 0, resolutions: [] } };
    const activeRevisionId: string = chapter.active_revision_id;
    const cutoff = Math.max(0, chapter.order_index - 1);
    // Always derive mentions server-side from this chapter's pending mention_links (never trust a
    // client-supplied mention list, which could reference another branch's rows).
    const rows = db.all<any>("SELECT * FROM mention_links WHERE chapter_id = ? AND branch_id = ? AND revision_id = ? AND status = 'pending'", [chapter.id, branchId, activeRevisionId]);
    const rev = db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [activeRevisionId]);
    const doc = parseJson<any[]>(rev?.doc_json, []);
    const entities = ctx.services.world.canonEntitiesAt(branchId, cutoff);
    const mentions = rows.map((r) => {
      const block = doc.find((b) => b.id === r.block_id);
      const blockText = (block?.content ?? []).map((c: any) => (c.type === 'text' ? c.text : '')).join('');
      const context = blockText.slice(Math.max(0, r.start_offset - 100), r.end_offset + 100);
      return {
        id: r.id,
        text: r.mention_text,
        context,
        candidates: entities
          .filter((e: any) => [e.name, ...(e.aliases ?? [])].some((n: string) => n.length >= 3 && (context.toLowerCase().includes(n.toLowerCase()) || e.summary.toLowerCase().includes(r.mention_text.toLowerCase()))))
          .slice(0, 8)
          .map((e: any) => ({ id: e.id, name: e.name, summary: e.summary })),
      };
    });
    if (!mentions.length) return { result: { updated: 0, resolutions: [] } };
    const built = await ctx.services.contextBuilder.build({ task: 'entity_linking', bookId, branchId, chapterId: chapter.id, cutoff, signal: jc.signal, extraData: { mentions } });
    const res = await streamStructured({ jc, built, zod: EntityLinkingOutputSchema, task: 'entity_linking' });
    let updated = 0;
    const resolutions = res.value.resolutions ?? [];
    for (const r of resolutions) {
      const m = mentions.find((x) => x.id === r.mentionId);
      if (!m) continue;
      if (r.entityId && !m.candidates.some((c: any) => c.id === r.entityId)) continue;
      const row = db.get<any>('SELECT * FROM mention_links WHERE id = ? AND chapter_id = ? AND branch_id = ? AND revision_id = ?', [r.mentionId, chapter.id, branchId, activeRevisionId]);
      if (!row || ['confirmed', 'rejected'].includes(row.status)) continue;
      const conf = Math.max(0, Math.min(1, r.confidence));
      db.run("UPDATE mention_links SET entity_id = ?, confidence = ?, status = 'pending' WHERE id = ? AND chapter_id = ? AND branch_id = ?", [r.entityId ?? null, conf, r.mentionId, chapter.id, branchId]);
      updated++;
    }
    return { result: { updated, resolutions }, outputJson: res.value, usage: res.usage, validation: res.validation };
  };

  handlers.arc_recap = async (jc) => ctx.services.recap.handleArcRecap(jc);
  handlers.image_brief = async (jc) => ctx.services.images.handleSceneBriefJob(jc);
  handlers.embed_book = async (jc) => ctx.services.embeddings.handleEmbedBook(jc);
  handlers.embed_owner = async (jc) => ctx.services.embeddings.handleEmbedBook(jc);
  handlers.image_cover = async (jc) => ctx.services.covers.handleImageCoverJob(jc);
  handlers.image_scene = async (jc) => ctx.services.images.handleSceneImageJob(jc);
  handlers.image_compose = async (jc) => ctx.services.covers.handleImageComposeJob(jc);
  handlers.export_epub = async (jc) => ctx.services.exports.handleExportJob(jc);
  handlers.export_pdf = async (jc) => ctx.services.exports.handleExportJob(jc);
  handlers.fork_branch_copy = async (jc) => ctx.services.branching.handleForkJob(jc);
  handlers.prune_maintenance = async (jc) => ctx.services.backups.handlePruneMaintenance(jc);
  handlers.rebuild_derived = async (jc) => ctx.services.backups.handleRebuildDerived(jc);

  return handlers;
}

export { streamStructured, streamProse, abortableSleep };
