import type { Context } from 'hono';
import type { z } from 'zod';
import { AppError, uuidv7 } from '@bookwriter/shared';
import type { AppContext } from '../context';

export async function parseJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError('validation_failed', 'Request body must be valid JSON');
  }
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new AppError('validation_failed', 'Request validation failed', {
      details: res.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
    });
  }
  return res.data;
}

export function parseQueryNumber(c: Context, key: string, fallback?: number): number | undefined {
  const v = c.req.query(key);
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function requestId(c: Context): string {
  return (c.get('requestId' as never) as string) || uuidv7();
}

export function requireProfile(ctx: AppContext, task: string) {
  return ctx.gateway.requireProfile(task);
}

export function textLane(ctx: AppContext, task: string): 'text_local' | 'text_remote' {
  const p = ctx.gateway.getProfile(task);
  return p?.provider === 'openrouter' ? 'text_remote' : 'text_local';
}

export function assertBook(ctx: AppContext, bookId: string) {
  const book = ctx.db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
  if (!book) throw new AppError('not_found', 'Book not found');
  return book;
}

export function assertBranch(ctx: AppContext, bookId: string, branchId: string) {
  const branch = ctx.db.get<any>('SELECT * FROM branches WHERE id = ? AND book_id = ?', [branchId, bookId]);
  if (!branch) throw new AppError('not_found', 'Branch not found');
  return branch;
}
