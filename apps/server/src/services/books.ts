import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  AppError,
  StyleGuideSchema,
  nowMs,
  uuidv7,
  type PlanningMode,
  type StyleGuide,
} from '@bookwriter/shared';
import type { AppContext } from '../context';
import type { Db } from '../db';
import { parseJson } from './util';

export class BooksService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  private mapBook(row: any) {
    const style = StyleGuideSchema.parse(parseJson(row.style_guide_json, {}));
    return {
      id: row.id,
      title: row.title,
      authorName: row.author_name ?? null,
      premise: row.premise ?? null,
      premiseIdeaId: row.premise_idea_id ?? null,
      planningMode: row.planning_mode as PlanningMode,
      styleGuide: style,
      artStyleText: row.art_style_text ?? '',
      targetWordCount: row.target_word_count ?? null,
      targetChapterCount: row.target_chapter_count ?? null,
      language: 'en',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at ?? null,
    };
  }

  private coverInfo(bookId: string) {
    const row = this.db().get<any>(
      `SELECT cc.id AS composition_id, cc.art_image_id, cc.rendered_image_id, cc.title, cc.subtitle, cc.author, cc.preset, cc.layout_json, cc.updated_at
       FROM cover_compositions cc WHERE cc.book_id = ? AND cc.is_active = 1 LIMIT 1`,
      [bookId],
    );
    if (!row) return null;
    const art = row.art_image_id
      ? this.db().get<any>('SELECT id, file_path, mime, width, height FROM images WHERE id = ?', [row.art_image_id])
      : null;
    const rendered = row.rendered_image_id
      ? this.db().get<any>('SELECT id, file_path, mime, width, height FROM images WHERE id = ?', [row.rendered_image_id])
      : null;
    return {
      compositionId: row.composition_id,
      artImageId: row.art_image_id,
      renderedImageId: row.rendered_image_id ?? null,
      artUrl: art ? `/api/images/${row.art_image_id}/file` : null,
      coverUrl: rendered ? `/api/images/${rendered.id}/file` : null,
      title: row.title,
      subtitle: row.subtitle ?? null,
      author: row.author ?? null,
      preset: row.preset,
      layout: parseJson(row.layout_json, {}),
      updatedAt: row.updated_at,
    };
  }

  listBranches(bookId: string) {
    const db = this.db();
    const rows = db.all<any>('SELECT * FROM branches WHERE book_id = ? ORDER BY is_main DESC, created_at ASC', [bookId]);
    return rows.map((b) => {
      const head = db.get<{ h: number | null }>('SELECT MAX(order_index) AS h FROM chapters WHERE branch_id = ?', [b.id]);
      const chapterCount = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM chapters WHERE branch_id = ?', [b.id])?.c ?? 0;
      const profile = db.get<any>('SELECT canon_status FROM world_profiles WHERE branch_id = ?', [b.id]);
      const words = db.get<{ w: number | null }>(
        'SELECT SUM(cr.word_count) AS w FROM chapters c JOIN content_revisions cr ON cr.id = c.active_revision_id WHERE c.branch_id = ?',
        [b.id],
      );
      return {
        id: b.id,
        bookId: b.book_id,
        name: b.name,
        isMain: Boolean(b.is_main),
        parentBranchId: b.parent_branch_id ?? null,
        forkedFromChapterId: b.forked_from_chapter_id ?? null,
        forkedFromOrderIndex: b.forked_from_order_index ?? null,
        note: b.note ?? null,
        createdAt: b.created_at,
        updatedAt: b.updated_at,
        chapterCount,
        headOrderIndex: head?.h ?? 0,
        canonStatus: profile?.canon_status ?? 'proposed',
        wordCount: words?.w ?? 0,
      };
    });
  }

  getBook(bookId: string) {
    const row = this.db().get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!row) throw new AppError('not_found', 'Book not found');
    return {
      ...this.mapBook(row),
      branches: this.listBranches(bookId),
      cover: this.coverInfo(bookId),
    };
  }

  listBooks() {
    const db = this.db();
    const rows = db.all<any>('SELECT * FROM books WHERE archived_at IS NULL ORDER BY updated_at DESC, created_at DESC');
    return rows.map((row) => {
      const branches = this.listBranches(row.id);
      const main = branches.find((b) => b.isMain) ?? branches[0];
      const worldCommitted = branches.some((b) => b.canonStatus === 'canon');
      const hasSceneImages =
        (db.get<{ c: number }>("SELECT COUNT(*) AS c FROM images WHERE book_id = ? AND kind = 'scene_insert' AND status = 'completed' AND archived_at IS NULL", [row.id])?.c ?? 0) > 0;
      return {
        ...this.mapBook(row),
        branches,
        branchCount: branches.length,
        chapterCount: main?.chapterCount ?? 0,
        wordCount: main?.wordCount ?? 0,
        worldCommitted,
        cover: this.coverInfo(row.id),
        hasSceneImages,
      };
    });
  }

  createBook(input: { title?: string; authorName?: string }) {
    const db = this.db();
    const id = uuidv7();
    const branchId = uuidv7();
    const now = nowMs();
    const title = (input.title ?? '').trim() || 'Untitled Book';
    const authorName = input.authorName?.trim() || null;
    db.tx(() => {
      db.run(
        `INSERT INTO books (id, title, author_name, planning_mode, style_guide_json, art_style_text, language, created_at, updated_at)
         VALUES (?, ?, ?, 'discovery', ?, '', 'en', ?, ?)`,
        [id, title, authorName, JSON.stringify(StyleGuideSchema.parse({})), now, now],
      );
      db.run('INSERT INTO branches (id, book_id, name, is_main, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)', [branchId, id, 'Main', now, now]);
      db.run(
        "INSERT INTO world_profiles (branch_id, book_id, summary, genre, tone, canon_status, created_at, updated_at) VALUES (?, ?, '', NULL, NULL, 'proposed', ?, ?)",
        [branchId, id, now, now],
      );
    });
    return this.getBook(id);
  }

  updateBook(
    bookId: string,
    patch: {
      title?: string;
      authorName?: string | null;
      premise?: string | null;
      planningMode?: PlanningMode;
      styleGuide?: Partial<StyleGuide>;
      artStyleText?: string;
      targetWordCount?: number | null;
      targetChapterCount?: number | null;
    },
  ) {
    const db = this.db();
    const row = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!row) throw new AppError('not_found', 'Book not found');
    const now = nowMs();
    let premiseChanged = false;
    let newPremise: string | null = row.premise ?? null;
    db.tx(() => {
      const updates: string[] = [];
      const params: any[] = [];
      if (patch.title !== undefined) {
        const t = patch.title.trim();
        if (!t) throw new AppError('validation_failed', 'Title cannot be empty');
        updates.push('title = ?');
        params.push(t);
      }
      if (patch.authorName !== undefined) {
        updates.push('author_name = ?');
        params.push(patch.authorName?.trim() || null);
      }
      if (patch.planningMode !== undefined) {
        updates.push('planning_mode = ?');
        params.push(patch.planningMode);
      }
      if (patch.styleGuide !== undefined) {
        const existing = StyleGuideSchema.parse(parseJson(row.style_guide_json, {}));
        let merged: StyleGuide;
        try {
          merged = StyleGuideSchema.parse({ ...existing, ...patch.styleGuide });
        } catch (e) {
          throw new AppError('validation_failed', 'Invalid style guide', { details: e instanceof Error ? e.message : String(e) });
        }
        updates.push('style_guide_json = ?');
        params.push(JSON.stringify(merged));
      }
      if (patch.artStyleText !== undefined) {
        updates.push('art_style_text = ?');
        params.push(patch.artStyleText.trim());
      }
      if (patch.targetWordCount !== undefined) {
        updates.push('target_word_count = ?');
        params.push(patch.targetWordCount);
      }
      if (patch.targetChapterCount !== undefined) {
        updates.push('target_chapter_count = ?');
        params.push(patch.targetChapterCount);
      }
      if (patch.premise !== undefined) {
        const p = patch.premise?.trim() || null;
        if (p !== (row.premise ?? null)) {
          premiseChanged = true;
          newPremise = p;
          updates.push('premise = ?');
          params.push(p);
          const branches = db.all<any>('SELECT id, is_main FROM branches WHERE book_id = ? ORDER BY is_main DESC, created_at ASC', [bookId]);
          const mainBranch = branches[0];
          if (p === null) {
            updates.push('premise_idea_id = ?');
            params.push(null);
            if (row.premise_idea_id) {
              db.run("UPDATE ideas SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'selected'", [now, row.premise_idea_id]);
            }
          } else if (row.premise_idea_id) {
            db.run('UPDATE ideas SET text = ?, updated_at = ? WHERE id = ?', [p, now, row.premise_idea_id]);
          } else if (mainBranch) {
            const ideaId = uuidv7();
            db.run("UPDATE ideas SET status = 'superseded', updated_at = ? WHERE branch_id = ? AND kind = 'book_premise' AND status = 'selected'", [now, mainBranch.id]);
            db.run(
              `INSERT INTO ideas (id, book_id, branch_id, kind, parent_chapter_id, text, status, origin, sort_order, created_at, updated_at)
               VALUES (?, ?, ?, 'book_premise', NULL, ?, 'selected', 'user', 0, ?, ?)`,
              [ideaId, bookId, mainBranch.id, p, now, now],
            );
            updates.push('premise_idea_id = ?');
            params.push(ideaId);
          }
        }
      }
      if (updates.length) {
        updates.push('updated_at = ?');
        params.push(now, bookId);
        db.run(`UPDATE books SET ${updates.join(', ')} WHERE id = ?`, params);
      }
    });
    if (premiseChanged && newPremise) {
      try {
        const res: any = this.ctx.services.covers?.maybeAutoTriggerCover?.(bookId);
        if (res && typeof res.then === 'function') void res.catch(() => {});
      } catch {
        /* auto-cover is best-effort and must never break premise saving */
      }
    }
    return this.getBook(bookId);
  }

  deleteBook(bookId: string) {
    const db = this.db();
    const row = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!row) throw new AppError('not_found', 'Book not found');
    db.run('DELETE FROM books WHERE id = ?', [bookId]);
    // Remove book-owned files (image assets and exports) so they do not linger on disk.
    for (const dir of [
      join(this.ctx.library.imagesDir, bookId),
      join(this.ctx.library.coversDir, bookId),
      join(this.ctx.library.exportsDir, bookId),
    ]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
    return { deleted: true };
  }

  renameBranch(bookId: string, branchId: string, name: string) {
    const db = this.db();
    const branch = db.get<any>('SELECT * FROM branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
    if (!branch) throw new AppError('not_found', 'Branch not found');
    const trimmed = name.trim();
    if (!trimmed) throw new AppError('validation_failed', 'Branch name cannot be empty');
    const dup = db.get<any>('SELECT id FROM branches WHERE book_id = ? AND LOWER(name) = LOWER(?) AND id != ?', [bookId, trimmed, branchId]);
    if (dup) throw new AppError('validation_failed', 'A branch with that name already exists');
    db.run('UPDATE branches SET name = ?, updated_at = ? WHERE id = ?', [trimmed, nowMs(), branchId]);
    return this.listBranches(bookId).find((b) => b.id === branchId);
  }
}
