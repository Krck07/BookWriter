import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { nowMs, uuidv7, type Doc, type DocBlock, type InlineContent } from '@bookwriter/shared';
import { countWords, deriveDocFields, docToMarkdown, docToPlainText, markdownToDoc } from '@bookwriter/core';
import { api, errorMessage, formatDate, formatRelativeTime } from '../lib/api';
import { navigate, useApp } from '../lib/context';
import { RunProgress, usePersistentRun, useRunStream, type RunState } from '../lib/run';
import { Badge, ConfirmDialog, ErrorBox, Field, Loading, MarkdownView, Modal, StatusBadge, Tabs } from '../components/common';
import { BlockEditor } from '../components/Editor';
import { SceneDialog } from '../components/SceneDialog';
import { PlanningFlow } from './write/PlanningFlow';
import { ContextTab } from './write/ContextTab';
import { ChatTab } from './write/ChatTab';
import { ReviewTab } from './write/ReviewTab';

function newParagraph(): DocBlock {
  return { id: uuidv7(), type: 'paragraph', content: [] };
}

function useDebouncedCallback<T extends (...args: any[]) => any>(fn: T, deps: any[], delay: number) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  return useCallback(
    (...args: Parameters<T>) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => fnRef.current(...args), delay);
    },
    deps,
  );
}

export function Write({ bookId, branchId, chapterId }: { bookId: string; branchId: string; chapterId?: string }) {
  const { route, openTab, toast, activeBook } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const newMode = route.params.get('new') === '1';

  const chaptersQuery = useQuery({ queryKey: ['chapters', bookId, branchId], queryFn: () => api('GET', `${base}/chapters`) });
  const chapters: any[] = chaptersQuery.data?.chapters ?? [];
  const head = chapters.length ? chapters[chapters.length - 1] : null;

  useEffect(() => {
    if (!chapterId && !newMode && chaptersQuery.isSuccess) {
      if (chapters.length > 0) openTab(bookId, 'write', { branchId, chapterId: chapters[chapters.length - 1].id });
    }
  }, [chapterId, newMode, chapters.length, chaptersQuery.isSuccess]);

  const isPlanning = newMode || (!chapterId && chaptersQuery.isSuccess && chapters.length === 0) || !chapterId;

  const chapterQuery = useQuery({
    queryKey: ['chapter', chapterId],
    queryFn: () => api('GET', `${base}/chapters/${chapterId}`),
    enabled: !!chapterId,
  });
  const chapter = chapterQuery.data?.chapter ?? null;
  const activeRev = chapter?.activeRevision ?? null;
  const worldQuery = useQuery({ queryKey: ['world', bookId, branchId], queryFn: () => api('GET', `${base}/world`) });
  const world = worldQuery.data?.world;
  const memoryQuery = useQuery({ queryKey: ['memory', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/memory`), enabled: !!chapterId });
  const memory = memoryQuery.data?.memory;
  const proposalsQuery = useQuery({ queryKey: ['proposals', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/proposals`), enabled: !!chapterId });
  const proposals: any[] = proposalsQuery.data?.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const revisionsQuery = useQuery({ queryKey: ['revisions', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/revisions`), enabled: !!chapterId });
  const beatCandidatesQuery = useQuery({ queryKey: ['beat-candidates', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/beat-candidates`), enabled: !!chapterId });
  const beatCandidates: any[] = beatCandidatesQuery.data?.candidates ?? [];
  const imagesQuery = useQuery({
    queryKey: ['images', bookId, 'chapter', chapterId],
    queryFn: () => api('GET', `/api/books/${bookId}/images?chapterId=${chapterId}&includeArchived=1`),
    enabled: !!chapterId,
    refetchInterval: (q: any) => ((q.state.data?.images ?? []).some((i: any) => ['queued', 'running'].includes(i.status)) ? 1500 : false) as any,
  });
  const chapterImages: any[] = imagesQuery.data?.images ?? [];

  // ---------- Local editor state ----------
  const [doc, setDoc] = useState<Doc>([]);
  const [editorVersion, setEditorVersion] = useState(0);
  const [initialized, setInitialized] = useState(false);
  const [startedBlank, setStartedBlank] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [saveError, setSaveError] = useState<unknown>(null);
  const [wordCountLocal, setWordCountLocal] = useState<number | null>(null);
  const docRef = useRef<Doc>([]);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const savedHashRef = useRef<string | null>(null);
  const lastRevIdRef = useRef<string | null>(null);
  const pendingRevIdRef = useRef<string | null>(null);
  const chapterIdRef = useRef<string | undefined>(chapterId);
  const saveDocRef = useRef<(opts?: { chapterId?: string; doc?: Doc }) => Promise<void>>(async () => {});
  const autosaveRef = useRef<() => void>(() => {});
  const pendingFlushRef = useRef<{ chapterId: string; doc: Doc } | null>(null);
  const [statusLocal, setStatusLocal] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [premiseDraft, setPremiseDraft] = useState('');
  const [beatsDraft, setBeatsDraft] = useState<Array<{ id: string; text: string }>>([]);
  const [beatsDirty, setBeatsDirty] = useState(false);
  const [beatsError, setBeatsError] = useState<unknown>(null);
  const [selectedBlockIds, setSelectedBlockIds] = useState<string[]>([]);
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [sideTab, setSideTab] = useState('chat');
  const [sceneDialog, setSceneDialog] = useState<{ anchorBlockId: string | null; prefill?: { prompt?: string; negativePrompt?: string; aspectRatio?: string } } | null>(null);
  const [imageDetail, setImageDetail] = useState<any | null>(null);
  const [showRevisions, setShowRevisions] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<any | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<any | null>(null);
  const [confirmMarkFinal, setConfirmMarkFinal] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track the current chapter id in an effect rather than during render: effect cleanups run before
  // the next render's effects, so the flush cleanup below still sees the OUTGOING chapter id.
  useEffect(() => {
    chapterIdRef.current = chapterId;
  }, [chapterId]);

  // Reset local state when chapter changes
  useEffect(() => {
    setInitialized(false);
    setStartedBlank(false);
    setDoc([]);
    setSelectedBlockIds([]);
    setActiveBlockId(null);
    setSaveState('saved');
    setWordCountLocal(null);
    setStatusLocal(null);
    setBeatsDirty(false);
    setDraftRunId(null);
    setSideTab('chat');
    lastRevIdRef.current = null;
    pendingRevIdRef.current = null;
    savedHashRef.current = null;
    dirtyRef.current = false;
    setPreviewRevision(null);
    setShowRevisions(false);
  }, [chapterId]);

  useEffect(() => {
    if (!chapter) return;
    setTitleDraft(chapter.title ?? '');
    setPremiseDraft(chapter.premise ?? '');
    setStatusLocal(chapter.status ?? null);
    if (!beatsDirty) setBeatsDraft(chapter.beats ?? []);
    const revId = chapter.activeRevisionId ?? null;
    if (!initialized) {
      const d: Doc = chapter.activeRevision?.docJson ?? [];
      setDoc(d);
      docRef.current = d;
      savedHashRef.current = chapter.activeRevision ? deriveDocFields(d).contentHash : null;
      lastRevIdRef.current = revId;
      setInitialized(true);
      setEditorVersion((v) => v + 1);
    } else if (revId !== lastRevIdRef.current) {
      if (revId && revId === pendingRevIdRef.current) {
        // Our own save refetched — keep the local document untouched
        pendingRevIdRef.current = null;
        lastRevIdRef.current = revId;
      } else {
        const d: Doc = chapter.activeRevision?.docJson ?? [];
        setDoc(d);
        docRef.current = d;
        savedHashRef.current = chapter.activeRevision ? deriveDocFields(d).contentHash : null;
        lastRevIdRef.current = revId;
        dirtyRef.current = false;
        setSaveState('saved');
        setEditorVersion((v) => v + 1);
      }
    }
  }, [chapter?.id, chapter?.activeRevisionId, chapter?.updatedAt, initialized]);

  const saveDoc = useCallback(async (opts?: { chapterId?: string; doc?: Doc }): Promise<void> => {
    const cid = opts?.chapterId ?? chapterIdRef.current;
    if (!cid) return;
    const explicit = Boolean(opts?.chapterId);
    if (savingRef.current) {
      // A save is already in flight: remember an outgoing-chapter flush so it is not dropped.
      if (explicit) pendingFlushRef.current = { chapterId: cid, doc: opts?.doc ?? docRef.current };
      return;
    }
    const current = opts?.doc ?? docRef.current;
    if (!explicit && !dirtyRef.current) return;
    if (!current.length) return;
    const derived = deriveDocFields(current);
    if (!explicit && savedHashRef.current === derived.contentHash) {
      dirtyRef.current = false;
      setSaveState('saved');
      return;
    }
    savingRef.current = true;
    if (!explicit) {
      setSaveState('saving');
      setSaveError(null);
    }
    try {
      const res = await api('POST', `${base}/chapters/${cid}/revisions`, { docJson: current });
      void qc.invalidateQueries({ queryKey: ['chapter', cid] });
      void qc.invalidateQueries({ queryKey: ['revisions', cid] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['memory', cid] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      if (chapterIdRef.current !== cid) return; // switched away or unmounted while in flight: don't clobber state
      savedHashRef.current = derived.contentHash;
      // Edits typed while this save was in flight are still unsaved.
      const stillDirty = deriveDocFields(docRef.current).contentHash !== derived.contentHash;
      dirtyRef.current = stillDirty;
      pendingRevIdRef.current = res.revision.id;
      lastRevIdRef.current = res.revision.id;
      setWordCountLocal(res.revision.wordCount);
      setSaveState(stillDirty ? 'dirty' : 'saved');
      if (res.chapter?.status) setStatusLocal(res.chapter.status);
    } catch (e) {
      if (chapterIdRef.current === cid) {
        dirtyRef.current = true;
        setSaveState('error');
        setSaveError(e);
      }
      toast(`Save failed: ${errorMessage(e)}`, 'error');
    } finally {
      savingRef.current = false;
      const queued = pendingFlushRef.current;
      if (queued) {
        pendingFlushRef.current = null;
        void saveDocRef.current({ chapterId: queued.chapterId, doc: queued.doc });
      } else if (mountedRef.current && dirtyRef.current) {
        autosaveRef.current();
      }
    }
  }, [bookId, branchId, qc, toast]);
  saveDocRef.current = saveDoc;

  const autosave = useDebouncedCallback(() => { void saveDocRef.current(); }, [], 1500);
  autosaveRef.current = () => autosave();

  const handleDocChange = useCallback(
    (next: Doc) => {
      setDoc(next);
      docRef.current = next;
      dirtyRef.current = true;
      setSaveState('dirty');
      setWordCountLocal(countWords(docToPlainText(next)));
      autosave();
    },
    [autosave],
  );

  // Flush pending edits on chapter switch / unmount. Cleanup runs before the next render's effects,
  // so chapterIdRef still points at the outgoing chapter here.
  useEffect(() => {
    return () => {
      if (!dirtyRef.current) return;
      const outgoingId = chapterIdRef.current;
      if (outgoingId) void saveDocRef.current({ chapterId: outgoingId, doc: docRef.current });
    };
  }, [chapterId]);

  // ---------- Titles / premise / beats ----------
  const saveTitle = async () => {
    if (!chapter || titleDraft === (chapter.title ?? '')) return;
    try {
      await api('PATCH', `${base}/chapters/${chapter.id}`, { title: titleDraft.trim() });
      void qc.invalidateQueries({ queryKey: ['chapter', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const savePremise = async () => {
    if (!chapter || premiseDraft.trim() === (chapter.premise ?? '')) return;
    if (!premiseDraft.trim()) { toast('Chapter premise cannot be empty', 'error'); return; }
    try {
      await api('PATCH', `${base}/chapters/${chapter.id}`, { premise: premiseDraft.trim() });
      toast('Premise saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['chapter', chapter.id] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const saveBeats = async (beats = beatsDraft) => {
    if (!chapter) return;
    setBeatsError(null);
    try {
      const res = await api('PATCH', `${base}/chapters/${chapter.id}`, { beats });
      setBeatsDraft(res.chapter.beats ?? []);
      setBeatsDirty(false);
      toast('Beats saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['chapter', chapter.id] });
    } catch (e) { setBeatsError(e); }
  };
  const [beatsRunId, setBeatsRunId] = usePersistentRun(`beats-${chapterId ?? 'none'}`);
  const [beatsSteer, setBeatsSteer] = useState('');
  const beatsRun = useRunStream(beatsRunId, {
    onTerminal: (st) => {
      if (!st.terminal) return;
      if (st.error) return;
      void qc.invalidateQueries({ queryKey: ['beat-candidates', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  const generateBeats = async () => {
    if (!chapter) return;
    try {
      setBeatsError(null);
      const res = await api('POST', `${base}/chapters/${chapter.id}/beats/generate`, { steerNote: beatsSteer.trim() || undefined });
      setBeatsRunId(res.runId);
    } catch (e) { setBeatsError(e); }
  };
  const selectBeatCandidate = async (candId: string) => {
    if (!chapter) return;
    try {
      const res = await api('POST', `${base}/chapters/${chapter.id}/beat-candidates/${candId}/select`);
      setBeatsDraft(res.chapter.beats ?? []);
      setBeatsDirty(false);
      toast('Beats applied to chapter', 'ok');
      void qc.invalidateQueries({ queryKey: ['beat-candidates', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };

  // ---------- Draft streaming ----------
  const [draftRunId, setDraftRunId] = usePersistentRun(`draft-${chapterId ?? 'none'}`);
  const [draftSteer, setDraftSteer] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const draftRun = useRunStream(draftRunId, {
    onTerminal: (st) => {
      if (!st.terminal) return;
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['runs', 'chapter-context', chapterId] });
      if (st.result?.proposalId) {
        toast('Draft proposal ready — review it before accepting', 'ok');
        setDraftRunId(null);
      }
    },
  });
  const startDraft = async () => {
    if (!chapter) return;
    setDraftBusy(true);
    setError(null);
    try {
      const res = await api('POST', `${base}/chapters/${chapter.id}/draft`, { steerNote: draftSteer.trim() || undefined });
      setDraftRunId(res.runId);
    } catch (e) { setError(e); } finally { setDraftBusy(false); }
  };
  const keepPartial = async () => {
    if (!draftRunId) return;
    try {
      const res = await api('POST', `/api/runs/${draftRunId}/keep-partial`);
      toast('Partial draft kept as a proposal', 'ok');
      setDraftRunId(null);
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };

  // ---------- Proposals ----------
  const acceptProposal = async (p: any) => {
    try {
      setError(null);
      const res = await api('POST', `/api/edit-proposals/${p.id}/accept`);
      toast(p.kind === 'full_draft' ? 'Draft accepted as the active revision' : 'Edit applied as a new revision', 'ok');
      if (res.memoryJobs?.length) toast('Story memory update started automatically', 'info');
      if (res.revision?.docJson) {
        const nextDoc = res.revision.docJson as Doc;
        setDoc(nextDoc);
        docRef.current = nextDoc;
        savedHashRef.current = deriveDocFields(nextDoc).contentHash;
        pendingRevIdRef.current = res.revision.id;
        lastRevIdRef.current = res.revision.id;
        dirtyRef.current = false;
        setSaveState('saved');
        setEditorVersion((v) => v + 1);
        setWordCountLocal(res.revision.wordCount);
      }
      if (res.chapter?.status) setStatusLocal(res.chapter.status);
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['revisions', chapterId] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
      void qc.invalidateQueries({ queryKey: ['memory', chapterId] });
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
    } catch (e) {
      setError(e);
      toast(errorMessage(e), 'error');
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
    }
  };
  const rejectProposal = async (p: any) => {
    try {
      await api('POST', `/api/edit-proposals/${p.id}/reject`);
      toast('Proposal discarded', 'ok');
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const applyFromChat = (docJson: any[], revision: any) => {
    const nextDoc = docJson as Doc;
    setDoc(nextDoc);
    docRef.current = nextDoc;
    savedHashRef.current = deriveDocFields(nextDoc).contentHash;
    pendingRevIdRef.current = revision.id;
    lastRevIdRef.current = revision.id;
    dirtyRef.current = false;
    setSaveState('saved');
    setEditorVersion((v) => v + 1);
    setWordCountLocal(revision.wordCount);
    void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
    void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['revisions', chapterId] });
  };

  // ---------- Memory / final / revisions ----------
  const refreshMemory = async () => {
    if (!chapter) return;
    try {
      const res = await api('POST', `${base}/chapters/${chapter.id}/memory/refresh`, {});
      toast(res.jobs?.length ? 'Memory update started (summary + canon extraction)' : 'A memory update is already running for this chapter', 'ok');
      void qc.invalidateQueries({ queryKey: ['memory', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const toggleFinal = async () => {
    if (!chapter) return;
    const next = chapter.status === 'final' ? 'drafted' : 'final';
    try {
      const res = await api('PATCH', `${base}/chapters/${chapter.id}`, { status: next });
      setStatusLocal(res.chapter.status);
      setConfirmMarkFinal(false);
      toast(next === 'final' ? 'Chapter marked final (you can still edit it)' : 'Chapter returned to drafted', 'ok');
      void qc.invalidateQueries({ queryKey: ['chapter', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const openRevisionPreview = async (rev: any) => {
    try {
      const res = await api('GET', `/api/revisions/${rev.revisionId}`);
      setPreviewRevision(res.revision);
      setRestoreTarget(null);
    } catch (e) { toast(errorMessage(e), 'error'); }
  };
  const restoreRevision = async () => {
    if (!chapter || !restoreTarget) return;
    try {
      const res = await api('POST', `${base}/chapters/${chapter.id}/restore-revision`, { revisionId: restoreTarget.revisionId });
      const nextDoc = res.revision.docJson as Doc;
      setDoc(nextDoc);
      docRef.current = nextDoc;
      savedHashRef.current = deriveDocFields(nextDoc).contentHash;
      pendingRevIdRef.current = res.revision.id;
      lastRevIdRef.current = res.revision.id;
      dirtyRef.current = false;
      setSaveState('saved');
      setEditorVersion((v) => v + 1);
      setWordCountLocal(res.revision.wordCount);
      toast(`Restored revision #${restoreTarget.seq} as a new revision`, 'ok');
      setRestoreTarget(null);
      setPreviewRevision(null);
      void qc.invalidateQueries({ queryKey: ['chapter', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['revisions', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['memory', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapter.id] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    } catch (e) { toast(errorMessage(e), 'error'); }
  };

  // ---------- Derived display values ----------
  const wordCount = wordCountLocal ?? chapter?.wordCount ?? 0;
  const status = statusLocal ?? chapter?.status ?? 'planned';
  const scenes = (memory?.scenes ?? []) as any[];
  const inlineImages = useMemo(() => {
    const active = chapterImages.filter((img: any) => ['completed', 'queued', 'running'].includes(img.status) && !img.archivedAt && img.anchor?.blockId);
    return active;
  }, [chapterImages]);

  const openInsertImage = (blockId: string | null) => {
    const anchor = blockId ?? activeBlockId ?? selectedBlockIds[0] ?? docRef.current[docRef.current.length - 1]?.id ?? null;
    setSceneDialog({ anchorBlockId: anchor });
  };

  const renderAfterBlock = (blockId: string) => {
    const imgs = inlineImages.filter((img: any) => img.anchor?.blockId === blockId);
    if (!imgs.length) return null;
    return (
      <div style={{ padding: '6px 36px 12px' }}>
        {imgs.map((img: any) =>
          ['queued', 'running'].includes(img.status) ? (
            <div key={img.id} className="panel-soft row" style={{ marginBottom: 8 }}>
              <span className="spinner" />
              <div className="grow">
                <div className="small"><strong>Generating image…</strong> <span className="muted">{img.status}</span></div>
                <div className="tiny muted">{img.prompt?.slice(0, 110)}</div>
              </div>
            </div>
          ) : (
            <figure key={img.id} style={{ margin: '0 0 10px' }}>
              <img src={img.url} alt={img.prompt?.slice(0, 90) || 'Scene illustration'} style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--border)', display: 'block' }} />
              <figcaption className="row" style={{ marginTop: 4, gap: 5 }}>
                <span className="tiny muted grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{img.prompt}</span>
                <button className="btn btn-ghost btn-xs" onClick={() => setImageDetail(img)}>Details</button>
                <button className="btn btn-ghost btn-xs" onClick={() => setSceneDialog({ anchorBlockId: blockId, prefill: { prompt: img.prompt ?? '', negativePrompt: img.negativePrompt ?? '', aspectRatio: img.params?.aspectRatio } })}>Regenerate</button>
                <button className="btn btn-ghost btn-xs" onClick={async () => { try { await api('POST', `/api/images/${img.id}/archive`); void qc.invalidateQueries({ queryKey: ['images', bookId, 'chapter', chapterId] }); } catch (e) { toast(errorMessage(e), 'error'); } }}>Archive</button>
              </figcaption>
            </figure>
          ),
        )}
      </div>
    );
  };

  if (isPlanning) {
    return (
      <PlanningFlow
        bookId={bookId}
        branchId={branchId}
        hasChapters={chapters.length > 0}
        onCancel={head ? () => openTab(bookId, 'write', { branchId, chapterId: head.id }) : undefined}
        onCreated={(newChapterId) => {
          void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
          openTab(bookId, 'write', { branchId, chapterId: newChapterId });
        }}
      />
    );
  }
  if (!chapterId || chapterQuery.isLoading) return <Loading label="Loading chapter…" />;
  if (chapterQuery.error) return <div className="page"><ErrorBox error={chapterQuery.error} onRetry={() => void chapterQuery.refetch()} /></div>;
  if (!chapter) return <div className="page"><div className="empty"><h3>Chapter not found</h3><button className="btn btn-primary" onClick={() => openTab(bookId, 'book', { branchId })}>Back to Book</button></div></div>;

  const showEditor = Boolean(activeRev) || startedBlank || doc.length > 0;
  const draftActive = draftRun.status === 'streaming' || draftRun.status === 'connecting';
  const draftTerminalWithPanel = draftRunId && draftRun.terminal;
  const openThreads = (world?.threads ?? []).filter((t: any) => t.state === 'open').slice(0, 6);
  const matchedCharacters = (world?.entities ?? []).filter((e: any) => e.type === 'character' && [e.name, ...(e.aliases ?? [])].some((n: string) => n.length >= 3 && `${chapter.premise} ${(chapter.beats ?? []).map((b: any) => b.text).join(' ')}`.toLowerCase().includes(n.toLowerCase()))).slice(0, 6);

  return (
    <div className="page" style={{ maxWidth: 1560, padding: '16px 18px 60px' }}>
      {/* Header */}
      <div className="card card-pad" style={{ marginBottom: 12, padding: '11px 14px' }}>
        <div className="row-between" style={{ alignItems: 'flex-start' }}>
          <div className="grow">
            <div className="row" style={{ gap: 8 }}>
              <button className="btn btn-ghost btn-sm" onClick={() => openTab(bookId, 'book', { branchId })}>← Book</button>
              <span className="badge badge-teal">Chapter {chapter.orderIndex}</span>
              <input
                className="input"
                style={{ fontFamily: 'var(--font-serif)', fontSize: 18, fontWeight: 700, padding: '4px 8px', maxWidth: 460 }}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void saveTitle()}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                placeholder={`Chapter ${chapter.orderIndex} title`}
              />
              <StatusBadge status={status} />
            </div>
            <div className="row" style={{ gap: 10, marginTop: 6 }}>
              <span className="small muted">{wordCount.toLocaleString()} words</span>
              <span className="small muted">Save: {saveState === 'saving' ? <span>Saving…</span> : saveState === 'dirty' ? 'Unsaved changes' : saveState === 'error' ? <span style={{ color: 'var(--danger)' }}>Save failed</span> : 'Saved'}</span>
              {memory && (
                <button className="row" style={{ gap: 5, background: 'none', border: 'none', cursor: 'pointer', padding: 0 }} onClick={() => setSideTab('review')} title="Open Review panel">
                  <span className="small muted">Memory:</span> <StatusBadge status={memory.state} />
                </button>
              )}
              {pendingProposals.length > 0 && <span className="badge badge-accent">{pendingProposals.length} pending proposal{pendingProposals.length === 1 ? '' : 's'}</span>}
              {storyChapterHead(chapter, head) && (
                <button className="btn btn-ghost btn-xs" onClick={() => openTab(bookId, 'write', { branchId, query: { new: '1' } })}>+ Plan next chapter</button>
              )}
            </div>
          </div>
          <div className="row">
            <button className="btn btn-sm" onClick={() => void refreshMemory()} disabled={!activeRev || memory?.inFlightJobs > 0} title={!activeRev ? 'Write or draft content first' : 'Summarize the chapter and extract canon proposals'}>{memory?.inFlightJobs > 0 ? 'Updating memory…' : 'Update memory'}</button>
            <button className="btn btn-sm" onClick={() => setShowRevisions(true)} disabled={!activeRev}>History ({revisionsQuery.data?.revisions?.length ?? 0})</button>
            {status === 'final' ? (
              <button className="btn btn-sm" onClick={() => setConfirmMarkFinal(true)}>Unmark final</button>
            ) : (
              <button className="btn btn-sm" disabled={!activeRev} onClick={() => setConfirmMarkFinal(true)}>Mark final</button>
            )}
          </div>
        </div>
        {saveError ? <div className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>{errorMessage(saveError)}</div> : null}
      </div>

      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}

      <div className="write-layout">
        {/* Left sidebar */}
        <div className="col side-panel" style={{ gap: 10 }}>
          <div className="card card-pad">
            <div className="section-label" style={{ marginBottom: 4 }}>Chapter premise</div>
            <textarea className="textarea" rows={3} value={premiseDraft} onChange={(e) => setPremiseDraft(e.target.value)} onBlur={() => void savePremise()} />
            <div className="row" style={{ marginTop: 5 }}>
              <button className="btn btn-xs" disabled={premiseDraft.trim() === (chapter.premise ?? '')} onClick={() => void savePremise()}>Save premise</button>
            </div>
          </div>
          <div className="card card-pad">
            <div className="row-between" style={{ marginBottom: 6 }}>
              <div className="section-label" style={{ margin: 0 }}>Beats</div>
              <button className="btn btn-ghost btn-xs" onClick={() => void generateBeats()} disabled={draftActive}>Regenerate</button>
            </div>
            {beatsDraft.length === 0 && <div className="small muted" style={{ marginBottom: 6 }}>Beats are optional. Generate them to guide the draft, or write your own.</div>}
            <div className="col" style={{ gap: 5 }}>
              {beatsDraft.map((b, i) => (
                <div key={b.id} className="row" style={{ alignItems: 'flex-start', gap: 4 }}>
                  <textarea
                    className="textarea"
                    rows={2}
                    style={{ fontSize: 12.5, padding: '5px 6px' }}
                    value={b.text}
                    onChange={(e) => { setBeatsDirty(true); setBeatsDraft((prev) => prev.map((x, idx) => (idx === i ? { ...x, text: e.target.value } : x))); }}
                  />
                  <div className="col" style={{ gap: 1 }}>
                    <button className="btn btn-ghost btn-xs" title="Move up" disabled={i === 0} onClick={() => { setBeatsDirty(true); setBeatsDraft((prev) => { const arr = [...prev]; [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; return arr; }); }}>↑</button>
                    <button className="btn btn-ghost btn-xs" title="Move down" disabled={i === beatsDraft.length - 1} onClick={() => { setBeatsDirty(true); setBeatsDraft((prev) => { const arr = [...prev]; [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; return arr; }); }}>↓</button>
                    <button className="btn btn-ghost btn-xs" title="Remove beat" onClick={() => { setBeatsDirty(true); setBeatsDraft((prev) => prev.filter((_, idx) => idx !== i)); }}>✕</button>
                  </div>
                </div>
              ))}
            </div>
            <div className="row" style={{ marginTop: 6 }}>
              <button className="btn btn-xs" disabled={beatsDraft.length >= 12} onClick={() => { setBeatsDirty(true); setBeatsDraft((prev) => [...prev, { id: uuidv7(), text: '' }]); }}>+ Add beat</button>
              <button className="btn btn-xs btn-primary" disabled={!beatsDirty} onClick={() => void saveBeats()}>Save beats</button>
            </div>
            {beatsError ? <div style={{ marginTop: 6 }}><ErrorBox error={beatsError} /></div> : null}
            <div className="divider" style={{ margin: '10px 0' }} />
            <div className="row" style={{ marginBottom: 4 }}>
              <input className="input input-sm grow" placeholder="Beat steer note (optional)" value={beatsSteer} onChange={(e) => setBeatsSteer(e.target.value)} />
              <button className="btn btn-xs btn-teal" onClick={() => void generateBeats()} disabled={beatsRun.status === 'streaming' || beatsRun.status === 'connecting'}>{beatsRun.status === 'streaming' || beatsRun.status === 'connecting' ? '…' : 'Generate'}</button>
            </div>
            {beatsRunId && (
              <div style={{ marginTop: 6 }}>
                <RunProgress runId={beatsRunId} compact />
                {beatsRun.items.length > 0 && <div className="col" style={{ gap: 3, marginTop: 5 }}>{beatsRun.items.map((it, i) => <div key={i} className="panel-soft tiny">{it.item?.text}</div>)}</div>}
                {beatsRun.terminal && beatsRun.result && <button className="btn btn-ghost btn-xs" onClick={() => setBeatsRunId(null)}>Dismiss stream</button>}
              </div>
            )}
            {beatCandidates.length > 0 && (
              <details open style={{ marginTop: 8 }}>
                <summary className="tiny muted" style={{ cursor: 'pointer' }}>Beat candidates ({beatCandidates.length})</summary>
                <div className="col" style={{ gap: 5, marginTop: 5 }}>
                  {beatCandidates.slice(0, 5).map((c: any) => (
                    <div key={c.id} className="panel-soft">
                      <div className="row-between"><span className={`badge ${c.status === 'selected' ? 'badge-ok' : 'badge-neutral'}`}>{c.status}</span><span className="tiny muted">{formatRelativeTime(c.createdAt)}</span></div>
                      <ol className="tiny" style={{ margin: '4px 0', paddingLeft: 16 }}>{c.beats.map((b: any) => <li key={b.id}>{b.text}</li>)}</ol>
                      {c.status !== 'selected' && <button className="btn btn-xs" onClick={() => void selectBeatCandidate(c.id)}>Use these beats</button>}
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
          <div className="card card-pad">
            <div className="section-label" style={{ marginBottom: 4 }}>Scene quick links</div>
            {matchedCharacters.length > 0 && (
              <div style={{ marginBottom: 6 }}>
                <div className="tiny muted" style={{ marginBottom: 3 }}>Characters in premise / beats</div>
                <div className="row" style={{ gap: 4 }}>{matchedCharacters.map((c: any) => <button key={c.id} className="chip" onClick={() => openTab(bookId, 'world', { branchId })}>{c.name}</button>)}</div>
              </div>
            )}
            {openThreads.length > 0 && (
              <div>
                <div className="tiny muted" style={{ marginBottom: 3 }}>Open threads</div>
                <div className="col" style={{ gap: 3 }}>{openThreads.map((t: any) => <div key={t.id} className="tiny">{t.title}</div>)}</div>
              </div>
            )}
            {matchedCharacters.length === 0 && openThreads.length === 0 && <div className="small muted">World context will appear here once threads and characters exist.</div>}
          </div>
          <div className="card card-pad">
            <div className="row-between" style={{ marginBottom: 4 }}>
              <div className="section-label" style={{ margin: 0 }}>Memory</div>
              {memory && <StatusBadge status={memory.state} />}
            </div>
            <div className="small muted">
              {!activeRev ? 'No active revision yet.' : memory?.state === 'stale' ? 'Memory is for an older revision — update it.' : memory?.state === 'missing' || memory?.state === 'failed' ? 'No summary for this revision yet.' : memory?.summary ? memory.summary.slice(0, 200) + (memory.summary.length > 200 ? '…' : '') : 'No memory yet.'}
            </div>
            {memory && (memory.pendingChangeSets > 0 || memory.pendingMentions > 0) && (
              <div className="row" style={{ marginTop: 5, gap: 4 }}>
                {memory.pendingChangeSets > 0 && <span className="badge badge-accent">{memory.pendingChangeSets} change set(s)</span>}
                {memory.pendingMentions > 0 && <span className="badge badge-gold">{memory.pendingMentions} mention(s)</span>}
              </div>
            )}
            <button className="btn btn-xs" style={{ marginTop: 6 }} onClick={() => setSideTab('review')}>Open Review panel</button>
          </div>
        </div>

        {/* Center editor */}
        <div className="col" style={{ gap: 10, minWidth: 0 }}>
          {/* Draft panel */}
          {(draftRunId || draftActive) && (
            <div className="stream-panel">
              <div className="row-between">
                <div>
                  <strong>Chapter draft</strong>
                  <div className="tiny muted">{activeRev ? 'Generating a new draft does not change your active text until you accept the proposal.' : 'The draft will arrive as a proposal you can accept, discard, or regenerate.'}</div>
                </div>
              </div>
              <div className="row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
                <input className="input grow" placeholder="Optional steer note for this draft (e.g. 'end on a cliffhanger')" value={draftSteer} onChange={(e) => setDraftSteer(e.target.value)} disabled={draftActive} />
                <button className="btn btn-primary" onClick={() => void startDraft()} disabled={draftBusy || draftActive}>{draftActive ? 'Drafting…' : activeRev ? 'Regenerate draft' : 'Generate draft'}</button>
              </div>
              {draftRunId && (
                <>
                  <RunProgress runId={draftRunId} />
                  {draftRun.deltas.text && (
                    <div className="stream-delta scroll-thin" style={{ marginTop: 8 }}>
                      <MarkdownView markdown={draftRun.deltas.text} />
                    </div>
                  )}
                  {!draftRun.deltas.text && draftActive && <div className="col" style={{ marginTop: 8, gap: 6 }}><div className="shimmer" style={{ height: 16 }} /><div className="shimmer" style={{ height: 16, width: '86%' }} /><div className="shimmer" style={{ height: 16, width: '72%' }} /></div>}
                  {draftRun.status === 'terminal' && draftRun.cancelled && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <button className="btn btn-sm btn-teal" disabled={!draftRun.partialAvailable} onClick={() => void keepPartial()} title={draftRun.partialAvailable ? 'Convert the streamed partial prose into a pending draft proposal' : 'No partial text was streamed'}>Keep partial as proposal</button>
                      <button className="btn btn-sm" onClick={() => setDraftRunId(null)}>Discard partial</button>
                    </div>
                  )}
                  {draftRun.status === 'terminal' && draftRun.error && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <button className="btn btn-sm" onClick={() => { setDraftRunId(null); void startDraft(); }}>Retry draft</button>
                      {draftRun.partialAvailable && <button className="btn btn-sm btn-teal" onClick={() => void keepPartial()}>Keep partial as proposal</button>}
                      <button className="btn btn-sm btn-ghost" onClick={() => setDraftRunId(null)}>Dismiss</button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Pending proposals */}
          {pendingProposals.map((p: any) => (
            <div key={p.id} className="card card-pad" style={{ borderColor: p.stale ? '#dc9a91' : '#e3c7a8', background: p.stale ? '#fff9f8' : '#fffbf5' }}>
              <div className="row-between" style={{ alignItems: 'flex-start' }}>
                <div className="grow">
                  <div className="row" style={{ gap: 6 }}>
                    <span className="badge badge-accent">{p.kind === 'full_draft' ? 'Chapter draft proposal' : p.kind.replace(/_/g, ' ')}</span>
                    {p.stale && <span className="badge badge-danger">stale — base revision changed</span>}
                    <span className="tiny muted">{formatRelativeTime(p.createdAt)}</span>
                  </div>
                  <div className="small" style={{ marginTop: 4, fontWeight: 550 }}>{p.diffSummary || 'Proposed changes'}</div>
                  {p.instruction && <div className="small muted" style={{ marginTop: 2 }}>Instruction: “{p.instruction}”</div>}
                  {p.kind === 'full_draft' && activeRev && <div className="tiny" style={{ color: 'var(--gold)', marginTop: 3 }}>Accepting replaces the active chapter text. Your current revision stays in history.</div>}
                  {p.target?.blockIds && <div className="tiny muted" style={{ marginTop: 2 }}>Target blocks: {p.target.blockIds.join(', ')}</div>}
                </div>
                <div className="row" style={{ flexShrink: 0 }}>
                  <button className="btn btn-sm btn-teal" disabled={p.stale} onClick={() => void acceptProposal(p)} title={p.stale ? 'This proposal was built on an older revision' : ''}>{p.kind === 'full_draft' ? 'Use as draft' : 'Apply'}</button>
                  <button className="btn btn-sm" onClick={() => void rejectProposal(p)}>Discard</button>
                  {p.kind === 'full_draft' && (
                    <button className="btn btn-sm" disabled={draftActive} onClick={() => { void rejectProposal(p).then(() => startDraft()); }}>Regenerate</button>
                  )}
                </div>
              </div>
              <details style={{ marginTop: 8 }}>
                <summary className="small muted" style={{ cursor: 'pointer' }}>Preview proposed text</summary>
                <div className="panel-soft" style={{ marginTop: 6 }}>
                  <MarkdownView markdown={docToMarkdown(p.proposal as Doc)} />
                </div>
              </details>
            </div>
          ))}

          {!showEditor ? (
            <div className="empty" style={{ padding: '52px 24px' }}>
              <h2>Start chapter {chapter.orderIndex}</h2>
              <p className="muted" style={{ maxWidth: 480, margin: '0 auto 8px' }}>Generate a first draft from your premise and beats, or write it yourself in the editor.</p>
              <div className="row" style={{ justifyContent: 'center', marginTop: 10 }}>
                <button className="btn btn-primary" onClick={() => void startDraft()} disabled={draftBusy}>Generate chapter draft</button>
                <button className="btn" onClick={() => { const initial = [newParagraph()]; setStartedBlank(true); handleDocChange(initial); setEditorVersion((v) => v + 1); setTimeout(() => void saveDoc(), 10); }}>Write manually</button>
              </div>
              <div className="hint" style={{ marginTop: 10 }}>A generated draft arrives as a proposal — nothing is saved to the chapter until you accept it.</div>
            </div>
          ) : (
            <>
              <BlockEditor
                doc={doc}
                onChange={handleDocChange}
                selectedBlockIds={selectedBlockIds}
                onSelectedBlockIdsChange={setSelectedBlockIds}
                onActiveBlockChange={setActiveBlockId}
                onInsertImage={openInsertImage}
                renderAfterBlock={renderAfterBlock}
                onBlur={() => { if (dirtyRef.current) void saveDoc(); }}
              />
              <div className="row" style={{ gap: 6 }}>
                <span className="tiny muted">Autosaves after 1.5s idle or on blur. {selectedBlockIds.length > 0 ? `${selectedBlockIds.length} block(s) selected for chat.` : 'Use the ☰ gutter or highlight text to scope an AI edit.'}</span>
              </div>
            </>
          )}
          {!activeRev && startedBlank && <div className="tiny muted">Typing begins a new revision; nothing existed before.</div>}
          {chapterImages.filter((img: any) => img.anchor?.blockId && !doc.some((b) => b.id === img.anchor.blockId)).length > 0 && (
            <div className="alert alert-warn">
              Some scene images are no longer anchored to a block in the active revision; they remain available in the Images gallery as unattached.
            </div>
          )}
        </div>

        {/* Right AI panel */}
        <div className="card card-pad side-panel" style={{ padding: 12 }}>
          <Tabs
            tabs={[
              { id: 'chat', label: 'Chat' },
              { id: 'context', label: 'Context' },
              { id: 'review', label: <>Review{memory?.pendingChangeSets || memory?.pendingMentions ? <span className="badge badge-accent" style={{ marginLeft: 4 }}>{(memory?.pendingChangeSets ?? 0) + (memory?.pendingMentions ?? 0)}</span> : null}</> },
            ]}
            value={sideTab}
            onChange={setSideTab}
          />
          {sideTab === 'chat' && (
            <ChatTab
              bookId={bookId}
              branchId={branchId}
              chapterId={chapter.id}
              chapter={{ ...chapter, activeRevision: activeRev, activeRevisionId: lastRevIdRef.current ?? chapter.activeRevisionId }}
              selectedBlockIds={selectedBlockIds}
              clearSelection={() => setSelectedBlockIds([])}
              onApplied={applyFromChat}
            />
          )}
          {sideTab === 'context' && <ContextTab bookId={bookId} branchId={branchId} chapterId={chapter.id} />}
          {sideTab === 'review' && <ReviewTab bookId={bookId} branchId={branchId} chapterId={chapter.id} />}
        </div>
      </div>

      {/* Modals */}
      {sceneDialog && (
        <SceneDialog
          key={`${sceneDialog.anchorBlockId ?? 'none'}-${sceneDialog.prefill?.prompt?.slice(0, 20) ?? ''}`}
          bookId={bookId}
          branchId={branchId}
          chapterId={chapter.id}
          anchorBlockId={sceneDialog.anchorBlockId}
          prefill={sceneDialog.prefill}
          onClose={() => setSceneDialog(null)}
          onCreated={() => {
            setSceneDialog(null);
            void qc.invalidateQueries({ queryKey: ['images', bookId, 'chapter', chapter.id] });
            void qc.invalidateQueries({ queryKey: ['runs'] });
          }}
        />
      )}
      {imageDetail && (
        <Modal title="Scene image" onClose={() => setImageDetail(null)} footer={<button className="btn" onClick={() => setImageDetail(null)}>Close</button>}>
          {imageDetail.url ? <div className="thumb" style={{ aspectRatio: 'auto', marginBottom: 10 }}><img src={imageDetail.url} alt="" style={{ maxHeight: 420, objectFit: 'contain' }} /></div> : null}
          <div className="small"><strong>Prompt:</strong> {imageDetail.prompt}</div>
          {imageDetail.negativePrompt && <div className="small" style={{ marginTop: 4 }}><strong>Negative:</strong> {imageDetail.negativePrompt}</div>}
          <div className="tiny muted" style={{ marginTop: 6 }}>{imageDetail.provider} · {imageDetail.model} · {imageDetail.width}×{imageDetail.height} · {formatDate(imageDetail.createdAt)}</div>
        </Modal>
      )}
      {showRevisions && (
        <Modal title="Revision history" size="lg" onClose={() => { setShowRevisions(false); setPreviewRevision(null); }} footer={<button className="btn" onClick={() => { setShowRevisions(false); setPreviewRevision(null); }}>Close</button>}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 0.9fr) minmax(0, 1.1fr)', gap: 14 }}>
            <div className="col" style={{ gap: 6, maxHeight: '60vh', overflowY: 'auto' }}>
              {(revisionsQuery.data?.revisions ?? []).length === 0 && <div className="muted small">No revisions yet. Autosave creates the first one when you edit.</div>}
              {(revisionsQuery.data?.revisions ?? []).map((r: any) => (
                <button key={r.revisionId} className="panel-soft" style={{ textAlign: 'left', cursor: 'pointer', border: previewRevision?.id === r.revisionId ? '1px solid var(--accent)' : '1px solid var(--border)', background: 'var(--surface)' }} onClick={() => void openRevisionPreview(r)}>
                  <div className="row-between">
                    <strong className="small">#{r.seq}</strong>
                    <span className={`badge ${r.revisionId === chapter.activeRevisionId ? 'badge-ok' : 'badge-neutral'}`}>{r.revisionId === chapter.activeRevisionId ? 'active' : r.kind.replace(/_/g, ' ')}</span>
                  </div>
                  <div className="small" style={{ marginTop: 3 }}>{r.label || r.kind.replace(/_/g, ' ')}</div>
                  <div className="tiny muted">{formatDate(r.createdAt)} · {r.wordCount} words · {r.createdBy}</div>
                </button>
              ))}
            </div>
            <div className="panel-soft" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
              {!previewRevision ? (
                <div className="small muted">Select a revision to preview it read-only.</div>
              ) : (
                <>
                  <div className="row-between" style={{ marginBottom: 6 }}>
                    <div><strong className="small">Revision preview</strong> <span className="tiny muted">{previewRevision.wordCount} words · {previewRevision.createdBy}</span></div>
                    <div className="row">
                      {previewRevision.id !== chapter.activeRevisionId && <button className="btn btn-sm btn-primary" onClick={() => setRestoreTarget((revisionsQuery.data?.revisions ?? []).find((r: any) => r.revisionId === previewRevision.id))}>Restore this revision</button>}
                    </div>
                  </div>
                  <MarkdownView markdown={previewRevision.markdown || ''} />
                </>
              )}
            </div>
          </div>
        </Modal>
      )}
      {restoreTarget && (
        <ConfirmDialog
          title={`Restore revision #${restoreTarget.seq}?`}
          message={`This creates a new active revision copying revision #${restoreTarget.seq} (${formatDate(restoreTarget.createdAt)}). Nothing is deleted — the current revision stays in history. Pending canon proposals for older revisions become stale.`}
          confirmLabel="Restore revision"
          onConfirm={() => void restoreRevision()}
          onCancel={() => setRestoreTarget(null)}
        />
      )}
      {confirmMarkFinal && (
        <ConfirmDialog
          title={status === 'final' ? 'Unmark chapter as final?' : 'Mark chapter as final?'}
          message={status === 'final' ? 'The chapter returns to drafted status. Editing stays enabled either way.' : 'This is an organizational flag only — the chapter remains editable and exportable.'}
          confirmLabel={status === 'final' ? 'Unmark final' : 'Mark final'}
          onConfirm={() => void toggleFinal()}
          onCancel={() => setConfirmMarkFinal(false)}
        />
      )}
    </div>
  );
}

function storyChapterHead(chapter: any, head: any): boolean {
  return head && chapter && head.id === chapter.id;
}
