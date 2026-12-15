import {
  AppError,
  JOB_LANES,
  nowMs,
  toAppError,
  uuidv7,
  type ContextManifest,
  type JobKind,
  type JobLane,
  type RunProvider,
  type Usage,
} from '@bookwriter/shared';
import { canonicalHash } from '@bookwriter/core';
import type { Db } from '../db';
import type { Logger } from '../logging/logger';
import type { RunEventHub } from './hub';
import type { JobContext, JobHandler, JobRecord, JobResult, RunRecord } from './types';

export interface StartJobOptions {
  kind: JobKind;
  lane: JobLane;
  payload: Record<string, any>;
  task?: string;
  provider?: RunProvider;
  model?: string | null;
  promptTemplate?: string;
  promptVersion?: string;
  params?: Record<string, unknown>;
  contextManifest?: Record<string, unknown>;
  inputHash?: string;
  priority?: number;
  maxAttempts?: number;
  bookId?: string | null;
  branchId?: string | null;
  chapterId?: string | null;
  revisionId?: string | null;
}

export const DEFAULT_LANE_CONCURRENCY: Record<JobLane, number> = {
  text_local: 1,
  text_remote: 2,
  embedding_local: 1,
  embedding_remote: 2,
  image_comfyui: 1,
  image_remote: 2,
  maintenance: 1,
};

export function mapJobRow(row: any): JobRecord {
  let payload: Record<string, any> = {};
  try {
    payload = JSON.parse(row.payload_json ?? '{}');
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    kind: row.kind,
    lane: row.lane,
    payload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    cancelRequested: Boolean(row.cancel_requested),
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
}

export function mapRunRow(row: any): RunRecord {
  const parse = (s: string | null, fallback: any) => {
    if (!s) return fallback;
    try {
      return JSON.parse(s);
    } catch {
      return fallback;
    }
  };
  return {
    id: row.id,
    jobId: row.job_id ?? null,
    bookId: row.book_id ?? null,
    branchId: row.branch_id ?? null,
    chapterId: row.chapter_id ?? null,
    revisionId: row.revision_id ?? null,
    task: row.task,
    provider: row.provider,
    model: row.model ?? null,
    promptTemplate: row.prompt_template,
    promptVersion: row.prompt_version,
    params: parse(row.params_json, {}),
    contextManifest: parse(row.context_manifest_json, {}),
    inputHash: row.input_hash,
    status: row.status,
    partialOutput: row.partial_output ?? null,
    outputJson: row.output_json ?? null,
    outputText: row.output_text ?? null,
    usage: parse(row.usage_json, {}),
    validation: parse(row.validation_json, null),
    error: parse(row.error_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
}

export interface JobServiceOptions {
  db: Db;
  hub: RunEventHub;
  logger: Logger;
  handlers: () => Record<string, JobHandler>;
  getSetting?: (key: string) => unknown;
  concurrency?: Partial<Record<JobLane, number>>;
  pollIntervalMs?: number;
}

interface RunningJob {
  abort: AbortController;
  runId: string | null;
  promise: Promise<void>;
}

export class JobService {
  db: Db;
  readonly hub: RunEventHub;
  app: any = null;
  private logger: Logger;
  private getHandlers: () => Record<string, JobHandler>;
  private getSetting: (key: string) => unknown;
  private concurrency: Record<JobLane, number>;
  private running = new Map<string, RunningJob>();
  private stopped = false;
  private shuttingDown = false;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private tickInProgress = false;
  private pollIntervalMs: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: JobServiceOptions) {
    this.db = opts.db;
    this.hub = opts.hub;
    this.logger = opts.logger;
    this.getHandlers = opts.handlers;
    this.getSetting = opts.getSetting ?? (() => undefined);
    this.concurrency = { ...DEFAULT_LANE_CONCURRENCY, ...(opts.concurrency ?? {}) };
    this.pollIntervalMs = opts.pollIntervalMs ?? 30;
    this.pollTimer = setInterval(() => this.pollCancels(), 200);
    if (typeof (this.pollTimer as any)?.unref === 'function') (this.pollTimer as any).unref();
  }

  setDb(db: Db): void {
    this.db = db;
  }

  /** Creates a job row and its generation-run shell atomically. */
  startJob(opts: StartJobOptions): { jobId: string; runId: string } {
    const jobId = uuidv7();
    const runId = uuidv7();
    const now = nowMs();
    const inputHash = opts.inputHash ?? canonicalHash(opts.payload ?? {});
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO jobs (id, kind, lane, payload_json, priority, status, attempts, max_attempts, cancel_requested, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, 0, ?)`,
        [jobId, opts.kind, opts.lane, JSON.stringify(opts.payload ?? {}), opts.priority ?? 0, opts.maxAttempts ?? 1, now],
      );
      this.db.run(
        `INSERT INTO generation_runs (id, job_id, book_id, branch_id, chapter_id, revision_id, task, provider, model, prompt_template, prompt_version, params_json, context_manifest_json, input_hash, status, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '{}', ?)`,
        [
          runId,
          jobId,
          opts.bookId ?? null,
          opts.branchId ?? null,
          opts.chapterId ?? null,
          opts.revisionId ?? null,
          opts.task ?? opts.kind,
          opts.provider ?? 'local',
          opts.model ?? null,
          opts.promptTemplate ?? opts.task ?? opts.kind,
          opts.promptVersion ?? 'v1',
          JSON.stringify(opts.params ?? {}),
          JSON.stringify(opts.contextManifest ?? {}),
          inputHash,
          now,
        ],
      );
    });
    this.logger.info('Job enqueued', { jobId, runId, kind: opts.kind, lane: opts.lane });
    this.scheduleTick();
    return { jobId, runId };
  }

  start() {
    this.recoverInterrupted();
    this.scheduleTick();
  }

  /** Wakes the scheduler (used after externally seeded jobs in tests). */
  kick(): void {
    this.scheduleTick();
  }

  private scheduleTick(delay = 0) {
    if (this.stopped) return;
    if (this.tickTimer) return;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      void this.tick();
    }, delay);
    if (typeof (this.tickTimer as any)?.unref === 'function') (this.tickTimer as any).unref();
  }

  private laneHasLocalActive(): boolean {
    const row = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM jobs WHERE status = 'running' AND lane IN ('text_local','embedding_local')",
    );
    return (row?.c ?? 0) > 0;
  }

  private laneRunningCount(lane: JobLane): number {
    const row = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE status = 'running' AND lane = ?", [lane]);
    return row?.c ?? 0;
  }

  private claimNext(lane: JobLane): any | null {
    const now = nowMs();
    const row = this.db.get<any>(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?
       WHERE id = (
         SELECT id FROM jobs WHERE status = 'queued' AND lane = ? ORDER BY priority DESC, created_at ASC LIMIT 1
       ) AND status = 'queued'
       RETURNING *`,
      [now, lane],
    );
    return row;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      for (const lane of JOB_LANES) {
        while (!this.stopped && this.laneRunningCount(lane) < this.concurrency[lane]) {
          if (lane === 'image_comfyui') {
            const pause = this.getSetting('comfyui_pause_during_local');
            if (pause !== false && this.laneHasLocalActive()) break;
          }
          const row = this.claimNext(lane);
          if (!row) break;
          const job = mapJobRow(row);
          const abort = new AbortController();
          const runRow = this.db.get<any>('SELECT id FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [job.id]);
          const entry: RunningJob = { abort, runId: runRow?.id ?? null, promise: Promise.resolve() };
          this.running.set(job.id, entry);
          const promise = this.executeJob(job, abort).catch((e) => {
            this.logger.error('Unhandled job execution error', { jobId: job.id, error: e instanceof Error ? e.message : String(e) });
          });
          entry.promise = promise;
          void promise.finally(() => {
            this.running.delete(job.id);
            this.scheduleTick();
          });
        }
      }
    } finally {
      this.tickInProgress = false;
    }
  }

  private pollCancels(): void {
    for (const [jobId, info] of this.running) {
      if (info.abort.signal.aborted) continue;
      try {
        const row = this.db.get<{ cancel_requested: number }>('SELECT cancel_requested FROM jobs WHERE id = ?', [jobId]);
        if (row?.cancel_requested) info.abort.abort();
      } catch {
        /* ignore */
      }
    }
  }

  private getRunForJob(jobId: string): any | null {
    return this.db.get<any>('SELECT * FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [jobId]);
  }

  private async executeJob(job: JobRecord, abort: AbortController): Promise<void> {
    let runRow = this.getRunForJob(job.id);
    const now = nowMs();
    if (!runRow) {
      const runId = uuidv7();
      this.db.run(
        `INSERT INTO generation_runs (id, job_id, task, provider, prompt_template, prompt_version, input_hash, status, created_at)
         VALUES (?, ?, ?, 'local', ?, 'v1', ?, 'queued', ?)`,
        [runId, job.id, job.kind, job.kind, canonicalHash(job.payload), now],
      );
      runRow = this.getRunForJob(job.id);
    }
    const runId: string = runRow.id;
    this.running.get(job.id)!.runId = runId;
    const handler = this.getHandlers()[job.kind];
    const startedAt = nowMs();
    this.db.tx(() => {
      this.db.run("UPDATE generation_runs SET status = 'running', started_at = ?, error_json = NULL WHERE id = ?", [startedAt, runId]);
      this.db.run('UPDATE jobs SET progress_json = NULL WHERE id = ?', [job.id]);
    });
    this.hub.emit(runId, 'run.started', {
      task: runRow.task,
      provider: runRow.provider,
      model: runRow.model ?? null,
      lane: job.lane,
    });
    if (!handler) {
      await this.finishFailure(job, runId, new AppError('internal', `No job handler registered for kind "${job.kind}"`), null, false);
      return;
    }
    // Check cancellation requested while queued.
    const freshJob = this.db.get<any>('SELECT cancel_requested FROM jobs WHERE id = ?', [job.id]);
    if (freshJob?.cancel_requested) {
      abort.abort();
    }

    // Mutable run context state.
    let currentModel: string | null = runRow.model ?? null;
    let currentProvider: RunProvider = runRow.provider;
    let currentParams: Record<string, any> = {};
    let currentManifest: Record<string, any> = {};
    let currentInputHash: string = runRow.input_hash;
    let checkpointPending: string | null = null;
    let lastCheckpointAt = 0;
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    const flushCheckpoint = () => {
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      if (checkpointPending !== null) {
        try {
          this.db.run('UPDATE generation_runs SET partial_output = ? WHERE id = ?', [checkpointPending, runId]);
        } catch {
          /* ignore */
        }
        checkpointPending = null;
      }
    };
    const scheduleCheckpoint = (partial: string) => {
      checkpointPending = partial;
      const now = Date.now();
      if (now - lastCheckpointAt >= 250) {
        lastCheckpointAt = now;
        flushCheckpoint();
      } else if (!checkpointTimer) {
        checkpointTimer = setTimeout(() => {
          checkpointTimer = null;
          flushCheckpoint();
        }, 250);
        if (typeof (checkpointTimer as any)?.unref === 'function') (checkpointTimer as any).unref();
      }
    };
    const persistRunFields = () => {
      if (currentModel !== (runRow.model ?? null) || currentProvider !== runRow.provider) {
        this.db.run('UPDATE generation_runs SET model = ?, provider = ? WHERE id = ?', [currentModel, currentProvider, runId]);
        runRow.model = currentModel;
        runRow.provider = currentProvider;
      }
    };

    const jc: JobContext = {
      app: this.app,
      jobs: this,
      job,
      run: mapRunRow(runRow),
      signal: abort.signal,
      emit: (type, data = {}) => this.hub.emit(runId, type, data),
      delta: (text, channel = 'text') => this.hub.emit(runId, 'run.delta', { channel, text }),
      item: (index, item, kind) => this.hub.emit(runId, 'run.item', { index, item, ...(kind ? { kind } : {}) }),
      phase: (phase, label, detail) => this.hub.emit(runId, 'run.phase', { phase, ...(label ? { label } : {}), ...(detail ? { detail } : {}) }),
      progress: (p) => {
        this.hub.emit(runId, 'run.progress', p as Record<string, unknown>);
        try {
          this.db.run('UPDATE jobs SET progress_json = ? WHERE id = ?', [JSON.stringify(p), job.id]);
        } catch {
          /* ignore */
        }
      },
      checkpoint: (partial) => {
        if (partial.length > 2_000_000) partial = partial.slice(-2_000_000);
        scheduleCheckpoint(partial);
      },
      setManifest: (manifest, inputHash) => {
        currentManifest = manifest as Record<string, unknown>;
        Object.assign(runRow, { context_manifest_json: JSON.stringify(manifest) });
        if (inputHash) currentInputHash = inputHash;
        this.db.run('UPDATE generation_runs SET context_manifest_json = ?, input_hash = ? WHERE id = ?', [
          JSON.stringify(manifest),
          inputHash ?? currentInputHash,
          runId,
        ]);
      },
      updateRun: (fields) => {
        if (fields.model !== undefined) currentModel = fields.model;
        if (fields.provider !== undefined) currentProvider = fields.provider;
        if (fields.params !== undefined) {
          currentParams = fields.params;
          this.db.run('UPDATE generation_runs SET params_json = ? WHERE id = ?', [JSON.stringify(fields.params), runId]);
        }
        if (fields.contextManifest !== undefined) {
          currentManifest = fields.contextManifest;
          this.db.run('UPDATE generation_runs SET context_manifest_json = ? WHERE id = ?', [JSON.stringify(fields.contextManifest), runId]);
        }
        if (fields.inputHash !== undefined) {
          currentInputHash = fields.inputHash;
          this.db.run('UPDATE generation_runs SET input_hash = ? WHERE id = ?', [fields.inputHash, runId]);
        }
        if (fields.partialOutput !== undefined) {
          checkpointPending = fields.partialOutput;
          flushCheckpoint();
        }
        persistRunFields();
      },
      updateJobProgress: (progress) => {
        try {
          this.db.run('UPDATE jobs SET progress_json = ? WHERE id = ?', [JSON.stringify(progress), job.id]);
        } catch {
          /* ignore */
        }
      },
      log: (level, msg, data) => this.logger[level](msg, { jobId: job.id, runId, ...(data ?? {}) }),
    };

    try {
      const result: JobResult | void = await handler(jc);
      flushCheckpoint();
      if (abort.signal.aborted || this.db.get<any>('SELECT cancel_requested FROM jobs WHERE id = ?', [job.id])?.cancel_requested) {
        if (this.shuttingDown) {
          await this.finishInterrupted(job, runId);
        } else {
          await this.finishCancelled(job, runId);
        }
        return;
      }
      if (result && result.error) {
        await this.finishFailure(job, runId, result.error as any, result as any, false);
        return;
      }
      // Success.
      this.hub.flushNow(runId);
      const finishedAt = nowMs();
      const usage = result?.usage ?? {};
      const outputJson = result?.outputJson !== undefined ? JSON.stringify(result.outputJson) : runRow.output_json ?? null;
      const outputText = result?.outputText !== undefined ? result.outputText : runRow.output_text ?? null;
      const validation = result?.validation !== undefined ? JSON.stringify(result.validation) : runRow.validation_json ?? null;
      const partialOut = result?.partialOutput !== undefined ? result.partialOutput : runRow.partial_output ?? null;
      this.db.tx(() => {
        this.db.run(
          `UPDATE generation_runs SET status = 'completed', output_json = ?, output_text = ?, partial_output = ?, usage_json = ?, validation_json = ?, error_json = NULL, finished_at = ? WHERE id = ?`,
          [outputJson, outputText, outputJson !== null ? null : partialOut, JSON.stringify(usage), validation, finishedAt, runId],
        );
        this.db.run("UPDATE jobs SET status = 'completed', error_json = NULL, finished_at = ? WHERE id = ?", [finishedAt, job.id]);
      });
      const terminalData = {
        status: 'completed',
        result: result?.result ?? {},
        usage,
        ...(result?.validation !== undefined ? { validation: result.validation } : {}),
      };
      this.hub.emit(runId, 'run.completed', terminalData);
      this.logger.info('Job completed', { jobId: job.id, runId, kind: job.kind });
    } catch (e) {
      flushCheckpoint();
      if (abort.signal.aborted || this.db.get<any>('SELECT cancel_requested FROM jobs WHERE id = ?', [job.id])?.cancel_requested) {
        if (this.shuttingDown) await this.finishInterrupted(job, runId);
        else await this.finishCancelled(job, runId);
        return;
      }
      const err = toAppError(e);
      if (!(e instanceof AppError)) {
        this.logger.error('Job handler crashed', { jobId: job.id, runId, kind: job.kind, error: e instanceof Error ? e.stack ?? e.message : String(e) });
      }
      await this.finishFailure(job, runId, err, null, true);
    } finally {
      if (checkpointTimer) clearTimeout(checkpointTimer);
    }
  }

  private currentPartial(runId: string): string | null {
    const row = this.db.get<{ partial_output: string | null }>('SELECT partial_output FROM generation_runs WHERE id = ?', [runId]);
    return row?.partial_output ?? null;
  }

  private async finishCancelled(job: JobRecord, runId: string): Promise<void> {
    const finishedAt = nowMs();
    const partial = this.currentPartial(runId);
    const err = new AppError('cancelled', 'Cancelled by user').toJSON();
    this.hub.flushNow(runId);
    this.db.tx(() => {
      this.db.run("UPDATE generation_runs SET status = 'cancelled', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, runId]);
      this.db.run("UPDATE jobs SET status = 'cancelled', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, job.id]);
    });
    this.hub.emit(runId, 'run.cancelled', { status: 'cancelled', partialAvailable: Boolean(partial && partial.trim()) });
    this.logger.info('Job cancelled', { jobId: job.id, runId, kind: job.kind });
  }

  private async finishInterrupted(job: JobRecord, runId: string): Promise<void> {
    const finishedAt = nowMs();
    const partial = this.currentPartial(runId);
    const err = new AppError('interrupted', 'Interrupted by app shutdown/restart').toJSON();
    this.hub.flushNow(runId);
    this.db.tx(() => {
      this.db.run("UPDATE generation_runs SET status = 'interrupted', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, runId]);
      this.db.run("UPDATE jobs SET status = 'interrupted', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, job.id]);
    });
    this.hub.emit(runId, 'run.failed', { status: 'failed', error: err, partialAvailable: Boolean(partial && partial.trim()) });
  }

  private async finishFailure(job: JobRecord, runId: string, e: AppError, result: JobResult | null, flush: boolean): Promise<void> {
    const finishedAt = nowMs();
    const partial = this.currentPartial(runId);
    const errJson = e.toJSON();
    if (flush) this.hub.flushNow(runId);
    const details: any = e.details ?? {};
    const updates: string[] = [];
    const params: any[] = [];
    if (e.code === 'invalid_output' && typeof details.rawOutput === 'string') {
      updates.push('output_text = ?');
      params.push(details.rawOutput);
      const validation = {
        ok: false,
        attempts: details.attempts ?? 1,
        errors: details.validationErrors ?? [e.message],
      };
      updates.push('validation_json = ?');
      params.push(JSON.stringify(validation));
    }
    if (result?.usage) {
      updates.push('usage_json = ?');
      params.push(JSON.stringify(result.usage));
    }
    updates.push("status = 'failed'", 'error_json = ?', 'finished_at = ?');
    params.push(JSON.stringify(errJson), finishedAt, runId);
    this.db.tx(() => {
      this.db.run(`UPDATE generation_runs SET ${updates.join(', ')} WHERE id = ?`, params);
      this.db.run("UPDATE jobs SET status = 'failed', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(errJson), finishedAt, job.id]);
    });
    this.hub.emit(runId, 'run.failed', { status: 'failed', error: errJson, partialAvailable: Boolean(partial && partial.trim()) });
    this.logger.warn('Job failed', { jobId: job.id, runId, kind: job.kind, code: e.code, message: e.message });
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.get<any>('SELECT * FROM generation_runs WHERE id = ?', [runId]);
    if (!row) return null;
    const run = mapRunRow(row);
    if (run.status === 'completed') {
      const ev = this.db.get<any>("SELECT data_json FROM run_events WHERE run_id = ? AND type = 'run.completed' ORDER BY seq DESC LIMIT 1", [runId]);
      if (ev) {
        try {
          const data = JSON.parse(ev.data_json);
          run.result = data?.result ?? {};
        } catch {
          run.result = {};
        }
      } else {
        run.result = {};
      }
    } else {
      run.result = null;
    }
    return run;
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.db.get<any>('SELECT * FROM jobs WHERE id = ?', [jobId]);
    return row ? mapJobRow(row) : null;
  }

  cancelByRunId(runId: string): { status: string; jobId?: string } {
    const run = this.db.get<any>('SELECT id, job_id, status FROM generation_runs WHERE id = ?', [runId]);
    if (!run) throw new AppError('not_found', 'Run not found');
    if (!run.job_id) {
      // Local run without job: mark cancelled if active.
      if (['queued', 'running'].includes(run.status)) {
        this.db.run("UPDATE generation_runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [nowMs(), runId]);
        this.hub.emit(runId, 'run.cancelled', { status: 'cancelled', partialAvailable: false });
      }
      return { status: 'cancelled' };
    }
    const res = this.cancelJob(run.job_id);
    return { ...res, jobId: run.job_id };
  }

  cancelJob(jobId: string): { status: string; jobId: string } {
    const jobRow = this.db.get<any>('SELECT * FROM jobs WHERE id = ?', [jobId]);
    if (!jobRow) throw new AppError('not_found', 'Job not found');
    const runRow = this.db.get<any>('SELECT * FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [jobId]);
    const terminal = ['completed', 'failed', 'cancelled', 'interrupted'];
    if (terminal.includes(jobRow.status)) {
      return { status: jobRow.status, jobId };
    }
    if (jobRow.status === 'queued') {
      const finishedAt = nowMs();
      const err = new AppError('cancelled', 'Cancelled by user').toJSON();
      this.db.tx(() => {
        this.db.run("UPDATE jobs SET status = 'cancelled', cancel_requested = 1, error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, jobId]);
        if (runRow && !terminal.includes(runRow.status)) {
          this.db.run("UPDATE generation_runs SET status = 'cancelled', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), finishedAt, runRow.id]);
        }
      });
      if (runRow) this.hub.emit(runRow.id, 'run.cancelled', { status: 'cancelled', partialAvailable: false });
      return { status: 'cancelled', jobId };
    }
    // Running: request cancel + abort handler.
    this.db.run('UPDATE jobs SET cancel_requested = 1 WHERE id = ?', [jobId]);
    const info = this.running.get(jobId);
    if (info && !info.abort.signal.aborted) info.abort.abort();
    return { status: 'cancelling', jobId };
  }

  retryJob(jobId: string): { jobId: string; runId: string } {
    const jobRow = this.db.get<any>('SELECT * FROM jobs WHERE id = ?', [jobId]);
    if (!jobRow) throw new AppError('not_found', 'Job not found');
    if (['queued', 'running'].includes(jobRow.status)) {
      throw new AppError('conflict_stale', 'Job is still active');
    }
    let payload: Record<string, any> = {};
    try {
      payload = JSON.parse(jobRow.payload_json ?? '{}');
    } catch {
      payload = {};
    }
    const runRow = this.db.get<any>('SELECT * FROM generation_runs WHERE job_id = ? ORDER BY created_at ASC LIMIT 1', [jobId]);
    return this.startJob({
      kind: jobRow.kind,
      lane: jobRow.lane,
      payload,
      priority: jobRow.priority,
      maxAttempts: jobRow.max_attempts,
      task: runRow?.task,
      provider: runRow?.provider,
      model: runRow?.model,
      promptTemplate: runRow?.prompt_template,
      promptVersion: runRow?.prompt_version,
      bookId: runRow?.book_id ?? null,
      branchId: runRow?.branch_id ?? null,
      chapterId: runRow?.chapter_id ?? null,
      revisionId: runRow?.revision_id ?? null,
    });
  }

  /** Startup recovery: mark running jobs/runs interrupted; leave queued claimable. */
  recoverInterrupted(): void {
    const now = nowMs();
    const err = new AppError('interrupted', 'Interrupted by app restart').toJSON();
    const runningJobs = this.db.all<any>("SELECT * FROM jobs WHERE status = 'running'");
    for (const job of runningJobs) {
      const runs = this.db.all<any>("SELECT * FROM generation_runs WHERE job_id = ? AND status IN ('queued','running')", [job.id]);
      this.db.tx(() => {
        this.db.run("UPDATE jobs SET status = 'interrupted', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), now, job.id]);
        for (const run of runs) {
          this.db.run("UPDATE generation_runs SET status = 'interrupted', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), now, run.id]);
        }
      });
      for (const run of runs) {
        this.hub.emit(run.id, 'run.failed', { status: 'failed', error: err, partialAvailable: Boolean(run.partial_output && String(run.partial_output).trim()) });
        this.hub.flushNow(run.id);
      }
    }
    // Runs marked running without a running job.
    const orphanRuns = this.db.all<any>(
      "SELECT r.* FROM generation_runs r LEFT JOIN jobs j ON j.id = r.job_id WHERE r.status = 'running' AND (j.id IS NULL OR j.status != 'running')",
    );
    for (const run of orphanRuns) {
      this.db.run("UPDATE generation_runs SET status = 'interrupted', error_json = ?, finished_at = ? WHERE id = ?", [JSON.stringify(err), now, run.id]);
      this.hub.emit(run.id, 'run.failed', { status: 'failed', error: err, partialAvailable: Boolean(run.partial_output && String(run.partial_output).trim()) });
      this.hub.flushNow(run.id);
    }
  }

  async stop(opts: { interrupt?: boolean; timeoutMs?: number } = {}): Promise<void> {
    this.stopped = true;
    if (this.shuttingDown) return;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const pending = [...this.running.values()];
    if (!pending.length) return;
    if (opts.interrupt !== false) {
      this.shuttingDown = true;
      for (const info of pending) info.abort.abort();
      const timeoutMs = opts.timeoutMs ?? 3000;
      let timedOut = false;
      await Promise.race([
        Promise.allSettled(pending.map((p) => p.promise)),
        new Promise<void>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs),
        ),
      ]);
      // If handlers are still running after the timeout, keep treating them as shutdown-interrupted
      // so a late abort marks the job 'interrupted' rather than 'cancelled'.
      if (!timedOut) this.shuttingDown = false;
    }
  }
}
