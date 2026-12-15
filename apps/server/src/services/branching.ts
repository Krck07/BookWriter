import { AppError, nowMs, uuidv7 } from '@bookwriter/shared';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { JobContext } from '../jobs/types';
import { assertBranchOwned, headPosition, parseJson } from './util';

export class BranchService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  /** Draft (staged) worlds have no effective positions and are not copied; refuse to fork mid-staging. */
  private assertWorldCommittedForFork(db: Db, branchId: string): void {
    const profile = db.get<any>('SELECT canon_status, summary FROM world_profiles WHERE branch_id = ?', [branchId]);
    if (!profile || profile.canon_status === 'canon') return;
    const hasStagedContent =
      Boolean(String(profile.summary ?? '').trim()) ||
      Boolean(db.get<any>('SELECT 1 AS x FROM entities WHERE branch_id = ? LIMIT 1', [branchId])) ||
      Boolean(db.get<any>('SELECT 1 AS x FROM threads WHERE branch_id = ? LIMIT 1', [branchId]));
    if (hasStagedContent) {
      throw new AppError('conflict_stale', 'The world is still a draft in staging. Commit it to canon before forking this branch (staged worlds are not copied).');
    }
  }

  startFork(bookId: string, input: { fromBranchId: string; chapterId?: string; orderIndex?: number; name: string; note?: string }) {
    const db = this.db();
    const book = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const source = assertBranchOwned(db, bookId, input.fromBranchId);
    this.assertWorldCommittedForFork(db, source.id);
    const name = input.name.trim();
    if (!name) throw new AppError('validation_failed', 'Branch name is required');
    const dup = db.get<any>('SELECT id FROM branches WHERE book_id = ? AND LOWER(name) = LOWER(?)', [bookId, name]);
    if (dup) throw new AppError('validation_failed', `A branch named "${name}" already exists in this book.`);
    const head = headPosition(db, source.id);
    let k: number;
    let sourceChapterId: string | null = null;
    if (input.chapterId) {
      const ch = db.get<any>('SELECT * FROM chapters WHERE id = ? AND branch_id = ?', [input.chapterId, source.id]);
      if (!ch) throw new AppError('validation_failed', 'Chapter does not belong to the source branch');
      k = ch.order_index;
      sourceChapterId = ch.id;
    } else if (input.orderIndex !== undefined) {
      k = input.orderIndex;
      if (k < 0 || k > head) throw new AppError('validation_failed', `Cannot fork from chapter ${k}; chapter must be between 0 and ${head}`);
      if (k > 0) {
        const ch = db.get<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index = ?', [source.id, k]);
        if (!ch) throw new AppError('validation_failed', `Chapter ${k} does not exist on the source branch`);
        sourceChapterId = ch.id;
      }
    } else {
      throw new AppError('validation_failed', 'Provide chapterId or orderIndex for the fork point');
    }
    if (k > head) throw new AppError('validation_failed', `Cannot fork from chapter ${k}; the branch head is ${head}`);
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind: 'fork_branch_copy',
      lane: 'maintenance',
      payload: { bookId, fromBranchId: source.id, name, note: input.note ?? null, k, sourceChapterId },
      task: 'fork_branch_copy',
      provider: 'local',
      model: null,
      promptTemplate: 'fork_branch_copy',
      promptVersion: 'v1',
      bookId,
      branchId: source.id,
    });
    return { jobId, runId, name, forkedFromOrderIndex: k };
  }

  async handleForkJob(jc: JobContext) {
    const payload = jc.job.payload;
    const db = this.db();
    jc.phase('preparing_context', 'Preparing branch copy…');
    const result = db.tx(() => this.copyBranchInTx(jc, payload as any));
    jc.progress({ stage: 'completed', label: 'Branch created', fraction: 1 });
    return { result, outputJson: result };
  }

  copyBranchInTx(jc: JobContext, payload: { bookId: string; fromBranchId: string; name: string; note?: string | null; k: number; sourceChapterId?: string | null }) {
    const db = this.db();
    const now = nowMs();
    const { bookId, fromBranchId, name, k } = payload;
    const source = db.get<any>('SELECT * FROM branches WHERE id = ? AND book_id = ?', [fromBranchId, bookId]);
    if (!source) throw new AppError('not_found', 'Source branch not found');
    this.assertWorldCommittedForFork(db, fromBranchId);
    const dup = db.get<any>('SELECT id FROM branches WHERE book_id = ? AND LOWER(name) = LOWER(?)', [bookId, name.trim()]);
    if (dup) throw new AppError('validation_failed', `A branch named "${name}" already exists in this book.`);
    const newBranchId = uuidv7();
    const sourceChapter = payload.sourceChapterId ? db.get<any>('SELECT * FROM chapters WHERE id = ?', [payload.sourceChapterId]) : k > 0 ? db.get<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index = ?', [fromBranchId, k]) : null;
    db.run(
      `INSERT INTO branches (id, book_id, name, is_main, parent_branch_id, forked_from_chapter_id, forked_from_order_index, note, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      [newBranchId, bookId, name.trim(), fromBranchId, sourceChapter?.id ?? null, k, payload.note ?? null, now, now],
    );
    // Context pins are user configuration (not derived data): carry them to the new branch.
    let pinsCopied = 0;
    const pins = db.all<any>('SELECT * FROM context_pins WHERE branch_id = ?', [fromBranchId]);
    for (const p of pins) {
      db.run(
        'INSERT INTO context_pins (id, book_id, branch_id, target_kind, target_id, mode, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [uuidv7(), bookId, newBranchId, p.target_kind, p.target_kind === 'note' ? null : (p.target_id ?? null), p.mode, p.note ?? null, p.created_at],
      );
      pinsCopied++;
    }
    jc.progress({ stage: 'copying', label: 'Copying world and canon…', fraction: 0.1 });

    // World profile + canonical profile versions.
    const profile = db.get<any>('SELECT * FROM world_profiles WHERE branch_id = ?', [fromBranchId]);
    if (profile) {
      db.run(
        `INSERT INTO world_profiles (branch_id, book_id, summary, genre, tone, seed_text, seed_guidance_json, canon_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newBranchId, bookId, profile.summary ?? '', profile.genre ?? null, profile.tone ?? null, profile.seed_text ?? null, profile.seed_guidance_json ?? null, profile.canon_status, now, now],
      );
    } else {
      db.run("INSERT INTO world_profiles (branch_id, book_id, summary, canon_status, created_at, updated_at) VALUES (?, ?, '', 'proposed', ?, ?)", [newBranchId, bookId, now, now]);
    }
    const profileVersionMap = new Map<string, string>();
    const profileVersions = db.all<any>('SELECT * FROM world_profile_versions WHERE branch_id = ? AND effective_pos <= ? ORDER BY version_no ASC', [fromBranchId, k]);
    for (const pv of profileVersions) {
      const newId = uuidv7();
      profileVersionMap.set(pv.id, newId);
      db.run(
        `INSERT INTO world_profile_versions (id, branch_id, version_no, effective_pos, summary, genre, tone, source_kind, change_id, origin_run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [newId, newBranchId, pv.version_no, pv.effective_pos, pv.summary ?? '', pv.genre ?? null, pv.tone ?? null, pv.source_kind, pv.created_at],
      );
    }

    // Entities + canonical versions as-of k.
    const sourceEntities = db.all<any>('SELECT * FROM entities WHERE branch_id = ?', [fromBranchId]);
    const copiedEntityIds = new Set<string>();
    const copiedVersionIds = new Set<string>();
    const versionRowsToCopy: any[] = [];
    for (const e of sourceEntities) {
      const versions = db.all<any>(
        "SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? AND effective_pos <= ? AND status IN ('canon','archived','deleted') ORDER BY version_no ASC",
        [fromBranchId, e.id, k],
      );
      if (versions.length) {
        copiedEntityIds.add(e.id);
        versionRowsToCopy.push(...versions);
      }
    }
    for (const e of sourceEntities) {
      if (!copiedEntityIds.has(e.id)) continue;
      db.run('INSERT INTO entities (branch_id, id, type, merged_into_entity_id, created_at) VALUES (?, ?, ?, NULL, ?)', [
        newBranchId,
        e.id,
        e.type,
        e.created_at,
      ]);
    }
    for (const e of sourceEntities) {
      if (!copiedEntityIds.has(e.id)) continue;
      if (e.merged_into_entity_id && copiedEntityIds.has(e.merged_into_entity_id)) {
        db.run('UPDATE entities SET merged_into_entity_id = ? WHERE branch_id = ? AND id = ?', [e.merged_into_entity_id, newBranchId, e.id]);
      }
    }
    for (const v of versionRowsToCopy) {
      copiedVersionIds.add(v.id);
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, change_id, origin_run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [newBranchId, v.id, v.entity_id, v.version_no, v.effective_pos, v.name, v.aliases_json, v.summary, v.details_json, v.status, v.locked_fields_json, v.source_kind, v.change_id ?? null, v.created_at],
      );
    }
    jc.progress({ stage: 'copying', label: 'Copying relations, threads, events…', fraction: 0.25 });

    // Relations active as-of k.
    const rels = db.all<any>('SELECT * FROM relations WHERE branch_id = ? AND canon_status = ? AND effective_pos <= ?', [fromBranchId, 'canon', k]);
    let relationsCopied = 0;
    for (const r of rels) {
      const activeAsOfK = r.removed_pos === null || r.removed_pos > k;
      if (!activeAsOfK) continue;
      if (!copiedEntityIds.has(r.from_entity_id) || !copiedEntityIds.has(r.to_entity_id)) continue;
      db.run(
        `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, change_id, origin_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'canon', ?, NULL, ?, ?, NULL, ?, ?)`,
        [newBranchId, r.id, r.from_entity_id, r.to_entity_id, r.kind, r.description ?? '', r.effective_pos, r.source_kind, r.change_id ?? null, r.created_at, now],
      );
      relationsCopied++;
    }

    // Threads + versions up to k.
    const threads = db.all<any>("SELECT * FROM threads WHERE branch_id = ? AND canon_status = 'canon' AND introduced_pos <= ?", [fromBranchId, k]);
    let threadsCopied = 0;
    for (const t of threads) {
      const versions = db.all<any>('SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ? ORDER BY version_no ASC', [fromBranchId, t.id, k]);
      if (!versions.length) continue;
      db.run('INSERT INTO threads (branch_id, id, canon_status, introduced_pos, created_at) VALUES (?, ?, ?, ?, ?)', [newBranchId, t.id, 'canon', t.introduced_pos, t.created_at]);
      for (const v of versions) {
        db.run(
          `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, change_id, origin_run_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          [newBranchId, v.id, v.thread_id, v.version_no, v.effective_pos, v.title, v.description ?? '', v.state, v.source_kind, v.change_id ?? null, v.created_at],
        );
      }
      threadsCopied++;
    }

    // Chapters 1..k.
    const sourceChapters = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index <= ? ORDER BY order_index ASC', [fromBranchId, k]);
    const chapterMap = new Map<string, string>();
    const sourceChapterIds: string[] = [];
    for (const ch of sourceChapters) {
      const newChapterId = uuidv7();
      chapterMap.set(ch.id, newChapterId);
      sourceChapterIds.push(ch.id);
      db.run(
        `INSERT INTO chapters (id, branch_id, order_index, title, premise, premise_idea_id, beats_json, status, active_revision_id, fork_source_chapter_id, created_at, updated_at, finalized_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        [newChapterId, newBranchId, ch.order_index, ch.title ?? '', ch.premise ?? '', ch.beats_json ?? '[]', ch.status, ch.active_revision_id ?? null, ch.id, ch.created_at, now, ch.finalized_at ?? null],
      );
      const links = db.all<any>('SELECT * FROM chapter_revisions WHERE chapter_id = ? ORDER BY seq ASC', [ch.id]);
      for (const l of links) {
        db.run('INSERT INTO chapter_revisions (id, chapter_id, revision_id, seq, kind, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
          uuidv7(),
          newChapterId,
          l.revision_id,
          l.seq,
          l.kind,
          l.label ?? null,
          l.created_at,
        ]);
      }
    }
    jc.progress({ stage: 'copying', label: 'Copying planning and history…', fraction: 0.45 });

    // Active outlines only.
    const outlines = db.all<any>("SELECT * FROM outlines WHERE branch_id = ? AND status = 'active'", [fromBranchId]);
    let outlinesCopied = 0;
    for (const o of outlines) {
      db.run(
        `INSERT INTO outlines (id, book_id, branch_id, kind, content_json, content_md, status, origin, origin_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?)`,
        [uuidv7(), bookId, newBranchId, o.kind, o.content_json ?? null, o.content_md ?? '', o.origin, now, now],
      );
      outlinesCopied++;
    }

    // Accepted change sets/changes for copied chapters (audit) + change id remap.
    const oldChangeToNew = new Map<string, string>();
    if (sourceChapterIds.length) {
      const placeholders = sourceChapterIds.map(() => '?').join(',');
      const sets = db.all<any>(
        `SELECT * FROM change_sets WHERE branch_id = ? AND scope = 'chapter_canon' AND status IN ('accepted','partially_accepted') AND chapter_id IN (${placeholders})`,
        [fromBranchId, ...sourceChapterIds],
      );
      for (const s of sets) {
        const newSetId = uuidv7();
        db.run(
          `INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, thread_id, status, summary, origin_run_id, created_at, decided_at)
           VALUES (?, ?, ?, ?, 'chapter_canon', ?, ?, NULL, ?, ?, NULL, ?, ?)`,
          [newSetId, bookId, newBranchId, chapterMap.get(s.chapter_id) ?? null, s.target_pos, s.base_revision_id ?? null, s.status, s.summary ?? '', s.created_at, s.decided_at ?? null],
        );
        const changes = db.all<any>('SELECT * FROM changes WHERE change_set_id = ? ORDER BY seq ASC', [s.id]);
        const changeIdMap = new Map<string, string>();
        for (const c of changes) {
          const newChangeId = uuidv7();
          oldChangeToNew.set(c.id, newChangeId);
          changeIdMap.set(c.id, newChangeId);
        }
        for (const c of changes) {
          db.run(
            `INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_version_id, base_hash, confidence, rationale, excerpt, status, decided_at, resulting_version_id, resulting_record_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              changeIdMap.get(c.id)!,
              newSetId,
              c.seq,
              c.op,
              c.target_kind,
              c.target_id ?? null,
              c.before_json ?? null,
              c.after_json ?? null,
              c.base_version_id ?? null,
              c.base_hash ?? null,
              c.confidence ?? null,
              c.rationale ?? null,
              c.excerpt ?? null,
              c.status,
              c.decided_at ?? null,
              c.resulting_version_id ?? null,
              c.resulting_record_id ?? null,
              c.created_at,
            ],
          );
        }
      }
    }
    // Timeline events position <= k (including soft-deleted <= k).
    const events = db.all<any>('SELECT * FROM timeline_events WHERE branch_id = ? AND position <= ? ORDER BY position ASC, created_at ASC', [fromBranchId, k]);
    let eventsCopied = 0;
    for (const ev of events) {
      const participants: string[] = parseJson<string[]>(ev.participants_json, []).filter((id) => copiedEntityIds.has(id));
      const deletedPos = ev.deleted_pos !== null && ev.deleted_pos <= k ? ev.deleted_pos : null;
      const mappedChapter = ev.chapter_id && chapterMap.has(ev.chapter_id) ? chapterMap.get(ev.chapter_id)! : null;
      db.run(
        `INSERT INTO timeline_events (branch_id, id, chapter_id, position, title, summary, participants_json, details_json, deleted_pos, source_kind, change_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newBranchId, ev.id, mappedChapter ?? ev.chapter_id ?? null, ev.position, ev.title, ev.summary ?? '', JSON.stringify(participants), ev.details_json ?? '{}', deletedPos, ev.source_kind, ev.change_id ?? null, ev.created_at, now],
      );
      eventsCopied++;
    }

    // Remap change provenance to the copied change rows. Runs AFTER timeline events are copied;
    // any change_id that was not copied (e.g. world_canon change sets are branch-scoped and not
    // copied) is nulled so no row references another branch's change record.
    const newChangeIds = [...oldChangeToNew.values()];
    for (const [oldId, newId] of oldChangeToNew) {
      for (const table of ['entity_versions', 'relations', 'thread_versions', 'timeline_events']) {
        db.run(`UPDATE ${table} SET change_id = ? WHERE branch_id = ? AND change_id = ?`, [newId, newBranchId, oldId]);
      }
    }
    for (const table of ['entity_versions', 'relations', 'thread_versions', 'timeline_events']) {
      if (newChangeIds.length) {
        db.run(`UPDATE ${table} SET change_id = NULL WHERE branch_id = ? AND change_id IS NOT NULL AND change_id NOT IN (${newChangeIds.map(() => '?').join(',')})`, [newBranchId, ...newChangeIds]);
      } else {
        db.run(`UPDATE ${table} SET change_id = NULL WHERE branch_id = ? AND change_id IS NOT NULL`, [newBranchId]);
      }
    }

    // Mention links for active revisions of copied chapters.
    let mentionsCopied = 0;
    for (const ch of sourceChapters) {
      if (!ch.active_revision_id) continue;
      const links = db.all<any>('SELECT * FROM mention_links WHERE chapter_id = ? AND revision_id = ?', [ch.id, ch.active_revision_id]);
      for (const ml of links) {
        if (ml.entity_id && !copiedEntityIds.has(ml.entity_id)) continue;
        db.run(
          `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, origin_run_id, created_at, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          [uuidv7(), bookId, newBranchId, chapterMap.get(ch.id)!, ml.revision_id, ml.block_id, ml.start_offset, ml.end_offset, ml.mention_text, ml.entity_id ?? null, ml.confidence, ml.method === 'user' ? 'user' : ml.method, ml.status, ml.created_at, ml.decided_at ?? null],
        );
        mentionsCopied++;
      }
    }

    // Completed scene insert images for copied chapters (new IDs, shared files).
    let imagesCopied = 0;
    for (const ch of sourceChapters) {
      const imgs = db.all<any>("SELECT * FROM images WHERE chapter_id = ? AND kind = 'scene_insert' AND status = 'completed'", [ch.id]);
      for (const img of imgs) {
        db.run(
          `INSERT INTO images (id, book_id, branch_id, kind, chapter_id, entity_id, anchor_json, provider, model, prompt, negative_prompt, params_json, file_path, mime, width, height, status, job_id, usage_json, error_json, created_at, completed_at, archived_at)
           VALUES (?, ?, ?, 'scene_insert', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', NULL, ?, NULL, ?, ?, ?)`,
          [uuidv7(), bookId, newBranchId, chapterMap.get(ch.id)!, img.anchor_json ?? null, img.provider, img.model ?? null, img.prompt ?? null, img.negative_prompt ?? null, img.params_json ?? '{}', img.file_path ?? null, img.mime ?? null, img.width ?? null, img.height ?? null, img.usage_json ?? null, img.created_at, img.completed_at ?? null, img.archived_at ?? null],
        );
        imagesCopied++;
      }
    }

    // Branch-scoped embeddings for copied owners (chunk/memory embeddings stay shared).
    let embeddingsCopied = 0;
    const embRows = db.all<any>(
      "SELECT * FROM embeddings WHERE branch_id = ? AND owner_kind IN ('entity_version','relation','thread_version','timeline_event','world_profile')",
      [fromBranchId],
    );
    const copiedRelIds = new Set(rels.filter((r) => r.removed_pos === null || r.removed_pos > k).map((r) => r.id));
    const copiedThreadVersionIds = new Set(
      threads.flatMap((t) => db.all<any>('SELECT id FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ?', [fromBranchId, t.id, k]).map((v) => v.id)),
    );
    const copiedEventIds = new Set(events.map((e) => e.id));
    for (const em of embRows) {
      let ownerId: string | null = null;
      if (em.owner_kind === 'entity_version' && copiedVersionIds.has(em.owner_id)) ownerId = em.owner_id;
      else if (em.owner_kind === 'relation' && copiedRelIds.has(em.owner_id)) ownerId = em.owner_id;
      else if (em.owner_kind === 'thread_version' && copiedThreadVersionIds.has(em.owner_id)) ownerId = em.owner_id;
      else if (em.owner_kind === 'timeline_event' && copiedEventIds.has(em.owner_id)) ownerId = em.owner_id;
      else if (em.owner_kind === 'world_profile') ownerId = profileVersionMap.get(em.owner_id) ?? null;
      if (!ownerId) continue;
      db.run(
        'INSERT INTO embeddings (id, book_id, branch_id, owner_kind, owner_id, model, dim, content_hash, vector, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [uuidv7(), bookId, newBranchId, em.owner_kind, ownerId, em.model, em.dim, em.content_hash, em.vector, now],
      );
      embeddingsCopied++;
    }

    // FTS entity rows for copied canon versions.
    for (const v of versionRowsToCopy) {
      if (v.status !== 'canon') continue;
      const ftsRows = db.all<any>('SELECT * FROM fts_entities WHERE branch_id = ? AND version_id = ?', [fromBranchId, v.id]);
      for (const f of ftsRows) {
        db.run('INSERT INTO fts_entities (branch_id, entity_id, version_id, name, aliases, summary, details_text) VALUES (?, ?, ?, ?, ?, ?, ?)', [
          newBranchId,
          f.entity_id,
          f.version_id,
          f.name,
          f.aliases,
          f.summary,
          f.details_text,
        ]);
      }
    }

    jc.progress({ stage: 'copying', label: 'Finalizing branch…', fraction: 0.9 });
    return {
      branchId: newBranchId,
      name: name.trim(),
      forkedFromBranchId: fromBranchId,
      forkedFromOrderIndex: k,
      chaptersCopied: sourceChapters.length,
      entitiesCopied: copiedEntityIds.size,
      entityVersionsCopied: versionRowsToCopy.length,
      relationsCopied,
      threadsCopied,
      eventsCopied,
      outlinesCopied,
      mentionsCopied,
      imagesCopied,
      embeddingsCopied,
      pinsCopied,
    };
  }
}
