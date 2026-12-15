import { AppError, type ProviderId } from '@bookwriter/shared';
import type { AppContext } from '../context';

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new AppError('timeout', 'Timed out')), ms)),
  ]);
}

export class ProviderService {
  constructor(private ctx: AppContext) {}

  async getStatus() {
    const [ollama, comfyui] = await Promise.all([
      withTimeout(this.ctx.adapters.ollama.listModels(), 3500)
        .then((models) => ({ reachable: true, baseUrl: this.ctx.config.ollamaBaseUrl, modelCount: models.length, models: models.map((m) => m.id).slice(0, 50) }))
        .catch((e) => ({ reachable: false, baseUrl: this.ctx.config.ollamaBaseUrl, modelCount: 0, models: [], error: e instanceof AppError ? e.toJSON() : { message: String(e) } })),
      withTimeout(this.ctx.adapters.images.comfyui.discover(), 3500)
        .then((d) => ({ reachable: true, baseUrl: this.ctx.config.comfyuiBaseUrl, checkpoints: d.checkpoints ?? [], workflows: d.workflows ?? [], device: d.device ?? null }))
        .catch((e) => ({
          reachable: false,
          baseUrl: this.ctx.config.comfyuiBaseUrl,
          checkpoints: [] as string[],
          workflows: [] as string[],
          error: e instanceof AppError ? e.toJSON() : { message: String(e) },
        })),
    ]);
    const openrouterKey = this.ctx.secrets.info('openrouterApiKey');
    return {
      ollama,
      openrouter: {
        baseUrl: this.ctx.config.openrouterBaseUrl,
        configured: openrouterKey.configured,
        last4: openrouterKey.last4,
      },
      comfyui,
      mock: { allowed: this.ctx.allowMock },
      embeddingDefault: this.ctx.services.settings.getEmbeddingDefault(),
      imageDefaults: this.ctx.services.settings.getImageDefaults(),
    };
  }

  async putOpenRouterKey(key: string) {
    const trimmed = key.trim();
    if (trimmed.length < 8) throw new AppError('validation_failed', 'API key looks too short');
    try {
      await this.ctx.gateway.validateOpenRouterKey(trimmed);
    } catch (e) {
      if (e instanceof AppError && e.code === 'auth_failed') throw new AppError('auth_failed', 'OpenRouter rejected this API key. Check that it is valid and active.');
      throw e;
    }
    await this.ctx.secrets.set('openrouterApiKey', trimmed);
    this.ctx.gateway.clearCache('openrouter');
    return this.ctx.secrets.info('openrouterApiKey');
  }

  async deleteOpenRouterKey() {
    await this.ctx.secrets.delete('openrouterApiKey');
    this.ctx.gateway.clearCache('openrouter');
    return { configured: false, last4: null };
  }

  async testOpenRouterKey(keyOverride?: string) {
    if (keyOverride) {
      const res = await this.ctx.gateway.validateOpenRouterKey(keyOverride);
      return { valid: res.valid, label: res.label ?? null };
    }
    const key = await this.ctx.gateway.ensureOpenRouterKey();
    const res = await this.ctx.gateway.validateOpenRouterKey(key);
    return { valid: res.valid, label: res.label ?? null };
  }

  async ollamaModels() {
    const models = await this.ctx.gateway.refreshModels('ollama');
    // Best-effort detail enrichment for the first few models is intentionally lazy (on selection).
    return { models };
  }

  async openrouterModels(kind: 'text' | 'embedding' | 'image') {
    if (kind === 'image') {
      const d = await this.ctx.adapters.images.openrouter.discover();
      return { models: d.models };
    }
    await this.ctx.gateway.ensureOpenRouterKey();
    if (kind === 'embedding') {
      const models = await this.ctx.gateway.refreshEmbeddingModels('openrouter');
      return { models };
    }
    const all = await this.ctx.gateway.refreshModels('openrouter');
    const text = all.filter((m) => !(m.capabilities ?? []).includes('embedding') || !/embed/i.test(m.id));
    return { models: text };
  }

  async comfyuiCheck() {
    const d = await this.ctx.adapters.images.comfyui.discover();
    return { reachable: true, checkpoints: d.checkpoints ?? [], workflows: d.workflows ?? [], device: d.device ?? null, models: d.models };
  }

  async comfyuiObjectInfo() {
    const adapter = this.ctx.adapters.images.comfyui as any;
    const info = await adapter.objectInfo();
    const checkpoints: string[] = Array.isArray(info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0])
      ? info.CheckpointLoaderSimple.input.required.ckpt_name[0]
      : [];
    return { checkpoints, objectInfo: info };
  }

  async mockModels() {
    if (!this.ctx.allowMock) throw new AppError('not_configured', 'Mock provider is not available in this build');
    const text = await this.ctx.adapters.mock.listModels();
    const embedding = await this.ctx.adapters.mock.listEmbeddingModels();
    return { text, embedding };
  }

  providerParamError(provider: ProviderId): AppError {
    return new AppError('validation_failed', `Unknown provider ${provider}`);
  }
}
