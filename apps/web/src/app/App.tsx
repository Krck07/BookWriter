import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AppProvider, navigate, useApp, type Screen } from '../lib/context';
import { api, formatDate } from '../lib/api';
import { Loading, StatusBadge } from '../components/common';
import { Onboarding } from '../screens/Onboarding';
import { Library } from '../screens/Library';
import { World } from '../screens/World';
import { Book } from '../screens/Book';
import { Write } from '../screens/Write';
import { Review } from '../screens/Review';
import { Images } from '../screens/Images';
import { Settings } from '../screens/Settings';

function JobsIndicator() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const runsQuery = useQuery({
    queryKey: ['runs', 'active-indicator'],
    queryFn: () => api('GET', '/api/runs?limit=15'),
    refetchInterval: 2500,
  });
  const active = (runsQuery.data?.runs ?? []).filter((r: any) => ['queued', 'running'].includes(r.status));
  const recent = (runsQuery.data?.runs ?? []).slice(0, 6);
  const prevCount = useRef(active.length);
  useEffect(() => {
    if (prevCount.current > active.length) {
      void qc.invalidateQueries();
    }
    prevCount.current = active.length;
  }, [active.length, qc]);

  const cancel = async (runId: string) => {
    try {
      await api('POST', `/api/runs/${runId}/cancel`);
    } catch {
      /* ignore */
    }
    void qc.invalidateQueries({ queryKey: ['runs'] });
  };

  return (
    <div style={{ position: 'relative' }}>
      <button className="topbar-btn" onClick={() => setOpen((o) => !o)} title="Background activity">
        {active.length > 0 ? <span className="spinner" style={{ borderTopColor: '#f0c9ae', borderColor: 'rgba(255,255,255,0.25)' }} /> : <span className="dot ok" style={{ background: '#8fb39b' }} />}
        {active.length > 0 ? `${active.length} active` : 'Idle'}
      </button>
      {open && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 40 }} onClick={() => setOpen(false)} />
          <div className="card" style={{ position: 'absolute', right: 0, top: 40, width: 380, zIndex: 50, padding: 12, color: 'var(--ink)' }}>
            <div className="section-label" style={{ marginBottom: 6 }}>Active runs</div>
            {active.length === 0 && <div className="muted small">No background jobs running.</div>}
            {active.map((r: any) => (
              <div key={r.id} className="row-between panel-soft" style={{ marginBottom: 6 }}>
                <div>
                  <div className="small"><strong>{r.task}</strong> <StatusBadge status={r.status} /></div>
                  <div className="tiny muted">{r.model || r.provider} · {formatDate(r.createdAt)}</div>
                </div>
                <button className="btn btn-sm btn-danger" onClick={() => cancel(r.id)}>Stop</button>
              </div>
            ))}
            <div className="section-label" style={{ margin: '10px 0 6px' }}>Recent runs</div>
            {recent.map((r: any) => (
              <div key={r.id} className="row-between" style={{ padding: '4px 0', borderTop: '1px dashed var(--border)' }}>
                <div className="small">
                  {r.task} <span className="muted">({r.model || r.provider})</span>
                </div>
                <StatusBadge status={r.status} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function TopBar() {
  const { books, route, activeBook, branchId, setBranch, openTab, inboxCount } = useApp();
  return (
    <div className="topbar">
      <div className="brand" onClick={() => navigate('/library')}>
        <span className="brand-mark">B</span> BookWriter
      </div>
      <select
        className="topbar-select"
        value={route.bookId ?? ''}
        onChange={(e) => {
          if (e.target.value === '') navigate('/library');
          else openTab(e.target.value, 'book');
        }}
        aria-label="Current book"
      >
        <option value="">Select a book…</option>
        {books.map((b) => (
          <option key={b.id} value={b.id}>
            {b.title}
          </option>
        ))}
      </select>
      {activeBook && route.screen !== 'book' && route.screen !== 'world' && route.screen !== 'write' && route.screen !== 'review' && route.screen !== 'images' ? null : null}
      {activeBook && branchId && (
        <select className="topbar-select" value={branchId} onChange={(e) => setBranch(e.target.value)} aria-label="Active branch" style={{ maxWidth: 170 }}>
          {activeBook.branches.map((b: any) => (
            <option key={b.id} value={b.id}>
              {b.isMain ? 'Main' : b.name} · {b.chapterCount} ch
            </option>
          ))}
        </select>
      )}
      <div className="topbar-spacer" />
      {inboxCount > 0 && (
        <button className="topbar-btn" onClick={() => route.bookId && openTab(route.bookId, 'review', { branchId: branchId ?? undefined })}>
          Review <span className="topbar-badge">{inboxCount}</span>
        </button>
      )}
      <JobsIndicator />
      <button className="topbar-btn" onClick={() => navigate('/settings')}>
        Settings
      </button>
    </div>
  );
}

function LeftNav() {
  const { route, activeBook, branchId, openTab, inboxCount, activeBookLoading } = useApp();
  if (!activeBook || !branchId) return null;
  if (route.screen === 'library' || route.screen === 'settings' || route.screen === 'onboarding') return null;
  const items: Array<{ id: Screen; label: string; icon: string; badge?: number }> = [
    { id: 'world', label: 'World', icon: '◈' },
    { id: 'book', label: 'Book', icon: '▤' },
    { id: 'write', label: 'Write', icon: '✎' },
    { id: 'review', label: 'Review Inbox', icon: '✓', badge: inboxCount },
    { id: 'images', label: 'Images', icon: '▧' },
  ];
  return (
    <div className="leftnav">
      <div className="nav-section">Workspace</div>
      {items.map((it) => (
        <button key={it.id} className={`nav-item ${route.screen === it.id ? 'active' : ''}`} onClick={() => openTab(activeBook.id, it.id, { branchId })}>
          <span aria-hidden="true" style={{ width: 16, textAlign: 'center', opacity: 0.8 }}>{it.icon}</span>
          {it.label}
          {it.badge ? <span className="nav-count hot">{it.badge}</span> : null}
        </button>
      ))}
      <div style={{ flex: 1 }} />
      <div className="nav-section">Library</div>
      <button className="nav-item" onClick={() => navigate('/library')}>
        <span aria-hidden="true" style={{ width: 16, textAlign: 'center', opacity: 0.8 }}>⌂</span> All books
      </button>
      <div className="tiny" style={{ padding: '8px 10px', color: '#7d7166' }}>
        {activeBook.branches.length > 1 ? `${activeBook.branches.length} branches · no merging` : 'Main branch'}
      </div>
    </div>
  );
}

function Toasts() {
  const { toasts, dismissToast } = useApp();
  if (!toasts.length) return null;
  return (
    <div className="toast-wrap">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => dismissToast(t.id)} role="status">
          <span>{t.kind === 'error' ? '⚠' : t.kind === 'ok' ? '✓' : 'ℹ'}</span>
          <span style={{ flex: 1 }}>{t.message}</span>
        </div>
      ))}
    </div>
  );
}

function Router() {
  const { route, activeBook, branchId, activeBookLoading, info } = useApp();
  if (route.screen === 'onboarding') return <Onboarding />;
  if (route.screen === 'library') return <Library />;
  if (route.screen === 'settings') return <Settings />;
  if (!route.bookId) {
    navigate('/library');
    return null;
  }
  if (activeBookLoading && !activeBook) return <Loading label="Loading book…" />;
  if (!activeBook || !branchId) {
    return (
      <div className="page-narrow">
        <div className="empty">
          <h3>Book not found</h3>
          <button className="btn btn-primary" onClick={() => navigate('/library')}>Back to library</button>
        </div>
      </div>
    );
  }
  switch (route.screen) {
    case 'world':
      return <World bookId={route.bookId} branchId={branchId} />;
    case 'book':
      return <Book bookId={route.bookId} branchId={branchId} />;
    case 'write':
      return <Write bookId={route.bookId} branchId={branchId} chapterId={route.chapterId} />;
    case 'review':
      return <Review bookId={route.bookId} branchId={branchId} />;
    case 'images':
      return <Images bookId={route.bookId} branchId={branchId} />;
    default:
      return null;
  }
}

function Shell() {
  const { route } = useApp();
  const bare = route.screen === 'onboarding';
  return (
    <div className="app-shell">
      {!bare && <TopBar />}
      <div className="workspace">
        {!bare && <LeftNav />}
        <div className="main scroll-thin" id="main-scroll">
          <Router />
        </div>
      </div>
      <Toasts />
    </div>
  );
}

export function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
