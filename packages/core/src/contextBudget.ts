import { estimateTokens } from './chunker';

export interface BudgetItem {
  id?: string;
  tokens: number;
  kind?: string;
  [key: string]: unknown;
}

export interface BudgetSlotInput {
  slot: string;
  priority: number;
  mandatory?: boolean;
  capTokens?: number;
  items: BudgetItem[];
  dropped?: BudgetItem[];
  notes?: string[];
}

export interface BudgetSlotResult {
  slot: string;
  priority: number;
  included: boolean;
  tokens: number;
  items: BudgetItem[];
  dropped: BudgetItem[];
  truncated: boolean;
  notes: string[];
}

export interface BudgetAllocation {
  slots: BudgetSlotResult[];
  totalTokens: number;
  usable: number;
  overBudget: boolean;
}

/**
 * Deterministic priority fill. Mandatory slots are always fully included. Non-mandatory slots
 * are filled in descending priority order; within a slot every item that fits the remaining cap is
 * included on a best-effort basis (a smaller lower-ranked item may still fit after a larger one is
 * dropped), and the rest are recorded as dropped.
 */
export function allocateBudget(slots: BudgetSlotInput[], usableTokens: number): BudgetAllocation {
  const ordered = [...slots]
    .map((s, index) => ({ s, index }))
    .sort((a, b) => b.s.priority - a.s.priority || a.index - b.index);
  const results: BudgetSlotResult[] = [];
  let used = 0;
  let overBudget = false;

  for (const { s } of ordered) {
    const dropped: BudgetItem[] = [...(s.dropped ?? [])];
    const includedItems: BudgetItem[] = [];
    const notes = [...(s.notes ?? [])];
    let tokens = 0;
    let truncated = false;

    if (s.mandatory) {
      for (const item of s.items) {
        includedItems.push(item);
        tokens += Math.max(0, Math.round(item.tokens));
      }
      used += tokens;
      if (used > usableTokens) overBudget = true;
      results.push({
        slot: s.slot,
        priority: s.priority,
        included: true,
        tokens,
        items: includedItems,
        dropped,
        truncated: false,
        notes,
      });
      continue;
    }

    const cap =
      s.capTokens !== undefined ? Math.min(s.capTokens, Math.max(0, usableTokens - used)) : Math.max(0, usableTokens - used);
    let slotUsed = 0;
    for (const item of s.items) {
      const t = Math.max(0, Math.round(item.tokens));
      if (slotUsed + t <= cap) {
        includedItems.push(item);
        slotUsed += t;
      } else {
        truncated = true;
        dropped.push({ ...item, reason: 'budget' });
      }
    }
    // Freeze budget accounting: include what was allocated from remaining.
    used += slotUsed;
    results.push({
      slot: s.slot,
      priority: s.priority,
      included: includedItems.length > 0,
      tokens: slotUsed,
      items: includedItems,
      dropped,
      truncated,
      notes,
    });
  }

  return { slots: results, totalTokens: used, usable: usableTokens, overBudget };
}

export { estimateTokens };

/** Target chapter words: total / chapters when both set, else 2500, clamped 800..6000. */
export function computeTargetWords(targetWordCount: number | null | undefined, targetChapterCount: number | null | undefined): number {
  if (targetWordCount && targetChapterCount && targetWordCount > 0 && targetChapterCount > 0) {
    return Math.max(800, Math.min(6000, Math.round(targetWordCount / targetChapterCount)));
  }
  return 2500;
}

export interface DraftBudgetPlan {
  targetWords: number;
  effectiveTargetWords: number;
  outputReserve: number;
  usable: number;
  note: string | null;
}

export function planDraftBudget(opts: {
  bookTargetWords: number;
  bookTargetChapters: number;
  modelContextWindow: number;
  modelMaxOutputTokens?: number | null;
  safetyMargin?: number;
}): DraftBudgetPlan {
  const targetWords = computeTargetWords(opts.bookTargetWords, opts.bookTargetChapters);
  const cap = opts.modelMaxOutputTokens ?? 4096;
  const wantedReserve = Math.round(targetWords * 1.6) + 250;
  const outputReserve = Math.max(1200, Math.min(cap, wantedReserve));
  const margin = opts.safetyMargin ?? 256;
  const usable = Math.max(512, opts.modelContextWindow - outputReserve - margin);
  let effectiveTargetWords = targetWords;
  let note: string | null = null;
  // The model needs ~1.6 tokens per word plus 200 tokens of overhead.
  if (cap < targetWords * 1.6 + 200) {
    effectiveTargetWords = Math.max(300, Math.floor((cap - 200) / 1.6));
    note = `Target lowered to ${effectiveTargetWords} words to fit the model output limit (${cap} tokens). Use Continue in editor chat to extend.`;
  }
  return { targetWords, effectiveTargetWords, outputReserve, usable, note };
}
