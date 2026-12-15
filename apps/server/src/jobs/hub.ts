import { nowMs } from '@bookwriter/shared';
import type { Db } from '../db';
import type { Logger } from '../logging/logger';

export interface RunEventEnvelope {
  seq: number;
  runId: string;
  type: string;
  at: number;
  data: Record<string, unknown>;
}

interface DeltaBuffer {
  channel: string;
  text: string;
  tokens: number;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * Persists batched run events (monotonic seq per run) and fans them out live to SSE subscribers.
 * Deltas are batched (>=100ms or >=64 estimated tokens); other events flush pending deltas first.
 */
export class RunEventHub {
  private seqCache = new Map<string, number>();
  private subscribers = new Map<string, Set<(ev: RunEventEnvelope) => void>>();
  private deltaBuffers = new Map<string, Map<string, DeltaBuffer>>();
  private batchMs: number;

  constructor(
    private db: Db,
    private logger?: Logger,
    opts: { batchMs?: number } = {},
  ) {
    this.batchMs = opts.batchMs ?? 100;
  }

  setDb(db: Db): void {
    this.db = db;
    this.seqCache.clear();
  }

  private nextSeq(runId: string): number {
    let cur = this.seqCache.get(runId);
    if (cur === undefined) {
      const row = this.db.get<{ m: number | null }>('SELECT COALESCE(MAX(seq), 0) AS m FROM run_events WHERE run_id = ?', [runId]);
      cur = row?.m ?? 0;
      this.seqCache.set(runId, cur);
    }
    cur += 1;
    this.seqCache.set(runId, cur);
    return cur;
  }

  private persistAndPublish(runId: string, type: string, data: Record<string, unknown>): RunEventEnvelope {
    const seq = this.nextSeq(runId);
    const at = nowMs();
    const envelope: RunEventEnvelope = { seq, runId, type, at, data };
    try {
      this.db.run('INSERT INTO run_events (run_id, seq, type, data_json, created_at) VALUES (?, ?, ?, ?, ?)', [
        runId,
        seq,
        type,
        JSON.stringify(data),
        at,
      ]);
    } catch (e) {
      this.logger?.error('Failed to persist run event', { runId, type, error: e instanceof Error ? e.message : String(e) });
    }
    this.publish(envelope);
    return envelope;
  }

  private publish(ev: RunEventEnvelope): void {
    const subs = this.subscribers.get(ev.runId);
    if (!subs) return;
    for (const cb of [...subs]) {
      try {
        cb(ev);
      } catch {
        /* subscriber errors must not break event persistence */
      }
    }
  }

  emit(runId: string, type: string, data: Record<string, unknown> = {}): void {
    if (type === 'run.delta') {
      const channel = typeof data.channel === 'string' ? data.channel : 'text';
      let buffers = this.deltaBuffers.get(runId);
      if (!buffers) {
        buffers = new Map();
        this.deltaBuffers.set(runId, buffers);
      }
      let buf = buffers.get(channel);
      const text = typeof data.text === 'string' ? data.text : '';
      if (!buf) {
        buf = { channel, text: '', tokens: 0, firstAt: Date.now(), timer: null };
        buffers.set(channel, buf);
      }
      buf.text += text;
      buf.tokens += Math.ceil(text.length / 4);
      if (buf.tokens >= 64) {
        this.flushChannel(runId, channel);
      } else if (!buf.timer) {
        buf.timer = setTimeout(() => {
          this.flushChannel(runId, channel);
        }, this.batchMs);
        // Do not keep short-lived test processes alive because of pending batches.
        if (typeof (buf.timer as any)?.unref === 'function') (buf.timer as any).unref();
      }
      return;
    }
    this.flushDeltas(runId);
    this.persistAndPublish(runId, type, data);
  }

  private flushChannel(runId: string, channel: string): void {
    const buffers = this.deltaBuffers.get(runId);
    const buf = buffers?.get(channel);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    buffers!.delete(channel);
    if (!buf.text) return;
    this.persistAndPublish(runId, 'run.delta', { channel, text: buf.text });
  }

  flushDeltas(runId?: string): void {
    if (runId) {
      const buffers = this.deltaBuffers.get(runId);
      if (!buffers) return;
      for (const channel of [...buffers.keys()]) this.flushChannel(runId, channel);
      this.deltaBuffers.delete(runId);
    } else {
      for (const id of [...this.deltaBuffers.keys()]) this.flushDeltas(id);
    }
  }

  flushNow(runId: string): void {
    this.flushDeltas(runId);
  }

  subscribe(runId: string, cb: (ev: RunEventEnvelope) => void): () => void {
    let set = this.subscribers.get(runId);
    if (!set) {
      set = new Set();
      this.subscribers.set(runId, set);
    }
    set.add(cb);
    return () => {
      const s = this.subscribers.get(runId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.subscribers.delete(runId);
    };
  }

  eventsSince(runId: string, afterSeq: number): RunEventEnvelope[] {
    const rows = this.db.all<any>(
      'SELECT seq, type, data_json, created_at FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC',
      [runId, afterSeq],
    );
    return rows.map((r) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(r.data_json);
      } catch {
        data = {};
      }
      return { seq: r.seq, runId, type: r.type, at: r.created_at, data };
    });
  }

  isTerminalEvent(type: string): boolean {
    return TERMINAL_EVENTS.has(type);
  }
}
