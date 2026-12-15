import {
  AppError,
  ArcOutlineSchema,
  nowMs,
  uuidv7,
  type IdeaKind,
  type OutlineKind,
} from '@bookwriter/shared';
import type { AppContext } from '../context';
import type { Db } from '../db';
import { normalizeAliases } from '@bookwriter/core';
import { assertBranchOwned, parseJson } from './util';

export function renderArcMarkdown(arc: { ending: string; milestones: Array<{ title: string; summary: string }>; notes?: string }): string {
  const lines: string[] = [`Ending: ${arc.ending}`, '', 'Milestones:'];
  arc.milestones.forEach((m, i) => {
    lines.push(`${i + 1}. ${m.title}`);
    lines.push(`   ${m.summary}`);
  });
  if (arc.notes?.trim()) {
    lines.push('', `Notes: ${arc.notes.trim()}`);
  }
  return lines.join('\n');
}

export function assignArcMilestones(input: { ending: string; milestones: Array<{ id?: string; title: string; summary: string }>; notes?: string }) {
  const milestones = input.milestones.slice(0, 20).map((m) => ({
    id: m.id && m.id.trim() ? m.id : uuidv7(),
    title: m.title.trim(),
    summary: m.summary.trim(),
  }));
  return ArcOutlineSchema.parse({ ending: input.ending.trim(), milestones, notes: input.notes ?? '' });
}

function mapIdea(row: any) {
  return {
    id: row.id,
    bookId: row.book_id,
    branchId: row.branch_id,
    kind: row.kind as IdeaKind,
    parentChapterId: row.parent_chapter_id ?? null,
    text: row.text,
    status: row.status,
    origin: row.origin,
    originRunId: row.origin_run_id ?? null,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOutline(row: any) {
  return {
    id: row.id,
    bookId: row.book_id,
    branchId: row.branch_id,
    kind: row.kind as OutlineKind,
    contentJson: parseJson(row.content_json, null),
    contentMd: row.content_md ?? '',
    status: row.status,
    origin: row.origin,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PlanningService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  // ---------- Ideas ----------

  listIdeas(bookId: string, branchId: string, opts: { kind?: string; parentChapterId?: string | null; includeHistory?: boolean } = {}) {
    assertBranchOwned(this.db(), bookId, branchId);
    const where = ['book_id = ?', 'branch_id = ?'];
    const params: any[] = [bookId, branchId];
    if (opts.kind) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.parentChapterId !== undefined) {
      if (opts.parentChapterId === null) where.push('parent_chapter_id IS NULL');
      else {
        where.push('parent_chapter_id = ?');
        params.push(opts.parentChapterId);
      }
    }
    const rows = this.db().all<any>(`SELECT * FROM ideas WHERE ${where.join(' AND ')} ORDER BY created_at DESC, sort_order ASC`, params);
    return rows.map(mapIdea);
  }

  getIdea(ideaId: string) {
    const row = this.db().get<any>('SELECT * FROM ideas WHERE id = ?', [ideaId]);
    if (!row) throw new AppError('not_found', 'Idea not found');
    return mapIdea(row);
  }

  createIdea(bookId: string, branchId: string, input: { kind: IdeaKind; text: string; parentChapterId?: string | null }) {
    assertBranchOwned(this.db(), bookId, branchId);
    const text = input.text.trim();
    if (!text) throw new AppError('validation_failed', 'Idea text cannot be empty');
    let parentChapterId: string | null = null;
    if (input.kind === 'chapter_premise') {
      if (input.parentChapterId) {
        const parent = this.db().get<any>('SELECT * FROM chapters WHERE id = ? AND branch_id = ?', [input.parentChapterId, branchId]);
        if (!parent) throw new AppError('validation_failed', 'Parent chapter not found in this branch');
        parentChapterId = parent.id;
      }
    }
    const id = uuidv7();
    const now = nowMs();
    this.db().run(
      `INSERT INTO ideas (id, book_id, branch_id, kind, parent_chapter_id, text, status, origin, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'candidate', 'user', 0, ?, ?)`,
      [id, bookId, branchId, input.kind, parentChapterId, text, now, now],
    );
    return this.getIdea(id);
  }

  updateIdea(ideaId: string, input: { text: string }, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM ideas WHERE id = ?', [ideaId]);
    if (!row) throw new AppError('not_found', 'Idea not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Idea not found');
    const text = input.text.trim();
    if (!text) throw new AppError('validation_failed', 'Idea text cannot be empty');
    const now = nowMs();
    db.tx(() => {
      db.run('UPDATE ideas SET text = ?, updated_at = ? WHERE id = ?', [text, now, ideaId]);
      if (row.kind === 'book_premise' && row.status === 'selected') {
        db.run('UPDATE books SET premise = ?, updated_at = ? WHERE id = ?', [text, now, row.book_id]);
      }
    });
    return this.getIdea(ideaId);
  }

  selectIdea(ideaId: string, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM ideas WHERE id = ?', [ideaId]);
    if (!row) throw new AppError('not_found', 'Idea not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Idea not found');
    const now = nowMs();
    let premiseChanged = false;
    if (row.kind === 'book_premise') {
      db.tx(() => {
        db.run("UPDATE ideas SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = 'book_premise' AND status = 'selected' AND id != ?", [now, row.branch_id, ideaId]);
        db.run("UPDATE ideas SET status = 'selected', updated_at = ? WHERE id = ?", [now, ideaId]);
        db.run('UPDATE books SET premise = ?, premise_idea_id = ?, updated_at = ? WHERE id = ?', [row.text, ideaId, now, row.book_id]);
      });
      premiseChanged = true;
    } else {
      db.tx(() => {
        db.run(
          "UPDATE ideas SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = 'chapter_premise' AND COALESCE(parent_chapter_id, '') = ? AND status = 'selected' AND id != ?",
          [now, row.branch_id, row.parent_chapter_id ?? '', ideaId],
        );
        db.run("UPDATE ideas SET status = 'selected', updated_at = ? WHERE id = ?", [now, ideaId]);
      });
    }
    if (premiseChanged) {
      try {
        const res: any = this.ctx.services.covers?.maybeAutoTriggerCover?.(row.book_id);
        if (res && typeof res.then === 'function') void res.catch(() => {});
      } catch {
        /* best effort */
      }
    }
    return { idea: this.getIdea(ideaId), ...(premiseChanged ? { book: this.ctx.services.books.getBook(row.book_id) } : {}) };
  }

  /** Persists AI idea candidates and retires older candidates of the same kind/parent. */
  saveIdeaCandidates(
    bookId: string,
    branchId: string,
    kind: IdeaKind,
    parentChapterId: string | null,
    texts: string[],
    runId: string | null,
  ) {
    const db = this.db();
    const now = nowMs();
    const ids: string[] = [];
    db.tx(() => {
      db.run(
        "UPDATE ideas SET status = 'rejected', updated_at = ? WHERE branch_id = ? AND kind = ? AND COALESCE(parent_chapter_id, '') = ? AND status = 'candidate'",
        [now, branchId, kind, parentChapterId ?? ''],
      );
      texts.forEach((text, i) => {
        const id = uuidv7();
        db.run(
          `INSERT INTO ideas (id, book_id, branch_id, kind, parent_chapter_id, text, status, origin, origin_run_id, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'candidate', 'ai', ?, ?, ?, ?)`,
          [id, bookId, branchId, kind, parentChapterId, text.trim(), runId, i, now, now],
        );
        ids.push(id);
      });
    });
    return ids.map((id) => this.getIdea(id));
  }

  // ---------- Outlines ----------

  listOutlines(bookId: string, branchId: string, kind?: string) {
    assertBranchOwned(this.db(), bookId, branchId);
    const params: any[] = [branchId];
    let sql = 'SELECT * FROM outlines WHERE branch_id = ?';
    if (kind) {
      sql += ' AND kind = ?';
      params.push(kind);
    }
    sql += ' ORDER BY created_at DESC';
    return this.db().all<any>(sql, params).map(mapOutline);
  }

  getOutline(outlineId: string) {
    const row = this.db().get<any>('SELECT * FROM outlines WHERE id = ?', [outlineId]);
    if (!row) throw new AppError('not_found', 'Outline not found');
    return mapOutline(row);
  }

  createOutline(bookId: string, branchId: string, input: { kind: OutlineKind; text?: string; content?: any; activate?: boolean }) {
    assertBranchOwned(this.db(), bookId, branchId);
    const now = nowMs();
    const id = uuidv7();
    let contentJson: string | null = null;
    let contentMd = '';
    if (input.kind === 'ending') {
      contentMd = (input.text ?? '').trim();
      if (!contentMd) throw new AppError('validation_failed', 'Ending text is required');
    } else {
      if (!input.content) throw new AppError('validation_failed', 'Arc content is required');
      const arc = assignArcMilestones(input.content);
      contentJson = JSON.stringify(arc);
      contentMd = renderArcMarkdown(arc);
    }
    this.db().tx(() => {
      if (input.activate) {
        this.db().run("UPDATE outlines SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = ? AND status = 'active'", [now, branchId, input.kind]);
      }
      this.db().run(
        `INSERT INTO outlines (id, book_id, branch_id, kind, content_json, content_md, status, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'user', ?, ?)`,
        [id, bookId, branchId, input.kind, contentJson, contentMd, input.activate ? 'active' : 'candidate', now, now],
      );
    });
    return this.getOutline(id);
  }

  updateOutline(outlineId: string, input: { contentMd?: string; content?: any }, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM outlines WHERE id = ?', [outlineId]);
    if (!row) throw new AppError('not_found', 'Outline not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Outline not found');
    const now = nowMs();
    if (row.kind === 'ending') {
      const text = (input.contentMd ?? row.content_md ?? '').trim();
      if (!text) throw new AppError('validation_failed', 'Ending text cannot be empty');
      db.run('UPDATE outlines SET content_md = ?, updated_at = ? WHERE id = ?', [text, now, outlineId]);
    } else {
      let arcInput: any;
      if (input.content) {
        arcInput = input.content;
      } else if (input.contentMd !== undefined) {
        // Editing markdown directly for an arc is not supported; keep JSON as source of truth.
        throw new AppError('validation_failed', 'Edit arc outlines via structured milestones (content), not raw markdown');
      } else {
        arcInput = parseJson(row.content_json, null);
      }
      let arc: ReturnType<typeof assignArcMilestones>;
      try {
        arc = assignArcMilestones(arcInput);
      } catch (e) {
        throw new AppError('validation_failed', 'Invalid arc outline', { details: e instanceof Error ? e.message : String(e) });
      }
      db.run('UPDATE outlines SET content_json = ?, content_md = ?, updated_at = ? WHERE id = ?', [JSON.stringify(arc), renderArcMarkdown(arc), now, outlineId]);
    }
    return this.getOutline(outlineId);
  }

  activateOutline(outlineId: string, bookId?: string) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM outlines WHERE id = ?', [outlineId]);
    if (!row) throw new AppError('not_found', 'Outline not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Outline not found');
    if (row.status === 'rejected') throw new AppError('conflict_stale', 'A rejected outline cannot be activated.');
    const now = nowMs();
    db.tx(() => {
      db.run("UPDATE outlines SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = ? AND status = 'active' AND id != ?", [now, row.branch_id, row.kind, outlineId]);
      db.run("UPDATE outlines SET status = 'active', updated_at = ? WHERE id = ?", [now, outlineId]);
    });
    return this.getOutline(outlineId);
  }

  saveEndingCandidates(bookId: string, branchId: string, texts: string[], runId: string | null) {
    const db = this.db();
    const now = nowMs();
    const ids: string[] = [];
    db.tx(() => {
      db.run("UPDATE outlines SET status = 'rejected', updated_at = ? WHERE branch_id = ? AND kind = 'ending' AND status = 'candidate'", [now, branchId]);
      for (const text of texts) {
        const id = uuidv7();
        db.run(
          `INSERT INTO outlines (id, book_id, branch_id, kind, content_json, content_md, status, origin, origin_run_id, created_at, updated_at)
           VALUES (?, ?, ?, 'ending', NULL, ?, 'candidate', 'ai', ?, ?, ?)`,
          [id, bookId, branchId, text.trim(), runId, now, now],
        );
        ids.push(id);
      }
    });
    return ids.map((id) => this.getOutline(id));
  }

  saveArcCandidate(bookId: string, branchId: string, arcInput: { ending: string; milestones: Array<{ title: string; summary: string }>; notes?: string }, runId: string | null) {
    const db = this.db();
    const arc = assignArcMilestones(arcInput);
    const id = uuidv7();
    const now = nowMs();
    db.tx(() => {
      db.run("UPDATE outlines SET status = 'rejected', updated_at = ? WHERE branch_id = ? AND kind = 'arc' AND status = 'candidate'", [now, branchId]);
      db.run(
        `INSERT INTO outlines (id, book_id, branch_id, kind, content_json, content_md, status, origin, origin_run_id, created_at, updated_at)
         VALUES (?, ?, ?, 'arc', ?, ?, 'candidate', 'ai', ?, ?, ?)`,
        [id, bookId, branchId, JSON.stringify(arc), renderArcMarkdown(arc), runId, now, now],
      );
    });
    return this.getOutline(id);
  }
}

export { mapIdea, mapOutline, normalizeAliases };
