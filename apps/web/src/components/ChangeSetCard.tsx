import React, { useState } from 'react';
import { api, errorMessage, formatDate } from '../lib/api';
import { useApp } from '../lib/context';
import { Badge, ErrorBox, StatusBadge } from './common';

function pretty(v: unknown): string {
  if (v === undefined) return '—';
  if (v === null) return 'null';
  if (typeof v === 'string') return v.length > 900 ? `${v.slice(0, 900)}…` : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = JSON.stringify(v, null, 2);
  return s.length > 900 ? `${s.slice(0, 900)}…` : s;
}

function changeTitle(c: any): string {
  const a = c.after ?? {};
  const b = c.before ?? {};
  return a.name || a.title || b.name || b.title || (c.targetKind === 'world_profile' ? 'World profile' : c.targetId ? `${c.targetKind} ${String(c.targetId).slice(0, 8)}` : c.targetKind);
}

export function ChangeSetCard({
  changeSet,
  onChanged,
  readOnly,
  defaultOpen = true,
}: {
  changeSet: any;
  onChanged?: () => void;
  readOnly?: boolean;
  defaultOpen?: boolean;
}) {
  const { toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState(defaultOpen);
  const changes: any[] = changeSet.changes ?? [];
  const hasPending = changes.some((c) => c.status === 'pending');
  const hasConflict = changes.some((c) => c.status === 'conflict') || changeSet.status === 'conflict';

  const act = async (key: string, fn: () => Promise<any>, okMsg?: string) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      if (okMsg) toast(okMsg, 'ok');
      onChanged?.();
    } catch (e) {
      setErr(e);
      toast(errorMessage(e), 'error');
      onChanged?.();
    } finally {
      setBusy(null);
    }
  };

  const acceptChange = (changeId: string) => act(`a-${changeId}`, () => api('POST', `/api/change-sets/${changeSet.id}/changes/${changeId}/accept`), 'Change accepted');
  const rejectChange = (changeId: string) => act(`r-${changeId}`, () => api('POST', `/api/change-sets/${changeSet.id}/changes/${changeId}/reject`), 'Change rejected');
  const acceptSet = () => act('a-set', () => api('POST', `/api/change-sets/${changeSet.id}/accept`), 'Change set accepted');
  const rejectSet = () => act('r-set', () => api('POST', `/api/change-sets/${changeSet.id}/reject`), 'Change set rejected');

  const scopeLabel = changeSet.scope === 'world_draft' ? 'World draft' : changeSet.scope === 'world_canon' ? 'World canon' : `Chapter ${changeSet.targetPos} canon`;

  return (
    <div className="card card-pad" style={{ marginBottom: 12, borderColor: hasConflict ? '#dc9a91' : undefined }}>
      <div className="row-between" style={{ alignItems: 'flex-start' }}>
        <div className="grow">
          <div className="row" style={{ gap: 6 }}>
            <Badge color={changeSet.scope === 'world_draft' ? 'gold' : 'teal'}>{scopeLabel}</Badge>
            <StatusBadge status={changeSet.status} />
            {hasConflict && <Badge color="danger">needs review</Badge>}
            <span className="tiny muted">{formatDate(changeSet.createdAt)}</span>
          </div>
          {changeSet.summary && <div style={{ marginTop: 6, fontWeight: 550 }}>{changeSet.summary}</div>}
        </div>
        <div className="row" style={{ flexShrink: 0 }}>
          <button className="btn btn-ghost btn-sm" onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide' : `Show ${changes.length} change${changes.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
      {open && (
        <>
          {hasConflict && (
            <div className="alert alert-warn" style={{ marginTop: 8 }}>
              One or more changes conflict with newer edits. Reject or regenerate the affected proposals.
            </div>
          )}
          {err ? (
            <div style={{ marginTop: 8 }}>
              <ErrorBox error={err} />
            </div>
          ) : null}
          <div className="col" style={{ marginTop: 10, gap: 8 }}>
            {changes.map((c: any) => {
              const locked: string[] = c.lockedFields ?? [];
              return (
                <div key={c.id} className={`patch-card ${c.status === 'conflict' ? 'conflict' : ''}`} style={{ opacity: c.status === 'superseded' || c.status === 'rejected' ? 0.72 : 1 }}>
                  <div className="row-between" style={{ alignItems: 'flex-start' }}>
                    <div className="grow">
                      <div className="row" style={{ gap: 5 }}>
                        <Badge color={c.op === 'delete' ? 'danger' : c.op === 'add' ? 'ok' : 'accent'}>{c.op}</Badge>
                        <Badge color="neutral">{c.targetKind.replace(/_/g, ' ')}</Badge>
                        <strong style={{ fontSize: 13 }}>{changeTitle(c)}</strong>
                        {c.confidence !== null && c.confidence !== undefined && <span className="tiny muted">conf {(Number(c.confidence) * 100).toFixed(0)}%</span>}
                        <StatusBadge status={c.status} />
                      </div>
                      {c.rationale && <div className="small" style={{ marginTop: 4 }}>{c.rationale}</div>}
                      {c.excerpt && <div className="small muted" style={{ fontStyle: 'italic', marginTop: 3 }}>“{c.excerpt}”</div>}
                    </div>
                    {!readOnly && c.status === 'pending' && (
                      <div className="row" style={{ flexShrink: 0 }}>
                        <button className="btn btn-sm btn-teal" disabled={!!busy} onClick={() => acceptChange(c.id)}>
                          {busy === `a-${c.id}` ? '…' : 'Accept'}
                        </button>
                        <button className="btn btn-sm" disabled={!!busy} onClick={() => rejectChange(c.id)}>
                          {busy === `r-${c.id}` ? '…' : 'Reject'}
                        </button>
                      </div>
                    )}
                  </div>
                  {(c.diffs ?? []).length > 0 && (
                    <div style={{ marginTop: 6 }}>
                      {c.diffs.map((d: any) => {
                        const isLocked = locked.some((lf) => d.path === lf || d.path.startsWith(`${lf}.`));
                        return (
                          <div className="diff-row" key={d.path}>
                            <div className="diff-path">
                              {d.path}
                              {isLocked && <span className="locked-chip">locked</span>}
                            </div>
                            <div className="col" style={{ gap: 3 }}>
                              {d.change !== 'added' && <div className="diff-old">{pretty(d.before)}</div>}
                              {d.change !== 'removed' && <div className="diff-new">{pretty(d.after)}</div>}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {c.status === 'conflict' && (
                    <div className="alert alert-warn" style={{ marginTop: 6 }}>
                      This change conflicts with the current record (baseline changed). Reject it or regenerate the proposal.
                    </div>
                  )}
                  {c.status === 'accepted' && c.resultingVersionId && <div className="tiny muted" style={{ marginTop: 5 }}>Applied as version {String(c.resultingVersionId).slice(0, 8)}</div>}
                </div>
              );
            })}
            {changes.length === 0 && <div className="muted small">No changes in this set.</div>}
          </div>
          {!readOnly && (hasPending || (changeSet.status !== 'accepted' && changeSet.status !== 'rejected' && changeSet.status !== 'superseded' && changes.length > 0)) && (
            <div className="row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
              {hasPending && (
                <button className="btn btn-sm btn-teal" disabled={!!busy} onClick={acceptSet}>
                  {busy === 'a-set' ? 'Applying…' : 'Accept all remaining'}
                </button>
              )}
              {hasPending && (
                <button className="btn btn-sm" disabled={!!busy} onClick={rejectSet}>
                  {busy === 'r-set' ? 'Rejecting…' : 'Reject all'}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
