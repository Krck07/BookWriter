import React, { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { TEXT_TASKS, TASK_GROUPS } from '@bookwriter/shared';
import { api, errorHint, errorMessage } from '../lib/api';
import { navigate, useApp } from '../lib/context';
import { useRunStream, usePersistentRun } from '../lib/run';
import { ErrorBox, Field } from '../components/common';

const STEPS = ['Library', 'Providers', 'Model profiles', 'Embeddings & images', 'Finish'];
const GROUP_LABELS: Record<string, string> = { planning: 'Planning', prose: 'Prose', memory: 'Memory', world: 'World building', images: 'Image briefs' };
const PROVIDER_LABEL: Record<string, string> = { ollama: 'Ollama (local)', openrouter: 'OpenRouter', mock: 'Mock (dev/demo)' };

export function Onboarding() {
  const { info, setInfo, toast, openTab, books, refreshBooks } = useApp();
  const qc = useQueryClient();
  const [step, setStep] = useState(0);
  const [libraryPath, setLibraryPath] = useState(info.libraryPath || '');
  const [status, setStatus] = useState<any>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [urls, setUrls] = useState({ ollamaBaseUrl: info.providerUrls?.ollamaBaseUrl ?? '', comfyuiBaseUrl: info.providerUrls?.comfyuiBaseUrl ?? '', openrouterBaseUrl: info.providerUrls?.openrouterBaseUrl ?? '' });
  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [profiles, setProfiles] = useState<any[]>([]);
  const [profilesBusy, setProfilesBusy] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [orTextModels, setOrTextModels] = useState<string[]>([]);
  const [orEmbedModels, setOrEmbedModels] = useState<string[]>([]);
  const [orImageModels, setOrImageModels] = useState<any[]>([]);
  const [embedDefault, setEmbedDefault] = useState<any>({ provider: 'mock', model: 'mock-embed-64', dim: 64 });
  const [embedBusy, setEmbedBusy] = useState(false);
  const [imageDefaults, setImageDefaults] = useState<any>({ cover: { provider: '', model: '', checkpoint: '' }, scene: { provider: '', model: '', checkpoint: '' }, aspectScene: '3:2' });
  const [autoCover, setAutoCover] = useState(true);
  const [imagesBusy, setImagesBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [finishing, setFinishing] = useState(false);
  const [demoRunId, setDemoRunId] = usePersistentRun('onboarding-demo');
  const demo = useRunStream(demoRunId);
  const allowMock = Boolean(info.allowMock);

  const loadStatus = async () => {
    setStatusBusy(true);
    try {
      const s = await api('GET', '/api/providers/status');
      setStatus(s);
      if (s.embeddingDefault) setEmbedDefault(s.embeddingDefault);
      if (s.imageDefaults) {
        setImageDefaults({
          cover: s.imageDefaults.cover ?? { provider: '', model: '', checkpoint: '' },
          scene: s.imageDefaults.scene ?? { provider: '', model: '', checkpoint: '' },
          aspectScene: s.imageDefaults.aspectScene ?? '3:2',
        });
      }
      if (s.ollama?.models?.length) setOllamaModels(s.ollama.models);
    } catch (e) {
      setError(e);
    } finally {
      setStatusBusy(false);
    }
  };

  const loadProfiles = async () => {
    try {
      const r = await api('GET', '/api/settings/model-profiles');
      setProfiles(r.profiles ?? []);
    } catch (e) {
      setError(e);
    }
  };

  useEffect(() => {
    void loadStatus();
    void loadProfiles();
  }, []);

  useEffect(() => {
    const cur = info.providerUrls ?? {};
    const patch: Record<string, string> = {};
    for (const k of ['ollamaBaseUrl', 'comfyuiBaseUrl', 'openrouterBaseUrl'] as const) {
      if (urls[k] && urls[k] !== cur[k]) patch[k] = urls[k];
    }
    if (!Object.keys(patch).length) return;
    const t = setTimeout(() => {
      api('PUT', '/api/settings/provider-urls', patch)
        .then((res) => setInfo({ ...info, providerUrls: res.providerUrls }))
        .catch((e) => setError(e));
    }, 600);
    return () => clearTimeout(t);
  }, [urls, info.providerUrls]);

  const saveLibrary = async () => {
    setError(null);
    try {
      if (libraryPath.trim() && libraryPath.trim() !== info.libraryPath) {
        await api('POST', '/api/library', { path: libraryPath.trim() });
        const newInfo = await api('GET', '/api/app/info');
        setInfo(newInfo);
        setLibraryPath(newInfo.libraryPath);
        setProfiles([]);
        void loadProfiles();
        toast('Library folder updated', 'ok');
      }
      setStep(1);
    } catch (e) {
      setError(e);
    }
  };

  const saveKey = async () => {
    if (!keyInput.trim()) return;
    setKeyBusy(true);
    setError(null);
    try {
      const res = await api('PUT', '/api/providers/openrouter/key', { key: keyInput.trim() });
      setKeyInput('');
      toast(`OpenRouter key saved (••••${res.last4})`, 'ok');
      await loadStatus();
    } catch (e) {
      setError(e);
    } finally {
      setKeyBusy(false);
    }
  };

  const testKey = async () => {
    setKeyBusy(true);
    setError(null);
    try {
      const res = await api('POST', '/api/providers/openrouter/test', keyInput.trim() ? { key: keyInput.trim() } : {});
      toast(res.valid ? `OpenRouter key is valid${res.label ? ` (${res.label})` : ''}` : 'Key test failed', res.valid ? 'ok' : 'error');
    } catch (e) {
      setError(e);
    } finally {
      setKeyBusy(false);
    }
  };

  const removeKey = async () => {
    try {
      await api('DELETE', '/api/providers/openrouter/key');
      toast('OpenRouter key removed', 'ok');
      await loadStatus();
    } catch (e) {
      setError(e);
    }
  };

  const loadCatalog = async () => {
    setError(null);
    try {
      if (status?.openrouter?.configured) {
        const [text, emb, img] = await Promise.all([
          api('GET', '/api/providers/openrouter/models?kind=text'),
          api('GET', '/api/providers/openrouter/models?kind=embedding'),
          api('GET', '/api/providers/openrouter/models?kind=image'),
        ]);
        setOrTextModels((text.models ?? []).map((m: any) => m.id));
        setOrEmbedModels((emb.models ?? []).map((m: any) => m.id));
        setOrImageModels(img.models ?? []);
        toast(`Loaded ${text.models?.length ?? 0} text, ${emb.models?.length ?? 0} embedding, ${img.models?.length ?? 0} image models`, 'ok');
      } else {
        toast('Add an OpenRouter key first to load its catalog', 'info');
      }
      const ol = await api('GET', '/api/providers/ollama/models').catch(() => null);
      if (ol?.models) setOllamaModels(ol.models.map((m: any) => m.id));
    } catch (e) {
      setError(e);
    }
  };

  const quickMock = async () => {
    setError(null);
    try {
      const all = TEXT_TASKS.map((task) => ({ task, provider: 'mock', model: 'mock-text', params: {} }));
      await api('PUT', '/api/settings/model-profiles', { profiles: all });
      await api('PUT', '/api/settings/embeddings-default', { provider: 'mock', model: 'mock-embed-64', dim: 64 });
      await api('PUT', '/api/settings/image-defaults', {
        cover: { provider: 'mock', model: 'mock-image' },
        scene: { provider: 'mock', model: 'mock-image' },
        aspectScene: '3:2',
      });
      await api('PUT', '/api/settings/app', { auto_cover_enabled: true });
      setProfiles(all);
      setEmbedDefault({ provider: 'mock', model: 'mock-embed-64', dim: 64 });
      setImageDefaults({ cover: { provider: 'mock', model: 'mock-image', checkpoint: '' }, scene: { provider: 'mock', model: 'mock-image', checkpoint: '' }, aspectScene: '3:2' });
      await loadStatus();
      toast('Mock providers configured for every task', 'ok');
      setStep(3);
    } catch (e) {
      setError(e);
    }
  };

  const getProfile = (task: string) => profiles.find((p) => p.task === task) ?? { task, provider: '', model: '', fallbackProvider: null, fallbackModel: null, params: {} };
  const setProfile = (task: string, patch: any) => {
    setProfiles((prev) => {
      const existing = prev.find((p) => p.task === task);
      if (existing) return prev.map((p) => (p.task === task ? { ...p, ...patch } : p));
      return [...prev, { task, provider: patch.provider ?? '', model: patch.model ?? '', fallbackProvider: null, fallbackModel: null, params: {}, ...patch }];
    });
  };
  const applyFirstModel = (provider: 'ollama' | 'openrouter') => {
    const model = provider === 'ollama' ? ollamaModels[0] : orTextModels[0];
    if (!model) {
      toast(`No ${PROVIDER_LABEL[provider]} models available yet`, 'info');
      return;
    }
    setProfiles(TEXT_TASKS.map((task) => ({ task, provider, model, fallbackProvider: null, fallbackModel: null, params: {} })));
    toast(`Assigned ${model} to all text tasks`, 'ok');
  };
  const saveProfiles = async () => {
    setProfilesBusy(true);
    setError(null);
    try {
      const valid = profiles.filter((p) => p.provider && p.model);
      const res = await api('PUT', '/api/settings/model-profiles', { profiles: valid });
      setProfiles(res.profiles);
      toast('Model profiles saved', 'ok');
      setStep(3);
    } catch (e) {
      setError(e);
    } finally {
      setProfilesBusy(false);
    }
  };
  const saveEmbedding = async () => {
    setEmbedBusy(true);
    setError(null);
    try {
      const def = embedDefault.provider && embedDefault.model ? { provider: embedDefault.provider, model: embedDefault.model, dim: embedDefault.dim ? Number(embedDefault.dim) : undefined } : null;
      await api('PUT', '/api/settings/embeddings-default', { default: def });
      toast('Embedding default saved', 'ok');
    } catch (e) {
      setError(e);
    } finally {
      setEmbedBusy(false);
    }
  };
  const saveImages = async () => {
    setImagesBusy(true);
    setError(null);
    try {
      const clean = (cfg: any) => (cfg?.provider ? { provider: cfg.provider, model: cfg.model || null, checkpoint: cfg.checkpoint || null } : null);
      const payload = { cover: clean(imageDefaults.cover), scene: clean(imageDefaults.scene), aspectScene: imageDefaults.aspectScene || '3:2' };
      await api('PUT', '/api/settings/image-defaults', payload);
      await api('PUT', '/api/settings/app', { auto_cover_enabled: autoCover });
      toast('Image settings saved', 'ok');
    } catch (e) {
      setError(e);
    } finally {
      setImagesBusy(false);
    }
  };

  const finish = async (skip = false) => {
    setFinishing(true);
    setError(null);
    try {
      await api('PUT', '/api/settings/app', { onboarding_complete: true });
      const newInfo = await api('GET', '/api/app/info');
      setInfo(newInfo);
      await refreshBooks();
      await qc.invalidateQueries();
      toast(skip ? 'You can configure providers anytime in Settings' : 'Setup complete — welcome to BookWriter', 'ok');
      // The shared books query is disabled until onboarding is marked complete, so fetch directly.
      try {
        const list = await api('GET', '/api/books');
        const first = list.books?.[0];
        if (first?.id) openTab(first.id, 'book');
        else navigate('/library');
      } catch {
        navigate('/library');
      }
    } catch (e) {
      setError(e);
    } finally {
      setFinishing(false);
    }
  };

  const startDemo = async () => {
    try {
      const res = await api('POST', '/api/demo/stream', { scenario: 'ok', delayMs: 90 });
      setDemoRunId(res.runId);
    } catch (e) {
      setError(e);
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const task of TEXT_TASKS) {
      const g = TASK_GROUPS[task as keyof typeof TASK_GROUPS];
      const arr = map.get(g) ?? [];
      arr.push(task);
      map.set(g, arr);
    }
    return [...map.entries()];
  }, []);

  return (
    <div className="onboard-wrap">
      <div className="onboard-card">
        <div className="onboard-head">
          <div className="row" style={{ gap: 10 }}>
            <span className="brand-mark">B</span>
            <div>
              <h1 style={{ fontSize: '1.55rem' }}>Welcome to BookWriter</h1>
              <div className="small" style={{ opacity: 0.85 }}>A private, local-first novel-writing studio. Everything stays on this computer.</div>
            </div>
          </div>
          <div className="onboard-steps">
            {STEPS.map((s, i) => (
              <button key={s} className={`onboard-step ${i === step ? 'active' : i < step ? 'done' : ''}`} style={{ border: 'none', cursor: 'pointer' }} onClick={() => setStep(i)}>
                {i + 1}. {s}
              </button>
            ))}
          </div>
        </div>
        <div className="onboard-body">
          {error ? <div style={{ marginBottom: 12 }}><ErrorBox error={error} /></div> : null}
          {step === 0 && (
            <div>
              <h2 style={{ marginBottom: 6 }}>Choose your library folder</h2>
              <p className="muted" style={{ marginTop: 0 }}>Your books, canon, generated images, exports and backups live in this folder. You can change it later in Settings.</p>
              <Field label="Library folder" hint="Default: Documents\\BookWriter">
                <input className="input mono" value={libraryPath} onChange={(e) => setLibraryPath(e.target.value)} />
              </Field>
              <div className="alert alert-info">BookWriter runs a local server bound to 127.0.0.1 and protects the API with a per-launch token. No accounts, no cloud sync, no telemetry.</div>
            </div>
          )}
          {step === 1 && (
            <div>
              <h2 style={{ marginBottom: 6 }}>Connect your providers</h2>
              <p className="muted" style={{ marginTop: 0 }}>Nothing is required right now — you can configure any provider later in Settings. {allowMock && 'In this development build you can also use deterministic mock providers.'}</p>
              <div className="card card-pad" style={{ marginBottom: 10 }}>
                <div className="row-between">
                  <div>
                    <strong>Ollama (local text & embeddings)</strong>
                    <div className="small muted">Default: http://127.0.0.1:11434</div>
                  </div>
                  <span className={`badge ${status?.ollama?.reachable ? 'badge-ok' : 'badge-neutral'}`}>{status?.ollama?.reachable ? `reachable · ${status.ollama.modelCount} models` : 'not reachable'}</span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input grow" value={urls.ollamaBaseUrl} onChange={(e) => setUrls({ ...urls, ollamaBaseUrl: e.target.value })} placeholder="http://127.0.0.1:11434" />
                  <button className="btn" disabled={statusBusy} onClick={() => void loadStatus()}>
                    {statusBusy ? 'Checking…' : 'Detect'}
                  </button>
                </div>
                {status?.ollama?.reachable && status.ollama.models?.length > 0 && <div className="tiny muted" style={{ marginTop: 6 }}>Models: {status.ollama.models.slice(0, 8).join(', ')}{status.ollama.models.length > 8 ? '…' : ''}</div>}
                {!status?.ollama?.reachable && <div className="hint">Start Ollama and pull a model (e.g. <span className="kbd">ollama pull llama3.1</span>), then Detect again.</div>}
              </div>
              <div className="card card-pad" style={{ marginBottom: 10 }}>
                <div className="row-between">
                  <div>
                    <strong>OpenRouter (text, embeddings, images)</strong>
                    <div className="small muted">API key is encrypted with Windows DPAPI and never sent to the browser.</div>
                  </div>
                  <span className={`badge ${status?.openrouter?.configured ? 'badge-ok' : 'badge-neutral'}`}>{status?.openrouter?.configured ? `configured • ••••${status.openrouter.last4}` : 'not configured'}</span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input grow" type="password" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="sk-or-…" autoComplete="off" />
                  <button className="btn btn-primary" disabled={keyBusy || !keyInput.trim()} onClick={() => void saveKey()}>{keyBusy ? 'Saving…' : 'Save key'}</button>
                  <button className="btn" disabled={keyBusy || (!keyInput.trim() && !status?.openrouter?.configured)} onClick={() => void testKey()}>Test</button>
                  {status?.openrouter?.configured && (
                    <button className="btn btn-danger" onClick={() => void removeKey()}>Remove</button>
                  )}
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input grow" value={urls.openrouterBaseUrl} onChange={(e) => setUrls({ ...urls, openrouterBaseUrl: e.target.value })} placeholder="https://openrouter.ai/api/v1" />
                  <button className="btn btn-sm" onClick={() => void loadCatalog()}>Load model catalogs</button>
                </div>
              </div>
              <div className="card card-pad">
                <div className="row-between">
                  <div>
                    <strong>ComfyUI (optional local images)</strong>
                    <div className="small muted">Default: http://127.0.0.1:8188</div>
                  </div>
                  <span className={`badge ${status?.comfyui?.reachable ? 'badge-ok' : 'badge-neutral'}`}>{status?.comfyui?.reachable ? `reachable${status.comfyui.checkpoints?.length ? ` · ${status.comfyui.checkpoints.length} checkpoints` : ''}` : 'not reachable'}</span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input grow" value={urls.comfyuiBaseUrl} onChange={(e) => setUrls({ ...urls, comfyuiBaseUrl: e.target.value })} placeholder="http://127.0.0.1:8188" />
                  <button className="btn" disabled={statusBusy} onClick={() => void loadStatus()}>Check</button>
                </div>
              </div>
              {allowMock && (
                <div className="alert alert-warn" style={{ marginTop: 12 }}>
                  <div className="row-between">
                    <span>Just exploring? Mock providers produce deterministic prose and placeholder art with no external calls.</span>
                    <button className="btn btn-sm btn-primary" onClick={() => void quickMock()}>Use mock providers</button>
                  </div>
                </div>
              )}
            </div>
          )}
          {step === 2 && (
            <div>
              <h2 style={{ marginBottom: 6 }}>Assign models to tasks</h2>
              <p className="muted" style={{ marginTop: 0 }}>Each task uses a model profile with an optional fallback. Unset tasks stay disabled until configured.</p>
              <div className="row" style={{ marginBottom: 10 }}>
                <button className="btn btn-sm" onClick={() => applyFirstModel('ollama')} disabled={!ollamaModels.length}>Use first Ollama model for all</button>
                <button className="btn btn-sm" onClick={() => applyFirstModel('openrouter')} disabled={!orTextModels.length}>Use first OpenRouter model for all</button>
                {allowMock && (
                  <button className="btn btn-sm" onClick={() => setProfiles(TEXT_TASKS.map((task) => ({ task, provider: 'mock', model: 'mock-text', fallbackProvider: null, fallbackModel: null, params: {} })))}>
                    Use mock for all
                  </button>
                )}
              </div>
              {grouped.map(([group, tasks]) => (
                <div key={group} style={{ marginBottom: 12 }}>
                  <div className="section-label" style={{ marginBottom: 4 }}>{GROUP_LABELS[group] ?? group}</div>
                  {tasks.map((task) => {
                    const p = getProfile(task);
                    const models = p.provider === 'ollama' ? ollamaModels : p.provider === 'openrouter' ? orTextModels : [];
                    const listId = `models-${task}`;
                    return (
                      <div key={task} className="row" style={{ marginBottom: 5, alignItems: 'center' }}>
                        <div style={{ width: 150, fontSize: 12.5, fontWeight: 550 }}>{task.replace(/_/g, ' ')}</div>
                        <select className="select select-sm" style={{ width: 150 }} value={p.provider} onChange={(e) => setProfile(task, { provider: e.target.value, model: '' })}>
                          <option value="">Not configured</option>
                          <option value="ollama">Ollama</option>
                          <option value="openrouter">OpenRouter</option>
                          {allowMock && <option value="mock">Mock</option>}
                        </select>
                        <input className="input input-sm grow" list={listId} placeholder={p.provider === 'mock' ? 'mock-text' : 'model id'} value={p.model} onChange={(e) => setProfile(task, { model: e.target.value })} />
                        <datalist id={listId}>{models.map((m) => <option key={m} value={m} />)}</datalist>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          {step === 3 && (
            <div>
              <h2 style={{ marginBottom: 6 }}>Embeddings & image generation</h2>
              <p className="muted" style={{ marginTop: 0 }}>Embeddings power hybrid retrieval; keyword search (FTS5) always works as a fallback. Images are optional.</p>
              <div className="card card-pad" style={{ marginBottom: 12 }}>
                <div className="section-label">Default embedding model</div>
                <div className="row" style={{ marginTop: 6 }}>
                  <select className="select" style={{ width: 160 }} value={embedDefault?.provider ?? ''} onChange={(e) => setEmbedDefault({ provider: e.target.value, model: '', dim: undefined })}>
                    <option value="">Not configured</option>
                    <option value="ollama">Ollama</option>
                    <option value="openrouter">OpenRouter</option>
                    {allowMock && <option value="mock">Mock</option>}
                  </select>
                  <input className="input grow" placeholder={embedDefault?.provider === 'mock' ? 'mock-embed-64' : 'embedding model id'} value={embedDefault?.model ?? ''} onChange={(e) => setEmbedDefault({ ...embedDefault, model: e.target.value })} />
                  <input className="input" style={{ width: 86 }} placeholder="dim" value={embedDefault?.dim ?? ''} onChange={(e) => setEmbedDefault({ ...embedDefault, dim: e.target.value ? Number(e.target.value) : undefined })} />
                  <button className="btn btn-primary" disabled={embedBusy} onClick={() => void saveEmbedding()}>{embedBusy ? 'Saving…' : 'Save'}</button>
                </div>
                {embedDefault?.provider === 'openrouter' && orEmbedModels.length > 0 && <div className="hint">Available: {orEmbedModels.slice(0, 6).join(', ')}</div>}
              </div>
              <div className="card card-pad">
                <div className="section-label">Image defaults</div>
                {(['cover', 'scene'] as const).map((kind) => (
                  <div key={kind} style={{ marginTop: 8 }}>
                    <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>{kind === 'cover' ? 'Book covers' : 'Scene inserts'}</div>
                    <div className="row">
                      <select
                        className="select select-sm"
                        style={{ width: 150 }}
                        value={imageDefaults[kind]?.provider ?? ''}
                        onChange={(e) => setImageDefaults({ ...imageDefaults, [kind]: { provider: e.target.value, model: '', checkpoint: '' } })}
                      >
                        <option value="">Not configured</option>
                        <option value="openrouter">OpenRouter</option>
                        <option value="comfyui">ComfyUI</option>
                        {allowMock && <option value="mock">Mock</option>}
                      </select>
                      {imageDefaults[kind]?.provider === 'comfyui' ? (
                        <select className="select select-sm grow" value={imageDefaults[kind]?.checkpoint ?? ''} onChange={(e) => setImageDefaults({ ...imageDefaults, [kind]: { ...imageDefaults[kind], checkpoint: e.target.value } })}>
                          <option value="">Select checkpoint…</option>
                          {(status?.comfyui?.checkpoints ?? []).map((c: string) => <option key={c} value={c}>{c}</option>)}
                        </select>
                      ) : imageDefaults[kind]?.provider === 'openrouter' ? (
                        <>
                          <input className="input input-sm grow" list="or-image-models" placeholder="OpenRouter image model" value={imageDefaults[kind]?.model ?? ''} onChange={(e) => setImageDefaults({ ...imageDefaults, [kind]: { ...imageDefaults[kind], model: e.target.value } })} />
                          <datalist id="or-image-models">{orImageModels.map((m: any) => <option key={m.id} value={m.id}>{m.priceHint ? `${m.label ?? m.id} · ${m.priceHint}` : m.label ?? m.id}</option>)}</datalist>
                        </>
                      ) : (
                        <input className="input input-sm grow" placeholder={imageDefaults[kind]?.provider === 'mock' ? 'mock-image' : 'model (optional)'} value={imageDefaults[kind]?.model ?? ''} onChange={(e) => setImageDefaults({ ...imageDefaults, [kind]: { ...imageDefaults[kind], model: e.target.value } })} disabled={!imageDefaults[kind]?.provider} />
                      )}
                    </div>
                  </div>
                ))}
                <div className="row" style={{ marginTop: 10 }}>
                  <label className="checkbox">
                    <input type="checkbox" checked={autoCover} onChange={(e) => setAutoCover(e.target.checked)} /> Generate a cover automatically once the book premise is chosen
                  </label>
                  <button className="btn btn-primary" disabled={imagesBusy} onClick={() => void saveImages()}>{imagesBusy ? 'Saving…' : 'Save image defaults'}</button>
                </div>
              </div>
            </div>
          )}
          {step === 4 && (
            <div>
              <h2 style={{ marginBottom: 6 }}>You're ready to write</h2>
              <p className="muted" style={{ marginTop: 0 }}>Everything is stored locally. AI output is always proposed first — nothing changes your story or canon until you accept it.</p>
              <div className="row" style={{ marginBottom: 12 }}>
                <span className={`badge ${status?.ollama?.reachable ? 'badge-ok' : 'badge-neutral'}`}>Ollama: {status?.ollama?.reachable ? 'ready' : 'off'}</span>
                <span className={`badge ${status?.openrouter?.configured ? 'badge-ok' : 'badge-neutral'}`}>OpenRouter: {status?.openrouter?.configured ? `••••${status.openrouter.last4}` : 'off'}</span>
                <span className={`badge ${status?.comfyui?.reachable ? 'badge-ok' : 'badge-neutral'}`}>ComfyUI: {status?.comfyui?.reachable ? 'ready' : 'off'}</span>
                <span className="badge badge-teal">{profiles.filter((p) => p.provider && p.model).length} task profiles</span>
                <span className="badge badge-teal">{embedDefault?.provider ? `${embedDefault.provider}/${embedDefault.model}` : 'no embeddings'}</span>
              </div>
              <div className="card card-pad" style={{ marginBottom: 12 }}>
                <div className="row-between">
                  <div>
                    <strong>Test streaming</strong>
                    <div className="small muted">Runs a short demo job to verify live SSE updates, progress, and cancellation.</div>
                  </div>
                  <div className="row">
                    <button className="btn btn-primary" disabled={demo.status === 'streaming' || demo.status === 'connecting'} onClick={() => void startDemo()}>Test streaming</button>
                    {(demo.status === 'streaming' || demo.status === 'connecting') && <button className="btn btn-danger" onClick={() => void demo.cancel()}>Stop</button>}
                  </div>
                </div>
                {demoRunId && (
                  <div className="stream-panel" style={{ marginTop: 10 }}>
                    <div className="row-between">
                      <strong className="small">{demo.phaseLabel}</strong>
                      <span className="tiny muted">{demo.status}</span>
                    </div>
                    {demo.progress && (
                      <div className="progress-track" style={{ marginTop: 6 }}>
                        <div className="progress-fill" style={{ width: `${Math.round((demo.progress.fraction ?? 0) * 100)}%` }} />
                      </div>
                    )}
                    <div className="stream-delta" style={{ maxHeight: 130, marginTop: 6, fontSize: 13 }}>{demo.deltas.text || (demo.status !== 'terminal' ? 'Waiting for tokens…' : '')}</div>
                    {demo.items.length > 0 && <div className="tiny muted" style={{ marginTop: 4 }}>{demo.items.length} items streamed</div>}
                    {demo.error && <div className="alert alert-error" style={{ marginTop: 6 }}>{demo.error.message}</div>}
                    {demo.terminal && !demo.error && <div className="alert alert-ok" style={{ marginTop: 6 }}>{demo.cancelled ? 'Cancelled successfully.' : 'Streaming works!'}</div>}
                  </div>
                )}
              </div>
              <div className="alert alert-info">You can rerun this setup anytime from Settings → Onboarding.</div>
            </div>
          )}
        </div>
        <div className="onboard-foot">
          <div className="row">
            {step > 0 ? <button className="btn" onClick={() => setStep(step - 1)}>Back</button> : null}
            {step === 0 && <button className="btn btn-ghost" onClick={() => setStep(1)}>Keep default</button>}
          </div>
          <div className="row">
            {step < 4 && <button className="btn btn-ghost" onClick={() => void finish(true)} disabled={finishing}>Skip setup</button>}
            {step === 0 && <button className="btn btn-primary" onClick={() => void saveLibrary()}>Continue</button>}
            {step === 1 && <button className="btn btn-primary" onClick={() => { setError(null); setStep(2); }}>Continue</button>}
            {step === 2 && <button className="btn btn-primary" onClick={() => void saveProfiles()} disabled={profilesBusy}>{profilesBusy ? 'Saving…' : 'Save & continue'}</button>}
            {step === 3 && <button className="btn btn-primary" onClick={() => setStep(4)}>Continue</button>}
            {step === 4 && <button className="btn btn-primary" onClick={() => void finish(false)} disabled={finishing}>{finishing ? 'Finishing…' : 'Enter BookWriter'}</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
