import { AppError } from '@bookwriter/shared';
import type { Usage } from './types';

export async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 1000);
  } catch {
    return '';
  }
}

export function extractProviderMessage(body: string): string {
  try {
    const j = JSON.parse(body);
    if (typeof j?.error?.message === 'string') return j.error.message;
    if (typeof j?.message === 'string') return j.message;
    if (typeof j?.error === 'string') return j.error;
  } catch {
    /* ignore */
  }
  return body.slice(0, 300);
}

export function mapHttpStatus(
  status: number,
  body: string,
  provider: string,
  opts: { retryAfter?: string | null } = {},
): AppError {
  const message = extractProviderMessage(body) || `HTTP ${status}`;
  const lower = message.toLowerCase();
  const details: Record<string, unknown> = { status, body: body.slice(0, 400) };
  if (opts.retryAfter) details.retryAfter = opts.retryAfter;
  if (status === 401) return new AppError('auth_failed', `Authentication failed with ${provider}: ${message}`, { provider, details });
  if (status === 402) return new AppError('payment_required', `${provider} payment required: ${message}`, { provider, details });
  if (status === 403) {
    if (/limit|credit|payment|quota|billing/.test(lower)) {
      return new AppError('payment_required', `${provider} key limit or billing issue: ${message}`, { provider, details });
    }
    return new AppError('auth_failed', `${provider} rejected the request: ${message}`, { provider, details });
  }
  if (status === 429) {
    return new AppError('rate_limited', `${provider} rate limit reached: ${message}`, {
      provider,
      details: { ...details, retryAfter: opts.retryAfter ?? null },
      retryable: false,
    });
  }
  if (status === 404) {
    if (/model/i.test(lower)) return new AppError('model_not_found', `${provider} model not found: ${message}`, { provider, details });
    return new AppError('not_found', `${provider}: ${message}`, { provider, details });
  }
  if (status === 400 || status === 413 || status === 422) {
    if (/context|token|too long|maximum.*length|exceed/.test(lower)) {
      return new AppError('context_overflow', `${provider} context overflow: ${message}`, { provider, details });
    }
    return new AppError('provider_error', `${provider} rejected the request: ${message}`, { provider, details, retryable: false });
  }
  if (status >= 500) {
    return new AppError('provider_error', `${provider} server error (${status}): ${message}`, { provider, details, retryable: true });
  }
  return new AppError('provider_error', `${provider} error (${status}): ${message}`, { provider, details });
}

export function normalizeFetchError(e: unknown, provider: string, signal?: AbortSignal, timedOut = false): AppError {
  if (e instanceof AppError) return e;
  if (timedOut) return new AppError('timeout', `${provider} did not respond in time`, { provider, retryable: true });
  if (signal?.aborted) return new AppError('cancelled', 'Cancelled');
  const msg = e instanceof Error ? e.message : String(e);
  return new AppError('provider_unreachable', `${provider} is unreachable: ${msg}`, { provider, retryable: true });
}

export function normalizeUsage(raw: any): Usage {
  if (!raw || typeof raw !== 'object') return {};
  const promptTokens = raw.prompt_tokens ?? raw.promptTokens ?? raw.prompt_eval_count;
  const completionTokens = raw.completion_tokens ?? raw.completionTokens ?? raw.eval_count;
  const totalTokens = raw.total_tokens ?? raw.totalTokens ?? (promptTokens != null && completionTokens != null ? promptTokens + completionTokens : undefined);
  const costUsd = raw.cost ?? raw.cost_usd ?? raw.costUsd;
  const out: Usage = {};
  if (promptTokens != null) out.promptTokens = Number(promptTokens);
  if (completionTokens != null) out.completionTokens = Number(completionTokens);
  if (totalTokens != null) out.totalTokens = Number(totalTokens);
  if (costUsd != null) out.costUsd = Number(costUsd);
  return out;
}

export function addUsage(a: Usage, b: Usage): Usage {
  const out: Usage = { ...a };
  for (const k of ['promptTokens', 'completionTokens', 'totalTokens', 'costUsd'] as const) {
    if (b[k] !== undefined) out[k] = (Number(out[k] ?? 0) || 0) + Number(b[k]);
  }
  return out;
}

export function concatVectors(vectors: Float32Array[]): Float32Array | null {
  return vectors.length ? vectors[0] : null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function vectorToBlob(v: Float32Array): Uint8Array {
  const buf = new ArrayBuffer(v.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < v.length; i++) view.setFloat32(i * 4, v[i], true);
  return new Uint8Array(buf);
}

export function blobToVector(blob: Uint8Array): Float32Array {
  const len = Math.floor(blob.byteLength / 4);
  const out = new Float32Array(len);
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  for (let i = 0; i < len; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}
