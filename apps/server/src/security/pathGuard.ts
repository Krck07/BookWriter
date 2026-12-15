import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AppError } from '@bookwriter/shared';

/** Resolves a relative path inside baseDir, rejecting traversal/absolute escapes. */
export function resolveWithin(baseDir: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new AppError('validation_failed', 'Invalid file path');
  }
  if (isAbsolute(relativePath)) throw new AppError('validation_failed', 'Absolute paths are not allowed');
  const base = resolve(baseDir);
  const target = resolve(base, relativePath);
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AppError('validation_failed', 'Path escapes allowed directory');
  }
  return target;
}

export function isWithin(baseDir: string, targetPath: string): boolean {
  const base = resolve(baseDir);
  const target = resolve(targetPath);
  const rel = relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function safeFileName(name: string, fallback = 'file'): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned.slice(0, 120) || fallback;
}

export function relativeToBase(baseDir: string, target: string): string {
  return relative(resolve(baseDir), resolve(target)).split(sep).join('/');
}
