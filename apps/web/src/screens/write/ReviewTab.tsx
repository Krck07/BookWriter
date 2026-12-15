import React, { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatRelativeTime } from '../../lib/api';
import { useApp } from '../../lib/context';
import { ChangeSetCard } from '../../components/ChangeSetCard';
import { ErrorBox, Loading, StatusBadge } from '../../components/common';

export function ReviewTab({ bookId, branchId, chapterId }: { bookId: string; branchId: string; chapterId: string }) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const [busy, setBusy] = useState<string | null>(null);
  const [mentionChoice, setMentionChoice] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [showHistory, setShowHistory] = useState(false);

  const changeSetsQuery = useQuery({ queryKey: ['changesets', bookId, branchId], queryFn: () => api('GET', `${base}/change-sets?status=all&includeChanges=1`) });
  const memoryQuery = useQuery({ queryKey: ['memory', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/memory`) });
  const mentionsQuery = useQuery({ queryKey: ['mentions', chapterId], queryFn: () => api('GET', `${base}/chapters/${chapterId}/mentions?revision=active`) });
  const worldQuery = useQuery({ queryKey: ['world', bookId, branchId], queryFn: () => api('GET', `${base}/world`) });

  const memory = memoryQuery.data?.memory;
  const entities: any[] = worldQuery.data?.world?.entities ?? [];
  const entityById = useMemo(() => new Map(entities.map((e: any) => [e.id, e])), [entities]);
  const allSets: any[] = changeSetsQuery.data?.changeSets ?? [];
  const chapterSets = allSets.filter((s) => s.chapterId === chapterId && s.scope === 'chapter_canon');
  const pendingSets = chapterSets.filter((s) => ['pending', 'partially_accepted', 'conflict'].includes(s.status) && ((s.counts?.pending ?? 0) > 0 || s.status === 'conflict'));
  const historySets = chapterSets.filter((s) => !pendingSets.some((p) => p.id === s.id));
  const mentions: any[] = mentionsQuery.data?.mentions ?? [];
  const pendingMentions = mentions.filter((m) => m.status === 'pending');
  const decidedMentions = mentions.filter((m) => m.status !== 'pending');

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['changesets', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['memory', chapterId] });
    void qc.invalidateQueries({ queryKey: ['mentions', chapterId] });
    void qc.invalidateQueries({ queryKey: ['world', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['chapter', chapterId] });
    void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['runs'] });
  };

  const refreshMemory = async () => {
    setBusy('memory');
    setError(null);
    try {
      const res = await api('POST', `${base}/chapters/${chapterId}/memory/refresh`, {});
      toast(res.jobs?.length ? 'Story memory update started (summary + canon extraction)' : 'A memory update is already running for this chapter', 'ok');
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const decideMention = async (id: string, action: 'confirm' | 'reject') => {
    setBusy(`${action}:${id}`);
    setError(null);
    try {
      if (action === 'confirm') {
        const entityId = mentionChoice[id] ?? mentions.find((m) => m.id === id)?.entityId;
        if (!entityId) {
          toast('Choose an entity first', 'info');
          return;
        }
        await api('POST', `/api/mentions/${id}/confirm`, { entityId });
        toast('Mention confirmed', 'ok');
      } else {
        await api('POST', `/api/mentions/${id}/reject`);
        toast('Mention rejected', 'ok');
      }
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="col" style={{ gap: 10 }}>
      {error ? <ErrorBox error={error} /> : null}
      <div className="panel-soft">
        <div className="row-between">
          <strong className="small">Story memory</strong>
          {memory && <StatusBadge status={memory.state} />}
        </div>
        {memoryQuery.isLoading ? (
          <div className="small muted">Loading memory…</div>
        ) : memory?.state === 'no_content' ? (
          <div className="small muted" style={{ marginTop: 4 }}>Write or accept a draft first. The memory pass summarizes the chapter and proposes canon updates for review.</div>
        ) : (
          <>
            <div className="small" style={{ marginTop: 5 }}>
              {memory?.summary || (memory?.state === 'stale' ? 'Memory is for an older revision — update it.' : 'No summary yet for the active revision.')}
            </div>
            <div className="row" style={{ marginTop: 6, gap: 5 }}>
              {memory?.pendingChangeSets > 0 && <span className="badge badge-accent">{memory.pendingChangeSets} change set(s) pending</span>}
              {memory?.pendingMentions > 0 && <span className="badge badge-gold">{memory.pendingMentions} mention(s) to confirm</span>}
              {memory?.inFlightJobs > 0 && <span className="badge badge-accent">memory update running…</span>}
              {memory?.lastFailedRun && memory.state === 'failed' && <span className="badge badge-danger">last run failed: {memory.lastFailedRun.error?.message?.slice(0, 60)}</span>}
            </div>
            <button className="btn btn-sm btn-teal" style={{ marginTop: 8 }} disabled={busy === 'memory' || memory?.inFlightJobs > 0 || memory?.state === 'no_content'} onClick={() => void refreshMemory()}>
              {busy === 'memory' ? 'Starting…' : memory?.hasMemory ? 'Update story memory' : 'Run memory pass'}
            </button>
            {memory?.state === 'pending' && <button className="btn btn-ghost btn-sm" style={{ marginTop: 6 }} onClick={refresh}>Refresh status</button>}
          </>
        )}
      </div>

      {pendingSets.length > 0 && (
        <div>
          <div className="section-label" style={{ marginBottom: 4 }}>Pending canon proposals ({pendingSets.length})</div>
          {pendingSets.map((s) => (
            <ChangeSetCard key={s.id} changeSet={s} onChanged={refresh} defaultOpen />
          ))}
        </div>
      )}

      <div>
        <div className="section-label" style={{ marginBottom: 4 }}>Mention suggestions</div>
        {mentionsQuery.isLoading ? <div className="small muted">Loading mentions…</div> : pendingMentions.length === 0 && decidedMentions.length === 0 ? (
          <div className="small muted">No mentions recorded for the active revision yet. Run the memory pass after writing.</div>
        ) : (
          <div className="col" style={{ gap: 6 }}>
            {pendingMentions.map((m: any) => (
              <div key={m.id} className="patch-card">
                <div className="row-between">
                  <div>
                    <div className="row" style={{ gap: 5 }}>
                      <strong>“{m.mentionText}”</strong>
                      <span className="badge badge-gold">pending</span>
                      <span className="badge badge-neutral">{m.method.replace(/_/g, ' ')}</span>
                      <span className="tiny muted">conf {(m.confidence * 100).toFixed(0)}%</span>
                    </div>
                    <div className="tiny muted" style={{ marginTop: 3 }}>Block {String(m.blockId).slice(0, 10)} · offsets {m.startOffset}–{m.endOffset}</div>
                  </div>
                </div>
                <div className="row" style={{ marginTop: 6 }}>
                  <select className="select select-sm grow" value={mentionChoice[m.id] ?? m.entityId ?? ''} onChange={(e) => setMentionChoice({ ...mentionChoice, [m.id]: e.target.value })}>
                    <option value="">Choose canon entity…</option>
                    {entities.map((e: any) => <option key={e.id} value={e.id}>{e.name} ({e.type})</option>)}
                  </select>
                  <button className="btn btn-sm btn-teal" disabled={!!busy || !(mentionChoice[m.id] ?? m.entityId)} onClick={() => void decideMention(m.id, 'confirm')}>Confirm</button>
                  <button className="btn btn-sm" disabled={!!busy} onClick={() => void decideMention(m.id, 'reject')}>Reject</button>
                </div>
              </div>
            ))}
            {decidedMentions.length > 0 && (
              <details>
                <summary className="small muted" style={{ cursor: 'pointer' }}>Decided mentions ({decidedMentions.length})</summary>
                <div className="col" style={{ gap: 4, marginTop: 5 }}>
                  {decidedMentions.map((m: any) => (
                    <div key={m.id} className="small panel-soft row-between">
                      <span>“{m.mentionText}” → {m.entityId ? (entityById.get(m.entityId)?.name ?? m.entity?.name ?? String(m.entityId).slice(0, 8)) : 'unresolved'} <span className="muted">({m.method.replace(/_/g, ' ')})</span></span>
                      <StatusBadge status={m.status} />
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </div>

      {historySets.length > 0 && (
        <div>
          <button className="btn btn-ghost btn-sm" onClick={() => setShowHistory((v) => !v)}>{showHistory ? 'Hide' : 'Show'} decided change sets ({historySets.length})</button>
          {showHistory && historySets.map((s) => <ChangeSetCard key={s.id} changeSet={s} readOnly defaultOpen={false} />)}
        </div>
      )}
    </div>
  );
}
