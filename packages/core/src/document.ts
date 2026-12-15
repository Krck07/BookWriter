import {
  DocSchema,
  type Doc,
  type DocBlock,
  type InlineContent,
  type InlineText,
  type BlockType,
  uuidv7,
} from '@bookwriter/shared';
import { sha256Hex } from './hash';

// ---------- Inline helpers ----------

export function inlineToPlain(content: InlineContent[] | undefined): string {
  if (!content) return '';
  let out = '';
  for (const c of content) {
    if (c.type === 'text') out += c.text;
    else out += c.content.map((t) => t.text).join('');
  }
  return out;
}

export function makeText(text: string, styles?: Record<string, string | boolean>): InlineText {
  const t: InlineText = { type: 'text', text };
  if (styles && Object.keys(styles).length) t.styles = styles;
  return t;
}

export function textBlock(text: string, type: BlockType = 'paragraph', props?: Record<string, unknown>): DocBlock {
  const b: DocBlock = { id: uuidv7(), type, content: text ? [makeText(text)] : [] };
  if (props) b.props = props;
  return b;
}

function escapeInline(text: string): string {
  return text.replace(/([\\*_`\[\]~])/g, '\\$1');
}

function inlineToMarkdown(content: InlineContent[] | undefined): string {
  if (!content) return '';
  let out = '';
  for (const c of content) {
    if (c.type === 'link') {
      const label = c.content.map((t) => t.text).join('');
      // Angle-bracket destinations handle spaces/parentheses safely.
      const href = /[\s()<>]/.test(c.href) ? `<${c.href.replace(/>/g, '%3E')}>` : c.href;
      out += `[${escapeInline(label)}](${href})`;
      continue;
    }
    const s = c.styles ?? {};
    if (s.code) {
      const raw = c.text;
      const fence = raw.includes('`') ? '``' : '`';
      const pad = raw.startsWith('`') || raw.endsWith('`') ? ' ' : '';
      let code = `${fence}${pad}${raw}${pad}${fence}`;
      if (s.bold) code = `**${code}**`;
      if (s.italic) code = `*${code}*`;
      if (s.strike) code = `~~${code}~~`;
      out += code;
      continue;
    }
    let t = escapeInline(c.text);
    // Preserve hard line breaks inside a block.
    t = t.replace(/\n/g, '  \n');
    if (s.bold) t = `**${t}**`;
    if (s.italic) t = `*${t}*`;
    if (s.strike) t = `~~${t}~~`;
    out += t;
  }
  return out;
}

interface InlineParseState {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

function pushText(out: InlineContent[], text: string, state: InlineParseState) {
  if (!text) return;
  const styles: Record<string, boolean> = {};
  if (state.bold) styles.bold = true;
  if (state.italic) styles.italic = true;
  if (state.strike) styles.strike = true;
  const last = out[out.length - 1];
  if (last && last.type === 'text' && JSON.stringify(last.styles ?? {}) === JSON.stringify(styles)) {
    last.text += text;
  } else {
    out.push(makeText(text, Object.keys(styles).length ? styles : undefined));
  }
}

/** Parses a limited, safe markdown inline subset into BlockNote-style inline content. */
export function parseInlineMarkdown(src: string): InlineContent[] {
  const out: InlineContent[] = [];
  const n = src.length;
  let i = 0;

  function parse(srcStr: string, state: InlineParseState): void {
    let buf = '';
    const flush = () => {
      if (buf) {
        pushText(out, buf, state);
        buf = '';
      }
    };
    const m = srcStr.length;
    let j = 0;
    while (j < m) {
      const ch = srcStr[j];
      if (ch === '\\' && j + 1 < m) {
        buf += srcStr[j + 1];
        j += 2;
        continue;
      }
      if (ch === '[') {
        const close = srcStr.indexOf(']', j + 1);
        if (close > j && srcStr[close + 1] === '(') {
          const end = srcStr.indexOf(')', close + 2);
          if (end > close) {
            flush();
            const label = srcStr.slice(j + 1, close).replace(/\\(.)/g, '$1');
            const href = srcStr.slice(close + 2, end);
            out.push({ type: 'link', href, content: [makeText(label)] });
            j = end + 1;
            continue;
          }
        }
      }
      if (ch === '`') {
        const end = srcStr.indexOf('`', j + 1);
        if (end > j) {
          flush();
          out.push(makeText(srcStr.slice(j + 1, end), { code: true }));
          j = end + 1;
          continue;
        }
      }
      if (ch === '*' && srcStr[j + 1] === '*') {
        const end = findClosing(srcStr, j + 2, '**');
        if (end > j + 2) {
          flush();
          parse(srcStr.slice(j + 2, end), { ...state, bold: true });
          j = end + 2;
          continue;
        }
      }
      if (ch === '_' && srcStr[j + 1] === '_') {
        const end = findClosing(srcStr, j + 2, '__');
        if (end > j + 2) {
          flush();
          parse(srcStr.slice(j + 2, end), { ...state, bold: true });
          j = end + 2;
          continue;
        }
      }
      if (ch === '~' && srcStr[j + 1] === '~') {
        const end = findClosing(srcStr, j + 2, '~~');
        if (end > j + 2) {
          flush();
          parse(srcStr.slice(j + 2, end), { ...state, strike: true });
          j = end + 2;
          continue;
        }
      }
      if (ch === '*') {
        const end = findClosingSingle(srcStr, j + 1, '*');
        if (end > j + 1) {
          flush();
          parse(srcStr.slice(j + 1, end), { ...state, italic: true });
          j = end + 1;
          continue;
        }
      }
      if (ch === '_' && (j === 0 || !/[A-Za-z0-9]/.test(srcStr[j - 1]))) {
        const end = findClosingSingle(srcStr, j + 1, '_');
        if (end > j + 1 && (end + 1 >= m || !/[A-Za-z0-9]/.test(srcStr[end + 1]))) {
          flush();
          parse(srcStr.slice(j + 1, end), { ...state, italic: true });
          j = end + 1;
          continue;
        }
      }
      buf += ch;
      j++;
    }
    flush();
  }

  function findClosing(s: string, from: number, marker: string): number {
    let k = from;
    const ch = marker[0];
    while (k < s.length) {
      if (s[k] === '\\') {
        k += 2;
        continue;
      }
      if (s.startsWith(marker, k)) {
        // If this is a longer run of the delimiter character (e.g. "***" closing bold+italic),
        // reserve the final two characters as the closing marker so inner emphasis stays balanced.
        let run = 0;
        while (s[k + run] === ch) run++;
        if (run > 2) return k + run - 2;
        return k;
      }
      k++;
    }
    return -1;
  }

  function findClosingSingle(s: string, from: number, marker: string): number {
    let k = from;
    if (s[k] === marker) return -1;
    while (k < s.length) {
      if (s[k] === '\\') {
        k += 2;
        continue;
      }
      if (s[k] === marker) return k;
      k++;
    }
    return -1;
  }

  parse(src, {});
  return out;
}

// ---------- Markdown -> doc ----------

function stripInlineMarkdown(text: string): string {
  return parseInlineMarkdown(text)
    .map((c) => (c.type === 'text' ? c.text : c.content.map((t) => t.text).join('')))
    .join('');
}

export function markdownToDoc(markdown: string): Doc {
  const src = markdown.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const lines = src.split('\n');
  const blocks: DocBlock[] = [];
  let i = 0;
  const isBlockStart = (line: string): boolean => {
    if (/^\s{0,3}(#{1,6})\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s{0,3}[-*+]\s+/.test(line)) return true;
    if (/^\s{0,3}\d+[.)]\s+/.test(line)) return true;
    if (/^\s{0,3}```/.test(line)) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    const fence = line.match(/^\s{0,3}```(.*)$/);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s{0,3}```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const b: DocBlock = { id: uuidv7(), type: 'codeBlock', props: { language: fence[1].trim() || 'text' } };
      const code = codeLines.join('\n');
      b.content = code ? [makeText(code)] : [];
      blocks.push(b);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1].length));
      blocks.push({
        id: uuidv7(),
        type: 'heading',
        props: { level },
        content: parseInlineMarkdown(heading[2]),
      });
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ id: uuidv7(), type: 'divider' });
      i++;
      continue;
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      blocks.push({ id: uuidv7(), type: 'quote', content: parseInlineMarkdown(quoteLines.join(' ')) });
      continue;
    }
    const check = line.match(/^\s{0,3}[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (check) {
      blocks.push({
        id: uuidv7(),
        type: 'checkListItem',
        props: { checked: check[1].toLowerCase() === 'x' },
        content: parseInlineMarkdown(check[2]),
      });
      i++;
      continue;
    }
    const bullet = line.match(/^\s{0,3}[-*+]\s+(.*)$/);
    if (bullet) {
      blocks.push({ id: uuidv7(), type: 'bulletListItem', content: parseInlineMarkdown(bullet[1]) });
      i++;
      continue;
    }
    const numbered = line.match(/^\s{0,3}\d+[.)]\s+(.*)$/);
    if (numbered) {
      blocks.push({ id: uuidv7(), type: 'numberedListItem', content: parseInlineMarkdown(numbered[1]) });
      i++;
      continue;
    }
    // Paragraph: accumulate until blank line or block start.
    const paraLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (/^\s*$/.test(l)) break;
      if (paraLines.length > 0 && isBlockStart(l)) break;
      paraLines.push(l);
      i++;
    }
    let text = '';
    for (let k = 0; k < paraLines.length; k++) {
      const l = paraLines[k];
      const hard = / {2,}$/.test(l) || /\\$/.test(l);
      const clean = hard ? l.replace(/( {2,}|\\)$/, '') : l.trim();
      if (k === 0) text = clean;
      else if (hard) text += `\n${clean}`;
      else text += ` ${clean}`;
    }
    const content = parseInlineMarkdown(text);
    blocks.push({ id: uuidv7(), type: 'paragraph', content });
  }
  return blocks;
}

// ---------- Doc -> Markdown ----------

export function blockToPlainText(block: DocBlock): string {
  return inlineToPlain(block.content);
}

export function docToMarkdown(doc: Doc): string {
  const parts: string[] = [];
  const walk = (blocks: DocBlock[], depth = 0) => {
    for (const b of blocks) {
      const text = inlineToMarkdown(b.content);
      switch (b.type) {
        case 'heading': {
          const level = Math.min(6, Math.max(1, Number(b.props?.level ?? 1)));
          parts.push(`${'#'.repeat(level)} ${text}`);
          break;
        }
        case 'bulletListItem':
          parts.push(`${'  '.repeat(depth)}- ${text}`);
          break;
        case 'numberedListItem':
          parts.push(`${'  '.repeat(depth)}1. ${text}`);
          break;
        case 'checkListItem':
          parts.push(`${'  '.repeat(depth)}- [${b.props?.checked ? 'x' : ' '}] ${text}`);
          break;
        case 'quote':
          parts.push(
            text
              .split('\n')
              .map((l) => `> ${l}`)
              .join('\n'),
          );
          break;
        case 'codeBlock':
          parts.push(`\`\`\`${String(b.props?.language ?? '')}\n${inlineToPlain(b.content)}\n\`\`\``);
          break;
        case 'divider':
          parts.push('---');
          break;
        default:
          parts.push(text);
      }
      if (b.children && b.children.length) walk(b.children, depth + 1);
    }
  };
  walk(doc);
  return parts.join('\n\n');
}

export function docToPlainText(doc: Doc): string {
  const out: string[] = [];
  const walk = (blocks: DocBlock[]) => {
    for (const b of blocks) {
      if (b.type === 'divider') {
        out.push('');
      } else {
        out.push(inlineToPlain(b.content));
      }
      if (b.children && b.children.length) walk(b.children);
    }
  };
  walk(doc);
  return out.join('\n\n');
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const matches = trimmed.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu);
  return matches ? matches.length : 0;
}

export function contentHashOfMarkdown(markdown: string): string {
  return sha256Hex(markdown);
}

export interface DerivedDocFields {
  markdown: string;
  plainText: string;
  wordCount: number;
  contentHash: string;
}

export function deriveDocFields(doc: Doc): DerivedDocFields {
  const markdown = docToMarkdown(doc);
  const plainText = docToPlainText(doc);
  return {
    markdown,
    plainText,
    wordCount: countWords(plainText),
    contentHash: contentHashOfMarkdown(markdown),
  };
}

export function validateAndParseDoc(doc: unknown): Doc {
  return DocSchema.parse(doc);
}

export function emptyDoc(): Doc {
  return [];
}

export function emptyParagraphDoc(): Doc {
  return [{ id: uuidv7(), type: 'paragraph', content: [] }];
}

export function docFromText(text: string): Doc {
  const trimmed = text.trim();
  if (!trimmed) return emptyParagraphDoc();
  const blocks: DocBlock[] = [];
  for (const part of trimmed.split(/\n{2,}/)) {
    const p = part.trim();
    if (p) blocks.push(textBlock(p));
  }
  return blocks.length ? blocks : emptyParagraphDoc();
}

// ---------- Edit proposal application ----------

export function applyEditProposalDoc(
  baseDoc: Doc,
  kind: 'full_draft' | 'replace_selection' | 'insert_blocks' | 'rewrite_chapter',
  target: unknown,
  proposalBlocks: Doc,
): Doc {
  const base = structuredClone(baseDoc);
  const proposed = structuredClone(proposalBlocks);
  if (kind === 'full_draft' || kind === 'rewrite_chapter') {
    return validateAndParseDoc(proposed);
  }
  const t = (target ?? {}) as Record<string, unknown>;
  if (kind === 'replace_selection') {
    const ids = Array.isArray(t.blockIds) ? (t.blockIds as string[]) : [];
    if (!ids.length) throw new Error('replace_selection requires blockIds');
    const idxs = ids.map((id) => base.findIndex((b) => b.id === id));
    if (idxs.some((x) => x < 0)) throw new Error('Target block not found in base document');
    for (let k = 1; k < idxs.length; k++) {
      if (idxs[k] !== idxs[k - 1] + 1) throw new Error('Target blocks must be contiguous and ordered');
    }
    const start = idxs[0];
    const end = idxs[idxs.length - 1];
    const result = [...base.slice(0, start), ...proposed, ...base.slice(end + 1)];
    return validateAndParseDoc(result);
  }
  if (kind === 'insert_blocks') {
    let idx: number;
    if (typeof t.afterBlockId === 'string') {
      idx = base.findIndex((b) => b.id === t.afterBlockId);
      if (idx < 0) throw new Error('afterBlockId not found in base document');
      idx += 1;
    } else if (typeof t.beforeBlockId === 'string') {
      idx = base.findIndex((b) => b.id === t.beforeBlockId);
      if (idx < 0) throw new Error('beforeBlockId not found in base document');
    } else if (t.position === 'start') {
      idx = 0;
    } else {
      idx = base.length;
    }
    const result = [...base.slice(0, idx), ...proposed, ...base.slice(idx)];
    return validateAndParseDoc(result);
  }
  throw new Error(`Unknown proposal kind ${kind}`);
}

export interface DiffSummary {
  baseWords: number;
  proposedWords: number;
  wordDelta: number;
  changedBlocks: number;
  addedBlocks: number;
  removedBlocks: number;
  text: string;
}

export function diffDocsSummary(baseDoc: Doc | null, proposedDoc: Doc): DiffSummary {
  const baseWords = baseDoc ? countWords(docToPlainText(baseDoc)) : 0;
  const proposedWords = countWords(docToPlainText(proposedDoc));
  const baseTexts = (baseDoc ?? []).map((b) => (b.type === 'divider' ? '---' : inlineToPlain(b.content)));
  const propTexts = proposedDoc.map((b) => (b.type === 'divider' ? '---' : inlineToPlain(b.content)));
  // Compare multiset-ish via LCS on short sequences; fall back to counts for long docs.
  const baseSet = new Map<string, number>();
  for (const t of baseTexts) baseSet.set(t, (baseSet.get(t) ?? 0) + 1);
  let kept = 0;
  for (const t of propTexts) {
    const c = baseSet.get(t) ?? 0;
    if (c > 0) {
      kept++;
      baseSet.set(t, c - 1);
    }
  }
  const addedBlocks = propTexts.length - kept;
  const removedBlocks = baseTexts.length - kept;
  const changedBlocks = Math.min(baseTexts.length, propTexts.length) - Math.min(kept, Math.min(baseTexts.length, propTexts.length));
  const sign = proposedWords - baseWords >= 0 ? '+' : '';
  const text =
    baseDoc === null
      ? `New chapter text: ${proposedWords} words, ${proposedDoc.length} blocks`
      : `Replaces whole chapter: ${baseWords} → ${proposedWords} words (${sign}${proposedWords - baseWords}); +${addedBlocks} / −${removedBlocks} blocks`;
  return {
    baseWords,
    proposedWords,
    wordDelta: proposedWords - baseWords,
    changedBlocks: Math.max(0, changedBlocks),
    addedBlocks,
    removedBlocks,
    text,
  };
}

export function diffReplacementSummary(targetWords: number, proposedWords: number, blockCount: number): string {
  const sign = proposedWords - targetWords >= 0 ? '+' : '';
  return `Replaces ${blockCount} block${blockCount === 1 ? '' : 's'}: ${targetWords} → ${proposedWords} words (${sign}${proposedWords - targetWords})`;
}

/** Escape text for safe HTML/XHTML output (also strips XML 1.0-illegal control characters). */
export function escapeHtml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Allows relative URLs and safe absolute schemes only (no javascript:/data: etc. in exports). */
function sanitizeHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (scheme && !['http', 'https', 'mailto'].includes(scheme[1].toLowerCase())) return null;
  return trimmed;
}

/** Renders inline content to safe XHTML (no raw HTML injection). */
export function inlineToHtml(content: InlineContent[] | undefined): string {
  if (!content) return '';
  let out = '';
  for (const c of content) {
    if (c.type === 'link') {
      const label = escapeHtml(c.content.map((t) => t.text).join('')).replace(/\n/g, '<br/>');
      const safe = sanitizeHref(c.href);
      out += safe ? `<a href="${escapeHtml(safe)}">${label}</a>` : label;
      continue;
    }
    let t = escapeHtml(c.text).replace(/\n/g, '<br/>');
    const s = c.styles ?? {};
    if (s.code) t = `<code>${t}</code>`;
    if (s.bold) t = `<strong>${t}</strong>`;
    if (s.italic) t = `<em>${t}</em>`;
    if (s.strike) t = `<del>${t}</del>`;
    out += t;
  }
  return out;
}

/** Renders doc blocks to XHTML (used by EPUB export). */
export function docToXhtml(doc: Doc): string {
  const parts: string[] = [];
  let listTag: string | null = null;
  let listItems: string[] = [];
  const flushList = () => {
    if (!listTag) return;
    parts.push(`<${listTag}>${listItems.join('')}</${listTag}>`);
    listTag = null;
    listItems = [];
  };
  for (const b of doc) {
    const inner = inlineToHtml(b.content);
    if (b.type === 'bulletListItem' || b.type === 'numberedListItem' || b.type === 'checkListItem') {
      // Consecutive list items share a single <ul>/<ol> container (valid, semantically correct lists).
      const tag = b.type === 'numberedListItem' ? 'ol' : b.type === 'checkListItem' ? 'ul class="checklist"' : 'ul';
      if (listTag !== tag) {
        flushList();
        listTag = tag;
      }
      const content = b.type === 'checkListItem' ? `${b.props?.checked ? '☑' : '☐'} ${inner}` : inner;
      listItems.push(`<li>${content}</li>`);
    } else {
      flushList();
      switch (b.type) {
        case 'heading': {
          const level = Math.min(6, Math.max(2, Number(b.props?.level ?? 2)));
          parts.push(`<h${level}>${inner}</h${level}>`);
          break;
        }
        case 'quote':
          parts.push(`<blockquote><p>${inner}</p></blockquote>`);
          break;
        case 'codeBlock':
          parts.push(`<pre><code>${escapeHtml(inlineToPlain(b.content))}</code></pre>`);
          break;
        case 'divider':
          parts.push('<hr class="scene-break"/>');
          break;
        default:
          if (inner) parts.push(`<p>${inner}</p>`);
      }
    }
    if (b.children && b.children.length) {
      flushList();
      parts.push(docToXhtml(b.children));
    }
  }
  flushList();
  return parts.join('\n');
}
