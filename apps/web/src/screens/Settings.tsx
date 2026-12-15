import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TEXT_TASKS, TASK_GROUPS } from '@bookwriter/shared';
import { api, errorMessage, formatBytes, formatDate, formatRelativeTime } from '../lib/api';
import { navigate, useApp } from '../lib/context';
import { RunProgress, usePersistentRun, useRunStream } from '../lib/run';
import { ConfirmDialog, ErrorBox, Field, Loading, Modal, StatusBadge, Tabs } from '../components/common';

const GROUPS: Record<string, string> = { planning: 'Planning', prose: 'Prose', memory: 'Memory', world: 'World building', images: 'Image briefs' };

function ProvidersTab({ settings, reloadSettings }: { settings: any; reloadSettings: () => Promise<void> }) {
  const { info, toast } = useApp();
  const qc = useQueryClient();
  const statusQuery = useQuery({ queryKey: ['provider-status'], queryFn: () => api('GET', '/api/providers/status') });
  const status = statusQuery.data;
  const [urls, setUrls] = useState({ ollamaBaseUrl: '', comfyuiBaseUrl: '', openrouterBaseUrl: '' });
  const [keyInput, setKeyInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [catalog, setCatalog] = useState<{ text: string[]; embedding: string[]; image: any[] } | null>(null);

  useEffect(() => {
    if (settings?.providerUrls) setUrls(settings.providerUrls);
  }, [settings?.providerUrls?.ollamaBaseUrl, settings?.providerUrls?.comfyuiBaseUrl, settings?.providerUrls?.openrouterBaseUrl]);

  const saveUrls = async () => {
    setBusy('urls');
    setError(null);
    try {
      await api('PUT', '/api/settings/provider-urls', urls);
      await statusQuery.refetch();
      toast('Provider URLs saved', 'ok');
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const refreshStatus = async () => {
    setBusy('status');
    try { await statusQuery.refetch(); } finally { setBusy(null); }
  };
  const saveKey = async () => {
    if (!keyInput.trim()) return;
    setBusy('key');
    setError(null);
    try {
      const res = await api('PUT', '/api/providers/openrouter/key', { key: keyInput.trim() });
      setKeyInput('');
      toast(`OpenRouter key saved (••••${res.last4})`, 'ok');
      await statusQuery.refetch();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const testKey = async () => {
    setBusy('test');
    setError(null);
    try {
      const res = await api('POST', '/api/providers/openrouter/test', keyInput.trim() ? { key: keyInput.trim() } : {});
      toast(res.valid ? `Key valid${res.label ? ` (${res.label})` : ''}` : 'Key invalid', res.valid ? 'ok' : 'error');
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const deleteKey = async () => {
    setBusy('delete');
    try {
      await api('DELETE', '/api/providers/openrouter/key');
      setCatalog(null);
      toast('OpenRouter key removed', 'ok');
      await statusQuery.refetch();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const fetchCatalog = async () => {
    setBusy('catalog');
    setError(null);
    try {
      const [text, emb, img] = await Promise.all([
        api('GET', '/api/providers/openrouter/models?kind=text'),
        api('GET', '/api/providers/openrouter/models?kind=embedding'),
        api('GET', '/api/providers/openrouter/models?kind=image'),
      ]);
      setCatalog({ text: (text.models ?? []).map((m: any) => m.id), embedding: (emb.models ?? []).map((m: any) => m.id), image: img.models ?? [] });
      toast('OpenRouter catalogs refreshed', 'ok');
    } catch (e) { setError(e); } finally { setBusy(null); }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      {error ? <ErrorBox error={error} /> : null}
      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div><h2>Provider endpoints</h2><div className="small muted">Stored in the non-secret app config file. All requests stay on this machine or go to the configured provider.</div></div>
          <button className="btn btn-sm" onClick={() => void refreshStatus()} disabled={busy === 'status'}>{busy === 'status' ? 'Checking…' : 'Refresh status'}</button>
        </div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div className="grow"><Field label="Ollama base URL"><input className="input" value={urls.ollamaBaseUrl} onChange={(e) => setUrls({ ...urls, ollamaBaseUrl: e.target.value })} /></Field></div>
          <div className="grow"><Field label="OpenRouter base URL"><input className="input" value={urls.openrouterBaseUrl} onChange={(e) => setUrls({ ...urls, openrouterBaseUrl: e.target.value })} /></Field></div>
          <div className="grow"><Field label="ComfyUI base URL"><input className="input" value={urls.comfyuiBaseUrl} onChange={(e) => setUrls({ ...urls, comfyuiBaseUrl: e.target.value })} /></Field></div>
          <button className="btn btn-primary" style={{ marginBottom: 11 }} disabled={busy === 'urls'} onClick={() => void saveUrls()}>Save URLs</button>
        </div>
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div><h2>Ollama (local text + embeddings)</h2><div className="small muted">{status?.ollama?.baseUrl}</div></div>
          <span className={`badge ${status?.ollama?.reachable ? 'badge-ok' : 'badge-danger'}`}>{status?.ollama?.reachable ? `running · ${status.ollama.modelCount} model(s)` : 'not reachable'}</span>
        </div>
        {status?.ollama?.reachable ? (
          <div className="row" style={{ gap: 5 }}>{(status.ollama.models ?? []).map((m: string) => <span key={m} className="chip">{m}</span>)}</div>
        ) : (
          <div className="alert alert-info">Ollama isn't reachable at {status?.ollama?.baseUrl || urls.ollamaBaseUrl}. Start Ollama, pull a model (e.g. <span className="kbd">ollama pull llama3.1</span>), then refresh.</div>
        )}
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div><h2>OpenRouter (text, embeddings, images)</h2><div className="small muted">The API key is encrypted with Windows DPAPI and never returned to this page.</div></div>
          <span className={`badge ${status?.openrouter?.configured ? 'badge-ok' : 'badge-neutral'}`}>{status?.openrouter?.configured ? `configured • ••••${status.openrouter.last4}` : 'not configured'}</span>
        </div>
        <div className="row" style={{ marginBottom: 8 }}>
          <input className="input grow" type="password" placeholder="Paste new OpenRouter key (sk-or-…)" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} autoComplete="off" />
          <button className="btn btn-primary" disabled={busy === 'key' || !keyInput.trim()} onClick={() => void saveKey()}>Save key</button>
          <button className="btn" disabled={busy === 'test' || (!keyInput.trim() && !status?.openrouter?.configured)} onClick={() => void testKey()}>Test key</button>
          {status?.openrouter?.configured && <button className="btn btn-danger" disabled={busy === 'delete'} onClick={() => void deleteKey()}>Remove key</button>}
        </div>
        <div className="row">
          <button className="btn btn-sm" disabled={busy === 'catalog'} onClick={() => void fetchCatalog()}>{busy === 'catalog' ? 'Fetching…' : 'Refresh model catalogs'}</button>
          {catalog && <span className="small muted">{catalog.text.length} text · {catalog.embedding.length} embedding · {catalog.image.length} image models</span>}
        </div>
        {catalog && (
          <div className="small muted" style={{ marginTop: 6 }}>
            <div>Text sample: {catalog.text.slice(0, 6).join(', ') || '—'}</div>
            <div>Embedding: {catalog.embedding.slice(0, 6).join(', ') || '—'}</div>
            <div>Image: {catalog.image.slice(0, 4).map((m: any) => `${m.id}${m.priceHint ? ` (${m.priceHint})` : ''}`).join(', ') || '—'}</div>
          </div>
        )}
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div><h2>ComfyUI (optional local images)</h2><div className="small muted">{status?.comfyui?.baseUrl}</div></div>
          <span className={`badge ${status?.comfyui?.reachable ? 'badge-ok' : 'badge-neutral'}`}>{status?.comfyui?.reachable ? 'reachable' : 'not reachable'}</span>
        </div>
        {status?.comfyui?.reachable ? (
          <>
            {status.comfyui.device && <div className="small">Device: {status.comfyui.device}</div>}
            <div className="small muted" style={{ marginTop: 4 }}>Checkpoints: {(status.comfyui.checkpoints ?? []).join(', ') || 'none found'}</div>
            <div className="tiny muted" style={{ marginTop: 3 }}>Bundled workflows: cover and scene (SDXL API-format templates with placeholder bindings). To override, place v1.json and bindings.json under your library's assets/workflows/cover or assets/workflows/scene folder.</div>
          </>
        ) : (
          <div className="alert alert-info">Start ComfyUI at the configured URL to discover checkpoints and enable local image generation.</div>
        )}
      </div>
      {info.allowMock && <div className="alert alert-warn">This is a development/test build: the <strong>mock</strong> provider is selectable for all tasks, embeddings and images. It makes no external calls.</div>}
    </div>
  );
}

function ModelsTab({ info }: { info: any }) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const profilesQuery = useQuery({ queryKey: ['model-profiles'], queryFn: () => api('GET', '/api/settings/model-profiles') });
  const statusQuery = useQuery({ queryKey: ['provider-status'], queryFn: () => api('GET', '/api/providers/status') });
  const [profiles, setProfiles] = useState<any[]>([]);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [orModels, setOrModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (profilesQuery.data?.profiles) setProfiles(profilesQuery.data.profiles);
  }, [profilesQuery.data]);
  useEffect(() => {
    if (statusQuery.data?.ollama?.models?.length) setOllamaModels(statusQuery.data.ollama.models);
  }, [statusQuery.data?.ollama?.models?.join(',')]);

  const loadCatalog = async () => {
    try {
      const ol = await api('GET', '/api/providers/ollama/models').catch(() => null);
      if (ol?.models) setOllamaModels(ol.models.map((m: any) => m.id));
      if (statusQuery.data?.openrouter?.configured) {
        const or = await api('GET', '/api/providers/openrouter/models?kind=text');
        setOrModels((or.models ?? []).map((m: any) => m.id));
      }
      toast('Catalogs loaded', 'ok');
    } catch (e) { setError(e); }
  };
  const get = (task: string) => profiles.find((p) => p.task === task) ?? { task, provider: '', model: '', fallbackProvider: null, fallbackModel: null, params: {}, contextWindowOverride: null };
  const set = (task: string, patch: any) => {
    setProfiles((prev) => {
      const existing = prev.find((p) => p.task === task);
      if (existing) return prev.map((p) => (p.task === task ? { ...p, ...patch } : p));
      return [...prev, { task, provider: '', model: '', fallbackProvider: null, fallbackModel: null, params: {}, contextWindowOverride: null, ...patch }];
    });
  };
  const remove = (task: string) => setProfiles((prev) => prev.filter((p) => p.task !== task));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const valid = profiles
        .filter((p) => p.provider && p.model)
        .map((p) => ({ ...p, fallbackProvider: p.fallbackProvider || null, fallbackModel: p.fallbackProvider && p.fallbackModel ? p.fallbackModel : null, contextWindowOverride: p.contextWindowOverride ? Number(p.contextWindowOverride) : null }));
      const res = await api('PUT', '/api/settings/model-profiles', { profiles: valid });
      setProfiles(res.profiles);
      toast('Model profiles saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['model-profiles'] });
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const task of TEXT_TASKS) {
      const g = TASK_GROUPS[task as keyof typeof TASK_GROUPS];
      map.set(g, [...(map.get(g) ?? []), task]);
    }
    return [...map.entries()];
  }, []);

  if (profilesQuery.isLoading) return <Loading />;
  return (
    <div>
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="row" style={{ marginBottom: 10 }}>
        <button className="btn btn-sm" onClick={() => void loadCatalog()}>Load available models</button>
        {info.allowMock && <button className="btn btn-sm" onClick={() => setProfiles(TEXT_TASKS.map((task) => ({ task, provider: 'mock', model: 'mock-text', fallbackProvider: null, fallbackModel: null, params: {}, contextWindowOverride: null })))}>Use mock for all tasks</button>}
        <span className="small muted">A missing profile disables that task with a Settings hint.</span>
      </div>
      {grouped.map(([group, tasks]) => (
        <div key={group} className="card card-pad" style={{ marginBottom: 10 }}>
          <div className="section-label" style={{ marginBottom: 6 }}>{GROUPS[group] ?? group}</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead><tr><th>Task</th><th>Primary</th><th>Model</th><th>Fallback</th><th>Fallback model</th><th>Context override</th><th /></tr></thead>
              <tbody>
                {tasks.map((task) => {
                  const p = get(task);
                  const listId = `settings-models-${task}`;
                  return (
                    <tr key={task}>
                      <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{task.replace(/_/g, ' ')}</td>
                      <td>
                        <select className="select select-sm" value={p.provider} onChange={(e) => set(task, { provider: e.target.value, model: '' })}>
                          <option value="">Not configured</option>
                          <option value="ollama">Ollama</option>
                          <option value="openrouter">OpenRouter</option>
                          {info.allowMock && <option value="mock">Mock</option>}
                        </select>
                      </td>
                      <td>
                        <input className="input input-sm" list={listId} placeholder={p.provider === 'mock' ? 'mock-text' : 'model id'} value={p.model ?? ''} onChange={(e) => set(task, { model: e.target.value })} style={{ minWidth: 150 }} />
                        <datalist id={listId}>{(p.provider === 'ollama' ? ollamaModels : p.provider === 'openrouter' ? orModels : []).map((m) => <option key={m} value={m} />)}</datalist>
                      </td>
                      <td>
                        <select className="select select-sm" value={p.fallbackProvider ?? ''} onChange={(e) => set(task, { fallbackProvider: e.target.value || null, fallbackModel: null })}>
                          <option value="">None</option>
                          <option value="ollama">Ollama</option>
                          <option value="openrouter">OpenRouter</option>
                          {info.allowMock && <option value="mock">Mock</option>}
                        </select>
                      </td>
                      <td><input className="input input-sm" placeholder="fallback model" value={p.fallbackModel ?? ''} onChange={(e) => set(task, { fallbackModel: e.target.value })} style={{ minWidth: 130 }} /></td>
                      <td><input className="input input-sm" type="number" min={512} placeholder="auto" value={p.contextWindowOverride ?? ''} onChange={(e) => set(task, { contextWindowOverride: e.target.value ? Number(e.target.value) : null })} style={{ width: 82 }} /></td>
                      <td><button className="btn btn-ghost btn-xs" onClick={() => remove(task)} title="Clear profile">✕</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <button className="btn btn-primary" onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Save model profiles'}</button>
    </div>
  );
}

function EmbeddingsImagesTab({ info }: { info: any }) {
  const { toast, activeBook, refreshBooks } = useApp();
  const qc = useQueryClient();
  const embedQuery = useQuery({ queryKey: ['embedding-default'], queryFn: () => api('GET', '/api/settings/embeddings-default') });
  const imageDefaultsQuery = useQuery({ queryKey: ['image-defaults'], queryFn: () => api('GET', '/api/settings/image-defaults') });
  const appSettingsQuery = useQuery({ queryKey: ['settings-app'], queryFn: () => api('GET', '/api/settings/app') });
  const statusQuery = useQuery({ queryKey: ['provider-status'], queryFn: () => api('GET', '/api/providers/status') });
  const bookEmbedQuery = useQuery({ queryKey: ['book-embedding', activeBook?.id], queryFn: () => api('GET', `/api/books/${activeBook.id}/embedding-settings`), enabled: !!activeBook });
  const [embed, setEmbed] = useState<any>({ provider: '', model: '', dim: '' });
  const [images, setImages] = useState<any>({ cover: { provider: '', model: '', checkpoint: '', workflow: '', fallback: { provider: '', model: '', checkpoint: '' } }, scene: { provider: '', model: '', checkpoint: '', workflow: '', fallback: { provider: '', model: '', checkpoint: '' } }, aspectScene: '3:2', resolution: '' });
  const [autoCover, setAutoCover] = useState(true);
  const [autoMemory, setAutoMemory] = useState(true);
  const [bookPin, setBookPin] = useState({ provider: '', model: '', dim: '' });
  const [catalog, setCatalog] = useState<{ embedding: string[]; image: any[] } | null>(null);
  const [runId, setRunId] = usePersistentRun(`settings-embed-${activeBook?.id ?? 'none'}`);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [pinNotice, setPinNotice] = useState<string | null>(null);
  const embedRun = useRunStream(runId, {
    onTerminal: (st) => {
      if (st.terminal && !st.error) { toast('Re-embedding finished', 'ok'); void qc.invalidateQueries({ queryKey: ['book-embedding', activeBook?.id] }); void qc.invalidateQueries({ queryKey: ['embedding-status'] }); }
      if (st.terminal && st.error) toast(st.error.message || 'Re-embedding failed', 'error');
    },
  });

  useEffect(() => {
    const d = embedQuery.data?.default;
    if (d) setEmbed({ provider: d.provider ?? '', model: d.model ?? '', dim: d.dim ?? '' });
    else if (embedQuery.data) setEmbed({ provider: '', model: '', dim: '' });
  }, [embedQuery.data]);
  useEffect(() => {
    const d = imageDefaultsQuery.data?.defaults;
    if (d) {
      const clean = (c: any) => ({ provider: c?.provider ?? '', model: c?.model ?? '', checkpoint: c?.checkpoint ?? '', workflow: c?.workflow ?? '', fallback: { provider: c?.fallback?.provider ?? '', model: c?.fallback?.model ?? '', checkpoint: c?.fallback?.checkpoint ?? '' } });
      setImages({ cover: clean(d.cover), scene: clean(d.scene), aspectScene: d.aspectScene ?? '3:2', resolution: d.resolution ?? '' });
    }
  }, [imageDefaultsQuery.data]);
  useEffect(() => {
    if (appSettingsQuery.data) {
      setAutoCover(appSettingsQuery.data.auto_cover_enabled !== false);
      setAutoMemory(appSettingsQuery.data.auto_memory_after_draft_accept !== false);
    }
  }, [appSettingsQuery.data]);
  useEffect(() => {
    const b = bookEmbedQuery.data;
    if (b) {
      setBookPin({ provider: b.settings?.provider ?? '', model: b.settings?.model ?? '', dim: b.settings?.dim ? String(b.settings.dim) : '' });
    }
  }, [bookEmbedQuery.data]);

  const loadCatalog = async () => {
    try {
      if (!statusQuery.data?.openrouter?.configured) { toast('Configure an OpenRouter key first', 'info'); return; }
      const [emb, img] = await Promise.all([api('GET', '/api/providers/openrouter/models?kind=embedding'), api('GET', '/api/providers/openrouter/models?kind=image')]);
      setCatalog({ embedding: (emb.models ?? []).map((m: any) => m.id), image: img.models ?? [] });
      toast('Embedding and image catalogs loaded', 'ok');
    } catch (e) { setError(e); }
  };
  const saveEmbed = async () => {
    setBusy('embed'); setError(null);
    try {
      const def = embed.provider && embed.model ? { provider: embed.provider, model: embed.model, dim: embed.dim ? Number(embed.dim) : undefined } : null;
      await api('PUT', '/api/settings/embeddings-default', { default: def });
      toast('Default embedding model saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['embedding-default'] });
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const saveImageSettings = async () => {
    setBusy('images'); setError(null);
    try {
      const clean = (c: any) => {
        if (!c.provider) return null;
        const out: any = { provider: c.provider, model: c.model || null };
        if (c.provider === 'comfyui') { out.checkpoint = c.checkpoint || null; out.workflow = c.workflow || null; }
        if (c.fallback?.provider) out.fallback = { provider: c.fallback.provider, model: c.fallback.model || null, ...(c.fallback.provider === 'comfyui' ? { checkpoint: c.fallback.checkpoint || null } : {}) };
        return out;
      };
      await api('PUT', '/api/settings/image-defaults', { cover: clean(images.cover), scene: clean(images.scene), aspectScene: images.aspectScene, resolution: images.resolution || undefined });
      await api('PUT', '/api/settings/app', { auto_cover_enabled: autoCover, auto_memory_after_draft_accept: autoMemory });
      toast('Image settings saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['image-defaults'] });
      void qc.invalidateQueries({ queryKey: ['settings-app'] });
      void qc.invalidateQueries({ queryKey: ['provider-status'] });
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const saveBookPin = async () => {
    if (!activeBook) return;
    setBusy('pin'); setError(null); setPinNotice(null);
    try {
      const res = await api('PUT', `/api/books/${activeBook.id}/embedding-settings`, { provider: bookPin.provider, model: bookPin.model, dim: bookPin.dim ? Number(bookPin.dim) : undefined });
      setPinNotice(res.reembedRequired ? 'Embedding model changed. Existing vectors for the old model are ignored until you re-embed this book.' : 'Book embedding settings saved.');
      toast('Book embedding settings saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['book-embedding', activeBook.id] });
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const reembed = async () => {
    if (!activeBook) return;
    setBusy('reembed');
    try {
      const res = await api('POST', `/api/books/${activeBook.id}/embeddings/reembed`);
      setRunId(res.runId);
      toast('Re-embedding job started', 'ok');
    } catch (e) { setError(e); } finally { setBusy(null); }
  };

  const renderImageConfig = (kind: 'cover' | 'scene') => {
    const c = images[kind];
    const setC = (patch: any) => setImages((prev: any) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }));
    return (
      <div className="panel-soft" style={{ marginBottom: 10 }}>
        <div className="small" style={{ fontWeight: 650, marginBottom: 6 }}>{kind === 'cover' ? 'Book covers (2:3)' : 'Scene inserts'}</div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div style={{ width: 150 }}><label className="label">Provider</label><select className="select select-sm" value={c.provider} onChange={(e) => setC({ provider: e.target.value, model: '', checkpoint: '' })}><option value="">Not configured</option><option value="openrouter">OpenRouter</option><option value="comfyui">ComfyUI</option>{info.allowMock && <option value="mock">Mock</option>}</select></div>
          {c.provider === 'comfyui' ? (
            <>
              <div className="grow"><label className="label">Checkpoint</label><select className="select select-sm" value={c.checkpoint} onChange={(e) => setC({ checkpoint: e.target.value })}><option value="">Select checkpoint…</option>{(statusQuery.data?.comfyui?.checkpoints ?? []).map((ck: string) => <option key={ck} value={ck}>{ck}</option>)}</select></div>
              <div style={{ width: 110 }}><label className="label">Workflow</label><select className="select select-sm" value={c.workflow || 'v1'} onChange={(e) => setC({ workflow: e.target.value })}><option value="v1">v1 (bundled)</option></select></div>
            </>
          ) : (
            <div className="grow"><label className="label">Model</label><input className="input input-sm" list={`img-models-${kind}`} value={c.model} onChange={(e) => setC({ model: e.target.value })} placeholder={c.provider === 'mock' ? 'mock-image' : c.provider === 'openrouter' ? 'OpenRouter image model id' : '—'} disabled={!c.provider} /><datalist id={`img-models-${kind}`}>{(catalog?.image ?? []).map((m: any) => <option key={m.id} value={m.id}>{m.label || m.id}{m.priceHint ? ` · ${m.priceHint}` : ''}</option>)}</datalist></div>
          )}
          <div style={{ width: 100 }}><label className="label">Fallback</label><select className="select select-sm" value={c.fallback?.provider ?? ''} onChange={(e) => setC({ fallback: { provider: e.target.value, model: '', checkpoint: '' } })}><option value="">None</option><option value="openrouter">OpenRouter</option><option value="comfyui">ComfyUI</option>{info.allowMock && <option value="mock">Mock</option>}</select></div>
          {c.fallback?.provider === 'comfyui' ? (
            <div className="grow"><label className="label">Fallback checkpoint</label><select className="select select-sm" value={c.fallback?.checkpoint ?? ''} onChange={(e) => setC({ fallback: { ...c.fallback, checkpoint: e.target.value } })}><option value="">Select…</option>{(statusQuery.data?.comfyui?.checkpoints ?? []).map((ck: string) => <option key={ck} value={ck}>{ck}</option>)}</select></div>
          ) : c.fallback?.provider ? (
            <div className="grow"><label className="label">Fallback model</label><input className="input input-sm" value={c.fallback?.model ?? ''} onChange={(e) => setC({ fallback: { ...c.fallback, model: e.target.value } })} placeholder={c.fallback.provider === 'mock' ? 'mock-image' : 'model id'} /></div>
          ) : null}
        </div>
      </div>
    );
  };

  const bookStatus = bookEmbedQuery.data?.status;
  return (
    <div className="col" style={{ gap: 14 }}>
      {error ? <ErrorBox error={error} /> : null}
      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div><h2>Default embedding model</h2><div className="small muted">Used for new books and as a fallback when a book has no pinned model. Keyword search works even without embeddings.</div></div>
          <button className="btn btn-sm" onClick={() => void loadCatalog()}>Load provider catalogs</button>
        </div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div style={{ width: 150 }}><label className="label">Provider</label><select className="select" value={embed.provider} onChange={(e) => setEmbed({ provider: e.target.value, model: '', dim: '' })}><option value="">Not configured</option><option value="ollama">Ollama</option><option value="openrouter">OpenRouter</option>{info.allowMock && <option value="mock">Mock</option>}</select></div>
          <div className="grow"><label className="label">Model</label><input className="input" list="embedding-model-list" value={embed.model} onChange={(e) => setEmbed({ ...embed, model: e.target.value })} placeholder={embed.provider === 'mock' ? 'mock-embed-64' : 'embedding model id'} /><datalist id="embedding-model-list">{(catalog?.embedding ?? []).map((m) => <option key={m} value={m} />)}</datalist></div>
          <div style={{ width: 90 }}><label className="label">Dimensions</label><input className="input" type="number" value={embed.dim} onChange={(e) => setEmbed({ ...embed, dim: e.target.value })} placeholder="auto" /></div>
          <button className="btn btn-primary" disabled={busy === 'embed'} onClick={() => void saveEmbed()}>Save</button>
        </div>
      </div>

      {activeBook && (
        <div className="card card-pad">
          <h2 style={{ marginBottom: 4 }}>This book: {activeBook.title}</h2>
          <div className="small muted" style={{ marginBottom: 8 }}>Each book pins its embedding model on first embed. Changing it requires an explicit re-embed; old vectors are ignored until rebuilt.</div>
          {bookEmbedQuery.isLoading ? <Loading label="Loading book embedding settings…" /> : (
            <>
              <div className="row" style={{ alignItems: 'flex-end', marginBottom: 8 }}>
                <div style={{ width: 140 }}><label className="label">Provider</label><select className="select" value={bookPin.provider || bookStatus?.settings?.provider || ''} onChange={(e) => setBookPin({ ...bookPin, provider: e.target.value, model: '' })}><option value="">Not configured</option><option value="ollama">Ollama</option><option value="openrouter">OpenRouter</option>{info.allowMock && <option value="mock">Mock</option>}</select></div>
                <div className="grow"><label className="label">Model</label><input className="input" value={bookPin.model || bookStatus?.settings?.model || ''} onChange={(e) => setBookPin({ ...bookPin, model: e.target.value })} placeholder="embedding model id" /></div>
                <div style={{ width: 90 }}><label className="label">Dim</label><input className="input" type="number" value={bookPin.dim || (bookStatus?.settings?.dim || '')} onChange={(e) => setBookPin({ ...bookPin, dim: e.target.value })} placeholder="auto" /></div>
                <button className="btn" disabled={busy === 'pin' || !(bookPin.provider || bookStatus?.settings?.provider) || !(bookPin.model || bookStatus?.settings?.model)} onClick={() => void saveBookPin()}>Pin / save model</button>
                <button className="btn btn-teal" disabled={busy === 'reembed'} onClick={() => void reembed()}>{busy === 'reembed' ? 'Starting…' : 'Re-embed now'}</button>
              </div>
              {pinNotice && <div className="alert alert-warn" style={{ marginBottom: 8 }}>{pinNotice}</div>}
              {bookStatus && (
                <div className="row" style={{ gap: 8 }}>
                  {bookStatus.configured ? (
                    <>
                      <span className="badge badge-teal">{bookStatus.settings?.provider} / {bookStatus.settings?.model}{bookStatus.settings?.pinned ? ' (pinned)' : ' (default)'}</span>
                      <span className={`badge ${bookStatus.complete ? 'badge-ok' : 'badge-gold'}`}>chunks {bookStatus.chunks.embedded}/{bookStatus.chunks.total}</span>
                      <span className={`badge ${bookStatus.complete ? 'badge-ok' : 'badge-gold'}`}>owners {bookStatus.owners.embedded}/{bookStatus.owners.total}</span>
                      {bookStatus.inFlightJobs > 0 && <span className="badge badge-accent">{bookStatus.inFlightJobs} embedding job(s) running</span>}
                    </>
                  ) : <span className="badge badge-neutral">Embeddings not configured for this book</span>}
                </div>
              )}
              {runId && <RunProgress runId={runId} compact />}
            </>
          )}
        </div>
      )}

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div><h2>Image defaults &amp; automation</h2><div className="small muted">Cover and scene providers are selected per use case with an optional explicit fallback. Paid image calls are never auto-retried.</div></div>
        </div>
        {renderImageConfig('cover')}
        {renderImageConfig('scene')}
        <div className="row" style={{ alignItems: 'flex-end', marginBottom: 10 }}>
          <div style={{ width: 170 }}><label className="label">Default scene aspect</label><select className="select" value={images.aspectScene} onChange={(e) => setImages({ ...images, aspectScene: e.target.value })}><option value="3:2">3:2 landscape</option><option value="16:9">16:9 widescreen</option><option value="1:1">1:1 square</option></select></div>
          <div style={{ width: 160 }}><label className="label">Resolution hint</label><input className="input" value={images.resolution} onChange={(e) => setImages({ ...images, resolution: e.target.value })} placeholder="provider default" /></div>
          <label className="checkbox" style={{ marginBottom: 8 }}><input type="checkbox" checked={autoCover} onChange={(e) => setAutoCover(e.target.checked)} /> Auto-generate cover once premise is chosen</label>
          <label className="checkbox" style={{ marginBottom: 8 }}><input type="checkbox" checked={autoMemory} onChange={(e) => setAutoMemory(e.target.checked)} /> Auto memory pass after accepting a draft</label>
        </div>
        <div className="row">
          <button className="btn btn-primary" disabled={busy === 'images'} onClick={() => void saveImageSettings()}>{busy === 'images' ? 'Saving…' : 'Save image & automation settings'}</button>
          {catalog?.image?.length ? <span className="tiny muted">Image catalog: {catalog.image.slice(0, 2).map((m: any) => `${m.id}${m.priceHint ? ` (${m.priceHint})` : ''}`).join(' · ')}</span> : null}
        </div>
      </div>
    </div>
  );
}

function LibraryTab({ info, settings, reloadSettings }: { info: any; settings: any; reloadSettings: () => Promise<void> }) {
  const { toast, activeBook } = useApp();
  const qc = useQueryClient();
  const backupsQuery = useQuery({ queryKey: ['backups'], queryFn: () => api('GET', '/api/maintenance/backups') });
  const diagQuery = useQuery({ queryKey: ['diagnostics'], queryFn: () => api('GET', '/api/maintenance/diagnostics') });
  const [libraryPath, setLibraryPath] = useState(info.libraryPath || '');
  const [restoreTarget, setRestoreTarget] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [runId, setRunId] = usePersistentRun('settings-maintenance');
  const [showLogs, setShowLogs] = useState(false);
  const logsQuery = useQuery({ queryKey: ['logs-tail'], queryFn: () => api('GET', '/api/logs/tail?lines=120'), enabled: showLogs });
  const run = useRunStream(runId, { onTerminal: (st) => { if (st.terminal) { if (!st.error) { toast('Maintenance job completed', 'ok'); void backupsQuery.refetch(); void diagQuery.refetch(); void qc.invalidateQueries(); } else toast(st.error.message || 'Maintenance job failed', 'error'); } } });

  const switchLibrary = async () => {
    if (!libraryPath.trim() || libraryPath.trim() === info.libraryPath) return;
    setBusy('lib'); setError(null);
    try {
      await api('POST', '/api/library', { path: libraryPath.trim() });
      await reloadSettings();
      await qc.invalidateQueries();
      toast('Library folder switched', 'ok');
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const createBackup = async () => {
    setBusy('backup');
    try {
      const res = await api('POST', '/api/maintenance/backup');
      toast(`Backup created: ${res.backup.name}`, 'ok');
      void backupsQuery.refetch();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const restore = async () => {
    if (!restoreTarget) return;
    setBusy('restore'); setError(null);
    try {
      const res = await api('POST', '/api/maintenance/restore', { backupName: restoreTarget.name });
      setRestoreTarget(null);
      await qc.invalidateQueries();
      toast(`Restored ${res.restored} (safety copy: ${res.safetyBackup})`, 'ok');
      void backupsQuery.refetch();
      void diagQuery.refetch();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const startRebuild = async (bookId: string | null) => {
    setError(null);
    try {
      const res = await api('POST', '/api/maintenance/rebuild-derived', { bookId });
      setRunId(res.runId);
      toast('Rebuild derived data job started', 'ok');
    } catch (e) { setError(e); }
  };
  const startPrune = async () => {
    try {
      const res = await api('POST', '/api/maintenance/prune');
      setRunId(res.runId);
      toast('Prune job started', 'ok');
    } catch (e) { setError(e); }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      {error ? <ErrorBox error={error} /> : null}
      <div className="card card-pad">
        <h2 style={{ marginBottom: 6 }}>Library folder</h2>
        <div className="small muted" style={{ marginBottom: 8 }}>Contains library.db, assets/, exports/, backups/ and logs/. Switching opens (or creates) another library and leaves this one untouched on disk.</div>
        <div className="row">
          <input className="input grow mono" value={libraryPath} onChange={(e) => setLibraryPath(e.target.value)} />
          <button className="btn btn-primary" disabled={busy === 'lib' || libraryPath.trim() === info.libraryPath} onClick={() => void switchLibrary()}>Switch library</button>
        </div>
        <div className="tiny muted" style={{ marginTop: 6 }}>Exports: {info.exportsDir} · Logs: {info.logsDir}</div>
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div><h2>Backups</h2><div className="small muted">Daily backup on startup (kept 7 days), before migrations, before restores, and on demand. Restore is disabled while jobs are active.</div></div>
          <button className="btn btn-primary btn-sm" disabled={busy === 'backup'} onClick={() => void createBackup()}>{busy === 'backup' ? 'Backing up…' : 'Create backup now'}</button>
        </div>
        {(backupsQuery.data?.backups ?? []).length === 0 ? <div className="small muted">No backups yet.</div> : (
          <table className="table">
            <thead><tr><th>Name</th><th>Size</th><th>Created</th><th /></tr></thead>
            <tbody>
              {(backupsQuery.data?.backups ?? []).map((b: any) => (
                <tr key={b.name}>
                  <td className="mono">{b.name}</td>
                  <td>{formatBytes(b.sizeBytes)}</td>
                  <td>{formatDate(b.modifiedAt)} <span className="muted">({formatRelativeTime(b.modifiedAt)})</span></td>
                  <td style={{ textAlign: 'right' }}><button className="btn btn-xs" onClick={() => setRestoreTarget(b)}>Restore…</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div><h2>Diagnostics &amp; maintenance</h2><div className="small muted">Derived caches (chunks, FTS indexes, recaps, embeddings) are rebuildable from canon and revisions at any time.</div></div>
          <button className="btn btn-sm" onClick={() => void diagQuery.refetch()}>Run diagnostics</button>
        </div>
        {diagQuery.data && (
          <div className="row" style={{ gap: 6, marginBottom: 8 }}>
            <span className={`badge ${diagQuery.data.integrity === 'ok' ? 'badge-ok' : 'badge-danger'}`}>integrity: {diagQuery.data.integrity}</span>
            <span className={`badge ${diagQuery.data.foreignKeyViolations === 0 ? 'badge-ok' : 'badge-danger'}`}>FK violations: {diagQuery.data.foreignKeyViolations}</span>
            <span className="badge badge-neutral">migrations: {diagQuery.data.schemaMigrations?.map((m: any) => m.version).join(', ')}</span>
          </div>
        )}
        <div className="row">
          <button className="btn btn-sm btn-teal" onClick={() => void startRebuild(activeBook?.id ?? null)}>Rebuild derived data {activeBook ? `(current book)` : '(all books)'}</button>
          {activeBook && <button className="btn btn-sm" onClick={() => void startRebuild(null)}>Rebuild for all books</button>}
          <button className="btn btn-sm" onClick={() => void startPrune()}>Prune old run events &amp; temp files</button>
          <button className="btn btn-sm" onClick={() => setShowLogs((v) => !v)}>{showLogs ? 'Hide logs' : 'View recent logs'}</button>
        </div>
        {runId && <RunProgress runId={runId} compact />}
        {showLogs && (
          <div style={{ marginTop: 8 }}>
            <div className="row-between"><span className="section-label">Recent redacted log lines</span><button className="btn btn-ghost btn-xs" onClick={() => void logsQuery.refetch()}>Refresh</button></div>
            <pre className="mono panel-soft" style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{logsQuery.isLoading ? 'Loading…' : (logsQuery.data?.lines ?? []).join('\n') || 'No logs yet.'}</pre>
          </div>
        )}
      </div>

      {restoreTarget && (
        <ConfirmDialog
          title={`Restore backup ${restoreTarget.name}?`}
          message="The current library database is closed, a safety backup is created automatically, and the selected backup replaces library.db. The app reopens the restored database immediately. Files in assets/ and exports/ are not modified."
          confirmLabel="Restore backup"
          danger
          busy={busy === 'restore'}
          onConfirm={() => void restore()}
          onCancel={() => setRestoreTarget(null)}
        />
      )}
    </div>
  );
}

function DeveloperTab({ info }: { info: any }) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const runsQuery = useQuery({ queryKey: ['dev-runs'], queryFn: () => api('GET', '/api/runs?limit=50'), refetchInterval: 4000 });
  const [detail, setDetail] = useState<any | null>(null);
  const [scenario, setScenario] = useState('ok');
  const [delayMs, setDelayMs] = useState(80);
  const [demoRunId, setDemoRunId] = usePersistentRun('settings-demo');
  const demo = useRunStream(demoRunId);

  const openRun = async (run: any) => {
    try {
      const res = await api('GET', `/api/runs/${run.id}`);
      setDetail(res.run);
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const retry = async (jobId: string) => {
    try {
      const res = await api('POST', `/api/jobs/${jobId}/retry`);
      toast(`Retry queued (run ${res.runId.slice(0, 8)})`, 'ok');
      setDetail(null);
      void qc.invalidateQueries({ queryKey: ['dev-runs'] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const startDemo = async () => {
    try {
      const res = await api('POST', '/api/demo/stream', { scenario, delayMs: Number(delayMs) || 0 });
      setDemoRunId(res.runId);
    } catch (e) { toast(errorMessage(e), 'error'); }
  };

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div><h2>Demo streaming job</h2><div className="small muted">Runs a local test job that emits deltas, structured items and progress. No model calls.</div></div>
          <div className="row">
            <select className="select select-sm" style={{ width: 120 }} value={scenario} onChange={(e) => setScenario(e.target.value)}><option value="ok">ok</option><option value="slow">slow (cancel test)</option><option value="fail">fail</option><option value="invalid">invalid output</option></select>
            <input className="input input-sm" type="number" style={{ width: 80 }} value={delayMs} onChange={(e) => setDelayMs(Number(e.target.value))} title="Delay between steps (ms)" />
            <button className="btn btn-sm btn-primary" onClick={() => void startDemo()} disabled={demo.status === 'streaming' || demo.status === 'connecting'}>Start</button>
            {(demo.status === 'streaming' || demo.status === 'connecting') && <button className="btn btn-sm btn-danger" onClick={() => void demo.cancel()}>Stop</button>}
          </div>
        </div>
        {demoRunId && (
          <div className="stream-panel">
            <RunProgress runId={demoRunId} compact />
            <div className="stream-delta" style={{ maxHeight: 150, marginTop: 6, fontSize: 13 }}>{demo.deltas.text}</div>
            {demo.items.length > 0 && <div className="tiny muted">{demo.items.length} item event(s) received</div>}
            {demo.terminal && !demo.error && <div className="alert alert-ok" style={{ marginTop: 6 }}>{demo.cancelled ? 'Cancelled.' : 'Completed.'}</div>}
          </div>
        )}
      </div>

      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div><h2>Recent generation runs</h2><div className="small muted">Every model or local job has a run with manifest, validation, usage and raw output. Secrets are never recorded.</div></div>
          <button className="btn btn-sm" onClick={() => void runsQuery.refetch()}>Refresh</button>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead><tr><th>Task</th><th>Status</th><th>Provider / model</th><th>Book / chapter</th><th>Created</th><th /></tr></thead>
            <tbody>
              {(runsQuery.data?.runs ?? []).map((r: any) => (
                <tr key={r.id} className="cursor-pointer" onClick={() => void openRun(r)} style={{ cursor: 'pointer' }}>
                  <td style={{ fontWeight: 600 }}>{r.task}</td>
                  <td><StatusBadge status={r.status} /></td>
                  <td className="small">{r.provider}{r.model ? ` / ${r.model}` : ''}</td>
                  <td className="tiny muted">{r.bookId ? r.bookId.slice(0, 8) : '—'}{r.chapterId ? ` · ch ${r.chapterId.slice(0, 6)}` : ''}</td>
                  <td className="small muted">{formatDate(r.createdAt)}</td>
                  <td><button className="btn btn-ghost btn-xs" onClick={(e) => { e.stopPropagation(); void openRun(r); }}>Inspect</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {runsQuery.data?.runs?.length === 0 && <div className="small muted">No runs yet.</div>}
      </div>

      {detail && (
        <Modal title={`Run ${detail.task} · ${detail.status}`} size="xl" onClose={() => setDetail(null)} footer={<>{detail.status === 'failed' && detail.jobId && <button className="btn btn-primary" onClick={() => void retry(detail.jobId)}>Retry job</button>}<button className="btn" onClick={() => setDetail(null)}>Close</button></>}>
          <div className="row" style={{ gap: 6, marginBottom: 10 }}>
            <span className="badge badge-neutral">{detail.provider}{detail.model ? ` / ${detail.model}` : ''}</span>
            <span className="badge badge-neutral">{detail.promptTemplate}@{detail.promptVersion}</span>
            <span className="badge badge-neutral">{detail.task}</span>
            <span className="tiny muted">created {formatDate(detail.createdAt)}{detail.finishedAt ? ` · finished ${formatDate(detail.finishedAt)}` : ''}</span>
          </div>
          {detail.error && <div className="alert alert-error" style={{ marginBottom: 10 }}><strong>{detail.error.code}:</strong> {detail.error.message}</div>}
          {detail.validation && <div className="panel-soft small" style={{ marginBottom: 8 }}><strong>Validation:</strong> {JSON.stringify(detail.validation)}</div>}
          {detail.usage && Object.keys(detail.usage).length > 0 && <div className="panel-soft small" style={{ marginBottom: 8 }}><strong>Usage:</strong> {JSON.stringify(detail.usage)}</div>}
          {detail.error?.details?.validationErrors && <div className="alert alert-warn" style={{ marginBottom: 8 }}>{detail.error.details.validationErrors.join('; ')}</div>}
          <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            <div className="grow">
              <div className="section-label" style={{ marginBottom: 4 }}>Output / raw response</div>
              <pre className="mono panel-soft" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{detail.outputText || detail.partialOutput || '(no text output)'}</pre>
            </div>
            <div className="grow">
              <div className="section-label" style={{ marginBottom: 4 }}>Output JSON</div>
              <pre className="mono panel-soft" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{detail.outputJson || '(none)'}</pre>
            </div>
          </div>
          <div className="section-label" style={{ margin: '12px 0 4px' }}>Context manifest</div>
          <pre className="mono panel-soft" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{detail.contextManifest && detail.contextManifest.version ? JSON.stringify(detail.contextManifest, null, 2) : JSON.stringify(detail.contextManifest ?? {}, null, 2)}</pre>
          <div className="section-label" style={{ margin: '12px 0 4px' }}>Run metadata</div>
          <pre className="mono panel-soft" style={{ maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{JSON.stringify({ id: detail.id, jobId: detail.jobId, bookId: detail.bookId, branchId: detail.branchId, chapterId: detail.chapterId, model: detail.model, params: detail.params, inputHash: detail.inputHash }, null, 2)}</pre>
        </Modal>
      )}
    </div>
  );
}

function AboutTab({ info, reloadSettings }: { info: any; reloadSettings: () => Promise<void> }) {
  const { toast, setInfo } = useApp();
  const qc = useQueryClient();
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [quitting, setQuitting] = useState(false);
  const reset = async () => {
    try {
      await api('PUT', '/api/settings/app', { onboarding_complete: false });
      const newInfo = await api('GET', '/api/app/info');
      setInfo(newInfo);
      setConfirmReset(false);
      await qc.invalidateQueries();
      navigate('/onboarding');
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const quit = async () => {
    setQuitting(true);
    try {
      await api('POST', '/api/app/quit');
      toast('BookWriter is shutting down. You can close this tab.', 'ok');
    } catch (e) { toast(errorMessage(e), 'error'); setQuitting(false); }
  };
  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card card-pad">
        <h2 style={{ marginBottom: 6 }}>About BookWriter</h2>
        <div className="small">Version {info.version} · {info.platform} · local-only, single-user, no telemetry.</div>
        <div className="small muted" style={{ marginTop: 6 }}>Library: {info.libraryPath}</div>
        <div className="small muted">Config: {info.configFile}</div>
        <div className="small muted">Backups: {info.backupsDir}</div>
        <div className="small muted">Logs: {info.logsDir}</div>
        <div className="small muted" style={{ marginTop: 6 }}>Provider traffic (Ollama, OpenRouter, ComfyUI) is made only by the local server. Provider keys are encrypted with Windows DPAPI and never sent to the browser.</div>
      </div>
      <div className="card card-pad">
        <h2 style={{ marginBottom: 6 }}>Setup &amp; session</h2>
        <div className="row">
          <button className="btn" onClick={() => setConfirmReset(true)}>Rerun onboarding wizard</button>
          <button className="btn btn-danger" onClick={() => setConfirmQuit(true)}>Quit BookWriter</button>
        </div>
        <div className="hint">Closing the browser tab does not stop the local server. Use Quit (or Ctrl+C in dev) to stop it cleanly.</div>
      </div>
      <div className="card card-pad">
        <h2 style={{ marginBottom: 6 }}>Notices</h2>
        <div className="small muted">BookWriter uses Bun, Hono, React, Vite, Tailwind CSS, TanStack Query, Zod, Drizzle ORM, fflate and BlockNote-compatible document JSON. Optional external services (Ollama, OpenRouter, ComfyUI) are used only when you configure them.</div>
      </div>
      {confirmReset && <ConfirmDialog title="Rerun onboarding?" message="Your books and settings are kept. You will be taken through provider and model profile setup again." confirmLabel="Open onboarding" onConfirm={() => void reset()} onCancel={() => setConfirmReset(false)} />}
      {confirmQuit && <ConfirmDialog title="Quit BookWriter?" message={quitting ? 'Shutting down…' : 'The local server stops, running jobs are interrupted and the library is closed safely. You can close this tab afterwards.'} confirmLabel="Quit" danger busy={quitting} onConfirm={() => void quit()} onCancel={() => setConfirmQuit(false)} />}
    </div>
  );
}

export function Settings() {
  const { info, setInfo } = useApp();
  const qc = useQueryClient();
  const [tab, setTab] = useState('providers');
  const appSettingsQuery = useQuery({ queryKey: ['settings-app'], queryFn: () => api('GET', '/api/settings/app') });
  const reloadSettings = async () => {
    const i = await api('GET', '/api/app/info');
    setInfo(i);
    await qc.invalidateQueries({ queryKey: ['settings-app'] });
    void appSettingsQuery.refetch();
  };
  return (
    <div className="page" style={{ maxWidth: 1180 }}>
      <div className="page-header">
        <div>
          <h1>Settings</h1>
          <div className="page-sub">Providers, model assignments, embeddings and images, backups, and developer tools. Everything is stored locally.</div>
        </div>
        <button className="btn" onClick={() => navigate('/library')}>Back to Library</button>
      </div>
      <Tabs
        tabs={[
          { id: 'providers', label: 'Providers' },
          { id: 'models', label: 'Model profiles' },
          { id: 'embeddings', label: 'Embeddings & images' },
          { id: 'library', label: 'Library & backups' },
          { id: 'developer', label: 'Developer' },
          { id: 'about', label: 'About & onboarding' },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'providers' && <ProvidersTab settings={appSettingsQuery.data} reloadSettings={reloadSettings} />}
      {tab === 'models' && <ModelsTab info={info} />}
      {tab === 'embeddings' && <EmbeddingsImagesTab info={info} />}
      {tab === 'library' && <LibraryTab info={info} settings={appSettingsQuery.data} reloadSettings={reloadSettings} />}
      {tab === 'developer' && <DeveloperTab info={info} />}
      {tab === 'about' && <AboutTab info={info} reloadSettings={reloadSettings} />}
    </div>
  );
}
