import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AppError } from '@bookwriter/shared';
import { generatePlaceholderPng, readImageHeader } from '@bookwriter/core';
import { OllamaAdapter } from '../providers/ollama';
import { OpenRouterAdapter, OpenRouterImageProvider } from '../providers/openrouter';
import { ComfyUiAdapter } from '../providers/comfyui';
import { DEFAULT_COMFY_WORKFLOWS } from '../providers/workflows';
import { MockEmbeddingProvider, MockImageProvider, MockTextProvider, mockEmbedText } from '../providers/mock';
import { createTestEnv, sleep } from '../test-helpers';

const encoder = new TextEncoder();

function streamingResponse(text: string, splitSize = 11, contentType = 'text/plain') {
  const bytes = encoder.encode(text);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < bytes.length; i += splitSize) {
        controller.enqueue(bytes.slice(i, i + splitSize));
        await sleep(1);
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': contentType } });
}

describe('Provider contract — Ollama adapter', () => {
  test('tags/show, NDJSON chunk-split streaming, options/format, usage, errors, abort, embeddings fallback', async () => {
    let lastChatBody: any = null;
    let aborted = false;
    const fake = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') return Response.json({ models: [{ name: 'llama3:8b', details: { family: 'llama' } }, { name: 'nomic-embed-text' }] });
        if (url.pathname === '/api/show') return Response.json({ capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'llama', 'llama.context_length': 8192 } });
        if (url.pathname === '/api/chat') {
          const body = await req.json();
          lastChatBody = body;
          if (body.model === 'missing') return Response.json({ error: 'model not found' }, { status: 404 });
          if (body.model === 'overflow') return Response.json({ error: 'context length exceeded' }, { status: 400 });
          if (body.model === 'servererr') return Response.json({ error: 'boom' }, { status: 500 });
          if (body.model === 'slow') {
            const stream = new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode('{"message":{"content":"first"},"done":false}\n'));
                await sleep(500);
                controller.enqueue(encoder.encode('{"message":{"content":"second"},"done":false}\n'));
                controller.enqueue(encoder.encode('{"done":true}\n'));
                controller.close();
              },
            });
            req.signal.addEventListener('abort', () => {
              aborted = true;
            });
            return new Response(stream, { status: 200 });
          }
          const ndjson =
            '{"message":{"role":"assistant","content":"Hel"},"done":false}\n' +
            '{"message":{"role":"assistant","content":"lo "},"done":false}\n' +
            '{"message":{"role":"assistant","content":"world"},"done":false}\n' +
            '{"done":true,"prompt_eval_count":5,"eval_count":3}\n';
          return streamingResponse(ndjson, 7);
        }
        if (url.pathname === '/api/embed') {
          const body = await req.json();
          if (body.model === 'old-embed') return new Response('not found', { status: 404 });
          return Response.json({ embeddings: body.input.map((_: string, i: number) => [i + 1, 0.5, 0.25]) });
        }
        if (url.pathname === '/api/embeddings') {
          const body = await req.json();
          return Response.json({ embedding: [body.prompt.length, 0.1, 0.2] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const adapter = new OllamaAdapter({ baseUrl: () => `http://127.0.0.1:${fake.port}` });
      const models = await adapter.listModels();
      expect(models.map((m) => m.id)).toEqual(['llama3:8b', 'nomic-embed-text']);
      const show = await adapter.showModel('llama3:8b');
      expect(show.contextWindow).toBe(8192);
      expect(show.capabilities).toContain('completion');
      // stream with JSON mode + options
      const events: any[] = [];
      for await (const ev of adapter.generateText({ task: 'test', model: 'llama3:8b', messages: [{ role: 'user', content: 'hi' }], params: { temperature: 0.4, topP: 0.9, maxOutputTokens: 123, numCtx: 4096, stop: ['END'], jsonMode: true } }, new AbortController().signal)) events.push(ev);
      const text = events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
      expect(text).toBe('Hello world');
      const usage = events.find((e) => e.type === 'usage')?.usage;
      expect(usage).toMatchObject({ promptTokens: 5, completionTokens: 3, totalTokens: 8 });
      expect(events[events.length - 1].type).toBe('done');
      expect(lastChatBody.stream).toBe(true);
      expect(lastChatBody.format).toBe('json');
      expect(lastChatBody.options).toMatchObject({ temperature: 0.4, top_p: 0.9, num_predict: 123, num_ctx: 4096, stop: ['END'] });
      // Error mapping
      const streamErr = async (model: string) => {
        try {
          for await (const _ of adapter.generateText({ task: 'test', model, messages: [{ role: 'user', content: 'x' }], params: {} }, new AbortController().signal)) {
            /* consume */
          }
          throw new Error('expected error');
        } catch (e) {
          return e as AppError;
        }
      };
      expect((await streamErr('missing')).code).toBe('model_not_found');
      expect((await streamErr('overflow')).code).toBe('context_overflow');
      const err500 = await streamErr('servererr');
      expect(err500.code).toBe('provider_error');
      expect(err500.retryable).toBe(true);
      // Abort mid-stream -> cancelled
      const ctrl = new AbortController();
      let gotFirst = false;
      const iterErr = await (async () => {
        try {
          for await (const ev of adapter.generateText({ task: 'test', model: 'slow', messages: [{ role: 'user', content: 'x' }], params: {} }, ctrl.signal)) {
            if (ev.type === 'text_delta') {
              gotFirst = true;
              ctrl.abort();
            }
          }
          throw new Error('expected abort');
        } catch (e) {
          return e as AppError;
        }
      })();
      expect(gotFirst).toBe(true);
      expect(iterErr.code).toBe('cancelled');
      // Embeddings + fallback endpoint
      const emb = await adapter.embed({ model: 'nomic-embed-text', inputs: ['a', 'b'] });
      expect(emb.dim).toBe(3);
      expect(emb.vectors).toHaveLength(2);
      expect(Array.from(emb.vectors[1])).toEqual([2, 0.5, 0.25]);
      const old = await adapter.embed({ model: 'old-embed', inputs: ['abc', 'de'] });
      expect(old.dim).toBe(3);
      expect(old.vectors[0][0]).toBe(3);
      expect(old.vectors[1][0]).toBe(2);
      const embModels = await adapter.listEmbeddingModels();
      expect(embModels.map((m) => m.id)).toEqual(['nomic-embed-text']);
    } finally {
      fake.stop(true);
    }
    // Unreachable
    const dead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
    const deadPort = dead.port;
    dead.stop(true);
    const offline = new OllamaAdapter({ baseUrl: () => `http://127.0.0.1:${deadPort}` });
    let unreachable: any;
    try {
      await offline.listModels();
    } catch (e) {
      unreachable = e;
    }
    expect(unreachable?.code).toBe('provider_unreachable');
  });
});

describe('Provider contract — OpenRouter text/embeddings adapter', () => {
  test('catalog, key validation, SSE streaming, error mapping, embeddings, image sync/URL/async/cancel adapters', async () => {
    const baseRef: { url: string } = { url: '' };
    const pngBytes = generatePlaceholderPng('openrouter-test', 32, 48);
    const b64 = Buffer.from(pngBytes).toString('base64');
    let lastChatBody: any = null;
    let lastEmbedBody: any = null;
    let lastImageBody: any = null;
    let pollCount = 0;
    let slowPollCount = 0;
    let uploadCount = 0;
    const fake = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get('authorization');
        if (url.pathname === '/api/v1/key') {
          if (auth === 'Bearer good-key') return Response.json({ data: { label: 'test-key', limit: 50 } });
          return Response.json({ error: { message: 'invalid api key' } }, { status: 401 });
        }
        if (url.pathname === '/api/v1/models') {
          return Response.json({
            data: [
              { id: 'writer/model-a', name: 'Model A', context_length: 32000, top_provider: { max_completion_tokens: 8000 }, supported_parameters: ['response_format', 'temperature'], architecture: { output_modalities: ['text'] }, pricing: {} },
              { id: 'writer/model-b', name: 'Model B', context_length: 8000, top_provider: { max_completion_tokens: 1000 }, supported_parameters: ['temperature'], architecture: { output_modalities: ['text'] } },
              { id: 'embed/model-e', name: 'Embed E', context_length: 4000, architecture: { output_modalities: ['embeddings'] } },
            ],
          });
        }
        if (url.pathname === '/api/v1/chat/completions') {
          const body = await req.json();
          lastChatBody = body;
          const model = body.model;
          if (model === 'err-401') return Response.json({ error: { message: 'invalid key' } }, { status: 401 });
          if (model === 'err-402') return Response.json({ error: { message: 'insufficient credits' } }, { status: 402 });
          if (model === 'err-403-limit') return Response.json({ error: { message: 'key limit exceeded' } }, { status: 403 });
          if (model === 'err-429') return Response.json({ error: { message: 'too many requests' } }, { status: 429, headers: { 'Retry-After': '12' } });
          if (model === 'err-400-context') return Response.json({ error: { message: 'maximum context length exceeded' } }, { status: 400 });
          if (model === 'err-404-model') return Response.json({ error: { message: 'model not found' } }, { status: 404 });
          if (model === 'err-500') return Response.json({ error: { message: 'server exploded' } }, { status: 500 });
          const sse =
            ': keepalive\n\n' +
            'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"OpenRouter"}}]}\n\n' +
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14,"cost":0.0012}}\n\n' +
            'data: [DONE]\n\n';
          return streamingResponse(sse, 13, 'text/event-stream');
        }
        if (url.pathname === '/api/v1/embeddings') {
          const body = await req.json();
          lastEmbedBody = body;
          const data = body.input.map((_: string, i: number) => ({ index: i, embedding: [i + 1, 0.25, 0.5] })).reverse();
          return Response.json({ data, usage: { prompt_tokens: 3, total_tokens: 3 } });
        }
        if (url.pathname === '/api/v1/images/models') {
          return Response.json({
            data: [
              { id: 'img/sync-b64', name: 'Sync B64', supported_parameters: { aspect_ratio: ['2:3', '3:2'], resolution: ['1K', '2K'], input_references: { max: 3 } }, pricing: [{ billable: 'per_image', unit: 'image', cost_usd: 0.04 }] },
              { id: 'img/sync-url', name: 'Sync URL', supported_parameters: { aspect_ratio: ['3:2'] } },
              { id: 'img/async-job', name: 'Async Job' },
              { id: 'img/async-slow', name: 'Async Slow' },
            ],
          });
        }
        if (url.pathname === '/api/v1/images' && req.method === 'POST') {
          const body = await req.json();
          lastImageBody = body;
          if (body.model === 'img/fail-402') return Response.json({ error: { message: 'out of credits' } }, { status: 402 });
          if (body.model === 'img/fail-401') return Response.json({ error: { message: 'bad key' } }, { status: 401 });
          if (body.model === 'img/sync-url') return Response.json({ data: [{ url: `${baseRef.url}/files/img.png` }], usage: { cost: 0.02 } });
          return Response.json({ data: [{ b64_json: b64, media_type: 'image/png' }], usage: { cost: 0.04 } });
        }
        if (url.pathname === '/files/img.png') return new Response(pngBytes as any, { headers: { 'Content-Type': 'image/png' } });
        if (url.pathname === '/files/async.png') return new Response(pngBytes as any, { headers: { 'Content-Type': 'image/png' } });
        if (url.pathname === '/api/v1/images/jobs' && req.method === 'POST') {
          const body = await req.json();
          lastImageBody = body;
          if (body.model === 'img/fail-402') return Response.json({ error: { message: 'out of credits' } }, { status: 402 });
          if (body.model === 'img/fail-401') return Response.json({ error: { message: 'bad key' } }, { status: 401 });
          if (body.model === 'img/async-slow') return Response.json({ id: 'slowjob', polling_url: `${baseRef.url}/api/v1/images/jobs/slowjob`, status: 'queued' });
          return Response.json({ id: 'job1', polling_url: `${baseRef.url}/api/v1/images/jobs/job1`, status: 'queued' });
        }
        if (url.pathname === '/api/v1/images/jobs/job1') {
          pollCount++;
          if (pollCount < 3) return Response.json({ status: 'running' });
          return Response.json({ status: 'completed', urls: [`${baseRef.url}/files/async.png`], usage: { cost: 0.05 } });
        }
        if (url.pathname === '/api/v1/images/jobs/slowjob') {
          slowPollCount++;
          return Response.json({ status: 'running' });
        }
        return new Response('not found', { status: 404 });
      },
    });
    baseRef.url = `http://127.0.0.1:${fake.port}`;
    try {
      const baseUrl = () => `${baseRef.url}/api/v1`;
      const adapter = new OpenRouterAdapter({ baseUrl, getApiKey: async () => 'good-key' });
      const keyInfo = await adapter.validateKey();
      expect(keyInfo.valid).toBe(true);
      const badAdapter = new OpenRouterAdapter({ baseUrl, getApiKey: async () => 'bad-key' });
      let badKeyErr: any;
      try {
        await badAdapter.validateKey();
      } catch (e) {
        badKeyErr = e;
      }
      expect(badKeyErr?.code).toBe('auth_failed');
      // Catalog
      const models = await adapter.listModels();
      const modelA = models.find((m) => m.id === 'writer/model-a')!;
      expect(modelA.contextWindow).toBe(32000);
      expect(modelA.maxOutputTokens).toBe(8000);
      expect(modelA.capabilities).toContain('response_format');
      expect(adapter.supportsJsonMode('writer/model-a')).toBe(true);
      expect(adapter.supportsJsonMode('writer/model-b')).toBe(false);
      const embModels = await adapter.listEmbeddingModels();
      expect(embModels.map((m) => m.id)).toEqual(['embed/model-e']);
      // Streaming with JSON mode for supporting model
      const events: any[] = [];
      for await (const ev of adapter.generateText({ task: 'test', model: 'writer/model-a', messages: [{ role: 'user', content: 'hi' }], params: { temperature: 0.5, maxOutputTokens: 100, topP: 0.9, jsonMode: true } }, new AbortController().signal)) events.push(ev);
      expect(events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('')).toBe('Hello OpenRouter');
      const usage = events.find((e) => e.type === 'usage')?.usage;
      expect(usage).toMatchObject({ promptTokens: 10, completionTokens: 4, totalTokens: 14, costUsd: 0.0012 });
      expect(lastChatBody).toMatchObject({ model: 'writer/model-a', stream: true, stream_options: { include_usage: true }, temperature: 0.5, max_tokens: 100, top_p: 0.9, response_format: { type: 'json_object' } });
      // Model without response_format support does not get response_format
      for await (const _ of adapter.generateText({ task: 'test', model: 'writer/model-b', messages: [{ role: 'user', content: 'hi' }], params: { jsonMode: true } }, new AbortController().signal)) {
        /* consume */
      }
      expect(lastChatBody.response_format).toBeUndefined();
      // Error mapping
      const runErr = async (model: string) => {
        try {
          for await (const _ of adapter.generateText({ task: 'test', model, messages: [{ role: 'user', content: 'x' }], params: {} }, new AbortController().signal)) {
            /* consume */
          }
        } catch (e) {
          return e as AppError;
        }
        return null;
      };
      expect((await runErr('err-401'))?.code).toBe('auth_failed');
      expect((await runErr('err-402'))?.code).toBe('payment_required');
      expect((await runErr('err-403-limit'))?.code).toBe('payment_required');
      const rl = await runErr('err-429');
      expect(rl?.code).toBe('rate_limited');
      expect((rl?.details as any)?.retryAfter).toBe('12');
      expect((await runErr('err-400-context'))?.code).toBe('context_overflow');
      expect((await runErr('err-404-model'))?.code).toBe('model_not_found');
      const five = await runErr('err-500');
      expect(five?.code).toBe('provider_error');
      expect(five?.retryable).toBe(true);
      // Embeddings
      const emb = await adapter.embed({ model: 'embed/model-e', inputs: ['a', 'b', 'c'] });
      expect(emb.dim).toBe(3);
      expect(Array.from(emb.vectors[0])).toEqual([1, 0.25, 0.5]);
      expect(Array.from(emb.vectors[2])).toEqual([3, 0.25, 0.5]);
      expect(lastEmbedBody).toMatchObject({ model: 'embed/model-e', input: ['a', 'b', 'c'], encoding_format: 'float' });
      // ---- Image provider ----
      const imgProvider = new OpenRouterImageProvider({ baseUrl, getApiKey: async () => 'good-key', useJobs: 'never', pollIntervalMs: 5, pollMaxIntervalMs: 10 });
      const discovery = await imgProvider.discover();
      expect(discovery.models.length).toBe(4);
      const b64Model = discovery.models.find((m) => m.id === 'img/sync-b64')!;
      expect(b64Model.supportsReferences).toBe(true);
      expect(b64Model.priceHint).toContain('$0.04');
      expect(b64Model.aspectRatios).toContain('2:3');
      const progress: string[] = [];
      const syncRes = await imgProvider.generateImage(
        { kind: 'cover', prompt: 'A misty gate', negativePrompt: 'text, letters', aspectRatio: '2:3', model: 'img/sync-b64', references: [{ bytes: pngBytes, mime: 'image/png', fileName: 'ref.png' }] },
        { onProgress: (p) => progress.push(p.stage) },
      );
      expect(syncRes.bytes.length).toBe(pngBytes.length);
      expect(syncRes.mime).toBe('image/png');
      expect((syncRes.usage as any)?.costUsd).toBe(0.04);
      expect(progress.length).toBeGreaterThan(0);
      expect(lastImageBody).toMatchObject({ model: 'img/sync-b64', aspect_ratio: '2:3', n: 1, response_format: 'b64_json' });
      expect(lastImageBody.prompt).toContain('Avoid: text, letters');
      expect(lastImageBody.input_references[0].type).toBe('image_url');
      expect(lastImageBody.input_references[0].image_url.url.startsWith('data:image/png;base64,')).toBe(true);
      // URL download path
      const urlRes = await imgProvider.generateImage({ kind: 'scene', prompt: 'Bridge at night', aspectRatio: '3:2', model: 'img/sync-url' }, {});
      expect(readImageHeader(urlRes.bytes).mime).toBe('image/png');
      expect((urlRes.usage as any)?.costUsd).toBe(0.02);
      // Async job path
      const asyncProvider = new OpenRouterImageProvider({ baseUrl, getApiKey: async () => 'good-key', useJobs: 'always', pollIntervalMs: 5, pollMaxIntervalMs: 10 });
      const asyncProgress: string[] = [];
      const asyncRes = await asyncProvider.generateImage({ kind: 'cover', prompt: 'Async cover', model: 'img/async-job' }, { onProgress: (p) => asyncProgress.push(p.stage) });
      expect(readImageHeader(asyncRes.bytes).mime).toBe('image/png');
      expect((asyncRes.usage as any)?.costUsd).toBe(0.05);
      expect(pollCount).toBeGreaterThanOrEqual(3);
      expect(asyncProgress).toContain('polling');
      expect(asyncProgress).toContain('downloading');
      // Async cancel stops polling
      const ctrl = new AbortController();
      const cancelPromise = asyncProvider.generateImage({ kind: 'cover', prompt: 'Slow', model: 'img/async-slow' }, { signal: ctrl.signal });
      await sleep(30);
      ctrl.abort();
      let cancelErr: any;
      try {
        await cancelPromise;
      } catch (e) {
        cancelErr = e;
      }
      expect(cancelErr?.code).toBe('cancelled');
      const pollsAtCancel = slowPollCount;
      await sleep(40);
      expect(slowPollCount).toBe(pollsAtCancel);
      // Error mapping
      const fail402 = await asyncProvider.generateImage({ kind: 'cover', prompt: 'x', model: 'img/fail-402' }, {}).catch((e) => e);
      expect(fail402.code).toBe('payment_required');
      const fail401 = await asyncProvider.generateImage({ kind: 'cover', prompt: 'x', model: 'img/fail-401' }, {}).catch((e) => e);
      expect(fail401.code).toBe('auth_failed');
    } finally {
      fake.stop(true);
    }
  });
});

describe('Provider contract — ComfyUI adapter with fake HTTP+WS server', () => {
  test('discover, workflow injection, WS progress, polling fallback, error, references, validation, cancel, timeout, unreachable', async () => {
    const pngBytes = generatePlaceholderPng('comfy-test', 32, 32);
    const wsClients = new Set<any>();
    const history = new Map<string, any>();
    let counter = 0;
    let lastPromptBody: any = null;
    let uploadCount = 0;
    let interrupts = 0;
    let queueDeletes: string[] = [];
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        pendingTimers.delete(t);
        fn();
      }, ms);
      pendingTimers.add(t);
    };
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws') {
          if (srv.upgrade(req)) return undefined as any;
          return new Response('upgrade failed', { status: 400 });
        }
        if (url.pathname === '/system_stats') return Response.json({ devices: [{ name: 'Fake GPU', vram_total: 8 * 1024 ** 3 }] });
        if (url.pathname === '/object_info') return Response.json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl_base_1.0.safetensors', 'other.safetensors']] } } } });
        if (url.pathname === '/upload/image' && req.method === 'POST') {
          uploadCount++;
          return Response.json({ name: 'uploaded-ref.png', subfolder: '', type: 'input' });
        }
        if (url.pathname === '/prompt' && req.method === 'POST') {
          return req.json().then((body: any) => {
            lastPromptBody = body;
            const pid = `prompt-${++counter}`;
            const positive = body.prompt?.['6']?.inputs?.text ?? '';
            const sendWs = (msg: any) => {
              for (const ws of wsClients) {
                try {
                  ws.send(JSON.stringify(msg));
                } catch {
                  /* ignore */
                }
              }
            };
            if (positive.includes('ERR')) {
              schedule(() => {
                sendWs({ type: 'execution_error', data: { prompt_id: pid, exception_message: 'Simulated execution error', node_id: '3' } });
                history.set(pid, { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'Simulated execution error' }]] }, outputs: {} });
              }, 5);
            } else if (!positive.includes('NOWS')) {
              schedule(() => sendWs({ type: 'execution_start', data: { prompt_id: pid } }), 3);
              schedule(() => sendWs({ type: 'progress', data: { prompt_id: pid, node: '3', value: 1, max: 4 } }), 6);
              schedule(() => sendWs({ type: 'progress', data: { prompt_id: pid, node: '3', value: 3, max: 4 } }), 9);
              if (!positive.includes('SLOW')) {
                schedule(() => {
                  sendWs({ type: 'executing', data: { prompt_id: pid, node: null } });
                  sendWs({ type: 'execution_success', data: { prompt_id: pid } });
                  history.set(pid, { status: { status_str: 'success', messages: [] }, outputs: { '9': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } } });
                }, 12);
              } else {
                // keep sending progress so watchdog doesn't trip, but never complete
                schedule(() => sendWs({ type: 'progress', data: { prompt_id: pid, node: '3', value: 1, max: 4 } }), 40);
              }
            } else {
              // no WS events: history completes for polling fallback
              schedule(() => {
                history.set(pid, { status: { status_str: 'success', messages: [] }, outputs: { '9': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } } });
              }, 20);
            }
            return Response.json({ prompt_id: pid, number: 1, node_errors: {} });
          });
        }
        if (url.pathname.startsWith('/history/')) {
          const pid = decodeURIComponent(url.pathname.slice('/history/'.length));
          return Response.json(history.has(pid) ? { [pid]: history.get(pid) } : {});
        }
        if (url.pathname === '/view') return new Response(pngBytes as any, { headers: { 'Content-Type': 'image/png' } });
        if (url.pathname === '/interrupt') {
          interrupts++;
          return Response.json({ ok: true });
        }
        if (url.pathname === '/queue') {
          return req.json().then((body: any) => {
            if (Array.isArray(body.delete)) queueDeletes.push(...body.delete);
            return Response.json({ ok: true });
          });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          wsClients.add(ws);
        },
        close(ws) {
          wsClients.delete(ws);
        },
        message() {},
      },
    });
    const baseUrl = () => `http://127.0.0.1:${server.port}`;
    try {
      const adapter = new ComfyUiAdapter({ baseUrl, pollIntervalMs: 15, noProgressTimeoutMs: 5000, maxWaitMs: 5000, wsConnectTimeoutMs: 1000 });
      const discovery = await adapter.discover();
      expect(discovery.checkpoints).toEqual(['sd_xl_base_1.0.safetensors', 'other.safetensors']);
      expect(discovery.device).toContain('Fake GPU');
      expect(discovery.workflows).toEqual(['cover', 'scene']);
      // Validation error before POST when checkpoint missing
      const noCkpt = await adapter.generateImage({ kind: 'cover', prompt: 'x' }, {}).catch((e) => e);
      expect(noCkpt.code).toBe('invalid_workflow');
      // Success with WS progress
      const progress: any[] = [];
      const res = await adapter.generateImage({ kind: 'cover', prompt: 'A misty gate', negativePrompt: 'text, letters', checkpoint: 'sd_xl_base_1.0.safetensors', aspectRatio: '2:3' }, { onProgress: (p) => progress.push(p) });
      expect(readImageHeader(res.bytes).mime).toBe('image/png');
      const p = lastPromptBody.prompt;
      expect(p['6'].inputs.text).toBe('A misty gate');
      expect(p['7'].inputs.text).toBe('text, letters');
      expect(p['4'].inputs.ckpt_name).toBe('sd_xl_base_1.0.safetensors');
      expect(p['5'].inputs.width).toBe(832);
      expect(p['5'].inputs.height).toBe(1248);
      expect(typeof p['3'].inputs.seed).toBe('number');
      expect(lastPromptBody.client_id).toBeTruthy();
      expect(progress.some((pr) => pr.stage === 'generating' && pr.fraction === 0.25)).toBe(true);
      expect(progress.some((pr) => pr.stage === 'downloading')).toBe(true);
      // Ensure workflow template was deep-cloned (bundled default unchanged)
      expect(DEFAULT_COMFY_WORKFLOWS.cover.template['6'].inputs.text).toBe('');
      // Polling fallback when no WS events arrive
      const fallbackRes = await adapter.generateImage({ kind: 'scene', prompt: 'NOWS quiet scene', checkpoint: 'sd_xl_base_1.0.safetensors', aspectRatio: '16:9' }, {});
      expect(readImageHeader(fallbackRes.bytes).mime).toBe('image/png');
      expect(lastPromptBody.prompt['5'].inputs.width).toBe(1216);
      expect(lastPromptBody.prompt['5'].inputs.height).toBe(704);
      // Execution error via WS/history
      const execErr = await adapter.generateImage({ kind: 'scene', prompt: 'ERR boom', checkpoint: 'sd_xl_base_1.0.safetensors' }, {}).catch((e) => e);
      expect(execErr.code).toBe('provider_error');
      // Reference upload only when workflow binds LoadImage
      const customAdapter = new ComfyUiAdapter({
        baseUrl,
        pollIntervalMs: 15,
        loadWorkflow: (useCase) => {
          const wf = structuredClone(DEFAULT_COMFY_WORKFLOWS[useCase]) as any;
          wf.template['10'] = { class_type: 'LoadImage', inputs: { image: '' } };
          wf.bindings.bindings.loadImage = { nodeId: '10', field: 'image' };
          return wf;
        },
      });
      const beforeUploads = uploadCount;
      const refRes = await customAdapter.generateImage({ kind: 'scene', prompt: 'NOWS with ref', checkpoint: 'sd_xl_base_1.0.safetensors', references: [{ bytes: pngBytes, mime: 'image/png', fileName: 'ref.png' }] }, {});
      expect(uploadCount).toBe(beforeUploads + 1);
      expect(lastPromptBody.prompt['10'].inputs.image).toBe('uploaded-ref.png');
      expect(readImageHeader(refRes.bytes).mime).toBe('image/png');
      // Missing bound node validation
      const brokenAdapter = new ComfyUiAdapter({
        baseUrl,
        loadWorkflow: () => ({ template: { '4': { class_type: 'CheckpointLoaderSimple', inputs: {} } }, bindings: DEFAULT_COMFY_WORKFLOWS.cover.bindings }),
      });
      const brokenErr = await brokenAdapter.generateImage({ kind: 'cover', prompt: 'x', checkpoint: 'c' }, {}).catch((e) => e);
      expect(brokenErr.code).toBe('invalid_workflow');
      // Cancel sends interrupt + queue delete, no result
      const cancelAdapter = new ComfyUiAdapter({ baseUrl, pollIntervalMs: 20, noProgressTimeoutMs: 5000, maxWaitMs: 5000 });
      const ctrl = new AbortController();
      const slowPromise = cancelAdapter.generateImage({ kind: 'cover', prompt: 'SLOW gate', checkpoint: 'sd_xl_base_1.0.safetensors' }, { signal: ctrl.signal });
      await sleep(35);
      ctrl.abort();
      const cancelErr = await slowPromise.catch((e) => e);
      expect(cancelErr.code).toBe('cancelled');
      expect(interrupts).toBeGreaterThanOrEqual(1);
      expect(queueDeletes.length).toBeGreaterThanOrEqual(1);
      // Timeout when job does not finish within maxWaitMs
      const timeoutAdapter = new ComfyUiAdapter({ baseUrl, pollIntervalMs: 20, noProgressTimeoutMs: 5000, maxWaitMs: 90 });
      const timeoutErr = await timeoutAdapter.generateImage({ kind: 'cover', prompt: 'SLOW wait', checkpoint: 'sd_xl_base_1.0.safetensors' }, {}).catch((e) => e);
      expect(timeoutErr.code).toBe('timeout');
    } finally {
      for (const t of pendingTimers) clearTimeout(t);
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
      server.stop(true);
    }
    // Unreachable
    const dead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
    const deadPort = dead.port;
    dead.stop(true);
    const offline = new ComfyUiAdapter({ baseUrl: () => `http://127.0.0.1:${deadPort}` });
    const unreachable = await offline.discover().catch((e) => e);
    expect(unreachable.code).toBe('provider_unreachable');
  });
});

describe('Provider gateway — mock providers, fallback, structured repair, validation errors', () => {
  test('gateway fallback only before output, rate limit no fallback, structured repair, invalid_output details, capability override', async () => {
    const env = await createTestEnv({ startWorker: false });
    try {
      const ctx = env.ctx;
      const mockText = new MockTextProvider({ delayMs: 0 });
      const mockEmb = new MockEmbeddingProvider();
      ctx.adapters.mock = {
        id: 'mock',
        listModels: () => mockText.listModels(),
        generateText: (req, signal) => mockText.generateText(req, signal),
        listEmbeddingModels: () => mockEmb.listEmbeddingModels(),
        embed: (req, signal) => mockEmb.embed(req, signal),
      };
      // Fallback on primary failure before output
      ctx.services.settings.putModelProfiles([
        { task: 'chapter_draft', provider: 'mock', model: 'mock-text-fail', fallbackProvider: 'mock', fallbackModel: 'mock-text', params: {} },
        { task: 'chapter_premise', provider: 'mock', model: 'mock-text-rate-limit', fallbackProvider: 'mock', fallbackModel: 'mock-text', params: {} },
        { task: 'book_premise', provider: 'mock', model: 'mock-text-always-invalid', params: {} },
        { task: 'ending_ideas', provider: 'mock', model: 'mock-text-repair-once', params: {} },
        { task: 'world_assist', provider: 'mock', model: 'mock-text', params: {}, contextWindowOverride: 4096 },
      ]);
      const attempts: string[] = [];
      const res = await ctx.gateway.generateProse({
        task: 'chapter_draft',
        messages: [{ role: 'user', content: 'hello' }],
        signal: new AbortController().signal,
        taskInput: { title: 'T', premise: 'P', beats: [], targetWords: 300 },
        onAttempt: async (info) => { attempts.push(`${info.kind}:${info.model}`); },
      });
      expect(res.model).toBe('mock-text');
      expect(res.attempts).toBe(2);
      expect(attempts[0]).toBe('primary:mock-text-fail');
      expect(attempts.some((a) => a.startsWith('fallback:mock-text'))).toBe(true);
      expect(res.text.length).toBeGreaterThan(100);
      // Rate limit does not fall back
      const rlAttempts: string[] = [];
      const rlErr = await ctx.gateway.generateProse({
        task: 'chapter_premise',
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onAttempt: async (info) => { rlAttempts.push(info.kind); },
      }).catch((e) => e);
      expect(rlErr.code).toBe('rate_limited');
      expect(rlAttempts).toEqual(['primary']);
      // Structured invalid after repair -> invalid_output with rawOutput + validation errors
      const schema = z.object({ ideas: z.array(z.object({ text: z.string() })).min(1) });
      let repairCalls = 0;
      const invalidErr = await ctx.gateway.generateStructured({
        task: 'book_premise',
        messages: [{ role: 'user', content: 'ideas' }],
        zod: schema,
        signal: new AbortController().signal,
        taskInput: { worldSummary: 'x' },
        onRepair: async () => {
          repairCalls++;
        },
      }).catch((e) => e);
      expect(invalidErr.code).toBe('invalid_output');
      expect(repairCalls).toBe(1);
      expect(typeof invalidErr.details.rawOutput).toBe('string');
      expect(invalidErr.details.validationErrors.length).toBeGreaterThan(0);
      // Structured repair-once succeeds
      let repairCalls2 = 0;
      const repaired = await ctx.gateway.generateStructured({
        task: 'ending_ideas',
        messages: [{ role: 'user', content: 'endings' }],
        zod: schema,
        signal: new AbortController().signal,
        taskInput: { premise: 'A gate' },
        onRepair: async () => {
          repairCalls2++;
        },
      });
      expect(repairCalls2).toBe(1);
      expect(repaired.value.ideas.length).toBeGreaterThan(0);
      // Capability override
      const profile = ctx.gateway.requireProfile('world_assist');
      const cap = await ctx.gateway.resolveCapability(profile, 'world_assist');
      expect(cap.contextWindow).toBe(4096);
      expect(cap.source).toBe('override');
      // Mock embeddings deterministic & similarity sensible; mock image deterministic PNG
      const v1 = mockEmbedText('Mara Voss sealed gate key', 64);
      const v2 = mockEmbedText('Mara Voss sealed gate key', 64);
      const v3 = mockEmbedText('completely different words entirely', 64);
      expect(Array.from(v1)).toEqual(Array.from(v2));
      const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0);
      expect(dot(v1, v2)).toBeGreaterThan(0.99);
      expect(dot(v1, v3)).toBeLessThan(dot(v1, v2));
      const img = new MockImageProvider({ delayMs: 1 });
      const r1 = await img.generateImage({ kind: 'cover', prompt: 'same' }, {});
      const r2 = await img.generateImage({ kind: 'cover', prompt: 'same' }, {});
      expect(Buffer.from(r1.bytes).equals(Buffer.from(r2.bytes))).toBe(true);
      expect(readImageHeader(r1.bytes).mime).toBe('image/png');
      // Fallback NOT attempted after partial output
      ctx.adapters.mock = {
        id: 'mock',
        listModels: () => mockText.listModels(),
        async *generateText(req: any) {
          if (req.model === 'partial-primary') {
            yield { type: 'text_delta' as const, text: 'partial ' };
            throw new AppError('provider_unreachable', 'connection dropped mid-stream', { retryable: true });
          }
          yield { type: 'text_delta' as const, text: 'fallback output' };
          yield { type: 'done' as const };
        },
        listEmbeddingModels: () => mockEmb.listEmbeddingModels(),
        embed: (req, signal) => mockEmb.embed(req, signal),
      };
      ctx.services.settings.putModelProfiles([{ task: 'chapter_draft', provider: 'mock', model: 'partial-primary', fallbackProvider: 'mock', fallbackModel: 'fallback-ok', params: {} }]);
      const partialAttempts: string[] = [];
      const partialErr = await ctx.gateway.generateProse({
        task: 'chapter_draft',
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onAttempt: async (info) => { partialAttempts.push(info.kind); },
      }).catch((e) => e);
      expect(partialErr.code).toBe('provider_unreachable');
      expect(partialAttempts).toEqual(['primary']);
    } finally {
      await env.close();
    }
  });
});
