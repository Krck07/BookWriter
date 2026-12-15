import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatRelativeTime } from '../../lib/api';
import { useApp } from '../../lib/context';
import { RunProgress, usePersistentRun, useRunStream } from '../../lib/run';
import { ErrorBox, StatusBadge } from '../../components/common';
import { MarkdownView } from '../../components/common';

export function ChatTab({
  bookId,
  branchId,
  chapterId,
  chapter,
  selectedBlockIds,
  clearSelection,
  onApplied,
}: {
  bookId: string;
  branchId: string;
  chapterId: string;
  chapter: any;
  selectedBlockIds: string[];
  clearSelection: () => void;
  onApplied: (docJson: any[], revision: any) => void;
}) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const activeRev = chapter?.activeRevision ?? null;
  const doc: any[] = activeRev?.docJson ?? [];
  const [threadId, setThreadId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [targetKind, setTargetKind] = useState<'blocks' | 'whole_chapter' | 'insert_end' | 'insert_start'>(selectedBlockIds.length ? 'blocks' : activeRev ? 'whole_chapter' : 'insert_start');
  const [chatRunId, setChatRunId] = usePersistentRun(`chat-${chapterId}`);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const threadsQuery = useQuery({ queryKey: ['threads', bookId, branchId, chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/threads`) });
  const threads: any[] = threadsQuery.data?.threads ?? [];
  const effectiveThreadId = threadId ?? threads[0]?.id ?? null;
  const threadQuery = useQuery({ queryKey: ['thread', effectiveThreadId], queryFn: () => api('GET', `/api/threads/${effectiveThreadId}?bookId=${bookId}`), enabled: !!effectiveThreadId });
  const messages: any[] = threadQuery.data?.messages ?? [];

  const selectedSet = new Set(selectedBlockIds);
  const orderedSelected = useMemo(() => doc.map((b) => b.id).filter((id) => selectedSet.has(id)), [doc, selectedBlockIds]);
  const contiguous = useMemo(() => {
    if (!orderedSelected.length) return true;
    const idxs = orderedSelected.map((id) => doc.findIndex((b) => b.id === id));
    for (let i = 1; i < idxs.length; i++) if (idxs[i] !== idxs[i - 1] + 1) return false;
    return true;
  }, [orderedSelected, doc]);

  useEffect(() => {
    if (orderedSelected.length > 0) setTargetKind('blocks');
    else if (targetKind === 'blocks') setTargetKind(activeRev ? 'whole_chapter' : 'insert_start');
  }, [orderedSelected.length === 0]);

  useEffect(() => {
    if (targetKind === 'whole_chapter' && !activeRev) setTargetKind(doc.length ? 'insert_end' : 'insert_start');
  }, [activeRev?.id]);

  const chatRun = useRunStream(chatRunId, {
    onTerminal: (st) => {
      if (!st.terminal) return;
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['threads', bookId, branchId, chapterId] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['runs', 'chapter-context', chapterId] });
      if (st.error) {
        if (st.error.code === 'conflict_stale') toast('The chapter changed while the AI was editing — the suggestion was discarded. Send it again to retry.', 'error');
        else toast(st.error.message || 'Edit failed', 'error');
      } else if (st.result?.proposalId) {
        toast('Edit suggestion ready — review it below', 'ok');
      }
      setChatRunId(null);
    },
  });

  const buildScope = () => {
    if (targetKind === 'blocks') {
      return orderedSelected.length ? { scope: 'blocks' as const, blockIds: orderedSelected } : null;
    }
    if (targetKind === 'whole_chapter') return activeRev ? { scope: 'whole_chapter' as const } : null;
    if (targetKind === 'insert_end') {
      const last = doc[doc.length - 1]?.id;
      return last ? { scope: 'insert' as const, afterBlockId: last } : { scope: 'insert' as const, position: 'end' as const };
    }
    const first = doc[0]?.id;
    return first ? { scope: 'insert' as const, beforeBlockId: first } : { scope: 'insert' as const, position: 'start' as const };
  };

  const scopeLabel =
    targetKind === 'blocks' ? (orderedSelected.length ? `${orderedSelected.length} selected block${orderedSelected.length === 1 ? '' : 's'}` : 'No blocks selected')
    : targetKind === 'whole_chapter' ? 'Whole chapter'
    : targetKind === 'insert_end' ? 'Insert after end of chapter'
    : 'Insert at start of chapter';

  const send = async () => {
    const content = input.trim();
    if (!content) return;
    const scope = buildScope();
    if (!scope) {
      setError(new Error('Select one or more blocks, or choose another scope.'));
      return;
    }
    if (targetKind === 'blocks' && !contiguous) {
      setError(new Error('Selected blocks must be contiguous. Select a single range or clear the selection.'));
      return;
    }
    setError(null);
    try {
      let tid = effectiveThreadId;
      if (!tid) {
        const created = await api('POST', `${base}/chapters/${chapterId}/threads`, { title: 'Chapter chat' });
        tid = created.thread.id;
        setThreadId(tid);
        void qc.invalidateQueries({ queryKey: ['threads', bookId, branchId, chapterId] });
      }
      const res = await api('POST', `/api/threads/${tid}/messages`, { content, scope, baseRevisionId: chapter.activeRevisionId ?? null });
      setInput('');
      setChatRunId(res.runId);
      void qc.invalidateQueries({ queryKey: ['thread', tid] });
    } catch (e) {
      setError(e);
    }
  };

  const applyProposal = async (proposalId: string) => {
    setBusy(proposalId);
    setError(null);
    try {
      const res = await api('POST', `/api/edit-proposals/${proposalId}/accept`);
      toast('Edit applied as a new revision', 'ok');
      if (res.revision?.docJson) onApplied(res.revision.docJson, res.revision);
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
      void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
      void qc.invalidateQueries({ queryKey: ['revisions', chapterId] });
      void qc.invalidateQueries({ queryKey: ['memory', chapterId] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    } catch (e) {
      setError(e);
      toast(errorMessage(e), 'error');
      void qc.invalidateQueries({ queryKey: ['thread'] });
    } finally {
      setBusy(null);
    }
  };
  const rejectProposal = async (proposalId: string) => {
    setBusy(proposalId);
    try {
      await api('POST', `/api/edit-proposals/${proposalId}/reject`);
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['proposals', chapterId] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const quick = [
    { label: 'Rewrite', instruction: 'Rewrite this passage to be more vivid and tense while preserving its events.' },
    { label: 'Expand', instruction: 'Expand this passage with sensory detail and interiority.' },
    { label: 'Shorten', instruction: 'Shorten this passage while keeping its key information.' },
    { label: 'Regenerate', instruction: 'Regenerate this passage with a fresh approach.' },
    { label: 'Continue', instruction: 'Continue seamlessly from the end of the chapter for about 180 words.', target: 'insert_end' as const },
  ];

  const streamingActive = chatRun.status === 'streaming' || chatRun.status === 'connecting';

  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row-between">
        <strong className="small">Editor chat</strong>
        {threads.length > 1 && (
          <select className="select select-sm" style={{ width: 130 }} value={effectiveThreadId ?? ''} onChange={(e) => setThreadId(e.target.value)}>
            {threads.map((t: any) => <option key={t.id} value={t.id}>{t.title || `Thread ${t.id.slice(0, 6)}`}</option>)}
          </select>
        )}
      </div>
      {error ? <ErrorBox error={error} /> : null}
      <div className="side-chat-messages" style={{ maxHeight: 380, overflowY: 'auto' }}>
        {messages.length === 0 && !chatRunId && (
          <div className="muted small">Select blocks in the editor (or target the whole chapter) and ask for a rewrite, expansion, shortening, continuation, or any change. Suggestions always arrive as proposals — your active text is untouched until you apply them.</div>
        )}
        {messages.map((m: any) => (
          <div key={m.id} className={`msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
            <div className="msg-role">{m.role} · {formatRelativeTime(m.createdAt)}</div>
            {m.role === 'assistant' && m.proposal ? (
              <>
                <div style={{ whiteSpace: 'pre-wrap', maxHeight: 150, overflow: 'hidden' }}>{m.content?.slice(0, 600)}{(m.content?.length ?? 0) > 600 ? '…' : ''}</div>
                <div className="patch-card" style={{ marginTop: 6 }}>
                  <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
                    <span className="badge badge-accent">{m.proposal.kind.replace(/_/g, ' ')}</span>
                    <StatusBadge status={m.proposal.status} />
                    {m.proposal.stale && m.proposal.status === 'pending' && <span className="badge badge-danger">stale</span>}
                  </div>
                  <div className="small" style={{ marginTop: 4 }}>{m.proposal.diffSummary}</div>
                  {m.proposal.target?.blockIds && <div className="tiny muted">Target blocks: {m.proposal.target.blockIds.join(', ')}</div>}
                  <details style={{ marginTop: 5 }}>
                    <summary className="tiny muted" style={{ cursor: 'pointer' }}>Preview replacement</summary>
                    <div style={{ marginTop: 4 }}>
                      <MarkdownView markdown={m.content || ''} />
                    </div>
                  </details>
                  {m.proposal.status === 'pending' && (
                    <div className="row" style={{ marginTop: 6 }}>
                      <button className="btn btn-sm btn-teal" disabled={!!busy || m.proposal.stale} onClick={() => void applyProposal(m.proposal.id)} title={m.proposal.stale ? 'The chapter changed since this suggestion was created' : ''}>Apply</button>
                      <button className="btn btn-sm" disabled={!!busy} onClick={() => void rejectProposal(m.proposal.id)}>Discard</button>
                      <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => { setInput(m.proposal.instruction || 'Try a different approach to this edit.'); inputRef.current?.focus(); }}>Ask again</button>
                    </div>
                  )}
                  {m.proposal.stale && m.proposal.status === 'pending' && <div className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>The chapter changed since this suggestion was created. Discard it or ask again.</div>}
                </div>
              </>
            ) : (
              <div style={{ whiteSpace: 'pre-wrap' }}>{m.content}</div>
            )}
          </div>
        ))}
        {chatRunId && (
          <div className="msg assistant">
            <div className="msg-role">assistant {streamingActive && <span className="spinner" style={{ width: 9, height: 9 }} />}</div>
            {streamingActive && <div className="tiny muted">{chatRun.phaseLabel || 'Thinking…'}</div>}
            {chatRun.deltas.text ? <div className="stream-delta" style={{ maxHeight: 220, fontSize: 13.5 }}>{chatRun.deltas.text}</div> : streamingActive && <div className="muted small">Streaming replacement text…</div>}
            <RunProgress runId={chatRunId} compact onTerminal={() => {}} />
          </div>
        )}
      </div>

      <div className="panel-soft">
        <div className="row-between" style={{ marginBottom: 5 }}>
          <span className="tiny muted">Scope</span>
          <span className="chip">{scopeLabel}{targetKind === 'blocks' && orderedSelected.length > 0 ? <button onClick={clearSelection} title="Clear selection">✕</button> : null}</span>
        </div>
        <div className="row" style={{ gap: 4, marginBottom: 6 }}>
          <button type="button" className={`btn btn-xs ${targetKind === 'blocks' ? 'btn-primary' : ''}`} disabled={orderedSelected.length === 0} onClick={() => setTargetKind('blocks')}>Selected blocks</button>
          <button type="button" className={`btn btn-xs ${targetKind === 'whole_chapter' ? 'btn-primary' : ''}`} disabled={!activeRev} onClick={() => setTargetKind('whole_chapter')}>Whole chapter</button>
          <button type="button" className={`btn btn-xs ${targetKind === 'insert_end' ? 'btn-primary' : ''}`} onClick={() => setTargetKind('insert_end')}>Append</button>
          <button type="button" className={`btn btn-xs ${targetKind === 'insert_start' ? 'btn-primary' : ''}`} onClick={() => setTargetKind('insert_start')}>Prepend</button>
        </div>
        {!contiguous && targetKind === 'blocks' && <div className="tiny" style={{ color: 'var(--danger)', marginBottom: 4 }}>Selected blocks must be contiguous.</div>}
        <div className="row" style={{ gap: 4, marginBottom: 6, flexWrap: 'wrap' }}>
          {quick.map((q) => (
            <button
              key={q.label}
              type="button"
              className="btn btn-xs"
              onClick={() => {
                if (q.target) setTargetKind(q.target);
                setInput(q.instruction);
                inputRef.current?.focus();
              }}
            >
              {q.label}
            </button>
          ))}
        </div>
        <textarea
          ref={inputRef}
          className="textarea"
          rows={3}
          placeholder="Tell the AI what to change, e.g. 'make this exchange colder' or 'continue seamlessly…'"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="row" style={{ marginTop: 6, justifyContent: 'flex-end' }}>
          {streamingActive && <button className="btn btn-sm btn-danger" onClick={() => void chatRun.cancel()}>Stop</button>}
          <button className="btn btn-sm btn-primary" disabled={!input.trim() || streamingActive} onClick={() => void send()}>Send edit request</button>
        </div>
        <div className="hint">Ctrl+Enter sends. Every AI edit is a proposal until you apply it.</div>
      </div>
    </div>
  );
}
