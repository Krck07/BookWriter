import {
  COVER_FONT_KEYS,
  CoverLayoutSchema,
  type CoverLayout,
  type CoverPreset,
} from '@bookwriter/shared';

export interface CoverTextInput {
  preset: CoverPreset;
  title: string;
  subtitle?: string | null;
  author?: string | null;
}

export function buildDefaultLayout(input: CoverTextInput): CoverLayout {
  const { preset, title, subtitle, author } = input;
  let base: CoverLayout;
  if (preset === 'modern_minimal') {
    base = {
      fonts: { title: 'inter_bold', subtitle: 'inter_regular', author: 'inter_medium' },
      title: { text: title, size: 0.095, color: '#FFFFFF', x: 0.5, y: 0.12, maxWidth: 0.82, align: 'center', lineHeight: 1.08, shadow: false },
      subtitle: { text: subtitle ?? '', size: 0.036, color: '#E5E7EB', x: 0.5, y: 0.27, maxWidth: 0.72, align: 'center', lineHeight: 1.25, shadow: false },
      author: { text: author ?? '', size: 0.042, color: '#FFFFFF', x: 0.5, y: 0.9, maxWidth: 0.8, align: 'center', lineHeight: 1.2, shadow: false },
      scrim: { enabled: true, position: 'bottom', opacity: 0.45, color: '#000000' },
    };
  } else if (preset === 'epic_fantasy') {
    base = {
      fonts: { title: 'cinzel_bold', subtitle: 'lora_italic', author: 'cinzel_regular' },
      title: { text: title, size: 0.125, color: '#F7E7B0', x: 0.5, y: 0.12, maxWidth: 0.84, align: 'center', lineHeight: 1.05, shadow: true },
      subtitle: { text: subtitle ?? '', size: 0.044, color: '#F1D9A8', x: 0.5, y: 0.3, maxWidth: 0.72, align: 'center', lineHeight: 1.25, shadow: true },
      author: { text: author ?? '', size: 0.052, color: '#F7E7B0', x: 0.5, y: 0.89, maxWidth: 0.8, align: 'center', lineHeight: 1.2, shadow: true },
      scrim: { enabled: true, position: 'full', opacity: 0.24, color: '#0b0703' },
    };
  } else {
    base = {
      fonts: { title: 'cinzel_bold', subtitle: 'inter_medium', author: 'lora_regular' },
      title: { text: title, size: 0.115, color: '#F5E9D0', x: 0.5, y: 0.15, maxWidth: 0.82, align: 'center', lineHeight: 1.06, shadow: true },
      subtitle: { text: subtitle ?? '', size: 0.042, color: '#E8DCC4', x: 0.5, y: 0.3, maxWidth: 0.72, align: 'center', lineHeight: 1.25, shadow: true },
      author: { text: author ?? '', size: 0.052, color: '#F5E9D0', x: 0.5, y: 0.885, maxWidth: 0.8, align: 'center', lineHeight: 1.2, shadow: true },
      scrim: { enabled: true, position: 'top', opacity: 0.38, color: '#000000' },
    };
  }
  return CoverLayoutSchema.parse(base);
}

export function presetForGenreTone(genre?: string | null, tone?: string | null): CoverPreset {
  const g = `${genre ?? ''} ${tone ?? ''}`.toLowerCase();
  if (/fantasy|epic|myth|magic|adventure|sword/.test(g)) return 'epic_fantasy';
  if (/sci-fi|scifi|science|cyber|thriller|modern|contemporary|noir|mystery/.test(g)) return 'modern_minimal';
  return 'classic_serif';
}

export function syncLayoutTexts(layout: CoverLayout, input: { title?: string; subtitle?: string | null; author?: string | null }): CoverLayout {
  const clone = structuredClone(layout);
  if (input.title !== undefined) clone.title.text = input.title;
  if (input.subtitle !== undefined) clone.subtitle.text = input.subtitle ?? '';
  if (input.author !== undefined) clone.author.text = input.author ?? '';
  return clone;
}

function escXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapText(text: string, maxChars: number): string[] {
  const paragraphs = text.split(/\n+/);
  const lines: string[] = [];
  for (const p of paragraphs) {
    const words = p.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push('');
      continue;
    }
    let cur = '';
    for (const w of words) {
      if (!cur) cur = w;
      else if ((cur + ' ' + w).length <= maxChars) cur += ` ${w}`;
      else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines.length ? lines : [''];
}

function fontStack(key: string): { family: string; weight: number; style: string; stack: string } {
  const meta = COVER_FONT_KEYS[key] ?? COVER_FONT_KEYS.lora_regular;
  const fallback = meta.family === 'Inter' ? 'Arial, Helvetica, sans-serif' : "Georgia, 'Times New Roman', serif";
  return { ...meta, stack: `'${meta.family}', ${fallback}` };
}

function renderTextLayer(layer: CoverLayout['title'], fontKey: string, W: number, H: number, id: string): string {
  const text = (layer.text ?? '').trim();
  if (!text) return '';
  const font = fontStack(layer.font || fontKey);
  const fontSize = layer.size * W;
  const maxChars = Math.max(4, Math.floor((layer.maxWidth * W) / (fontSize * 0.54)));
  const lines = wrapText(text, maxChars);
  const lineHeight = fontSize * (layer.lineHeight ?? 1.1);
  const anchor = layer.align === 'left' ? 'start' : layer.align === 'right' ? 'end' : 'middle';
  const x = layer.x * W;
  const y = layer.y * H;
  const filter = layer.shadow ? ` filter="url(#${id}-shadow)"` : '';
  const weight = font.weight >= 700 ? '700' : font.weight >= 500 ? '600' : '400';
  const style = font.style === 'italic' ? 'italic' : 'normal';
  const tspans = lines
    .map((line, i) => `<tspan x="${x.toFixed(1)}" dy="${i === 0 ? 0 : lineHeight.toFixed(1)}">${escXml(line)}</tspan>`)
    .join('');
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" font-family="${escXml(font.stack)}" font-size="${fontSize.toFixed(1)}" font-weight="${weight}" font-style="${style}" fill="${escXml(layer.color)}"${filter}>${tspans}</text>`;
}

/**
 * Renders the final cover composition as a self-contained SVG (art embedded via href).
 * Typography is laid out deterministically from the layout JSON (fractions of canvas).
 */
export function renderCoverSvg(opts: {
  layout: CoverLayout;
  artHref: string;
  width?: number;
  height?: number;
}): string {
  const W = opts.width ?? 1600;
  const H = opts.height ?? 2400;
  const layout = CoverLayoutSchema.parse(opts.layout);
  const defs: string[] = [];
  for (const id of ['title', 'subtitle', 'author']) {
    defs.push(
      `<filter id="${id}-shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="${(W * 0.004).toFixed(1)}" stdDeviation="${(W * 0.006).toFixed(1)}" flood-color="#000000" flood-opacity="0.65"/></filter>`,
    );
  }
  let scrim = '';
  if (layout.scrim.enabled) {
    const op = layout.scrim.opacity;
    const color = layout.scrim.color;
    if (layout.scrim.position === 'top') {
      defs.push(
        `<linearGradient id="scrim-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${escXml(color)}" stop-opacity="${op}"/><stop offset="100%" stop-color="${escXml(color)}" stop-opacity="0"/></linearGradient>`,
      );
      scrim = `<rect x="0" y="0" width="${W}" height="${H * 0.46}" fill="url(#scrim-grad)"/>`;
    } else if (layout.scrim.position === 'bottom') {
      defs.push(
        `<linearGradient id="scrim-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${escXml(color)}" stop-opacity="0"/><stop offset="100%" stop-color="${escXml(color)}" stop-opacity="${op}"/></linearGradient>`,
      );
      scrim = `<rect x="0" y="${H * 0.5}" width="${W}" height="${H * 0.5}" fill="url(#scrim-grad)"/>`;
    } else {
      scrim = `<rect x="0" y="0" width="${W}" height="${H}" fill="${escXml(color)}" fill-opacity="${op}"/>`;
    }
  }
  const textLayers = [
    renderTextLayer(layout.title, layout.fonts.title, W, H, 'title'),
    renderTextLayer(layout.subtitle, layout.fonts.subtitle, W, H, 'subtitle'),
    renderTextLayer(layout.author, layout.fonts.author, W, H, 'author'),
  ]
    .filter(Boolean)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>${defs.join('')}</defs>
<rect x="0" y="0" width="${W}" height="${H}" fill="#14110f"/>
<image href="${escXml(opts.artHref)}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>
${scrim}
${textLayers}
</svg>`;
}
