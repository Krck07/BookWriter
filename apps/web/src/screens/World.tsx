import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ENTITY_DETAIL_KEYS, ENTITY_TYPES, type EntityType } from '@bookwriter/shared';
import { api, errorMessage, formatDate } from '../lib/api';
import { useApp } from '../lib/context';
import { RunProgress, usePersistentRun, useRunStream, type RunState } from '../lib/run';
import { ConfirmDialog, ErrorBox, Field, Loading, Modal, StatusBadge, Tabs } from '../components/common';
import { ChangeSetCard } from '../components/ChangeSetCard';

const TYPE_LABEL: Record<string, string> = {
  character: 'Characters',
  location: 'Locations',
  faction: 'Factions',
  item: 'Items',
  rule: 'Rules',
  lore: 'Lore',
  other: 'Other',
};
const TYPE_COLOR: Record<string, string> = { character: 'accent', location: 'teal', faction: 'purple', item: 'gold', rule: 'neutral', lore: 'neutral', other: 'neutral' };
const BOARDS: Array<{ id: string; label: string; types?: EntityType[] }> = [
  { id: 'characters', label: 'Characters', types: ['character'] },
  { id: 'locations', label: 'Locations', types: ['location'] },
  { id: 'factions', label: 'Factions', types: ['faction'] },
  { id: 'items', label: 'Items & Rules', types: ['item', 'rule'] },
  { id: 'lore', label: 'Lore & Other', types: ['lore', 'other'] },
  { id: 'relations', label: 'Relations' },
  { id: 'threads', label: 'Threads & Hooks' },
  { id: 'profile', label: 'World Profile' },
  { id: 'timeline', label: 'Timeline' },
];

interface DetailRow { key: string; value: string }

function splitList(s: string): string[] {
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

// ---------------- Entity editor drawer ----------------
function EntityEditor({
  bookId,
  branchId,
  mode,
  entity,
  isNew,
  initialType,
  onClose,
  onChanged,
  onSelectForAssist,
}: {
  bookId: string;
  branchId: string;
  mode: 'draft' | 'canon';
  entity: any | null;
  isNew?: boolean;
  initialType?: EntityType;
  onClose: () => void;
  onChanged: () => void;
  onSelectForAssist?: (id: string | null) => void;
}) {
  const { toast } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const [type, setType] = useState<EntityType>((entity?.type as EntityType) ?? initialType ?? 'character');
  const [name, setName] = useState(entity?.name ?? '');
  const [aliases, setAliases] = useState((entity?.aliases ?? []).join(', '));
  const [summary, setSummary] = useState(entity?.summary ?? '');
  const [details, setDetails] = useState<DetailRow[]>([]);
  const [locked, setLocked] = useState<string[]>(entity?.lockedFields ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [regenField, setRegenField] = useState('');
  const [regenInstruction, setRegenInstruction] = useState('');
  const [regenRunId, setRegenRunId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<any>(null);
  const [previewVersion, setPreviewVersion] = useState<any>(null);
  const [regenResult, setRegenResult] = useState<any>(null);

  const initDetails = (ent: any, t: EntityType): DetailRow[] => {
    const existing = ent?.details ?? {};
    const keys = [...(ENTITY_DETAIL_KEYS[t] ?? []), ...Object.keys(existing).filter((k) => !(ENTITY_DETAIL_KEYS[t] ?? []).includes(k))];
    return keys.map((k) => ({ key: k, value: existing[k] ?? '' }));
  };

  useEffect(() => {
    if (!entity) return;
    setType(entity.type);
    setName(entity.name);
    setAliases((entity.aliases ?? []).join(', '));
    setSummary(entity.summary ?? '');
    setDetails(initDetails(entity, entity.type));
    setLocked(entity.lockedFields ?? []);
  }, [entity?.versionId]);
  useEffect(() => {
    onSelectForAssist?.(isNew ? null : entity?.id ?? null);
  }, [entity?.id, isNew]);
  useEffect(() => {
    if (isNew) setDetails(initDetails(null, type));
  }, [isNew]);

  const historyQuery = useQuery({
    queryKey: ['entity-history', bookId, branchId, entity?.id],
    queryFn: () => api('GET', `${base}/entities/${entity!.id}/history`),
    enabled: mode === 'canon' && !!entity?.id && !isNew,
  });

  const regenRun = useRunStream(regenRunId, {
    onTerminal: (st) => {
      if (st.terminal) {
        setRegenResult(st.result ?? { error: st.error });
        void qc.invalidateQueries({ queryKey: ['world', bookId, branchId] });
        void qc.invalidateQueries({ queryKey: ['changesets', bookId, branchId] });
        void qc.invalidateQueries({ queryKey: ['inbox'] });
      }
    },
  });

  const isLocked = (f: string) => locked.includes(f);
  const toggleLock = (f: string) => setLocked((prev) => (prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]));

  const save = async () => {
    if (!name.trim()) {
      setError(new Error('Name is required'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const det: Record<string, string> = {};
      for (const d of details) if (d.key.trim() && d.value.trim()) det[d.key.trim()] = d.value;
      const payload = { type, name: name.trim(), aliases: splitList(aliases), summary, details: det, lockedFields: locked };
      if (isNew) {
        await api('POST', `${base}/entities`, payload);
        toast('Entity added', 'ok');
      } else {
        await api('PATCH', `${base}/entities/${entity.id}`, payload);
        toast('Entity saved', 'ok');
      }
      onChanged();
      if (isNew) onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!entity || isNew) return;
    setBusy(true);
    setError(null);
    try {
      await api('DELETE', `${base}/entities/${entity.id}`);
      toast('Entity deleted', 'ok');
      setConfirmDelete(false);
      onChanged();
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const startRegenerate = async () => {
    if (!entity?.id) return;
    try {
      setRegenResult(null);
      const res = await api('POST', `${base}/entities/${entity.id}/regenerate`, { action: 'regenerate', field: regenField || undefined, instruction: regenInstruction.trim() });
      setRegenRunId(res.runId);
    } catch (e) {
      setError(e);
    }
  };

  const restoreVersion = async () => {
    if (!entity || !confirmRestore) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `${base}/entities/${entity.id}/restore`, { versionId: confirmRestore.id });
      toast('Version restored as a new canon version', 'ok');
      setConfirmRestore(null);
      onChanged();
      void qc.invalidateQueries({ queryKey: ['entity-history', bookId, branchId, entity.id] });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const fieldLabel = (f: string, text: string) => (
    <span className="row" style={{ gap: 4 }}>
      <span>{text}</span>
      <button type="button" className={`btn btn-xs ${isLocked(f) ? 'btn-primary' : 'btn-ghost'}`} title={isLocked(f) ? 'Locked — AI cannot change this field' : 'Lock this field against AI changes'} onClick={() => toggleLock(f)}>
        {isLocked(f) ? '🔒' : '🔓'}
      </button>
    </span>
  );

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="drawer scroll-thin" role="dialog" aria-label="Entity editor">
        <div className="modal-head" style={{ position: 'sticky', top: 0, background: 'var(--surface)', zIndex: 2 }}>
          <div>
            <h3>{isNew ? 'New entity' : entity?.name}</h3>
            <div className="tiny muted">{mode === 'draft' ? 'Draft world · edits append a proposed version' : 'Canon · edits take effect at the next position'}</div>
          </div>
          <div className="row">
            {!isNew && (
              <button className="btn btn-sm btn-danger" onClick={() => setConfirmDelete(true)}>Delete</button>
            )}
            <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>
        <div style={{ padding: 16 }}>
          {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
          <Field label={fieldLabel('type', 'Type')} hint={isNew ? 'Type can be changed later; AI never changes it.' : undefined}>
            <select className="select" value={type} disabled={!isNew && mode === 'draft' ? false : false} onChange={(e) => { const t = e.target.value as EntityType; setType(t); if (!isNew) return; setDetails(initDetails(null, t)); }}>
              {ENTITY_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
            </select>
          </Field>
          <Field label={fieldLabel('name', 'Name')}>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={fieldLabel('aliases', 'Aliases')} hint="Comma-separated. Aliases help mention detection and card matching.">
            <input className="input" value={aliases} onChange={(e) => setAliases(e.target.value)} />
          </Field>
          <Field label={fieldLabel('summary', 'Summary')}>
            <textarea className="textarea" rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
          </Field>
          <div className="section-label" style={{ margin: '12px 0 6px' }}>Details</div>
          {details.map((d, idx) => {
            const lockedKey = `details.${d.key}`;
            const conventional = (ENTITY_DETAIL_KEYS[type] ?? []).includes(d.key) || d.key.startsWith('custom_');
            return (
              <div key={idx} className="field">
                <div className="row" style={{ marginBottom: 3 }}>
                  {conventional && !d.key.startsWith('custom_') ? (
                    <span className="label" style={{ margin: 0 }}>{d.key.replace(/_/g, ' ')}</span>
                  ) : (
                    <input className="input input-sm" style={{ width: 150 }} value={d.key} placeholder="key" onChange={(e) => setDetails((prev) => prev.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)))} />
                  )}
                  <button type="button" className={`btn btn-xs ${isLocked(lockedKey) ? 'btn-primary' : 'btn-ghost'}`} onClick={() => toggleLock(lockedKey)}>{isLocked(lockedKey) ? '🔒' : '🔓'}</button>
                  <span style={{ flex: 1 }} />
                  {!ENTITY_DETAIL_KEYS[type]?.includes(d.key) || d.key.startsWith('custom_') ? (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setDetails((prev) => prev.filter((_, i) => i !== idx))}>Remove</button>
                  ) : null}
                </div>
                <textarea className="textarea" rows={2} value={d.value} onChange={(e) => setDetails((prev) => prev.map((x, i) => (i === idx ? { ...x, value: e.target.value } : x)))} />
              </div>
            );
          })}
          <button type="button" className="btn btn-sm" onClick={() => setDetails((prev) => [...prev, { key: 'custom_key', value: '' }])}>+ Custom field</button>

          <div className="row" style={{ marginTop: 16 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : isNew ? 'Add entity' : 'Save changes'}</button>
            <button className="btn" onClick={onClose}>Close</button>
          </div>

          {!isNew && (
            <>
              <div className="divider" />
              <div className="section-label" style={{ marginBottom: 6 }}>Regenerate with AI</div>
              <div className="panel-soft">
                <div className="row" style={{ marginBottom: 6 }}>
                  <select className="select select-sm" style={{ width: 170 }} value={regenField} onChange={(e) => setRegenField(e.target.value)}>
                    <option value="">Whole entry</option>
                    <option value="summary">Summary</option>
                    <option value="name">Name</option>
                    <option value="details.appearance">Appearance</option>
                    <option value="details.personality">Personality</option>
                    <option value="details.goals">Goals</option>
                    <option value="details.background">Background</option>
                    {details.filter((d) => d.key).map((d) => <option key={d.key} value={`details.${d.key}`}>details.{d.key}</option>)}
                  </select>
                  <input className="input input-sm grow" placeholder="Optional instruction (e.g. 'make them more mysterious')" value={regenInstruction} onChange={(e) => setRegenInstruction(e.target.value)} />
                  <button className="btn btn-sm btn-teal" disabled={regenRun.status === 'streaming' || regenRun.status === 'connecting'} onClick={() => void startRegenerate()}>Regenerate</button>
                </div>
                <div className="hint">Locked fields are never changed by AI. The result arrives as a patch card for you to accept or reject.</div>
                {props_regenRun(regenRun, regenResult, setRegenRunId)}
              </div>
            </>
          )}

          {mode === 'canon' && !isNew && (
            <>
              <div className="divider" />
              <div className="section-label" style={{ marginBottom: 6 }}>Version history</div>
              {historyQuery.isLoading ? (
                <Loading label="Loading history…" />
              ) : (
                <div className="col" style={{ gap: 6 }}>
                  {(historyQuery.data?.history ?? []).map((v: any) => (
                    <div key={v.id} className="panel-soft">
                      <div className="row-between">
                        <div className="row" style={{ gap: 6 }}>
                          <strong className="small">v{v.versionNo}</strong>
                          {v.isCurrent && <span className="badge badge-ok">current</span>}
                          <span className="badge badge-neutral">pos {v.effectivePos}</span>
                          <span className="badge badge-neutral">{v.sourceKind?.replace(/_/g, ' ')}</span>
                        </div>
                        <span className="tiny muted">{formatDate(v.createdAt)}</span>
                      </div>
                      <div className="small" style={{ marginTop: 4 }}><strong>{v.name}</strong> — {v.summary?.slice(0, 140)}</div>
                      <div className="row" style={{ marginTop: 6 }}>
                        <button className="btn btn-xs" onClick={() => setPreviewVersion(previewVersion?.id === v.id ? null : v)}>{previewVersion?.id === v.id ? 'Hide' : 'Preview'}</button>
                        {!v.isCurrent && <button className="btn btn-xs" onClick={() => setConfirmRestore(v)}>Restore</button>}
                      </div>
                      {previewVersion?.id === v.id && (
                        <div className="small" style={{ marginTop: 6 }}>
                          <div className="muted">Aliases: {v.aliases?.join(', ') || '—'}</div>
                          <div style={{ marginTop: 4 }}>{v.summary}</div>
                          {Object.entries(v.details ?? {}).map(([k, val]) => (
                            <div key={k} style={{ marginTop: 4 }}><strong>{k}:</strong> {String(val)}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                  {(historyQuery.data?.history ?? []).length === 0 && <div className="muted small">No canon history yet.</div>}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${entity?.name}?`}
          message={mode === 'draft' ? 'This removes the entity from the draft world and deletes draft relations that reference it.' : 'This appends a deleted canon version at the next position and removes active relations that reference it. History is preserved.'}
          confirmLabel="Delete entity"
          danger
          busy={busy}
          onConfirm={() => void doDelete()}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
      {confirmRestore && (
        <ConfirmDialog
          title={`Restore version ${confirmRestore.versionNo}?`}
          message={`This creates a new canon version at the next position copying "${confirmRestore.name}" from v${confirmRestore.versionNo}. Older versions remain in history.`}
          confirmLabel="Restore version"
          busy={busy}
          onConfirm={() => void restoreVersion()}
          onCancel={() => setConfirmRestore(null)}
        />
      )}
    </div>
  );
}

function props_regenRun(run: any, result: any, clear: (id: string | null) => void) {
  if (!run.runId) {
    if (!result) return null;
    return (
      <div className="alert alert-info" style={{ marginTop: 8 }}>
        No pending patch was created.{result.error?.message ? ` ${result.error.message}` : ''}
      </div>
    );
  }
  return (
    <div>
      <RunProgress runId={run.runId} compact />
      {run.status === 'terminal' && run.result && (
        <div className="small" style={{ marginTop: 6 }}>
          {run.result.changeSetId ? 'Patch ready in Pending patches.' : (run.result.reply || run.result.notes?.join(' ') || 'No changes proposed.')}
        </div>
      )}
    </div>
  );
}

// ---------------- Merge modal ----------------
function MergeModal({ bookId, branchId, duplicate, onClose, onChanged }: { bookId: string; branchId: string; duplicate: any; onClose: () => void; onChanged: () => void }) {
  const { toast } = useApp();
  const [a, b] = duplicate.entities;
  const [survivorId, setSurvivorId] = useState(a.id);
  const [mergedId, setMergedId] = useState(b.id);
  const [name, setName] = useState(a.name);
  const [aliases, setAliases] = useState([...new Set([...(a.aliases ?? []), ...(b.aliases ?? []), b.name !== a.name ? b.name : ''].filter(Boolean))].join(', '));
  const [summary, setSummary] = useState(a.summary?.length >= b.summary?.length ? a.summary : b.summary);
  const [detailsText, setDetailsText] = useState(() => {
    const merged: Record<string, string> = { ...(b.details ?? {}) };
    for (const [k, v] of Object.entries(a.details ?? {})) if (v) merged[k] = String(v);
    return JSON.stringify(merged, null, 2);
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const swap = () => {
    const ns = mergedId;
    const nm = survivorId;
    setSurvivorId(ns);
    setMergedId(nm);
    const ent = duplicate.entities.find((e: any) => e.id === ns);
    if (ent) {
      setName(ent.name);
      setSummary(ent.summary ?? '');
    }
  };

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      let details = {};
      try {
        details = JSON.parse(detailsText || '{}');
      } catch {
        throw new Error('Details must be valid JSON key/value object');
      }
      await api('POST', `/api/books/${bookId}/branches/${branchId}/entities/merge`, {
        survivorId,
        mergedId,
        preview: { name: name.trim(), aliases: splitList(aliases), summary, details },
      });
      toast('Entities merged', 'ok');
      onChanged();
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Merge duplicate entities"
      onClose={onClose}
      size="lg"
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={() => void apply()} disabled={busy}>{busy ? 'Merging…' : 'Merge entities'}</button>
        </>
      }
    >
      {error ? <div style={{ marginBottom: 10 }}><ErrorBox error={error} /></div> : null}
      <div className="alert alert-info" style={{ marginBottom: 10 }}>
        Matched on: {duplicate.reason}. Choose which entity survives. The merged entity is archived and never becomes canon; draft relations are re-pointed to the survivor.
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <div className="panel-soft grow">
          <div className="tiny muted">SURVIVOR</div>
          <strong>{duplicate.entities.find((e: any) => e.id === survivorId)?.name}</strong>
        </div>
        <button className="btn btn-sm" onClick={swap}>⇄ Swap</button>
        <div className="panel-soft grow">
          <div className="tiny muted">MERGED &amp; ARCHIVED</div>
          <strong>{duplicate.entities.find((e: any) => e.id === mergedId)?.name}</strong>
        </div>
      </div>
      <Field label="Result name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Combined aliases (comma-separated)"><input className="input" value={aliases} onChange={(e) => setAliases(e.target.value)} /></Field>
      <Field label="Summary"><textarea className="textarea" rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} /></Field>
      <Field label="Details JSON" hint="Edit the combined details before merging."><textarea className="textarea mono" rows={6} value={detailsText} onChange={(e) => setDetailsText(e.target.value)} /></Field>
    </Modal>
  );
}

// ---------------- Main World screen ----------------
export function World({ bookId, branchId }: { bookId: string; branchId: string }) {
  const { toast, activeBook } = useApp();
  const qc = useQueryClient();
  const base = `/api/books/${bookId}/branches/${branchId}`;
  const [boardTab, setBoardTab] = useState('characters');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<{ entity: any | null; isNew?: boolean; type?: EntityType } | null>(null);
  const [mergeDup, setMergeDup] = useState<any>(null);
  const [profileDraft, setProfileDraft] = useState({ summary: '', genre: '', tone: '' });
  const [profileDirty, setProfileDirty] = useState(false);
  const [confirmCommit, setConfirmCommit] = useState(false);
  const [commitError, setCommitError] = useState<unknown>(null);
  const [commitBusy, setCommitBusy] = useState(false);
  const [showSeed, setShowSeed] = useState(false);
  const [seedText, setSeedText] = useState('');
  const [guidance, setGuidance] = useState({ genre: '', tone: '', characterCount: '', locationCount: '', factionCount: '', extras: '' });
  const [seedRunId, setSeedRunId] = usePersistentRun(`world-seed-${bookId}-${branchId}`);
  const [assistRunId, setAssistRunId] = useState<string | null>(null);
  const [assistThreadId, setAssistThreadId] = useState<string | null>(null);
  const [assistMessage, setAssistMessage] = useState('');
  const [assistEntityId, setAssistEntityId] = useState<string | null>(null);
  const [assistError, setAssistError] = useState<unknown>(null);
  const [confirmCommitPending, setConfirmCommitPending] = useState(false);

  // Relation modal state
  const [relEdit, setRelEdit] = useState<any | null>(null);
  const [relForm, setRelForm] = useState({ fromEntityId: '', toEntityId: '', kind: 'knows', description: '' });
  // Thread modal state
  const [threadEdit, setThreadEdit] = useState<any | null>(null);
  const [threadForm, setThreadForm] = useState({ title: '', description: '', state: 'open' });

  const worldQuery = useQuery({
    queryKey: ['world', bookId, branchId],
    queryFn: () => api('GET', `${base}/world`),
  });
  const world = worldQuery.data?.world;
  const mode: 'draft' | 'canon' = world?.mode ?? 'draft';
  const staging = mode === 'draft';
  const refreshWorld = () => {
    void qc.invalidateQueries({ queryKey: ['world', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['changesets', bookId, branchId] });
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['threads', bookId, branchId, 'world_assist'] });
    void qc.invalidateQueries({ queryKey: ['book', bookId] });
    void qc.invalidateQueries({ queryKey: ['books'] });
  };

  const changeSetsQuery = useQuery({
    queryKey: ['changesets', bookId, branchId],
    queryFn: () => api('GET', `${base}/change-sets?status=all&includeChanges=1`),
  });
  const pendingSets = useMemo(() => {
    const all: any[] = changeSetsQuery.data?.changeSets ?? [];
    return all.filter((s: any) => ['world_draft', 'world_canon'].includes(s.scope) && ['pending', 'partially_accepted', 'conflict'].includes(s.status) && ((s.counts?.pending ?? 0) > 0 || s.status === 'conflict'));
  }, [changeSetsQuery.data]);

  const threadsQuery = useQuery({
    queryKey: ['threads', bookId, branchId, 'world_assist'],
    queryFn: () => api('GET', `${base}/threads?scope=world_assist`),
    enabled: !!world && (world.entities.length > 0 || world.relations.length > 0 || world.threads.length > 0 || mode === 'canon'),
  });
  const threads: any[] = threadsQuery.data?.threads ?? [];
  const activeThreadId = assistThreadId ?? threads[0]?.id ?? null;
  const threadQuery = useQuery({
    queryKey: ['thread', activeThreadId],
    queryFn: () => api('GET', `/api/threads/${activeThreadId}?bookId=${bookId}`),
    enabled: !!activeThreadId,
  });

  useEffect(() => {
    if (world?.profile && !profileDirty) {
      setProfileDraft({ summary: world.profile.summary ?? '', genre: world.profile.genre ?? '', tone: world.profile.tone ?? '' });
    }
  }, [world?.profile?.summary, world?.profile?.genre, world?.profile?.tone, profileDirty]);

  useEffect(() => {
    if (world && staging && world.entities.length === 0 && !world.profile.summary?.trim() && !seedRunId) {
      setShowSeed(true);
    }
  }, [world?.entities?.length, world?.profile?.summary, staging, seedRunId]);

  const seedRun = useRunStream(seedRunId, {
    onTerminal: (st: RunState) => {
      if (!st.terminal) return;
      if (st.error) {
        toast(st.error.message || 'World seed failed', 'error');
        return;
      }
      if (st.result) {
        void qc.invalidateQueries({ queryKey: ['world', bookId, branchId] });
        void qc.invalidateQueries({ queryKey: ['inbox'] });
        void qc.invalidateQueries({ queryKey: ['books'] });
        void qc.invalidateQueries({ queryKey: ['book', bookId] });
      }
    },
  });
  const assistRun = useRunStream(assistRunId, {
    onTerminal: (st: RunState) => {
      if (st.terminal) {
        if (st.error) toast(st.error.message || 'World assistant failed', 'error');
        refreshWorld();
        void qc.invalidateQueries({ queryKey: ['thread'] });
        setTimeout(() => setAssistRunId(null), 0);
      }
    },
  });

  const startSeed = async () => {
    try {
      setCommitError(null);
      const body: any = {
        seedText: seedText.trim(),
        guidance: {
          ...(guidance.genre ? { genre: guidance.genre } : {}),
          ...(guidance.tone ? { tone: guidance.tone } : {}),
          ...(guidance.characterCount !== '' ? { characterCount: Number(guidance.characterCount) } : {}),
          ...(guidance.locationCount !== '' ? { locationCount: Number(guidance.locationCount) } : {}),
          ...(guidance.factionCount !== '' ? { factionCount: Number(guidance.factionCount) } : {}),
          ...(guidance.extras ? { extras: guidance.extras } : {}),
        },
      };
      const res = await api('POST', `${base}/world/seed`, body);
      setSeedRunId(res.runId);
      setShowSeed(false);
    } catch (e) {
      setCommitError(e);
      toast(errorMessage(e), 'error');
    }
  };

  const saveProfile = async () => {
    try {
      await api('PATCH', `${base}/profile`, {
        summary: profileDraft.summary,
        genre: profileDraft.genre.trim() || null,
        tone: profileDraft.tone.trim() || null,
      });
      setProfileDirty(false);
      toast('World profile saved', 'ok');
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const commit = async () => {
    setCommitBusy(true);
    setCommitError(null);
    try {
      const res = await api('POST', `${base}/world/commit`);
      toast(`Committed ${res.entities} entities to canon`, 'ok');
      setConfirmCommit(false);
      refreshWorld();
      void qc.invalidateQueries();
    } catch (e) {
      setCommitError(e);
    } finally {
      setCommitBusy(false);
    }
  };

  const assistBusy = assistRun.status === 'streaming' || assistRun.status === 'connecting';
  const assistSendingRef = useRef(false);
  const sendAssist = async () => {
    const message = assistMessage.trim();
    if (!message || assistBusy || assistSendingRef.current) return;
    assistSendingRef.current = true;
    setAssistError(null);
    try {
      const res = await api('POST', `${base}/world/assist`, {
        message,
        threadId: activeThreadId ?? undefined,
        selectedEntityId: assistEntityId ?? undefined,
      });
      setAssistMessage('');
      if (res.threadId) setAssistThreadId(res.threadId);
      setAssistRunId(res.runId);
    } catch (e) {
      setAssistError(e);
    } finally {
      assistSendingRef.current = false;
    }
  };

  const saveRelation = async () => {
    try {
      if (relEdit?.id) {
        await api('PATCH', `${base}/relations/${relEdit.id}`, relForm);
        toast('Relation updated', 'ok');
      } else {
        await api('POST', `${base}/relations`, relForm);
        toast('Relation added', 'ok');
      }
      setRelEdit(null);
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const deleteRelation = async (id: string) => {
    try {
      await api('DELETE', `${base}/relations/${id}`);
      toast('Relation removed', 'ok');
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const saveThread = async () => {
    try {
      if (threadEdit?.id) {
        await api('PATCH', `${base}/threads/${threadEdit.id}`, threadForm);
        toast('Thread updated', 'ok');
      } else {
        await api('POST', `${base}/threads`, threadForm);
        toast('Thread added', 'ok');
      }
      setThreadEdit(null);
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const deleteThread = async (id: string) => {
    try {
      await api('DELETE', `${base}/threads/${id}`);
      toast(mode === 'canon' ? 'Thread abandoned' : 'Thread deleted', 'ok');
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const setThreadState = async (t: any, state: string) => {
    try {
      await api('PATCH', `${base}/threads/${t.id}`, { state });
      refreshWorld();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  if (worldQuery.isLoading || !world) return <Loading label="Loading world…" />;
  if (worldQuery.error) return <div className="page"><ErrorBox error={worldQuery.error} onRetry={() => void worldQuery.refetch()} /></div>;

  const filteredEntities = (types?: EntityType[]) => {
    let list = world.entities.filter((e: any) => !types || types.includes(e.type));
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter((e: any) => `${e.name} ${(e.aliases ?? []).join(' ')} ${e.summary}`.toLowerCase().includes(q));
    }
    return list;
  };
  const entityName = (id: string) => world.entities.find((e: any) => e.id === id)?.name ?? id.slice(0, 8);
  const hasContent = world.entities.length > 0 || world.profile.summary?.trim();
  const branchLabel = activeBook?.branches?.find((b: any) => b.id === branchId);
  const isNonMain = branchLabel && !branchLabel.isMain;

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="row" style={{ gap: 8 }}>
            <h1>{activeBook?.title ?? 'World'}</h1>
            <span className={`badge ${staging ? 'badge-gold' : 'badge-ok'}`}>{staging ? 'Draft world' : 'Canon world'}</span>
            {isNonMain && <span className="badge badge-purple">Branch: {branchLabel.name} · edits apply only to this branch</span>}
          </div>
          <div className="page-sub">
            {staging
              ? 'Mould the cast and world on the staging board. AI proposals, edits and merges stay in draft until you commit to canon.'
              : 'Canon is the source of truth for every chapter. Manual edits apply at the next position; AI suggestions arrive as reviewable patches.'}
          </div>
        </div>
        <div className="row">
          {staging && hasContent && (
            <button className="btn btn-primary" onClick={() => { setCommitError(null); setConfirmCommit(true); }}>Commit to canon…</button>
          )}
          {staging && !showSeed && (
            <button className="btn" onClick={() => setShowSeed(true)} disabled={hasContent} title={hasContent ? 'Staging already has content' : 'Seed a fresh draft with AI'}>Seed with AI</button>
          )}
          {!staging && <span className="chip">Position head: {world.headOrderIndex} · next edits at {world.headOrderIndex === 0 ? 0 : world.headOrderIndex + 1}</span>}
        </div>
      </div>

      {seedRunId && (seedRun.status !== 'terminal' || seedRun.result || seedRun.error) && (
        <div className="card card-pad" style={{ marginBottom: 14 }}>
          <div className="row-between">
            <h3>Generating world draft</h3>
            {seedRun.status === 'terminal' && (
              <button className="btn btn-sm" onClick={() => { setSeedRunId(null); }}>Dismiss</button>
            )}
          </div>
          <div className="row" style={{ marginTop: 8, alignItems: 'flex-start', gap: 14 }}>
            <div className="grow">
              <RunProgress runId={seedRunId} />
              {seedRun.deltas.reply && <div className="stream-delta" style={{ marginTop: 8 }}>{seedRun.deltas.reply}</div>}
              {seedRun.status === 'terminal' && seedRun.error && (
                <div style={{ marginTop: 8 }}>
                  <button className="btn btn-sm" onClick={() => { setSeedRunId(null); setShowSeed(true); }}>Back to seed form</button>
                </div>
              )}
            </div>
            <div style={{ width: '46%' }}>
              <div className="section-label" style={{ marginBottom: 6 }}>Streaming cards</div>
              {seedRun.items.length === 0 && (seedRun.status === 'streaming' || seedRun.status === 'connecting') && (
                <div className="col">
                  <div className="shimmer" style={{ height: 54 }} />
                  <div className="shimmer" style={{ height: 54 }} />
                  <div className="shimmer" style={{ height: 54 }} />
                </div>
              )}
              <div className="col" style={{ maxHeight: 260, overflowY: 'auto' }}>
                {seedRun.items.map((it, idx) => (
                  <div key={idx} className="panel-soft small">
                    <div className="row" style={{ gap: 5 }}>
                      <span className="badge badge-neutral">{String(it.kind ?? '').replace('world_', '')}</span>
                      <strong>{it.item?.name || it.item?.title || it.item?.kind || 'item'}</strong>
                    </div>
                    <div className="muted" style={{ marginTop: 2 }}>{it.item?.summary || it.item?.description || (it.item?.from ? `${it.item.from} → ${it.item.to} (${it.item.kind})` : '')}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {showSeed && staging && !hasContent && !seedRunId && (
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="row-between" style={{ marginBottom: 8 }}>
            <div>
              <h2>Seed your world with AI</h2>
              <div className="small muted">Paste a rough overview. The result is a draft you can edit, lock, merge and regenerate before committing.</div>
            </div>
            <button className="btn btn-sm" onClick={() => setShowSeed(false)}>Start from scratch instead</button>
          </div>
          <ErrorBox error={commitError} />
          <Field label="Rough overview (optional)">
            <textarea className="textarea" rows={4} value={seedText} onChange={(e) => setSeedText(e.target.value)} placeholder="e.g. A rain-soaked trading city built over a sealed gate, where a courier discovers a key that should not exist…" />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
            <Field label="Genre hint"><input className="input" value={guidance.genre} onChange={(e) => setGuidance({ ...guidance, genre: e.target.value })} placeholder="fantasy" /></Field>
            <Field label="Tone hint"><input className="input" value={guidance.tone} onChange={(e) => setGuidance({ ...guidance, tone: e.target.value })} placeholder="grim, hopeful…" /></Field>
            <Field label="Characters"><input className="input" type="number" min={0} max={20} value={guidance.characterCount} onChange={(e) => setGuidance({ ...guidance, characterCount: e.target.value })} placeholder="3–6" /></Field>
            <Field label="Locations"><input className="input" type="number" min={0} max={20} value={guidance.locationCount} onChange={(e) => setGuidance({ ...guidance, locationCount: e.target.value })} placeholder="2–4" /></Field>
            <Field label="Factions"><input className="input" type="number" min={0} max={20} value={guidance.factionCount} onChange={(e) => setGuidance({ ...guidance, factionCount: e.target.value })} placeholder="1–3" /></Field>
          </div>
          <Field label="Must-haves / extras"><input className="input" value={guidance.extras} onChange={(e) => setGuidance({ ...guidance, extras: e.target.value })} placeholder="Optional constraints or elements to include" /></Field>
          <div className="row">
            <button className="btn btn-primary" onClick={() => void startSeed()}>Generate world draft</button>
            <button className="btn btn-ghost" onClick={() => setShowSeed(false)}>Start from scratch</button>
          </div>
        </div>
      )}

      {world.mode === 'draft' && world.duplicates?.length > 0 && (
        <div className="card card-pad" style={{ marginBottom: 14, borderColor: '#e4d0a3', background: '#fffaf0' }}>
          <div className="row-between" style={{ marginBottom: 6 }}>
            <strong>Possible duplicates</strong>
            <span className="small muted">Matched on shared names or aliases. Merge to keep one canonical entry.</span>
          </div>
          {world.duplicates.map((d: any, i: number) => (
            <div key={i} className="row-between panel-soft" style={{ marginTop: 6 }}>
              <div className="small">
                <strong>{d.entities.map((e: any) => e.name).join('  ·  ')}</strong> <span className="muted">— {d.reason}</span>
              </div>
              <button className="btn btn-sm" onClick={() => setMergeDup(d)}>Review merge…</button>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 350px', gap: 16, alignItems: 'start' }}>
        <div>
          {!hasContent && staging ? (
            <div className="empty" style={{ padding: '48px 20px' }}>
              <h2>An empty world waits</h2>
              <p className="muted">Generate a draft from a rough overview, or start from scratch and add characters, places and factions yourself.</p>
              <div className="row" style={{ justifyContent: 'center' }}>
                <button className="btn btn-primary" onClick={() => setShowSeed(true)}>Seed with AI</button>
                <button className="btn" onClick={() => setEditing({ entity: null, isNew: true, type: 'character' })}>+ Add first entity</button>
              </div>
            </div>
          ) : (
            <div className="card card-pad">
              <div className="row-between" style={{ marginBottom: 10 }}>
                <div className="tabs" style={{ marginBottom: 0, borderBottom: 'none', flexWrap: 'wrap' }}>
                  {BOARDS.filter((b) => b.id !== 'timeline' || !staging).map((b) => {
                    const count = b.id === 'relations' ? world.relations.length : b.id === 'threads' ? world.threads.length : b.id === 'timeline' ? world.timelineEvents.length : b.id === 'profile' ? 0 : filteredEntities(b.types).length;
                    return (
                      <button key={b.id} className={`tab ${boardTab === b.id ? 'active' : ''}`} onClick={() => setBoardTab(b.id)}>
                        {b.label}{count ? <span className="tiny muted"> ({count})</span> : null}
                      </button>
                    );
                  })}
                </div>
                {['characters', 'locations', 'factions', 'items', 'lore'].includes(boardTab) && (
                  <div className="row">
                    <input className="input input-sm" style={{ width: 150 }} placeholder="Search…" value={search} onChange={(e) => setSearch(e.target.value)} />
                    <button className="btn btn-sm btn-primary" onClick={() => setEditing({ entity: null, isNew: true, type: (BOARDS.find((b) => b.id === boardTab)?.types?.[0] as EntityType) ?? 'character' })}>+ Add</button>
                  </div>
                )}
              </div>

              {['characters', 'locations', 'factions', 'items', 'lore'].includes(boardTab) && (() => {
                const board = BOARDS.find((b) => b.id === boardTab)!;
                const list = filteredEntities(board.types);
                if (!list.length) return <div className="empty">No {board.label.toLowerCase()} yet. Add one manually or ask the world assistant.</div>;
                return (
                  <div className="board-grid">
                    {list.map((e: any) => (
                      <div key={e.id} className={`entity-card ${editing?.entity?.id === e.id ? 'selected' : ''}`} onClick={() => setEditing({ entity: e })}>
                        <div className="row-between" style={{ alignItems: 'flex-start' }}>
                          <span className={`badge badge-${TYPE_COLOR[e.type] ?? 'neutral'}`}>{TYPE_LABEL[e.type]}</span>
                          {e.lockedFields?.length > 0 && <span className="tiny muted" title={`Locked: ${e.lockedFields.join(', ')}`}>🔒 {e.lockedFields.length}</span>}
                        </div>
                        <div style={{ fontFamily: 'var(--font-serif)', fontSize: 16, fontWeight: 650, marginTop: 5 }}>{e.name}</div>
                        {e.aliases?.length > 0 && <div className="tiny muted">aka {e.aliases.join(', ')}</div>}
                        <div className="small muted" style={{ marginTop: 5, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{e.summary || 'No summary yet.'}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {boardTab === 'relations' && (
                <div>
                  <div className="row-between" style={{ marginBottom: 8 }}>
                    <span className="small muted">Links between entities. {staging ? 'Draft relations are saved with the world.' : 'Canon relation edits apply at the next position.'}</span>
                    <button className="btn btn-sm btn-primary" onClick={() => { setRelEdit({}); setRelForm({ fromEntityId: world.entities[0]?.id ?? '', toEntityId: world.entities[1]?.id ?? world.entities[0]?.id ?? '', kind: 'knows', description: '' }); }} disabled={world.entities.length < 2}>+ Add relation</button>
                  </div>
                  {world.relations.length === 0 ? (
                    <div className="empty">No relations yet. Connect characters to places, factions and each other.</div>
                  ) : (
                    <div className="col" style={{ gap: 6 }}>
                      {world.relations.map((r: any) => (
                        <div key={r.id} className="panel-soft row-between">
                          <div className="small">
                            <strong>{entityName(r.fromEntityId)}</strong> <span className="badge badge-accent">{r.kind}</span> <strong>{entityName(r.toEntityId)}</strong>
                            {r.description && <div className="muted" style={{ marginTop: 2 }}>{r.description}</div>}
                          </div>
                          <div className="row">
                            <button className="btn btn-xs" onClick={() => { setRelEdit(r); setRelForm({ fromEntityId: r.fromEntityId, toEntityId: r.toEntityId, kind: r.kind, description: r.description ?? '' }); }}>Edit</button>
                            <button className="btn btn-xs btn-danger" onClick={() => void deleteRelation(r.id)}>Remove</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {boardTab === 'threads' && (
                <div>
                  <div className="row-between" style={{ marginBottom: 8 }}>
                    <span className="small muted">Open plot threads and hooks. Chapter memory passes can resolve or update them.</span>
                    <button className="btn btn-sm btn-primary" onClick={() => { setThreadEdit({}); setThreadForm({ title: '', description: '', state: 'open' }); }}>+ Add thread</button>
                  </div>
                  {world.threads.length === 0 ? (
                    <div className="empty">No threads or hooks yet.</div>
                  ) : (
                    <div className="col" style={{ gap: 6 }}>
                      {world.threads.map((t: any) => (
                        <div key={t.id} className="panel-soft">
                          <div className="row-between" style={{ alignItems: 'flex-start' }}>
                            <div className="grow">
                              <div className="row" style={{ gap: 6 }}>
                                <strong>{t.title}</strong>
                                <StatusBadge status={t.state} />
                                <span className="tiny muted">introduced pos {t.introducedPos ?? 0}</span>
                              </div>
                              <div className="small muted" style={{ marginTop: 3 }}>{t.description}</div>
                            </div>
                            <div className="row" style={{ flexShrink: 0 }}>
                              {t.state === 'open' ? (
                                <>
                                  <button className="btn btn-xs" onClick={() => void setThreadState(t, 'resolved')}>Resolve</button>
                                  <button className="btn btn-xs" onClick={() => void setThreadState(t, 'abandoned')}>Abandon</button>
                                </>
                              ) : (
                                <button className="btn btn-xs" onClick={() => void setThreadState(t, 'open')}>Reopen</button>
                              )}
                              <button className="btn btn-xs" onClick={() => { setThreadEdit(t); setThreadForm({ title: t.title, description: t.description ?? '', state: t.state }); }}>Edit</button>
                              <button className="btn btn-xs btn-danger" onClick={() => void deleteThread(t.id)}>{staging ? 'Delete' : 'Abandon'}</button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {boardTab === 'profile' && (
                <div style={{ maxWidth: 680 }}>
                  <Field label="World summary" hint="A 2–4 paragraph overview used in premise generation, outlines and writing context.">
                    <textarea className="textarea" rows={7} value={profileDraft.summary} onChange={(e) => { setProfileDraft({ ...profileDraft, summary: e.target.value }); setProfileDirty(true); }} />
                  </Field>
                  <div className="row" style={{ alignItems: 'flex-start' }}>
                    <div className="grow"><Field label="Genre"><input className="input" value={profileDraft.genre} onChange={(e) => { setProfileDraft({ ...profileDraft, genre: e.target.value }); setProfileDirty(true); }} /></Field></div>
                    <div className="grow"><Field label="Tone"><input className="input" value={profileDraft.tone} onChange={(e) => { setProfileDraft({ ...profileDraft, tone: e.target.value }); setProfileDirty(true); }} /></Field></div>
                  </div>
                  {world.profile.seedText && (
                    <div className="panel-soft small" style={{ marginBottom: 10 }}>
                      <div className="section-label">Original seed overview</div>
                      <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{world.profile.seedText}</div>
                    </div>
                  )}
                  <button className="btn btn-primary" onClick={() => void saveProfile()} disabled={!profileDirty}>Save profile</button>
                </div>
              )}

              {boardTab === 'timeline' && (
                <div>
                  {world.timelineEvents.length === 0 ? (
                    <div className="empty">No timeline events yet. Accepted chapter memory passes add events here.</div>
                  ) : (
                    <div className="col" style={{ gap: 6 }}>
                      {world.timelineEvents.map((ev: any) => (
                        <div key={ev.id} className="panel-soft">
                          <div className="row" style={{ gap: 6 }}>
                            <span className="badge badge-teal">pos {ev.position}</span>
                            <strong>{ev.title}</strong>
                          </div>
                          <div className="small muted" style={{ marginTop: 3 }}>{ev.summary}</div>
                          {ev.participants?.length > 0 && <div className="tiny muted" style={{ marginTop: 4 }}>Participants: {ev.participants.map((p: string) => entityName(p)).join(', ')}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right column: pending patches + world assist */}
        <div className="col" style={{ gap: 12 }}>
          {pendingSets.length > 0 && (
            <div>
              <div className="section-label" style={{ marginBottom: 6 }}>Pending patches ({pendingSets.length})</div>
              {pendingSets.map((s: any) => (
                <ChangeSetCard
                  key={s.id}
                  changeSet={s}
                  defaultOpen={pendingSets.length <= 2}
                  onChanged={() => {
                    refreshWorld();
                    void qc.invalidateQueries({ queryKey: ['change-set', s.id] });
                  }}
                />
              ))}
            </div>
          )}

          {hasContent && (
            <div className="card card-pad">
              <div className="row-between" style={{ marginBottom: 8 }}>
                <div>
                  <h3>World assistant</h3>
                  <div className="tiny muted">{staging ? 'Proposes draft patches — nothing applies until you accept.' : 'Proposes canon patches — review them here or in Review Inbox.'}</div>
                </div>
              </div>
              {threads.length > 1 && (
                <select className="select select-sm" style={{ marginBottom: 8 }} value={activeThreadId ?? ''} onChange={(e) => setAssistThreadId(e.target.value)}>
                  {threads.map((t: any) => <option key={t.id} value={t.id}>{t.title || `Conversation ${formatDate(t.createdAt)}`}</option>)}
                </select>
              )}
              <div className="side-chat-messages" style={{ maxHeight: 330, overflowY: 'auto', marginBottom: 8 }}>
                {(threadQuery.data?.messages ?? []).map((m: any) => (
                  <div key={m.id} className={`msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
                    <div className="msg-role">{m.role}</div>
                    {m.content}
                    {m.changeSetId && <div className="tiny" style={{ marginTop: 4 }}><span className="badge badge-gold">patch set proposed</span></div>}
                  </div>
                ))}
                {assistRunId && (assistRun.status !== 'terminal' || assistRun.deltas.reply) && (
                  <div className="msg assistant">
                    <div className="msg-role">assistant {assistRun.status !== 'terminal' && <span className="spinner" style={{ width: 9, height: 9 }} />}</div>
                    {assistRun.phase === 'repairing' && <div className="tiny muted">Reformatting response…</div>}
                    {assistRun.deltas.reply || (assistRun.status !== 'terminal' ? '…' : '')}
                    {assistRun.items.length > 0 && <div className="tiny muted" style={{ marginTop: 4 }}>{assistRun.items.length} change preview{assistRun.items.length === 1 ? '' : 's'} streamed</div>}
                  </div>
                )}
                {!activeThreadId && !assistRunId && <div className="muted small">Ask the assistant to add a character, deepen a location, or suggest a thread. Locked fields are always preserved.</div>}
              </div>
              {assistEntityId && (
                <div className="row" style={{ marginBottom: 6 }}>
                  <span className="chip">Context: {entityName(assistEntityId)} <button onClick={() => setAssistEntityId(null)}>✕</button></span>
                </div>
              )}
              {assistError ? <div style={{ marginBottom: 6 }}><ErrorBox error={assistError} /></div> : null}
              {assistRunId && (
                <RunProgress runId={assistRunId} compact onTerminal={() => { refreshWorld(); void qc.invalidateQueries({ queryKey: ['thread'] }); }} />
              )}
              {assistRun.status === 'terminal' && assistRun.error && (
                <div className="tiny muted" style={{ marginTop: 4 }}>{assistRun.error.message}</div>
              )}
              <div className="row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
                <textarea
                  className="textarea grow"
                  rows={2}
                  placeholder="Ask the world assistant…"
                  value={assistMessage}
                  onChange={(e) => setAssistMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      if (!assistBusy) void sendAssist();
                    }
                  }}
                />
                <button className="btn btn-primary" onClick={() => void sendAssist()} disabled={!assistMessage.trim() || assistBusy}>Send</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {editing && (
        <EntityEditor
          bookId={bookId}
          branchId={branchId}
          mode={mode}
          entity={editing.entity}
          isNew={editing.isNew}
          initialType={editing.type}
          onClose={() => { setEditing(null); setAssistEntityId(null); }}
          onChanged={refreshWorld}
          onSelectForAssist={setAssistEntityId}
        />
      )}
      {mergeDup && <MergeModal bookId={bookId} branchId={branchId} duplicate={mergeDup} onClose={() => setMergeDup(null)} onChanged={refreshWorld} />}
      {relEdit && (
        <Modal
          title={relEdit.id ? 'Edit relation' : 'Add relation'}
          onClose={() => setRelEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setRelEdit(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void saveRelation()}>Save relation</button>
            </>
          }
        >
          <div className="row">
            <div className="grow"><Field label="From"><select className="select" value={relForm.fromEntityId} onChange={(e) => setRelForm({ ...relForm, fromEntityId: e.target.value })}>{world.entities.map((e: any) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field></div>
            <div className="grow"><Field label="To"><select className="select" value={relForm.toEntityId} onChange={(e) => setRelForm({ ...relForm, toEntityId: e.target.value })}>{world.entities.map((e: any) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field></div>
          </div>
          <Field label="Kind" hint="Suggested: ally, rival, family, member_of, located_in, owns, knows, other — or any custom kind (max 64 chars).">
            <input className="input" value={relForm.kind} onChange={(e) => setRelForm({ ...relForm, kind: e.target.value })} />
          </Field>
          <Field label="Description"><textarea className="textarea" rows={2} value={relForm.description} onChange={(e) => setRelForm({ ...relForm, description: e.target.value })} /></Field>
        </Modal>
      )}
      {threadEdit && (
        <Modal
          title={threadEdit.id ? 'Edit thread' : 'Add thread'}
          onClose={() => setThreadEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setThreadEdit(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void saveThread()}>Save thread</button>
            </>
          }
        >
          <Field label="Title" required><input className="input" value={threadForm.title} onChange={(e) => setThreadForm({ ...threadForm, title: e.target.value })} /></Field>
          <Field label="Description"><textarea className="textarea" rows={3} value={threadForm.description} onChange={(e) => setThreadForm({ ...threadForm, description: e.target.value })} /></Field>
          <Field label="State"><select className="select" value={threadForm.state} onChange={(e) => setThreadForm({ ...threadForm, state: e.target.value })}><option value="open">Open</option><option value="resolved">Resolved</option><option value="abandoned">Abandoned</option></select></Field>
        </Modal>
      )}
      {confirmCommit && (
        <ConfirmDialog
          title="Commit draft world to canon?"
          message={
            <div>
              <p style={{ marginTop: 0 }}>This promotes the draft staging board to canon at base position 0:</p>
              <ul style={{ margin: '6px 0', paddingLeft: 18 }}>
                <li>{world.entities.length} entities</li>
                <li>{world.relations.length} relations</li>
                <li>{world.threads.length} threads / hooks</li>
              </ul>
              {pendingSets.length > 0 && <div className="alert alert-warn">You still have {pendingSets.length} pending patch set(s). Resolve them first or the commit will be blocked.</div>}
              <p className="small muted" style={{ marginBottom: 0 }}>After committing, staging disappears and further edits happen directly in canon (versioned and reversible). This cannot be undone.</p>
            </div>
          }
          confirmLabel="Commit to canon"
          busy={commitBusy}
          onConfirm={() => void commit()}
          onCancel={() => setConfirmCommit(false)}
        >
          {commitError ? <div style={{ marginTop: 10 }}><ErrorBox error={commitError} /></div> : null}
        </ConfirmDialog>
      )}
    </div>
  );
}
