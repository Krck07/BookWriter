import {
  AppError,
  BeatsSchema,
  DocSchema,
  nowMs,
  uuidv7,
  type Beat,
  type EditProposalKind,
  type EditProposalTarget,
  type RevisionCreatedBy,
  type ChapterRevisionKind,
  type ChapterStatus,
} from '@bookwriter/shared';
import {
  applyEditProposalDoc,
  deriveDocFields,
  diffDocsSummary,
  diffReplacementSummary,
  markdownToDoc,
  normalizeAliases,
  countWords,
  docToPlainText,
  validateAndParseDoc,
  docToMarkdown,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import { ensureRevisionChunks } from './chunks';
import { assertBranchOwned, parseJson } from './util';

export function mapRevision(row: any, includeDoc = true) {
  return {
    id: row.id,
    parentRevisionId: row.parent_revision_id ?? null,
    ...(includeDoc ? { docJson: parseJson(row.doc_json, []) } : {}),
    markdown: row.markdown,
    plainText: row.plain_text,
    wordCount: row.word_count,
    contentHash: row.content_hash,
    createdBy: row.created_by,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
  };
}

export function mapProposal(row: any) {
  return {
    id: row.id,
    chapterId: row.chapter_id,
    threadId: row.thread_id ?? null,
    baseRevisionId: row.base_revision_id ?? null,
    kind: row.kind as EditProposalKind,
    instruction: row.instruction ?? null,
    target: parseJson<EditProposalTarget | null>(row.target_json, null),
    proposal: parseJson<any[]>(row.proposal_json, []),
    diffSummary: row.diff_summary ?? null,
    status: row.status,
    originRunId: row.origin_run_id ?? null,
    acceptedRevisionId: row.accepted_revision_id ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
  };
}

export function mapChapterRow(row: any) {
  return {
    id: row.id,
    branchId: row.branch_id,
    orderIndex: row.order_index,
    title: row.title ?? '',
    premise: row.premise ?? '',
    premiseIdeaId: row.premise_idea_id ?? null,
    beats: BeatsSchema.parse(parseJson(row.beats_json, [])),
    status: row.status as ChapterStatus,
    activeRevisionId: row.active_revision_id ?? null,
    forkSourceChapterId: row.fork_source_chapter_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finalizedAt: row.finalized_at ?? null,
  };
}

export class ChapterService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  verifyChapter(chapterId: string, bookId?: string, branchId?: string): { chapter: any; branch: any } {
    const db = this.db();
    const chapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapterId]);
    if (!chapter) throw new AppError('not_found', 'Chapter not found');
    if (branchId && chapter.branch_id !== branchId) throw new AppError('not_found', 'Chapter not found');
    const branch = db.get<any>('SELECT * FROM branches WHERE id = ?', [chapter.branch_id]);
    if (!branch) throw new AppError('not_found', 'Chapter not found');
    if (bookId && branch.book_id !== bookId) throw new AppError('not_found', 'Chapter not found');
    return { chapter, branch };
  }

  // ---------- Chapters ----------

  createChapter(bookId: string, branchId: string, input: { ideaId?: string; text?: string; title?: string }) {
    assertBranchOwned(this.db(), bookId, branchId);
    const db = this.db();
    const branch = db.get<any>('SELECT * FROM branches WHERE id = ?', [branchId]);
    const head = db.get<{ h: number | null }>('SELECT MAX(order_index) AS h FROM chapters WHERE branch_id = ?', [branchId])?.h ?? 0;
    const nextOrder = head + 1;
    const existing = db.get<any>('SELECT id, order_index FROM chapters WHERE branch_id = ? AND order_index = ?', [branchId, nextOrder]);
    if (existing) throw new AppError('conflict_stale', 'The next chapter already exists. Plan from the branch head.', { details: { chapterId: existing.id, headOrderIndex: head } });
    const now = nowMs();
    const chapterId = uuidv7();
    let premise = '';
    let premiseIdeaId: string | null = null;
    db.tx(() => {
      if (input.ideaId) {
        const idea = db.get<any>('SELECT * FROM ideas WHERE id = ? AND book_id = ? AND branch_id = ?', [input.ideaId, bookId, branchId]);
        if (!idea) throw new AppError('not_found', 'Idea not found');
        if (idea.kind !== 'chapter_premise') throw new AppError('validation_failed', 'Only chapter premise ideas can create a chapter');
        if (idea.parent_chapter_id && idea.parent_chapter_id !== db.get<any>('SELECT id FROM chapters WHERE branch_id = ? AND order_index = ?', [branchId, Math.max(0, nextOrder - 1)])?.id) {
          throw new AppError('conflict_stale', 'This idea was generated for a different branch head. Generate fresh ideas.', { details: { ideaId: idea.id } });
        }
        premise = (input.text !== undefined ? input.text : idea.text).trim();
        if (!premise) throw new AppError('validation_failed', 'Chapter premise cannot be empty');
        if (input.text !== undefined && input.text.trim() !== idea.text) {
          db.run('UPDATE ideas SET text = ?, updated_at = ? WHERE id = ?', [premise, now, idea.id]);
        }
        db.run(
          "UPDATE ideas SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = 'chapter_premise' AND COALESCE(parent_chapter_id, '') = ? AND status = 'selected' AND id != ?",
          [now, branchId, idea.parent_chapter_id ?? '', idea.id],
        );
        db.run("UPDATE ideas SET status = 'selected', updated_at = ? WHERE id = ?", [now, idea.id]);
        premiseIdeaId = idea.id;
      } else {
        const text = (input.text ?? '').trim();
        if (!text) throw new AppError('validation_failed', 'Provide an ideaId or a custom chapter premise text');
        premise = text;
        const ideaId = uuidv7();
        const parent = nextOrder > 1 ? db.get<any>('SELECT id FROM chapters WHERE branch_id = ? AND order_index = ?', [branchId, nextOrder - 1]) : null;
        db.run(
          "UPDATE ideas SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = 'chapter_premise' AND COALESCE(parent_chapter_id, '') = ? AND status = 'selected'",
          [now, branchId, parent?.id ?? ''],
        );
        db.run(
          `INSERT INTO ideas (id, book_id, branch_id, kind, parent_chapter_id, text, status, origin, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, 'chapter_premise', ?, ?, 'selected', 'user', 0, ?, ?)`,
          [ideaId, bookId, branchId, parent?.id ?? null, text, now, now],
        );
        premiseIdeaId = ideaId;
      }
      db.run(
        `INSERT INTO chapters (id, branch_id, order_index, title, premise, premise_idea_id, beats_json, status, active_revision_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '[]', 'planned', NULL, ?, ?)`,
        [chapterId, branchId, nextOrder, (input.title ?? '').trim(), premise, premiseIdeaId, now, now],
      );
    });
    return this.getChapter(chapterId, bookId);
  }

  listChapters(bookId: string, branchId: string) {
    assertBranchOwned(this.db(), bookId, branchId);
    const db = this.db();
    const rows = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? ORDER BY order_index ASC', [branchId]);
    return rows.map((row) => this.enrichChapterRow(row));
  }

  private enrichChapterRow(row: any) {
    const db = this.db();
    const rev = row.active_revision_id ? db.get<any>('SELECT word_count, content_hash FROM content_revisions WHERE id = ?', [row.active_revision_id]) : null;
    const pendingProposals = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM edit_proposals WHERE chapter_id = ? AND status = 'pending'", [row.id])?.c ?? 0;
    const mem = row.active_revision_id ? this.ctx.services.memory.getMemoryForRevision(row.active_revision_id) : null;
    const pendingChanges = db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM change_sets cs WHERE cs.chapter_id = ? AND cs.scope = 'chapter_canon' AND (
         cs.status IN ('pending','conflict') OR (cs.status = 'partially_accepted' AND EXISTS (SELECT 1 FROM changes c WHERE c.change_set_id = cs.id AND c.status = 'pending'))
       )`,
      [row.id],
    )?.c ?? 0;
    const pendingMentions = row.active_revision_id
      ? db.get<{ c: number }>("SELECT COUNT(*) AS c FROM mention_links WHERE chapter_id = ? AND revision_id = ? AND status = 'pending'", [row.id, row.active_revision_id])?.c ?? 0
      : 0;
    const inFlight = db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM jobs WHERE json_extract(payload_json, '$.chapterId') = ? AND kind IN ('chapter_summary','canon_extraction') AND status IN ('queued','running')",
      [row.id],
    )?.c ?? 0;
    let memoryState = 'none';
    if (row.active_revision_id) {
      if (inFlight > 0) memoryState = 'pending';
      else if (!mem) memoryState = 'missing';
      else if (pendingChanges > 0 || pendingMentions > 0) memoryState = 'needs_review';
      else memoryState = 'current';
    }
    return {
      ...mapChapterRow(row),
      wordCount: rev?.word_count ?? 0,
      hasContent: Boolean(row.active_revision_id),
      pendingProposals,
      memory: {
        state: memoryState,
        hasMemory: Boolean(mem),
        pendingChangeSets: pendingChanges,
        pendingMentions,
        inFlightJobs: inFlight,
      },
    };
  }

  getChapter(chapterId: string, bookId?: string) {
    const { chapter } = this.verifyChapter(chapterId, bookId);
    const db = this.db();
    const base = this.enrichChapterRow(chapter);
    const activeRow = chapter.active_revision_id ? db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [chapter.active_revision_id]) : null;
    const pendingRows = db.all<any>("SELECT * FROM edit_proposals WHERE chapter_id = ? AND status = 'pending' ORDER BY created_at DESC", [chapterId]);
    const pendingProposals = pendingRows.map((r) => {
      const p = mapProposal(r);
      return { ...p, stale: p.baseRevisionId !== (chapter.active_revision_id ?? null) };
    });
    return {
      ...base,
      activeRevision: activeRow ? mapRevision(activeRow, true) : null,
      pendingProposals,
    };
  }

  updateChapter(chapterId: string, patch: { title?: string; premise?: string; beats?: Beat[]; status?: ChapterStatus }) {
    const { chapter } = this.verifyChapter(chapterId);
    const db = this.db();
    const now = nowMs();
    const updates: string[] = [];
    const params: any[] = [];
    if (patch.title !== undefined) {
      updates.push('title = ?');
      params.push(patch.title.trim());
    }
    if (patch.premise !== undefined) {
      const p = patch.premise.trim();
      if (!p) throw new AppError('validation_failed', 'Chapter premise cannot be empty');
      updates.push('premise = ?');
      params.push(p);
    }
    if (patch.beats !== undefined) {
      if (!Array.isArray(patch.beats)) throw new AppError('validation_failed', 'Beats must be an array');
      if (patch.beats.length > 12) throw new AppError('validation_failed', 'A chapter can have at most 12 beats');
      const seen = new Set<string>();
      const beats = patch.beats.map((b, i) => {
        const id = (b.id ?? '').trim() || uuidv7();
        if (seen.has(id)) throw new AppError('validation_failed', `Duplicate beat id: ${id}`);
        seen.add(id);
        const text = (b.text ?? '').trim();
        if (!text) throw new AppError('validation_failed', 'Beat text cannot be empty');
        return { id, text };
      });
      updates.push('beats_json = ?');
      params.push(JSON.stringify(beats));
    }
    if (patch.status !== undefined) {
      if (patch.status === 'planned' && chapter.active_revision_id) {
        throw new AppError('validation_failed', 'A chapter with content cannot return to planned status');
      }
      if (patch.status === 'final' && !chapter.active_revision_id) {
        throw new AppError('validation_failed', 'Only chapters with content can be marked final');
      }
      updates.push('status = ?');
      params.push(patch.status);
      if (patch.status === 'final') {
        updates.push('finalized_at = ?');
        params.push(now);
      } else {
        updates.push('finalized_at = NULL');
      }
    }
    if (!updates.length) return this.getChapter(chapterId);
    updates.push('updated_at = ?');
    params.push(now, chapterId);
    db.run(`UPDATE chapters SET ${updates.join(', ')} WHERE id = ?`, params);
    return this.getChapter(chapterId);
  }

  // ---------- Revisions ----------

  private insertRevisionInTx(
    chapter: any,
    docInput: unknown,
    opts: {
      createdBy: RevisionCreatedBy;
      kind: ChapterRevisionKind;
      parentRevisionId: string | null;
      originRunId?: string | null;
      label?: string | null;
    },
  ) {
    const db = this.db();
    let doc;
    try {
      doc = validateAndParseDoc(docInput);
    } catch (e) {
      throw new AppError('validation_failed', 'Invalid document JSON', { details: e instanceof Error ? e.message : String(e) });
    }
    const derived = deriveDocFields(doc);
    const now = nowMs();
    const revisionId = uuidv7();
    db.run(
      `INSERT INTO content_revisions (id, parent_revision_id, doc_json, markdown, plain_text, word_count, content_hash, created_by, origin_run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [revisionId, opts.parentRevisionId, JSON.stringify(doc), derived.markdown, derived.plainText, derived.wordCount, derived.contentHash, opts.createdBy, opts.originRunId ?? null, now],
    );
    const seq = (db.get<{ m: number | null }>('SELECT MAX(seq) AS m FROM chapter_revisions WHERE chapter_id = ?', [chapter.id])?.m ?? 0) + 1;
    db.run('INSERT INTO chapter_revisions (id, chapter_id, revision_id, seq, kind, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      uuidv7(),
      chapter.id,
      revisionId,
      seq,
      opts.kind,
      opts.label ?? null,
      now,
    ]);
    const newStatus = chapter.status === 'planned' ? 'drafted' : chapter.status;
    db.run('UPDATE chapters SET active_revision_id = ?, status = ?, updated_at = ? WHERE id = ?', [revisionId, newStatus, now, chapter.id]);
    this.ctx.services.changeSets.supersedeChapterSets(chapter.id, revisionId);
    ensureRevisionChunks(db, revisionId);
    return { revision: mapRevision({ ...db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]) }, true), seq, revisionId };
  }

  saveManualRevision(chapterId: string, docJson: unknown, label?: string | null) {
    const { chapter } = this.verifyChapter(chapterId);
    const db = this.db();
    let doc;
    try {
      doc = validateAndParseDoc(docJson);
    } catch (e) {
      throw new AppError('validation_failed', 'Invalid document JSON', { details: e instanceof Error ? e.message : String(e) });
    }
    const derived = deriveDocFields(doc);
    if (chapter.active_revision_id) {
      const active = db.get<any>('SELECT content_hash FROM content_revisions WHERE id = ?', [chapter.active_revision_id]);
      if (active && active.content_hash === derived.contentHash) {
        const existing = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [chapter.active_revision_id]);
        return { revision: mapRevision(existing, true), created: false, chapter: this.getChapter(chapterId) };
      }
    }
    const out = db.tx(() => this.insertRevisionInTx(chapter, doc, { createdBy: 'user', kind: 'manual', parentRevisionId: chapter.active_revision_id ?? null, label: label ?? null }));
    return { revision: out.revision, created: true, chapter: this.getChapter(chapterId) };
  }

  listRevisions(chapterId: string) {
    this.verifyChapter(chapterId);
    const rows = this.db().all<any>(
      `SELECT cr.id AS link_id, cr.seq, cr.kind, cr.label, cr.created_at AS linked_at, r.*
       FROM chapter_revisions cr JOIN content_revisions r ON r.id = cr.revision_id
       WHERE cr.chapter_id = ? ORDER BY cr.seq DESC`,
      [chapterId],
    );
    return rows.map((r) => ({
      linkId: r.link_id,
      revisionId: r.id,
      seq: r.seq,
      kind: r.kind,
      label: r.label ?? null,
      linkedAt: r.linked_at,
      ...mapRevision(r, false),
    }));
  }

  getRevision(revisionId: string) {
    const row = this.db().get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]);
    if (!row) throw new AppError('not_found', 'Revision not found');
    return mapRevision(row, true);
  }

  restoreRevision(chapterId: string, revisionId: string) {
    const { chapter } = this.verifyChapter(chapterId);
    const db = this.db();
    const link = db.get<any>('SELECT * FROM chapter_revisions WHERE chapter_id = ? AND revision_id = ?', [chapterId, revisionId]);
    if (!link) throw new AppError('not_found', 'Revision not found in this chapter history');
    const target = db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [revisionId]);
    if (!target) throw new AppError('not_found', 'Revision not found');
    const out = db.tx(() =>
      this.insertRevisionInTx(chapter, parseJson(target.doc_json, []), {
        createdBy: 'restore',
        kind: 'restore',
        parentRevisionId: chapter.active_revision_id ?? null,
        label: `Restored from #${link.seq}`,
      }),
    );
    return { revision: out.revision, chapter: this.getChapter(chapterId) };
  }

  // ---------- Edit proposals ----------

  getProposalRow(proposalId: string) {
    const row = this.db().get<any>('SELECT * FROM edit_proposals WHERE id = ?', [proposalId]);
    if (!row) throw new AppError('not_found', 'Edit proposal not found');
    return row;
  }

  getProposal(proposalId: string, bookId?: string) {
    const row = this.getProposalRow(proposalId);
    const { chapter } = this.verifyChapter(row.chapter_id, bookId);
    const p = mapProposal(row);
    const stale = p.status === 'pending' && p.baseRevisionId !== (chapter.active_revision_id ?? null);
    let base: any = null;
    if (p.baseRevisionId) {
      const rev = this.db().get<any>('SELECT markdown, plain_text, word_count FROM content_revisions WHERE id = ?', [p.baseRevisionId]);
      if (rev) base = { markdown: rev.markdown, plainText: rev.plain_text, wordCount: rev.word_count };
    }
    return { ...p, stale, chapterId: chapter.id, base, activeRevisionId: chapter.active_revision_id ?? null };
  }

  listProposals(chapterId: string) {
    this.verifyChapter(chapterId);
    return this.db()
      .all<any>('SELECT * FROM edit_proposals WHERE chapter_id = ? ORDER BY created_at DESC', [chapterId])
      .map((r) => {
        const p = mapProposal(r);
        const ch = this.db().get<any>('SELECT active_revision_id FROM chapters WHERE id = ?', [chapterId]);
        return { ...p, stale: p.status === 'pending' && p.baseRevisionId !== (ch?.active_revision_id ?? null) };
      });
  }

  createProposal(input: {
    chapterId: string;
    threadId?: string | null;
    baseRevisionId: string | null;
    kind: EditProposalKind;
    instruction?: string | null;
    target?: EditProposalTarget | null;
    proposal: any[];
    diffSummary?: string | null;
    originRunId?: string | null;
    status?: string;
  }) {
    const { chapter } = this.verifyChapter(input.chapterId);
    const id = uuidv7();
    const now = nowMs();
    this.db().run(
      `INSERT INTO edit_proposals (id, chapter_id, thread_id, base_revision_id, kind, instruction, target_json, proposal_json, diff_summary, status, origin_run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        chapter.id,
        input.threadId ?? null,
        input.baseRevisionId,
        input.kind,
        input.instruction ?? null,
        input.target ? JSON.stringify(input.target) : null,
        JSON.stringify(input.proposal),
        input.diffSummary ?? null,
        input.status ?? 'pending',
        input.originRunId ?? null,
        now,
      ],
    );
    return this.getProposal(id);
  }

  acceptProposal(proposalId: string, bookId?: string) {
    const db = this.db();
    const row = this.getProposalRow(proposalId);
    const { chapter, branch } = this.verifyChapter(row.chapter_id, bookId);
    if (row.status === 'accepted') {
      return { proposal: this.getProposal(proposalId, bookId), revision: row.accepted_revision_id ? this.getRevision(row.accepted_revision_id) : null, alreadyAccepted: true, chapter: this.getChapter(chapter.id, bookId), memoryJobs: [] };
    }
    if (row.status !== 'pending') {
      throw new AppError('conflict_stale', `This proposal is already ${row.status}.`);
    }
    if ((chapter.active_revision_id ?? null) !== (row.base_revision_id ?? null)) {
      throw new AppError('conflict_stale', 'The chapter changed since this proposal was created. Regenerate or discard it.', {
        details: { currentRevisionId: chapter.active_revision_id ?? null, baseRevisionId: row.base_revision_id ?? null },
      });
    }
    const proposal = mapProposal(row);
    const baseRev = row.base_revision_id ? db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [row.base_revision_id]) : null;
    const baseDoc = baseRev ? parseJson(baseRev.doc_json, []) : [];
    let resultDoc;
    try {
      resultDoc = applyEditProposalDoc(baseDoc, proposal.kind, proposal.target, proposal.proposal);
    } catch (e) {
      throw new AppError('validation_failed', `Could not apply proposal: ${e instanceof Error ? e.message : String(e)}`);
    }
    let out: any;
    try {
      out = db.tx(() => {
        const freshChapter = db.get<any>('SELECT * FROM chapters WHERE id = ?', [chapter.id]);
        if ((freshChapter.active_revision_id ?? null) !== (row.base_revision_id ?? null)) {
          throw new AppError('conflict_stale', 'The chapter changed since this proposal was created. Regenerate or discard it.');
        }
        const isDraft = proposal.kind === 'full_draft';
        const createdBy: RevisionCreatedBy = isDraft ? 'ai' : 'ai_edit';
        const kind: ChapterRevisionKind = isDraft ? 'ai_draft_accepted' : 'ai_edit_accepted';
        const label = isDraft ? 'AI draft' : proposal.instruction ? `Chat edit: ${proposal.instruction.slice(0, 80)}` : 'Chat edit';
        const rev = this.insertRevisionInTx(freshChapter, resultDoc, {
          createdBy,
          kind,
          parentRevisionId: row.base_revision_id ?? null,
          originRunId: row.origin_run_id ?? null,
          label,
        });
        const now = nowMs();
        db.run("UPDATE edit_proposals SET status = 'accepted', decided_at = ?, accepted_revision_id = ? WHERE id = ?", [now, rev.revisionId, proposalId]);
        db.run("UPDATE edit_proposals SET status = 'superseded', decided_at = ? WHERE chapter_id = ? AND status = 'pending' AND id != ?", [now, chapter.id, proposalId]);
        return { revision: rev.revision, revisionId: rev.revisionId, isDraft };
      });
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('internal', e instanceof Error ? e.message : String(e));
    }
    const fresh = this.getChapter(chapter.id, bookId);
    let memoryJobs: any[] = [];
    if (out.isDraft) {
      const enabled = this.ctx.services.settings.getSetting<boolean>('auto_memory_after_draft_accept', true) !== false;
      if (enabled) {
        try {
          memoryJobs = this.ctx.services.memory.startMemoryJobsForChapter(bookId ?? branch.book_id, branch.id, chapter.id, { auto: true });
        } catch {
          memoryJobs = [];
        }
      }
    }
    return {
      proposal: this.getProposal(proposalId, bookId),
      revision: out.revision,
      alreadyAccepted: false,
      chapter: fresh,
      memoryJobs,
    };
  }

  rejectProposal(proposalId: string, bookId?: string) {
    const row = this.getProposalRow(proposalId);
    this.verifyChapter(row.chapter_id, bookId);
    if (row.status === 'rejected') return { proposal: this.getProposal(proposalId, bookId), alreadyRejected: true };
    if (row.status !== 'pending') throw new AppError('conflict_stale', `This proposal is already ${row.status}.`);
    this.db().run("UPDATE edit_proposals SET status = 'rejected', decided_at = ? WHERE id = ?", [nowMs(), proposalId]);
    return { proposal: this.getProposal(proposalId, bookId), alreadyRejected: false };
  }

  keepPartialRun(runId: string) {
    const db = this.db();
    const run = db.get<any>('SELECT * FROM generation_runs WHERE id = ?', [runId]);
    if (!run) throw new AppError('not_found', 'Run not found');
    const proseTasks = ['chapter_draft', 'chapter_chat_edit'];
    if (!proseTasks.includes(run.task)) throw new AppError('validation_failed', 'Only prose runs can keep a partial result');
    if (!['cancelled', 'failed', 'interrupted'].includes(run.status)) {
      throw new AppError('conflict_stale', 'Keep partial is only available for cancelled, failed, or interrupted prose runs.');
    }
    const partial = String(run.partial_output ?? '').trim();
    if (!partial) throw new AppError('validation_failed', 'This run has no partial text to keep.');
    const existing = db.get<any>("SELECT * FROM edit_proposals WHERE origin_run_id = ? AND kind = 'full_draft' ORDER BY created_at ASC LIMIT 1", [runId]);
    if (existing) return { proposal: this.getProposal(existing.id), alreadyKept: true };
    if (!run.chapter_id) throw new AppError('validation_failed', 'Run is not attached to a chapter');
    const { chapter } = this.verifyChapter(run.chapter_id);
    const doc = markdownToDoc(partial);
    if (deriveDocFields(doc).wordCount === 0) throw new AppError('validation_failed', 'Partial output has no usable text.');
    if (run.task === 'chapter_draft') {
      const baseRev = chapter.active_revision_id ? db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [chapter.active_revision_id]) : null;
      const baseDoc = baseRev ? parseJson(baseRev.doc_json, []) : null;
      const summary = diffDocsSummary(baseDoc, doc);
      const proposal = this.createProposal({
        chapterId: chapter.id,
        baseRevisionId: chapter.active_revision_id ?? null,
        kind: 'full_draft',
        instruction: null,
        target: null,
        proposal: doc,
        diffSummary: `Partial draft (stopped early): ${summary.text}`,
        originRunId: runId,
      });
      return { proposal, alreadyKept: false };
    }
    // chapter_chat_edit: keep as full_draft replacement proposal is not safe without scope; keep as insert at end is ambiguous.
    // Store a full_draft proposal from the partial text so the author can still use it.
    const baseRev = chapter.active_revision_id ? db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [chapter.active_revision_id]) : null;
    const baseDoc = baseRev ? parseJson(baseRev.doc_json, []) : null;
    const summary = diffDocsSummary(baseDoc, doc);
    const proposal = this.createProposal({
      chapterId: chapter.id,
      baseRevisionId: chapter.active_revision_id ?? null,
      kind: 'full_draft',
      instruction: null,
      target: null,
      proposal: doc,
      diffSummary: `Partial edit kept as draft: ${summary.text}`,
      originRunId: runId,
    });
    return { proposal, alreadyKept: false };
  }

  // ---------- Beat candidates ----------

  listBeatCandidates(chapterId: string) {
    this.verifyChapter(chapterId);
    return this.db()
      .all<any>('SELECT * FROM beat_candidates WHERE chapter_id = ? ORDER BY created_at DESC', [chapterId])
      .map((r) => ({
        id: r.id,
        chapterId: r.chapter_id,
        beats: BeatsSchema.parse(parseJson(r.beats_json, [])),
        status: r.status,
        originRunId: r.origin_run_id ?? null,
        createdAt: r.created_at,
      }));
  }

  saveBeatCandidates(chapterId: string, beatsInput: Array<{ text: string }>, runId: string | null) {
    const { chapter } = this.verifyChapter(chapterId);
    const db = this.db();
    const now = nowMs();
    const beats = beatsInput.slice(0, 12).map((b) => ({ id: uuidv7(), text: b.text.trim() })).filter((b) => b.text);
    if (!beats.length) throw new AppError('invalid_output', 'Beat generation returned no usable beats');
    const id = uuidv7();
    db.tx(() => {
      db.run("UPDATE beat_candidates SET status = 'superseded' WHERE chapter_id = ? AND status = 'candidate'", [chapterId]);
      db.run(
        "INSERT INTO beat_candidates (id, chapter_id, beats_json, status, origin_run_id, created_at) VALUES (?, ?, ?, 'candidate', ?, ?)",
        [id, chapter.id, JSON.stringify(beats), runId, now],
      );
    });
    return { id, chapterId, beats, status: 'candidate', originRunId: runId, createdAt: now };
  }

  selectBeatCandidate(candidateId: string, bookId?: string) {
    const db = this.db();
    const cand = db.get<any>('SELECT * FROM beat_candidates WHERE id = ?', [candidateId]);
    if (!cand) throw new AppError('not_found', 'Beat candidate not found');
    const { chapter } = this.verifyChapter(cand.chapter_id, bookId);
    const now = nowMs();
    let beats: Beat[];
    try {
      beats = BeatsSchema.parse(parseJson(cand.beats_json, []));
    } catch {
      throw new AppError('validation_failed', 'Beat candidate is invalid');
    }
    db.tx(() => {
      db.run("UPDATE beat_candidates SET status = 'superseded' WHERE chapter_id = ? AND status = 'selected' AND id != ?", [chapter.id, candidateId]);
      db.run("UPDATE beat_candidates SET status = 'selected' WHERE id = ?", [candidateId]);
      db.run('UPDATE chapters SET beats_json = ?, updated_at = ? WHERE id = ?', [JSON.stringify(beats), now, chapter.id]);
    });
    return this.getChapter(chapter.id, bookId);
  }

  // ---------- Chat threads ----------

  listThreads(bookId: string, branchId: string, opts: { scope?: string; chapterId?: string } = {}) {
    assertBranchOwned(this.db(), bookId, branchId);
    const where = ['branch_id = ?', 'book_id = ?'];
    const params: any[] = [branchId, bookId];
    if (opts.scope) {
      where.push('scope = ?');
      params.push(opts.scope);
    }
    if (opts.chapterId) {
      where.push('chapter_id = ?');
      params.push(opts.chapterId);
    }
    const rows = this.db().all<any>(`SELECT * FROM chat_threads WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`, params);
    return rows.map((t) => {
      const count = this.db().get<{ c: number }>('SELECT COUNT(*) AS c FROM chat_messages WHERE thread_id = ?', [t.id])?.c ?? 0;
      return { id: t.id, bookId: t.book_id, branchId: t.branch_id, chapterId: t.chapter_id ?? null, scope: t.scope, title: t.title ?? null, messageCount: count, createdAt: t.created_at, updatedAt: t.updated_at };
    });
  }

  verifyThread(threadId: string, bookId?: string) {
    const t = this.db().get<any>('SELECT * FROM chat_threads WHERE id = ?', [threadId]);
    if (!t) throw new AppError('not_found', 'Chat thread not found');
    if (bookId && t.book_id !== bookId) throw new AppError('not_found', 'Chat thread not found');
    return t;
  }

  createThread(bookId: string, branchId: string, input: { scope: 'chapter_edit' | 'world_assist'; chapterId?: string | null; title?: string | null }) {
    assertBranchOwned(this.db(), bookId, branchId);
    if (input.scope === 'chapter_edit') {
      if (!input.chapterId) throw new AppError('validation_failed', 'chapterId is required for chapter chat threads');
      this.verifyChapter(input.chapterId, bookId, branchId);
    }
    const id = uuidv7();
    const now = nowMs();
    this.db().run('INSERT INTO chat_threads (id, book_id, branch_id, chapter_id, scope, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      id,
      bookId,
      branchId,
      input.scope === 'world_assist' ? null : input.chapterId ?? null,
      input.scope,
      input.title ?? null,
      now,
      now,
    ]);
    return this.getThread(id, bookId);
  }

  addMessage(threadId: string, role: 'user' | 'assistant' | 'system', content: string, links: { runId?: string | null; editProposalId?: string | null; changeSetId?: string | null } = {}) {
    const thread = this.verifyThread(threadId);
    const db = this.db();
    const id = uuidv7();
    const now = nowMs();
    const seq = (db.get<{ m: number | null }>('SELECT MAX(seq) AS m FROM chat_messages WHERE thread_id = ?', [threadId])?.m ?? 0) + 1;
    db.tx(() => {
      db.run(
        'INSERT INTO chat_messages (id, thread_id, seq, role, content, run_id, edit_proposal_id, change_set_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, threadId, seq, role, content, links.runId ?? null, links.editProposalId ?? null, links.changeSetId ?? null, now],
      );
      db.run('UPDATE chat_threads SET updated_at = ? WHERE id = ?', [now, threadId]);
    });
    return { id, threadId, seq, role, content, runId: links.runId ?? null, editProposalId: links.editProposalId ?? null, changeSetId: links.changeSetId ?? null, createdAt: now };
  }

  getThread(threadId: string, bookId?: string) {
    const t = this.verifyThread(threadId, bookId);
    const rows = this.db().all<any>('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY seq ASC', [threadId]);
    const messages = rows.map((m) => {
      let proposal: any = null;
      if (m.edit_proposal_id) {
        const p = this.db().get<any>('SELECT * FROM edit_proposals WHERE id = ?', [m.edit_proposal_id]);
        if (p) {
          const mp = mapProposal(p);
          const ch = this.db().get<any>('SELECT active_revision_id FROM chapters WHERE id = ?', [mp.chapterId]);
          proposal = { ...mp, stale: mp.status === 'pending' && mp.baseRevisionId !== (ch?.active_revision_id ?? null) };
        }
      }
      return {
        id: m.id,
        threadId: m.thread_id,
        seq: m.seq,
        role: m.role,
        content: m.content,
        runId: m.run_id ?? null,
        editProposalId: m.edit_proposal_id ?? null,
        changeSetId: m.change_set_id ?? null,
        proposal,
        createdAt: m.created_at,
      };
    });
    return {
      thread: { id: t.id, bookId: t.book_id, branchId: t.branch_id, chapterId: t.chapter_id ?? null, scope: t.scope, title: t.title ?? null, createdAt: t.created_at, updatedAt: t.updated_at },
      messages,
    };
  }

  /** Validates scope against the active revision and starts a chapter_chat_edit job. */
  postChatMessage(threadId: string, input: { content: string; scope: EditProposalTarget; baseRevisionId?: string | null }, bookId?: string) {
    const db = this.db();
    const thread = this.verifyThread(threadId, bookId);
    if (thread.scope !== 'chapter_edit' || !thread.chapter_id) throw new AppError('validation_failed', 'Thread is not a chapter edit thread');
    const { chapter, branch } = this.verifyChapter(thread.chapter_id, thread.book_id);
    const content = input.content.trim();
    if (!content) throw new AppError('validation_failed', 'Message cannot be empty');
    if (input.baseRevisionId !== undefined && (input.baseRevisionId ?? null) !== (chapter.active_revision_id ?? null)) {
      throw new AppError('conflict_stale', 'The chapter changed since this draft was loaded. Reload before sending an edit.', {
        details: { currentRevisionId: chapter.active_revision_id ?? null, baseRevisionId: input.baseRevisionId ?? null },
      });
    }
    const activeRevisionId: string | null = chapter.active_revision_id ?? null;
    const rev = activeRevisionId ? db.get<any>('SELECT * FROM content_revisions WHERE id = ?', [activeRevisionId]) : null;
    const doc = rev ? parseJson(rev.doc_json, []) : [];
    const scope = input.scope;
    let target: EditProposalTarget;
    let kind: EditProposalKind;
    if (scope.scope === 'blocks') {
      if (!activeRevisionId) throw new AppError('validation_failed', 'The chapter has no content to edit yet');
      const topIds = new Set(doc.map((b: any) => b.id));
      const idxs = scope.blockIds.map((id) => doc.findIndex((b: any) => b.id === id));
      if (idxs.some((i: number) => i < 0)) throw new AppError('conflict_stale', 'One or more selected blocks no longer exist in the active revision.');
      for (const id of scope.blockIds) if (!topIds.has(id)) throw new AppError('validation_failed', 'Block is not a top-level block');
      for (let i = 1; i < idxs.length; i++) {
        if (idxs[i] !== idxs[i - 1] + 1) throw new AppError('validation_failed', 'Selected blocks must be contiguous and in document order');
      }
      target = { scope: 'blocks', blockIds: scope.blockIds };
      kind = 'replace_selection';
    } else if (scope.scope === 'whole_chapter') {
      if (!activeRevisionId) throw new AppError('validation_failed', 'The chapter has no content to rewrite yet');
      target = { scope: 'whole_chapter' };
      kind = 'rewrite_chapter';
    } else if (scope.scope === 'insert') {
      if (scope.afterBlockId) {
        if (!doc.some((b: any) => b.id === scope.afterBlockId)) throw new AppError('conflict_stale', 'Insertion anchor block no longer exists in the active revision.');
      } else if (scope.beforeBlockId) {
        if (!doc.some((b: any) => b.id === scope.beforeBlockId)) throw new AppError('conflict_stale', 'Insertion anchor block no longer exists in the active revision.');
      } else if (!scope.position) {
        throw new AppError('validation_failed', 'Insert scope requires afterBlockId, beforeBlockId, or position');
      }
      target = scope;
      kind = 'insert_blocks';
    } else {
      throw new AppError('validation_failed', 'Unknown edit scope');
    }
    // Persist the user message, its job/run, and the run link atomically: a failed enqueue must not
    // leave an unanswered user message behind.
    return db.tx(() => {
      const userMsg = this.addMessage(threadId, 'user', content);
      const { jobId, runId } = this.ctx.jobs.startJob({
        kind: 'chapter_chat_edit',
        lane: thread.branch_id ? this.textLaneForBook(thread.book_id) : 'text_local',
        payload: {
          threadId,
          messageId: userMsg.id,
          chapterId: chapter.id,
          bookId: thread.book_id,
          branchId: chapter.branch_id,
          baseRevisionId: activeRevisionId,
          kind,
          target,
          instruction: content,
        },
        task: 'chapter_chat_edit',
        bookId: thread.book_id,
        branchId: chapter.branch_id,
        chapterId: chapter.id,
        revisionId: activeRevisionId,
        promptTemplate: 'chapter_chat_edit',
        promptVersion: 'v1',
      });
      db.run('UPDATE chat_messages SET run_id = ? WHERE id = ?', [runId, userMsg.id]);
      return { threadId, message: { ...userMsg, runId }, jobId, runId };
    });
  }

  private textLaneForBook(bookId: string): 'text_local' | 'text_remote' {
    // Peek at the prose profile; fall back to local if unset (the run will fail with not_configured anyway).
    const profile = this.ctx.gateway.getProfile('chapter_chat_edit') ?? this.ctx.gateway.getProfile('chapter_draft');
    if (!profile) return 'text_local';
    return profile.provider === 'openrouter' ? 'text_remote' : 'text_local';
  }
}

export { DocSchema, markdownToDoc, docToMarkdown, docToPlainText, countWords, diffDocsSummary, diffReplacementSummary, normalizeAliases, uuidv7 };
