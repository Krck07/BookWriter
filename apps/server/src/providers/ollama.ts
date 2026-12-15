import { AppError } from '@bookwriter/shared';
import type {
  ChatMessage,
  EmbeddingModelInfo,
  EmbeddingProvider,
  EmbeddingRequest,
  EmbeddingResult,
  TextModelInfo,
  TextProvider,
  TextRequest,
  TextStreamEvent,
  Usage,
} from './types';
import { mapHttpStatus, normalizeFetchError, normalizeUsage, readErrorBody } from './util';

export interface OllamaAdapterOptions {
  baseUrl: () => string;
  fetchImpl?: typeof fetch;
  stallTimeoutMs?: number;
  connectTimeoutMs?: number;
}

async function readErrorBodyWithTimeout(res: Response): Promise<string> {
  return readErrorBody(res);
}

export class OllamaAdapter implements TextProvider, EmbeddingProvider {
  readonly id = 'ollama' as const;
  private baseUrl: () => string;
  private fetchImpl: typeof fetch;
  private stallTimeoutMs: number;
  private connectTimeoutMs: number;
  private showCache = new Map<string, TextModelInfo>();

  constructor(opts: OllamaAdapterOptions) {
    this.baseUrl = opts.baseUrl;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.stallTimeoutMs = opts.stallTimeoutMs ?? 120_000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3000;
  }

  private url(path: string): string {
    return `${this.baseUrl().replace(/\/$/, '')}${path}`;
  }

  private async request(path: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
    const ctrl = new AbortController();
    const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const onAbort = () => ctrl.abort();
    init.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.fetchImpl(this.url(path), { ...init, signal: ctrl.signal });
    } catch (e) {
      const timedOut = timer !== null && ctrl.signal.aborted && !(init.signal as AbortSignal | undefined)?.aborted;
      throw normalizeFetchError(e, 'ollama', init.signal as AbortSignal | undefined, timedOut);
    } finally {
      if (timer) clearTimeout(timer);
      init.signal?.removeEventListener('abort', onAbort);
    }
  }

  async listModels(signal?: AbortSignal): Promise<TextModelInfo[]> {
    const res = await this.request('/api/tags', { method: 'GET', signal }, this.connectTimeoutMs);
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBodyWithTimeout(res), 'ollama');
    const data = (await res.json()) as any;
    const models = Array.isArray(data?.models) ? data.models : [];
    return models.map((m: any) => ({
      id: String(m.name ?? m.model ?? ''),
      label: String(m.name ?? ''),
      contextWindow: null,
      maxOutputTokens: null,
      capabilities: ['completion'],
      pricing: m.details ?? undefined,
    })).filter((m: TextModelInfo) => Boolean(m.id));
  }

  async showModel(model: string, signal?: AbortSignal): Promise<TextModelInfo> {
    const cached = this.showCache.get(model);
    if (cached) return cached;
    const res = await this.request(
      '/api/show',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }), signal },
      this.connectTimeoutMs,
    );
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'ollama');
    const data = (await res.json()) as any;
    const caps: string[] = Array.isArray(data?.capabilities) ? data.capabilities.map(String) : [];
    let contextWindow: number | null = null;
    const info = data?.model_info ?? {};
    const arch = typeof info?.['general.architecture'] === 'string' ? info['general.architecture'] : null;
    const candidates = [
      arch ? info?.[`${arch}.context_length`] : undefined,
      info?.['context_length'],
      ...Object.entries(info)
        .filter(([k]) => k.endsWith('.context_length'))
        .map(([, v]) => v),
    ];
    for (const c of candidates) {
      if (typeof c === 'number' && c > 0) {
        contextWindow = c;
        break;
      }
    }
    const out: TextModelInfo = {
      id: model,
      contextWindow,
      maxOutputTokens: null,
      capabilities: caps.length ? caps : ['completion'],
    };
    this.showCache.set(model, out);
    return out;
  }

  async *generateText(req: TextRequest, signal: AbortSignal): AsyncIterable<TextStreamEvent> {
    const options: Record<string, unknown> = {};
    if (req.params.temperature !== undefined) options.temperature = req.params.temperature;
    if (req.params.topP !== undefined) options.top_p = req.params.topP;
    if (req.params.maxOutputTokens !== undefined) options.num_predict = req.params.maxOutputTokens;
    if (req.params.numCtx !== undefined) options.num_ctx = req.params.numCtx;
    if (req.params.stop?.length) options.stop = req.params.stop;
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream: true,
      options,
    };
    if (req.params.jsonSchema) body.format = req.params.jsonSchema;
    else if (req.params.jsonMode) body.format = 'json';

    const ctrl = new AbortController();
    let timedOut = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, this.stallTimeoutMs);
    };
    const onExternalAbort = () => ctrl.abort();
    if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
    signal.addEventListener('abort', onExternalAbort, { once: true });

    let res: Response;
    try {
      resetStall();
      res = await this.fetchImpl(this.url('/api/chat'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw normalizeFetchError(e, 'ollama', signal, timedOut);
    }
    if (!res.ok) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw mapHttpStatus(res.status, await readErrorBody(res), 'ollama');
    }
    if (!res.body) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw new AppError('provider_error', 'Ollama returned an empty stream', { provider: 'ollama' });
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usage: Usage = {};
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetStall();
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let parsed: any;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (parsed?.error) {
            throw new AppError('provider_error', `Ollama error: ${String(parsed.error)}`, { provider: 'ollama' });
          }
          const text = parsed?.message?.content;
          if (typeof text === 'string' && text.length > 0) yield { type: 'text_delta', text };
          if (parsed?.done) {
            usage = normalizeUsage(parsed);
          }
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail) {
        try {
          const parsed = JSON.parse(tail);
          if (typeof parsed?.message?.content === 'string' && parsed.message.content) {
            yield { type: 'text_delta', text: parsed.message.content };
          }
          if (parsed?.done) usage = normalizeUsage(parsed);
        } catch {
          /* ignore trailing partial */
        }
      }
      if (Object.keys(usage).length) yield { type: 'usage', usage };
      yield { type: 'done' };
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
      if (timedOut) throw new AppError('timeout', 'Ollama stream stalled (no data received)', { provider: 'ollama', retryable: true });
      throw normalizeFetchError(e, 'ollama', signal, timedOut);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  async listEmbeddingModels(signal?: AbortSignal): Promise<EmbeddingModelInfo[]> {
    const models = await this.listModels(signal);
    return models
      .filter((m) => /embed|bge|nomic|mxbai|all-minilm|snowflake/i.test(m.id))
      .map((m) => ({ id: m.id, dim: null, contextWindow: m.contextWindow ?? null }));
  }

  async embed(req: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult> {
    if (signal?.aborted) throw new AppError('cancelled', 'Embedding cancelled');
    const vectors: Float32Array[] = [];
    let dim = 0;
    const batches: string[][] = [];
    for (let i = 0; i < req.inputs.length; i += 64) batches.push(req.inputs.slice(i, i + 64));
    for (const batch of batches) {
      let res = await this.request(
        '/api/embed',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: req.model, input: batch }),
          signal,
        },
        undefined,
      );
      if (res.status === 404) {
        // Older Ollama fallback: /api/embeddings per input.
        for (const text of batch) {
          const r2 = await this.request(
            '/api/embeddings',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: req.model, prompt: text }),
              signal,
            },
            undefined,
          );
          if (!r2.ok) throw mapHttpStatus(r2.status, await readErrorBody(r2), 'ollama');
          const j2 = (await r2.json()) as any;
          const emb = j2?.embedding;
          if (!Array.isArray(emb)) throw new AppError('provider_error', 'Ollama embeddings response missing vector', { provider: 'ollama' });
          dim = emb.length;
          vectors.push(Float32Array.from(emb));
        }
        continue;
      }
      if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'ollama');
      const data = (await res.json()) as any;
      const embs = Array.isArray(data?.embeddings) ? data.embeddings : [];
      if (embs.length !== batch.length) {
        throw new AppError('provider_error', `Ollama returned ${embs.length} embeddings for ${batch.length} inputs`, { provider: 'ollama' });
      }
      for (const emb of embs) {
        if (!Array.isArray(emb)) throw new AppError('provider_error', 'Ollama returned a malformed embedding', { provider: 'ollama' });
        if (!dim) dim = emb.length;
        if (emb.length !== dim) throw new AppError('provider_error', 'Inconsistent embedding dimensions from Ollama', { provider: 'ollama' });
        vectors.push(Float32Array.from(emb));
      }
    }
    return { vectors, dim, model: req.model, usage: { promptTokens: Math.ceil(req.inputs.join('').length / 4) } };
  }
}

export type { ChatMessage };
