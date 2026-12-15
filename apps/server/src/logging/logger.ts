import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const REDACT_KEY = /^(authorization|api[-_]?key|apikey|token|launch[-_]?token|session|cookie|secret|password|set-cookie|openrouterApiKey)$/i;
const REDACT_VALUE_PATTERNS: RegExp[] = [/Bearer\s+[A-Za-z0-9._\-]+/gi, /\?launch=[A-Za-z0-9._\-]+/gi];

export interface LogEntry {
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  [key: string]: unknown;
}

export class Logger {
  private dir: string | null = null;
  private secrets = new Set<string>();
  private consoleEnabled = true;
  private level: 'debug' | 'info' | 'warn' | 'error' = 'info';
  private currentFile: string | null = null;

  constructor(opts: { dir?: string | null; console?: boolean; level?: 'debug' | 'info' | 'warn' | 'error' } = {}) {
    this.dir = opts.dir ?? null;
    this.consoleEnabled = opts.console ?? true;
    this.level = opts.level ?? 'info';
  }

  setLibraryDir(dir: string | null): void {
    this.dir = dir;
    this.currentFile = null;
  }

  setConsole(enabled: boolean): void {
    this.consoleEnabled = enabled;
  }

  setLevel(level: 'debug' | 'info' | 'warn' | 'error'): void {
    this.level = level;
  }

  registerSecret(value: string | null | undefined): void {
    if (value && value.length >= 4) this.secrets.add(value);
  }

  unregisterSecret(value: string | null | undefined): void {
    if (value) this.secrets.delete(value);
  }

  redactString(input: string): string {
    let out = input;
    for (const secret of this.secrets) {
      if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]');
    }
    for (const re of REDACT_VALUE_PATTERNS) out = out.replace(re, (m) => (m.startsWith('?launch=') ? '?launch=[REDACTED]' : 'Bearer [REDACTED]'));
    return out;
  }

  sanitize(value: unknown, depth = 0): unknown {
    if (depth > 8) return '[deep]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      const red = this.redactString(value);
      return red.length > 4000 ? `${red.slice(0, 4000)}…[truncated]` : red;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value instanceof Error) return { name: value.name, message: this.redactString(value.message) };
    if (Array.isArray(value)) return value.map((v) => this.sanitize(v, depth + 1));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (REDACT_KEY.test(k) || /token|secret|password|authorization/i.test(k)) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = this.sanitize(v, depth + 1);
        }
      }
      return out;
    }
    return String(value);
  }

  private write(level: LogEntry['level'], msg: string, data?: Record<string, unknown>): void {
    const levels = { debug: 0, info: 1, warn: 2, error: 3 } as const;
    if (levels[level] < levels[this.level]) return;
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      msg: this.redactString(msg),
      ...(data ? (this.sanitize(data) as Record<string, unknown>) : {}),
    };
    if (this.consoleEnabled) {
      const line = `[${entry.ts}] ${level.toUpperCase()} ${entry.msg}${data ? ` ${JSON.stringify(this.sanitize(data))}` : ''}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
    if (this.dir) {
      try {
        mkdirSync(this.dir, { recursive: true });
        const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const file = join(this.dir, `app-${day}.jsonl`);
        this.currentFile = file;
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        /* logging must never crash the app */
      }
    }
  }

  debug(msg: string, data?: Record<string, unknown>): void {
    this.write('debug', msg, data);
  }
  info(msg: string, data?: Record<string, unknown>): void {
    this.write('info', msg, data);
  }
  warn(msg: string, data?: Record<string, unknown>): void {
    this.write('warn', msg, data);
  }
  error(msg: string, data?: Record<string, unknown>): void {
    this.write('error', msg, data);
  }
}
