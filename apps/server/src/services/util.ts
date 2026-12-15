import { AppError, nowMs, uuidv7 } from '@bookwriter/shared';
import { canonicalHash, ABSENT_HASH } from '@bookwriter/core';
import type { Db } from '../db';

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function requireRow<T = any>(db: Db, sql: string, params: any[], what = 'Resource', code: 'not_found' | 'validation_failed' | 'conflict_stale' = 'not_found'): T {
  const row = db.get<T>(sql, params);
  if (!row) throw new AppError(code, `${what} not found`);
  return row;
}

export function headPosition(db: Db, branchId: string): number {
  const row = db.get<{ h: number | null }>('SELECT MAX(order_index) AS h FROM chapters WHERE branch_id = ?', [branchId]);
  return row?.h ?? 0;
}

/**
 * Effective position for manual canon/world edits made "now".
 * With no chapters yet, edits apply to the base world (position 0) so chapter 1 sees them.
 * Once chapters exist, edits take effect at head + 1 (not retroactive to earlier cutoffs).
 */
export function nowPosition(db: Db, branchId: string): number {
  const head = headPosition(db, branchId);
  return head === 0 ? 0 : head + 1;
}

export function assertBranchOwned(db: Db, bookId: string, branchId: string): any {
  const branch = db.get<any>('SELECT * FROM branches WHERE id = ?', [branchId]);
  if (!branch || branch.book_id !== bookId) throw new AppError('not_found', 'Branch not found');
  return branch;
}

export function assertBookExists(db: Db, bookId: string): any {
  const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
  if (!book) throw new AppError('not_found', 'Book not found');
  return book;
}

export function mapEntityVersionRow(row: any) {
  return {
    id: row.id,
    branchId: row.branch_id,
    entityId: row.entity_id,
    type: row.type,
    versionNo: row.version_no,
    effectivePos: row.effective_pos,
    name: row.name,
    aliases: parseJson<string[]>(row.aliases_json, []),
    summary: row.summary,
    details: parseJson<Record<string, string>>(row.details_json, {}),
    status: row.status,
    lockedFields: parseJson<string[]>(row.locked_fields_json, []),
    sourceKind: row.source_kind,
    changeId: row.change_id ?? null,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
  };
}

export function entityPayload(v: { name: string; aliases: string[]; summary: string; details: Record<string, string>; lockedFields?: string[] }) {
  return {
    name: v.name,
    aliases: [...v.aliases],
    summary: v.summary,
    details: { ...v.details },
    lockedFields: [...(v.lockedFields ?? [])],
  };
}

export function mapRelationRow(row: any) {
  return {
    id: row.id,
    branchId: row.branch_id,
    fromEntityId: row.from_entity_id,
    toEntityId: row.to_entity_id,
    kind: row.kind,
    description: row.description,
    canonStatus: row.canon_status,
    effectivePos: row.effective_pos,
    removedPos: row.removed_pos ?? null,
    sourceKind: row.source_kind,
    changeId: row.change_id ?? null,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function relationPayload(r: { from_entity_id?: string; to_entity_id?: string; fromEntityId?: string; toEntityId?: string; kind: string; description: string }) {
  return {
    fromEntityId: r.fromEntityId ?? r.from_entity_id,
    toEntityId: r.toEntityId ?? r.to_entity_id,
    kind: r.kind,
    description: r.description ?? '',
  };
}

export function mapThreadVersionRow(row: any) {
  return {
    id: row.id,
    branchId: row.branch_id,
    threadId: row.thread_id,
    versionNo: row.version_no,
    effectivePos: row.effective_pos,
    title: row.title,
    description: row.description,
    state: row.state,
    sourceKind: row.source_kind,
    changeId: row.change_id ?? null,
    originRunId: row.origin_run_id ?? null,
    createdAt: row.created_at,
  };
}

export function threadPayload(v: { title: string; description: string; state: string }) {
  return { title: v.title, description: v.description ?? '', state: v.state };
}

export function mapTimelineEventRow(row: any) {
  return {
    id: row.id,
    branchId: row.branch_id,
    chapterId: row.chapter_id ?? null,
    position: row.position,
    title: row.title,
    summary: row.summary,
    participants: parseJson<string[]>(row.participants_json, []),
    details: parseJson<Record<string, string>>(row.details_json, {}),
    deletedPos: row.deleted_pos ?? null,
    sourceKind: row.source_kind,
    changeId: row.change_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function timelinePayload(e: { title: string; summary: string; participants: string[]; details: Record<string, string> }) {
  return {
    title: e.title,
    summary: e.summary ?? '',
    participants: [...(e.participants ?? [])],
    details: { ...(e.details ?? {}) },
  };
}

export function detailsText(details: Record<string, unknown>): string {
  return Object.entries(details ?? {})
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('\n');
}

export function absHashOrRecord(record: unknown): string {
  if (record === null || record === undefined) return ABSENT_HASH;
  return canonicalHash(record);
}

export function makeId(): string {
  return uuidv7();
}

export function now(): number {
  return nowMs();
}
