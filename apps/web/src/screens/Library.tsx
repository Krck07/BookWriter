import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatBytes, formatRelativeTime } from '../lib/api';
import { navigate, useApp } from '../lib/context';
import { ConfirmDialog, ErrorBox, Field, Loading, Modal } from '../components/common';

export function Library() {
  const { info, books, booksLoading, refreshBooks, openTab, toast } = useApp();
  const qc = useQueryClient();
  const [showNew, setShowNew] = useState(false);
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const backups = useQuery({ queryKey: ['backups'], queryFn: () => api('GET', '/api/maintenance/backups') });

  const createBook = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api('POST', '/api/books', { title: title.trim() || 'Untitled Book', authorName: author.trim() || undefined });
      await refreshBooks();
      setShowNew(false);
      setTitle('');
      setAuthor('');
      toast('Book created — start by building its world', 'ok');
      openTab(res.book.id, 'world', { branchId: res.book.branches[0].id });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const deleteBook = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await api('DELETE', `/api/books/${deleteTarget.id}`);
      setDeleteTarget(null);
      await refreshBooks();
      await qc.invalidateQueries();
      toast('Book deleted', 'ok');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const latestBackup = backups.data?.backups?.[0];

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Library</h1>
          <div className="page-sub">Your private shelf. Each book has its own world, canon, branches and cast.</div>
        </div>
        <div className="row">
          <button className="btn" onClick={() => navigate('/settings')}>Settings</button>
          <button className="btn btn-primary" onClick={() => setShowNew(true)}>+ New book</button>
        </div>
      </div>
      <div className="row" style={{ marginBottom: 18, gap: 8 }}>
        <span className="chip" title={info.libraryPath}>📁 {info.libraryPath}</span>
        <span className="chip">Backups: {latestBackup ? `${latestBackup.name} (${formatBytes(latestBackup.sizeBytes)}, ${formatRelativeTime(latestBackup.modifiedAt)})` : 'none yet'}</span>
        <span className="chip">v{info.version}</span>
        {info.allowMock && <span className="chip">dev / mock available</span>}
      </div>
      {booksLoading ? (
        <Loading label="Loading books…" />
      ) : books.length === 0 ? (
        <div className="empty" style={{ padding: '60px 24px' }}>
          <h2 style={{ marginBottom: 8 }}>Your library is empty</h2>
          <p className="muted" style={{ maxWidth: 480, margin: '0 auto 16px' }}>
            Start with a title. Then shape a world — seed it from a rough overview with AI, mould it on the staging board, and commit it to canon before you write.
          </p>
          <button className="btn btn-primary" onClick={() => setShowNew(true)}>Create your first book</button>
        </div>
      ) : (
        <div className="library-grid">
          {books.map((b: any) => (
            <div key={b.id} className="book-card" onClick={() => openTab(b.id, b.worldCommitted ? 'book' : 'world')}>
              <div className="book-cover">
                {b.cover?.coverUrl || b.cover?.artUrl ? (
                  <img src={b.cover.coverUrl || b.cover.artUrl} alt={`${b.title} cover`} />
                ) : (
                  <>
                    <div style={{ fontSize: 10.5, letterSpacing: '0.14em', textTransform: 'uppercase', opacity: 0.75 }}>{b.worldCommitted ? (b.planningMode === 'outlined' ? 'Outlined' : 'Discovery') : 'Draft world'}</div>
                    <div style={{ fontFamily: 'var(--font-serif)', fontSize: 22, lineHeight: 1.15, fontWeight: 700 }}>{b.title}</div>
                    <div style={{ fontFamily: 'var(--font-serif)', fontSize: 12.5, opacity: 0.8 }}>{b.authorName || 'Untitled author'}</div>
                  </>
                )}
              </div>
              <div style={{ padding: '9px 2px 0' }}>
                <div className="row-between" style={{ alignItems: 'flex-start' }}>
                  <div className="grow">
                    <strong style={{ fontFamily: 'var(--font-serif)', fontSize: 16 }}>{b.title}</strong>
                    <div className="tiny muted">{b.authorName || 'No author yet'}</div>
                  </div>
                  <button
                    className="btn btn-ghost btn-xs"
                    title="Delete book"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteTarget(b);
                    }}
                  >
                    ✕
                  </button>
                </div>
                <div className="small muted" style={{ marginTop: 5, minHeight: 34, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {b.premise || (b.worldCommitted ? 'No premise yet.' : 'World in draft — commit to canon to begin planning.')}
                </div>
                <div className="row" style={{ marginTop: 8, gap: 5 }}>
                  <span className={`badge ${b.worldCommitted ? 'badge-ok' : 'badge-gold'}`}>{b.worldCommitted ? 'Canon world' : 'World draft'}</span>
                  <span className="badge badge-neutral">{b.chapterCount} ch</span>
                  <span className="badge badge-neutral">{Number(b.wordCount || 0).toLocaleString()} words</span>
                  {b.branchCount > 1 && <span className="badge badge-purple">{b.branchCount} branches</span>}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {showNew && (
        <Modal
          title="New book"
          onClose={() => setShowNew(false)}
          footer={
            <>
              <button className="btn" onClick={() => setShowNew(false)} disabled={busy}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void createBook()} disabled={busy}>{busy ? 'Creating…' : 'Create book'}</button>
            </>
          }
        >
          {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
          <Field label="Title" hint="You can change everything later.">
            <input className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Untitled Book" onKeyDown={(e) => { if (e.key === 'Enter' && !busy) void createBook(); }} />
          </Field>
          <Field label="Author name" hint="Used on the cover and in exports.">
            <input className="input" value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Optional" />
          </Field>
          <div className="hint">Next: build the world (seed with AI or start manually), then commit it to canon.</div>
        </Modal>
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={`Delete "${deleteTarget.title}"?`}
          message="This permanently deletes the book, its branches, canon, chapters, revisions, image metadata and pending proposals, and removes its image and export files from disk. This cannot be undone."
          confirmLabel="Delete book"
          danger
          busy={busy}
          onConfirm={() => void deleteBook()}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
