import type { Doc, DocBlock } from '@bookwriter/shared';
import { sha256Hex } from './hash';
import { inlineToPlain } from './document';

export interface DocChunk {
  seq: number;
  text: string;
  blockIds: string[];
  tokenEstimate: number;
  contentHash: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const TARGET_TOKENS = 350;
const HARD_MAX_TOKENS = 600;
const MAX_BLOCKS = 8;

function splitLongText(text: string, maxTokens = 450): string[] {
  // The trailing `[.!?]+` alternative keeps punctuation runs that start a segment (or follow
  // whitespace) from being skipped by the regex engine, which would silently drop them.
  const sentences = text.match(/[^.!?\n]+[.!?]*\s*|\s+|[.!?]+/g) ?? [text];
  const parts: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && estimateTokens(cur + s) > maxTokens) {
      parts.push(cur.trim());
      cur = s;
    } else {
      cur += s;
    }
    // If a single sentence itself is absurdly long, hard-split by characters.
    while (estimateTokens(cur) > maxTokens) {
      const cut = maxTokens * 4;
      parts.push(cur.slice(0, cut).trim());
      cur = cur.slice(cut);
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

/**
 * Deterministic chunker per providers doc §6:
 * walks top-level blocks, starts new chunks at headings/dividers, accumulates up to ~350 tokens
 * and 8 blocks (hard max 600), splits oversized single blocks on sentence boundaries.
 */
export function chunkDoc(doc: Doc): DocChunk[] {
  const chunks: Array<{ text: string; blockIds: string[] }> = [];
  let curTexts: string[] = [];
  let curBlockIds: string[] = [];
  let curTokens = 0;

  const flush = () => {
    if (curTexts.length === 0) return;
    const text = curTexts.join('\n\n').trim();
    if (text) chunks.push({ text, blockIds: curBlockIds });
    curTexts = [];
    curBlockIds = [];
    curTokens = 0;
  };

  const addBlock = (block: DocBlock, text: string) => {
    const tokens = estimateTokens(text);
    if (tokens > HARD_MAX_TOKENS) {
      flush();
      for (const part of splitLongText(text)) {
        chunks.push({ text: part, blockIds: [block.id] });
      }
      return;
    }
    if (
      curTexts.length > 0 &&
      (curTokens + tokens > TARGET_TOKENS || curBlockIds.length >= MAX_BLOCKS || curTokens + tokens > HARD_MAX_TOKENS)
    ) {
      flush();
    }
    curTexts.push(text);
    if (!curBlockIds.includes(block.id)) curBlockIds.push(block.id);
    curTokens += tokens;
  };

  const walk = (blocks: DocBlock[]) => {
    for (const b of blocks) {
      if (b.type === 'divider') {
        flush();
        continue;
      }
      const raw = inlineToPlain(b.content).trim();
      if (raw) {
        if (b.type === 'heading') {
          flush();
          addBlock(b, raw);
        } else {
          addBlock(b, raw);
        }
      }
      if (b.children && b.children.length) walk(b.children);
    }
  };
  walk(doc);
  flush();

  return chunks.map((c, seq) => ({
    seq,
    text: c.text,
    blockIds: c.blockIds,
    tokenEstimate: estimateTokens(c.text),
    contentHash: sha256Hex(c.text),
  }));
}

export function chunkText(text: string, maxTokens = 450): string[] {
  return splitLongText(text, maxTokens);
}
