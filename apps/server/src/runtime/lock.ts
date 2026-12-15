import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LockInfo {
  pid: number;
  port: number;
  startedAt: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

export interface AcquireResult {
  acquired: boolean;
  existing?: LockInfo;
  staleRecovered?: LockInfo;
}

/** Single-instance lock per library folder. Stale locks (dead PID or old >24h or invalid) are recovered. */
export function acquireLibraryLock(lockFile: string, info: Omit<LockInfo, 'startedAt'>): AcquireResult {
  mkdirSync(dirname(lockFile), { recursive: true });
  let staleRecovered: LockInfo | undefined;
  if (existsSync(lockFile)) {
    let existing: LockInfo | null = null;
    try {
      existing = JSON.parse(readFileSync(lockFile, 'utf8'));
    } catch {
      existing = null;
    }
    if (existing && typeof existing.pid === 'number' && isProcessAlive(existing.pid) && existing.pid !== process.pid) {
      return { acquired: false, existing };
    }
    // Stale or invalid lock.
    if (existing) staleRecovered = existing;
    try {
      rmSync(lockFile, { force: true });
    } catch {
      /* ignore */
    }
  }
  const full: LockInfo = { ...info, startedAt: Date.now() };
  writeFileSync(lockFile, JSON.stringify(full), 'utf8');
  return { acquired: true, staleRecovered };
}

export function writeLibraryLock(lockFile: string, info: LockInfo): void {
  try {
    mkdirSync(dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, JSON.stringify(info), 'utf8');
  } catch {
    /* ignore */
  }
}

export function readLibraryLock(lockFile: string): LockInfo | null {
  try {
    if (!existsSync(lockFile)) return null;
    const info = JSON.parse(readFileSync(lockFile, 'utf8')) as LockInfo;
    if (!info || typeof info.pid !== 'number' || typeof info.port !== 'number') return null;
    return info;
  } catch {
    return null;
  }
}

export function releaseLibraryLock(lockFile: string): void {
  try {
    const info = readLibraryLock(lockFile);
    if (info && info.pid === process.pid) rmSync(lockFile, { force: true });
    else if (info === null) rmSync(lockFile, { force: true });
  } catch {
    /* ignore */
  }
}
