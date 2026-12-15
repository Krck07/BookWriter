import { z } from 'zod';
import {
  AppError,
  TASK_DEFAULTS,
  TEXT_TASKS,
  type ProviderId,
  type TextTask,
} from '@bookwriter/shared';
import { extractJsonValue } from '@bookwriter/core';
import type { Db } from '../db';
import type { SecretStore } from '../security/secrets';
import type { Logger } from '../logging/logger';
import type {
  ChatMessage,
  EmbeddingModelInfo,
  ProviderAdapterSet,
  TextModelInfo,
  TextRequest,
  Usage,
} from './types';
import { addUsage } from './util';
import { OpenRouterAdapter } from './openrouter';

export interface ModelProfileRow {
  task: string;
  provider: ProviderId;
  model: string;
  fallbackProvider: ProviderId | null;
  fallbackModel: string | null;
  params: Record<string, any>;
  contextWindowOverride: number | null;
  updatedAt: number;
}

export interface ModelCapability {
  provider: ProviderId;
  model: string;
  contextWindow: number;
  maxOutputTokens: number;
  source: 'override' | 'catalog' | 'default';
  capabilities?: string[];
}

export interface ModelProfileLike {
  provider: ProviderId;
  model: string;
  fallbackProvider?: ProviderId | null;
  fallbackModel?: string | null;
  params?: Record<string, any>;
  contextWindowOverride?: number | null;
}

export interface GatewayDeps {
  db: Db;
  secrets: SecretStore;
  logger: Logger;
  adapters: ProviderAdapterSet;
  allowMock: boolean;
}

export interface StructuredOptions<T> {
  task: TextTask;
  taskInput?: Record<string, unknown>;
  messages: ChatMessage[];
  zod: z.ZodType<T>;
  jsonSchema?: unknown;
  signal: AbortSignal;
  maxOutputTokens?: number;
  temperature?: number;
  profile?: ModelProfileLike;
  onRawDelta?: (delta: string, fullRaw: string) => void | Promise<void>;
  onRepair?: (errors: string[]) => void | Promise<void>;
  onAttempt?: (info: { attempt: number; kind: 'primary' | 'fallback' | 'repair'; provider: ProviderId; model: string }) => void | Promise<void>;
}

export interface StructuredResult<T> {
  value: T;
  raw: string;
  usage: Usage;
  provider: ProviderId;
  model: string;
  attempts: number;
  validation: { ok: boolean; attempts: number; errors?: string[] };
  capability: ModelCapability;
}

export interface ProseOptions {
  task: TextTask;
  taskInput?: Record<string, unknown>;
  messages: ChatMessage[];
  signal: AbortSignal;
  maxOutputTokens?: number;
  temperature?: number;
  profile?: ModelProfileLike;
  onDelta?: (delta: string, fullText: string) => void | Promise<void>;
  onAttempt?: (info: { attempt: number; kind: 'primary' | 'fallback'; provider: ProviderId; model: string }) => void | Promise<void>;
}

export interface ProseResult {
  text: string;
  usage: Usage;
  provider: ProviderId;
  model: string;
  attempts: number;
  capability: ModelCapability;
}

const DEFAULT_CONTEXT: Record<ProviderId, number> = { ollama: 8192, openrouter: 16384, mock: 16384 };
const DEFAULT_MAX_OUTPUT: Record<ProviderId, number> = { ollama: 2048, openrouter: 4096, mock: 4096 };

export class Gateway {
  private deps: GatewayDeps;
  private modelCache = new Map<string, TextModelInfo[]>();
  private embeddingCache = new Map<ProviderId, EmbeddingModelInfo[]>();
  private ollamaShowCache = new Map<string, TextModelInfo>();

  constructor(deps: GatewayDeps) {
    this.deps = deps;
  }

  setDb(db: Db): void {
    this.deps.db = db;
  }

  clearCache(provider?: ProviderId): void {
    if (provider) {
      this.modelCache.delete(provider);
      this.embeddingCache.delete(provider);
    } else {
      this.modelCache.clear();
      this.embeddingCache.clear();
    }
    this.ollamaShowCache.clear();
  }

  private db(): Db {
    return this.deps.db;
  }

  private checkProviderAllowed(provider: ProviderId): void {
    if (provider === 'mock' && !this.deps.allowMock) {
      throw new AppError('not_configured', 'The mock provider is only available in development/test builds. Configure Ollama or OpenRouter in Settings.');
    }
  }

  getProfile(task: string): ModelProfileRow | null {
    const row = this.db().get<any>('SELECT * FROM model_profiles WHERE task = ?', [task]);
    if (!row) return null;
    let params: Record<string, any> = {};
    try {
      params = JSON.parse(row.params_json ?? '{}');
    } catch {
      params = {};
    }
    return {
      task: row.task,
      provider: row.provider,
      model: row.model,
      fallbackProvider: row.fallback_provider ?? null,
      fallbackModel: row.fallback_model ?? null,
      params,
      contextWindowOverride: row.context_window_override ?? null,
      updatedAt: row.updated_at,
    };
  }

  requireProfile(task: string): ModelProfileRow {
    const p = this.getProfile(task);
    if (!p) {
      throw new AppError('not_configured', `Task "${task}" has no model profile. Choose a model in Settings → Model Profiles.`, {
        details: { task },
      });
    }
    return p;
  }

  async ensureOpenRouterKey(): Promise<string> {
    let key: string | null = null;
    try {
      key = await this.deps.secrets.get('openrouterApiKey');
    } catch (e) {
      if (e instanceof AppError) throw e;
      key = null;
    }
    if (!key) {
      throw new AppError('not_configured', 'OpenRouter API key is not configured. Add it in Settings → Providers.');
    }
    return key;
  }

  async refreshModels(provider: ProviderId): Promise<TextModelInfo[]> {
    this.checkProviderAllowed(provider);
    if (provider === 'openrouter') await this.ensureOpenRouterKey();
    const adapter = this.deps.adapters[provider];
    const models = await adapter.listModels();
    this.modelCache.set(provider, models);
    return models;
  }

  async refreshEmbeddingModels(provider: ProviderId): Promise<EmbeddingModelInfo[]> {
    this.checkProviderAllowed(provider);
    if (provider === 'openrouter') await this.ensureOpenRouterKey();
    const adapter = this.deps.adapters[provider];
    const models = await adapter.listEmbeddingModels();
    this.embeddingCache.set(provider, models);
    return models;
  }

  getCachedModels(provider: ProviderId): TextModelInfo[] {
    return this.modelCache.get(provider) ?? [];
  }

  async listTextModels(provider: ProviderId): Promise<TextModelInfo[]> {
    const cached = this.modelCache.get(provider);
    if (cached) return cached;
    return this.refreshModels(provider);
  }

  async listEmbeddingModels(provider: ProviderId): Promise<EmbeddingModelInfo[]> {
    const cached = this.embeddingCache.get(provider);
    if (cached) return cached;
    return this.refreshEmbeddingModels(provider);
  }

  async getModelInfo(provider: ProviderId, model: string): Promise<TextModelInfo | null> {
    const cached = this.modelCache.get(provider)?.find((m) => m.id === model);
    if (cached) return cached;
    if (provider === 'mock') {
      const models = await this.deps.adapters.mock.listModels();
      this.modelCache.set('mock', models);
      return models.find((m) => m.id === model) ?? { id: model, contextWindow: 16384, maxOutputTokens: 4096, capabilities: ['completion'] };
    }
    if (provider === 'ollama') {
      const showCached = this.ollamaShowCache.get(model);
      if (showCached) return showCached;
      const adapter = this.deps.adapters.ollama as any;
      if (typeof adapter.showModel === 'function') {
        try {
          const info = await adapter.showModel(model);
          this.ollamaShowCache.set(model, info);
          return info;
        } catch {
          return null;
        }
      }
      return null;
    }
    if (provider === 'openrouter') {
      try {
        const models = await this.listTextModels('openrouter');
        return models.find((m) => m.id === model) ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async resolveCapability(profile: ModelProfileLike, task?: string): Promise<ModelCapability> {
    this.checkProviderAllowed(profile.provider);
    if (profile.provider === 'openrouter') await this.ensureOpenRouterKey();
    let info: TextModelInfo | null = null;
    try {
      info = await this.getModelInfo(profile.provider, profile.model);
    } catch {
      info = null;
    }
    const override = profile.contextWindowOverride ?? null;
    let contextWindow: number;
    let source: ModelCapability['source'];
    if (override && override > 0) {
      contextWindow = override;
      source = 'override';
    } else if (info?.contextWindow && info.contextWindow > 0) {
      contextWindow = info.contextWindow;
      source = 'catalog';
    } else {
      contextWindow = DEFAULT_CONTEXT[profile.provider];
      source = 'default';
    }
    const maxOutputTokens =
      info?.maxOutputTokens && info.maxOutputTokens > 0 ? info.maxOutputTokens : DEFAULT_MAX_OUTPUT[profile.provider];
    return {
      provider: profile.provider,
      model: profile.model,
      contextWindow,
      maxOutputTokens,
      source,
      capabilities: info?.capabilities,
    };
  }

  buildParams(profile: ModelProfileLike, task: string, capability: ModelCapability, overrides: { maxOutputTokens?: number; temperature?: number; numCtx?: number } = {}) {
    const defaults = TEXT_TASKS.includes(task as TextTask) ? TASK_DEFAULTS[task as TextTask] : { temperature: 0.7, maxOutputTokens: 1500, json: false };
    const p = profile.params ?? {};
    const temperature = overrides.temperature ?? (typeof p.temperature === 'number' ? p.temperature : defaults.temperature);
    let maxOutputTokens = overrides.maxOutputTokens ?? (typeof p.maxOutputTokens === 'number' ? p.maxOutputTokens : defaults.maxOutputTokens);
    maxOutputTokens = Math.max(64, Math.min(maxOutputTokens, capability.maxOutputTokens || 4096));
    return {
      temperature,
      maxOutputTokens,
      topP: typeof p.topP === 'number' ? p.topP : 0.95,
      stop: Array.isArray(p.stop) ? p.stop.map(String) : undefined,
      numCtx: capability.provider === 'ollama' ? Math.max(512, Math.min(overrides.numCtx ?? capability.contextWindow, capability.contextWindow)) : undefined,
    };
  }

  private validateSignal(signal: AbortSignal) {
    if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
  }

  private formatZodErrors(err: z.ZodError): string[] {
    return err.issues.slice(0, 12).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
  }

  private fallbackAllowed(err: unknown): boolean {
    if (!(err instanceof AppError)) return false;
    if (err.code === 'cancelled' || err.code === 'rate_limited' || err.code === 'invalid_output' || err.code === 'validation_failed') return false;
    return ['provider_unreachable', 'auth_failed', 'model_not_found', 'context_overflow', 'provider_error', 'timeout', 'not_configured', 'payment_required', 'invalid_workflow'].includes(err.code);
  }

  private async streamOnce(
    profile: ModelProfileLike,
    task: string,
    messages: ChatMessage[],
    params: ReturnType<Gateway['buildParams']>,
    taskInput: Record<string, unknown> | undefined,
    signal: AbortSignal,
    opts: { json: boolean; jsonSchema?: unknown; repair?: boolean; onText: (delta: string) => void | Promise<void> },
  ): Promise<{ raw: string; usage: Usage }> {
    const adapter = this.deps.adapters[profile.provider];
    const req: TextRequest = {
      task,
      model: profile.model,
      messages,
      params: {
        temperature: params.temperature,
        maxOutputTokens: params.maxOutputTokens,
        topP: params.topP,
        stop: params.stop,
        numCtx: params.numCtx,
        jsonMode: opts.json,
        jsonSchema: opts.jsonSchema,
      },
      taskInput,
      repair: opts.repair,
    };
    let raw = '';
    let usage: Usage = {};
    for await (const ev of adapter.generateText(req, signal)) {
      if (ev.type === 'text_delta') {
        raw += ev.text;
        await opts.onText(ev.text);
      } else if (ev.type === 'usage') {
        usage = addUsage(usage, ev.usage);
      } else if (ev.type === 'done') {
        break;
      }
    }
    return { raw, usage };
  }

  private async callWithFallback<T>(
    task: string,
    profile: ModelProfileLike,
    opts: {
      signal: AbortSignal;
      taskInput?: Record<string, unknown>;
      json: boolean;
      jsonSchema?: unknown;
      maxOutputTokens?: number;
      temperature?: number;
      numCtx?: number;
      onAttempt?: (info: { attempt: number; kind: 'primary' | 'fallback'; provider: ProviderId; model: string }) => void | Promise<void>;
      run: (
        prof: ModelProfileLike,
        cap: ModelCapability,
        params: ReturnType<Gateway['buildParams']>,
        state: { producedOutput: boolean },
      ) => Promise<T>;
    },
  ): Promise<T> {
    this.validateSignal(opts.signal);
    const candidates: Array<{ profile: ModelProfileLike; kind: 'primary' | 'fallback' }> = [{ profile, kind: 'primary' }];
    if (profile.fallbackProvider && profile.fallbackModel) {
      candidates.push({
        profile: {
          provider: profile.fallbackProvider,
          model: profile.fallbackModel,
          params: profile.params,
          contextWindowOverride: null,
        },
        kind: 'fallback',
      });
    }
    let lastErr: unknown = null;
    for (let i = 0; i < candidates.length; i++) {
      const { profile: prof, kind } = candidates[i];
      const state = { producedOutput: false };
      try {
        this.validateSignal(opts.signal);
        if (prof.provider === 'openrouter') await this.ensureOpenRouterKey();
        this.checkProviderAllowed(prof.provider);
        const cap = await this.resolveCapability(prof, task);
        const params = this.buildParams(prof, task, cap, {
          maxOutputTokens: opts.maxOutputTokens,
          temperature: opts.temperature,
          numCtx: opts.numCtx,
        });
        if (opts.onAttempt) await opts.onAttempt({ attempt: i + 1, kind, provider: prof.provider, model: prof.model });
        return await opts.run(prof, cap, params, state);
      } catch (e) {
        lastErr = e;
        const hasFallback = i < candidates.length - 1;
        // Fallback only when the attempt failed before emitting any output.
        if (hasFallback && !state.producedOutput && this.fallbackAllowed(e)) {
          this.deps.logger.warn('Primary provider failed; trying fallback', {
            task,
            primary: profile.provider,
            fallback: candidates[i + 1].profile.provider,
            code: e instanceof AppError ? e.code : 'unknown',
          });
          continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new AppError('provider_error', 'All provider attempts failed');
  }

  async generateStructured<T>(opts: StructuredOptions<T>): Promise<StructuredResult<T>> {
    const profile = opts.profile ?? this.requireProfile(opts.task);
    const jsonSchema = opts.jsonSchema;
    let totalUsage: Usage = {};
    let totalAttempts = 0;
    let validationErrorList: string[] = [];
    const result = await this.callWithFallback<StructuredResult<T>>(opts.task, profile, {
      signal: opts.signal,
      taskInput: opts.taskInput,
      json: true,
      jsonSchema,
      maxOutputTokens: opts.maxOutputTokens,
      temperature: opts.temperature,
      onAttempt: opts.onAttempt,
      run: async (prof, cap, params, state) => {
        totalAttempts++;
        let raw = '';
        const stream = async (messages: ChatMessage[], repair: boolean) => {
          const res = await this.streamOnce(prof, opts.task, messages, params, opts.taskInput, opts.signal, {
            json: true,
            jsonSchema,
            repair,
            onText: async (delta) => {
              raw += delta;
              state.producedOutput = true;
              if (opts.onRawDelta) await opts.onRawDelta(delta, raw);
            },
          });
          totalUsage = addUsage(totalUsage, res.usage);
          return res.raw;
        };
        raw = '';
        const firstRaw = await stream(opts.messages, false);
        raw = firstRaw;
        const finish = (value: T, rawOut: string, attempts: number): StructuredResult<T> => ({
          value,
          raw: rawOut,
          usage: totalUsage,
          provider: prof.provider,
          model: prof.model,
          attempts,
          validation: { ok: true, attempts },
          capability: cap,
        });
        const parseAndValidate = (text: string): T => {
          let parsed: unknown;
          try {
            parsed = extractJsonValue(text);
          } catch {
            throw new Error('Response is not valid JSON');
          }
          return opts.zod.parse(parsed);
        };
        try {
          const value = parseAndValidate(firstRaw);
          return finish(value, firstRaw, totalAttempts);
        } catch (e) {
          validationErrorList =
            e instanceof z.ZodError
              ? this.formatZodErrors(e)
              : [e instanceof Error ? e.message : String(e)];
        }
        // One repair retry on the same provider/model.
        if (opts.onRepair) await opts.onRepair(validationErrorList);
        if (opts.onAttempt) await opts.onAttempt({ attempt: totalAttempts, kind: 'repair', provider: prof.provider, model: prof.model });
        const repairMessages: ChatMessage[] = [
          ...opts.messages,
          { role: 'assistant', content: firstRaw.slice(0, 6000) },
          {
            role: 'user',
            content: `Your previous response could not be parsed/validated:\n${validationErrorList.map((e) => `- ${e}`).join('\n')}\n\nReturn ONLY one valid JSON value matching the required schema. No markdown fences, no commentary.`,
          },
        ];
        let repairRaw = '';
        try {
          repairRaw = await stream(repairMessages, true);
          raw = repairRaw;
          const value = parseAndValidate(repairRaw);
          return finish(value, repairRaw, totalAttempts);
        } catch (e2) {
          const errors =
            e2 instanceof z.ZodError
              ? this.formatZodErrors(e2)
              : [...validationErrorList, e2 instanceof Error ? e2.message : String(e2)];
          throw new AppError('invalid_output', `Model output failed validation after one repair attempt: ${errors.slice(0, 3).join('; ')}`, {
            details: { rawOutput: repairRaw || firstRaw, validationErrors: errors, attempts: totalAttempts },
            provider: prof.provider,
          });
        }
      },
    });
    return result;
  }

  async generateProse(opts: ProseOptions): Promise<ProseResult> {
    const profile = opts.profile ?? this.requireProfile(opts.task);
    let totalUsage: Usage = {};
    let totalAttempts = 0;
    return this.callWithFallback<ProseResult>(opts.task, profile, {
      signal: opts.signal,
      taskInput: opts.taskInput,
      json: false,
      maxOutputTokens: opts.maxOutputTokens,
      temperature: opts.temperature,
      onAttempt: opts.onAttempt,
      run: async (prof, cap, params, state) => {
        totalAttempts++;
        let raw = '';
        const res = await this.streamOnce(prof, opts.task, opts.messages, params, opts.taskInput, opts.signal, {
          json: false,
          onText: async (delta) => {
            raw += delta;
            state.producedOutput = true;
            if (opts.onDelta) await opts.onDelta(delta, raw);
          },
        });
        totalUsage = addUsage(totalUsage, res.usage);
        return {
          text: res.raw,
          usage: totalUsage,
          provider: prof.provider,
          model: prof.model,
          attempts: totalAttempts,
          capability: cap,
        };
      },
    });
  }

  async embedWithProfile(provider: ProviderId, model: string, inputs: string[], signal?: AbortSignal) {
    this.checkProviderAllowed(provider);
    if (provider === 'openrouter') await this.ensureOpenRouterKey();
    const adapter = this.deps.adapters[provider];
    return adapter.embed({ model, inputs }, signal);
  }

  async validateOpenRouterKey(key: string): Promise<{ valid: boolean; label?: string }> {
    const baseUrl = this.deps.adapters.openrouter instanceof OpenRouterAdapter ? this.deps.adapters.openrouter['baseUrl'] : () => 'https://openrouter.ai/api/v1';
    const temp = new OpenRouterAdapter({ baseUrl, getApiKey: async () => key });
    const res = await temp.validateKey();
    return { valid: res.valid, label: res.label };
  }
}
