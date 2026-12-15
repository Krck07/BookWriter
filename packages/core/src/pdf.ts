import { zlibSync } from 'fflate';
import type { CoverLayout, Doc, DocBlock, InlineContent } from '@bookwriter/shared';
import { readImageHeader, decodePng, decodedPngToRgb } from './png';
import { COVER_FONT_KEYS } from '@bookwriter/shared';

export type PdfPageSize = '6x9' | '5.5x8.5' | 'a5';

export interface PdfSceneImage {
  id: string;
  afterBlockId: string;
  bytes: Uint8Array;
  mime: string;
}

export interface PdfChapter {
  title: string;
  doc: Doc;
  images?: PdfSceneImage[];
}

export interface PdfBookInput {
  title: string;
  author?: string | null;
  chapters: PdfChapter[];
  cover?: { bytes: Uint8Array; mime: string; layout?: CoverLayout | null } | null;
  pageSize?: PdfPageSize;
  modifiedAt?: Date;
}

const PAGE_SIZES: Record<PdfPageSize, { width: number; height: number }> = {
  '6x9': { width: 432, height: 648 },
  '5.5x8.5': { width: 396, height: 612 },
  a5: { width: 419.53, height: 595.28 },
};

const FONTS: Array<{ name: string; base: string }> = [
  { name: 'F1', base: 'Times-Roman' },
  { name: 'F2', base: 'Times-Bold' },
  { name: 'F3', base: 'Times-Italic' },
  { name: 'F4', base: 'Times-BoldItalic' },
  { name: 'F5', base: 'Courier' },
  { name: 'F6', base: 'Helvetica' },
  { name: 'F7', base: 'Helvetica-Bold' },
  { name: 'F8', base: 'Helvetica-Oblique' },
];

const WINANSI_EXTRA: Record<string, number> = {
  '\u20ac': 0x80,
  '\u201a': 0x82,
  '\u0192': 0x83,
  '\u201e': 0x84,
  '\u2026': 0x85,
  '\u2020': 0x86,
  '\u2021': 0x87,
  '\u02c6': 0x88,
  '\u2030': 0x89,
  '\u0160': 0x8a,
  '\u2039': 0x8b,
  '\u0152': 0x8c,
  '\u017d': 0x8e,
  '\u2018': 0x91,
  '\u2019': 0x92,
  '\u201c': 0x93,
  '\u201d': 0x94,
  '\u2022': 0x95,
  '\u2013': 0x96,
  '\u2014': 0x97,
  '\u02dc': 0x98,
  '\u2122': 0x99,
  '\u0161': 0x9a,
  '\u203a': 0x9b,
  '\u0153': 0x9c,
  '\u017e': 0x9e,
  '\u0178': 0x9f,
};

export function encodeWinAnsi(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    const code = ch.codePointAt(0)!;
    if (ch === '\n') {
      out.push(0x0a);
    } else if (code >= 32 && code <= 126) {
      out.push(code);
    } else if (WINANSI_EXTRA[ch] !== undefined) {
      out.push(WINANSI_EXTRA[ch]);
    } else if (code >= 160 && code <= 255) {
      out.push(code); // mostly matches WinAnsi for Latin-1 letters
    } else if (ch === '\t') {
      out.push(0x20);
    } else if (code < 32) {
      // skip control chars
    } else {
      out.push(0x3f); // '?'
    }
  }
  return new Uint8Array(out);
}

function hexString(text: string): string {
  const bytes = encodeWinAnsi(text);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `<${hex}>`;
}

function charWidthFactor(ch: string): number {
  if (ch === ' ') return 0.25;
  if ('iljtfr.,;:\'!|'.includes(ch)) return 0.27;
  if ('mwMW'.includes(ch)) return 0.8;
  if (ch >= 'A' && ch <= 'Z') return 0.64;
  if (ch >= '0' && ch <= '9') return 0.5;
  return 0.47;
}

export function measureText(text: string, fontSize: number): number {
  let w = 0;
  for (const ch of text) w += charWidthFactor(ch) * fontSize;
  return w;
}

interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

function fontName(run: Run, base: 'serif' | 'sans' = 'serif'): string {
  if (run.code) return 'F5';
  if (base === 'sans') {
    if (run.bold && run.italic) return 'F8';
    if (run.bold) return 'F7';
    if (run.italic) return 'F8';
    return 'F6';
  }
  if (run.bold && run.italic) return 'F4';
  if (run.bold) return 'F2';
  if (run.italic) return 'F3';
  return 'F1';
}

function inlineRuns(content: InlineContent[] | undefined, base: Omit<Run, 'text'> = {}): Run[] {
  const runs: Run[] = [];
  if (!content) return runs;
  for (const c of content) {
    if (c.type === 'link') {
      runs.push({ ...base, text: c.content.map((t) => t.text).join('') });
    } else {
      const s = c.styles ?? {};
      runs.push({
        text: c.text,
        bold: base.bold || Boolean(s.bold),
        italic: base.italic || Boolean(s.italic),
        code: base.code || Boolean(s.code),
      });
    }
  }
  return runs;
}

interface PositionedRun extends Run {
  font: string;
}

function wrapRuns(runs: Run[], maxWidth: number, fontSize: number, base: 'serif' | 'sans' = 'serif'): PositionedRun[][] {
  // Split runs into tokens of words/spaces/newlines with style.
  interface Tok {
    text: string;
    run: Run;
    newline?: boolean;
  }
  const tokens: Tok[] = [];
  for (const r of runs) {
    const parts = r.text.split(/(\n)/);
    for (const part of parts) {
      if (part === '\n') {
        tokens.push({ text: '', run: r, newline: true });
        continue;
      }
      const words = part.match(/\S+\s*/g) ?? [];
      for (const w of words) tokens.push({ text: w, run: r });
      if (words.length === 0 && part.length > 0) tokens.push({ text: part, run: r });
    }
  }
  const lines: PositionedRun[][] = [];
  let cur: PositionedRun[] = [];
  let curWidth = 0;
  const flush = () => {
    while (cur.length && cur[cur.length - 1].text.endsWith(' ') && cur[cur.length - 1].text.trim() === '') {
      cur.pop();
    }
    // trim trailing space on last run
    if (cur.length) cur[cur.length - 1] = { ...cur[cur.length - 1], text: cur[cur.length - 1].text.replace(/\s+$/, '') };
    lines.push(cur);
    cur = [];
    curWidth = 0;
  };
  const pushPiece = (text: string, run: Run) => {
    const font = fontName(run, base);
    const last = cur[cur.length - 1];
    if (last && last.font === font && last.bold === run.bold && last.italic === run.italic && last.code === run.code) {
      last.text += text;
    } else {
      cur.push({ text, font, bold: run.bold, italic: run.italic, code: run.code });
    }
  };
  for (const tok of tokens) {
    if (tok.newline) {
      flush();
      continue;
    }
    const raw = tok.text;
    const trailingSpace = /\s$/.test(raw);
    const word = trailingSpace ? raw.slice(0, -1) : raw;
    const wordW = measureText(word, fontSize);
    const spaceW = trailingSpace ? measureText(' ', fontSize) : 0;
    if (cur.length > 0 && curWidth + wordW > maxWidth) {
      flush();
      if (wordW > maxWidth) {
        // Break very long word by characters.
        let chunk = '';
        for (const ch of word) {
          if (measureText(chunk + ch, fontSize) > maxWidth && chunk) {
            pushPiece(chunk, tok.run);
            flush();
            chunk = ch;
          } else chunk += ch;
        }
        if (chunk) {
          pushPiece(chunk + (trailingSpace ? ' ' : ''), tok.run);
          curWidth += measureText(chunk, fontSize) + spaceW;
        }
        continue;
      }
    }
    pushPiece(raw, tok.run);
    curWidth += wordW + spaceW;
  }
  if (cur.length > 0) flush();
  return lines;
}

interface PdfImageResource {
  name: string;
  width: number;
  height: number;
  filter: string;
  data: Uint8Array;
}

function prepareImage(bytes: Uint8Array, mimeHint?: string): Omit<PdfImageResource, 'name'> | null {
  const info = readImageHeader(bytes);
  const mime = info.mime !== 'application/octet-stream' ? info.mime : mimeHint ?? '';
  if (mime === 'image/png') {
    try {
      const png = decodePng(bytes);
      const rgb = decodedPngToRgb(png);
      return {
        width: rgb.width,
        height: rgb.height,
        filter: 'FlateDecode',
        data: zlibSync(rgb.data, { level: 6 }),
      };
    } catch {
      return null;
    }
  }
  if (mime === 'image/jpeg' && info.width && info.height) {
    return { width: info.width, height: info.height, filter: 'DCTDecode', data: bytes };
  }
  return null;
}

interface PageState {
  ops: string[];
  images: Set<string>;
  width: number;
  height: number;
  isCover?: boolean;
}

class PdfLayout {
  pages: PageState[] = [];
  images: PdfImageResource[] = [];
  private imageMap = new Map<string, PdfImageResource>();
  width: number;
  height: number;
  marginX: number;
  marginTop: number;
  marginBottom: number;
  contentWidth: number;
  headerText = '';

  constructor(pageSize: PdfPageSize) {
    const dims = PAGE_SIZES[pageSize] ?? PAGE_SIZES['6x9'];
    this.width = dims.width;
    this.height = dims.height;
    this.marginX = 52;
    this.marginTop = 58;
    this.marginBottom = 54;
    this.contentWidth = this.width - this.marginX * 2;
  }

  addImage(bytes: Uint8Array, mime?: string): PdfImageResource | null {
    const prepared = prepareImage(bytes, mime);
    if (!prepared) return null;
    const key = `${prepared.width}x${prepared.height}:${prepared.filter}:${prepared.data.length}`;
    const existing = this.imageMap.get(key);
    if (existing) return existing;
    const res: PdfImageResource = { ...prepared, name: `Im${this.images.length + 1}` };
    this.images.push(res);
    this.imageMap.set(key, res);
    return res;
  }

  newPage(isCover = false): PageState {
    const p: PageState = { ops: [], images: new Set(), width: this.width, height: this.height, isCover };
    this.pages.push(p);
    return p;
  }

  drawImage(page: PageState, img: PdfImageResource, x: number, yTop: number, w: number, h: number): void {
    // Convert top-based y to PDF bottom-left coordinates.
    const y = this.height - yTop - h;
    page.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${img.name} Do Q`);
    page.images.add(img.name);
  }

  drawTextRuns(
    page: PageState,
    runs: PositionedRun[],
    x: number,
    yTop: number,
    fontSize: number,
    opts: { color?: string; align?: 'left' | 'center' | 'right'; width?: number; onPage?: boolean } = {},
  ): void {
    const totalW = runs.reduce((a, r) => a + measureText(r.text, fontSize), 0);
    let curX = x;
    if (opts.align === 'center' && opts.width !== undefined) curX = x + (opts.width - totalW) / 2;
    else if (opts.align === 'right' && opts.width !== undefined) curX = x + (opts.width - totalW);
    const y = this.height - yTop - fontSize * 0.82;
    const color = opts.color ?? '0.1 0.1 0.1';
    let chunk = '';
    for (const r of runs) {
      const w = measureText(r.text, fontSize);
      chunk += `BT ${color} rg /${r.font} ${fontSize.toFixed(2)} Tf 1 0 0 1 ${curX.toFixed(2)} ${y.toFixed(2)} Tm ${hexString(r.text)} Tj ET\n`;
      curX += w;
    }
    page.ops.push(chunk);
  }

  drawText(
    page: PageState,
    text: string,
    x: number,
    yTop: number,
    fontSize: number,
    font = 'F1',
    opts: { color?: string; align?: 'left' | 'center' | 'right'; width?: number } = {},
  ): void {
    this.drawTextRuns(page, [{ text, font }], x, yTop, fontSize, opts);
  }

  /** Wraps and draws text; returns the y after the last line. */
  flowRuns(
    page: PageState,
    runs: Run[],
    x: number,
    yTop: number,
    maxWidth: number,
    fontSize: number,
    leading: number,
    opts: { color?: string; align?: 'left' | 'center' | 'right'; base?: 'serif' | 'sans' } = {},
  ): number {
    const lines = wrapRuns(runs, maxWidth, fontSize, opts.base);
    let y = yTop;
    for (const line of lines) {
      this.drawTextRuns(page, line, x, y, fontSize, {
        color: opts.color,
        align: opts.align,
        width: maxWidth,
      });
      y += leading;
    }
    return y;
  }
}

function blockRuns(block: DocBlock): Run[] {
  return inlineRuns(block.content);
}

export function buildPdf(input: PdfBookInput): Uint8Array {
  const L = new PdfLayout(input.pageSize ?? '6x9');
  L.headerText = input.title || 'Untitled Book';
  const W = L.width;
  const H = L.height;
  const left = L.marginX;
  const contentW = L.contentWidth;
  const bottomLimit = H - L.marginBottom;

  // ---------- Cover page ----------
  if (input.cover) {
    const img = L.addImage(input.cover.bytes, input.cover.mime);
    const page = L.newPage(true);
    page.ops.push(`q 0.07 0.06 0.05 rg 0 0 ${W} ${H} re f Q`);
    if (img) {
      const scale = Math.min(W / img.width, H / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      const x = (W - w) / 2;
      const yTop = (H - h) / 2;
      L.drawImage(page, img, x, yTop, w, h);
      const layout = input.cover.layout;
      if (layout) {
        const layers: Array<{ layer: CoverLayout['title']; fontKey: string }> = [
          { layer: layout.title, fontKey: layout.fonts.title },
          { layer: layout.subtitle, fontKey: layout.fonts.subtitle },
          { layer: layout.author, fontKey: layout.fonts.author },
        ];
        for (const { layer, fontKey } of layers) {
          const text = (layer.text ?? '').trim();
          if (!text) continue;
          const meta = COVER_FONT_KEYS[layer.font || fontKey] ?? COVER_FONT_KEYS.lora_regular;
          const isSans = meta.family === 'Inter';
          const run: Run = {
            text,
            bold: meta.weight >= 700,
            italic: meta.style === 'italic',
          };
          const fontSize = Math.max(6, layer.size * w);
          const maxW = layer.maxWidth * w;
          const lines = wrapRuns([run], maxW, fontSize, isSans ? 'sans' : 'serif');
          const lineH = fontSize * (layer.lineHeight ?? 1.1);
          const anchorX = x + layer.x * w;
          const startY = yTop + layer.y * h;
          const align = layer.align ?? 'center';
          let y = startY;
          for (const line of lines) {
            if (layer.shadow) {
              L.drawTextRuns(page, line, anchorX + fontSize * 0.05, y + fontSize * 0.06, fontSize, {
                color: '0 0 0',
                align,
                width: align === 'center' ? 0 : 0,
              });
            }
            if (align === 'center') {
              const lw = line.reduce((a, r) => a + measureText(r.text, fontSize), 0);
              L.drawTextRuns(page, line, anchorX - lw / 2, y, fontSize, { color: pdfColor(layer.color) });
            } else if (align === 'right') {
              const lw = line.reduce((a, r) => a + measureText(r.text, fontSize), 0);
              L.drawTextRuns(page, line, anchorX - lw, y, fontSize, { color: pdfColor(layer.color) });
            } else {
              L.drawTextRuns(page, line, anchorX, y, fontSize, { color: pdfColor(layer.color) });
            }
            y += lineH;
          }
        }
      } else {
        L.drawText(page, input.title, left, 48, 22, 'F2', { color: '1 1 1', align: 'center', width: contentW });
        if (input.author) L.drawText(page, input.author, left, H - 78, 12, 'F3', { color: '1 1 1', align: 'center', width: contentW });
      }
    } else {
      L.drawText(page, input.title, left, H / 3, 22, 'F2', { color: '1 1 1', align: 'center', width: contentW });
      if (input.author) L.drawText(page, input.author, left, (H * 2) / 3, 12, 'F1', { color: '1 1 1', align: 'center', width: contentW });
    }
  }

  // ---------- Chapters ----------
  const warnings: string[] = [];
  let bodyPageIndex = 0;
  input.chapters.forEach((chapter, chIdx) => {
    let page = L.newPage();
    let y = L.marginTop + 14;
    bodyPageIndex++;
    const ensure = (needed: number) => {
      if (y + needed > bottomLimit) {
        page = L.newPage();
        bodyPageIndex++;
        y = L.marginTop + 14;
      }
    };

    // Chapter opening.
    const kicker = `CHAPTER ${chIdx + 1}`;
    L.drawText(page, kicker, left, y, 8, 'F6', { color: '0.45 0.45 0.45', align: 'center', width: contentW });
    y += 18;
    const titleRuns: Run[] = [{ text: chapter.title || `Chapter ${chIdx + 1}`, bold: true }];
    y = L.flowRuns(page, titleRuns, left, y, contentW, 21, 27, { align: 'center' });
    y += 8;
    page.ops.push(`0.65 0.62 0.55 RG 0.75 w ${(W / 2 - 26).toFixed(1)} ${(H - y).toFixed(1)} m ${(W / 2 + 26).toFixed(1)} ${(H - y).toFixed(1)} l S`);
    y += 24;

    const imagesByAnchor = new Map<string, PdfSceneImage[]>();
    for (const img of chapter.images ?? []) {
      const arr = imagesByAnchor.get(img.afterBlockId) ?? [];
      arr.push(img);
      imagesByAnchor.set(img.afterBlockId, arr);
    }
    const renderedImageIds = new Set<string>();
    const drawSceneImage = (img: PdfSceneImage) => {
      if (renderedImageIds.has(img.id)) return;
      renderedImageIds.add(img.id);
      const res = L.addImage(img.bytes, img.mime);
      if (!res) {
        warnings.push(`Skipped unsupported image ${img.id}`);
        return;
      }
      const maxW = contentW * 0.82;
      const maxH = 230;
      const scale = Math.min(maxW / res.width, maxH / res.height);
      const w = res.width * scale;
      const h = res.height * scale;
      ensure(h + 14);
      const x = left + (contentW - w) / 2;
      L.drawImage(page, res, x, y, w, h);
      y += h + 14;
    };

    let listCounter = 0;
    let prevType = '';
    for (const block of chapter.doc) {
      if (block.type !== 'numberedListItem') listCounter = 0;
      const leading = 15.5;
      const fontSize = 11;
      if (block.type === 'divider') {
        ensure(30);
        y += 6;
        L.drawText(page, '* * *', left, y, 11, 'F1', { color: '0.45 0.45 0.45', align: 'center', width: contentW });
        y += 22;
      } else if (block.type === 'heading') {
        const level = Math.min(6, Math.max(1, Number(block.props?.level ?? 2)));
        const size = level <= 1 ? 16 : level === 2 ? 14 : 12.5;
        ensure(size * 2 + 20);
        if (prevType) y += 8;
        const runs = blockRuns(block).map((r) => ({ ...r, bold: true }));
        y = L.flowRuns(page, runs, left, y, contentW, size, size * 1.3);
        y += 8;
      } else if (block.type === 'quote') {
        const runs = blockRuns(block).map((r) => ({ ...r, italic: true }));
        const lines = wrapRuns(runs, contentW - 28, fontSize);
        for (const line of lines) {
          ensure(leading);
          L.drawTextRuns(page, line, left + 22, y, fontSize, { color: '0.25 0.25 0.25' });
          y += leading;
        }
        y += 6;
      } else if (block.type === 'codeBlock') {
        const runs: Run[] = [{ text: block.content ? block.content.map((c) => (c.type === 'text' ? c.text : c.content.map((t) => t.text).join(''))).join('') : '', code: true }];
        const lines = wrapRuns(runs, contentW - 14, 9);
        for (const line of lines) {
          ensure(12.5);
          L.drawTextRuns(page, line, left + 10, y, 9, { color: '0.15 0.15 0.15' });
          y += 12.5;
        }
        y += 6;
      } else if (block.type === 'bulletListItem' || block.type === 'numberedListItem' || block.type === 'checkListItem') {
        let prefix = '\u2022 ';
        if (block.type === 'numberedListItem') {
          listCounter++;
          prefix = `${listCounter}. `;
        } else if (block.type === 'checkListItem') {
          prefix = block.props?.checked ? '[x] ' : '[ ] ';
        }
        const runs = blockRuns(block);
        const indent = measureText(prefix, fontSize) + 4;
        const lines = wrapRuns(runs, contentW - indent, fontSize);
        if (lines.length === 0) lines.push([]);
        ensure(leading * lines.length);
        L.drawText(page, prefix.trimEnd(), left + 2, y, fontSize, 'F1');
        let first = true;
        for (const line of lines) {
          if (!first) ensure(leading);
          L.drawTextRuns(page, line, left + indent, y, fontSize);
          y += leading;
          first = false;
        }
        y += 2;
      } else {
        const runs = blockRuns(block);
        if (runs.length === 0 || runs.every((r) => !r.text.trim())) {
          y += leading * 0.6;
        } else {
          const lines = wrapRuns(runs, contentW, fontSize);
          for (const line of lines) {
            ensure(leading);
            L.drawTextRuns(page, line, left, y, fontSize);
            y += leading;
          }
          y += 6;
        }
      }
      const imgs = imagesByAnchor.get(block.id);
      if (imgs) for (const img of imgs) drawSceneImage(img);
      prevType = block.type;
    }
    // Orphans at end.
    for (const img of chapter.images ?? []) {
      if (!renderedImageIds.has(img.id)) drawSceneImage(img);
    }
  });

  // Running headers + footers for body pages.
  const bodyPages = L.pages.filter((p) => !p.isCover);
  bodyPages.forEach((page, idx) => {
    const headerY = 30;
    L.drawText(page, L.headerText, left, headerY, 8, 'F6', { color: '0.5 0.5 0.5' });
    if (idx > 0) {
      L.drawText(page, String(idx + 1), left, H - 34, 9, 'F6', { color: '0.4 0.4 0.4', align: 'center', width: contentW });
    }
  });

  if (L.pages.length === 0) L.newPage();

  // ---------- Assemble PDF objects ----------
  const objects: Array<{ id: number; body: string | Uint8Array }> = [];
  const addObject = (body: string | Uint8Array): number => {
    const id = objects.length + 3; // 1 catalog, 2 pages reserved
    objects.push({ id, body });
    return id;
  };
  // Fonts F1..F8 => ids 3..10
  FONTS.forEach((f, i) => {
    addObject(`<< /Type /Font /Subtype /Type1 /BaseFont /${f.base} /Encoding /WinAnsiEncoding >>`);
  });
  const fontIds: Record<string, number> = {};
  FONTS.forEach((f, i) => {
    fontIds[f.name] = 3 + i;
  });
  const imageIds: Record<string, number> = {};
  for (const img of L.images) {
    const header = `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${img.filter} /Length ${img.data.length} >>\nstream\n`;
    const footer = `\nendstream`;
    const body = concat([ascii(header), img.data, ascii(footer)]);
    imageIds[img.name] = addObject(body);
  }
  const pageObjIds: number[] = [];
  for (const page of L.pages) {
    const content = page.ops.join('\n');
    const contentBytes = ascii(content);
    const comp = zlibSync(contentBytes, { level: 6 });
    const contentId = addObject(
      concat([ascii(`<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`), comp, ascii('\nendstream')]),
    );
    const fontRes = FONTS.map((f) => `/${f.name} ${fontIds[f.name]} 0 R`).join(' ');
    const xobjRes = [...page.images].map((n) => `/${n} ${imageIds[n]} 0 R`).join(' ');
    const xobj = xobjRes ? `/XObject << ${xobjRes} >>` : '';
    const pageId = addObject(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /Font << ${fontRes} >> ${xobj} >> /Contents ${contentId} 0 R >>`,
    );
    pageObjIds.push(pageId);
  }
  const infoId = addObject(
    `<< /Title ${pdfLiteralString(input.title || 'Untitled Book')} /Author ${pdfLiteralString(input.author || '')} /Producer (BookWriter) /Creator (BookWriter) /CreationDate (D:${formatPdfDate(input.modifiedAt ?? new Date())}) >>`,
  );
  const catalogId = 1;
  const pagesId = 2;
  // Insert reserved objects at front.
  objects.unshift(
    { id: pagesId, body: `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>` },
    { id: catalogId, body: `<< /Type /Catalog /Pages ${pagesId} 0 R >>` },
  );

  // Sort by id (objects currently: catalog(1), pages(2), then added in id order 3..N).
  objects.sort((a, b) => a.id - b.id);

  const chunks: Uint8Array[] = [];
  let offset = 0;
  const push = (b: Uint8Array | string) => {
    const bytes = typeof b === 'string' ? ascii(b) : b;
    chunks.push(bytes);
    offset += bytes.length;
    return bytes.length;
  };
  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const offsets: number[] = new Array(objects.length + 1).fill(0);
  for (const obj of objects) {
    offsets[obj.id] = offset;
    push(`${obj.id} 0 obj\n`);
    push(obj.body);
    push('\nendobj\n');
  }
  const xrefStart = offset;
  push(`xref\n0 ${objects.length + 1}\n`);
  push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return concat(chunks);
}

export function pdfWarnings(_last?: string[]): string[] {
  return _last ?? [];
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function pdfLiteralString(text: string): string {
  // Use hex PDF string with UTF-16BE BOM for full Unicode metadata support.
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  }
  return `<${hex}>`;
}

function formatPdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function pdfColor(hex: string): string {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return '1 1 1';
  const n = Number.parseInt(m[1], 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)}`;
}
