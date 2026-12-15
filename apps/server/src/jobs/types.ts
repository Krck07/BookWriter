import type { JobKind, JobLane, RunProvider, ContextManifest, Usage } from '@bookwriter/shared';
import type { JobService } from './runner';

export interface JobRecord {
  id: string;
  kind: JobKind;
  lane: JobLane;
  payload: Record<string, any>;
  status: string;
  attempts: number;
  maxAttempts: number;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface RunRecord {
  id: string;
  jobId: string | null;
  bookId: string | null;
  branchId: string | null;
  chapterId: string | null;
  revisionId: string | null;
  task: string;
  provider: RunProvider;
  model: string | null;
  promptTemplate: string;
  promptVersion: string;
  params: Record<string, any>;
  contextManifest: Record<string, any>;
  inputHash: string;
  status: string;
  partialOutput: string | null;
  outputJson: string | null;
  outputText: string | null;
  usage: Usage;
  validation: Record<string, any> | null;
  error: Record<string, any> | null;
  result?: Record<string, any> | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface JobResult {
  result?: Record<string, unknown>;
  outputJson?: unknown;
  outputText?: string | null;
  partialOutput?: string | null;
  usage?: Usage;
  validation?: unknown;
  error?: AppErrorLike;
}

export interface AppErrorLike extends Error {
  code: string;
  details?: unknown;
  retryable?: boolean;
  provider?: string;
  toJSON(): Record<string, unknown>;
}

export interface JobContext {
  app: any; // AppContext (typed loosely here to avoid circular type imports)
  jobs: JobService;
  job: JobRecord;
  run: RunRecord;
  signal: AbortSignal;
  emit(type: string, data?: Record<string, unknown>): void;
  delta(text: string, channel?: 'text' | 'reply' | 'reasoning'): void;
  item(index: number, item: unknown, kind?: string): void;
  phase(phase: string, label?: string, detail?: string): void;
  progress(p: { stage: string; label?: string; current?: number; total?: number; fraction?: number; indeterminate?: boolean }): void;
  checkpoint(partial: string): void;
  setManifest(manifest: ContextManifest | Record<string, unknown>, inputHash?: string): void;
  updateRun(fields: {
    model?: string | null;
    provider?: RunProvider;
    params?: Record<string, unknown>;
    contextManifest?: Record<string, unknown>;
    inputHash?: string;
    partialOutput?: string | null;
  }): void;
  updateJobProgress(progress: Record<string, unknown>): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>): void;
}

export type JobHandler = (jc: JobContext) => Promise<JobResult | void>;
