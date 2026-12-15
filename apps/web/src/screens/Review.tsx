import React, { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatRelativeTime } from '../lib/api';
import { useApp } from '../lib/context';
import { ChangeSetCard } from '../components/ChangeSetCard';
import { Badge, ErrorBox, Loading, StatusBadge, Tabs } from '../components/common';

function ChangeSetLoader({ id, onChanged, readOnly, defaultOpen }: { id: string; onChanged: () => void; readOnly?: boolean; defaultOpen?: boolean }) {
  const q = useQuery({ queryKey: ['change-set', id], queryFn: () => api('GET', `/api/change-sets/${id}`) });
  if (q.isLoading) return <div className="card card-pad"><div className="shimmer" style={{ height: 60 }} /></div>;
  if (q.error) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  return <ChangeSetCard changeSet={q.data.changeSet} onChanged={() => { void q.refetch(); onChanged(); }} readOnly={readOnly} defaultOpen={defaultOpen} />;
}

export function Review({ bookId, branchId }: { bookId: string; branchId: string }) {
  const { openTab, toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const [tab, setTab] = useState('pending');
  const [busy, setBusy] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);

  const inboxQuery = useQuery({ queryKey: ['inbox', bookId, branchId], queryFn: () => api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`), refetchInterval: 8000 });
  const historyQuery = useQuery({ queryKey: ['changesets-history', bookId, branchId], queryFn: () => api('GET', `${base}/change-sets?status=history`) });
  const worldQuery = useQuery({ queryKey: ['world', bookId, branchId], queryFn: () => api('GET', `${base}/world`) });
  const entities: any[] = worldQuery.data?.world?.entities ?? [];
  const inbox = inboxQuery.data;
  const changeSets: any[] = inbox?.changeSets ?? [];
  const mentions: any[] = inbox?.mentions ?? [];
  const staleMemories: any[] = inbox?.staleMemories ?? [];
  const editProposals: any[] = inbox?.editProposals ?? [];
  const historySets: any[] = historyQuery.data?.changeSets ?? [];

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['changesets', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['changesets-history', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['world', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['books'] });
    void qc.invalidateQueries({ queryKey: ['book', bookId] });
    void qc.invalidateQueries({ queryKey: ['change-set'] });
    void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    void qc.invalidateQueries({ queryKey: ['memory'] });
    void qc.invalidateQueries({ queryKey: ['mentions'] });
  };

  const confirmMention = async (m: any) => {
    const entityId = choice[m.id] ?? m.entityId;
    if (!entityId) {
      toast('Pick an entity first', 'info');
      return;
    }
    setBusy(m.id);
    setError(null);
    try {
      await api('POST', `/api/mentions/${m.id}/confirm`, { entityId });
      toast(`Mention “${m.mentionText}” confirmed`, 'ok');
      refreshAll();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const rejectMention = async (m: any) => {
    setBusy(m.id);
    try {
      await api('POST', `/api/mentions/${m.id}/reject`);
      toast(`Mention “${m.mentionText}” rejected`, 'ok');
      refreshAll();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const refreshMemory = async (chapterId: string) => {
    setBusy(`mem:${chapterId}`);
    setError(null);
    try {
      const res = await api('POST', `${base}/chapters/${chapterId}/memory/refresh`, {});
      toast(res.jobs?.length ? 'Memory update started' : 'A memory update is already running', 'ok');
      refreshAll();
    } catch (e) { setError(e); } finally { setBusy(null); }
  };
  const applyEditProposal = async (p: any) => {
    setBusy(`prop:${p.id}`);
    setError(null);
    try {
      const res = await api('POST', `/api/edit-proposals/${p.id}/accept`);
      toast(p.kind === 'full_draft' ? 'Draft accepted' : 'Edit applied', 'ok');
      if (res.memoryJobs?.length) toast('Story memory update started automatically', 'info');
      refreshAll();
      void qc.invalidateQueries({ queryKey: ['chapter', p.chapterId] });
      void qc.invalidateQueries({ queryKey: ['revisions', p.chapterId] });
    } catch (e) {
      setError(e);
      toast(errorMessage(e), 'error');
      refreshAll();
    } finally { setBusy(null); }
  };
  const discardEditProposal = async (p: any) => {
    setBusy(`prop:${p.id}`);
    try {
      await api('POST', `/api/edit-proposals/${p.id}/reject`);
      toast('Proposal discarded', 'ok');
      refreshAll();
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setBusy(null); }
  };

  const totalPending = changeSets.length + mentions.length + staleMemories.length + editProposals.length;

  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <div className="page-header">
        <div>
          <h1>Review Inbox</h1>
          <div className="page-sub">Everything AI proposes waits here or on its card until you accept it. Canon changes show field-level diffs before anything is applied.</div>
        </div>
        <button className="btn" onClick={() => void inboxQuery.refetch()}>Refresh</button>
      </div>
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="row" style={{ marginBottom: 12, gap: 6 }}>
        <span className="badge badge-accent">{changeSets.length} change set(s)</span>
        <span className="badge badge-gold">{mentions.length} mention(s)</span>
        <span className="badge badge-neutral">{staleMemories.length} stale memor{staleMemories.length === 1 ? 'y' : 'ies'}</span>
        <span className="badge badge-neutral">{editProposals.length} proposal(s)</span>
      </div>
      <Tabs tabs={[{ id: 'pending', label: `Pending (${totalPending})` }, { id: 'history', label: 'History' }]} value={tab} onChange={setTab} />
      {tab === 'pending' ? (
        inboxQuery.isLoading ? <Loading /> : (
          <div className="col" style={{ gap: 14 }}>
            {totalPending === 0 && (
              <div className="empty"><h2>Inbox zero</h2><p className="muted">Nothing needs your review on this branch right now.</p></div>
            )}
            {changeSets.length > 0 && (
              <section>
                <div className="section-title"><h2>Canon change sets</h2><span className="badge badge-neutral">{changeSets.length}</span></div>
                {changeSets.map((s: any) => (
                  <ChangeSetLoader key={s.id} id={s.id} onChanged={refreshAll} defaultOpen={changeSets.length <= 2} />
                ))}
              </section>
            )}
            {mentions.length > 0 && (
              <section>
                <div className="section-title"><h2>Mention suggestions</h2><span className="badge badge-gold">{mentions.length}</span></div>
                <div className="col" style={{ gap: 8 }}>
                  {mentions.map((m: any) => (
                    <div key={m.id} className="card card-pad">
                      <div className="row-between" style={{ alignItems: 'flex-start' }}>
                        <div className="grow">
                          <div className="row" style={{ gap: 6 }}>
                            <strong>“{m.mentionText}”</strong>
                            <Badge color="gold">pending</Badge>
                            <span className="badge badge-neutral">{m.method.replace(/_/g, ' ')}</span>
                            <span className="tiny muted">confidence {(m.confidence * 100).toFixed(0)}%</span>
                          </div>
                          <div className="small muted" style={{ marginTop: 3 }}>
                            Chapter {m.chapterOrderIndex}{m.chapterTitle ? `: ${m.chapterTitle}` : ''} · block {String(m.blockId).slice(0, 12)} · offsets {m.startOffset}–{m.endOffset}
                          </div>
                        </div>
                        <button className="btn btn-ghost btn-sm" onClick={() => openTab(bookId, 'write', { branchId, chapterId: m.chapterId })}>Open chapter</button>
                      </div>
                      <div className="row" style={{ marginTop: 8 }}>
                        <select className="select select-sm grow" style={{ maxWidth: 320 }} value={choice[m.id] ?? m.entityId ?? ''} onChange={(e) => setChoice({ ...choice, [m.id]: e.target.value })}>
                          <option value="">Select canon entity…</option>
                          {entities.map((e: any) => <option key={e.id} value={e.id}>{e.name} ({e.type})</option>)}
                        </select>
                        <button className="btn btn-sm btn-teal" disabled={busy === m.id || !(choice[m.id] ?? m.entityId)} onClick={() => void confirmMention(m)}>Confirm</button>
                        <button className="btn btn-sm" disabled={busy === m.id} onClick={() => void rejectMention(m)}>Reject</button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
            {staleMemories.length > 0 && (
              <section>
                <div className="section-title"><h2>Chapters needing a memory pass</h2><span className="badge badge-gold">{staleMemories.length}</span></div>
                <div className="col" style={{ gap: 6 }}>
                  {staleMemories.map((s: any) => (
                    <div key={s.chapterId} className="card card-pad row-between">
                      <div>
                        <strong>Chapter {s.orderIndex}{s.chapterTitle ? `: ${s.chapterTitle}` : ''}</strong>
                        <div className="small muted">No summary or canon extraction for the active revision yet.</div>
                      </div>
                      <div className="row">
                        <button className="btn btn-sm btn-teal" disabled={busy === `mem:${s.chapterId}`} onClick={() => void refreshMemory(s.chapterId)}>Update memory</button>
                        <button className="btn btn-sm" onClick={() => openTab(bookId, 'write', { branchId, chapterId: s.chapterId })}>Open</button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
            {editProposals.length > 0 && (
              <section>
                <div className="section-title"><h2>Pending chapter edit proposals</h2><span className="badge badge-accent">{editProposals.length}</span></div>
                <div className="col" style={{ gap: 6 }}>
                  {editProposals.map((p: any) => (
                    <div key={p.id} className="card card-pad">
                      <div className="row-between" style={{ alignItems: 'flex-start' }}>
                        <div>
                          <div className="row" style={{ gap: 5 }}>
                            <span className="badge badge-accent">{p.kind.replace(/_/g, ' ')}</span>
                            {p.stale && <span className="badge badge-danger">stale</span>}
                            <strong className="small">Chapter {p.orderIndex}{p.chapterTitle ? `: ${p.chapterTitle}` : ''}</strong>
                            <span className="tiny muted">{formatRelativeTime(p.createdAt)}</span>
                          </div>
                          <div className="small" style={{ marginTop: 4 }}>{p.diffSummary || 'Proposed edit'}</div>
                          {p.instruction && <div className="small muted">Instruction: “{p.instruction}”</div>}
                        </div>
                        <div className="row">
                          <button className="btn btn-sm btn-teal" disabled={p.stale || busy === `prop:${p.id}`} onClick={() => void applyEditProposal(p)}>{p.kind === 'full_draft' ? 'Use as draft' : 'Apply'}</button>
                          <button className="btn btn-sm" disabled={busy === `prop:${p.id}`} onClick={() => void discardEditProposal(p)}>Discard</button>
                          <button className="btn btn-sm btn-ghost" onClick={() => openTab(bookId, 'write', { branchId, chapterId: p.chapterId })}>Review in chapter</button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )
      ) : (
        <div>
          {historyQuery.isLoading ? <Loading /> : historySets.length === 0 ? (
            <div className="empty">No decided change sets yet.</div>
          ) : (
            <div className="col" style={{ gap: 8 }}>
              {historySets.map((s: any) => <ChangeSetLoader key={s.id} id={s.id} onChanged={refreshAll} readOnly defaultOpen={false} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
