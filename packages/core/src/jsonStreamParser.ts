/**
 * Incremental JSON helpers for streamed structured output.
 * Input is always the full raw accumulated text; functions are deterministic and cheap enough
 * for progressive parsing (the UI updates items as they complete).
 */

export interface ExtractedArrayItem {
  key: string;
  index: number;
  raw: string;
  value: unknown;
}

function findKeyArrayStart(raw: string, key: string): number {
  // Find "key" followed by optional whitespace and ':' then '['.
  const needle = JSON.stringify(key);
  let from = 0;
  while (true) {
    const at = raw.indexOf(needle, from);
    if (at < 0) return -1;
    let i = at + needle.length;
    // Ensure the quote is not inside a string value: approximate by checking previous non-space char is { or ,
    let p = at - 1;
    while (p >= 0 && /\s/.test(raw[p])) p--;
    if (p >= 0 && raw[p] !== '{' && raw[p] !== ',') {
      from = at + 1;
      continue;
    }
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] !== ':') {
      from = at + 1;
      continue;
    }
    i++;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] !== '[') {
      from = at + 1;
      continue;
    }
    return i + 1; // position after '['
  }
}

function skipWs(raw: string, i: number): number {
  while (i < raw.length && /\s/.test(raw[i])) i++;
  return i;
}

/** Scans a single JSON value starting at i; returns end index (exclusive) or -1 if incomplete. */
function scanValue(raw: string, i: number): number {
  i = skipWs(raw, i);
  if (i >= raw.length) return -1;
  const ch = raw[i];
  if (ch === '"') {
    let j = i + 1;
    while (j < raw.length) {
      if (raw[j] === '\\') {
        j += 2;
        continue;
      }
      if (raw[j] === '"') return j + 1;
      j++;
    }
    return -1;
  }
  if (ch === '{' || ch === '[') {
    const open = ch;
    const close = ch === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let j = i;
    while (j < raw.length) {
      const c = raw[j];
      if (inStr) {
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '"') inStr = false;
        j++;
        continue;
      }
      if (c === '"') {
        inStr = true;
        j++;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    return -1;
  }
  // primitive (number, true, false, null)
  let j = i;
  while (j < raw.length && !/[,\]}\s]/.test(raw[j])) j++;
  if (j >= raw.length) return -1; // could still be streaming
  if (j === i) return -1;
  return j;
}

export function extractCompletedArrayItems(raw: string, keys: string[]): ExtractedArrayItem[] {
  const result: ExtractedArrayItem[] = [];
  for (const key of keys) {
    const start = findKeyArrayStart(raw, key);
    if (start < 0) continue;
    let i = skipWs(raw, start);
    let index = 0;
    while (i < raw.length) {
      i = skipWs(raw, i);
      if (i >= raw.length) break;
      if (raw[i] === ']') break;
      if (raw[i] === ',') {
        i++;
        continue;
      }
      const end = scanValue(raw, i);
      if (end < 0) break;
      const rawItem = raw.slice(i, end);
      try {
        result.push({ key, index, raw: rawItem, value: JSON.parse(rawItem) });
        index++;
      } catch {
        // Malformed item while streaming; wait for more data by stopping here.
        break;
      }
      i = skipWs(raw, end);
    }
  }
  return result;
}

export interface PartialStringField {
  value: string;
  complete: boolean;
  found: boolean;
}

/** Extracts the current value of a top-level string property (even if incomplete). */
export function extractStringField(raw: string, key: string): PartialStringField {
  const needle = JSON.stringify(key);
  let from = 0;
  let pos = -1;
  while (true) {
    const at = raw.indexOf(needle, from);
    if (at < 0) break;
    let p = at - 1;
    while (p >= 0 && /\s/.test(raw[p])) p--;
    let i = at + needle.length;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] !== ':') {
      from = at + 1;
      continue;
    }
    i++;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] !== '"') {
      from = at + 1;
      continue;
    }
    pos = i;
    break;
  }
  if (pos < 0) return { value: '', complete: false, found: false };
  let j = pos + 1;
  let out = '';
  while (j < raw.length) {
    const c = raw[j];
    if (c === '\\') {
      if (j + 1 >= raw.length) break;
      const n = raw[j + 1];
      if (n === 'n') out += '\n';
      else if (n === 't') out += '\t';
      else if (n === 'r') out += '\r';
      else if (n === 'b') out += '\b';
      else if (n === 'f') out += '\f';
      else if (n === 'u') {
        const hex = raw.slice(j + 2, j + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          j += 6;
          continue;
        }
        break;
      } else out += n;
      j += 2;
      continue;
    }
    if (c === '"') return { value: out, complete: true, found: true };
    out += c;
    j++;
  }
  return { value: out, complete: false, found: true };
}

/** Strips a single surrounding ```json ... ``` fence and trims noise around a JSON value. */
export function stripJsonFence(raw: string): string {
  let t = raw.trim();
  const fence = t.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fence) t = fence[1].trim();
  return t;
}

/** Attempts to locate and parse the first JSON object/array in raw text (after fence stripping). */
export function extractJsonValue(raw: string): unknown {
  const t = stripJsonFence(raw);
  try {
    return JSON.parse(t);
  } catch {
    // Fallback: locate first { or [ and match to its closing bracket.
    const firstObj = t.indexOf('{');
    const firstArr = t.indexOf('[');
    const starts = [firstObj, firstArr].filter((x) => x >= 0);
    if (!starts.length) throw new Error('No JSON value found');
    const start = Math.min(...starts);
    const open = t[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          return JSON.parse(t.slice(start, i + 1));
        }
      }
    }
    throw new Error('Incomplete JSON value');
  }
}

/**
 * Given incremental text, returns newly completed streamed items relative to a count of already-emitted
 * items per key. Also returns reply delta since last reply length.
 */
export function diffStreamedItems(
  prevCounts: Record<string, number>,
  raw: string,
  keys: string[],
): { items: Array<ExtractedArrayItem & { globalIndex: number }>; counts: Record<string, number> } {
  const all = extractCompletedArrayItems(raw, keys);
  const items: Array<ExtractedArrayItem & { globalIndex: number }> = [];
  const nextCounts: Record<string, number> = { ...prevCounts };
  const perKeyIndex: Record<string, number> = {};
  for (const it of all) {
    const idx = perKeyIndex[it.key] ?? 0;
    perKeyIndex[it.key] = idx + 1;
    const emitted = prevCounts[it.key] ?? 0;
    if (idx >= emitted) {
      const globalIndex = Object.values(nextCounts).reduce((a, b) => a + b, 0);
      items.push({ ...it, index: idx, globalIndex });
      nextCounts[it.key] = Math.max(nextCounts[it.key] ?? 0, idx + 1);
    }
  }
  return { items, counts: nextCounts };
}
