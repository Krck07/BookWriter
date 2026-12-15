import { AppError, nowMs, uuidv7, type Usage } from '@bookwriter/shared';
import { sha256Hex } from '@bookwriter/core';
import { buildMessages } from '../prompts/tasks';
import { PROMPT_TEMPLATES, PROMPT_VERSIONS } from '../prompts/tasks';
import type { AppContext } from '../context';
import type { JobContext } from '../jobs/types';

export function recapInputsHash(summaries: Array<{ revisionId: string; text: string }>): string {
  return sha256Hex(summaries.map((s) => `${s.revisionId}:${sha256Hex(s.text)}`).join('|'));
}

export class RecapService {
  constructor(private ctx: AppContext) {}

  getCached(branchId: string, uptoOrderIndex: number, inputsHash: string) {
    const row = this.ctx.db.get<any>(
      "SELECT * FROM recaps WHERE branch_id = ? AND upto_order_index = ? AND kind = 'arc' LIMIT 1",
      [branchId, uptoOrderIndex],
    );
    if (row && row.inputs_hash === inputsHash) return row;
    return null;
  }

  async ensureRecap(opts: {
    bookId: string;
    branchId: string;
    cutoff: number;
    summaries: Array<{ orderIndex: number; revisionId: string; title: string; text: string }>;
    signal?: AbortSignal;
  }): Promise<{ text: string | null; cached: boolean; usage?: Usage; note?: string }> {
    // Canonical order: callers pass summaries newest-first or oldest-first; hash and render identically.
    const ordered = [...opts.summaries].sort((a, b) => a.orderIndex - b.orderIndex);
    const inputsHash = recapInputsHash(ordered);
    const cached = this.getCached(opts.branchId, opts.cutoff, inputsHash);
    if (cached) return { text: cached.content, cached: true };
    const profile = this.ctx.gateway.getProfile('arc_recap');
    if (!profile) return { text: null, cached: false, note: 'arc_recap profile is not configured; older summaries were omitted.' };
    try {
      const summaryText = ordered.map((s) => `Chapter ${s.orderIndex}${s.title ? ` (${s.title})` : ''}: ${s.text}`).join('\n\n');
      const prev = this.ctx.db.get<any>(
        "SELECT content FROM recaps WHERE branch_id = ? AND kind = 'arc' AND upto_order_index < ? ORDER BY upto_order_index DESC LIMIT 1",
        [opts.branchId, opts.cutoff],
      );
      const sections = [{ tag: 'summaries_to_compress', text: summaryText }];
      if (prev?.content) sections.push({ tag: 'previous_arc_recap', text: prev.content });
      const messages = buildMessages('arc_recap', sections, { cutoff: String(opts.cutoff) });
      const res = await this.ctx.gateway.generateProse({
        task: 'arc_recap',
        messages,
        signal: opts.signal ?? new AbortController().signal,
        profile: {
          provider: profile.provider,
          model: profile.model,
          fallbackProvider: profile.fallbackProvider,
          fallbackModel: profile.fallbackModel,
          params: profile.params,
          contextWindowOverride: profile.contextWindowOverride,
        },
        maxOutputTokens: 700,
        taskInput: { summaries: ordered.map((s) => s.text) },
      });
      const text = res.text.trim();
      if (!text) return { text: null, cached: false, usage: res.usage, note: 'Recap model returned empty output.' };
      const now = nowMs();
      this.ctx.db.run(
        `INSERT INTO recaps (id, branch_id, upto_order_index, kind, content, content_hash, inputs_hash, created_at)
         VALUES (?, ?, ?, 'arc', ?, ?, ?, ?)
         ON CONFLICT(branch_id, upto_order_index, kind) DO UPDATE SET content = excluded.content, content_hash = excluded.content_hash, inputs_hash = excluded.inputs_hash, created_at = excluded.created_at`,
        [uuidv7(), opts.branchId, opts.cutoff, text, sha256Hex(text), inputsHash, now],
      );
      return { text, cached: false, usage: res.usage };
    } catch (e) {
      if (e instanceof AppError && e.code === 'cancelled') throw e;
      return { text: null, cached: false, note: `Recap generation failed (${e instanceof Error ? e.message : String(e)}); older summaries were omitted.` };
    }
  }

  /** Job handler for arc_recap: builds a recap from all chapter summaries up to cutoff. */
  async handleArcRecap(jc: JobContext) {
    const { bookId, branchId, cutoff } = jc.job.payload;
    if (!bookId || !branchId) throw new AppError('validation_failed', 'arc_recap job requires bookId and branchId');
    const db = this.ctx.db;
    const upto = typeof cutoff === 'number' ? cutoff : (db.get<any>('SELECT MAX(order_index) AS h FROM chapters WHERE branch_id = ?', [branchId])?.h ?? 0);
    const chapters = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? AND order_index <= ? ORDER BY order_index ASC', [branchId, upto]);
    const summaries: Array<{ orderIndex: number; revisionId: string; title: string; text: string }> = [];
    for (const ch of chapters) {
      if (!ch.active_revision_id) continue;
      const mem = db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [ch.active_revision_id]);
      if (mem) summaries.push({ orderIndex: ch.order_index, revisionId: ch.active_revision_id, title: ch.title, text: mem.summary });
    }
    if (!summaries.length) {
      throw new AppError('validation_failed', `No chapter summaries are available to recap up to chapter ${upto}. Accept a draft (or refresh chapter memory) first.`);
    }
    jc.phase('preparing_context', 'Collecting summaries…');
    const profile = this.ctx.gateway.getProfile('arc_recap');
    if (profile) jc.updateRun({ model: profile.model, provider: profile.provider });
    const res = await this.ensureRecap({ bookId, branchId, cutoff: upto, summaries, signal: jc.signal });
    if (!res.text) throw new AppError(!profile ? 'not_configured' : 'provider_error', res.note ?? 'Could not generate recap');
    jc.checkpoint(res.text);
    return { result: { uptoOrderIndex: upto, cached: res.cached }, outputText: res.text, usage: res.usage ?? {} };
  }
}
