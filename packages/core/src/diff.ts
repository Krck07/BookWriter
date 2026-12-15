import { stableStringify } from './hash';

export interface FieldDiff {
  path: string;
  before: unknown;
  after: unknown;
  change: 'added' | 'removed' | 'changed';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Computes leaf-level field diffs between two JSON-ish records. Arrays are treated as values. */
export function diffRecords(before: unknown, after: unknown, prefix = ''): FieldDiff[] {
  const out: FieldDiff[] = [];
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const b = before[key];
      const a = after[key];
      if (b === undefined && a === undefined) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (b === undefined) {
        out.push({ path, before: undefined, after: a, change: 'added' });
      } else if (a === undefined) {
        out.push({ path, before: b, after: undefined, change: 'removed' });
      } else if (isPlainObject(b) && isPlainObject(a)) {
        out.push(...diffRecords(b, a, path));
      } else if (stableStringify(b) !== stableStringify(a)) {
        out.push({ path, before: b, after: a, change: 'changed' });
      }
    }
    return out;
  }
  if (stableStringify(before ?? null) !== stableStringify(after ?? null)) {
    out.push({
      path: prefix || '(root)',
      before,
      after,
      change: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
    });
  }
  return out;
}

export function getPath(obj: unknown, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!isPlainObject(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function deletePath(obj: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur)) return;
    cur = cur[parts[i]];
  }
  if (isPlainObject(cur)) delete cur[parts[parts.length - 1]];
}

/** True if a changed leaf path is covered by a locked dot-path. */
export function pathTouchesLocked(path: string, lockedFields: string[]): boolean {
  for (const lf of lockedFields) {
    if (path === lf || path.startsWith(`${lf}.`) || lf.startsWith(`${path}.`)) return true;
  }
  return false;
}

export interface StripLockedResult<T> {
  patch: T;
  stripped: string[];
}

/**
 * Removes locked dot-paths from a partial patch object (mutates a clone).
 * Handles both top-level keys ("name") and nested detail paths ("details.appearance").
 */
export function stripLockedPaths<T extends Record<string, unknown>>(patch: T, lockedFields: string[]): StripLockedResult<T> {
  const clone = structuredClone(patch) as Record<string, unknown>;
  const stripped: string[] = [];
  const visit = (node: Record<string, unknown>, prefix: string) => {
    for (const key of Object.keys(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const exactLocked = lockedFields.some((lf) => lf === path);
      const hasLockedDescendant = lockedFields.some((lf) => lf.startsWith(`${path}.`));
      if (exactLocked) {
        delete node[key];
        stripped.push(path);
        continue;
      }
      if (hasLockedDescendant && isPlainObject(node[key])) {
        visit(node[key] as Record<string, unknown>, path);
        if (Object.keys(node[key] as Record<string, unknown>).length === 0) {
          // Keep an empty object if the patch originally supplied details? Remove empty nested container.
          delete node[key];
        }
      }
    }
  };
  visit(clone, '');
  return { patch: clone as T, stripped };
}

/** Returns locked paths that differ between before and after. */
export function lockedPathsChanged(before: unknown, after: unknown, lockedFields: string[]): string[] {
  if (!lockedFields.length) return [];
  const diffs = diffRecords(before ?? {}, after ?? {});
  const offending = new Set<string>();
  for (const d of diffs) {
    if (pathTouchesLocked(d.path, lockedFields)) offending.add(d.path);
  }
  return [...offending];
}

export function normalizeName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeAliases(aliases: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of aliases ?? []) {
    const trimmed = a.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > maxChars * 0.6 ? lastSpace : maxChars).trimEnd()}…`;
}

export function lastTailByTokens(text: string, maxTokens: number): string {
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return text;
  let tail = text.slice(text.length - maxChars);
  // Cut at paragraph or sentence boundary near the start.
  const para = tail.indexOf('\n\n');
  if (para >= 0 && para < maxChars * 0.25) tail = tail.slice(para + 2);
  else {
    const sent = tail.slice(0, Math.floor(maxChars * 0.25)).search(/[.!?]\s/);
    if (sent >= 0) tail = tail.slice(sent + 2);
  }
  return `…${tail.trimStart()}`;
}
