import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { buildDeterministicScenePrompt } from '@bookwriter/core';
import { api, ApiError, errorHint, errorMessage } from '../lib/api';
import { useApp } from '../lib/context';
import { useRunStream } from '../lib/run';
import { ErrorBox, Field, Modal } from './common';

export function SceneDialog({
  bookId,
  branchId,
  chapterId,
  anchorBlockId,
  prefill,
  onClose,
  onCreated,
}: {
  bookId: string;
  branchId: string;
  chapterId: string;
  anchorBlockId: string | null;
  prefill?: { prompt?: string; negativePrompt?: string; aspectRatio?: string };
  onClose: () => void;
  onCreated: (res: { imageId: string; runId: string; jobId: string }) => void;
}) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const chapterQuery = useQuery({ queryKey: ['chapter', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}`) });
  const chapter = chapterQuery.data?.chapter;
  const worldQuery = useQuery({ queryKey: ['world', bookId, branchId], queryFn: () => api('GET', `${base}/world`) });
  const world = worldQuery.data?.world;
  const bookQuery = useQuery({ queryKey: ['book', bookId], queryFn: () => api('GET', `/api/books/${bookId}`) });
  const book = bookQuery.data?.book;
  const defaultsQuery = useQuery({ queryKey: ['image-defaults'], queryFn: () => api('GET', '/api/settings/image-defaults') });
  const sceneDefaults = defaultsQuery.data?.defaults?.scene;
  const imagesQuery = useQuery({ queryKey: ['images', bookId, 'chapter', chapterId, 'refs'], queryFn: () => api('GET', `/api/books/${bookId}/images?kind=scene_insert&status=completed&chapterId=${chapterId}`) });
  const availableImages: any[] = imagesQuery.data?.images ?? [];

  const [aspectRatio, setAspectRatio] = useState(prefill?.aspectRatio ?? '3:2');
  const [prompt, setPrompt] = useState(prefill?.prompt ?? '');
  const [negativePrompt, setNegativePrompt] = useState(prefill?.negativePrompt ?? '');
  const [refs, setRefs] = useState<string[]>([]);
  const [instruction, setInstruction] = useState('');
  const [briefRunId, setBriefRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [briefError, setBriefError] = useState<unknown>(null);

  const briefRun = useRunStream(briefRunId, {
    onTerminal: (st) => {
      if (st.terminal) {
        if (st.result?.prompt) {
          setPrompt(st.result.prompt);
          setNegativePrompt(st.result.negativePrompt ?? '');
          toast('Prompt refined by AI — edit it freely before generating', 'ok');
        }
        void qc.invalidateQueries({ queryKey: ['runs'] });
      }
    },
  });

  const deterministic = useMemo(() => {
    if (!chapter) return { prompt: '', negativePrompt: '' };
    const doc: any[] = chapter.activeRevision?.docJson ?? [];
    let excerpt = '';
    if (anchorBlockId) {
      const b = doc.find((x) => x.id === anchorBlockId);
      if (b) excerpt = (b.content ?? []).map((c: any) => (c.type === 'text' ? c.text : c.type === 'link' ? (c.content ?? []).map((t: any) => t.text).join('') : '')).join('');
    }
    if (!excerpt.trim()) {
      excerpt = (chapter.activeRevision?.plainText ?? '').slice(-900);
    }
    const entities: any[] = world?.entities ?? [];
    const textLower = excerpt.toLowerCase();
    const matched = entities.filter((e: any) => [e.name, ...(e.aliases ?? [])].some((n: string) => n && n.length >= 3 && textLower.includes(n.toLowerCase())));
    const chars = (matched.filter((e: any) => e.type === 'character').length ? matched.filter((e: any) => e.type === 'character') : entities.filter((e: any) => e.type === 'character').slice(0, 2)).map((e: any) => ({ name: e.name, appearance: e.details?.appearance ?? '', summary: e.summary }));
    const locEnt = matched.find((e: any) => e.type === 'location') ?? entities.find((e: any) => e.type === 'location');
    const location = locEnt ? { name: locEnt.name, atmosphere: locEnt.details?.atmosphere ?? '', features: locEnt.details?.features ?? '', summary: locEnt.summary } : null;
    return buildDeterministicScenePrompt({ excerpt, characters: chars, location, artStyle: book?.artStyleText ?? '', aspectRatio });
  }, [chapter?.activeRevision?.id, world?.entities?.length, book?.artStyleText, anchorBlockId, aspectRatio]);

  useEffect(() => {
    if (!prefill?.prompt && !prompt && deterministic.prompt) {
      setPrompt(deterministic.prompt);
      setNegativePrompt(deterministic.negativePrompt);
    }
  }, [deterministic.prompt]);

  const refine = async () => {
    setBriefError(null);
    try {
      const res = await api('POST', `${base}/chapters/${chapterId}/images/brief`, {
        blockIds: anchorBlockId ? [anchorBlockId] : undefined,
        instruction: instruction.trim() || undefined,
        aspectRatio,
      });
      setBriefRunId(res.runId);
    } catch (e) {
      setBriefError(e);
    }
  };

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api('POST', `${base}/chapters/${chapterId}/images/generate`, {
        prompt: prompt.trim(),
        negativePrompt: negativePrompt.trim(),
        aspectRatio,
        referenceImageIds: refs,
        ...(anchorBlockId ? { anchor: { blockId: anchorBlockId, after: true } } : {}),
      });
      toast('Scene image queued', 'ok');
      onCreated(res);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const providerLabel = sceneDefaults?.provider ? `${sceneDefaults.provider}${sceneDefaults.model ? ` · ${sceneDefaults.model}` : ''}${sceneDefaults.checkpoint ? ` · ${sceneDefaults.checkpoint}` : ''}` : 'No scene provider configured';

  return (
    <Modal
      title="Generate scene image"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <span className="small muted grow">{providerLabel}{sceneDefaults?.provider === 'openrouter' ? ' · paid provider — generated once, no auto-retry' : ''}</span>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={() => void generate()} disabled={busy || !prompt.trim()}>{busy ? 'Queueing…' : 'Generate image'}</button>
        </>
      }
    >
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="alert alert-info" style={{ marginBottom: 10 }}>
        {anchorBlockId ? 'The generated illustration will appear inline in the chapter, anchored after the selected block. If that block is later removed, the image moves to the Images gallery as unattached.' : 'No block is selected, so the image will be saved to this chapter\'s image gallery. Use "Insert image…" from the editor toolbar to anchor one inline.'}
      </div>
      <div className="row" style={{ marginBottom: 8 }}>
        <label className="small muted">Aspect ratio
          <select className="select select-sm" value={aspectRatio} onChange={(e) => { setAspectRatio(e.target.value as any); if (!prefill?.prompt) { /* recompute below */ } }} style={{ marginLeft: 6 }}>
            <option value="3:2">3:2 landscape</option>
            <option value="16:9">16:9 widescreen</option>
            <option value="1:1">1:1 square</option>
          </select>
        </label>
        <button className="btn btn-sm btn-ghost" onClick={() => { setPrompt(deterministic.prompt); setNegativePrompt(deterministic.negativePrompt); }}>Reset to deterministic prompt</button>
      </div>
      <Field label="Prompt" hint="Always includes the book's art style and textless constraints. Edit freely.">
        <textarea className="textarea" rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </Field>
      <Field label="Negative prompt">
        <textarea className="textarea" rows={2} value={negativePrompt} onChange={(e) => setNegativePrompt(e.target.value)} />
      </Field>
      <div className="panel-soft" style={{ marginBottom: 10 }}>
        <div className="section-label" style={{ marginBottom: 4 }}>Refine with AI (optional)</div>
        <div className="row">
          <input className="input input-sm grow" placeholder="e.g. more dramatic lighting, closer framing" value={instruction} onChange={(e) => setInstruction(e.target.value)} />
          <button className="btn btn-sm btn-teal" onClick={() => void refine()} disabled={briefRun.status === 'streaming' || briefRun.status === 'connecting'}>Refine prompt</button>
        </div>
        {briefError ? <div style={{ marginTop: 6 }}><ErrorBox error={briefError} /></div> : null}
        {briefRunId && (
          <div style={{ marginTop: 6 }}>
            <div className="row-between small">
              <span>{briefRun.status === 'terminal' ? (briefRun.error ? 'Refinement failed' : 'Prompt refined') : briefRun.phaseLabel || 'Refining…'}</span>
              {briefRun.status !== 'terminal' && <button className="btn btn-xs btn-danger" onClick={() => void briefRun.cancel()}>Stop</button>}
            </div>
            {briefRun.error && (
              <div className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>
                {briefRun.error.message}
                {(() => {
                  const hint = errorHint(new ApiError(0, { error: briefRun.error }));
                  return hint ? ` — ${hint}` : '';
                })()}
              </div>
            )}
            {briefRun.status === 'terminal' && briefRun.error?.code === 'not_configured' && <div className="hint">Configure the "Image briefs" model profile in Settings to use AI refinement. The deterministic prompt above works without it.</div>}
          </div>
        )}
        {!briefRunId && !briefError && <div className="hint">Uses the "Image briefs" task profile if configured; the deterministic prompt above is always available as a fallback.</div>}
      </div>
      {availableImages.length > 0 && (
        <div>
          <div className="section-label" style={{ marginBottom: 4 }}>Reference images (optional, max 4)</div>
          <div className="row" style={{ gap: 6 }}>
            {availableImages.slice(0, 12).map((img: any) => {
              const selected = refs.includes(img.id);
              return (
                <button
                  key={img.id}
                  type="button"
                  className="thumb"
                  style={{ width: 78, aspectRatio: '3 / 2', padding: 0, border: selected ? '2px solid var(--accent)' : '1px solid var(--border)', cursor: 'pointer', opacity: selected || refs.length < 4 ? 1 : 0.45 }}
                  title={img.prompt ?? ''}
                  onClick={() => setRefs((prev) => (selected ? prev.filter((x) => x !== img.id) : prev.length >= 4 ? prev : [...prev, img.id]))}
                >
                  <img src={img.url} alt="" />
                </button>
              );
            })}
          </div>
          <div className="hint">References are sent only if the configured provider supports them (OpenRouter references / ComfyUI reference workflow); otherwise they are ignored.</div>
        </div>
      )}
    </Modal>
  );
}
