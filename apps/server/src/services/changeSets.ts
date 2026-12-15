import {
  AppError,
  ENTITY_TYPES,
  nowMs,
  uuidv7,
  type ChangeOp,
  type ChangeSetScope,
  type ChangeTargetKind,
  type EntityType,
} from '@bookwriter/shared';
import {
  diffRecords,
  lockedPathsChanged,
  stripLockedPaths,
  normalizeAliases,
} from '@bookwriter/core';
import type { Db } from '../db';
import type { AppContext } from '../context';
import { indexEntityVersionFts } from './fts';
import {
  absHashOrRecord,
  assertBranchOwned,
  entityPayload,
  headPosition,
  mapRelationRow,
  mapThreadVersionRow,
  mapTimelineEventRow,
  nowPosition,
  parseJson,
  relationPayload,
  threadPayload,
  timelinePayload,
} from './util';

export interface ChangeSetRow {
  id: string;
  bookId: string;
  branchId: string;
  chapterId: string | null;
  scope: ChangeSetScope;
  targetPos: number;
  baseRevisionId: string | null;
  threadId: string | null;
  status: string;
  summary: string;
  originRunId: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface ChangeRow {
  id: string;
  changeSetId: string;
  seq: number;
  op: ChangeOp;
  targetKind: ChangeTargetKind;
  targetId: string | null;
  before: any;
  after: any;
  beforeJson: string | null;
  afterJson: string | null;
  baseVersionId: string | null;
  baseHash: string | null;
  confidence: number | null;
  rationale: string | null;
  excerpt: string | null;
  status: string;
  decidedAt: number | null;
  resultingVersionId: string | null;
  resultingRecordId: string | null;
  createdAt: number;
}

export function mapChangeSet(row: any): ChangeSetRow {
  return {
    id: row.id,
    bookId: row.book_id,
    branchId: row.branch_id,
    chapterId: row.chapter_id ?? null,
    scope: row.scope,
    targetPos: row.target_pos,
    baseRevisionId: row.base_revision_id ?? null,
    threadId: row.thread_id ?? null,
    status: row.status,
    summary: row.summary ?? '',
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
  };
}

export function mapChangeRow(row: any): ChangeRow {
  return {
    id: row.id,
    changeSetId: row.change_set_id,
    seq: row.seq,
    op: row.op,
    targetKind: row.target_kind,
    targetId: row.target_id ?? null,
    before: parseJson(row.before_json, null),
    after: parseJson(row.after_json, null),
    beforeJson: row.before_json ?? null,
    afterJson: row.after_json ?? null,
    baseVersionId: row.base_version_id ?? null,
    baseHash: row.base_hash ?? null,
    confidence: row.confidence ?? null,
    rationale: row.rationale ?? null,
    excerpt: row.excerpt ?? null,
    status: row.status,
    decidedAt: row.decided_at ?? null,
    resultingVersionId: row.resulting_version_id ?? null,
    resultingRecordId: row.resulting_record_id ?? null,
    createdAt: row.created_at,
  };
}

class ConflictSignal extends Error {
  constructor(public changeId: string, message: string) {
    super(message);
  }
}

export class ChangeSetService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  verifyBook(id: string, bookId?: string): ChangeSetRow {
    const row = this.db().get<any>('SELECT * FROM change_sets WHERE id = ?', [id]);
    if (!row) throw new AppError('not_found', 'Change set not found');
    if (bookId && row.book_id !== bookId) throw new AppError('not_found', 'Change set not found');
    return mapChangeSet(row);
  }

  listChangeSets(bookId: string, branchId: string, opts: { status?: string; scope?: string; chapterId?: string; includeChanges?: boolean } = {}) {
    assertBranchOwned(this.db(), bookId, branchId);
    const where: string[] = ['book_id = ?', 'branch_id = ?'];
    const params: any[] = [bookId, branchId];
    if (opts.status && opts.status !== 'all' && opts.status !== 'history') {
      where.push('status = ?');
      params.push(opts.status);
    } else if (opts.status === 'history') {
      where.push("status IN ('accepted','rejected','superseded','partially_accepted','conflict')");
    }
    if (opts.scope) {
      where.push('scope = ?');
      params.push(opts.scope);
    }
    if (opts.chapterId) {
      where.push('chapter_id = ?');
      params.push(opts.chapterId);
    }
    const rows = this.db().all<any>(`SELECT * FROM change_sets WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`, params);
    return rows.map((r) => {
      const set = mapChangeSet(r);
      const counts = this.db().all<any>('SELECT status, COUNT(*) AS c FROM changes WHERE change_set_id = ? GROUP BY status', [r.id]);
      const countMap: Record<string, number> = {};
      for (const c of counts) countMap[c.status] = c.c;
      if (opts.includeChanges) {
        const rows = this.db().all<any>('SELECT * FROM changes WHERE change_set_id = ? ORDER BY seq ASC', [r.id]);
        const changes = rows.map((row) => {
          const ch = mapChangeRow(row);
          const diffs = diffRecords(ch.before ?? {}, ch.after ?? {});
          const lockedFields: string[] = ch.targetKind === 'entity' && ch.before?.lockedFields ? ch.before.lockedFields : [];
          return { ...ch, diffs, lockedFields };
        });
        return { ...set, counts: countMap, changes };
      }
      return { ...set, counts: countMap };
    });
  }

  getChangeSet(id: string, bookId?: string) {
    const set = this.verifyBook(id, bookId);
    const rows = this.db().all<any>('SELECT * FROM changes WHERE change_set_id = ? ORDER BY seq ASC', [id]);
    const changes = rows.map((r) => {
      const ch = mapChangeRow(r);
      const diffs = diffRecords(ch.before ?? {}, ch.after ?? {});
      const lockedFields: string[] = ch.targetKind === 'entity' && ch.before?.lockedFields ? ch.before.lockedFields : [];
      return { ...ch, diffs, lockedFields };
    });
    return { ...set, changes };
  }

  /** Latest stored record payload for conflict detection, matching the change before_json format. */
  resolveBaseline(scope: ChangeSetScope, branchId: string, targetKind: ChangeTargetKind, targetId: string | null, cutoff: number): any {
    const db = this.db();
    if (targetKind === 'world_profile') {
      if (scope === 'world_draft') {
        const p = db.get<any>('SELECT summary, genre, tone FROM world_profiles WHERE branch_id = ?', [branchId]);
        return p ? { summary: p.summary ?? '', genre: p.genre ?? '', tone: p.tone ?? '' } : null;
      }
      const v = db.get<any>(
        'SELECT summary, genre, tone FROM world_profile_versions WHERE branch_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
        [branchId, cutoff],
      );
      if (v) return { summary: v.summary ?? '', genre: v.genre ?? '', tone: v.tone ?? '' };
      if (Number.isFinite(cutoff)) {
        const p = db.get<any>("SELECT summary, genre, tone, canon_status FROM world_profiles WHERE branch_id = ?", [branchId]);
        if (p && p.canon_status === 'canon' && cutoff >= 0) return { summary: p.summary ?? '', genre: p.genre ?? '', tone: p.tone ?? '' };
      }
      return null;
    }
    if (scope === 'world_draft') {
      if (targetKind === 'entity') {
        if (!targetId) return null;
        const v = db.get<any>(
          'SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
          [branchId, targetId],
        );
        if (!v || v.status !== 'proposed') return null;
        return entityPayload({ ...v, aliases: parseJson(v.aliases_json, []), details: parseJson(v.details_json, {}), lockedFields: parseJson(v.locked_fields_json, []) });
      }
      if (targetKind === 'relation') {
        if (!targetId) return null;
        const r = db.get<any>("SELECT * FROM relations WHERE branch_id = ? AND id = ? AND canon_status = 'proposed' AND removed_pos IS NULL", [branchId, targetId]);
        return r ? relationPayload(r) : null;
      }
      if (targetKind === 'thread') {
        if (!targetId) return null;
        const t = db.get<any>("SELECT * FROM threads WHERE branch_id = ? AND id = ? AND canon_status = 'proposed'", [branchId, targetId]);
        if (!t) return null;
        const v = db.get<any>('SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1', [branchId, targetId]);
        return v ? threadPayload(v) : null;
      }
      return null;
    }
    // Canon scopes (world_canon: cutoff Infinity; chapter_canon: cutoff = targetPos - 1).
    const isCurrent = !Number.isFinite(cutoff);
    if (targetKind === 'entity') {
      if (!targetId) return null;
      const v = db.get<any>(
        'SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
        [branchId, targetId, cutoff],
      );
      if (!v || v.status !== 'canon') return null;
      return entityPayload({ ...v, aliases: parseJson(v.aliases_json, []), details: parseJson(v.details_json, {}), lockedFields: parseJson(v.locked_fields_json, []) });
    }
    if (targetKind === 'relation') {
      if (!targetId) return null;
      const r = db.get<any>(
        `SELECT * FROM relations WHERE branch_id = ? AND id = ? AND canon_status = 'canon' AND effective_pos <= ?
         AND (removed_pos IS NULL OR removed_pos > ?) LIMIT 1`,
        [branchId, targetId, cutoff, cutoff],
      );
      return r ? relationPayload(r) : null;
    }
    if (targetKind === 'thread') {
      if (!targetId) return null;
      const t = db.get<any>("SELECT * FROM threads WHERE branch_id = ? AND id = ? AND canon_status = 'canon' AND introduced_pos <= ?", [branchId, targetId, cutoff]);
      if (!t) return null;
      const v = db.get<any>(
        'SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
        [branchId, targetId, cutoff],
      );
      return v ? threadPayload(v) : null;
    }
    if (targetKind === 'timeline_event') {
      if (!targetId) return null;
      const e = db.get<any>(
        'SELECT * FROM timeline_events WHERE branch_id = ? AND id = ? AND position <= ? AND (deleted_pos IS NULL OR deleted_pos > ?)',
        [branchId, targetId, cutoff, cutoff],
      );
      return e ? timelinePayload({ ...e, participants: parseJson(e.participants_json, []), details: parseJson(e.details_json, {}) }) : null;
    }
    return null;
  }

  private baselineCutoff(set: ChangeSetRow): number {
    if (set.scope === 'world_draft') return 0;
    if (set.scope === 'world_canon') return Number.POSITIVE_INFINITY;
    return Math.max(0, set.targetPos - 1);
  }

  private effectivePosition(set: ChangeSetRow, branchId: string): number {
    if (set.scope === 'world_draft') return 0;
    if (set.scope === 'chapter_canon') return set.targetPos;
    const head = headPosition(this.db(), branchId);
    const nowPos = nowPosition(this.db(), branchId);
    return Math.max(set.targetPos, nowPos);
  }

  recomputeSetStatus(setId: string): string {
    const db = this.db();
    const rows = db.all<{ status: string }>('SELECT status FROM changes WHERE change_set_id = ?', [setId]);
    const counts: Record<string, number> = { pending: 0, accepted: 0, rejected: 0, conflict: 0, superseded: 0 };
    for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const total = rows.length;
    let status: string;
    if (total > 0 && counts.superseded === total) status = 'superseded';
    else if (counts.pending > 0) status = counts.accepted + counts.rejected + counts.conflict + counts.superseded > 0 ? 'partially_accepted' : 'pending';
    else if (counts.conflict > 0) status = 'conflict';
    else if (counts.accepted > 0 && counts.rejected === 0 && counts.superseded === 0) status = 'accepted';
    else if (counts.rejected > 0 && counts.accepted === 0 && counts.superseded === 0) status = 'rejected';
    else if (counts.accepted > 0) status = 'partially_accepted';
    else if (total === 0) status = 'accepted';
    else if (counts.rejected > 0) status = 'rejected';
    else status = 'pending';
    const decidedAt = counts.pending === 0 ? nowMs() : null;
    db.run('UPDATE change_sets SET status = ?, decided_at = ? WHERE id = ?', [status, decidedAt, setId]);
    return status;
  }

  /** Marks pending chapter_canon sets obsolete when the active revision changes. */
  supersedeChapterSets(chapterId: string, newRevisionId: string | null): number {
    const db = this.db();
    const sets = db.all<any>(
      "SELECT id FROM change_sets WHERE chapter_id = ? AND scope = 'chapter_canon' AND status IN ('pending','partially_accepted','conflict') AND (base_revision_id IS NULL OR base_revision_id != ?)",
      [chapterId, newRevisionId ?? '__none__'],
    );
    const now = nowMs();
    for (const s of sets) {
      db.run("UPDATE changes SET status = 'superseded', decided_at = ? WHERE change_set_id = ? AND status = 'pending'", [now, s.id]);
      this.recomputeSetStatus(s.id);
      // supersedeSet helper sets superseded explicitly if no other pending; keep consistent:
      db.run("UPDATE change_sets SET status = 'superseded', decided_at = COALESCE(decided_at, ?) WHERE id = ? AND status IN ('pending','partially_accepted','conflict')", [now, s.id]);
    }
    return sets.length;
  }

  supersedeAllPendingChapterSets(chapterId: string): number {
    const db = this.db();
    const sets = db.all<any>("SELECT id FROM change_sets WHERE chapter_id = ? AND scope = 'chapter_canon' AND status IN ('pending','partially_accepted','conflict')", [chapterId]);
    const now = nowMs();
    for (const s of sets) {
      db.run("UPDATE changes SET status = 'superseded', decided_at = ? WHERE change_set_id = ? AND status = 'pending'", [now, s.id]);
      db.run("UPDATE change_sets SET status = 'superseded', decided_at = ? WHERE id = ?", [now, s.id]);
    }
    return sets.length;
  }

  /** Applies a single pending change inside an existing transaction. Throws ConflictSignal on baseline mismatch. */
  private applySingleChangeInTx(set: ChangeSetRow, change: ChangeRow): ChangeRow {
    const db = this.db();
    const now = nowMs();
    const branchId = set.branchId;
    const cutoff = this.baselineCutoff(set);
    const baseline = this.resolveBaseline(set.scope, branchId, change.targetKind, change.targetId, cutoff);
    const baseHash = change.baseHash ?? absHashOrRecord(change.before);
    if (absHashOrRecord(baseline) !== baseHash) {
      throw new ConflictSignal(change.id, 'The target has changed since this proposal was created.');
    }
    const after = change.after;
    const before = change.before;
    if (change.op !== 'delete' && change.targetKind !== 'world_profile') {
      if (!after || typeof after !== 'object') throw new AppError('validation_failed', 'Change is missing its proposed value');
    }
    const effectivePos = this.effectivePosition(set, branchId);
    const sourceKind =
      set.scope === 'world_draft'
        ? 'ai_world_assist'
        : set.scope === 'world_canon'
          ? 'ai_world_assist'
          : 'ai_chapter_change';
    let resultingVersionId: string | null = null;
    let resultingRecordId: string | null = change.targetId;
    const targetId = change.targetId;

    // Reset outcome fields; updated below.
    try {
      if (change.targetKind === 'entity') {
        if (change.op === 'add') {
          if (!targetId) throw new AppError('validation_failed', 'Entity add is missing preallocated target ID');
          const type = after.type as EntityType;
          if (!ENTITY_TYPES.includes(type)) throw new AppError('validation_failed', `Invalid entity type "${String(after.type)}"`);
          if (typeof after.name !== 'string' || !after.name.trim()) throw new AppError('validation_failed', 'Entity add requires a name');
          const aliases = normalizeAliases(after.aliases);
          const details = sanitizeDetails(after.details);
          const lockedFields = Array.isArray(after.lockedFields) ? after.lockedFields.map(String) : [];
          const versionId = uuidv7();
          if (set.scope === 'world_draft') {
            const exists = db.get<any>('SELECT 1 AS x FROM entities WHERE branch_id = ? AND id = ?', [branchId, targetId]);
            if (exists) throw new AppError('conflict_stale', 'Entity ID already exists');
            db.run('INSERT INTO entities (branch_id, id, type, created_at) VALUES (?, ?, ?, ?)', [branchId, targetId, type, now]);
            db.run(
              `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, change_id, origin_run_id, created_at)
               VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)`,
              [branchId, versionId, targetId, String(after.name).trim(), JSON.stringify(aliases), String(after.summary ?? ''), JSON.stringify(details), JSON.stringify(lockedFields), 'ai_world_assist', change.id, set.originRunId, now],
            );
          } else {
            const exists = db.get<any>('SELECT 1 AS x FROM entities WHERE branch_id = ? AND id = ?', [branchId, targetId]);
            if (exists) throw new AppError('conflict_stale', 'Entity ID already exists');
            db.run('INSERT INTO entities (branch_id, id, type, created_at) VALUES (?, ?, ?, ?)', [branchId, targetId, type, now]);
            db.run(
              `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, change_id, origin_run_id, created_at)
               VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'canon', ?, ?, ?, ?, ?)`,
              [branchId, versionId, targetId, effectivePos, String(after.name).trim(), JSON.stringify(aliases), String(after.summary ?? ''), JSON.stringify(details), JSON.stringify(lockedFields), sourceKind, change.id, set.originRunId, now],
            );
            indexEntityVersionFts(db, {
              branch_id: branchId, id: versionId, entity_id: targetId, status: 'canon', name: String(after.name).trim(),
              aliases_json: JSON.stringify(aliases), summary: String(after.summary ?? ''), details_json: JSON.stringify(details),
            });
          }
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        } else if (change.op === 'update') {
          if (!targetId) throw new AppError('validation_failed', 'Entity update missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Entity no longer exists');
          const lockedFields: string[] = baseline.lockedFields ?? [];
          const compareBefore = { name: baseline.name, aliases: baseline.aliases, summary: baseline.summary, details: baseline.details };
          const compareAfter = { name: after.name, aliases: after.aliases, summary: after.summary, details: after.details };
          const violations = lockedPathsChanged(compareBefore, compareAfter, lockedFields);
          if (violations.length) {
            throw new AppError('locked_field', `AI change would modify locked field(s): ${violations.join(', ')}`, { details: { lockedFields: violations } });
          }
          const aliases = normalizeAliases(after.aliases);
          const details = sanitizeDetails(after.details);
          const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, targetId]);
          const versionNo = (maxRow?.m ?? 0) + 1;
          const versionId = uuidv7();
          const status = set.scope === 'world_draft' ? 'proposed' : 'canon';
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run(
            `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [branchId, versionId, targetId, versionNo, pos, String(after.name).trim(), JSON.stringify(aliases), String(after.summary ?? ''), JSON.stringify(details), status, JSON.stringify(Array.isArray(after.lockedFields) ? after.lockedFields : lockedFields), sourceKind, change.id, set.originRunId, now],
          );
          if (status === 'canon') {
            indexEntityVersionFts(db, {
              branch_id: branchId, id: versionId, entity_id: targetId, status: 'canon', name: String(after.name).trim(),
              aliases_json: JSON.stringify(aliases), summary: String(after.summary ?? ''), details_json: JSON.stringify(details),
            });
          }
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        } else if (change.op === 'delete') {
          if (!targetId) throw new AppError('validation_failed', 'Entity delete missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Entity no longer exists');
          if ((baseline.lockedFields ?? []).length) {
            throw new AppError('locked_field', 'Entity has locked fields; unlock them before accepting an AI deletion.', { details: { lockedFields: baseline.lockedFields } });
          }
          const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, targetId]);
          const versionNo = (maxRow?.m ?? 0) + 1;
          const versionId = uuidv7();
          const status = set.scope === 'world_draft' ? 'proposed' : 'canon';
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run(
            `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [branchId, versionId, targetId, versionNo, pos, baseline.name, JSON.stringify(baseline.aliases ?? []), baseline.summary ?? '', JSON.stringify(baseline.details ?? {}), status === 'proposed' ? 'deleted' : 'deleted', JSON.stringify(baseline.lockedFields ?? []), sourceKind, change.id, set.originRunId, now],
          );
          if (set.scope === 'world_draft') {
            db.run('DELETE FROM relations WHERE branch_id = ? AND canon_status = ? AND (from_entity_id = ? OR to_entity_id = ?)', [branchId, 'proposed', targetId, targetId]);
          } else {
            db.run(
              "UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND canon_status = 'canon' AND removed_pos IS NULL AND (from_entity_id = ? OR to_entity_id = ?)",
              [effectivePos, now, branchId, targetId, targetId],
            );
          }
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        }
      } else if (change.targetKind === 'relation') {
        if (change.op === 'add') {
          if (!targetId) throw new AppError('validation_failed', 'Relation add missing target ID');
          const p = after;
          if (!p.fromEntityId || !p.toEntityId || !p.kind) throw new AppError('validation_failed', 'Relation add requires fromEntityId, toEntityId and kind');
          assertEntityExistsInScope(db, branchId, p.fromEntityId, set.scope === 'world_draft' ? null : effectivePos);
          assertEntityExistsInScope(db, branchId, p.toEntityId, set.scope === 'world_draft' ? null : effectivePos);
          const status = set.scope === 'world_draft' ? 'proposed' : 'canon';
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run(
            `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, change_id, origin_run_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
            [branchId, targetId, p.fromEntityId, p.toEntityId, String(p.kind).slice(0, 64), String(p.description ?? ''), status, pos, sourceKind, change.id, set.originRunId, now, now],
          );
          resultingRecordId = targetId;
        } else if (change.op === 'update') {
          if (!targetId) throw new AppError('validation_failed', 'Relation update missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Relation no longer exists');
          const p = after;
          assertEntityExistsInScope(db, branchId, p.fromEntityId, set.scope === 'world_draft' ? null : effectivePos);
          assertEntityExistsInScope(db, branchId, p.toEntityId, set.scope === 'world_draft' ? null : effectivePos);
          if (set.scope === 'world_draft') {
            db.run(
              "UPDATE relations SET from_entity_id = ?, to_entity_id = ?, kind = ?, description = ?, updated_at = ? WHERE branch_id = ? AND id = ? AND canon_status = 'proposed'",
              [p.fromEntityId, p.toEntityId, String(p.kind).slice(0, 64), String(p.description ?? ''), now, branchId, targetId],
            );
            resultingRecordId = targetId;
          } else {
            db.run("UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ? AND removed_pos IS NULL", [effectivePos, now, branchId, targetId]);
            const newId = uuidv7();
            db.run(
              `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, change_id, origin_run_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'canon', ?, NULL, ?, ?, ?, ?, ?)`,
              [branchId, newId, p.fromEntityId, p.toEntityId, String(p.kind).slice(0, 64), String(p.description ?? ''), effectivePos, sourceKind, change.id, set.originRunId, now, now],
            );
            resultingRecordId = newId;
          }
        } else {
          if (!targetId) throw new AppError('validation_failed', 'Relation delete missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Relation no longer exists');
          if (set.scope === 'world_draft') {
            db.run("DELETE FROM relations WHERE branch_id = ? AND id = ? AND canon_status = 'proposed'", [branchId, targetId]);
          } else {
            db.run("UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ? AND removed_pos IS NULL", [effectivePos, now, branchId, targetId]);
          }
          resultingRecordId = targetId;
        }
      } else if (change.targetKind === 'thread') {
        if (change.op === 'add') {
          if (!targetId) throw new AppError('validation_failed', 'Thread add missing target ID');
          if (typeof after.title !== 'string' || !after.title.trim()) throw new AppError('validation_failed', 'Thread add requires a title');
          const state = ['open', 'resolved', 'abandoned'].includes(after.state) ? after.state : 'open';
          const status = set.scope === 'world_draft' ? 'proposed' : 'canon';
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run('INSERT INTO threads (branch_id, id, canon_status, introduced_pos, created_at) VALUES (?, ?, ?, ?, ?)', [branchId, targetId, status, pos, now]);
          const versionId = uuidv7();
          db.run(
            `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [branchId, versionId, targetId, pos, String(after.title).trim(), String(after.description ?? ''), state, sourceKind, change.id, set.originRunId, now],
          );
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        } else if (change.op === 'update') {
          if (!targetId) throw new AppError('validation_failed', 'Thread update missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Thread no longer exists');
          const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM thread_versions WHERE branch_id = ? AND thread_id = ?', [branchId, targetId]);
          const versionNo = (maxRow?.m ?? 0) + 1;
          const versionId = uuidv7();
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run(
            `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [branchId, versionId, targetId, versionNo, pos, String(after.title ?? baseline.title).trim(), String(after.description ?? baseline.description ?? ''), ['open', 'resolved', 'abandoned'].includes(after.state) ? after.state : baseline.state, sourceKind, change.id, set.originRunId, now],
          );
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        } else {
          if (!targetId) throw new AppError('validation_failed', 'Thread delete missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Thread no longer exists');
          const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM thread_versions WHERE branch_id = ? AND thread_id = ?', [branchId, targetId]);
          const versionNo = (maxRow?.m ?? 0) + 1;
          const versionId = uuidv7();
          const pos = set.scope === 'world_draft' ? 0 : effectivePos;
          db.run(
            `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'abandoned', ?, ?, ?, ?)`,
            [branchId, versionId, targetId, versionNo, pos, baseline.title, baseline.description ?? '', sourceKind, change.id, set.originRunId, now],
          );
          resultingVersionId = versionId;
          resultingRecordId = targetId;
        }
      } else if (change.targetKind === 'timeline_event') {
        if (set.scope === 'world_draft') {
          throw new AppError('validation_failed', 'Timeline events are not supported in world draft proposals');
        }
        const chapterId = set.chapterId ?? null;
        if (change.op === 'add') {
          if (!targetId) throw new AppError('validation_failed', 'Timeline event add missing target ID');
          if (!after.title) throw new AppError('validation_failed', 'Timeline event requires a title');
          db.run(
            `INSERT INTO timeline_events (branch_id, id, chapter_id, position, title, summary, participants_json, details_json, deleted_pos, source_kind, change_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
            [branchId, targetId, chapterId, effectivePos, String(after.title), String(after.summary ?? ''), JSON.stringify(after.participants ?? []), JSON.stringify(after.details ?? {}), sourceKind === 'ai_world_assist' ? 'manual' : sourceKind, change.id, now, now],
          );
          resultingRecordId = targetId;
        } else if (change.op === 'update') {
          if (!targetId) throw new AppError('validation_failed', 'Timeline event update missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Timeline event no longer exists');
          const old = db.get<any>('SELECT * FROM timeline_events WHERE branch_id = ? AND id = ?', [branchId, targetId]);
          if (!old) throw new AppError('conflict_stale', 'Timeline event no longer exists');
          db.run('UPDATE timeline_events SET deleted_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ?', [effectivePos, now, branchId, targetId]);
          const newId = uuidv7();
          db.run(
            `INSERT INTO timeline_events (branch_id, id, chapter_id, position, title, summary, participants_json, details_json, deleted_pos, source_kind, change_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
            [branchId, newId, old.chapter_id ?? chapterId, old.position, String(after.title ?? baseline.title), String(after.summary ?? baseline.summary ?? ''), JSON.stringify(after.participants ?? baseline.participants ?? []), JSON.stringify(after.details ?? baseline.details ?? {}), sourceKind === 'ai_world_assist' ? 'manual' : sourceKind, change.id, now, now],
          );
          resultingRecordId = newId;
        } else {
          if (!targetId) throw new AppError('validation_failed', 'Timeline event delete missing target ID');
          if (!baseline) throw new AppError('conflict_stale', 'Timeline event no longer exists');
          db.run('UPDATE timeline_events SET deleted_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ?', [effectivePos, now, branchId, targetId]);
          resultingRecordId = targetId;
        }
      } else if (change.targetKind === 'world_profile') {
        if (change.op !== 'update') throw new AppError('validation_failed', 'World profile only supports update changes');
        const summary = String(after.summary ?? baseline?.summary ?? '');
        const genre = after.genre === null || after.genre === undefined ? (baseline?.genre ?? null) : String(after.genre);
        const tone = after.tone === null || after.tone === undefined ? (baseline?.tone ?? null) : String(after.tone);
        if (set.scope === 'world_draft') {
          db.run('UPDATE world_profiles SET summary = ?, genre = ?, tone = ?, updated_at = ? WHERE branch_id = ?', [summary, genre, tone, now, branchId]);
        } else {
          db.run('UPDATE world_profiles SET summary = ?, genre = ?, tone = ?, updated_at = ? WHERE branch_id = ?', [summary, genre, tone, now, branchId]);
          const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM world_profile_versions WHERE branch_id = ?', [branchId]);
          const versionNo = (maxRow?.m ?? 0) + 1;
          const pid = uuidv7();
          db.run(
            `INSERT INTO world_profile_versions (id, branch_id, version_no, effective_pos, summary, genre, tone, source_kind, change_id, origin_run_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [pid, branchId, versionNo, effectivePos, summary, genre, tone, sourceKind, change.id, set.originRunId, now],
          );
          resultingVersionId = pid;
          resultingRecordId = branchId;
        }
        resultingRecordId = branchId;
      } else {
        throw new AppError('validation_failed', `Unsupported target kind ${change.targetKind}`);
      }
    } catch (e) {
      if (e instanceof ConflictSignal) throw e;
      throw e;
    }

    db.run(
      "UPDATE changes SET status = 'accepted', decided_at = ?, resulting_version_id = ?, resulting_record_id = ? WHERE id = ?",
      [now, resultingVersionId, resultingRecordId, change.id],
    );
    return { ...change, status: 'accepted', decidedAt: now, resultingVersionId, resultingRecordId };
  }

  acceptChange(changeSetId: string, changeId: string, bookId?: string) {
    const setCheck = this.verifyBook(changeSetId, bookId);
    const result = this.db().tx(() => {
      const setRow = this.db().get<any>('SELECT * FROM change_sets WHERE id = ?', [changeSetId])!;
      const set = mapChangeSet(setRow);
      const cRow = this.db().get<any>('SELECT * FROM changes WHERE id = ? AND change_set_id = ?', [changeId, changeSetId]);
      if (!cRow) throw new AppError('not_found', 'Change not found');
      let change = mapChangeRow(cRow);
      if (change.status === 'accepted') {
        return { set, change, alreadyAccepted: true };
      }
      if (change.status !== 'pending') {
        throw new AppError('conflict_stale', `This change is already ${change.status} and cannot be accepted.`);
      }
      if (set.status === 'superseded' || set.status === 'rejected') {
        throw new AppError('conflict_stale', `This change set is ${set.status} and cannot be accepted.`);
      }
      try {
        const updated = this.applySingleChangeInTx(set, change);
        this.recomputeSetStatus(set.id);
        return { set: this.verifyBook(changeSetId), change: updated, alreadyAccepted: false };
      } catch (e) {
        if (e instanceof ConflictSignal) {
          return { conflict: true as const, changeId: e.changeId, message: e.message };
        }
        throw e;
      }
    });
    if ('conflict' in result && result.conflict) {
      const now = nowMs();
      this.db().tx(() => {
        this.db().run("UPDATE changes SET status = 'conflict', decided_at = ? WHERE id = ? AND status = 'pending'", [now, result.changeId]);
        this.recomputeSetStatus(changeSetId);
      });
      throw new AppError('conflict_stale', result.message, { details: { changeId: result.changeId, changeSetId } });
    }
    this.afterDecision(result.set);
    return {
      changeSet: this.getChangeSet(changeSetId, bookId),
      change: result.change,
      alreadyAccepted: result.alreadyAccepted,
    };
  }

  private afterDecision(set: ChangeSetRow) {
    if (set.scope === 'world_canon' || set.scope === 'chapter_canon') {
      try {
        this.ctx.services.embeddings?.enqueueBookEmbedding?.(set.bookId, set.branchId);
      } catch {
        /* embedding enqueue is best-effort */
      }
    }
  }

  acceptSet(changeSetId: string, bookId?: string) {
    const initial = this.verifyBook(changeSetId, bookId);
    if (initial.status === 'superseded' || initial.status === 'rejected') {
      throw new AppError('conflict_stale', `This change set is ${initial.status} and cannot be accepted.`);
    }
    if (initial.status === 'accepted') {
      return { changeSet: this.getChangeSet(changeSetId, bookId), alreadyAccepted: true };
    }
    const rank = (c: ChangeRow): number => {
      if (c.op === 'add') {
        if (c.targetKind === 'entity') return 0;
        if (c.targetKind === 'relation') return 2;
        if (c.targetKind === 'thread' || c.targetKind === 'timeline_event') return 1;
      }
      if (c.targetKind === 'world_profile') return 3;
      if (c.op === 'update') return 4;
      return 5;
    };
    let conflictInfo: { changeId: string; message: string } | null = null;
    try {
      this.db().tx(() => {
        const set = mapChangeSet(this.db().get<any>('SELECT * FROM change_sets WHERE id = ?', [changeSetId])!);
        const rows = this.db().all<any>("SELECT * FROM changes WHERE change_set_id = ? AND status = 'pending' ORDER BY seq ASC", [changeSetId]);
        const changes = rows.map(mapChangeRow).sort((a, b) => rank(a) - rank(b) || a.seq - b.seq);
        for (const c of changes) {
          try {
            this.applySingleChangeInTx(set, c);
          } catch (e) {
            if (e instanceof ConflictSignal) {
              conflictInfo = { changeId: e.changeId, message: e.message };
              throw e;
            }
            throw e;
          }
        }
        this.recomputeSetStatus(changeSetId);
      });
    } catch (e) {
      if (e instanceof ConflictSignal) {
        const now = nowMs();
        this.db().tx(() => {
          this.db().run("UPDATE changes SET status = 'conflict', decided_at = ? WHERE id = ? AND status = 'pending'", [now, e.changeId]);
          this.recomputeSetStatus(changeSetId);
        });
        throw new AppError('conflict_stale', e.message, { details: { changeId: e.changeId, changeSetId, rolledBack: true } });
      }
      throw e;
    }
    const updatedSet = this.verifyBook(changeSetId);
    this.afterDecision(updatedSet);
    return { changeSet: this.getChangeSet(changeSetId, bookId), alreadyAccepted: false };
  }

  rejectChange(changeSetId: string, changeId: string, bookId?: string) {
    this.verifyBook(changeSetId, bookId);
    const res = this.db().tx(() => {
      const cRow = this.db().get<any>('SELECT * FROM changes WHERE id = ? AND change_set_id = ?', [changeId, changeSetId]);
      if (!cRow) throw new AppError('not_found', 'Change not found');
      const change = mapChangeRow(cRow);
      if (change.status === 'rejected') return { already: true };
      if (change.status !== 'pending') {
        throw new AppError('conflict_stale', `This change is already ${change.status} and cannot be rejected.`);
      }
      const now = nowMs();
      this.db().run("UPDATE changes SET status = 'rejected', decided_at = ? WHERE id = ?", [now, changeId]);
      this.recomputeSetStatus(changeSetId);
      return { already: false };
    });
    return { changeSet: this.getChangeSet(changeSetId, bookId), alreadyRejected: res.already };
  }

  rejectSet(changeSetId: string, bookId?: string) {
    const set = this.verifyBook(changeSetId, bookId);
    const now = nowMs();
    this.db().tx(() => {
      this.db().run("UPDATE changes SET status = 'rejected', decided_at = ? WHERE change_set_id = ? AND status = 'pending'", [now, changeSetId]);
      this.db().run("UPDATE change_sets SET status = 'rejected', decided_at = ? WHERE id = ?", [now, changeSetId]);
    });
    return { changeSet: this.getChangeSet(changeSetId, bookId), alreadyRejected: set.status === 'rejected' };
  }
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

function assertEntityExistsInScope(db: Db, branchId: string, entityId: string, canonPos: number | null): void {
  if (canonPos === null) {
    const v = db.get<any>(
      'SELECT v.status FROM entity_versions v WHERE v.branch_id = ? AND v.entity_id = ? ORDER BY v.effective_pos DESC, v.version_no DESC LIMIT 1',
      [branchId, entityId],
    );
    if (!v || v.status !== 'proposed') throw new AppError('validation_failed', `Entity ${entityId} does not exist in the draft world`);
  } else {
    const v = db.get<any>(
      'SELECT v.status FROM entity_versions v WHERE v.branch_id = ? AND v.entity_id = ? AND v.effective_pos <= ? ORDER BY v.effective_pos DESC, v.version_no DESC LIMIT 1',
      [branchId, entityId, canonPos],
    );
    if (!v || v.status !== 'canon') throw new AppError('validation_failed', `Entity ${entityId} does not exist in canon`);
  }
}

export { mapThreadVersionRow, mapTimelineEventRow, mapRelationRow, stripLockedPaths };
