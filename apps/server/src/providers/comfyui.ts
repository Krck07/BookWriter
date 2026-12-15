import { AppError } from '@bookwriter/shared';
import { readImageHeader } from '@bookwriter/core';
import type { ImageDiscovery, ImageProvider, ImageRequest, ImageResult } from './types';
import { mapHttpStatus, normalizeFetchError, readErrorBody } from './util';
import { DEFAULT_COMFY_WORKFLOWS, type ComfyWorkflowTemplate } from './workflows';

export interface ComfyUiAdapterOptions {
  baseUrl: () => string;
  loadWorkflow?: (useCase: 'cover' | 'scene') => ComfyWorkflowTemplate;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  noProgressTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
}

function getFieldPath(obj: any, path: string): any {
  return path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function setFieldPath(obj: any, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

export class ComfyUiAdapter implements ImageProvider {
  readonly id = 'comfyui' as const;
  private baseUrl: () => string;
  private loadWorkflow: (useCase: 'cover' | 'scene') => ComfyWorkflowTemplate;
  private fetchImpl: typeof fetch;
  private connectTimeoutMs: number;
  private pollIntervalMs: number;
  private maxWaitMs: number;
  private noProgressTimeoutMs: number;
  private wsConnectTimeoutMs: number;
  private objectInfoCache: any | null = null;

  constructor(opts: ComfyUiAdapterOptions) {
    this.baseUrl = opts.baseUrl;
    this.loadWorkflow = opts.loadWorkflow ?? ((useCase) => DEFAULT_COMFY_WORKFLOWS[useCase]);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 400;
    this.maxWaitMs = opts.maxWaitMs ?? 15 * 60 * 1000;
    this.noProgressTimeoutMs = opts.noProgressTimeoutMs ?? 10 * 60 * 1000;
    this.wsConnectTimeoutMs = opts.wsConnectTimeoutMs ?? 1500;
  }

  private url(path: string): string {
    return `${this.baseUrl().replace(/\/$/, '')}${path}`;
  }

  private async fetchWithTimeout(path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.fetchImpl(this.url(path), { ...init, signal: ctrl.signal });
    } catch (e) {
      const timedOut = ctrl.signal.aborted && !signal?.aborted;
      throw normalizeFetchError(e, 'comfyui', signal, timedOut);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async fetchJson(path: string, init: RequestInit = {}, timeoutMs = this.connectTimeoutMs, signal?: AbortSignal): Promise<any> {
    const res = await this.fetchWithTimeout(path, init, timeoutMs, signal);
    if (!res.ok) {
      const body = await readErrorBody(res);
      const err = mapHttpStatus(res.status, body, 'comfyui');
      if (err.code === 'provider_error' && res.status < 500) return Promise.reject(new AppError('invalid_workflow', `ComfyUI rejected the request: ${body.slice(0, 300)}`, { provider: 'comfyui', details: { status: res.status, body } }));
      throw err;
    }
    return res.json();
  }

  async objectInfo(signal?: AbortSignal): Promise<any> {
    if (this.objectInfoCache) return this.objectInfoCache;
    const data = await this.fetchJson('/object_info', { method: 'GET' }, this.connectTimeoutMs, signal);
    this.objectInfoCache = data;
    return data;
  }

  async discover(signal?: AbortSignal): Promise<ImageDiscovery> {
    const stats = await this.fetchJson('/system_stats', { method: 'GET' }, this.connectTimeoutMs, signal);
    let objectInfo: any = null;
    try {
      objectInfo = await this.objectInfo(signal);
    } catch {
      objectInfo = null;
    }
    let checkpoints: string[] = [];
    const ckptInput = objectInfo?.CheckpointLoaderSimple?.input?.required?.ckpt_name;
    if (Array.isArray(ckptInput) && Array.isArray(ckptInput[0])) {
      checkpoints = ckptInput[0].map(String);
    } else if (ckptInput && Array.isArray(ckptInput[0])) {
      checkpoints = ckptInput[0].map(String);
    }
    const devices = Array.isArray(stats?.devices)
      ? stats.devices
          .map((d: any) => `${d.name ?? 'device'}${d.vram_total ? ` (${Math.round(d.vram_total / 1024 / 1024 / 1024)} GB)` : ''}`)
          .join(', ')
      : undefined;
    const models = checkpoints.map((ckpt) => ({
      id: `comfyui:cover@v1:${ckpt}`,
      label: `Cover workflow (${ckpt})`,
      aspectRatios: ['2:3'],
      supportsReferences: false,
    }));
    return {
      models,
      workflows: ['cover', 'scene'],
      checkpoints,
      device: devices,
      raw: { system_stats: stats, object_info_loaded: Boolean(objectInfo) },
    };
  }

  validateWorkflow(template: Record<string, any>, bindings: ComfyWorkflowTemplate['bindings']): void {
    const missing: string[] = [];
    const check = (label: string, nodeId: string) => {
      if (!template[nodeId]) missing.push(`${label} (node ${nodeId})`);
    };
    const b = bindings.bindings;
    check('prompt', b.prompt.nodeId);
    check('negative prompt', b.negativePrompt.nodeId);
    check('seed', b.seed.nodeId);
    check('width/height', b.width.nodeId);
    check('height', b.height.nodeId);
    check('checkpoint', b.checkpoint.nodeId);
    check('SaveImage', b.saveImage.nodeId);
    if (missing.length) {
      throw new AppError('invalid_workflow', `ComfyUI workflow template is missing bound nodes: ${missing.join(', ')}`, {
        provider: 'comfyui',
        details: { missing },
      });
    }
  }

  private buildWorkflow(req: ImageRequest): { workflow: Record<string, any>; bindings: ComfyWorkflowTemplate['bindings']; width: number; height: number } {
    const useCase = req.kind === 'cover' ? 'cover' : 'scene';
    let wf: ComfyWorkflowTemplate;
    try {
      wf = this.loadWorkflow(useCase);
    } catch (e) {
      throw new AppError('invalid_workflow', `Failed to load ComfyUI workflow for ${useCase}: ${e instanceof Error ? e.message : String(e)}`, { provider: 'comfyui' });
    }
    this.validateWorkflow(wf.template, wf.bindings);
    const b = wf.bindings.bindings;
    const workflow = structuredClone(wf.template);
    const aspect = req.aspectRatio ?? (req.kind === 'cover' ? '2:3' : '3:2');
    const dims = wf.bindings.aspects?.[aspect] ?? (req.kind === 'cover' ? { width: 832, height: 1248 } : { width: 1216, height: 832 });
    const checkpoint = req.checkpoint?.trim();
    if (!checkpoint) {
      throw new AppError('invalid_workflow', 'No ComfyUI checkpoint is configured for this workflow. Choose one in Settings → Images.', {
        provider: 'comfyui',
      });
    }
    setFieldPath(workflow, `${b.prompt.nodeId}.inputs.${b.prompt.field}`, req.prompt);
    setFieldPath(workflow, `${b.negativePrompt.nodeId}.inputs.${b.negativePrompt.field}`, req.negativePrompt ?? '');
    setFieldPath(workflow, `${b.seed.nodeId}.inputs.${b.seed.field}`, req.seed ?? Math.floor(Math.random() * 2 ** 31));
    setFieldPath(workflow, `${b.width.nodeId}.inputs.${b.width.field}`, dims.width);
    setFieldPath(workflow, `${b.height.nodeId}.inputs.${b.height.field}`, dims.height);
    setFieldPath(workflow, `${b.checkpoint.nodeId}.inputs.${b.checkpoint.field}`, checkpoint);
    if (wf.bindings.samplerNode) {
      const sn = wf.bindings.samplerNode;
      const steps = (req.taskInput?.steps as number | undefined) ?? wf.bindings.steps?.steps;
      const cfg = (req.taskInput?.cfg as number | undefined) ?? wf.bindings.steps?.cfg;
      if (steps !== undefined && sn.stepsField) setFieldPath(workflow, `${sn.nodeId}.inputs.${sn.stepsField}`, steps);
      if (cfg !== undefined && sn.cfgField) setFieldPath(workflow, `${sn.nodeId}.inputs.${sn.cfgField}`, cfg);
    }
    return { workflow, bindings: wf.bindings, width: dims.width, height: dims.height };
  }

  private async uploadReference(ref: { bytes: Uint8Array; mime: string; fileName: string }, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    const ext = ref.mime.includes('jpeg') ? 'jpg' : ref.mime.includes('webp') ? 'webp' : 'png';
    const name = ref.fileName.includes('.') ? ref.fileName : `${ref.fileName}.${ext}`;
    form.append('image', new Blob([ref.bytes as unknown as BlobPart], { type: ref.mime }), name);
    form.append('overwrite', 'true');
    form.append('type', 'input');
    const res = await this.fetchWithTimeout('/upload/image', { method: 'POST', body: form }, 30000, signal);
    if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'comfyui');
    const data = (await res.json()) as any;
    const uploaded = String(data?.name ?? name);
    return data?.subfolder ? `${data.subfolder}/${uploaded}` : uploaded;
  }

  async generateImage(req: ImageRequest, opts: { signal?: AbortSignal; onProgress?: (p: any) => void }): Promise<ImageResult> {
    const { signal, onProgress } = opts;
    if (signal?.aborted) throw new AppError('cancelled', 'Image generation cancelled');
    const startedAt = Date.now();
    const { workflow, bindings } = this.buildWorkflow(req);
    // Upload first reference if workflow binds LoadImage.
    if (req.references?.length && bindings.bindings.loadImage) {
      const uploaded = await this.uploadReference(req.references[0], signal);
      const li = bindings.bindings.loadImage;
      setFieldPath(workflow, `${li.nodeId}.inputs.${li.field ?? 'image'}`, uploaded);
    }
    const clientId = crypto.randomUUID();
    onProgress?.({ stage: 'queued', label: 'Sending workflow to ComfyUI…', indeterminate: true });
    const queued = await this.fetchJson('/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    }, 15000, signal);
    if (queued?.node_errors && Object.keys(queued.node_errors).length) {
      throw new AppError('invalid_workflow', `ComfyUI node validation failed: ${JSON.stringify(queued.node_errors).slice(0, 400)}`, {
        provider: 'comfyui',
        details: { nodeErrors: queued.node_errors },
      });
    }
    if (queued?.error) {
      throw new AppError('provider_error', `ComfyUI rejected prompt: ${String(queued.error.message ?? queued.error)}`, { provider: 'comfyui' });
    }
    const promptId: string = String(queued?.prompt_id ?? '');
    if (!promptId) throw new AppError('provider_error', 'ComfyUI did not return a prompt_id', { provider: 'comfyui' });

    let lastProgressAt = Date.now();
    let wsError: AppError | null = null;
    let wsCompleted = false;
    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectTried = false;

    const closeWs = () => {
      closed = true;
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      ws = null;
    };

    const connectWs = () => {
      if (closed || typeof WebSocket === 'undefined') return;
      try {
        const wsUrl = this.url('/ws').replace(/^http/i, 'ws') + `?clientId=${encodeURIComponent(clientId)}`;
        const socket = new WebSocket(wsUrl);
        ws = socket;
        const connectTimer = setTimeout(() => {
          try {
            socket.close();
          } catch {
            /* ignore */
          }
        }, this.wsConnectTimeoutMs);
        socket.onopen = () => clearTimeout(connectTimer);
        socket.onmessage = (ev) => {
          lastProgressAt = Date.now();
          let msg: any;
          try {
            msg = JSON.parse(String(ev.data));
          } catch {
            return;
          }
          const type = msg?.type;
          const data = msg?.data ?? {};
          if (data.prompt_id && data.prompt_id !== promptId) return;
          if (type === 'progress') {
            const value = Number(data.value ?? 0);
            const max = Number(data.max ?? 0) || 1;
            onProgress?.({ stage: 'generating', label: `Sampling ${value}/${max}`, current: value, total: max, fraction: Math.max(0, Math.min(1, value / max)) });
          } else if (type === 'execution_start') {
            onProgress?.({ stage: 'generating', label: 'Generation started', indeterminate: true });
          } else if (type === 'executing') {
            if (data.node === null) {
              wsCompleted = true;
            } else {
              onProgress?.({ stage: 'generating', label: `Executing node ${data.node}`, indeterminate: true });
            }
          } else if (type === 'executed') {
            const images = data?.output?.images;
            if (Array.isArray(images) && images.length) {
              onProgress?.({ stage: 'executing', label: 'Finalizing image', fraction: 0.95 });
            }
          } else if (type === 'execution_error') {
            const message = data?.exception_message || 'ComfyUI execution error';
            wsError = new AppError('provider_error', `ComfyUI execution failed: ${String(message).slice(0, 400)}`, {
              provider: 'comfyui',
              details: { exceptionType: data?.exception_type, nodeId: data?.node_id },
            });
          } else if (type === 'execution_success') {
            wsCompleted = true;
          } else if (type === 'status') {
            onProgress?.({ stage: 'queued', label: 'Queued in ComfyUI', indeterminate: true });
          }
        };
        socket.onerror = () => {
          clearTimeout(connectTimer);
          /* polling fallback continues */
        };
        socket.onclose = () => {
          clearTimeout(connectTimer);
          if (closed) return;
          if (!reconnectTried) {
            reconnectTried = true;
            setTimeout(() => connectWs(), 300);
          }
        };
      } catch {
        /* polling fallback */
      }
    };
    connectWs();

    const cancelRemote = async () => {
      try {
        await this.fetchWithTimeout('/interrupt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 2000);
      } catch {
        /* ignore */
      }
      try {
        await this.fetchWithTimeout('/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: [promptId] }) }, 2000);
      } catch {
        /* ignore */
      }
    };

    const deadline = startedAt + this.maxWaitMs;
    try {
      while (true) {
        if (signal?.aborted) {
          await cancelRemote();
          throw new AppError('cancelled', 'Image generation cancelled');
        }
        if (wsError) throw wsError;
        if (Date.now() > deadline) throw new AppError('timeout', 'ComfyUI image generation timed out', { provider: 'comfyui' });
        if (Date.now() - lastProgressAt > this.noProgressTimeoutMs) {
          throw new AppError('timeout', 'ComfyUI stopped reporting progress', { provider: 'comfyui' });
        }
        let history: any = null;
        try {
          history = await this.fetchJson(`/history/${encodeURIComponent(promptId)}`, { method: 'GET' }, 5000, signal);
        } catch (e) {
          if (e instanceof AppError && e.code === 'cancelled') throw e;
          history = null;
        }
        const entry = history?.[promptId];
        if (entry) {
          const statusStr = entry?.status?.status_str;
          if (statusStr === 'error') {
            const messages = entry?.status?.messages;
            const errMsg = Array.isArray(messages)
              ? messages.find((m: any) => m?.[0] === 'execution_error')?.[1]?.exception_message
              : undefined;
            throw new AppError('provider_error', `ComfyUI execution failed: ${String(errMsg ?? 'unknown error').slice(0, 400)}`, {
              provider: 'comfyui',
              details: { status: entry.status },
            });
          }
          if (entry?.outputs && Object.keys(entry.outputs).length > 0) {
            let imageRef: { filename: string; subfolder?: string; type?: string } | null = null;
            for (const out of Object.values<any>(entry.outputs)) {
              if (Array.isArray(out?.images) && out.images.length) {
                imageRef = out.images[0];
                break;
              }
            }
            if (imageRef?.filename) {
              onProgress?.({ stage: 'downloading', label: 'Downloading image', fraction: 0.97 });
              const params = new URLSearchParams();
              params.set('filename', imageRef.filename);
              params.set('subfolder', imageRef.subfolder ?? '');
              params.set('type', imageRef.type ?? 'output');
              const res = await this.fetchWithTimeout(`/view?${params.toString()}`, { method: 'GET' }, 60000, signal);
              if (!res.ok) throw mapHttpStatus(res.status, await readErrorBody(res), 'comfyui');
              const bytes = new Uint8Array(await res.arrayBuffer());
              const info = readImageHeader(bytes);
              const mime = res.headers.get('content-type')?.split(';')[0] || info.mime;
              return {
                bytes,
                mime: mime === 'application/octet-stream' ? info.mime : mime,
                usage: { wallTimeMs: Date.now() - startedAt, promptId, clientId },
              };
            }
          }
        } else if (wsCompleted) {
          // WS said done but history not yet visible; keep polling briefly.
        }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
    } finally {
      closeWs();
    }
  }
}
