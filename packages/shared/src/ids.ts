const MAX_74 = (1n << 74n) - 1n;
let lastMs = -1;
let lastRand = 0n;

function random74(): bigint {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v & MAX_74;
}

/** Generates a monotonic UUIDv7 string (lexicographic order matches creation order). */
export function uuidv7(now: number = Date.now()): string {
  let ms = Math.floor(now);
  if (ms > lastMs) {
    lastMs = ms;
    lastRand = random74();
  } else {
    // Same or earlier timestamp (clock step back): keep order monotonic.
    ms = lastMs;
    lastRand = (lastRand + 1n) & MAX_74;
    if (lastRand === 0n) {
      lastMs += 1;
      ms = lastMs;
    }
  }
  const bytes = new Uint8Array(16);
  let ts = BigInt(ms);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }
  let r = lastRand;
  for (let i = 15; i >= 6; i--) {
    bytes[i] = Number(r & 0xffn);
    r >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  let out = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function uuidv7Timestamp(id: string): number {
  const hex = id.replace(/-/g, '').slice(0, 12);
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) throw new Error('Invalid UUID');
  return Number.parseInt(hex, 16);
}

export function isUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Current UTC epoch milliseconds. */
export function nowMs(): number {
  return Date.now();
}
