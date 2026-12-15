/** Pure temporal resolution helpers (see data-model §2). */

export interface EntityVersionLike {
  id: string;
  entityId: string;
  versionNo: number;
  effectivePos: number;
  status: string;
  [key: string]: unknown;
}

export interface RelationLike {
  id: string;
  canonStatus: string;
  effectivePos: number;
  removedPos: number | null;
  [key: string]: unknown;
}

export interface ThreadVersionLike {
  id: string;
  threadId: string;
  versionNo: number;
  effectivePos: number;
  state: string;
  [key: string]: unknown;
}

export interface ThreadLike {
  id: string;
  canonStatus: string;
  introducedPos: number;
  [key: string]: unknown;
}

export interface TimelineEventLike {
  id: string;
  position: number;
  deletedPos: number | null;
  [key: string]: unknown;
}

export function compareVersionOrder(
  a: { effectivePos: number; versionNo: number },
  b: { effectivePos: number; versionNo: number },
): number {
  if (a.effectivePos !== b.effectivePos) return a.effectivePos - b.effectivePos;
  return a.versionNo - b.versionNo;
}

/** Picks the winning version as of cutoff (effectivePos <= cutoff, max effectivePos then versionNo). */
export function pickEffectiveVersion<T extends { effectivePos: number; versionNo: number }>(
  versions: T[],
  cutoff: number,
): T | null {
  let best: T | null = null;
  for (const v of versions) {
    if (v.effectivePos > cutoff) continue;
    if (!best || compareVersionOrder(v, best) > 0) best = v;
  }
  return best;
}

export function isEntityPresentAt<T extends EntityVersionLike>(versions: T[], cutoff: number, entityId: string): T | null;
export function isEntityPresentAt<T extends EntityVersionLike>(versions: T[], cutoff: number): T[];
export function isEntityPresentAt<T extends EntityVersionLike>(versions: T[], cutoff: number, entityId?: string): T | T[] | null {
  // Proposed (staged) versions must never shadow the live canon version, so filter them out
  // before picking the winning version (mirrors the production SQL `v.status != 'proposed'`).
  const pick = (arr: T[]): T | null => {
    const v = pickEffectiveVersion(arr.filter((x) => x.status !== 'proposed'), cutoff);
    return v && v.status === 'canon' ? v : null;
  };
  if (entityId !== undefined) {
    return pick(versions.filter((v) => v.entityId === entityId));
  }
  // Bulk: group by entity id.
  const groups = new Map<string, T[]>();
  for (const v of versions) {
    if (v.status === 'proposed') continue;
    const arr = groups.get(v.entityId) ?? [];
    arr.push(v);
    groups.set(v.entityId, arr);
  }
  const present: T[] = [];
  for (const arr of groups.values()) {
    const v = pick(arr);
    if (v) present.push(v);
  }
  return present;
}

export function resolveEffectiveEntities<T extends EntityVersionLike>(versions: T[], cutoff: number): T[] {
  const groups = new Map<string, T[]>();
  for (const v of versions) {
    if (v.status === 'proposed') continue;
    const arr = groups.get(v.entityId) ?? [];
    arr.push(v);
    groups.set(v.entityId, arr);
  }
  const out: T[] = [];
  for (const arr of groups.values()) {
    const v = pickEffectiveVersion(arr, cutoff);
    if (v && v.status === 'canon') out.push(v);
  }
  return out;
}

export function isRelationActiveAt(r: RelationLike, cutoff: number): boolean {
  return r.canonStatus === 'canon' && r.effectivePos <= cutoff && (r.removedPos === null || r.removedPos > cutoff);
}

export function resolveActiveRelations<T extends RelationLike>(relations: T[], cutoff: number): T[] {
  return relations.filter((r) => isRelationActiveAt(r, cutoff));
}

export function isThreadIntroducedAt(t: ThreadLike, cutoff: number): boolean {
  return t.canonStatus === 'canon' && t.introducedPos <= cutoff;
}

export function effectiveThreadVersionAt<T extends ThreadVersionLike>(
  versions: T[],
  threadId: string,
  cutoff: number,
): T | null {
  return pickEffectiveVersion(
    versions.filter((v) => v.threadId === threadId && v.effectivePos <= cutoff),
    cutoff,
  );
}

export function isThreadOpenAt(thread: ThreadLike, versions: ThreadVersionLike[], cutoff: number): boolean {
  if (!isThreadIntroducedAt(thread, cutoff)) return false;
  const v = effectiveThreadVersionAt(versions, thread.id, cutoff);
  return v?.state === 'open';
}

export function resolveOpenThreadsAt<T extends ThreadLike, V extends ThreadVersionLike>(
  threads: T[],
  versions: V[],
  cutoff: number,
): Array<{ thread: T; version: V }> {
  const out: Array<{ thread: T; version: V }> = [];
  for (const t of threads) {
    if (!isThreadIntroducedAt(t, cutoff)) continue;
    const v = effectiveThreadVersionAt(versions, t.id, cutoff);
    if (v && v.state === 'open') out.push({ thread: t, version: v });
  }
  return out;
}

export function isTimelineEventActiveAt(e: TimelineEventLike, cutoff: number): boolean {
  return e.position <= cutoff && (e.deletedPos === null || e.deletedPos > cutoff);
}

export function resolveTimelineEventsAt<T extends TimelineEventLike>(events: T[], cutoff: number): T[] {
  return events.filter((e) => isTimelineEventActiveAt(e, cutoff)).sort((a, b) => a.position - b.position);
}

/** Current World view: latest effective version of any entity with status canon (no cutoff). */
export function resolveCurrentCanonEntities<T extends EntityVersionLike>(versions: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const v of versions) {
    if (v.status === 'proposed') continue;
    const arr = groups.get(v.entityId) ?? [];
    arr.push(v);
    groups.set(v.entityId, arr);
  }
  const out: T[] = [];
  for (const arr of groups.values()) {
    const v = pickEffectiveVersion(arr, Number.MAX_SAFE_INTEGER);
    if (v && v.status === 'canon') out.push(v);
  }
  return out;
}
