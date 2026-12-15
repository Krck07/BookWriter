import {
  AppError,
  ENTITY_TYPES,
  nowMs,
  uuidv7,
  type EntityType,
  type EntityVersionStatus,
} from '@bookwriter/shared';
import {
  normalizeAliases,
  normalizeName,
  stripLockedPaths,
  diffRecords,
  compareVersionOrder,
  stableStringify,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import { indexEntityVersionFts } from './fts';
import {
  absHashOrRecord,
  assertBranchOwned,
  headPosition,
  mapEntityVersionRow,
  mapRelationRow,
  mapThreadVersionRow,
  mapTimelineEventRow,
  nowPosition,
  parseJson,
  relationPayload,
  entityPayload,
  threadPayload,
  timelinePayload,
} from './util';

export interface WorldEntityView {
  id: string;
  type: EntityType;
  versionId: string;
  versionNo: number;
  effectivePos: number;
  name: string;
  aliases: string[];
  summary: string;
  details: Record<string, string>;
  status: EntityVersionStatus;
  lockedFields: string[];
  sourceKind: string;
  changeId: string | null;
  originRunId: string | null;
  createdAt: number;
  mergedIntoEntityId?: string | null;
}

function mapEntityJoin(row: any): WorldEntityView {
  return {
    id: row.entity_id ?? row.id,
    type: row.type,
    versionId: row.version_id ?? row.id,
    versionNo: row.version_no,
    effectivePos: row.effective_pos,
    name: row.name,
    aliases: parseJson<string[]>(row.aliases_json, []),
    summary: row.summary ?? '',
    details: parseJson<Record<string, string>>(row.details_json, {}),
    status: row.status,
    lockedFields: parseJson<string[]>(row.locked_fields_json, []),
    sourceKind: row.source_kind,
    changeId: row.change_id ?? null,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
    mergedIntoEntityId: row.merged_into_entity_id ?? null,
  };
}

export class WorldService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  private branch(bookId: string, branchId: string): any {
    return assertBranchOwned(this.db(), bookId, branchId);
  }

  isStaging(branchId: string): boolean {
    const p = this.db().get<{ canon_status: string }>('SELECT canon_status FROM world_profiles WHERE branch_id = ?', [branchId]);
    return !p || p.canon_status === 'proposed';
  }

  getProfileRow(branchId: string): any {
    return this.db().get<any>('SELECT * FROM world_profiles WHERE branch_id = ?', [branchId]);
  }

  /** World profile as of cutoff (canon version), or current/staging row. */
  getProfileAt(branchId: string, cutoff: number | null): { summary: string; genre: string | null; tone: string | null } | null {
    const p = this.getProfileRow(branchId);
    if (cutoff === null) {
      return p ? { summary: p.summary ?? '', genre: p.genre ?? null, tone: p.tone ?? null } : null;
    }
    const v = this.db().get<any>(
      'SELECT summary, genre, tone FROM world_profile_versions WHERE branch_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
      [branchId, cutoff],
    );
    if (v) return { summary: v.summary ?? '', genre: v.genre ?? null, tone: v.tone ?? null };
    if (p && p.canon_status === 'canon') return { summary: p.summary ?? '', genre: p.genre ?? null, tone: p.tone ?? null };
    return null;
  }

  stagingEntities(branchId: string, includeDeleted = false): WorldEntityView[] {
    const rows = this.db().all<any>(
      `SELECT e.id AS entity_id, e.type, e.merged_into_entity_id, v.*
       FROM entities e
       JOIN entity_versions v ON v.branch_id = e.branch_id AND v.entity_id = e.id
       WHERE e.branch_id = ? AND v.id = (
         SELECT v2.id FROM entity_versions v2
         WHERE v2.branch_id = e.branch_id AND v2.entity_id = e.id
         ORDER BY v2.effective_pos DESC, v2.version_no DESC LIMIT 1
       )`,
      [branchId],
    );
    return rows
      .map(mapEntityJoin)
      .filter((e) => e.mergedIntoEntityId == null && (includeDeleted ? true : e.status === 'proposed'));
  }

  /** All canonical entities effective at cutoff (cutoff Infinity = current view). Excludes staging/proposed. */
  canonEntitiesAt(branchId: string, cutoff: number): WorldEntityView[] {
    const rows = this.db().all<any>(
      `SELECT e.id AS entity_id, e.type, e.merged_into_entity_id, v.*
       FROM entities e
       JOIN entity_versions v ON v.branch_id = e.branch_id AND v.entity_id = e.id
       WHERE e.branch_id = ? AND v.status != 'proposed' AND v.effective_pos <= ?`,
      [branchId, cutoff],
    );
    const best = new Map<string, any>();
    for (const r of rows) {
      const prev = best.get(r.entity_id);
      if (!prev || compareVersionOrder({ effectivePos: r.effective_pos, versionNo: r.version_no }, { effectivePos: prev.effective_pos, versionNo: prev.version_no }) > 0) {
        best.set(r.entity_id, r);
      }
    }
    return [...best.values()].filter((r) => r.status === 'canon' && r.merged_into_entity_id == null).map(mapEntityJoin);
  }

  relationsAsOf(branchId: string, cutoff: number | null, canon: boolean): any[] {
    if (!canon) {
      return this.db()
        .all<any>("SELECT * FROM relations WHERE branch_id = ? AND canon_status = 'proposed' AND removed_pos IS NULL ORDER BY created_at ASC", [branchId])
        .map(mapRelationRow);
    }
    const rows = this.db().all<any>(
      `SELECT * FROM relations WHERE branch_id = ? AND canon_status = 'canon' AND effective_pos <= ?
       AND (removed_pos IS NULL OR removed_pos > ?) ORDER BY created_at ASC`,
      [branchId, cutoff ?? Number.MAX_SAFE_INTEGER, cutoff ?? Number.MAX_SAFE_INTEGER],
    );
    return rows.map(mapRelationRow);
  }

  threadsAsOf(branchId: string, cutoff: number | null, canon: boolean): any[] {
    const db = this.db();
    if (!canon) {
      const threads = db.all<any>("SELECT * FROM threads WHERE branch_id = ? AND canon_status = 'proposed' ORDER BY created_at ASC", [branchId]);
      const out: any[] = [];
      for (const t of threads) {
        const v = db.get<any>('SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1', [branchId, t.id]);
        if (v) out.push({ ...mapThreadVersionRow(v), id: t.id, versionId: v.id, canonStatus: t.canon_status, introducedPos: t.introduced_pos });
      }
      return out;
    }
    const threads = db.all<any>('SELECT * FROM threads WHERE branch_id = ? AND canon_status = ? AND introduced_pos <= ? ORDER BY created_at ASC', [
      branchId,
      'canon',
      cutoff ?? Number.MAX_SAFE_INTEGER,
    ]);
    const out: any[] = [];
    for (const t of threads) {
      const v = db.get<any>(
        'SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
        [branchId, t.id, cutoff ?? Number.MAX_SAFE_INTEGER],
      );
      if (v) out.push({ ...mapThreadVersionRow(v), id: t.id, versionId: v.id, canonStatus: t.canon_status, introducedPos: t.introduced_pos });
    }
    return out;
  }

  timelineEventsAsOf(branchId: string, cutoff: number | null): any[] {
    const rows = this.db().all<any>(
      'SELECT * FROM timeline_events WHERE branch_id = ? AND position <= ? AND (deleted_pos IS NULL OR deleted_pos > ?) ORDER BY position ASC, created_at ASC',
      [branchId, cutoff ?? Number.MAX_SAFE_INTEGER, cutoff ?? Number.MAX_SAFE_INTEGER],
    );
    return rows.map(mapTimelineEventRow);
  }

  computeDuplicates(entities: WorldEntityView[]): any[] {
    const groups = new Map<string, Set<string>>();
    const byId = new Map(entities.map((e) => [e.id, e]));
    for (const e of entities) {
      const keys = new Set([normalizeName(e.name), ...e.aliases.map(normalizeName)].filter(Boolean));
      for (const k of keys) {
        const set = groups.get(k) ?? new Set();
        set.add(e.id);
        groups.set(k, set);
      }
    }
    const pairs = new Map<string, { key: string; entityIds: string[] }>();
    for (const [key, ids] of groups) {
      if (ids.size < 2) continue;
      const arr = [...ids].sort();
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const pairKey = `${arr[i]}|${arr[j]}`;
          if (!pairs.has(pairKey)) pairs.set(pairKey, { key, entityIds: [arr[i], arr[j]] });
        }
      }
    }
    return [...pairs.values()].map((p) => ({
      reason: `Shared name/alias "${p.key}"`,
      key: p.key,
      entityIds: p.entityIds,
      entities: p.entityIds.map((id) => {
        const e = byId.get(id)!;
        return { id: e.id, name: e.name, type: e.type, aliases: e.aliases, summary: e.summary, details: e.details, lockedFields: e.lockedFields };
      }),
    }));
  }

  getWorld(bookId: string, branchId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const profile = this.getProfileRow(branchId);
    if (!profile) throw new AppError('not_found', 'World profile not found');
    const staging = profile.canon_status === 'proposed';
    const head = headPosition(db, branchId);
    const canon = !staging;
    const entities = staging ? this.stagingEntities(branchId) : this.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER);
    const relations = this.relationsAsOf(branchId, staging ? null : null, canon).filter((r) => {
      const ids = new Set(entities.map((e) => e.id));
      return ids.has(r.fromEntityId) && ids.has(r.toEntityId);
    });
    const threads = this.threadsAsOf(branchId, null, canon);
    const timelineEvents = staging ? [] : this.timelineEventsAsOf(branchId, null);
    return {
      bookId,
      branchId,
      mode: staging ? 'draft' : 'canon',
      canonStatus: profile.canon_status,
      headOrderIndex: head,
      profile: {
        summary: profile.summary ?? '',
        genre: profile.genre ?? null,
        tone: profile.tone ?? null,
        seedText: profile.seed_text ?? null,
        seedGuidance: parseJson(profile.seed_guidance_json, null),
        canonStatus: profile.canon_status,
      },
      entities,
      relations,
      threads,
      timelineEvents,
      duplicates: staging ? this.computeDuplicates(entities) : [],
      counts: {
        entities: entities.length,
        relations: relations.length,
        threads: threads.length,
        timelineEvents: timelineEvents.length,
      },
    };
  }

  getEntityView(branchId: string, entityId: string): WorldEntityView {
    const staging = this.isStaging(branchId);
    if (staging) {
      const row = this.db().get<any>(
        `SELECT e.id AS entity_id, e.type, e.merged_into_entity_id, v.* FROM entities e
         JOIN entity_versions v ON v.branch_id = e.branch_id AND v.entity_id = e.id
         WHERE e.branch_id = ? AND e.id = ? ORDER BY v.effective_pos DESC, v.version_no DESC LIMIT 1`,
        [branchId, entityId],
      );
      if (!row) throw new AppError('not_found', 'Entity not found');
      return mapEntityJoin(row);
    }
    const found = this.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER).find((e) => e.id === entityId);
    if (!found) throw new AppError('not_found', 'Entity not found');
    return found;
  }

  // ---------- Staging/canon direct edits ----------

  createEntity(bookId: string, branchId: string, input: { type: EntityType; name: string; aliases?: string[]; summary?: string; details?: Record<string, string>; lockedFields?: string[] }) {
    this.branch(bookId, branchId);
    if (!ENTITY_TYPES.includes(input.type)) throw new AppError('validation_failed', `Invalid entity type "${input.type}"`);
    const name = input.name.trim();
    if (!name) throw new AppError('validation_failed', 'Entity name is required');
    const db = this.db();
    const id = uuidv7();
    const versionId = uuidv7();
    const now = nowMs();
    const staging = this.isStaging(branchId);
    const pos = staging ? 0 : nowPosition(db, branchId);
    const status = staging ? 'proposed' : 'canon';
    const sourceKind = staging ? 'manual_staging_edit' : 'manual_world_edit';
    const aliases = normalizeAliases(input.aliases);
    const details = sanitizeDetails(input.details);
    const locked = (input.lockedFields ?? []).map(String);
    db.tx(() => {
      db.run('INSERT INTO entities (branch_id, id, type, created_at) VALUES (?, ?, ?, ?)', [branchId, id, input.type, now]);
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [branchId, versionId, id, pos, name, JSON.stringify(aliases), input.summary ?? '', JSON.stringify(details), status, JSON.stringify(locked), sourceKind, now],
      );
      if (!staging) {
        indexEntityVersionFts(db, { branch_id: branchId, id: versionId, entity_id: id, status: 'canon', name, aliases_json: JSON.stringify(aliases), summary: input.summary ?? '', details_json: JSON.stringify(details) });
      }
    });
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return this.getEntityView(branchId, id);
  }

  updateEntity(bookId: string, branchId: string, entityId: string, input: { type?: EntityType; name?: string; aliases?: string[]; summary?: string; details?: Record<string, string>; lockedFields?: string[] }) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const entityRow = db.get<any>('SELECT * FROM entities WHERE branch_id = ? AND id = ?', [branchId, entityId]);
    if (!entityRow) throw new AppError('not_found', 'Entity not found');
    const current = this.getEntityView(branchId, entityId);
    if (current.status === 'deleted' || current.mergedIntoEntityId) throw new AppError('conflict_stale', 'This entity has been deleted or merged');
    const type = input.type ?? (entityRow.type as EntityType);
    if (!ENTITY_TYPES.includes(type)) throw new AppError('validation_failed', `Invalid entity type "${type}"`);
    if (input.name !== undefined && !input.name.trim()) throw new AppError('validation_failed', 'Entity name cannot be empty');
    const name = input.name !== undefined ? input.name.trim() : current.name;
    const aliases = input.aliases !== undefined ? normalizeAliases(input.aliases) : current.aliases;
    const summary = input.summary !== undefined ? input.summary : current.summary;
    const details = input.details !== undefined ? sanitizeDetails(input.details) : current.details;
    const lockedFields = input.lockedFields !== undefined ? [...new Set(input.lockedFields.map(String).filter(Boolean))] : current.lockedFields;
    const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, entityId]);
    const versionNo = (maxRow?.m ?? 0) + 1;
    const versionId = uuidv7();
    const now = nowMs();
    const pos = staging ? 0 : nowPosition(db, branchId);
    const status = staging ? 'proposed' : 'canon';
    const sourceKind = staging ? 'manual_staging_edit' : 'manual_world_edit';
    db.tx(() => {
      if (input.type && input.type !== entityRow.type) {
        db.run('UPDATE entities SET type = ? WHERE branch_id = ? AND id = ?', [input.type, branchId, entityId]);
      }
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [branchId, versionId, entityId, versionNo, pos, name, JSON.stringify(aliases), summary, JSON.stringify(details), status, JSON.stringify(lockedFields), sourceKind, now],
      );
      if (!staging) {
        indexEntityVersionFts(db, { branch_id: branchId, id: versionId, entity_id: entityId, status: 'canon', name, aliases_json: JSON.stringify(aliases), summary, details_json: JSON.stringify(details) });
      }
    });
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return this.getEntityView(branchId, entityId);
  }

  deleteEntity(bookId: string, branchId: string, entityId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const current = this.getEntityView(branchId, entityId);
    if (current.status === 'deleted') return { deleted: true };
    const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, entityId]);
    const versionNo = (maxRow?.m ?? 0) + 1;
    const versionId = uuidv7();
    const now = nowMs();
    const pos = staging ? 0 : nowPosition(db, branchId);
    db.tx(() => {
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'deleted', ?, ?, ?)`,
        [branchId, versionId, entityId, versionNo, pos, current.name, JSON.stringify(current.aliases), current.summary, JSON.stringify(current.details), JSON.stringify(current.lockedFields), staging ? 'manual_staging_edit' : 'manual_world_edit', now],
      );
      if (staging) {
        db.run("DELETE FROM relations WHERE branch_id = ? AND canon_status = 'proposed' AND (from_entity_id = ? OR to_entity_id = ?)", [branchId, entityId, entityId]);
      } else {
        db.run(
          "UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND canon_status = 'canon' AND removed_pos IS NULL AND (from_entity_id = ? OR to_entity_id = ?)",
          [pos, now, branchId, entityId, entityId],
        );
      }
    });
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return { deleted: true, versionId };
  }

  // ---------- Relations ----------

  private assertRelationEndpoints(branchId: string, fromId: string, toId: string, staging: boolean): { from: WorldEntityView; to: WorldEntityView } {
    if (fromId === toId) throw new AppError('validation_failed', 'A relation must connect two different entities');
    const active = staging ? this.stagingEntities(branchId) : this.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER);
    const from = active.find((e) => e.id === fromId);
    const to = active.find((e) => e.id === toId);
    if (!from || !to) throw new AppError('validation_failed', 'Both relation endpoints must be existing entities');
    return { from, to };
  }

  createRelation(bookId: string, branchId: string, input: { fromEntityId: string; toEntityId: string; kind: string; description?: string }) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const { fromEntityId, toEntityId } = input;
    const kind = input.kind.trim().slice(0, 64);
    if (!kind) throw new AppError('validation_failed', 'Relation kind is required');
    this.assertRelationEndpoints(branchId, fromEntityId, toEntityId, staging);
    const id = uuidv7();
    const now = nowMs();
    db.run(
      `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      [branchId, id, fromEntityId, toEntityId, kind, input.description ?? '', staging ? 'proposed' : 'canon', staging ? 0 : nowPosition(db, branchId), staging ? 'manual_staging_edit' : 'manual_world_edit', now, now],
    );
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return mapRelationRow(db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, id]));
  }

  updateRelation(bookId: string, branchId: string, relationId: string, input: { fromEntityId?: string; toEntityId?: string; kind?: string; description?: string }) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const row = db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, relationId]);
    if (!row) throw new AppError('not_found', 'Relation not found');
    if (staging && row.canon_status !== 'proposed') throw new AppError('not_found', 'Relation not found');
    if (!staging && (row.canon_status !== 'canon' || row.removed_pos !== null)) throw new AppError('not_found', 'Relation not found');
    const fromEntityId = input.fromEntityId ?? row.from_entity_id;
    const toEntityId = input.toEntityId ?? row.to_entity_id;
    const kind = (input.kind ?? row.kind).trim().slice(0, 64);
    if (!kind) throw new AppError('validation_failed', 'Relation kind is required');
    this.assertRelationEndpoints(branchId, fromEntityId, toEntityId, staging);
    const description = input.description !== undefined ? input.description : row.description;
    const now = nowMs();
    if (staging) {
      db.run('UPDATE relations SET from_entity_id = ?, to_entity_id = ?, kind = ?, description = ?, updated_at = ? WHERE branch_id = ? AND id = ?', [
        fromEntityId,
        toEntityId,
        kind,
        description,
        now,
        branchId,
        relationId,
      ]);
      return mapRelationRow(db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, relationId]));
    }
    const pos = nowPosition(db, branchId);
    const newId = uuidv7();
    db.tx(() => {
      db.run('UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ?', [pos, now, branchId, relationId]);
      db.run(
        `INSERT INTO relations (branch_id, id, from_entity_id, to_entity_id, kind, description, canon_status, effective_pos, removed_pos, source_kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'canon', ?, NULL, 'manual_world_edit', ?, ?)`,
        [branchId, newId, fromEntityId, toEntityId, kind, description, pos, now, now],
      );
    });
    this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return mapRelationRow(db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, newId]));
  }

  deleteRelation(bookId: string, branchId: string, relationId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const row = db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, relationId]);
    if (!row) throw new AppError('not_found', 'Relation not found');
    if (staging) {
      db.run("DELETE FROM relations WHERE branch_id = ? AND id = ? AND canon_status = 'proposed'", [branchId, relationId]);
    } else {
      db.run("UPDATE relations SET removed_pos = ?, updated_at = ? WHERE branch_id = ? AND id = ? AND removed_pos IS NULL", [nowPosition(db, branchId), nowMs(), branchId, relationId]);
    }
    return { deleted: true };
  }

  // ---------- Threads ----------

  createThread(bookId: string, branchId: string, input: { title: string; description?: string; state?: string }) {
    this.branch(bookId, branchId);
    if (!input.title.trim()) throw new AppError('validation_failed', 'Thread title is required');
    const db = this.db();
    const staging = this.isStaging(branchId);
    const id = uuidv7();
    const versionId = uuidv7();
    const now = nowMs();
    const pos = staging ? 0 : nowPosition(db, branchId);
    const state = ['open', 'resolved', 'abandoned'].includes(input.state ?? 'open') ? input.state ?? 'open' : 'open';
    db.tx(() => {
      db.run('INSERT INTO threads (branch_id, id, canon_status, introduced_pos, created_at) VALUES (?, ?, ?, ?, ?)', [branchId, id, staging ? 'proposed' : 'canon', pos, now]);
      db.run(
        `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        [branchId, versionId, id, pos, input.title.trim(), input.description ?? '', state, staging ? 'manual_staging_edit' : 'manual_world_edit', now],
      );
    });
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return this.threadsAsOf(branchId, null, !staging).find((t) => t.id === id);
  }

  updateThread(bookId: string, branchId: string, threadId: string, input: { title?: string; description?: string; state?: string }) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const thread = db.get<any>('SELECT * FROM threads WHERE branch_id = ? AND id = ?', [branchId, threadId]);
    if (!thread) throw new AppError('not_found', 'Thread not found');
    if (staging && thread.canon_status !== 'proposed') throw new AppError('not_found', 'Thread not found');
    if (!staging && thread.canon_status !== 'canon') throw new AppError('not_found', 'Thread not found');
    const current = staging
      ? db.get<any>('SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1', [branchId, threadId])
      : db.get<any>(
          'SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? AND effective_pos <= ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1',
          [branchId, threadId, Number.MAX_SAFE_INTEGER],
        );
    if (!current) throw new AppError('not_found', 'Thread version not found');
    const title = input.title !== undefined ? input.title.trim() : current.title;
    if (!title) throw new AppError('validation_failed', 'Thread title is required');
    const description = input.description !== undefined ? input.description : current.description;
    const state = input.state !== undefined && ['open', 'resolved', 'abandoned'].includes(input.state) ? input.state : current.state;
    const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM thread_versions WHERE branch_id = ? AND thread_id = ?', [branchId, threadId]);
    const versionNo = (maxRow?.m ?? 0) + 1;
    const versionId = uuidv7();
    const now = nowMs();
    const pos = staging ? 0 : nowPosition(db, branchId);
    db.run(
      `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [branchId, versionId, threadId, versionNo, pos, title, description, state, staging ? 'manual_staging_edit' : 'manual_world_edit', now],
    );
    if (!staging) this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return this.threadsAsOf(branchId, null, !staging).find((t) => t.id === threadId);
  }

  deleteThread(bookId: string, branchId: string, threadId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    if (staging) {
      db.run("DELETE FROM threads WHERE branch_id = ? AND id = ? AND canon_status = 'proposed'", [branchId, threadId]);
      return { deleted: true };
    }
    return this.updateThread(bookId, branchId, threadId, { state: 'abandoned' });
  }

  // ---------- Profile ----------

  updateProfile(bookId: string, branchId: string, input: { summary?: string; genre?: string | null; tone?: string | null }) {
    this.branch(bookId, branchId);
    const db = this.db();
    const profile = this.getProfileRow(branchId);
    if (!profile) throw new AppError('not_found', 'World profile not found');
    const staging = profile.canon_status === 'proposed';
    const summary = input.summary !== undefined ? input.summary : profile.summary;
    const genre = input.genre !== undefined ? input.genre : profile.genre;
    const tone = input.tone !== undefined ? input.tone : profile.tone;
    const now = nowMs();
    db.tx(() => {
      db.run('UPDATE world_profiles SET summary = ?, genre = ?, tone = ?, updated_at = ? WHERE branch_id = ?', [summary, genre, tone, now, branchId]);
      if (!staging) {
        const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM world_profile_versions WHERE branch_id = ?', [branchId]);
        const versionNo = (maxRow?.m ?? 0) + 1;
        db.run(
          `INSERT INTO world_profile_versions (id, branch_id, version_no, effective_pos, summary, genre, tone, source_kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'manual_world_edit', ?)`,
          [uuidv7(), branchId, versionNo, nowPosition(db, branchId), summary, genre, tone, now],
        );
      }
    });
    return this.getWorld(bookId, branchId).profile;
  }

  // ---------- Canon history / restore ----------

  entityHistory(bookId: string, branchId: string, entityId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const entity = db.get<any>('SELECT * FROM entities WHERE branch_id = ? AND id = ?', [branchId, entityId]);
    if (!entity) throw new AppError('not_found', 'Entity not found');
    const rows = db.all<any>("SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? AND status != 'proposed' ORDER BY version_no DESC", [branchId, entityId]);
    const current = this.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER).find((e) => e.id === entityId) ?? null;
    return rows.map((r) => ({
      ...mapEntityVersionRow({ ...r, type: entity.type }),
      isCurrent: current?.versionId === r.id,
    }));
  }

  restoreEntityVersion(bookId: string, branchId: string, entityId: string, versionId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const entity = db.get<any>('SELECT * FROM entities WHERE branch_id = ? AND id = ?', [branchId, entityId]);
    if (!entity) throw new AppError('not_found', 'Entity not found');
    const target = db.get<any>('SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? AND id = ?', [branchId, entityId, versionId]);
    if (!target) throw new AppError('not_found', 'Entity version not found');
    if (target.status === 'proposed') throw new AppError('validation_failed', 'Cannot restore a staging version');
    const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, entityId]);
    const versionNo = (maxRow?.m ?? 0) + 1;
    const newId = uuidv7();
    const now = nowMs();
    const staging = this.isStaging(branchId);
    if (staging) throw new AppError('conflict_stale', 'Commit the world to canon before restoring versions');
    db.tx(() => {
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'canon', ?, 'restore', ?)`,
        [branchId, newId, entityId, versionNo, nowPosition(db, branchId), target.name, target.aliases_json, target.summary, target.details_json, target.locked_fields_json, now],
      );
      indexEntityVersionFts(db, { branch_id: branchId, id: newId, entity_id: entityId, status: 'canon', name: target.name, aliases_json: target.aliases_json, summary: target.summary, details_json: target.details_json });
    });
    this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return this.getEntityView(branchId, entityId);
  }

  // ---------- Merge (staging only) ----------

  mergeEntities(bookId: string, branchId: string, input: { survivorId: string; mergedId: string; preview?: { name?: string; aliases?: string[]; summary?: string; details?: Record<string, string> } }) {
    this.branch(bookId, branchId);
    if (!this.isStaging(branchId)) throw new AppError('conflict_stale', 'Merging is only available in the draft world before committing to canon.');
    if (input.survivorId === input.mergedId) throw new AppError('validation_failed', 'Choose two different entities to merge');
    const db = this.db();
    const entities = this.stagingEntities(branchId);
    const survivor = entities.find((e) => e.id === input.survivorId);
    const merged = entities.find((e) => e.id === input.mergedId);
    if (!survivor || !merged) throw new AppError('not_found', 'Entity not found');
    const preview = input.preview ?? {};
    const name = (preview.name ?? survivor.name).trim();
    if (!name) throw new AppError('validation_failed', 'Entity name is required');
    const aliases = normalizeAliases(
      preview.aliases ?? [
        ...survivor.aliases,
        ...(normalizeName(merged.name) !== normalizeName(survivor.name) ? [merged.name] : []),
        ...merged.aliases,
      ].filter((a) => normalizeName(a) !== normalizeName(name)),
    );
    const details: Record<string, string> = { ...merged.details };
    for (const [k, v] of Object.entries(survivor.details)) {
      if (v) details[k] = v;
      else if (!details[k]) details[k] = v;
    }
    for (const [k, v] of Object.entries(preview.details ?? {})) details[k] = v;
    const summary = preview.summary ?? (survivor.summary.length >= merged.summary.length ? survivor.summary : merged.summary);
    const now = nowMs();
    const survivorMax = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, survivor.id]);
    const mergedMax = db.get<any>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, merged.id]);
    db.tx(() => {
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'proposed', ?, 'merge', ?)`,
        [branchId, uuidv7(), survivor.id, (survivorMax?.m ?? 0) + 1, name, JSON.stringify(aliases), summary, JSON.stringify(details), JSON.stringify(survivor.lockedFields), now],
      );
      db.run(
        `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'archived', ?, 'merge', ?)`,
        [branchId, uuidv7(), merged.id, (mergedMax?.m ?? 0) + 1, merged.name, JSON.stringify(merged.aliases), merged.summary, JSON.stringify(merged.details), JSON.stringify(merged.lockedFields), now],
      );
      db.run('UPDATE entities SET merged_into_entity_id = ? WHERE branch_id = ? AND id = ?', [survivor.id, branchId, merged.id]);
      // Re-point staging relations to survivor; drop self-loops, then dedupe identical relations.
      db.run("UPDATE relations SET from_entity_id = ? WHERE branch_id = ? AND canon_status = 'proposed' AND from_entity_id = ?", [survivor.id, branchId, merged.id]);
      db.run("UPDATE relations SET to_entity_id = ? WHERE branch_id = ? AND canon_status = 'proposed' AND to_entity_id = ?", [survivor.id, branchId, merged.id]);
      db.run("DELETE FROM relations WHERE branch_id = ? AND canon_status = 'proposed' AND from_entity_id = to_entity_id", [branchId]);
      const rels = db.all<any>("SELECT * FROM relations WHERE branch_id = ? AND canon_status = 'proposed' ORDER BY created_at ASC", [branchId]);
      const seen = new Set<string>();
      for (const r of rels) {
        const key = `${r.from_entity_id}|${r.to_entity_id}|${r.kind}`;
        if (seen.has(key)) db.run('DELETE FROM relations WHERE branch_id = ? AND id = ?', [branchId, r.id]);
        else seen.add(key);
      }
      // Supersede pending world_draft changes touching the merged entity (targets or relation endpoints).
      const pendingSets = db.all<any>("SELECT id FROM change_sets WHERE branch_id = ? AND scope = 'world_draft' AND status IN ('pending','partially_accepted')", [branchId]);
      const touched = new Set<string>();
      for (const s of pendingSets) {
        const changes = db.all<any>("SELECT * FROM changes WHERE change_set_id = ? AND status = 'pending'", [s.id]);
        for (const c of changes) {
          let hit = (c.target_kind === 'entity' || c.target_kind === 'relation') && c.target_id === merged.id;
          if (!hit && typeof c.after_json === 'string') {
            if (c.after_json.includes(merged.id)) {
              try {
                const after = JSON.parse(c.after_json);
                if (c.target_kind === 'relation' && (after.fromEntityId === merged.id || after.toEntityId === merged.id)) hit = true;
              } catch {
                /* ignore */
              }
            }
          }
          if (hit) {
            db.run("UPDATE changes SET status = 'superseded', decided_at = ? WHERE id = ?", [now, c.id]);
            touched.add(s.id);
          }
        }
      }
      for (const sid of touched) this.ctx.services.changeSets.recomputeSetStatus(sid);
    });
    return {
      survivor: this.getEntityView(branchId, survivor.id),
      mergedEntityId: merged.id,
      mergedIntoEntityId: survivor.id,
    };
  }

  // ---------- Commit to canon ----------

  commitToCanon(bookId: string, branchId: string) {
    this.branch(bookId, branchId);
    const db = this.db();
    const result = db.tx(() => {
      const profile = this.getProfileRow(branchId);
      if (!profile) throw new AppError('not_found', 'World profile not found');
      if (profile.canon_status === 'canon') throw new AppError('conflict_stale', 'The world is already committed to canon.');
      const pending = db.get<{ c: number }>("SELECT COUNT(*) AS c FROM change_sets WHERE branch_id = ? AND scope = 'world_draft' AND status IN ('pending','partially_accepted','conflict')", [branchId]);
      if ((pending?.c ?? 0) > 0) {
        throw new AppError('conflict_stale', 'Resolve pending draft patches before committing to canon.', { details: { pendingChangeSets: pending?.c } });
      }
      const activeEntities = this.stagingEntities(branchId);
      if (activeEntities.length === 0 && !String(profile.summary ?? '').trim()) {
        throw new AppError('validation_failed', 'Add at least one entity or a world summary before committing to canon.');
      }
      const now = nowMs();
      let promoted = 0;
      const maxEntityVersion = new Map<string, number>();
      for (const e of activeEntities) {
        const cur = db.get<{ m: number | null }>('SELECT MAX(version_no) AS m FROM entity_versions WHERE branch_id = ? AND entity_id = ?', [branchId, e.id]);
        const versionNo = (cur?.m ?? 0) + 1;
        maxEntityVersion.set(e.id, versionNo);
        const versionId = uuidv7();
        db.run(
          `INSERT INTO entity_versions (branch_id, id, entity_id, version_no, effective_pos, name, aliases_json, summary, details_json, status, locked_fields_json, source_kind, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'canon', ?, 'world_commit', ?)`,
          [branchId, versionId, e.id, versionNo, e.name, JSON.stringify(e.aliases), e.summary, JSON.stringify(e.details), JSON.stringify(e.lockedFields), now],
        );
        indexEntityVersionFts(db, { branch_id: branchId, id: versionId, entity_id: e.id, status: 'canon', name: e.name, aliases_json: JSON.stringify(e.aliases), summary: e.summary, details_json: JSON.stringify(e.details) });
        promoted++;
      }
      // Relations: promote proposed rows in place.
      db.run("UPDATE relations SET canon_status = 'canon', source_kind = 'world_commit', updated_at = ? WHERE branch_id = ? AND canon_status = 'proposed' AND removed_pos IS NULL", [now, branchId]);
      // Threads: append canon versions at pos 0 and promote identities.
      const proposedThreads = db.all<any>("SELECT * FROM threads WHERE branch_id = ? AND canon_status = 'proposed'", [branchId]);
      for (const t of proposedThreads) {
        const v = db.get<any>('SELECT * FROM thread_versions WHERE branch_id = ? AND thread_id = ? ORDER BY effective_pos DESC, version_no DESC LIMIT 1', [branchId, t.id]);
        if (!v) continue;
        const maxRow = db.get<any>('SELECT MAX(version_no) AS m FROM thread_versions WHERE branch_id = ? AND thread_id = ?', [branchId, t.id]);
        db.run(
          `INSERT INTO thread_versions (branch_id, id, thread_id, version_no, effective_pos, title, description, state, source_kind, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'world_commit', ?)`,
          [branchId, uuidv7(), t.id, (maxRow?.m ?? 0) + 1, v.title, v.description, v.state, now],
        );
        db.run("UPDATE threads SET canon_status = 'canon' WHERE branch_id = ? AND id = ?", [branchId, t.id]);
      }
      // Profile: promote + version at 0.
      db.run("UPDATE world_profiles SET canon_status = 'canon', updated_at = ? WHERE branch_id = ?", [now, branchId]);
      const maxProf = db.get<any>('SELECT MAX(version_no) AS m FROM world_profile_versions WHERE branch_id = ?', [branchId]);
      db.run(
        `INSERT INTO world_profile_versions (id, branch_id, version_no, effective_pos, summary, genre, tone, source_kind, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?, 'world_commit', ?)`,
        [uuidv7(), branchId, (maxProf?.m ?? 0) + 1, profile.summary ?? '', profile.genre ?? null, profile.tone ?? null, now],
      );
      // Audit run record.
      const auditRunId = uuidv7();
      db.run(
        `INSERT INTO generation_runs (id, book_id, branch_id, task, provider, prompt_template, prompt_version, input_hash, status, output_json, context_manifest_json, usage_json, created_at, started_at, finished_at)
         VALUES (?, ?, ?, 'world_commit', 'local', 'world_commit', 'v1', ?, 'completed', ?, '{}', '{}', ?, ?, ?)`,
        [auditRunId, bookId, branchId, absHashOrRecord({ entities: promoted }), JSON.stringify({ result: { entities: promoted, relations: db.get<any>("SELECT COUNT(*) AS c FROM relations WHERE branch_id = ? AND canon_status = 'canon'", [branchId])?.c ?? 0 } }), now, now, now],
      );
      return { entities: promoted, auditRunId };
    });
    this.ctx.services.embeddings?.enqueueBookEmbedding?.(bookId, branchId);
    return { committed: true, ...result };
  }

  // ---------- World assist change processing ----------

  processWorldAssistChanges(
    bookId: string,
    branchId: string,
    mode: 'draft' | 'canon',
    rawChanges: Array<Record<string, any>>,
    opts: { runId?: string | null; threadId?: string | null; reply: string },
  ): { changeSetId: string | null; dropped: Array<{ reason: string; item?: unknown }>; notes: string[] } {
    this.branch(bookId, branchId);
    const db = this.db();
    const staging = this.isStaging(branchId);
    const scope = mode === 'canon' && !staging ? 'world_canon' : 'world_draft';
    const targetPos = scope === 'world_draft' ? 0 : nowPosition(db, branchId);
    const dropped: Array<{ reason: string; item?: unknown }> = [];
    const notes: string[] = [];

    const currentEntities = staging ? this.stagingEntities(branchId) : this.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER);
    const entityById = new Map(currentEntities.map((e) => [e.id, e]));
    const currentRelations = this.relationsAsOf(branchId, null, !staging);
    const currentThreads = this.threadsAsOf(branchId, null, !staging);
    const currentProfile = this.getWorld(bookId, branchId).profile;

    interface PendingChange {
      op: 'add' | 'update' | 'delete';
      targetKind: 'entity' | 'relation' | 'thread' | 'timeline_event' | 'world_profile';
      targetId: string | null;
      before: any;
      after: any;
      baseVersionId: string | null;
      rationale: string;
      confidence: number | null;
      excerpt: string | null;
    }
    const pending: PendingChange[] = [];
    const tempMap = new Map<string, string>();
    // Preallocate IDs for adds so relations/threads can reference them.
    for (const raw of rawChanges) {
      if (raw.op !== 'add') continue;
      const tempId = typeof raw.tempId === 'string' && raw.tempId ? raw.tempId : null;
      if (tempId && !tempMap.has(tempId)) tempMap.set(tempId, uuidv7());
    }
    const findPending = (targetKind: string, targetId: string) =>
      pending.findIndex((p) => p.targetKind === targetKind && p.targetId === targetId);
    const resolveEntityId = (ref: unknown): string | null => {
      if (typeof ref !== 'string' || !ref) return null;
      if (tempMap.has(ref)) return tempMap.get(ref)!;
      return ref;
    };

    for (const raw of rawChanges) {
      try {
        const targetKind = raw.targetKind as PendingChange['targetKind'];
        const op = raw.op as PendingChange['op'];
        if (!['entity', 'relation', 'thread', 'timeline_event', 'world_profile'].includes(targetKind)) {
          dropped.push({ reason: `Unknown target kind ${String(raw.targetKind)}`, item: raw });
          continue;
        }
        if (!['add', 'update', 'delete'].includes(op)) {
          dropped.push({ reason: `Unknown op ${String(raw.op)}`, item: raw });
          continue;
        }
        const afterRaw = (raw.after && typeof raw.after === 'object' ? raw.after : {}) as Record<string, any>;
        const confidence = typeof raw.confidence === 'number' ? raw.confidence : null;
        const rationale = String(raw.rationale ?? '');
        const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt : null;

        if (targetKind === 'entity') {
          const tempId = typeof raw.tempId === 'string' && raw.tempId ? raw.tempId : null;
          if (op === 'add') {
            if (!tempId) {
              dropped.push({ reason: 'Entity add needs a tempId', item: raw });
              continue;
            }
            if (pending.some((p) => p.op === 'add' && p.targetKind === 'entity' && p.targetId === tempMap.get(tempId))) {
              dropped.push({ reason: `Duplicate tempId ${tempId}`, item: raw });
              continue;
            }
            const type = afterRaw.type;
            if (!ENTITY_TYPES.includes(type)) {
              dropped.push({ reason: `Entity add "${String(afterRaw.name)}" has invalid type`, item: raw });
              continue;
            }
            if (typeof afterRaw.name !== 'string' || !afterRaw.name.trim()) {
              dropped.push({ reason: 'Entity add missing a name', item: raw });
              continue;
            }
            const id = tempMap.get(tempId)!;
            const payload = {
              type,
              name: afterRaw.name.trim(),
              aliases: normalizeAliases(afterRaw.aliases),
              summary: String(afterRaw.summary ?? ''),
              details: sanitizeDetails(afterRaw.details),
              lockedFields: [],
            };
            pending.push({ op: 'add', targetKind: 'entity', targetId: id, before: null, after: payload, baseVersionId: null, rationale, confidence, excerpt });
            entityById.set(id, { id, type, name: payload.name, aliases: payload.aliases, summary: payload.summary, details: payload.details, lockedFields: [], versionId: '', versionNo: 0, effectivePos: 0, status: staging ? 'proposed' : 'canon', sourceKind: '', changeId: null, originRunId: null, createdAt: 0 });
            continue;
          }
          const targetId = resolveEntityId(raw.targetId) ?? (tempId ? tempMap.get(tempId) ?? null : null);
          if (!targetId) {
            dropped.push({ reason: 'Entity change is missing a targetId', item: raw });
            continue;
          }
          // If target is an entity added in this same response, merge into the add.
          const addIdx = pending.findIndex((p) => p.targetKind === 'entity' && p.op === 'add' && p.targetId === targetId);
          if (addIdx >= 0) {
            if (op === 'delete') {
              pending.splice(addIdx, 1);
              notes.push('Dropped an add+delete pair for the same new entity.');
              continue;
            }
            const base = pending[addIdx].after as any;
            const merged = mergeEntityPatch(base, afterRaw);
            pending[addIdx].after = { ...base, ...merged };
            continue;
          }
          const current = entityById.get(targetId);
          if (!current) {
            dropped.push({ reason: `Unknown entity ${targetId}`, item: raw });
            continue;
          }
          if (op === 'delete') {
            const existingIdx = findPending('entity', targetId);
            const beforePayload = existingIdx >= 0 ? pending[existingIdx].before : entityPayload(current);
            if (existingIdx >= 0) pending.splice(existingIdx, 1);
            pending.push({ op: 'delete', targetKind: 'entity', targetId, before: beforePayload, after: null, baseVersionId: current.versionId || null, rationale, confidence, excerpt });
            continue;
          }
          const existingIdx = findPending('entity', targetId);
          const beforePayload = existingIdx >= 0 ? pending[existingIdx].before : entityPayload(current);
          const priorAfter = existingIdx >= 0 ? pending[existingIdx].after : null;
          const locked: string[] = beforePayload.lockedFields ?? [];
          const partial = mergeEntityPatch(priorAfter ?? {}, afterRaw);
          const stripped = stripLockedPaths(partial as Record<string, unknown>, locked);
          if (stripped.stripped.length) notes.push(`Locked field(s) left unchanged for ${beforePayload.name}: ${stripped.stripped.join(', ')}.`);
          const mergedAfter = buildEntityAfterFromPatch(beforePayload, stripped.patch as Record<string, any>);
          if (stableStringify(mergedAfter) === stableStringify(beforePayload)) {
            if (existingIdx >= 0) pending.splice(existingIdx, 1);
            notes.push(`Ignored an empty/no-op patch for ${beforePayload.name}.`);
            continue;
          }
          if (existingIdx >= 0) {
            pending[existingIdx].after = mergedAfter;
            pending[existingIdx].rationale = rationale || pending[existingIdx].rationale;
            pending[existingIdx].confidence = confidence ?? pending[existingIdx].confidence;
          } else {
            pending.push({ op: 'update', targetKind: 'entity', targetId, before: beforePayload, after: mergedAfter, baseVersionId: current.versionId || null, rationale, confidence, excerpt });
          }
        } else if (targetKind === 'relation') {
          if (op === 'add') {
            const tempId = typeof raw.tempId === 'string' && raw.tempId ? raw.tempId : null;
            const id = tempId ? tempMap.get(tempId) ?? uuidv7() : uuidv7();
            if (tempId && !tempMap.has(tempId)) tempMap.set(tempId, id);
            const fromEntityId = resolveEntityId(afterRaw.from ?? afterRaw.fromEntityId);
            const toEntityId = resolveEntityId(afterRaw.to ?? afterRaw.toEntityId);
            if (!fromEntityId || !toEntityId || !entityById.has(fromEntityId) || !entityById.has(toEntityId)) {
              dropped.push({ reason: 'Relation endpoints do not resolve to entities', item: raw });
              continue;
            }
            if (fromEntityId === toEntityId) {
              dropped.push({ reason: 'Relation cannot connect an entity to itself', item: raw });
              continue;
            }
            const kind = String(afterRaw.kind ?? '').trim().slice(0, 64);
            if (!kind) {
              dropped.push({ reason: 'Relation add missing kind', item: raw });
              continue;
            }
            pending.push({ op: 'add', targetKind: 'relation', targetId: id, before: null, after: { fromEntityId, toEntityId, kind, description: String(afterRaw.description ?? '') }, baseVersionId: null, rationale, confidence, excerpt });
            continue;
          }
          const targetId = typeof raw.targetId === 'string' ? raw.targetId : null;
          const rel = currentRelations.find((r) => r.id === targetId);
          if (!rel) {
            dropped.push({ reason: `Unknown relation ${String(raw.targetId)}`, item: raw });
            continue;
          }
          const before = relationPayload(rel);
          if (op === 'delete') {
            pending.push({ op: 'delete', targetKind: 'relation', targetId: rel.id, before, after: null, baseVersionId: rel.id, rationale, confidence, excerpt });
          } else {
            const fromEntityId = afterRaw.from !== undefined || afterRaw.fromEntityId !== undefined ? resolveEntityId(afterRaw.from ?? afterRaw.fromEntityId) : before.fromEntityId;
            const toEntityId = afterRaw.to !== undefined || afterRaw.toEntityId !== undefined ? resolveEntityId(afterRaw.to ?? afterRaw.toEntityId) : before.toEntityId;
            if (!fromEntityId || !toEntityId || !entityById.has(fromEntityId) || !entityById.has(toEntityId) || fromEntityId === toEntityId) {
              dropped.push({ reason: 'Relation update endpoints are invalid', item: raw });
              continue;
            }
            const after = {
              fromEntityId,
              toEntityId,
              kind: String(afterRaw.kind ?? before.kind).slice(0, 64),
              description: String(afterRaw.description ?? before.description ?? ''),
            };
            if (stableStringify(after) === stableStringify(before)) continue;
            pending.push({ op: 'update', targetKind: 'relation', targetId: rel.id, before, after, baseVersionId: rel.id, rationale, confidence, excerpt });
          }
        } else if (targetKind === 'thread') {
          if (op === 'add') {
            const title = String(afterRaw.title ?? '').trim();
            if (!title) {
              dropped.push({ reason: 'Thread add missing title', item: raw });
              continue;
            }
            const id = typeof raw.tempId === 'string' && tempMap.has(raw.tempId) ? tempMap.get(raw.tempId)! : uuidv7();
            const state = ['open', 'resolved', 'abandoned'].includes(afterRaw.state) ? afterRaw.state : 'open';
            pending.push({ op: 'add', targetKind: 'thread', targetId: id, before: null, after: { title, description: String(afterRaw.description ?? ''), state }, baseVersionId: null, rationale, confidence, excerpt });
            continue;
          }
          const targetId = typeof raw.targetId === 'string' ? raw.targetId : null;
          const th = currentThreads.find((t) => t.id === targetId);
          if (!th) {
            dropped.push({ reason: `Unknown thread ${String(raw.targetId)}`, item: raw });
            continue;
          }
          const before = threadPayload(th);
          if (op === 'delete') {
            pending.push({ op: 'delete', targetKind: 'thread', targetId: th.id, before, after: null, baseVersionId: th.versionId, rationale, confidence, excerpt });
          } else {
            const after = {
              title: String(afterRaw.title ?? before.title).trim(),
              description: String(afterRaw.description ?? before.description ?? ''),
              state: ['open', 'resolved', 'abandoned'].includes(afterRaw.state) ? afterRaw.state : before.state,
            };
            if (!after.title) {
              dropped.push({ reason: 'Thread title cannot be empty', item: raw });
              continue;
            }
            if (stableStringify(after) === stableStringify(before)) continue;
            pending.push({ op: 'update', targetKind: 'thread', targetId: th.id, before, after, baseVersionId: th.versionId, rationale, confidence, excerpt });
          }
        } else if (targetKind === 'timeline_event') {
          if (scope === 'world_draft') {
            dropped.push({ reason: 'Timeline events cannot be proposed in draft staging', item: raw });
            continue;
          }
          if (op === 'add') {
            const title = String(afterRaw.title ?? '').trim();
            if (!title) {
              dropped.push({ reason: 'Timeline event add missing title', item: raw });
              continue;
            }
            pending.push({ op: 'add', targetKind: 'timeline_event', targetId: uuidv7(), before: null, after: { title, summary: String(afterRaw.summary ?? ''), participants: Array.isArray(afterRaw.participants) ? afterRaw.participants.map(String) : [], details: sanitizeDetails(afterRaw.details) }, baseVersionId: null, rationale, confidence, excerpt });
          } else {
            dropped.push({ reason: 'Only timeline event additions are supported from world assist', item: raw });
          }
        } else if (targetKind === 'world_profile') {
          if (op !== 'update') {
            dropped.push({ reason: 'World profile only supports updates', item: raw });
            continue;
          }
          const before = { summary: currentProfile.summary ?? '', genre: currentProfile.genre ?? null, tone: currentProfile.tone ?? null };
          const after = {
            summary: String(afterRaw.summary ?? before.summary),
            genre: afterRaw.genre !== undefined ? (afterRaw.genre === null ? null : String(afterRaw.genre)) : before.genre,
            tone: afterRaw.tone !== undefined ? (afterRaw.tone === null ? null : String(afterRaw.tone)) : before.tone,
          };
          if (stableStringify(after) === stableStringify(before)) continue;
          pending.push({ op: 'update', targetKind: 'world_profile', targetId: branchId, before, after, baseVersionId: null, rationale, confidence, excerpt });
        }
      } catch (e) {
        dropped.push({ reason: e instanceof Error ? e.message : String(e), item: raw });
      }
    }

    if (pending.length === 0) {
      return { changeSetId: null, dropped, notes };
    }
    const now = nowMs();
    const setId = uuidv7();
    db.tx(() => {
      db.run(
        `INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, thread_id, status, summary, origin_run_id, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, 'pending', ?, ?, ?)`,
        [setId, bookId, branchId, scope, targetPos, opts.threadId ?? null, opts.reply.slice(0, 500), opts.runId ?? null, now],
      );
      pending.forEach((p, i) => {
        db.run(
          `INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_version_id, base_hash, confidence, rationale, excerpt, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          [
            uuidv7(),
            setId,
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
    });
    return { changeSetId: setId, dropped, notes };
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

function mergeEntityPatch(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const key of ['name', 'summary']) {
    if (patch[key] !== undefined && patch[key] !== null) out[key] = String(patch[key]);
  }
  if (patch.aliases !== undefined) {
    out.aliases = Array.isArray(patch.aliases) ? normalizeAliases(patch.aliases.map(String)) : base.aliases ?? [];
  }
  if (patch.details !== undefined && patch.details && typeof patch.details === 'object') {
    const details: Record<string, string> = { ...(base.details ?? {}) };
    for (const [k, v] of Object.entries(patch.details as Record<string, unknown>)) {
      if (v === null || v === undefined) delete details[k];
      else details[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
    out.details = details;
  }
  return out;
}

function buildEntityAfterFromPatch(before: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const merged = mergeEntityPatch(before, patch);
  return entityPayload({
    name: String(merged.name ?? before.name ?? '').trim(),
    aliases: normalizeAliases(merged.aliases ?? before.aliases ?? []),
    summary: String(merged.summary ?? before.summary ?? ''),
    details: sanitizeDetails(merged.details ?? before.details ?? {}),
    lockedFields: before.lockedFields ?? [],
  });
}

export { diffRecords };
