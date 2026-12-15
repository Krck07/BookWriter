import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api';
import { useApp } from '../../lib/context';
import { RunProgress, usePersistentRun, useRunStream } from '../../lib/run';
import { ErrorBox, Loading } from '../../components/common';

export function PlanningFlow({ bookId, branchId, onCreated, onCancel, hasChapters }: { bookId: string; branchId: string; onCreated: (chapterId: string) => void; onCancel?: () => void; hasChapters: boolean }) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const chaptersQuery = useQuery({ queryKey: ['chapters', bookId, branchId], queryFn: () => api('GET', `${base}/chapters`) });
  const chapters: any[] = chaptersQuery.data?.chapters ?? [];
  const head = chapters.length ? chapters[chapters.length - 1] : null;
  const nextOrder = head ? head.orderIndex + 1 : 1;
  const parentKey = head?.id ?? 'root';
  const [steerNote, setSteerNote] = useState('');
  const [runId, setRunId] = usePersistentRun(`chapter-premise-${bookId}-${branchId}-${parentKey}`);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [customText, setCustomText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const ideasQuery = useQuery({
    queryKey: ['ideas', bookId, branchId, 'chapter_premise', parentKey],
    queryFn: () => api('GET', `${base}/ideas?kind=chapter_premise&parentChapterId=${head ? head.id : 'null'}`),
  });
  const allIdeas: any[] = ideasQuery.data?.ideas ?? [];
  const candidates = allIdeas.filter((i) => i.status === 'candidate' || i.status === 'selected');
  const run = useRunStream(runId, {
    onTerminal: (st) => {
      if (!st.terminal) return;
      if (st.error) return;
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'chapter_premise'] });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });

  // Clear a completed run once ideas are safely stored, so a revisit shows the fresh candidates
  useEffect(() => {
    if (runId && run.terminal && run.result && !run.error) {
      // keep result visible until ideas arrive; do not auto-clear immediately so user sees completion
    }
  }, [run.terminal, runId]);

  const generate = async () => {
    setError(null);
    try {
      const res = await api('POST', `${base}/chapter-premise/generate`, { steerNote: steerNote.trim() || undefined, parentChapterId: head?.id });
      setRunId(res.runId);
    } catch (e) {
      setError(e);
    }
  };

  const createFromIdea = async (idea: any) => {
    setBusy(idea.id);
    setError(null);
    try {
      const text = (drafts[idea.id] ?? idea.text).trim();
      const res = await api('POST', `${base}/chapters`, { ideaId: idea.id, text: text !== idea.text ? text : undefined });
      toast(`Chapter ${res.chapter.orderIndex} created`, 'ok');
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['book', bookId] });
      onCreated(res.chapter.id);
    } catch (e) {
      setError(e);
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const saveIdea = async (idea: any) => {
    const text = (drafts[idea.id] ?? idea.text).trim();
    if (!text) return;
    try {
      await api('PATCH', `${base}/ideas/${idea.id}`, { text });
      toast('Candidate saved', 'ok');
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId, 'chapter_premise'] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const createCustom = async () => {
    const text = customText.trim();
    if (!text) return;
    setBusy('custom');
    setError(null);
    try {
      const res = await api('POST', `${base}/chapters`, { text });
      toast(`Chapter ${res.chapter.orderIndex} created`, 'ok');
      setCustomText('');
      void qc.invalidateQueries({ queryKey: ['chapters', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['ideas', bookId, branchId] });
      void qc.invalidateQueries({ queryKey: ['book', bookId] });
      onCreated(res.chapter.id);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const streamingActive = run.status === 'streaming' || run.status === 'connecting';
  const streamIdeas = run.items.filter((it) => !it.kind || it.kind === 'idea');

  return (
    <div className="page-narrow" style={{ maxWidth: 900 }}>
      <div className="page-header">
        <div>
          <div className="row" style={{ gap: 8 }}>
            <h1>Plan chapter {nextOrder}</h1>
            <span className="badge badge-teal">chapter premise ideas</span>
          </div>
          <div className="page-sub">
            {head ? `New chapters are appended after chapter ${head.orderIndex}${head.title ? ` (${head.title})` : ''}. Generate 3–5 possible premises, pick one or write your own — nothing is written until you choose.` : 'This branch is empty. Generate opening possibilities for chapter 1, or write your own premise.'}
          </div>
        </div>
        {hasChapters && onCancel && <button className="btn" onClick={onCancel}>Back to chapter</button>}
      </div>
      {error ? <div style={{ marginBottom: 12 }}><ErrorBox error={error} /></div> : null}
      <div className="card card-pad" style={{ marginBottom: 14 }}>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div className="grow">
            <label className="label">Steer note (optional)</label>
            <input className="input" value={steerNote} onChange={(e) => setSteerNote(e.target.value)} placeholder="e.g. introduce a rival, slow things down, escalate the chase…" onKeyDown={(e) => e.key === 'Enter' && !streamingActive && void generate()} />
          </div>
          <button className="btn btn-primary" onClick={() => void generate()} disabled={streamingActive}>
            {streamingActive ? 'Generating…' : candidates.length ? 'Generate new candidates' : 'Generate chapter ideas'}
          </button>
        </div>
        {runId && (
          <div style={{ marginTop: 10 }}>
            <RunProgress runId={runId} />
            {streamIdeas.length > 0 && (
              <div className="col" style={{ marginTop: 8, gap: 6 }}>
                {streamIdeas.map((it, i) => (
                  <div key={i} className="panel-soft small">{it.item?.text}</div>
                ))}
              </div>
            )}
            {run.terminal && run.result && !run.error && (
              <div className="row" style={{ marginTop: 6 }}>
                <span className="small muted">Candidates saved below.</span>
                <button className="btn btn-ghost btn-sm" onClick={() => setRunId(null)}>Dismiss stream</button>
              </div>
            )}
            {run.terminal && run.error && (
              <div className="row" style={{ marginTop: 6 }}>
                <button className="btn btn-sm" onClick={() => { setRunId(null); void generate(); }}>Retry generation</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setRunId(null)}>Dismiss</button>
              </div>
            )}
          </div>
        )}
      </div>

      {ideasQuery.isLoading ? (
        <Loading label="Loading candidates…" />
      ) : candidates.length === 0 ? (
        <div className="empty" style={{ marginBottom: 14 }}>
          <h3>No chapter premise candidates yet</h3>
          <p className="muted">Generate ideas from your canon and recent story, or write a custom premise below.</p>
        </div>
      ) : (
        <div className="col" style={{ gap: 10, marginBottom: 14 }}>
          {candidates.map((idea: any) => (
            <div key={idea.id} className="card card-pad">
              <div className="row-between" style={{ marginBottom: 6 }}>
                <div className="row" style={{ gap: 6 }}>
                  <span className="badge badge-neutral">{idea.origin === 'ai' ? 'AI candidate' : 'written by you'}</span>
                  {idea.status === 'selected' && <span className="badge badge-ok">selected</span>}
                </div>
                <span className="tiny muted">for head: {head ? `chapter ${head.orderIndex}` : 'empty branch'}</span>
              </div>
              <textarea className="textarea" rows={3} value={drafts[idea.id] ?? idea.text} onChange={(e) => setDrafts({ ...drafts, [idea.id]: e.target.value })} />
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn btn-primary" disabled={busy !== null} onClick={() => void createFromIdea(idea)}>{busy === idea.id ? 'Creating…' : 'Choose & create chapter'}</button>
                <button className="btn" disabled={!drafts[idea.id] || drafts[idea.id] === idea.text} onClick={() => void saveIdea(idea)}>Save edit</button>
                <span className="tiny muted">Choosing creates chapter {nextOrder} with this premise.</span>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="card card-pad">
        <div className="section-label" style={{ marginBottom: 6 }}>Write my own premise</div>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <textarea className="textarea grow" rows={3} value={customText} onChange={(e) => setCustomText(e.target.value)} placeholder="Describe what happens in this chapter in 1–3 sentences…" />
          <button className="btn btn-teal" disabled={!customText.trim() || busy !== null} onClick={() => void createCustom()}>{busy === 'custom' ? 'Creating…' : `Create chapter ${nextOrder}`}</button>
        </div>
        <div className="hint">Custom premises are saved as a selected user idea. Beats can be generated afterwards.</div>
      </div>
    </div>
  );
}
