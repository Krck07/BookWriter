import { IMAGE_NEGATIVE_BASE, type ImageBrief, type ImageKind } from '@bookwriter/shared';

export function enforceImageConstraints(brief: ImageBrief, kind: 'cover' | 'scene'): ImageBrief {
  let prompt = brief.prompt.trim();
  const lower = prompt.toLowerCase();
  if (kind === 'cover') {
    if (!lower.includes('textless') && !lower.includes('no text')) {
      prompt = `Textless book cover illustration. ${prompt}`;
    }
    if (!lower.includes('negative space')) {
      prompt = `${prompt} Compose with clean negative space in the upper third for title typography and near the bottom for the author name.`;
    }
    if (!lower.includes('no lettering') && !lower.includes('no text')) {
      prompt = `${prompt} No lettering, no lettering of any kind, no book title rendered in the art.`;
    }
  } else {
    if (!lower.includes('no text') && !lower.includes('textless')) {
      prompt = `Textless cinematic scene illustration. ${prompt}`;
    }
    if (!lower.includes('no lettering')) {
      prompt = `${prompt} No text, captions, speech bubbles, or lettering.`;
    }
  }
  const negParts = (brief.negativePrompt || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(negParts.map((s) => s.toLowerCase()));
  for (const base of IMAGE_NEGATIVE_BASE.split(',').map((s) => s.trim())) {
    if (!seen.has(base.toLowerCase())) {
      negParts.push(base);
      seen.add(base.toLowerCase());
    }
  }
  return { prompt, negativePrompt: negParts.join(', ') };
}

export function buildDeterministicCoverPrompt(input: {
  title?: string | null;
  author?: string | null;
  premise?: string | null;
  worldSummary?: string | null;
  genre?: string | null;
  tone?: string | null;
  styleTone?: string | null;
  artStyle?: string | null;
}): ImageBrief {
  const bits: string[] = [];
  bits.push('A striking, atmospheric book cover illustration in portrait 2:3 format.');
  if (input.genre) bits.push(`Genre: ${input.genre}.`);
  const tone = input.styleTone || input.tone;
  if (tone) bits.push(`Mood and tone: ${tone}.`);
  const summary = (input.premise || input.worldSummary || '').trim();
  if (summary) bits.push(`Story concept: ${summary.slice(0, 900)}`);
  if (input.artStyle?.trim()) bits.push(`Art style: ${input.artStyle.trim()}.`);
  bits.push('Rich lighting, strong focal composition, painterly detail, evocative color palette.');
  const brief = enforceImageConstraints({ prompt: bits.join(' '), negativePrompt: '' }, 'cover');
  return brief;
}

export function buildDeterministicScenePrompt(input: {
  excerpt?: string;
  characters?: Array<{ name: string; appearance?: string; summary?: string }>;
  location?: { name?: string; atmosphere?: string; features?: string; summary?: string } | null;
  artStyle?: string | null;
  aspectRatio?: string;
}): ImageBrief {
  const ratio = input.aspectRatio ?? '3:2';
  const bits: string[] = [`A cinematic ${ratio} scene illustration from a novel.`];
  const excerpt = (input.excerpt ?? '').trim();
  if (excerpt) bits.push(`Scene: ${excerpt.slice(0, 900)}`);
  const chars = (input.characters ?? []).filter((c) => c && c.name);
  if (chars.length) {
    const desc = chars
      .map((c) => `${c.name}${c.appearance ? ` (${c.appearance.slice(0, 240)})` : c.summary ? ` (${c.summary.slice(0, 160)})` : ''}`)
      .join('; ');
    bits.push(`Characters present, keep their appearance consistent: ${desc}.`);
  }
  if (input.location) {
    const l = input.location;
    const ld = [l.name, l.atmosphere, l.features, l.summary].filter(Boolean).join(', ');
    if (ld) bits.push(`Setting: ${ld.slice(0, 500)}.`);
  }
  if (input.artStyle?.trim()) bits.push(`Art style: ${input.artStyle.trim()}.`);
  bits.push('Dramatic natural lighting, detailed environment, consistent character design.');
  return enforceImageConstraints({ prompt: bits.join(' '), negativePrompt: '' }, 'scene');
}

export interface AspectDimensions {
  width: number;
  height: number;
}

export function aspectDimensions(aspect: string, kind: ImageKind = 'scene_insert'): AspectDimensions {
  if (kind === 'cover_art' || kind === 'cover_final') return { width: 832, height: 1248 };
  if (aspect === '16:9') return { width: 1280, height: 720 };
  if (aspect === '1:1') return { width: 1024, height: 1024 };
  if (aspect === '2:3') return { width: 832, height: 1248 };
  return { width: 1216, height: 832 };
}

/** Reasonable accessibility/export alt text derived from prompt. */
export function altTextFromPrompt(prompt: string): string {
  const clean = prompt
    .replace(/textless[^.]*\./gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Illustration';
  return clean.length > 140 ? `${clean.slice(0, 137).trimEnd()}...` : clean;
}
