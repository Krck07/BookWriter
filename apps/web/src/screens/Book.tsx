import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { COVER_PRESETS, type CoverLayout } from '@bookwriter/shared';
import { buildDefaultLayout, renderCoverSvg } from '@bookwriter/core';
import { api, errorMessage, formatBytes, formatDate, formatRelativeTime } from '../lib/api';
import { useApp } from '../lib/context';
import { RunProgress, usePersistentRun, useRunStream } from '../lib/run';
import { ConfirmDialog, ErrorBox, Field, Loading, Modal, StatusBadge, Tabs } from '../components/common';

const FONT_OPTIONS = ['cinzel_bold', 'cinzel_regular', 'lora_regular', 'lora_bold', 'lora_italic', 'inter_regular', 'inter_medium', 'inter_bold', 'libre_baskerville_regular', 'libre_baskerville_bold'];

// ================= Overlay editor =================
function OverlayEditor({ bookId, cover, book, onClose, onSaved }: { bookId: string; cover: any; book: any; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp();
  const active = cover.active;
  const [title, setTitle] = useState(active?.title ?? book.title ?? '');
  const [subtitle, setSubtitle] = useState(active?.subtitle ?? '');
  const [author, setAuthor] = useState(active?.author ?? book.authorName ?? '');
  const [preset, setPreset] = useState(active?.preset ?? 'classic_serif');
  const [layout, setLayout] = useState<CoverLayout>(() => structuredClone(active?.layout ?? buildDefaultLayout({ preset: active?.preset ?? 'classic_serif', title: active?.title ?? book.title, subtitle: active?.subtitle, author: active?.author ?? book.authorName })));
  const [runId, setRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useRunStream(runId, {
    onTerminal: (st) => {
      if (st.terminal && !st.error) {
        toast('Cover overlay re-rendered (artwork untouched)', 'ok');
        onSaved();
      }
    },
  });

  const previewSvg = useMemo(() => {
    try {
      const l = { ...layout, title: { ...layout.title, text: title }, subtitle: { ...layout.subtitle, text: subtitle }, author: { ...layout.author, text: author } };
      return renderCoverSvg({ layout: l as CoverLayout, artHref: active?.artUrl ?? '', width: 800, height: 1200 });
    } catch {
      return '';
    }
  }, [layout, title, subtitle, author, active?.artUrl]);

  const updateLayer = (layer: 'title' | 'subtitle' | 'author', patch: Record<string, any>) => {
    setLayout((prev) => ({ ...prev, [layer]: { ...prev[layer], ...patch } }));
  };
  const updateFont = (layer: 'title' | 'subtitle' | 'author', font: string) => {
    setLayout((prev) => ({ ...prev, fonts: { ...prev.fonts, [layer]: font } }));
  };
  const applyPreset = (p: string) => {
    setPreset(p);
    const next = buildDefaultLayout({ preset: p as any, title, subtitle, author });
    if (layout.title.color) next.title.color = layout.title.color;
    setLayout(next);
  };
  const syncMetadata = () => {
    setTitle(book.title ?? '');
    setAuthor(book.authorName ?? '');
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api('PUT', `/api/books/${bookId}/cover/composition`, { title, subtitle: subtitle || null, author: author || null, preset, layout });
      setRunId(res.runId);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const layerControls = (layer: 'title' | 'subtitle' | 'author', label: string) => {
    const l = layout[layer];
    return (
      <div className="panel-soft" style={{ marginBottom: 8 }}>
        <div className="row-between" style={{ marginBottom: 6 }}>
          <strong className="small">{label}</strong>
          {layer === 'title' && <button className="btn btn-ghost btn-xs" type="button" onClick={() => updateLayer(layer, { shadow: !l.shadow })}>{l.shadow ? 'Shadow on' : 'Shadow off'}</button>}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <label className="tiny muted">Font<select className="select select-sm" value={layout.fonts[layer]} onChange={(e) => updateFont(layer, e.target.value)}>{FONT_OPTIONS.map((f) => <option key={f} value={f}>{f.replace(/_/g, ' ')}</option>)}</select></label>
          <label className="tiny muted">Color<div className="row"><input type="color" value={/^#[0-9a-fA-F]{6}$/.test(l.color) ? l.color : '#ffffff'} onChange={(e) => updateLayer(layer, { color: e.target.value })} style={{ width: 34, height: 28, padding: 0, border: '1px solid var(--border)', borderRadius: 5 }} /><input className="input input-sm grow" value={l.color} onChange={(e) => updateLayer(layer, { color: e.target.value })} /></div></label>
          <label className="tiny muted">Size · {(l.size * 100).toFixed(1)}%<input type="range" min={0.02} max={0.25} step={0.005} value={l.size} onChange={(e) => updateLayer(layer, { size: Number(e.target.value) })} style={{ width: '100%' }} /></label>
          <label className="tiny muted">Width · {Math.round(l.maxWidth * 100)}%<input type="range" min={0.3} max={0.95} step={0.01} value={l.maxWidth} onChange={(e) => updateLayer(layer, { maxWidth: Number(e.target.value) })} style={{ width: '100%' }} /></label>
          <label className="tiny muted">Horizontal · {Math.round(l.x * 100)}%<input type="range" min={0.08} max={0.92} step={0.01} value={l.x} onChange={(e) => updateLayer(layer, { x: Number(e.target.value) })} style={{ width: '100%' }} /></label>
          <label className="tiny muted">Vertical · {Math.round(l.y * 100)}%<input type="range" min={0.02} max={0.95} step={0.01} value={l.y} onChange={(e) => updateLayer(layer, { y: Number(e.target.value) })} style={{ width: '100%' }} /></label>
          <label className="tiny muted">Align<select className="select select-sm" value={l.align} onChange={(e) => updateLayer(layer, { align: e.target.value })}><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></label>
          <label className="tiny muted">Line height · {(l.lineHeight ?? 1.1).toFixed(2)}<input type="range" min={0.85} max={1.8} step={0.02} value={l.lineHeight ?? 1.1} onChange={(e) => updateLayer(layer, { lineHeight: Number(e.target.value) })} style={{ width: '100%' }} /></label>
        </div>
      </div>
    );
  };

  return (
    <Modal
      title="Edit cover overlay"
      size="xl"
      onClose={onClose}
      footer={
        <>
          <span className="small muted grow">Saving re-renders the typography only — the cover artwork is never regenerated.</span>
          <button className="btn" onClick={onClose} disabled={busy || (run.status === 'streaming' || run.status === 'connecting')}>Close</button>
          <button className="btn btn-primary" onClick={() => void save()} disabled={busy || run.status === 'streaming' || run.status === 'connecting'}>{busy ? 'Saving…' : run.status === 'terminal' && !run.error ? 'Save & re-render again' : 'Save & re-render'}</button>
        </>
      }
    >
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 0.9fr) minmax(0, 1.1fr)', gap: 18 }}>
        <div>
          <div className="cover-frame" style={{ maxWidth: 330, margin: '0 auto' }}>
            <div dangerouslySetInnerHTML={{ __html: previewSvg }} />
          </div>
          <div className="row" style={{ justifyContent: 'center', marginTop: 8 }}>
            <span className="tiny muted">Live preview · 2:3 · 1600×2400 final</span>
          </div>
          {runId && <RunProgress runId={runId} compact />}
        </div>
        <div className="scroll-thin" style={{ maxHeight: '62vh', overflowY: 'auto', paddingRight: 4 }}>
          <Field label="Title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="Subtitle"><input className="input" value={subtitle} onChange={(e) => setSubtitle(e.target.value)} placeholder="Optional" /></Field>
          <Field label="Author"><input className="input" value={author} onChange={(e) => setAuthor(e.target.value)} /></Field>
          <div className="row" style={{ marginBottom: 10 }}>
            <label className="small muted">Preset <select className="select select-sm" value={preset} onChange={(e) => applyPreset(e.target.value)}>{COVER_PRESETS.map((p) => <option key={p} value={p}>{p.replace(/_/g, ' ')}</option>)}</select></label>
            <button className="btn btn-sm" onClick={syncMetadata}>Sync title & author from book</button>
          </div>
          {layerControls('title', 'Title layer')}
          {layerControls('subtitle', 'Subtitle layer')}
          {layerControls('author', 'Author layer')}
          <div className="panel-soft">
            <div className="row-between" style={{ marginBottom: 6 }}>
              <strong className="small">Backdrop scrim</strong>
              <label className="checkbox"><input type="checkbox" checked={layout.scrim.enabled} onChange={(e) => setLayout({ ...layout, scrim: { ...layout.scrim, enabled: e.target.checked } })} /> Enabled</label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <label className="tiny muted">Position<select className="select select-sm" value={layout.scrim.position} onChange={(e) => setLayout({ ...layout, scrim: { ...layout.scrim, position: e.target.value as any } })}><option value="top">Top gradient</option><option value="bottom">Bottom gradient</option><option value="full">Full wash</option></select></label>
              <label className="tiny muted">Color<div className="row"><input type="color" value={layout.scrim.color} onChange={(e) => setLayout({ ...layout, scrim: { ...layout.scrim, color: e.target.value } })} style={{ width: 34, height: 28, padding: 0, border: '1px solid var(--border)', borderRadius: 5 }} /><input className="input input-sm grow" value={layout.scrim.color} onChange={(e) => setLayout({ ...layout, scrim: { ...layout.scrim, color: e.target.value } })} /></div></label>
              <label className="tiny muted" style={{ gridColumn: '1 / -1' }}>Opacity · {Math.round(layout.scrim.opacity * 100)}%<input type="range" min={0} max={0.9} step={0.01} value={layout.scrim.opacity} onChange={(e) => setLayout({ ...layout, scrim: { ...layout.scrim, opacity: Number(e.target.value) } })} style={{ width: '100%' }} /></label>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ================= Fork modal =================
function ForkModal({ bookId, branchId, chapter, orderIndex, onClose, onDone }: { bookId: string; branchId: string; chapter?: any; orderIndex?: number; onClose: () => void; onDone: (branchId: string) => void }) {
  const { toast, refreshBook, refreshBooks } = useApp();
  const qc = useQueryClient();
  const k = chapter?.orderIndex ?? orderIndex ?? 0;
  const [name, setName] = useState(k === 0 ? 'Alternate Beginning' : `Alternate Ch. ${k}`);
  const [note, setNote] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useRunStream(runId, {
    onTerminal: (st) => {
      if (st.terminal && st.result?.branchId) {
        toast(`Branch "${st.result.name}" created`, 'ok');
        refreshBooks();
        refreshBook();
        void qc.invalidateQueries();
        onDone(st.result.branchId);
      }
    },
  });
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: any = { fromBranchId: branchId, name: name.trim(), note: note.trim() || undefined };
      if (chapter?.id) body.chapterId = chapter.id;
      else body.orderIndex = k;
      const res = await api('POST', `/api/books/${bookId}/branches/fork`, body);
      setRunId(res.runId);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={k === 0 ? 'Branch from the beginning' : `Branch from chapter ${k}${chapter?.title ? `: ${chapter.title}` : ''}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy || (run.status === 'streaming' || run.status === 'connecting')}>Close</button>
          <button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !name.trim() || run.status === 'streaming' || run.status === 'connecting'}>{busy ? 'Starting…' : 'Create branch'}</button>
        </>
      }
    >
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="alert alert-info" style={{ marginBottom: 10 }}>
        {k === 0
          ? 'Starts from the committed world baseline and active plan; chapters start empty. Later canon edits and chapter-derived canon are not included.'
          : `Copies chapters 1–${k}, their revisions, and the world/canon/plan as they stood at chapter ${k}. Pending proposals, chat threads and candidates are not copied. Branches never merge.`}
      </div>
      <Field label="Branch name" hint="Must be unique within this book."><input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
      <Field label="Note (optional)"><textarea className="textarea" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What is different in this timeline?" /></Field>
      {runId && <RunProgress runId={runId} onTerminal={() => {}} />}
      {run.status === 'terminal' && run.result?.branchId && <div className="alert alert-ok" style={{ marginTop: 8 }}>Branch created. You can switch to it from the branch selector.</div>}
    </Modal>
  );
}

// ================= Export modal =================
function ExportModal({ bookId, branchId, chapters, onClose }: { bookId: string; branchId: string; chapters: any[]; onClose: () => void }) {
  const { toast, refreshBooks } = useApp();
  const qc = useQueryClient();
  const [format, setFormat] = useState<'epub' | 'pdf'>('epub');
  const [selected, setSelected] = useState<Record<string, boolean>>(() => Object.fromEntries(chapters.map((c: any) => [c.id, Boolean(c.activeRevisionId)])));
  const [includeImages, setIncludeImages] = useState(true);
  const [includeCover, setIncludeCover] = useState(true);
  const [pageSize, setPageSize] = useState('6x9');
  const [runId, setRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const exportsQuery = useQuery({ queryKey: ['exports', bookId], queryFn: () => api('GET', `/api/books/${bookId}/exports`), refetchInterval: runId ? 1500 : false });
  const run = useRunStream(runId, {
    onTerminal: (st) => {
      if (st.terminal && !st.error) {
        toast('Export ready', 'ok');
        void qc.invalidateQueries({ queryKey: ['exports', bookId] });
        refreshBooks();
      }
    },
  });
  const chosenIds = chapters.filter((c: any) => selected[c.id]).map((c: any) => c.id);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api('POST', `/api/books/${bookId}/export`, {
        format,
        branchId,
        chapterIds: chosenIds.length === chapters.length ? undefined : chosenIds,
        includeImages,
        includeCover,
        pageSize,
      });
      setRunId(res.runId);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const result = run.result;
  return (
    <Modal title="Export book" size="lg" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn btn-primary" onClick={() => void start()} disabled={busy || !chosenIds.length || run.status === 'streaming' || run.status === 'connecting'}>{busy ? 'Starting…' : `Export ${format.toUpperCase()}`}</button></>}>
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="row" style={{ marginBottom: 10 }}>
        <label className="checkbox"><input type="radio" checked={format === 'epub'} onChange={() => setFormat('epub')} /> EPUB 3</label>
        <label className="checkbox"><input type="radio" checked={format === 'pdf'} onChange={() => setFormat('pdf')} /> PDF</label>
        {format === 'pdf' && (
          <select className="select select-sm" style={{ width: 150 }} value={pageSize} onChange={(e) => setPageSize(e.target.value)}>
            <option value="6x9">6 × 9 in (trade)</option>
            <option value="5.5x8.5">5.5 × 8.5 in</option>
            <option value="a5">A5</option>
          </select>
        )}
      </div>
      <div className="section-label" style={{ marginBottom: 4 }}>Chapters to include</div>
      <div className="panel-soft" style={{ maxHeight: 220, overflowY: 'auto', marginBottom: 10 }}>
        {chapters.map((c: any) => (
          <label key={c.id} className="checkbox" style={{ display: 'flex', padding: '4px 0', opacity: c.activeRevisionId ? 1 : 0.55 }}>
            <input type="checkbox" checked={!!selected[c.id]} disabled={!c.activeRevisionId} onChange={(e) => setSelected({ ...selected, [c.id]: e.target.checked })} />
            <span>Ch. {c.orderIndex}{c.title ? `: ${c.title}` : ''}</span>
            <span className="tiny muted" style={{ marginLeft: 'auto' }}>{c.activeRevisionId ? `${c.wordCount} words` : 'planned — skipped'}</span>
          </label>
        ))}
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <label className="checkbox"><input type="checkbox" checked={includeCover} onChange={(e) => setIncludeCover(e.target.checked)} /> Include active cover</label>
        <label className="checkbox"><input type="checkbox" checked={includeImages} onChange={(e) => setIncludeImages(e.target.checked)} /> Include anchored scene images</label>
      </div>
      {runId && <RunProgress runId={runId} compact />}
      {run.status === 'terminal' && result?.fileName && (
        <div className="alert alert-ok" style={{ marginTop: 10 }}>
          <div><strong>{result.fileName}</strong> · {formatBytes(result.sizeBytes)} · {result.chapters} chapter(s){result.images ? ` · ${result.images} image(s)` : ''}</div>
          {result.warnings?.length > 0 && <div className="small" style={{ marginTop: 4 }}>{result.warnings.join(' ')}</div>}
          <a className="btn btn-sm" style={{ marginTop: 6 }} href={result.downloadUrl} target="_blank" rel="noreferrer">Download / open file</a>
        </div>
      )}
      <div className="divider" />
      <div className="section-label" style={{ marginBottom: 4 }}>Previous exports</div>
      {(exportsQuery.data?.exports ?? []).length === 0 ? <div className="small muted">No exports yet.</div> : (
        <div className="col" style={{ gap: 4 }}>
          {(exportsQuery.data?.exports ?? []).slice(0, 8).map((ex: any) => (
            <div key={ex.fileName} className="row-between small">
              <span>{ex.fileName} <span className="muted">· {formatBytes(ex.sizeBytes)} · {formatRelativeTime(ex.modifiedAt)}</span></span>
              <a href={ex.downloadUrl} target="_blank" rel="noreferrer">Download</a>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ================= Book screen =================
export function Book({ bookId, branchId }: { bookId: string; branchId: string }) {
  const { toast, openTab, setBranch, refreshBook, refreshBooks, activeBook } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const bookQuery = useQuery({ queryKey: ['book', bookId], queryFn: () => api('GET', `/api/books/${bookId}`) });
  const book = bookQuery.data?.book ?? activeBook;
  const worldQuery = useQuery({ queryKey: ['world', bookId, branchId], queryFn: () => api('GET', `${base}/world`) });
  const world = worldQuery.data?.world;
  const ideasQuery = useQuery({ queryKey: ['ideas', bookId, branchId, 'book_premise'], queryFn: () => api('GET', `${base}/ideas?kind=book_premise`) });
  const outlinesQuery = useQuery({ queryKey: ['outlines', bookId, branchId], queryFn: () => api('GET', `${base}/outlines`) });
  const chaptersQuery = useQuery({ queryKey: ['chapters', bookId, branchId], queryFn: () => api('GET', `${base}/chapters`) });
  const coverQuery = useQuery({ queryKey: ['cover', bookId], queryFn: () => api('GET', `/api/books/${bookId}/cover`) });

  // Metadata form
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [targetWords, setTargetWords] = useState('');
  const [targetChapters, setTargetChapters] = useState('');
  const [style, setStyle] = useState<any>({});
  const [proseRules, setProseRules] = useState('');
  const [artStyle, setArtStyle] = useState('');
  const [metaDirty, setMetaDirty] = useState(false);
  const [metaBusy, setMetaBusy] = useState(false);
  const [metaError, setMetaError] = useState<unknown>(null);
  const lastBookIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!book) return;
    const bookChanged = lastBookIdRef.current !== book.id;
    // A concurrent refresh of the same book (premise save, auto-cover, etc.) must not wipe unsaved edits.
    if (!bookChanged && metaDirty) return;
    lastBookIdRef.current = book.id;
    setTitle(book.title ?? '');
    setAuthor(book.authorName ?? '');
    setTargetWords(book.targetWordCount ? String(book.targetWordCount) : '');
    setTargetChapters(book.targetChapterCount ? String(book.targetChapterCount) : '');
    setStyle(book.styleGuide ?? {});
    setProseRules((book.styleGuide?.prose_rules ?? []).join('\n'));
    setArtStyle(book.artStyleText ?? '');
    setMetaDirty(false);
  }, [book?.id, book?.updatedAt]);

  const saveMeta = async () => {
    setMetaBusy(true);
    setMetaError(null);
    try {
      await api('PATCH', `/api/books/${bookId}`, {
        title: title.trim() || 'Untitled Book',
        authorName: author.trim() || null,
        targetWordCount: targetWords ? Number(targetWords) : null,
        targetChapterCount: targetChapters ? Number(targetChapters) : null,
        artStyleText: artStyle,
        styleGuide: { ...style, prose_rules: proseRules.split('\n').map((s) => s.trim()).filter(Boolean) },
      });
      setMetaDirty(false);
      toast('Book details saved', 'ok');
      refreshBook();
      refreshBooks();
      void qc.invalidateQueries({ queryKey: ['book', bookId] });
    } catch (e) {
      setMetaError(e);
    } finally {
      setMetaBusy(false);
    }
  };

  const setPlanningMode = async (mode: 'discovery' | 'outlined') => {
    try {
      await api('PATCH', `/api/books/${bookId}`, { planningMode: mode });
      toast(mode === 'outlined' ? 'Switched to outlined planning' : 'Switched to discovery writing', 'ok');
      refreshBook();
      void qc.invalidateQueries({ queryKey: ['book', bookId] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const worldCommitted = world?.mode === 'canon';
  const chapters: any[] = chaptersQuery.data?.chapters ?? [];
  const ideas: any[] = ideasQuery.data?.ideas ?? [];
  const outlines: any[] = outlinesQuery.data?.outlines ?? [];

  // ---- Premise section state ----
  const [premiseDraft, setPremiseDraft] = useState('');
  const [customPremise, setCustomPremise] = useState('');
  const [premiseRunId, setPremiseRunId] = usePersistentRun(`book-premise-${bookId}-${branchId}`);
  const premiseRun = useRunStream(premiseRunId, { onTerminal: (st) => { if (st.terminal && st.result) { void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'book_premise'] }); void qc.invalidateQueries({ queryKey: ['cover', bookId] }); refreshBook(); } } });
  const [ideaDrafts, setIdeaDrafts] = useState<Record<string, string>>({});
  const [premiseBusy, setPremiseBusy] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState<{ idea: any } | null>(null);

  useEffect(() => { if (book && !premiseDraft && book.premise) setPremiseDraft(book.premise); }, [book?.premise]);
  useEffect(() => { if (book) setPremiseDraft(book.premise ?? ''); }, [book?.premiseIdeaId]);

  const startPremiseGen = async () => {
    try {
      const res = await api('POST', `${base}/book-premise/generate`, {});
      setPremiseRunId(res.runId);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const savePremiseText = async (text: string) => {
    setPremiseBusy(true);
    try {
      await api('PATCH', `/api/books/${bookId}`, { premise: text.trim() || null });
      toast('Premise saved', 'ok');
      refreshBook();
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'book_premise'] });
      void qc.invalidateQueries({ queryKey: ['cover', bookId] });
      refreshBooks();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setPremiseBusy(false);
    }
  };
  const selectIdea = async (idea: any) => {
    setPremiseBusy(true);
    try {
      await api('POST', `${base}/ideas/${idea.id}/select`);
      toast('Premise selected', 'ok');
      setPremiseDraft(idea.text);
      setConfirmReplace(null);
      refreshBook();
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'book_premise'] });
      void qc.invalidateQueries({ queryKey: ['cover', bookId] });
      refreshBooks();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setPremiseBusy(false);
    }
  };
  const saveIdeaText = async (idea: any) => {
    const text = (ideaDrafts[idea.id] ?? idea.text).trim();
    if (!text) return;
    try {
      await api('PATCH', `${base}/ideas/${idea.id}`, { text });
      toast('Candidate saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'book_premise'] });
      if (idea.status === 'selected') { setPremiseDraft(text); refreshBook(); }
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const requestSelect = (idea: any) => {
    if (book?.premise && book.premise.trim() && book.premise !== idea.text) setConfirmReplace({ idea });
    else void selectIdea(idea);
  };

  // ---- Outline section state ----
  const [endingRunId, setEndingRunId] = usePersistentRun(`ending-ideas-${bookId}-${branchId}`);
  const endingRun = useRunStream(endingRunId, { onTerminal: (st) => { if (st.terminal && st.result) void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] }); } });
  const [arcRunId, setArcRunId] = usePersistentRun(`arc-outline-${bookId}-${branchId}`);
  const arcRun = useRunStream(arcRunId, { onTerminal: (st) => { if (st.terminal && st.result) void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] }); } });
  const [endingSteer, setEndingSteer] = useState('');
  const [arcSteer, setArcSteer] = useState('');
  const [customEnding, setCustomEnding] = useState('');
  const [endingEdit, setEndingEdit] = useState('');
  const [arcDraft, setArcDraft] = useState<any>(null);
  const [arcArcId, setArcArcId] = useState<string | null>(null);
  const [outlineBusy, setOutlineBusy] = useState(false);
  const [outlineError, setOutlineError] = useState<unknown>(null);

  const endingOutlines = outlines.filter((o) => o.kind === 'ending');
  const arcOutlines = outlines.filter((o) => o.kind === 'arc');
  const activeEnding = endingOutlines.find((o) => o.status === 'active') ?? null;
  const activeArc = arcOutlines.find((o) => o.status === 'active') ?? null;
  useEffect(() => { if (activeEnding) setEndingEdit(activeEnding.contentMd ?? ''); }, [activeEnding?.id, activeEnding?.contentMd]);
  useEffect(() => {
    if (activeArc && arcArcId !== activeArc.id) {
      setArcDraft(structuredClone(activeArc.contentJson ?? { ending: activeEnding?.contentMd ?? '', milestones: [], notes: '' }));
      setArcArcId(activeArc.id);
    }
  }, [activeArc?.id]);

  const genEndings = async () => {
    setOutlineError(null);
    try {
      const res = await api('POST', `${base}/outlines/generate`, { kind: 'ending', steerNote: endingSteer.trim() || undefined });
      setEndingRunId(res.runId);
    } catch (e) { setOutlineError(e); }
  };
  const genArc = async () => {
    setOutlineError(null);
    try {
      if (!activeEnding) { toast('Select or write an ending first', 'error'); return; }
      const res = await api('POST', `${base}/outlines/generate`, { kind: 'arc', steerNote: arcSteer.trim() || undefined });
      setArcRunId(res.runId);
    } catch (e) { setOutlineError(e); }
  };
  const activateOutline = async (o: any) => {
    try {
      await api('POST', `${base}/outlines/${o.id}/activate`);
      toast('Outline activated', 'ok');
      void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const saveEnding = async (text?: string) => {
    if (!activeEnding) return;
    const value = (text ?? endingEdit).trim();
    if (!value) return;
    setOutlineBusy(true);
    setOutlineError(null);
    try {
      await api('PATCH', `${base}/outlines/${activeEnding.id}`, { contentMd: value });
      toast('Ending saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] });
    } catch (e) { setOutlineError(e); } finally { setOutlineBusy(false); }
  };
  const createEnding = async () => {
    if (!customEnding.trim()) return;
    setOutlineBusy(true);
    setOutlineError(null);
    try {
      await api('POST', `${base}/outlines`, { kind: 'ending', text: customEnding.trim(), activate: true });
      setCustomEnding('');
      toast('Custom ending activated', 'ok');
      void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] });
    } catch (e) { setOutlineError(e); } finally { setOutlineBusy(false); }
  };
  const saveArc = async (arc: any = arcDraft) => {
    if (!activeArc || !arc) return;
    setOutlineBusy(true);
    setOutlineError(null);
    try {
      await api('PATCH', `${base}/outlines/${activeArc.id}`, { content: arc });
      toast('Arc outline saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['outlines', bookId, branchId] });
    } catch (e) { setOutlineError(e); } finally { setOutlineBusy(false); }
  };
  const updateMilestone = (i: number, patch: any) => setArcDraft((prev: any) => ({ ...prev, milestones: prev.milestones.map((m: any, idx: number) => (idx === i ? { ...m, ...patch } : m)) }));
  const moveMilestone = (i: number, dir: -1 | 1) => setArcDraft((prev: any) => {
    const arr = [...prev.milestones];
    const j = i + dir;
    if (j < 0 || j >= arr.length) return prev;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    return { ...prev, milestones: arr };
  });
  const removeMilestone = (i: number) => setArcDraft((prev: any) => ({ ...prev, milestones: prev.milestones.filter((_: any, idx: number) => idx !== i) }));
  const addMilestone = () => setArcDraft((prev: any) => ({ ...prev, milestones: [...(prev.milestones ?? []), { title: 'New milestone', summary: 'What changes here?' }] }));

  // ---- Cover section state ----
  const cover = coverQuery.data;
  const [coverRunId, setCoverRunId] = useState<string | null>(null);
  const coverActiveRunId = coverRunId ?? (cover?.status?.state === 'generating' ? cover.status.runId : null);
  const coverRun = useRunStream(coverActiveRunId, {
    onTerminal: (st) => {
      if (st.terminal) {
        setCoverRunId(null);
        void qc.invalidateQueries({ queryKey: ['cover', bookId] });
        void qc.invalidateQueries({ queryKey: ['books'] });
        void qc.invalidateQueries({ queryKey: ['book', bookId] });
        refreshBooks();
      }
    },
  });
  const [showOverlay, setShowOverlay] = useState(false);
  const [showRegen, setShowRegen] = useState(false);
  const [regenPrompt, setRegenPrompt] = useState('');
  const [regenNegative, setRegenNegative] = useState('');
  const [showCoverHistory, setShowCoverHistory] = useState(false);

  const generateCover = async (prompt?: string, negativePrompt?: string) => {
    try {
      const res = await api('POST', `/api/books/${bookId}/cover/generate`, { prompt: prompt?.trim() || undefined, negativePrompt: negativePrompt?.trim() || undefined });
      setCoverRunId(res.runId);
      setShowRegen(false);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  // ---- Chapters / fork / export ----
  const [forkTarget, setForkTarget] = useState<{ chapter?: any; orderIndex?: number } | null>(null);
  const [showExport, setShowExport] = useState(false);

  if (!book) return <Loading label="Loading book…" />;

  const candidates = ideas.filter((i: any) => i.status === 'candidate' || i.status === 'selected');
  const rejectedIdeas = ideas.filter((i: any) => i.status === 'rejected' || i.status === 'superseded');

  return (
    <div className="page" style={{ maxWidth: 1240 }}>
      <div className="page-header">
        <div>
          <h1>{book.title}</h1>
          <div className="page-sub">{book.authorName ? `by ${book.authorName} · ` : ''}{book.planningMode === 'outlined' ? 'Outlined planning' : 'Discovery writing'} · {chapters.length} chapter{chapters.length === 1 ? '' : 's'}</div>
        </div>
        <div className="row">
          <button className="btn" onClick={() => setShowExport(true)}>Export…</button>
          <button className="btn btn-primary" onClick={() => openTab(bookId, 'write', { branchId })}>Open Write</button>
        </div>
      </div>

      {/* Cover + premise row */}
      <div style={{ display: 'grid', gridTemplateColumns: '300px minmax(0, 1fr)', gap: 16, marginBottom: 16, alignItems: 'start' }}>
        <div className="card card-pad">
          <div className="row-between" style={{ marginBottom: 8 }}>
            <div className="section-label">Cover</div>
            {cover?.active && <span className="badge badge-ok">{cover.active.preset.replace(/_/g, ' ')}</span>}
          </div>
          {cover?.active?.coverUrl ? (
            <div className="cover-frame"><img src={cover.active.coverUrl} alt="Book cover" /></div>
          ) : (cover?.status?.state === 'generating' || coverRunId) ? (
            <div className="cover-frame" style={{ aspectRatio: '2 / 3', display: 'grid', placeItems: 'center', color: '#e8dccd' }}>
              <div className="col" style={{ alignItems: 'center', padding: 16, textAlign: 'center' }}>
                <span className="spinner" style={{ borderTopColor: '#f0c9ae', borderColor: 'rgba(255,255,255,0.25)', width: 22, height: 22 }} />
                <div className="small">Generating cover…</div>
              </div>
            </div>
          ) : (
            <div className="cover-frame" style={{ aspectRatio: '2 / 3', display: 'grid', placeItems: 'center', color: '#e8dccd', background: 'linear-gradient(135deg,#3a2e27,#6f4a32)' }}>
              <div className="col" style={{ alignItems: 'center', padding: 16, textAlign: 'center' }}>
                <div style={{ fontFamily: 'var(--font-serif)', fontSize: 20, fontWeight: 700 }}>{book.title}</div>
                <div className="tiny" style={{ opacity: 0.8 }}>{book.authorName || 'No cover yet'}</div>
              </div>
            </div>
          )}
          {(cover?.status?.state === 'generating' || coverRunId) && <RunProgress runId={coverActiveRunId} compact />}
          {cover?.status?.state === 'failed' && !coverRunId && (
            <div className="alert alert-error" style={{ marginTop: 8 }}>
              <strong>Cover generation failed:</strong> {cover.status.error?.message || 'Unknown error'}
            </div>
          )}
          {cover?.status?.state === 'not_configured' && (
            <div className="alert alert-warn" style={{ marginTop: 8 }}>
              Image generation isn't configured. <a href="#/settings">Set up an image provider</a> in Settings.
            </div>
          )}
          <div className="col" style={{ marginTop: 10, gap: 6 }}>
            {cover?.status?.state === 'empty' && <button className="btn btn-primary" onClick={() => void generateCover()}>Generate cover</button>}
            {cover?.status?.state === 'failed' && <button className="btn btn-primary" onClick={() => void generateCover()}>Retry cover generation</button>}
            {cover?.active && (
              <>
                <button className="btn" onClick={() => setShowOverlay(true)}>Edit cover text & layout</button>
                <button className="btn" onClick={() => { setRegenPrompt(cover.active.art?.prompt ?? ''); setRegenNegative(cover.active.art?.negativePrompt ?? ''); setShowRegen(true); }} disabled={cover.status?.state === 'generating'}>Regenerate artwork…</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setShowCoverHistory((v) => !v)}>{showCoverHistory ? 'Hide history' : `History (${cover.history?.compositions?.length ?? 0})`}</button>
              </>
            )}
            {cover?.active && cover.status?.state !== 'generating' && cover.status?.state !== 'failed' && (
              <div className="tiny muted">Art: {cover.active.art?.provider} · {cover.active.art?.model ?? ''} · updated {formatRelativeTime(cover.active.updatedAt)}</div>
            )}
          </div>
          {showCoverHistory && cover && (
            <div style={{ marginTop: 8 }}>
              <div className="section-label" style={{ marginBottom: 4 }}>Cover history</div>
              <div className="row">
                {cover.history.compositions.map((c: any) => (
                  <button key={c.id} className={`thumb tall ${c.isActive ? '' : ''}`} style={{ padding: 0, border: c.isActive ? '2px solid var(--accent)' : '1px solid var(--border)', cursor: 'pointer', width: 68 }} title={`${c.title} · ${c.preset}`} onClick={async () => { try { if (c.renderedImageId) await api('POST', `/api/images/${c.renderedImageId}/activate`); void qc.invalidateQueries({ queryKey: ['cover', bookId] }); } catch (e) { toast(errorMessage(e), 'error'); } }}>
                    {c.coverUrl ? <img src={c.coverUrl} alt={c.title} /> : null}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Premise + export */}
        <div className="col" style={{ gap: 14 }}>
          <div className="card card-pad">
            <div className="row-between" style={{ marginBottom: 8 }}>
              <div>
                <h2>Premise</h2>
                <div className="small muted">The core idea of your book. Selecting a premise can trigger automatic cover generation.</div>
              </div>
              {!worldCommitted && <button className="btn btn-sm" onClick={() => openTab(bookId, 'world', { branchId })}>Go to World</button>}
            </div>
            {!worldCommitted ? (
              <div className="alert alert-warn">Commit your world to canon first (with a world summary or at least one entity), then generate premise candidates here.</div>
            ) : (
              <>
                <Field label="Current premise">
                  <textarea className="textarea" rows={3} value={premiseDraft} onChange={(e) => setPremiseDraft(e.target.value)} placeholder="Write or generate a premise for your book…" />
                </Field>
                <div className="row" style={{ marginBottom: 10 }}>
                  <button className="btn btn-primary" disabled={premiseBusy || !premiseDraft.trim()} onClick={() => void savePremiseText(premiseDraft)}>Save premise</button>
                  <button className="btn btn-teal" disabled={premiseRun.status === 'streaming' || premiseRun.status === 'connecting'} onClick={() => void startPremiseGen()}>{premiseRun.status === 'streaming' || premiseRun.status === 'connecting' ? 'Generating…' : 'Generate candidates'}</button>
                  <span className="small muted">{book.premise ? 'Editing the selected premise updates its idea card.' : 'No premise selected yet.'}</span>
                </div>
                {premiseRunId && (
                  <div style={{ marginBottom: 10 }}>
                    <RunProgress runId={premiseRunId} />
                    {premiseRun.items.filter((it) => it.kind === 'idea' || !it.kind).length > 0 && (
                      <div className="col" style={{ marginTop: 8, gap: 6 }}>
                        {premiseRun.items.map((it, i) => (
                          <div key={i} className="panel-soft small">{it.item?.text}</div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {candidates.length > 0 && (
                  <div className="col" style={{ gap: 8 }}>
                    {candidates.map((idea: any) => (
                      <div key={idea.id} className="panel-soft" style={{ borderColor: idea.status === 'selected' ? 'var(--accent)' : undefined }}>
                        <div className="row-between" style={{ marginBottom: 4 }}>
                          <div className="row" style={{ gap: 5 }}>
                            {idea.status === 'selected' && <span className="badge badge-ok">selected</span>}
                            <span className="badge badge-neutral">{idea.origin === 'ai' ? 'AI candidate' : 'written by you'}</span>
                          </div>
                          <span className="tiny muted">{formatRelativeTime(idea.createdAt)}</span>
                        </div>
                        <textarea className="textarea" rows={2} value={ideaDrafts[idea.id] ?? idea.text} onChange={(e) => setIdeaDrafts({ ...ideaDrafts, [idea.id]: e.target.value })} />
                        <div className="row" style={{ marginTop: 6 }}>
                          <button className="btn btn-sm btn-primary" disabled={premiseBusy} onClick={() => requestSelect(idea)}>{idea.status === 'selected' ? 'Re-select' : 'Select premise'}</button>
                          <button className="btn btn-sm" onClick={() => void saveIdeaText(idea)} disabled={!ideaDrafts[idea.id] || ideaDrafts[idea.id] === idea.text}>Save edit</button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <div className="divider" />
                <Field label="Write a custom premise" hint="Creates a selected idea authored by you.">
                  <div className="row" style={{ alignItems: 'flex-start' }}>
                    <textarea className="textarea grow" rows={2} value={customPremise} onChange={(e) => setCustomPremise(e.target.value)} placeholder="e.g. A disgraced courier must open a sealed gate before the order that hunts her can bury the truth…" />
                    <button className="btn" disabled={!customPremise.trim() || premiseBusy} onClick={() => { const v = customPremise.trim(); if (book.premise && book.premise !== v && !window.confirm('Replace the current premise with this custom premise?')) return; void savePremiseText(v); setCustomPremise(''); }}>Use custom premise</button>
                  </div>
                </Field>
                {rejectedIdeas.length > 0 && (
                  <details style={{ marginTop: 6 }}>
                    <summary className="small muted" style={{ cursor: 'pointer' }}>Earlier candidates ({rejectedIdeas.length})</summary>
                    <div className="col" style={{ gap: 4, marginTop: 6 }}>
                      {rejectedIdeas.map((i: any) => <div key={i.id} className="small muted panel-soft">{i.text} <StatusBadge status={i.status} /></div>)}
                    </div>
                  </details>
                )}
              </>
            )}
          </div>

          {/* Planning mode */}
          <div className="card card-pad">
            <div className="row-between" style={{ marginBottom: 8 }}>
              <div>
                <h2>Planning mode</h2>
                <div className="small muted">Switch anytime — chapters and outlines are kept.</div>
              </div>
              <div className="seg">
                <button className={book.planningMode === 'discovery' ? 'active' : ''} onClick={() => void setPlanningMode('discovery')}>Discovery</button>
                <button className={book.planningMode === 'outlined' ? 'active' : ''} onClick={() => void setPlanningMode('outlined')}>Outlined</button>
              </div>
            </div>
            {book.planningMode === 'discovery' ? (
              <div className="alert alert-info">Discovery writing: start from an opening and write forward. Chapter premise ideas are fresh possibilities conditioned on what has happened so far. Switch to outlined mode if you want an ending and arc milestones to steer future chapters.</div>
            ) : (
              <div className="col" style={{ gap: 14 }}>
                {outlineError ? <ErrorBox error={outlineError} /> : null}
                <div>
                  <div className="row-between" style={{ marginBottom: 6 }}>
                    <div><strong>Ending</strong> <span className="small muted">— select or write how the book ends.</span></div>
                    <div className="row">
                      <input className="input input-sm" style={{ width: 190 }} placeholder="Optional steer note" value={endingSteer} onChange={(e) => setEndingSteer(e.target.value)} />
                      <button className="btn btn-sm btn-teal" disabled={endingRun.status === 'streaming' || endingRun.status === 'connecting'} onClick={() => void genEndings()}>{endingRun.status === 'streaming' || endingRun.status === 'connecting' ? 'Generating…' : 'Generate endings'}</button>
                    </div>
                  </div>
                  {endingRunId && (
                    <div style={{ marginBottom: 8 }}>
                      <RunProgress runId={endingRunId} compact />
                      <div className="col" style={{ gap: 4, marginTop: 6 }}>
                        {endingRun.items.map((it, i) => <div key={i} className="panel-soft small">{it.item?.text}</div>)}
                      </div>
                    </div>
                  )}
                  {activeEnding ? (
                    <div className="panel-soft" style={{ borderColor: 'var(--accent)' }}>
                      <div className="row-between" style={{ marginBottom: 4 }}><span className="badge badge-ok">active ending</span><span className="tiny muted">updated {formatRelativeTime(activeEnding.updatedAt)}</span></div>
                      <textarea className="textarea" rows={3} value={endingEdit} onChange={(e) => setEndingEdit(e.target.value)} />
                      <div className="row" style={{ marginTop: 6 }}>
                        <button className="btn btn-sm btn-primary" disabled={outlineBusy || endingEdit.trim() === (activeEnding.contentMd ?? '').trim()} onClick={() => void saveEnding()}>Save ending</button>
                      </div>
                    </div>
                  ) : (
                    <div className="small muted" style={{ marginBottom: 8 }}>No ending selected yet. Generate candidates or write one below.</div>
                  )}
                  <div className="row" style={{ marginTop: 8, alignItems: 'flex-start' }}>
                    <textarea className="textarea grow" rows={2} placeholder="Write your own ending…" value={customEnding} onChange={(e) => setCustomEnding(e.target.value)} />
                    <button className="btn" disabled={outlineBusy || !customEnding.trim()} onClick={() => void createEnding()}>Use custom ending</button>
                  </div>
                  {endingOutlines.filter((o) => o.status === 'candidate').length > 0 && (
                    <div style={{ marginTop: 8 }}>
                      <div className="section-label" style={{ marginBottom: 4 }}>Ending candidates</div>
                      <div className="col" style={{ gap: 6 }}>
                        {endingOutlines.filter((o) => o.status === 'candidate').map((o: any) => (
                          <div key={o.id} className="panel-soft">
                            <div className="small">{o.contentMd}</div>
                            <div className="row" style={{ marginTop: 5 }}>
                              <button className="btn btn-sm" onClick={() => void activateOutline(o)}>Select ending</button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {endingOutlines.filter((o) => ['superseded', 'rejected'].includes(o.status)).length > 0 && (
                    <details style={{ marginTop: 6 }}><summary className="small muted" style={{ cursor: 'pointer' }}>Earlier endings</summary>
                      <div className="col" style={{ gap: 4, marginTop: 4 }}>{endingOutlines.filter((o) => ['superseded', 'rejected'].includes(o.status)).map((o: any) => <div key={o.id} className="small muted panel-soft">{o.contentMd}</div>)}</div>
                    </details>
                  )}
                </div>

                <div className="divider" style={{ margin: '4px 0' }} />
                <div>
                  <div className="row-between" style={{ marginBottom: 6 }}>
                    <div><strong>Arc outline</strong> <span className="small muted">— flexible milestones from the active ending.</span></div>
                    <div className="row">
                      <input className="input input-sm" style={{ width: 190 }} placeholder="Optional steer note" value={arcSteer} onChange={(e) => setArcSteer(e.target.value)} />
                      <button className="btn btn-sm btn-teal" disabled={!activeEnding || arcRun.status === 'streaming' || arcRun.status === 'connecting'} onClick={() => void genArc()}>{arcRun.status === 'streaming' || arcRun.status === 'connecting' ? 'Generating…' : 'Generate arc outline'}</button>
                    </div>
                  </div>
                  {arcRunId && (
                    <div style={{ marginBottom: 8 }}>
                      <RunProgress runId={arcRunId} compact />
                      <div className="col" style={{ gap: 4, marginTop: 6 }}>{arcRun.items.map((it, i) => <div key={i} className="panel-soft small"><strong>{it.item?.title}</strong> — {it.item?.summary}</div>)}</div>
                    </div>
                  )}
                  {activeArc && arcDraft ? (
                    <div className="panel-soft" style={{ borderColor: 'var(--accent)' }}>
                      <div className="row-between" style={{ marginBottom: 6 }}><span className="badge badge-ok">active arc</span><span className="tiny muted">updated {formatRelativeTime(activeArc.updatedAt)}</span></div>
                      <Field label="Ending"><textarea className="textarea" rows={2} value={arcDraft.ending ?? ''} onChange={(e) => setArcDraft({ ...arcDraft, ending: e.target.value })} /></Field>
                      <div className="section-label" style={{ marginBottom: 4 }}>Milestones ({(arcDraft.milestones ?? []).length}/20)</div>
                      <div className="col" style={{ gap: 6 }}>
                        {(arcDraft.milestones ?? []).map((m: any, i: number) => (
                          <div key={m.id ?? i} className="card card-pad" style={{ padding: 8 }}>
                            <div className="row" style={{ marginBottom: 4 }}>
                              <span className="tiny muted" style={{ width: 18 }}>{i + 1}.</span>
                              <input className="input input-sm grow" value={m.title} onChange={(e) => updateMilestone(i, { title: e.target.value })} />
                              <button className="btn btn-ghost btn-xs" onClick={() => moveMilestone(i, -1)} disabled={i === 0} title="Move up">↑</button>
                              <button className="btn btn-ghost btn-xs" onClick={() => moveMilestone(i, 1)} disabled={i === (arcDraft.milestones.length - 1)} title="Move down">↓</button>
                              <button className="btn btn-ghost btn-xs" onClick={() => removeMilestone(i)} title="Remove">✕</button>
                            </div>
                            <textarea className="textarea" rows={2} value={m.summary} onChange={(e) => updateMilestone(i, { summary: e.target.value })} />
                          </div>
                        ))}
                      </div>
                      <div className="row" style={{ marginTop: 6 }}>
                        <button className="btn btn-sm" onClick={addMilestone} disabled={(arcDraft.milestones ?? []).length >= 20}>+ Add milestone</button>
                      </div>
                      <Field label="Notes"><textarea className="textarea" rows={2} value={arcDraft.notes ?? ''} onChange={(e) => setArcDraft({ ...arcDraft, notes: e.target.value })} /></Field>
                      <button className="btn btn-sm btn-primary" disabled={outlineBusy} onClick={() => void saveArc()}>Save arc outline</button>
                    </div>
                  ) : (
                    <div className="small muted">No arc outline active yet. Generate one from your ending.</div>
                  )}
                  {arcOutlines.filter((o) => o.status === 'candidate').length > 0 && (
                    <div style={{ marginTop: 8 }}>
                      <div className="section-label" style={{ marginBottom: 4 }}>Arc candidates</div>
                      <div className="col" style={{ gap: 6 }}>
                        {arcOutlines.filter((o) => o.status === 'candidate').map((o: any) => (
                          <div key={o.id} className="panel-soft">
                            <div className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 130, overflow: 'hidden' }}>{o.contentMd}</div>
                            <button className="btn btn-sm" style={{ marginTop: 5 }} onClick={() => void activateOutline(o)}>Activate this arc</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Metadata + style guide */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 16, marginBottom: 16 }}>
        <div className="card card-pad">
          <h2 style={{ marginBottom: 8 }}>Book details</h2>
          {metaError ? <div style={{ marginBottom: 8 }}><ErrorBox error={metaError} /></div> : null}
          <Field label="Title"><input className="input" value={title} onChange={(e) => { setTitle(e.target.value); setMetaDirty(true); }} /></Field>
          <Field label="Author name"><input className="input" value={author} onChange={(e) => { setAuthor(e.target.value); setMetaDirty(true); }} /></Field>
          <div className="row">
            <div className="grow"><Field label="Target word count"><input className="input" type="number" min={1} value={targetWords} onChange={(e) => { setTargetWords(e.target.value); setMetaDirty(true); }} placeholder="e.g. 80000" /></Field></div>
            <div className="grow"><Field label="Target chapter count"><input className="input" type="number" min={1} value={targetChapters} onChange={(e) => { setTargetChapters(e.target.value); setMetaDirty(true); }} placeholder="e.g. 30" /></Field></div>
          </div>
          <Field label="Art style prompt" hint="Always included in cover and scene image prompts."><input className="input" value={artStyle} onChange={(e) => { setArtStyle(e.target.value); setMetaDirty(true); }} placeholder="e.g. moody painterly digital illustration, muted gold palette" /></Field>
          <button className="btn btn-primary" disabled={metaBusy || !metaDirty} onClick={() => void saveMeta()}>{metaBusy ? 'Saving…' : 'Save book details'}</button>
        </div>
        <div className="card card-pad">
          <h2 style={{ marginBottom: 8 }}>Style guide</h2>
          <div className="row">
            <div className="grow"><Field label="POV"><select className="select" value={style.pov ?? 'third_limited'} onChange={(e) => { setStyle({ ...style, pov: e.target.value }); setMetaDirty(true); }}><option value="first">First person</option><option value="third_limited">Third limited</option><option value="third_omniscient">Third omniscient</option><option value="second">Second person</option><option value="custom">Custom</option></select></Field></div>
            <div className="grow"><Field label="Tense"><select className="select" value={style.tense ?? 'past'} onChange={(e) => { setStyle({ ...style, tense: e.target.value }); setMetaDirty(true); }}><option value="past">Past</option><option value="present">Present</option><option value="custom">Custom</option></select></Field></div>
          </div>
          <div className="row">
            <div className="grow"><Field label="Genre"><input className="input" value={style.genre ?? ''} onChange={(e) => { setStyle({ ...style, genre: e.target.value }); setMetaDirty(true); }} /></Field></div>
            <div className="grow"><Field label="Tone"><input className="input" value={style.tone ?? ''} onChange={(e) => { setStyle({ ...style, tone: e.target.value }); setMetaDirty(true); }} /></Field></div>
          </div>
          <Field label="Prose rules" hint="One rule per line (e.g. 'No adverbs in dialogue tags')."><textarea className="textarea" rows={3} value={proseRules} onChange={(e) => { setProseRules(e.target.value); setMetaDirty(true); }} /></Field>
          <div className="row">
            <div className="grow"><Field label="Audience"><input className="input" value={style.audience ?? ''} onChange={(e) => { setStyle({ ...style, audience: e.target.value }); setMetaDirty(true); }} /></Field></div>
            <div className="grow"><Field label="Content limits"><input className="input" value={style.content_limits ?? ''} onChange={(e) => { setStyle({ ...style, content_limits: e.target.value }); setMetaDirty(true); }} /></Field></div>
          </div>
          <Field label="Custom style notes"><textarea className="textarea" rows={2} value={style.custom_notes ?? ''} onChange={(e) => { setStyle({ ...style, custom_notes: e.target.value }); setMetaDirty(true); }} /></Field>
          <button className="btn btn-primary" disabled={metaBusy || !metaDirty} onClick={() => void saveMeta()}>{metaBusy ? 'Saving…' : 'Save style guide'}</button>
        </div>
      </div>

      {/* Chapters */}
      <div className="card card-pad">
        <div className="row-between" style={{ marginBottom: 10 }}>
          <div>
            <h2>Chapters</h2>
            <div className="small muted">Append chapters at the branch head, fork alternatives, or open a chapter to write. {activeBook?.branches?.length > 1 ? 'Branches are isolated save slots and never merge.' : ''}</div>
          </div>
          <div className="row">
            <button className="btn" onClick={() => setForkTarget({ orderIndex: 0 })}>Branch from beginning</button>
            <button className="btn btn-primary" onClick={() => openTab(bookId, 'write', { branchId, query: { new: '1' } })}>+ Plan next chapter</button>
          </div>
        </div>
        {chapters.length === 0 ? (
          <div className="empty">
            <h3>No chapters yet</h3>
            <p className="muted">Plan chapter 1 from an idea, or write your own chapter premise.</p>
            <button className="btn btn-primary" onClick={() => openTab(bookId, 'write', { branchId, query: { new: '1' } })}>Plan chapter 1</button>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead><tr><th>#</th><th>Title &amp; premise</th><th>Status</th><th>Words</th><th>Memory</th><th>Review</th><th /></tr></thead>
              <tbody>
                {chapters.map((c: any) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 700 }}>{c.orderIndex}</td>
                    <td style={{ maxWidth: 460 }}>
                      <div style={{ fontWeight: 600 }}>{c.title || <span className="muted">Untitled chapter</span>}</div>
                      <div className="small muted" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{c.premise || 'No premise'}</div>
                    </td>
                    <td><StatusBadge status={c.status} /></td>
                    <td>{c.activeRevisionId ? c.wordCount.toLocaleString() : <span className="muted">—</span>}</td>
                    <td><StatusBadge status={c.memory?.state ?? 'none'} /></td>
                    <td>{c.pendingProposals || c.memory?.pendingChangeSets ? <span className="badge badge-accent">{c.pendingProposals + (c.memory?.pendingChangeSets ?? 0)} pending</span> : <span className="muted small">—</span>}</td>
                    <td>
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn btn-sm btn-primary" onClick={() => openTab(bookId, 'write', { branchId, chapterId: c.id })}>Open</button>
                        <button className="btn btn-sm" onClick={() => setForkTarget({ chapter: c })} title="Fork an isolated branch from this chapter">Branch…</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirmReplace && (
        <ConfirmDialog
          title="Replace current premise?"
          message={`The current premise will be superseded by this candidate:\n\n"${confirmReplace.idea.text}"`}
          confirmLabel="Select and replace"
          busy={premiseBusy}
          onConfirm={() => void selectIdea(confirmReplace.idea)}
          onCancel={() => setConfirmReplace(null)}
        />
      )}
      {showOverlay && cover?.active && (
        <OverlayEditor
          bookId={bookId}
          cover={cover}
          book={book}
          onClose={() => setShowOverlay(false)}
          onSaved={() => void qc.invalidateQueries({ queryKey: ['cover', bookId] })}
        />
      )}
      {showRegen && (
        <Modal
          title="Regenerate cover artwork"
          onClose={() => setShowRegen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setShowRegen(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void generateCover(regenPrompt, regenNegative)}>Generate new artwork</button>
            </>
          }
        >
          <div className="alert alert-warn" style={{ marginBottom: 10 }}>
            This replaces the active art with a newly generated image. Previous art and compositions stay in cover history. If a paid provider is configured, this will incur a charge; no automatic retries are made.
          </div>
          <Field label="Art prompt" hint="Constraints (textless, negative space, no lettering) are enforced server-side even if removed here.">
            <textarea className="textarea" rows={5} value={regenPrompt} onChange={(e) => setRegenPrompt(e.target.value)} />
          </Field>
          <Field label="Negative prompt"><textarea className="textarea" rows={2} value={regenNegative} onChange={(e) => setRegenNegative(e.target.value)} /></Field>
        </Modal>
      )}
      {forkTarget && (
        <ForkModal
          bookId={bookId}
          branchId={branchId}
          chapter={forkTarget.chapter}
          orderIndex={forkTarget.orderIndex}
          onClose={() => setForkTarget(null)}
          onDone={(newBranchId) => {
            setForkTarget(null);
            setBranch(newBranchId);
          }}
        />
      )}
      {showExport && <ExportModal bookId={bookId} branchId={branchId} chapters={chapters} onClose={() => setShowExport(false)} />}
    </div>
  );
}
