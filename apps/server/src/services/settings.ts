import {
  AppError,
  IMAGE_PROVIDER_IDS,
  PROVIDER_IDS,
  RETRIEVAL_DEFAULTS,
  TEXT_TASKS,
  nowMs,
  type ImageDefaults,
  type ProviderId,
  type TextTask,
} from '@bookwriter/shared';
import { AppConfigSchema, saveConfig, type AppConfig } from '../runtime/config';
import type { AppContext } from '../context';

export const APP_DEFAULTS: Record<string, unknown> = {
  auto_cover_enabled: true,
  auto_memory_after_draft_accept: true,
  comfyui_pause_during_local: true,
  image_defaults: { cover: null, scene: null, aspectScene: '3:2' },
  embedding_default: null,
  retrieval_thresholds: { high: RETRIEVAL_DEFAULTS.high, low: RETRIEVAL_DEFAULTS.low },
  retrieval_top_k: RETRIEVAL_DEFAULTS.topK,
  context_budget_overrides: {},
  embedding_reembed_pending: false,
};

export class SettingsService {
  constructor(private ctx: AppContext) {}

  private db() {
    return this.ctx.db;
  }

  getSetting<T = unknown>(key: string, fallback?: T): T {
    const row = this.db().get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', [key]);
    if (!row) return (fallback !== undefined ? fallback : APP_DEFAULTS[key]) as T;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return (fallback !== undefined ? fallback : APP_DEFAULTS[key]) as T;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db().run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value ?? null), nowMs()],
    );
  }

  getAllSettings(): Record<string, unknown> {
    const out: Record<string, unknown> = { ...APP_DEFAULTS };
    const rows = this.db().all<{ key: string; value_json: string }>('SELECT key, value_json FROM app_settings');
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value_json);
      } catch {
        out[r.key] = r.value_json;
      }
    }
    out.ui_preferences = this.ctx.config.uiPreferences;
    out.library_path = this.ctx.config.libraryPath;
    return out;
  }

  updateAppSettings(patch: Record<string, unknown>): Record<string, unknown> {
    const allowed = new Set([
      'auto_cover_enabled',
      'auto_memory_after_draft_accept',
      'comfyui_pause_during_local',
      'retrieval_thresholds',
      'retrieval_top_k',
      'context_budget_overrides',
      'image_defaults',
      'embedding_default',
      'onboarding_complete',
    ]);
    this.db().tx(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (!allowed.has(k)) continue;
        if (k === 'auto_cover_enabled' || k === 'auto_memory_after_draft_accept' || k === 'comfyui_pause_during_local') {
          if (typeof v !== 'boolean') throw new AppError('validation_failed', `${k} must be a boolean`);
        }
        if (k === 'embedding_default' && v != null) this.validateEmbeddingSetting(v as any);
        if (k === 'image_defaults' && v != null) this.validateImageDefaults(v as any);
        this.setSetting(k, v);
      }
    });
    return this.getAllSettings();
  }

  getUiPreferences(): Record<string, any> {
    return this.ctx.config.uiPreferences ?? {};
  }

  updateUiPreferences(patch: Record<string, unknown>): Record<string, any> {
    const prefs = { ...(this.ctx.config.uiPreferences ?? {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'lastBookId') prefs.lastBookId = v == null ? null : String(v);
      else if (k === 'lastBranchByBook' && v && typeof v === 'object') prefs.lastBranchByBook = { ...(prefs.lastBranchByBook ?? {}), ...(v as Record<string, string>) };
      else if (k === 'theme' && typeof v === 'string') prefs.theme = v;
    }
    const next = { ...this.ctx.config, uiPreferences: prefs };
    this.ctx.config = saveConfig(this.ctx.paths, next);
    return prefs;
  }

  updateProviderUrls(patch: { ollamaBaseUrl?: string; comfyuiBaseUrl?: string; openrouterBaseUrl?: string }): AppConfig {
    const next = { ...this.ctx.config };
    for (const key of ['ollamaBaseUrl', 'comfyuiBaseUrl', 'openrouterBaseUrl'] as const) {
      if (patch[key] !== undefined) next[key] = patch[key]!;
    }
    try {
      this.ctx.config = saveConfig(this.ctx.paths, AppConfigSchema.parse(next));
    } catch (e) {
      throw new AppError('validation_failed', e instanceof Error ? e.message : 'Invalid provider URL');
    }
    this.ctx.gateway.clearCache();
    return this.ctx.config;
  }

  // ---------- Model profiles ----------

  listModelProfiles() {
    const rows = this.db().all<any>('SELECT * FROM model_profiles');
    return rows.map((r) => ({
      task: r.task,
      provider: r.provider as ProviderId,
      model: r.model,
      fallbackProvider: (r.fallback_provider ?? null) as ProviderId | null,
      fallbackModel: (r.fallback_model ?? null) as string | null,
      params: safeParse(r.params_json, {}),
      contextWindowOverride: r.context_window_override ?? null,
      updatedAt: r.updated_at,
    }));
  }

  validateProviderConfigured(provider: ProviderId, model?: string): void {
    if (!PROVIDER_IDS.includes(provider)) throw new AppError('validation_failed', `Unknown provider "${provider}"`);
    if (provider === 'mock' && !this.ctx.allowMock) {
      throw new AppError('not_configured', 'Mock provider is only available in development/test builds');
    }
    if (provider === 'openrouter') {
      const info = this.ctx.secrets.info('openrouterApiKey');
      if (!info.configured) {
        throw new AppError('not_configured', 'Configure an OpenRouter API key before selecting OpenRouter models.');
      }
    }
    if (!model || !String(model).trim()) {
      throw new AppError('validation_failed', `Model is required for ${provider} profiles`);
    }
  }

  putModelProfiles(profiles: Array<any>): any[] {
    for (const p of profiles) {
      if (!TEXT_TASKS.includes(p.task)) throw new AppError('validation_failed', `Unknown task "${p.task}"`);
      this.validateProviderConfigured(p.provider, p.model);
      if (p.fallbackProvider) {
        if (!p.fallbackModel) throw new AppError('validation_failed', `Fallback model is required for task ${p.task}`);
        this.validateProviderConfigured(p.fallbackProvider, p.fallbackModel);
      }
    }
    this.db().tx(() => {
      this.db().run('DELETE FROM model_profiles');
      for (const p of profiles) {
        this.db().run(
          `INSERT INTO model_profiles (task, provider, model, fallback_provider, fallback_model, params_json, context_window_override, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            p.task,
            p.provider,
            p.model,
            p.fallbackProvider ?? null,
            p.fallbackModel ?? null,
            JSON.stringify(p.params ?? {}),
            p.contextWindowOverride ?? null,
            nowMs(),
          ],
        );
      }
    });
    return this.listModelProfiles();
  }

  // ---------- Embeddings ----------

  validateEmbeddingSetting(v: { provider: ProviderId; model: string; dim?: number }): void {
    this.validateProviderConfigured(v.provider, v.model);
  }

  getEmbeddingDefault(): { provider: ProviderId; model: string; dim?: number } | null {
    const v = this.getSetting<any>('embedding_default', null);
    if (!v || !v.provider || !v.model) return null;
    return v;
  }

  setEmbeddingDefault(def: { provider: ProviderId; model: string; dim?: number } | null): any {
    if (def) this.validateEmbeddingSetting(def);
    this.setSetting('embedding_default', def);
    return def;
  }

  getBookEmbeddingSettings(bookId: string): { provider: ProviderId; model: string; dim: number; pinned: boolean } | null {
    const row = this.db().get<any>('SELECT * FROM book_embedding_settings WHERE book_id = ?', [bookId]);
    if (row) return { provider: row.provider, model: row.model, dim: row.dim, pinned: true };
    const def = this.getEmbeddingDefault();
    if (!def) return null;
    return { provider: def.provider, model: def.model, dim: def.dim ?? 0, pinned: false };
  }

  pinBookEmbedding(bookId: string, provider: ProviderId, model: string, dim: number): void {
    this.db().run(
      `INSERT INTO book_embedding_settings (book_id, provider, model, dim, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, dim = excluded.dim, updated_at = excluded.updated_at`,
      [bookId, provider, model, dim, nowMs()],
    );
  }

  setBookEmbedding(bookId: string, def: { provider: ProviderId; model: string; dim?: number }): { reembedRequired: boolean; previousModel: string | null } {
    this.validateEmbeddingSetting(def);
    const existing = this.db().get<any>('SELECT * FROM book_embedding_settings WHERE book_id = ?', [bookId]);
    const sameTarget = Boolean(existing && existing.provider === def.provider && existing.model === def.model);
    // dim = 0 means "not pinned yet": auto-detect and pin on the first successful embed.
    // Keep an existing explicit dim only when the provider/model are unchanged; a model switch
    // must not inherit the previous model's dimension.
    const explicitDim = def.dim && def.dim > 0 ? def.dim : 0;
    const nextDim = explicitDim > 0 ? explicitDim : sameTarget ? existing!.dim : 0;
    if (!existing) {
      this.db().run('INSERT INTO book_embedding_settings (book_id, provider, model, dim, updated_at) VALUES (?, ?, ?, ?, ?)', [
        bookId,
        def.provider,
        def.model,
        nextDim,
        nowMs(),
      ]);
    } else {
      this.db().run('UPDATE book_embedding_settings SET provider = ?, model = ?, dim = ?, updated_at = ? WHERE book_id = ?', [
        def.provider,
        def.model,
        nextDim,
        nowMs(),
        bookId,
      ]);
    }
    const previousModel = existing ? `${existing.provider}:${existing.model}` : null;
    const reembedRequired = Boolean(existing && (existing.provider !== def.provider || existing.model !== def.model));
    return { reembedRequired, previousModel };
  }

  // ---------- Images ----------

  validateImageDefaults(d: ImageDefaults): void {
    for (const key of ['cover', 'scene'] as const) {
      const cfg = (d as any)[key];
      if (cfg?.provider) {
        if (!IMAGE_PROVIDER_IDS.includes(cfg.provider)) throw new AppError('validation_failed', `Unknown image provider "${cfg.provider}"`);
        if (cfg.provider === 'mock' && !this.ctx.allowMock) throw new AppError('not_configured', 'Mock image provider is only available in development/test builds');
        if (cfg.provider === 'openrouter' && !this.ctx.secrets.info('openrouterApiKey').configured) {
          throw new AppError('not_configured', 'Configure an OpenRouter API key before using OpenRouter images.');
        }
        if (cfg.fallback?.provider === 'mock' && !this.ctx.allowMock) throw new AppError('not_configured', 'Mock image provider is only available in development/test builds');
      }
    }
  }

  getImageDefaults(): ImageDefaults {
    const d = this.getSetting<ImageDefaults>('image_defaults', APP_DEFAULTS.image_defaults as ImageDefaults);
    return {
      cover: d?.cover,
      scene: d?.scene,
      resolution: d?.resolution,
      aspectScene: d?.aspectScene ?? '3:2',
    };
  }

  setImageDefaults(d: ImageDefaults): ImageDefaults {
    this.validateImageDefaults(d);
    const next: ImageDefaults = {
      cover: d.cover ?? undefined,
      scene: d.scene ?? undefined,
      resolution: d.resolution,
      aspectScene: d.aspectScene ?? '3:2',
    };
    this.setSetting('image_defaults', next);
    return next;
  }

  getRetrievalSettings(bookId?: string): { high: number; low: number; topK: number } {
    const thresholds = this.getSetting<any>('retrieval_thresholds', { high: RETRIEVAL_DEFAULTS.high, low: RETRIEVAL_DEFAULTS.low });
    const topK = Number(this.getSetting<any>('retrieval_top_k', RETRIEVAL_DEFAULTS.topK)) || RETRIEVAL_DEFAULTS.topK;
    let high = typeof thresholds?.high === 'number' ? thresholds.high : RETRIEVAL_DEFAULTS.high;
    let low = typeof thresholds?.low === 'number' ? thresholds.low : RETRIEVAL_DEFAULTS.low;
    if (bookId) {
      const row = this.db().get<{ retrieval_settings_json: string | null }>('SELECT retrieval_settings_json FROM books WHERE id = ?', [bookId]);
      const override = safeParse<Record<string, any> | null>(row?.retrieval_settings_json, null);
      if (override) {
        if (typeof override.high === 'number') high = override.high;
        if (typeof override.low === 'number') low = override.low;
      }
    }
    return { high, low, topK };
  }
}

function safeParse<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
