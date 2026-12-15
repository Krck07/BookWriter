import { randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'bw_session';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function parseCookies(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

/** Per-launch auth: launch token (URL/dev bearer) + session cookie. Tokens live only in memory. */
export class SessionManager {
  readonly launchToken: string;
  readonly sessionToken: string;
  private sessionIssued = false;

  constructor(launchToken?: string) {
    this.launchToken = launchToken ?? randomToken(32);
    this.sessionToken = randomToken(32);
  }

  exchange(token: string): string | null {
    if (!token || !safeEqual(token, this.launchToken)) return null;
    this.sessionIssued = true;
    return this.sessionToken;
  }

  validateCookieValue(value: string | undefined | null): boolean {
    return Boolean(value && safeEqual(value, this.sessionToken));
  }

  validateBearer(header: string | undefined | null): boolean {
    if (!header) return false;
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!m) return false;
    return safeEqual(m[1], this.launchToken) || safeEqual(m[1], this.sessionToken);
  }

  validateCookieHeader(header: string | undefined | null): boolean {
    const cookies = parseCookies(header);
    return this.validateCookieValue(cookies[SESSION_COOKIE]);
  }

  sessionCookieHeader(): string {
    return `${SESSION_COOKIE}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`;
  }
}
