import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ensureSession, errorMessage } from './api';

export type Screen = 'library' | 'onboarding' | 'world' | 'book' | 'write' | 'review' | 'images' | 'settings';

export interface Route {
  screen: Screen;
  bookId?: string;
  chapterId?: string;
  params: URLSearchParams;
  raw: string;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '') || '/library';
  const [pathPart, queryPart = ''] = raw.split('?');
  const params = new URLSearchParams(queryPart);
  const segs = pathPart.split('/').filter(Boolean);
  if (segs[0] === 'onboarding') return { screen: 'onboarding', params, raw };
  if (segs[0] === 'settings') return { screen: 'settings', params, raw };
  if (segs[0] === 'book' && segs[1]) {
    const bookId = decodeURIComponent(segs[1]);
    const tab = segs[2];
    if (tab === 'write') return { screen: 'write', bookId, chapterId: segs[3] ? decodeURIComponent(segs[3]) : undefined, params, raw };
    if (tab === 'book') return { screen: 'book', bookId, params, raw };
    if (tab === 'review') return { screen: 'review', bookId, params, raw };
    if (tab === 'images') return { screen: 'images', bookId, params, raw };
    return { screen: 'world', bookId, params, raw };
  }
  return { screen: 'library', params, raw };
}

export function navigate(path: string) {
  const target = path.startsWith('#') ? path : `#${path}`;
  if (window.location.hash === target) return;
  window.location.hash = target;
}

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'ok' | 'error';
}

interface AppContextValue {
  info: any;
  route: Route;
  books: any[];
  booksLoading: boolean;
  activeBook: any | null;
  activeBookLoading: boolean;
  branchId: string | null;
  setBranch: (branchId: string) => void;
  openTab: (bookId: string, tab: Screen, opts?: { branchId?: string; chapterId?: string; query?: Record<string, string> }) => void;
  refreshBooks: () => void;
  refreshBook: () => void;
  inboxCount: number;
  toasts: Toast[];
  toast: (message: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
  setInfo: (info: any) => void;
  reloadInfo: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}

function getStoredBranch(bookId: string): string | null {
  try {
    return localStorage.getItem(`bw.branch.${bookId}`);
  } catch {
    return null;
  }
}

function storeBranch(bookId: string, branchId: string) {
  try {
    localStorage.setItem(`bw.branch.${bookId}`, branchId);
  } catch {
    /* ignore */
  }
  void api('PUT', '/api/settings/app', { ui_preferences: { lastBranchByBook: { [bookId]: branchId }, lastBookId: bookId } }).catch(() => {});
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [info, setInfo] = useState<any>(null);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastIdRef = React.useRef(1);

  const toast = useCallback((message: string, kind: Toast['kind'] = 'info') => {
    const id = toastIdRef.current++;
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 4200);
  }, []);
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const reloadInfo = useCallback(async () => {
    const i = await api('GET', '/api/app/info');
    setInfo(i);
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await ensureSession();
        const i = await api('GET', '/api/app/info');
        if (!mounted) return;
        setInfo(i);
        if (!window.location.hash) {
          window.location.hash = i.onboardingComplete ? '#/library' : '#/onboarding';
        }
      } catch (e) {
        if (mounted) setBootError(errorMessage(e));
      } finally {
        if (mounted) setBooting(false);
      }
    })();
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => {
      mounted = false;
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  // Redirect to onboarding on first run (unless in settings/onboarding already)
  useEffect(() => {
    if (!info) return;
    if (!info.onboardingComplete && route.screen !== 'onboarding' && route.screen !== 'settings') {
      navigate('/onboarding');
    }
  }, [info, route.screen]);

  const booksQuery = useQuery({
    queryKey: ['books'],
    queryFn: () => api('GET', '/api/books'),
    select: (d: any) => d.books as any[],
    enabled: !booting && !bootError && !!info?.onboardingComplete,
  });

  const bookId = route.bookId ?? null;
  const bookQuery = useQuery({
    queryKey: ['book', bookId],
    queryFn: () => api('GET', `/api/books/${bookId}`),
    select: (d: any) => d.book as any,
    enabled: !!bookId && !booting,
  });
  const activeBook = bookQuery.data ?? null;
  const branches: any[] = activeBook?.branches ?? [];
  const urlBranch = route.params.get('branch');
  const branchId = useMemo(() => {
    if (!bookId) return null;
    if (urlBranch && branches.some((b) => b.id === urlBranch)) return urlBranch;
    const stored = getStoredBranch(bookId);
    if (stored && branches.some((b) => b.id === stored)) return stored;
    return branches.find((b) => b.isMain)?.id ?? branches[0]?.id ?? null;
  }, [bookId, urlBranch, branches]);

  // Persist effective branch when it changes
  useEffect(() => {
    if (bookId && branchId) storeBranch(bookId, branchId);
  }, [bookId, branchId]);

  const openTab = useCallback(
    (targetBookId: string, tab: Screen, opts: { branchId?: string; chapterId?: string; query?: Record<string, string> } = {}) => {
      const params = new URLSearchParams();
      if (opts.branchId) params.set('branch', opts.branchId);
      if (opts.query) for (const [k, v] of Object.entries(opts.query)) params.set(k, v);
      const qs = params.toString();
      let path: string;
      if (tab === 'library' || tab === 'onboarding' || tab === 'settings') path = `/${tab}${qs ? `?${qs}` : ''}`;
      else if (tab === 'write') path = `/book/${targetBookId}/write${opts.chapterId ? `/${opts.chapterId}` : ''}${qs ? `?${qs}` : ''}`;
      else path = `/book/${targetBookId}/${tab}${qs ? `?${qs}` : ''}`;
      navigate(path);
    },
    [],
  );

  const setBranch = useCallback(
    (nextBranchId: string) => {
      if (!bookId) return;
      storeBranch(bookId, nextBranchId);
      const tab = route.screen === 'write' ? 'write' : route.screen;
      openTab(bookId, tab as Screen, { branchId: nextBranchId });
    },
    [bookId, route.screen, openTab],
  );

  const inboxQuery = useQuery({
    queryKey: ['inbox', bookId, branchId],
    queryFn: () => api('GET', `/api/books/${bookId}/review-inbox${branchId ? `?branchId=${branchId}` : ''}`),
    enabled: !!bookId && !!branchId && !!info?.onboardingComplete && route.screen !== 'onboarding',
    refetchInterval: 15000,
  });
  const inboxCount = useMemo(() => {
    const d = inboxQuery.data;
    if (!d) return 0;
    return (d.changeSets?.length ?? 0) + (d.mentions?.length ?? 0) + (d.staleMemories?.length ?? 0) + (d.editProposals?.filter((p: any) => p.stale).length ?? 0);
  }, [inboxQuery.data]);

  const refreshBooks = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['books'] });
  }, [qc]);
  const refreshBook = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['book'] });
    void qc.invalidateQueries({ queryKey: ['books'] });
  }, [qc]);

  const value: AppContextValue = {
    info: info ?? {},
    route,
    books: booksQuery.data ?? [],
    booksLoading: booksQuery.isLoading,
    activeBook,
    activeBookLoading: bookQuery.isLoading,
    branchId,
    setBranch,
    openTab,
    refreshBooks,
    refreshBook,
    inboxCount,
    toasts,
    toast,
    dismissToast,
    setInfo,
    reloadInfo,
  };

  if (booting) {
    return (
      <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}>
        <div className="col" style={{ alignItems: 'center', gap: 12 }}>
          <span className="spinner" style={{ width: 24, height: 24 }} />
          <div className="muted">Starting BookWriter…</div>
        </div>
      </div>
    );
  }
  if (bootError) {
    return (
      <div style={{ height: '100%', display: 'grid', placeItems: 'center', padding: 20 }}>
        <div className="card card-pad" style={{ maxWidth: 520 }}>
          <h2 style={{ marginBottom: 8 }}>Cannot connect to BookWriter</h2>
          <p className="muted">{bootError}</p>
          <p className="small muted">Open the app using the launcher link that includes the one-time launch token, or restart BookWriter.</p>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
