import { AppError } from '@bookwriter/shared';
import type {
  EmbeddingModelInfo,
  EmbeddingProvider,
  EmbeddingRequest,
  EmbeddingResult,
  ImageDiscovery,
  ImageModelCapability,
  ImageProvider,
  ImageRequest,
  ImageResult,
  TextModelInfo,
  TextProvider,
  TextRequest,
  TextStreamEvent,
  Usage,
} from './types';
import {
  addUsage,
  base64ToBytes,
  bytesToBase64,
  mapHttpStatus,
  normalizeFetchError,
  normalizeUsage,
  readErrorBody,
} from './util';

export interface OpenRouterOptions {
  baseUrl: () => string;
  getApiKey: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  stallTimeoutMs?: number;
  connectTimeoutMs?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('cancelled', 'Cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AppError('cancelled', 'Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class OpenRouterAdapter implements TextProvider, EmbeddingProvider {
  readonly id = 'openrouter' as const;
  private baseUrl: () => string;
  private getApiKey: () => Promise<string | null>;
  private fetchImpl: typeof fetch;
  private stallTimeoutMs: number;
  private connectTimeoutMs: number;
  private modelSupport = new Map<string, Set<string>>();
  private modelCache: TextModelInfo[] | null = null;

  constructor(opts: OpenRouterOptions) {
    this.baseUrl = opts.baseUrl;
    this.getApiKey = opts.getApiKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.stallTimeoutMs = opts.stallTimeoutMs ?? 120_000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 15000;
  }

  private url(path: string): string {
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl().replace(/\/$/, '')}${p}`;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const key = await this.getApiKey();
    if (!key) {
      throw new AppError('not_configured', 'OpenRouter API key is not configured. Add it in Settings → Providers.');
    }
    return {
      Authorization: `Bearer ${key}`,
      'X-Title': 'BookWriter',
      ...extra,
    };
  }

  private async request(path: string, init: RequestInit, timeoutMs?: number, signal?: AbortSignal): Promise<Response> {
    const headers = await this.headers((init.headers as Record<string, string>) ?? {});
    const ctrl = new AbortController();
    const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.fetchImpl(this.url(path), { ...init, headers, signal: ctrl.signal });
    } catch (e) {
      const timedOut = timer !== null && ctrl.signal.aborted && !signal?.aborted;
      throw normalizeFetchError(e, 'openrouter', signal, timedOut);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async validateKey(signal?: AbortSignal): Promise<{ valid: boolean; label?: string; limit?: unknown }> {
    const res = await this.request('/key', { method: 'GET' }, this.connectTimeoutMs, signal);
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter');
    const data = (await res.json()) as any;
    return { valid: true, label: data?.data?.label ?? data?.label, limit: data?.data?.limit ?? data?.limit };
  }

  async listModels(signal?: AbortSignal): Promise<TextModelInfo[]> {
    const res = await this.request('/models', { method: 'GET' }, this.connectTimeoutMs, signal);
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter');
    const data = (await res.json()) as any;
    const models = Array.isArray(data?.data) ? data.data : [];
    const out: TextModelInfo[] = [];
    for (const m of models) {
      const id = String(m?.id ?? '');
      if (!id) continue;
      const outMods: string[] = Array.isArray(m?.architecture?.output_modalities)
        ? m.architecture.output_modalities
        : typeof m?.architecture?.modality === 'string'
          ? m.architecture.modality.split('->')[1]?.split(',').map((s: string) => s.trim()) ?? []
          : ['text'];
      const supported: string[] = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
      this.modelSupport.set(id, new Set(supported));
      const caps = ['completion'];
      if (outMods.some((s) => /embed/i.test(s))) caps.push('embedding');
      if (supported.includes('response_format')) caps.push('response_format');
      const info: TextModelInfo = {
        id,
        label: m?.name ? String(m.name) : id,
        contextWindow: typeof m?.context_length === 'number' ? m.context_length : typeof m?.context_window === 'number' ? m.context_window : null,
        maxOutputTokens:
          typeof m?.top_provider?.max_completion_tokens === 'number'
            ? m.top_provider.max_completion_tokens
            : typeof m?.max_output_tokens === 'number'
              ? m.max_output_tokens
              : null,
        capabilities: caps,
        pricing: m?.pricing,
        outputModalities: outMods,
      } as TextModelInfo & { outputModalities: string[] };
      out.push(info);
    }
    this.modelCache = out;
    return out;
  }

  async listEmbeddingModels(signal?: AbortSignal): Promise<EmbeddingModelInfo[]> {
    const models = await this.listModels(signal);
    return models
      .filter((m) => {
        const oms = (m as any).outputModalities as string[] | undefined;
        return (m.capabilities ?? []).includes('embedding') || (oms ?? []).some((o) => /embed/i.test(o)) || /embed/i.test(m.id);
      })
      .map((m) => ({ id: m.id, dim: null, contextWindow: m.contextWindow ?? null }));
  }

  supportsJsonMode(model: string): boolean {
    const caps = this.modelSupport.get(model);
    return Boolean(caps?.has('response_format'));
  }

  async *generateText(req: TextRequest, signal: AbortSignal): AsyncIterable<TextStreamEvent> {
    if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.params.temperature !== undefined) body.temperature = req.params.temperature;
    if (req.params.maxOutputTokens !== undefined) body.max_tokens = req.params.maxOutputTokens;
    if (req.params.topP !== undefined) body.top_p = req.params.topP;
    if (req.params.stop?.length) body.stop = req.params.stop;
    if (req.params.jsonMode) {
      // Only send response_format when catalog knowledge says the model supports it (or catalog not loaded).
      const caps = this.modelSupport.get(req.model);
      if (!caps || caps.has('response_format')) body.response_format = { type: 'json_object' };
    }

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
    signal.addEventListener('abort', onExternalAbort, { once: true });
    const headers = await this.headers({ 'Content-Type': 'application/json' });

    let res: Response;
    try {
      resetStall();
      res = await this.fetchImpl(this.url('/chat/completions'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw normalizeFetchError(e, 'openrouter', signal, timedOut);
    }
    if (!res.ok) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter', { retryAfter: res.headers.get('retry-after') });
    }
    if (!res.body) {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener('abort', onExternalAbort);
      throw new AppError('provider_error', 'OpenRouter returned an empty stream', { provider: 'openrouter' });
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usage: Usage = {};
    let sawDone = false;
    const processLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) return null;
      if (!trimmed.startsWith('data:')) return null;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') {
        sawDone = true;
        return null;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return null;
      }
      if (parsed?.error) {
        throw mapHttpStatus(Number(parsed.error.code ?? 500), JSON.stringify(parsed), 'openrouter');
      }
      if (parsed?.usage) usage = addUsage(usage, normalizeUsage(parsed.usage));
      const delta = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.text;
      if (typeof delta === 'string' && delta.length > 0) return delta;
      return null;
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetStall();
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          const out = processLine(line);
          if (out) yield { type: 'text_delta', text: out };
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const out = processLine(buffer);
        if (out) yield { type: 'text_delta', text: out };
      }
      if (Object.keys(usage).length) yield { type: 'usage', usage };
      yield { type: 'done' };
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
      if (timedOut) throw new AppError('timeout', 'OpenRouter stream stalled', { provider: 'openrouter', retryable: true });
      throw normalizeFetchError(e, 'openrouter', signal, timedOut);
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

  async embed(req: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult> {
    if (signal?.aborted) throw new AppError('cancelled', 'Embedding cancelled');
    const vectors: Float32Array[] = [];
    let dim = 0;
    let usage: Usage = {};
    for (let i = 0; i < req.inputs.length; i += 64) {
      const batch = req.inputs.slice(i, i + 64);
      const res = await this.request(
        '/embeddings',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: req.model, input: batch, encoding_format: 'float' }),
        },
        undefined,
        signal,
      );
      if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter', { retryAfter: res.headers.get('retry-after') });
      const data = (await res.json()) as any;
      const items: any[] = Array.isArray(data?.data) ? [...data.data] : [];
      items.sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
      if (items.length !== batch.length) {
        throw new AppError('provider_error', `OpenRouter returned ${items.length} embeddings for ${batch.length} inputs`, { provider: 'openrouter' });
      }
      for (const item of items) {
        const emb = item?.embedding;
        if (!Array.isArray(emb)) throw new AppError('provider_error', 'OpenRouter returned a malformed embedding', { provider: 'openrouter' });
        if (!dim) dim = emb.length;
        if (emb.length !== dim) throw new AppError('provider_error', 'Inconsistent embedding dimensions from OpenRouter', { provider: 'openrouter' });
        vectors.push(Float32Array.from(emb));
      }
      if (data?.usage) usage = addUsage(usage, normalizeUsage(data.usage));
    }
    return { vectors, dim, model: req.model, usage };
  }
}

export interface OpenRouterImageOptions {
  baseUrl: () => string;
  getApiKey: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  useJobs?: 'auto' | 'always' | 'never';
  pollIntervalMs?: number;
  pollMaxIntervalMs?: number;
  maxPollMs?: number;
  connectTimeoutMs?: number;
}

interface PreparedReference {
  type: 'image_url';
  image_url: { url: string };
}

export class OpenRouterImageProvider implements ImageProvider {
  readonly id = 'openrouter' as const;
  private baseUrl: () => string;
  private getApiKey: () => Promise<string | null>;
  private fetchImpl: typeof fetch;
  private useJobs: 'auto' | 'always' | 'never';
  private pollIntervalMs: number;
  private pollMaxIntervalMs: number;
  private maxPollMs: number;
  private connectTimeoutMs: number;
  private discoveryCache: ImageDiscovery | null = null;

  constructor(opts: OpenRouterImageOptions) {
    this.baseUrl = opts.baseUrl;
    this.getApiKey = opts.getApiKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.useJobs = opts.useJobs ?? 'auto';
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.pollMaxIntervalMs = opts.pollMaxIntervalMs ?? 10000;
    this.maxPollMs = opts.maxPollMs ?? 15 * 60 * 1000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 60000;
  }

  private url(path: string): string {
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl().replace(/\/$/, '')}${p}`;
  }

  private async authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const key = await this.getApiKey();
    if (!key) throw new AppError('not_configured', 'OpenRouter API key is not configured. Add it in Settings → Providers.');
    return { Authorization: `Bearer ${key}`, 'X-Title': 'BookWriter', ...extra };
  }

  async discover(signal?: AbortSignal): Promise<ImageDiscovery> {
    if (this.discoveryCache) return this.discoveryCache;
    const headers = await this.authHeaders();
    let res: Response;
    try {
      res = await this.fetchImpl(this.url('/images/models'), { method: 'GET', headers, signal });
    } catch (e) {
      throw normalizeFetchError(e, 'openrouter', signal);
    }
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter');
    const data = (await res.json()) as any;
    const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    const models: ImageModelCapability[] = list.map((m: any) => {
      const sp = m?.supported_parameters ?? {};
      const aspectRatios: string[] = Array.isArray(sp?.aspect_ratio)
        ? sp.aspect_ratio.map(String)
        : Array.isArray(sp?.aspect_ratios)
          ? sp.aspect_ratios.map(String)
          : Array.isArray(m?.aspect_ratios)
            ? m.aspect_ratios
            : ['2:3', '3:2', '16:9', '1:1'];
      const resolutions: string[] = Array.isArray(sp?.resolution)
        ? sp.resolution.map((r: any) => String(r))
        : Array.isArray(sp?.resolutions)
          ? sp.resolutions.map(String)
          : [];
      let priceHint: string | undefined;
      if (Array.isArray(m?.pricing) && m.pricing.length) {
        const parts = m.pricing
          .filter((p: any) => p?.cost_usd != null || p?.cost != null)
          .map((p: any) => `$${Number(p.cost_usd ?? p.cost).toFixed(3)}${p.unit ? `/${p.unit}` : ''}`);
        if (parts.length) priceHint = parts.join(', ');
      } else if (m?.pricing?.image) {
        priceHint = `$${m.pricing.image}/image`;
      }
      return {
        id: String(m?.id ?? ''),
        label: m?.name ? String(m.name) : String(m?.id ?? ''),
        aspectRatios,
        resolutions,
        supportsReferences: Array.isArray(sp?.input_references) || Boolean(sp?.input_references) || Boolean(m?.supports_references),
        maxReferences: Array.isArray(sp?.input_references) ? sp.input_references.length : typeof sp?.input_references === 'object' && sp?.input_references?.max ? sp.input_references.max : undefined,
        priceHint,
      };
    }).filter((m: ImageModelCapability) => Boolean(m.id));
    this.discoveryCache = { models, raw: data };
    return this.discoveryCache;
  }

  async generateImage(req: ImageRequest, opts: { signal?: AbortSignal; onProgress?: (p: any) => void }): Promise<ImageResult> {
    const { signal, onProgress } = opts;
    const headers = await this.authHeaders({ 'Content-Type': 'application/json' });
    const model = req.model || 'openrouter/auto';
    const aspect = req.aspectRatio ?? (req.kind === 'cover' ? '2:3' : '3:2');
    let prompt = req.prompt;
    const body: Record<string, unknown> = {
      model,
      aspect_ratio: aspect,
      n: 1,
      response_format: 'b64_json',
    };
    if (req.negativePrompt && req.negativePrompt.trim()) {
      // Fold negatives into the prompt for broad model compatibility (additive, never replaces prompt).
      prompt = `${prompt}\nAvoid: ${req.negativePrompt}`;
    }
    body.prompt = prompt;
    if (req.resolution) body.resolution = req.resolution;
    if (req.seed !== undefined) body.seed = req.seed;
    const refs: PreparedReference[] = (req.references ?? []).map((r) => ({
      type: 'image_url',
      image_url: { url: `data:${r.mime};base64,${bytesToBase64(r.bytes)}` },
    }));
    if (refs.length) body.input_references = refs;

    const wantsAsync = this.useJobs === 'always' || (this.useJobs === 'auto' && (/async|slow/i.test(model) || Boolean(req.taskInput?.useAsyncJobs)));
    if (wantsAsync) {
      return this.generateViaJob(body, headers, opts);
    }
    onProgress?.({ stage: 'generating', label: 'Requesting image from OpenRouter…', indeterminate: true });
    const res = await this.postJson('/images', body, headers, signal);
    const usage = normalizeUsage(res.usage);
    onProgress?.({ stage: 'downloading', label: 'Saving image', fraction: 0.9 });
    const result = await this.decodeImageResponse(res, signal);
    return { ...result, usage: { ...usage, ...(res.usage ? { raw: res.usage } : {}) } };
  }

  private async postJson(path: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
      throw normalizeFetchError(e, 'openrouter', signal);
    }
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter', { retryAfter: res.headers.get('retry-after') });
    return res.json();
  }

  private async getJson(path: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), { method: 'GET', headers, signal });
    } catch (e) {
      throw normalizeFetchError(e, 'openrouter', signal);
    }
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter', { retryAfter: res.headers.get('retry-after') });
    return res.json();
  }

  private async decodeImageResponse(data: any, signal?: AbortSignal): Promise<ImageResult> {
    const item = Array.isArray(data?.data) ? data.data[0] : null;
    if (item?.b64_json) {
      const bytes = base64ToBytes(item.b64_json);
      const mime = item.media_type || 'image/png';
      return { bytes, mime };
    }
    const url: string | undefined = item?.url ?? (Array.isArray(data?.urls) ? (typeof data.urls[0] === 'string' ? data.urls[0] : data.urls[0]?.url) : undefined);
    if (url) {
      return this.downloadUrl(url, signal);
    }
    throw new AppError('provider_error', 'OpenRouter image response contained neither b64_json nor url', { provider: 'openrouter' });
  }

  private async downloadUrl(url: string, signal?: AbortSignal): Promise<ImageResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: 'GET', signal });
    } catch (e) {
      throw normalizeFetchError(e, 'openrouter', signal);
    }
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter');
    const contentType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    if (contentType.includes('application/json')) {
      const j: any = await res.json();
      if (j?.b64_json) return { bytes: base64ToBytes(j.b64_json), mime: j.media_type || 'image/png' };
      throw new AppError('provider_error', 'Image download URL returned JSON without image data', { provider: 'openrouter' });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, mime: contentType };
  }

  private async generateViaJob(body: Record<string, unknown>, headers: Record<string, string>, opts: { signal?: AbortSignal; onProgress?: (p: any) => void }): Promise<ImageResult> {
    const { signal, onProgress } = opts;
    const started = await this.postJson('/images/jobs', body, headers, signal);
    const jobId = started?.id ?? started?.job_id;
    const pollingUrl = started?.polling_url ?? (jobId ? `/images/jobs/${jobId}` : null);
    if (!pollingUrl) throw new AppError('provider_error', 'OpenRouter image job response missing id/polling_url', { provider: 'openrouter' });
    const deadline = Date.now() + this.maxPollMs;
    let interval = this.pollIntervalMs;
    onProgress?.({ stage: 'queued', label: 'Queued at OpenRouter…', indeterminate: true });
    while (true) {
      if (signal?.aborted) {
        // Async jobs cannot be reliably cancelled; stop polling and ignore late results (no auto-retry).
        throw new AppError('cancelled', 'Image generation cancelled');
      }
      if (Date.now() > deadline) throw new AppError('timeout', 'OpenRouter image job timed out', { provider: 'openrouter', retryable: false });
      await sleep(interval, signal);
      interval = Math.min(this.pollMaxIntervalMs, Math.round(interval * 1.5));
      const status = await this.getJobStatus(pollingUrl, headers, signal);
      const state = String(status?.status ?? '').toLowerCase();
      if (state === 'completed' || state === 'succeeded' || state === 'success' || (!state && (status?.data || status?.urls))) {
        onProgress?.({ stage: 'downloading', label: 'Downloading image', fraction: 0.95 });
        const result = await this.decodeImageResponse(status, signal);
        return { ...result, usage: normalizeUsage(status?.usage) };
      }
      if (state === 'failed' || state === 'error' || state === 'cancelled') {
        const message = status?.error?.message || status?.error || 'OpenRouter image job failed';
        throw new AppError('provider_error', `OpenRouter image job failed: ${String(message)}`, { provider: 'openrouter' });
      }
      onProgress?.({ stage: 'polling', label: `Generating image (${state || 'running'})…`, indeterminate: true });
    }
  }

  private async getJobStatus(pollingUrl: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
    const fullUrl = /^https?:\/\//i.test(pollingUrl) ? pollingUrl : this.url(pollingUrl);
    let res: Response;
    try {
      res = await this.fetchImpl(fullUrl, { method: 'GET', headers, signal });
    } catch (e) {
      throw normalizeFetchError(e, 'openrouter', signal);
    }
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'openrouter', { retryAfter: res.headers.get('retry-after') });
    return res.json();
  }
}
