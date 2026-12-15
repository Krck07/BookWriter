import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, formatRelativeTime } from '../../lib/api';
import { useApp } from '../../lib/context';

function pinTargetFor(item: any): { targetKind: string; targetId: string } | null {
  if (item.kind === 'entity_version' && item.entityId) return { targetKind: 'entity', targetId: item.entityId };
  if (item.kind === 'thread_version' && item.threadId) return { targetKind: 'thread', targetId: item.threadId };
  if (item.kind === 'timeline_event' && item.id) return { targetKind: 'timeline_event', targetId: item.id };
  return null;
}

export function ContextTab({ bookId, branchId, chapterId }: { bookId: string; branchId: string; chapterId: string }) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const runsQuery = useQuery({
    queryKey: ['runs', 'chapter-context', chapterId],
    queryFn: () => api('GET', `/api/runs?chapterId=${chapterId}&limit=15`),
  });
  const pinsQuery = useQuery({
    queryKey: ['pins', bookId, branchId],
    queryFn: () => api('GET', `/api/books/${bookId}/context-pins?branchId=${branchId}`),
  });
  const runs: any[] = runsQuery.data?.runs ?? [];
  const withManifest = runs.filter((r: any) => r.contextManifest && r.contextManifest.version === 1);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const selected = withManifest.find((r: any) => r.id === selectedRunId) ?? withManifest[0] ?? null;
  useEffect(() => {
    if (!selectedRunId && withManifest[0]) setSelectedRunId(withManifest[0].id);
  }, [withManifest.length]);
  const manifest = selected?.contextManifest;
  const [showRaw, setShowRaw] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const addPin = async (item: any, mode: 'always_include' | 'never_include') => {
    const target = pinTargetFor(item);
    if (!target) {
      toast('Only entities, threads and timeline events can be pinned', 'info');
      return;
    }
    setBusy(`${mode}:${target.targetId}`);
    try {
      await api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: target.targetKind, targetId: target.targetId, mode, note: item.title ?? item.snippet?.slice(0, 80) ?? null });
      toast(mode === 'always_include' ? 'Pinned to always include in future runs' : 'Pinned to never include in future runs', 'ok');
      await qc.invalidateQueries({ queryKey: ['pins', bookId, branchId] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const removePin = async (id: string) => {
    try {
      await api('DELETE', `/api/books/${bookId}/context-pins/${id}`);
      await qc.invalidateQueries({ queryKey: ['pins', bookId, branchId] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const pins: any[] = pinsQuery.data?.pins ?? [];

  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row-between">
        <strong className="small">What the AI used</strong>
        <div className="row">
          <button className="btn btn-ghost btn-xs" onClick={() => void runsQuery.refetch()}>Refresh</button>
        </div>
      </div>
      {runsQuery.isLoading && <div className="small muted">Loading run manifests…</div>}
      {!runsQuery.isLoading && withManifest.length === 0 && (
        <div className="empty" style={{ padding: 16 }}>
          <div className="small">No context manifest yet. Generate a draft, chat edit or run a memory pass to inspect exactly what the model saw.</div>
        </div>
      )}
      {withManifest.length > 0 && (
        <>
          <select className="select select-sm" value={selected?.id ?? ''} onChange={(e) => setSelectedRunId(e.target.value)}>
            {withManifest.map((r: any) => (
              <option key={r.id} value={r.id}>{r.task} · {formatRelativeTime(r.createdAt)} · {r.status}</option>
            ))}
          </select>
        </>
      )}
      {manifest && (
        <>
          <div className="panel-soft small">
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <span className="badge badge-teal">cutoff {manifest.cutoff === null || manifest.cutoff === undefined ? '—' : manifest.cutoff}</span>
              <span className="badge badge-neutral">{manifest.model?.provider}/{manifest.model?.model}</span>
              <span className="badge badge-neutral">window {Number(manifest.budget?.contextWindow ?? 0).toLocaleString()}</span>
              <span className="badge badge-neutral">reserve {Number(manifest.budget?.outputReserve ?? 0).toLocaleString()}</span>
              {manifest.model?.source && <span className="badge badge-neutral">{manifest.model.source} window</span>}
            </div>
            <div style={{ marginTop: 8 }}>
              <div className="row-between tiny muted"><span>Estimated context used</span><span>{Number(manifest.budget?.estimatedUsed ?? 0).toLocaleString()} / {Number(manifest.budget?.usable ?? 0).toLocaleString()} usable tokens</span></div>
              <div className="progress-track" style={{ marginTop: 3 }}>
                <div className="progress-fill" style={{ width: `${Math.min(100, Math.round(((manifest.budget?.estimatedUsed ?? 0) / Math.max(1, manifest.budget?.usable ?? 1)) * 100))}%` }} />
              </div>
            </div>
            {manifest.fallbacks?.length > 0 && (
              <div className="tiny" style={{ marginTop: 6 }}>
                <span className="badge badge-gold">fallback</span> {manifest.fallbacks.map((f: any) => `${f.leg}: ${f.reason}`).join(' · ')}
              </div>
            )}
          </div>

          {pins.length > 0 && (
            <div>
              <div className="section-label" style={{ marginBottom: 4 }}>Context pins (apply to future runs)</div>
              <div className="row" style={{ gap: 5 }}>
                {pins.map((p: any) => (
                  <span key={p.id} className="chip" title={p.note ?? ''}>
                    {p.mode === 'always_include' ? '📌 always' : '🚫 never'} · {p.targetKind.replace(/_/g, ' ')} {String(p.targetId ?? '').slice(0, 8)}
                    <button onClick={() => void removePin(p.id)} title="Remove pin">✕</button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="col" style={{ gap: 6 }}>
            {(manifest.slots ?? []).filter((s: any) => s.slot !== 'system' && (s.items?.length > 0 || s.dropped?.length > 0)).map((slot: any) => (
              <div key={slot.slot} className="panel-soft">
                <div className="row-between" style={{ marginBottom: 4 }}>
                  <strong className="small">{slot.slot.replace(/_/g, ' ')}</strong>
                  <span className="tiny muted">p{slot.priority} · {slot.tokens} tok · {slot.items?.length ?? 0} item{slot.items?.length === 1 ? '' : 's'}</span>
                </div>
                {(slot.items ?? []).map((it: any, idx: number) => {
                  const target = pinTargetFor(it);
                  return (
                    <div key={idx} style={{ borderTop: '1px dashed var(--border)', paddingTop: 5, marginTop: 5 }}>
                      <div className="row" style={{ gap: 4 }}>
                        <span className="badge badge-neutral">{it.kind}</span>
                        {it.band && <span className={`badge ${it.band === 'high' ? 'badge-ok' : it.band === 'mid' ? 'badge-gold' : 'badge-neutral'}`}>{it.band}</span>}
                        {it.score !== undefined && <span className="tiny muted">score {(Number(it.score) * 100).toFixed(0)}%</span>}
                        {it.reason && <span className="tiny muted">{String(it.reason).replace(/_/g, ' ')}</span>}
                        <span className="tiny muted" style={{ marginLeft: 'auto' }}>{it.tokens} tok</span>
                      </div>
                      <div className="small" style={{ marginTop: 2 }}>{it.snippet}</div>
                    </div>
                  );
                })}
                {slot.slot === 'retrieved_evidence' && (slot.dropped ?? []).filter((d: any) => d.band === 'mid').length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <div className="section-label" style={{ marginBottom: 4 }}>Possibly relevant — not included</div>
                    {(slot.dropped ?? []).filter((d: any) => d.band === 'mid').map((d: any, idx: number) => {
                      const target = pinTargetFor(d);
                      return (
                        <div key={idx} className="card card-pad" style={{ padding: 8, marginBottom: 5 }}>
                          <div className="row" style={{ gap: 4 }}>
                            <span className="badge badge-neutral">{d.kind}</span>
                            <span className="badge badge-gold">mid</span>
                            <span className="tiny muted">score {(Number(d.score) * 100).toFixed(0)}%</span>
                          </div>
                          {d.title && <div className="small" style={{ fontWeight: 600, marginTop: 3 }}>{d.title}</div>}
                          <div className="small muted" style={{ marginTop: 2 }}>{d.snippet}</div>
                          {target ? (
                            <div className="row" style={{ marginTop: 5 }}>
                              <button className="btn btn-xs btn-teal" disabled={!!busy} onClick={() => void addPin(d, 'always_include')}>Include in future runs</button>
                              <button className="btn btn-xs" disabled={!!busy} onClick={() => void addPin(d, 'never_include')}>Exclude</button>
                            </div>
                          ) : (
                            <div className="tiny muted" style={{ marginTop: 3 }}>Chunks and memories can't be pinned individually.</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {(slot.dropped ?? []).filter((d: any) => d.band === 'low').length > 0 && (
                  <div className="tiny muted" style={{ marginTop: 6 }}>{(slot.dropped ?? []).filter((d: any) => d.band === 'low').length} low-confidence candidate(s) excluded below threshold.</div>
                )}
                {slot.truncated && <div className="tiny muted" style={{ marginTop: 4 }}>Trimmed to fit the context budget.</div>}
              </div>
            ))}
          </div>
          {manifest.notes?.length > 0 && (
            <div className="panel-soft small">
              <div className="section-label" style={{ marginBottom: 2 }}>Notes</div>
              {manifest.notes.map((n: string, i: number) => <div key={i} className="muted">· {n}</div>)}
            </div>
          )}
          <button className="btn btn-ghost btn-xs" style={{ alignSelf: 'flex-start' }} onClick={() => setShowRaw((v) => !v)}>{showRaw ? 'Hide raw manifest' : 'View raw manifest JSON'}</button>
          {showRaw && <pre className="mono panel-soft" style={{ maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{JSON.stringify(manifest, null, 2)}</pre>}
        </>
      )}
    </div>
  );
}
