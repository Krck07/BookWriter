import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, subscribeRun, type RunEnvelope } from './api';

export interface RunState {
  runId: string | null;
  status: 'idle' | 'connecting' | 'streaming' | 'terminal';
  phase: string;
  phaseLabel: string;
  phaseDetail: string;
  progress: { stage?: string; label?: string; current?: number; total?: number; fraction?: number; indeterminate?: boolean } | null;
  deltas: Record<string, string>;
  items: Array<{ index: number; item: any; kind?: string }>;
  result: Record<string, any> | null;
  error: { code?: string; message?: string; details?: any } | null;
  cancelled: boolean;
  partialAvailable: boolean;
  usage: Record<string, any> | null;
  validation: any;
  run: any | null;
  terminal: boolean;
}

const emptyState: RunState = {
  runId: null,
  status: 'idle',
  phase: '',
  phaseLabel: '',
  phaseDetail: '',
  progress: null,
  deltas: {},
  items: [],
  result: null,
  error: null,
  cancelled: false,
  partialAvailable: false,
  usage: null,
  validation: null,
  run: null,
  terminal: false,
};

function reduceEvent(state: RunState, ev: RunEnvelope): RunState {
  const d = ev.data ?? {};
  switch (ev.type) {
    case 'run.started':
      return { ...state, status: 'streaming', phase: 'started', phaseLabel: 'Starting…' };
    case 'run.phase': {
      const repairing = d.phase === 'repairing';
      return {
        ...state,
        status: 'streaming',
        phase: d.phase ?? state.phase,
        phaseLabel: d.label ?? d.phase ?? state.phaseLabel,
        phaseDetail: d.detail ?? '',
        items: repairing ? [] : state.items,
        deltas: repairing ? {} : state.deltas,
      };
    }
    case 'run.delta': {
      const channel = d.channel || 'text';
      return { ...state, status: 'streaming', deltas: { ...state.deltas, [channel]: (state.deltas[channel] ?? '') + (d.text ?? '') } };
    }
    case 'run.item':
      return { ...state, status: 'streaming', items: [...state.items, { index: d.index ?? state.items.length, item: d.item, kind: d.kind }] };
    case 'run.progress':
      return { ...state, progress: d, status: 'streaming' };
    case 'run.usage':
      return { ...state, usage: d };
    case 'run.result':
      return { ...state, result: d.result ?? state.result };
    case 'run.completed':
      return {
        ...state,
        status: 'terminal',
        terminal: true,
        phase: 'completed',
        phaseLabel: 'Completed',
        result: d.result ?? state.result ?? {},
        usage: d.usage ?? state.usage,
        validation: d.validation ?? state.validation,
        error: null,
      };
    case 'run.failed':
      return {
        ...state,
        status: 'terminal',
        terminal: true,
        phase: 'failed',
        phaseLabel: 'Failed',
        error: d.error ?? { code: 'internal', message: 'Run failed' },
        partialAvailable: Boolean(d.partialAvailable),
      };
    case 'run.cancelled':
      return { ...state, status: 'terminal', terminal: true, phase: 'cancelled', phaseLabel: 'Cancelled', cancelled: true, partialAvailable: Boolean(d.partialAvailable) };
    default:
      return state;
  }
}

export function useRunStream(runId: string | null, opts: { onTerminal?: (state: RunState) => void } = {}) {
  const [state, setState] = useState<RunState>(emptyState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const onTerminalRef = useRef(opts.onTerminal);
  onTerminalRef.current = opts.onTerminal;
  const firedTerminalRef = useRef<string | null>(null);

  // Fire the terminal callback from an effect (never inside a state updater, which must stay pure
  // and is double-invoked under StrictMode).
  useEffect(() => {
    if (!state.terminal) {
      firedTerminalRef.current = null;
      return;
    }
    if (state.runId && firedTerminalRef.current !== state.runId) {
      firedTerminalRef.current = state.runId;
      onTerminalRef.current?.(state);
    }
  }, [state]);

  useEffect(() => {
    if (!runId) {
      setState(emptyState);
      return;
    }
    let disposed = false;
    setState({ ...emptyState, runId, status: 'connecting', phaseLabel: 'Connecting…' });
    let gotTerminal = false;
    const apply = (ev: RunEnvelope) => {
      if (disposed) return;
      setState((prev) => reduceEvent(prev.runId === runId ? prev : { ...emptyState, runId }, ev));
    };
    const ctrl = new AbortController();
    // Load current run snapshot first (for terminal runs / reattach after refresh)
    api('GET', `/api/runs/${runId}`, undefined, { signal: ctrl.signal })
      .then((res) => {
        if (disposed) return;
        const run = res.run;
        setState((prev) => {
          if (prev.runId !== runId) return prev;
          if (prev.terminal) return { ...prev, run };
          const next: RunState = { ...prev, run };
          if (run.partialOutput) {
            next.deltas = { ...next.deltas, text: prev.deltas.text && prev.deltas.text.length > run.partialOutput.length ? prev.deltas.text : run.partialOutput };
          }
          if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status) && !gotTerminal) {
            // Terminal run with no live events needed: replay events from 0 might still arrive; mark via events when done.
          }
          return next;
        });
      })
      .catch(() => {});
    const unsub = subscribeRun(
      runId,
      {
        onEvent: (ev) => {
          if (disposed) return;
          if (['run.completed', 'run.failed', 'run.cancelled'].includes(ev.type)) {
            gotTerminal = true;
            setState((prev) => reduceEvent(prev.runId === runId ? prev : { ...emptyState, runId }, ev));
          } else {
            apply(ev);
          }
        },
        onClose: () => {
          if (disposed) return;
          api('GET', `/api/runs/${runId}`).then((res) => {
            if (disposed) return;
            setState((prev) => {
              if (prev.terminal) return { ...prev, run: res.run };
              const run = res.run;
              if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status) && !gotTerminal) {
                const terminalState: RunState = {
                  ...prev,
                  run,
                  status: 'terminal',
                  terminal: true,
                  phase: run.status,
                  result: run.result ?? null,
                  error: run.error ?? null,
                  cancelled: run.status === 'cancelled',
                  partialAvailable: Boolean(run.partialOutput),
                  usage: run.usage ?? null,
                  validation: run.validation ?? null,
                };
                return terminalState;
              }
              return { ...prev, run };
            });
          }).catch(() => {});
        },
        onError: () => {},
      },
      { after: 0, signal: ctrl.signal },
    );
    return () => {
      disposed = true;
      ctrl.abort();
      unsub();
    };
  }, [runId]);

  const cancel = useCallback(async () => {
    if (!runId) return;
    try {
      await api('POST', `/api/runs/${runId}/cancel`);
    } catch (e) {
      // ignore
    }
  }, [runId]);

  return { ...state, cancel };
}

export function usePersistentRun(key: string) {
  const storageKey = `bw.run.${key}`;
  const [runId, setRunIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const setRunId = useCallback(
    (id: string | null) => {
      setRunIdState(id);
      try {
        if (id) localStorage.setItem(storageKey, id);
        else localStorage.removeItem(storageKey);
      } catch {
        /* ignore */
      }
    },
    [storageKey],
  );
  return [runId, setRunId] as const;
}

export function RunProgress({
  runId,
  onTerminal,
  onCancel,
  compact,
  hideCancel,
  label,
}: {
  runId: string | null;
  onTerminal?: (state: RunState) => void;
  onCancel?: () => void;
  compact?: boolean;
  hideCancel?: boolean;
  label?: string;
}) {
  const run = useRunStream(runId, { onTerminal });
  if (!runId) return null;
  const active = !run.terminal;
  const p = run.progress;
  const pct = p?.fraction !== undefined && p?.fraction !== null ? Math.round(p.fraction * 100) : null;
  return (
    <div className={compact ? 'panel-soft' : 'stream-panel'} style={{ marginTop: compact ? 6 : 10 }}>
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          {active && <span className="spinner" />}
          <strong style={{ fontSize: 13 }}>{run.phaseLabel || label || 'Working…'}</strong>
          {run.phaseDetail && <span className="small muted">{run.phaseDetail}</span>}
        </div>
        {active && !hideCancel && (
          <button
            className="btn btn-sm btn-danger"
            onClick={async () => {
              await run.cancel();
              onCancel?.();
            }}
          >
            Stop
          </button>
        )}
      </div>
      {active && (
        <div style={{ marginTop: 8 }}>
          <div className="progress-track">
            <div className={`progress-fill ${pct === null ? 'indeterminate' : ''}`} style={pct !== null ? { width: `${Math.max(3, pct)}%` } : undefined} />
          </div>
          {(p?.label || run.phaseLabel) && (
            <div className="tiny muted" style={{ marginTop: 4 }}>
              {p?.label || run.phaseLabel}
              {p?.current !== undefined && p?.total !== undefined ? ` (${p.current}/${p.total})` : ''}
              {pct !== null ? ` · ${pct}%` : ''}
            </div>
          )}
        </div>
      )}
      {run.status === 'terminal' && run.error && (
        <div className="alert alert-error" style={{ marginTop: 8 }}>
          <strong>{run.error.code || 'Error'}:</strong> {run.error.message || JSON.stringify(run.error)}
        </div>
      )}
      {run.status === 'terminal' && run.cancelled && (
        <div className="alert alert-warn" style={{ marginTop: 8 }}>
          Cancelled{run.partialAvailable ? ' — partial output is available to keep.' : '.'}
        </div>
      )}
    </div>
  );
}
