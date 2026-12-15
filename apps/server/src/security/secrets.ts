import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError } from '@bookwriter/shared';
import type { Logger } from '../logging/logger';

export interface Encryptor {
  protect(plain: string): Promise<string>;
  unprotect(cipher: string): Promise<string>;
}

const DPAPI_SCRIPT = (action: 'Protect' | 'Unprotect') =>
  `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); $bytes=[Convert]::FromBase64String($in); $out=[System.Security.Cryptography.ProtectedData]::${action}($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($out))`;

async function runPowerShell(action: 'Protect' | 'Unprotect', inputB64: string): Promise<string> {
  const proc = Bun.spawn(['powershell', '-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT(action)], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  proc.stdin.write(inputB64);
  proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`DPAPI ${action} failed (exit ${code}): ${stderr.slice(0, 200)}`);
  }
  return stdout.trim();
}

/** Windows DPAPI CurrentUser encryptor using a PowerShell subprocess (no secrets in argv). */
export class DpapiEncryptor implements Encryptor {
  async protect(plain: string): Promise<string> {
    const b64 = Buffer.from(plain, 'utf8').toString('base64');
    if (process.platform !== 'win32') {
      // Non-Windows fallback for portable dev: not secure, clearly marked.
      return `b64:${Buffer.from(plain, 'utf8').toString('base64')}`;
    }
    return runPowerShell('Protect', b64);
  }

  async unprotect(cipher: string): Promise<string> {
    if (cipher.startsWith('b64:')) {
      return Buffer.from(cipher.slice(4), 'base64').toString('utf8');
    }
    const b64 = await runPowerShell('Unprotect', cipher);
    return Buffer.from(b64, 'base64').toString('utf8');
  }
}

/** Simple reversible test encryptor to exercise store logic without Windows DPAPI. */
export class TestEncryptor implements Encryptor {
  private readonly map = new Map<string, string>();
  private key = 0x5a;
  async protect(plain: string): Promise<string> {
    const data = Buffer.from(plain, 'utf8');
    const out = Buffer.from(data.map((b) => b ^ this.key));
    const token = `enc:${out.toString('base64')}`;
    this.map.set(token, plain);
    return token;
  }
  async unprotect(cipher: string): Promise<string> {
    if (!cipher.startsWith('enc:')) throw new Error('tampered');
    const raw = Buffer.from(cipher.slice(4), 'base64').map((b) => b ^ this.key);
    return Buffer.from(raw).toString('utf8');
  }
}

interface SecretFile {
  entries: Record<string, { cipher: string; last4: string }>;
}

export class SecretStore {
  private readonly filePath: string;
  private readonly encryptor: Encryptor;
  private readonly logger?: Logger;
  private cache = new Map<string, string>();

  constructor(filePath: string, encryptor: Encryptor = new DpapiEncryptor(), logger?: Logger) {
    this.filePath = filePath;
    this.encryptor = encryptor;
    this.logger = logger;
  }

  private readFile(): SecretFile {
    if (!existsSync(this.filePath)) return { entries: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || typeof parsed.entries !== 'object') return { entries: {} };
      return parsed as SecretFile;
    } catch {
      return { entries: {} };
    }
  }

  private writeFile(data: SecretFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      // Best-effort permissions on POSIX; on Windows DPAPI is the protection.
      chmodSync(this.filePath, 0o600);
    } catch {
      /* ignore */
    }
  }

  async set(name: string, value: string): Promise<void> {
    const cipher = await this.encryptor.protect(value);
    const data = this.readFile();
    data.entries[name] = { cipher, last4: value.slice(-4) };
    this.writeFile(data);
    this.cache.set(name, value);
    this.logger?.registerSecret(value);
  }

  async get(name: string): Promise<string | null> {
    const cached = this.cache.get(name);
    if (cached !== undefined) return cached;
    const data = this.readFile();
    const entry = data.entries[name];
    if (!entry) return null;
    try {
      const plain = await this.encryptor.unprotect(entry.cipher);
      this.cache.set(name, plain);
      this.logger?.registerSecret(plain);
      return plain;
    } catch {
      this.logger?.warn('Failed to decrypt stored secret', { name });
      throw new AppError('internal', 'Stored secret could not be decrypted. Re-enter it in Settings.');
    }
  }

  async delete(name: string): Promise<void> {
    const data = this.readFile();
    const old = this.cache.get(name);
    if (old) this.logger?.unregisterSecret(old);
    delete data.entries[name];
    this.writeFile(data);
    this.cache.delete(name);
  }

  info(name: string): { configured: boolean; last4: string | null } {
    const data = this.readFile();
    const entry = data.entries[name];
    return { configured: Boolean(entry), last4: entry?.last4 ?? null };
  }

  async has(name: string): Promise<boolean> {
    return Boolean(this.readFile().entries[name]);
  }

  /** Warms the in-memory cache and registers secrets for redaction. */
  async preload(names: string[]): Promise<void> {
    for (const n of names) {
      try {
        await this.get(n);
      } catch {
        /* keep going; surfaced when used */
      }
    }
  }
}
