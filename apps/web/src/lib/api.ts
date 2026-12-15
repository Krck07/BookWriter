export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;
  retryable?: boolean;
  provider?: string;
  constructor(status: number, body: any) {
    const err = body?.error ?? {};
    super(err.message || `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = err.code || 'internal';
    this.details = err.details;
    this.retryable = err.retryable;
    this.provider = err.provider;
  }
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'not_configured') return e.message;
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}

export function errorHint(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  switch (e.code) {
    case 'not_configured':
      return 'Open Settings to configure a provider or model profile.';
    case 'provider_unreachable':
      return 'Check that the provider service is running (Ollama/ComfyUI) or your network connection.';
    case 'auth_failed':
      return 'Check or update your OpenRouter API key in Settings → Providers.';
    case 'payment_required':
      return 'Check your OpenRouter credits or key limit.';
    case 'rate_limited':
      return 'Wait a moment and try again.';
    case 'model_not_found':
      return 'Choose another model in Settings → Model Profiles.';
    case 'context_overflow':
      return 'Shorten the selection or choose a larger-context model.';
    case 'conflict_stale':
      return 'Reload the latest version, then regenerate or discard the stale item.';
    case 'locked_field':
      return 'Unlock the field or reject the AI patch.';
    default:
      return null;
  }
}

let sessionReady: Promise<void> | null = null;

export async function ensureSession(): Promise<void> {
  if (sessionReady) return sessionReady;
  sessionReady = (async () => {
    const params = new URLSearchParams(window.location.search);
    const launch = params.get('launch');
    if (launch) {
      const res = await fetch('/api/session', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: launch }),
      });
      if (!res.ok) {
        let body: any = null;
        try {
          body = await res.json();
        } catch {
          /* ignore */
        }
        throw new ApiError(res.status, body ?? { error: { message: 'Could not start a session with the launch token.' } });
      }
      params.delete('launch');
      const qs = params.toString();
      const clean = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', clean);
    }
  })();
  try {
    await sessionReady;
  } catch (e) {
    sessionReady = null;
    throw e;
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: opts.signal,
  });
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/session')) {
      throw new ApiError(res.status, parsed ?? { error: { code: 'auth_failed', message: 'Your session has expired. Reopen BookWriter from the launcher link.' } });
    }
    throw new ApiError(res.status, parsed ?? { error: { message: text || `Request failed (${res.status})` } });
  }
  return parsed as T;
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body?: unknown) => api<T>('POST', path, body ?? {});
export const put = <T = any>(path: string, body?: unknown) => api<T>('PUT', path, body ?? {});
export const patch = <T = any>(path: string, body?: unknown) => api<T>('PATCH', path, body ?? {});
export const del = <T = any>(path: string) => api<T>('DELETE', path);

export interface RunEnvelope {
  seq: number;
  runId: string;
  type: string;
  at: number;
  data: Record<string, any>;
}

const TERMINAL_TYPES = new Set(['run.completed', 'run.failed', 'run.cancelled']);

export function subscribeRun(
  runId: string,
  handlers: {
    onEvent: (ev: RunEnvelope) => void;
    onClose?: () => void;
    onError?: (err: unknown) => void;
  },
  opts: { after?: number; signal?: AbortSignal } = {},
): () => void {
  let aborted = false;
  let lastSeq = opts.after ?? 0;
  let controller: AbortController | null = null;
  let attempt = 0;
  const external = opts.signal;
  const onExternalAbort = () => {
    aborted = true;
    controller?.abort();
  };
  if (external) {
    if (external.aborted) return () => {};
    external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const connect = async () => {
    if (aborted) return;
    controller = new AbortController();
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/events?after=${lastSeq}`, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (res.status === 404) {
        handlers.onError?.(new ApiError(404, { error: { code: 'not_found', message: 'Run not found' } }));
        return;
      }
      if (!res.ok || !res.body) throw new Error(`SSE connection failed (${res.status})`);
      attempt = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          const dataLines: string[] = [];
          let eventType = '';
          for (const rawLine of block.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (line.startsWith('data:')) {
              // Per the SSE spec the single space after the colon is optional.
              dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
            } else if (line.startsWith('event:')) {
              eventType = line.startsWith('event: ') ? line.slice(7) : line.slice(6);
            }
          }
          const dataLine = dataLines.join('\n');
          if (!dataLine) continue;
          let env: RunEnvelope;
          try {
            env = JSON.parse(dataLine);
          } catch {
            continue;
          }
          if (env.seq <= lastSeq) continue;
          lastSeq = env.seq;
          handlers.onEvent(env);
          if (TERMINAL_TYPES.has(env.type) || TERMINAL_TYPES.has(eventType)) {
            aborted = true;
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            handlers.onClose?.();
            return;
          }
        }
      }
      if (!aborted) {
        // Stream ended without terminal event; reconnect from last seq.
        await reconnect();
      }
    } catch (e: any) {
      if (aborted || e?.name === 'AbortError') return;
      handlers.onError?.(e);
      await reconnect();
    }
  };
  const reconnect = async () => {
    if (aborted) return;
    attempt++;
    const delay = Math.min(4000, 250 * 2 ** Math.min(attempt, 4));
    await new Promise((r) => setTimeout(r, delay));
    if (!aborted) await connect();
  };
  void connect();
  return () => {
    aborted = true;
    controller?.abort();
    if (external) external.removeEventListener('abort', onExternalAbort);
  };
}

export function formatRelativeTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatDate(ts: number | null | undefined): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function slugPath(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}
