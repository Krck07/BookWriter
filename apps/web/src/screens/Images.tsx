import React, { useMemo, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatDate, formatRelativeTime } from '../lib/api';
import { useApp } from '../lib/context';
import { Badge, ErrorBox, Loading, Modal, StatusBadge, Tabs } from '../components/common';

function ImageCard({ img, chapterTitle, blockIds, onOpen, onChanged }: { img: any; chapterTitle?: string; blockIds?: Set<string> | null; onOpen: (img: any) => void; onChanged: () => void }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const unattached = img.kind === 'scene_insert' && img.anchor?.blockId && blockIds && !blockIds.has(img.anchor.blockId);
  const act = async (key: string, fn: () => Promise<any>, msg: string) => {
    setBusy(key);
    try {
      await fn();
      toast(msg, 'ok');
      onChanged();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const cancelPending = async () => {
    if (!img.jobId) return;
    try {
      const job = await api('GET', `/api/jobs/${img.jobId}`);
      if (job.runId) await api('POST', `/api/runs/${job.runId}/cancel`);
      else await api('POST', `/api/jobs/${img.jobId}/cancel`);
      toast('Cancellation requested', 'ok');
      onChanged();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const pending = img.status === 'queued' || img.status === 'running';
  return (
    <div className="card" style={{ overflow: 'hidden', opacity: img.archivedAt ? 0.72 : 1 }}>
      <div className="thumb" style={{ borderRadius: 0, border: 'none', borderBottom: '1px solid var(--border)', background: '#1c1815', cursor: 'pointer' }} onClick={() => onOpen(img)}>
        {img.url ? <img src={img.url} alt={img.prompt || 'Scene image'} /> : pending ? <span className="spinner" style={{ width: 22, height: 22, borderTopColor: '#e9c7ad', borderColor: 'rgba(255,255,255,0.25)' }} /> : img.kind === 'cover_final' ? <span className="small" style={{ color: '#ddd' }}>Cover final</span> : <span className="small" style={{ color: '#c9bdb0' }}>{img.status}</span>}
      </div>
      <div style={{ padding: 10 }}>
        <div className="row" style={{ gap: 4 }}>
          <Badge color={img.kind === 'cover_final' || img.kind === 'cover_art' ? 'teal' : 'accent'}>{img.kind.replace(/_/g, ' ')}</Badge>
          <StatusBadge status={img.archivedAt ? 'archived' : img.status} />
          {unattached && <Badge color="gold">unattached</Badge>}
        </div>
        <div className="small" style={{ marginTop: 5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{img.prompt || '(no prompt)'}</div>
        <div className="tiny muted" style={{ marginTop: 4 }}>{chapterTitle ? `${chapterTitle} · ` : ''}{img.provider}{img.model ? ` / ${img.model}` : ''} · {formatRelativeTime(img.createdAt)}</div>
        {img.status === 'failed' && img.error?.message && <div className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>{img.error.message}</div>}
        <div className="row" style={{ marginTop: 7 }}>
          {pending && <button className="btn btn-xs btn-danger" onClick={() => void cancelPending()}>Cancel</button>}
          {img.status === 'completed' && img.kind === 'scene_insert' && !img.archivedAt && (
            <button className="btn btn-xs" disabled={!!busy} onClick={() => void act('act', () => api('POST', `/api/images/${img.id}/activate`), 'Image activated')}>Set active</button>
          )}
          {img.status === 'completed' && img.kind === 'scene_insert' && !img.archivedAt && (
            <button className="btn btn-xs" disabled={!!busy} onClick={() => void act('arch', () => api('POST', `/api/images/${img.id}/archive`), 'Image archived')}>Archive</button>
          )}
          {img.url && <a className="btn btn-xs btn-ghost" href={img.url} target="_blank" rel="noreferrer">Open</a>}
        </div>
      </div>
    </div>
  );
}

export function Images({ bookId, branchId }: { bookId: string; branchId: string }) {
  const { toast, openTab } = useApp();
  const qc = useQueryClient();
  const [tab, setTab] = useState('all');
  const [statusFilter, setStatusFilter] = useState('');
  const [chapterFilter, setChapterFilter] = useState('');
  const [detail, setDetail] = useState<any | null>(null);

  const imagesQuery = useQuery({ queryKey: ['images', bookId, 'all'], queryFn: () => api('GET', `/api/books/${bookId}/images?includeArchived=1`), refetchInterval: (q: any) => ((q.state.data?.images ?? []).some((i: any) => ['queued', 'running'].includes(i.status)) ? 1500 : false) as any });
  const coverQuery = useQuery({ queryKey: ['cover', bookId], queryFn: () => api('GET', `/api/books/${bookId}/cover`) });
  const chaptersQuery = useQuery({ queryKey: ['chapters', bookId, branchId], queryFn: () => api('GET', `/api/books/${bookId}/branches/${branchId}/chapters`) });
  const chapters: any[] = chaptersQuery.data?.chapters ?? [];
  const images: any[] = imagesQuery.data?.images ?? [];
  const cover = coverQuery.data;

  const chapterIdsWithImages = useMemo(() => [...new Set(images.filter((i: any) => i.kind === 'scene_insert' && i.chapterId).map((i: any) => i.chapterId as string))], [images]);
  const chapterDetailQueries = useQueries({
    queries: chapterIdsWithImages.map((cid) => ({
      queryKey: ['chapter', cid],
      queryFn: () => api('GET', `/api/books/${bookId}/branches/${branchId}/chapters/${cid}`),
      staleTime: 5000,
    })),
  });
  const blockIdsByChapter = useMemo(() => {
    const map: Record<string, Set<string>> = {};
    chapterDetailQueries.forEach((q, idx) => {
      const cid = chapterIdsWithImages[idx];
      const ch = q.data?.chapter;
      if (cid && ch) map[cid] = new Set((ch.activeRevision?.docJson ?? []).map((b: any) => b.id));
    });
    return map;
  }, [chapterDetailQueries.map((q) => q.data?.chapter?.activeRevisionId).join(',')]);
  const chapterTitle = (id: string | null) => (id ? chapters.find((c) => c.id === id)?.title || `Chapter ${chapters.find((c) => c.id === id)?.orderIndex ?? ''}` : '');

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['images', bookId] });
    void qc.invalidateQueries({ queryKey: ['cover', bookId] });
    void qc.invalidateQueries({ queryKey: ['chapter'] });
  };

  let sceneImages = images.filter((i: any) => i.kind === 'scene_insert');
  if (chapterFilter) sceneImages = sceneImages.filter((i: any) => i.chapterId === chapterFilter);
  if (statusFilter) sceneImages = sceneImages.filter((i: any) => i.status === statusFilter);
  const activeFiltered = tab === 'archived' ? sceneImages.filter((i: any) => i.archivedAt) : sceneImages.filter((i: any) => !i.archivedAt);
  const coverArt = images.filter((i: any) => i.kind === 'cover_art');
  const coverFinal = images.filter((i: any) => i.kind === 'cover_final');

  const setActiveComposition = async (imgId: string) => {
    try {
      await api('POST', `/api/images/${imgId}/activate`);
      toast('Active cover updated', 'ok');
      refresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  return (
    <div className="page" style={{ maxWidth: 1280 }}>
      <div className="page-header">
        <div>
          <h1>Images</h1>
          <div className="page-sub">Generated cover art, cover compositions and scene illustrations. Files live in your library assets folder and are served only to this app.</div>
        </div>
        <div className="row">
          <button className="btn" onClick={() => openTab(bookId, 'book', { branchId })}>Book cover settings</button>
          <button className="btn" onClick={() => void imagesQuery.refetch()}>Refresh</button>
        </div>
      </div>

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="row-between" style={{ marginBottom: 10 }}>
          <div>
            <h2>Cover</h2>
            <div className="small muted">Edit typography on the Book tab — overlay changes re-render the final cover without regenerating the artwork.</div>
          </div>
          {cover?.active && <button className="btn btn-sm btn-primary" onClick={() => openTab(bookId, 'book', { branchId })}>Edit cover on Book tab</button>}
        </div>
        {cover?.status?.state === 'generating' && <div className="alert alert-info" style={{ marginBottom: 8 }}>Cover is generating… progress is visible on the Book tab.</div>}
        {cover?.status?.state === 'failed' && <div className="alert alert-error" style={{ marginBottom: 8 }}>Last cover generation failed: {cover.status.error?.message || 'Unknown error'}</div>}
        {cover?.status?.state === 'not_configured' && <div className="alert alert-warn" style={{ marginBottom: 8 }}>No image provider is configured. Set one up in Settings → Embeddings &amp; images.</div>}
        {cover?.active ? (
          <div className="row" style={{ alignItems: 'flex-start', gap: 18 }}>
            <div className="cover-frame" style={{ width: 190, flex: '0 0 190px' }}>
              <img src={cover.active.coverUrl || cover.active.artUrl} alt="Active cover" />
            </div>
            <div className="grow">
              <div className="row" style={{ gap: 6 }}>
                <Badge color="ok">active composition</Badge>
                <span className="badge badge-neutral">{cover.active.preset.replace(/_/g, ' ')}</span>
              </div>
              <div style={{ fontFamily: 'var(--font-serif)', fontSize: 20, fontWeight: 700, marginTop: 6 }}>{cover.active.title}</div>
              {cover.active.subtitle && <div className="small muted">{cover.active.subtitle}</div>}
              <div className="small muted">by {cover.active.author || 'Unknown author'} · updated {formatRelativeTime(cover.active.updatedAt)}</div>
              <div className="tiny muted" style={{ marginTop: 4 }}>Art: {cover.active.art?.provider} / {cover.active.art?.model || '—'} · {cover.active.art?.width}×{cover.active.art?.height}</div>
              {cover.history.compositions.length > 1 && (
                <>
                  <div className="section-label" style={{ margin: '12px 0 5px' }}>Cover history (click to activate)</div>
                  <div className="row" style={{ gap: 8 }}>
                    {cover.history.compositions.map((c: any) => (
                      <button key={c.id} title={`${c.title} · ${c.preset}`} onClick={() => c.renderedImageId && void setActiveComposition(c.renderedImageId)} style={{ padding: 0, border: c.isActive ? '2px solid var(--accent)' : '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', width: 62, cursor: 'pointer', background: 'none' }}>
                        {c.coverUrl ? <img src={c.coverUrl} alt={c.title} style={{ width: '100%', display: 'block' }} /> : null}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <details style={{ marginTop: 10 }}>
                <summary className="small muted" style={{ cursor: 'pointer' }}>Cover art &amp; render history ({coverArt.length} art, {coverFinal.length} finals)</summary>
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  {coverArt.slice(0, 8).map((img: any) => (
                    <div key={img.id} className="thumb" style={{ width: 90, aspectRatio: '2 / 3', cursor: 'pointer' }} onClick={() => setDetail(img)}>
                      {img.url ? <img src={img.url} alt="" /> : null}
                    </div>
                  ))}
                </div>
              </details>
            </div>
          </div>
        ) : (
          <div className="empty">
            <h3>No cover yet</h3>
            <p className="muted">Select a premise or use “Generate cover” on the Book tab.</p>
          </div>
        )}
      </div>

      <Tabs
        tabs={[
          { id: 'all', label: `Scene inserts (${sceneImages.filter((i: any) => !i.archivedAt).length})` },
          { id: 'archived', label: `Archived (${sceneImages.filter((i: any) => i.archivedAt).length})` },
        ]}
        value={tab}
        onChange={setTab}
      />
      <div className="row" style={{ marginBottom: 12 }}>
        <select className="select select-sm" style={{ width: 160 }} value={chapterFilter} onChange={(e) => setChapterFilter(e.target.value)}>
          <option value="">All chapters</option>
          {chapters.map((c: any) => <option key={c.id} value={c.id}>Ch. {c.orderIndex}: {c.title || 'Untitled'}</option>)}
        </select>
        <select className="select select-sm" style={{ width: 150 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="">All statuses</option>
          <option value="completed">Completed</option>
          <option value="queued">Queued</option>
          <option value="running">Running</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>
      {imagesQuery.isLoading ? <Loading /> : activeFiltered.length === 0 ? (
        <div className="empty">
          <h3>No scene images here</h3>
          <p className="muted">Open a chapter in the Write tab, select a block and choose “Insert image…” to generate one.</p>
        </div>
      ) : (
        <div className="gallery-grid">
          {activeFiltered.map((img: any) => (
            <ImageCard key={img.id} img={img} chapterTitle={chapterTitle(img.chapterId)} blockIds={img.chapterId && blockIdsByChapter[img.chapterId] ? blockIdsByChapter[img.chapterId] : null} onOpen={setDetail} onChanged={refresh} />
          ))}
        </div>
      )}

      {detail && (
        <Modal
          title={detail.kind.replace(/_/g, ' ')}
          size="lg"
          onClose={() => setDetail(null)}
          footer={
            <>
              {detail.url && <a className="btn" href={detail.url} target="_blank" rel="noreferrer">Open file</a>}
              {detail.kind === 'scene_insert' && detail.chapterId && <button className="btn" onClick={() => { openTab(bookId, 'write', { branchId, chapterId: detail.chapterId }); setDetail(null); }}>Open chapter</button>}
              <button className="btn btn-primary" onClick={() => setDetail(null)}>Close</button>
            </>
          }
        >
          {detail.url && <div className="thumb" style={{ aspectRatio: 'auto', marginBottom: 10 }}><img src={detail.url} alt="" style={{ maxHeight: 440, objectFit: 'contain' }} /></div>}
          <div className="small"><strong>Prompt:</strong> {detail.prompt || '—'}</div>
          {detail.negativePrompt && <div className="small" style={{ marginTop: 5 }}><strong>Negative prompt:</strong> {detail.negativePrompt}</div>}
          <div className="row" style={{ marginTop: 8, gap: 5 }}>
            <Badge color="neutral">{detail.provider}</Badge>
            {detail.model && <Badge color="neutral">{detail.model}</Badge>}
            {detail.width && <Badge color="neutral">{detail.width}×{detail.height}</Badge>}
            <StatusBadge status={detail.archivedAt ? 'archived' : detail.status} />
          </div>
          <div className="tiny muted" style={{ marginTop: 6 }}>Created {formatDate(detail.createdAt)}{detail.completedAt ? ` · completed ${formatDate(detail.completedAt)}` : ''}</div>
          {detail.usage && Object.keys(detail.usage).length > 0 && <div className="tiny muted" style={{ marginTop: 3 }}>Usage: {JSON.stringify(detail.usage)}</div>}
          {detail.anchor && <div className="tiny muted" style={{ marginTop: 3 }}>Anchor: after block {detail.anchor.blockId}</div>}
          {detail.error && <div className="alert alert-error" style={{ marginTop: 8 }}>{detail.error.message || JSON.stringify(detail.error)}</div>}
          {detail.filePath && <div className="tiny muted" style={{ marginTop: 4 }}>Asset: {detail.filePath}</div>}
        </Modal>
      )}
    </div>
  );
}
