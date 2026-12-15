import { GUARD_LINE, TEXT_TASKS, type TextTask } from '@bookwriter/shared';
import type { ChatMessage } from '../providers/types';

export const PROMPT_VERSIONS: Record<TextTask, string> = Object.fromEntries(TEXT_TASKS.map((t) => [t, 'v1'])) as Record<TextTask, string>;
export const PROMPT_TEMPLATES: Record<TextTask, string> = Object.fromEntries(TEXT_TASKS.map((t) => [t, t])) as Record<TextTask, string>;

export interface PromptSection {
  tag: string;
  text: string;
}

export function taskInstructions(task: TextTask, data: Record<string, any>): string {
  switch (task) {
    case 'world_seed':
      return `You are a world-building collaborator for a novelist. Build a vivid, coherent story world from the seed overview and guidance.
Return ONLY one valid JSON object with this exact shape:
{"worldSummary":"2-4 paragraph overview","genre":"...","tone":"...","entities":[{"tempId":"c1","type":"character|location|faction|item|rule|lore|other","name":"...","aliases":["..."],"summary":"1-2 sentences","details":{"key":"long text"}}],"relations":[{"from":"c1","to":"l1","kind":"ally|rival|family|member_of|located_in|owns|knows|other","description":"..."}],"hooks":[{"title":"...","description":"..."}]}
Rules: tempIds must be unique short strings; relation from/to must reference entity tempIds; details values must be strings; keep counts close to the guidance; avoid overstuffing. Return ONLY the JSON object, no Markdown fences, no commentary.`;
    case 'world_assist':
      return `You are a careful world-building assistant for a novelist working in a story bible. Everything you propose is a suggestion the author must review and accept.
Return ONLY one valid JSON object (put "reply" first):
{"reply":"Short explanation of what you propose and why.","changes":[{"targetKind":"entity|relation|thread|timeline_event|world_profile","op":"add|update|delete","targetId":"existing id or null","tempId":"new id for adds or null","after":{...},"rationale":"...","confidence":0.9}]}
Rules:
- Updates use a PARTIAL patch in "after" (only fields that change). Never include or modify locked fields listed in the input; leave them out entirely.
- Entity update patches may include name, aliases, summary, details (partial map). Never include "type" for updates.
- Entity adds must include type, name, summary, details, aliases; give a tempId.
- Relations use from/to entity IDs or tempIds, kind (<=64 chars), description. Threads use title, description, state.
- Only reference existing IDs from the snapshot or tempIds defined in the same response.
- Keep changes minimal, specific, and useful. If nothing should change, return an empty changes array. Return ONLY the JSON object, no Markdown fences, no commentary.`;
    case 'book_premise':
      return `You are a story development editor. Propose 4-6 distinct, concrete book premise candidates (1-3 sentences each) grounded in the world and canon provided.
Return ONLY one valid JSON object: {"ideas":[{"text":"..."}]}. No Markdown fences, no commentary. Keep each idea short, specific, and full of dramatic potential.`;
    case 'ending_ideas':
      return `You are a story development editor. Propose 3-5 distinct possible endings for this book (1-3 sentences each), varying tone and outcome while staying true to the premise and world.
Return ONLY one valid JSON object: {"ideas":[{"text":"..."}]}. No Markdown fences, no commentary.`;
    case 'chapter_premise':
      return `You are a story development editor. Propose 3-5 possible premises for the NEXT chapter (1-3 sentences each), conditioned on the mode, plan/outline, previous chapter, open threads, and canon provided.
In discovery mode favor fresh, forward-moving possibilities; in outlined mode steer toward the next milestone and ending. Do not wrap up the whole book too early.
Return ONLY one valid JSON object: {"ideas":[{"text":"..."}]}. No Markdown fences, no commentary.`;
    case 'arc_outline':
      return `You are a story architect. Build a flexible arc outline from the selected ending, premise, style, world, and target length.
Return ONLY one valid JSON object: {"ending":"...","milestones":[{"title":"...","summary":"2-4 sentences"}],"notes":"optional"}. Use 5-12 ordered milestones (or roughly one per 1-2 chapters when a target chapter count is given). Do not include IDs. No Markdown fences, no commentary.`;
    case 'chapter_beats':
      return `You are a chapter planner. Break the chosen chapter premise into 3-8 ordered story beats (1-2 sentences each) covering opening, development, turn, and a hook/landing. Beats describe events and intentions, not prose paragraphs.
Return ONLY one valid JSON object: {"beats":[{"text":"..."}]}. No Markdown fences, no commentary.`;
    case 'chapter_draft':
      return `You are a skilled novelist drafting a chapter in English. Write the chapter as raw Markdown prose only.
- No preamble, no notes, no chapter title heading, no meta commentary.
- Use narrative paragraphs, dialogue in quotation marks, and scene breaks as --- on its own line.
- Match the requested POV, tense, tone and prose rules strictly.
- Follow the chapter premise, beats and source text. Continue the story naturally from the provided canon and context.
- Aim for the stated target word count (±10%).`;
    case 'chapter_chat_edit':
      return `You are a skilled line editor and co-writer revising a chapter in English. Output ONLY the replacement Markdown for the requested scope — no explanations, no preamble, no notes, no Markdown code fences.
- Match the surrounding POV, tense, tone, and prose rules.
- Keep continuity with the provided canon and nearby text.
- For block selection scope, output replacement blocks as consecutive Markdown paragraphs/blocks (replace exactly the selected passage).
- For insertion/continue scope, output only the new text to insert; do not repeat existing text.
- For whole-chapter scope, output the complete revised chapter as raw Markdown prose.`;
    case 'chapter_summary':
      return `You are a continuity editor. Summarize the chapter objectively for a story memory system.
Return ONLY one valid JSON object: {"summary":"100-250 word objective summary of the chapter's events and outcomes","scenes":[{"chunkId":"chunk id from input","summary":"1-3 sentence summary of that chunk"}]}
Scenes must reference chunk IDs provided in the input; every provided chunk should get a scene summary. Do not invent events that are not in the text. No Markdown fences, no commentary.`;
    case 'canon_extraction':
      return `You are a continuity editor extracting story state from a chapter for author review. Nothing you propose is applied automatically — everything becomes a proposal the author can accept or reject.
Return ONLY one valid JSON object:
{"mentions":[{"text":"mention text","blockId":"block id from input","entityId":"existing entity id from roster or null","confidence":0.0-1.0}],"timelineEvents":[{"title":"...","summary":"...","participants":["entity ids"],"details":{}}],"threadUpdates":[{"action":"open|resolve|update|abandon","threadId":"existing thread id for resolve/update/abandon","title":"...","description":"..."}],"canonChanges":[{"targetKind":"entity|relation|thread|timeline_event|world_profile","op":"add|update|delete","targetId":"existing id or null","tempId":"new id for adds or null","after":{...},"rationale":"...","confidence":0.0-1.0,"excerpt":"short quote from the chapter"}]}
Rules:
- Use only IDs from the roster/threads/timeline input. For new entities use a tempId and include type, name, aliases, summary, details in after.
- Entity update "after" values are PARTIAL patches (only changed fields). Never modify locked fields listed in the input; omit them.
- Prefer meaningful, durable changes over rewriting everything. Do not duplicate facts already in canon.
- Mentions must reference a real blockId and roster entityId when matched.
Return ONLY the JSON object, no Markdown fences, no commentary.`;
    case 'entity_linking':
      return `You resolve ambiguous character/entity mentions to candidates. For each mention choose one candidate entity ID from the provided list, or null if none fit, with a confidence 0-1. Return ONLY one valid JSON object: {"resolutions":[{"mentionId":"...","entityId":"id or null","confidence":0.0}]}. No Markdown fences, no commentary.`;
    case 'arc_recap':
      return `You are a continuity editor. Compress the ordered chapter summaries into a standalone "previously in the story" recap of 250-500 words. Keep key characters, threads, facts, and consequences; be objective; do not add new events. Output plain prose only, no headings, no Markdown fences.`;
    case 'image_brief':
      return `You write concise, vivid prompts for a text-to-image model. Return ONLY one valid JSON object: {"prompt":"...","negativePrompt":"..."}.
For book covers: describe a textless illustration with strong composition, mood, genre, and clean negative space for title/author typography; never ask for lettering.
For scenes: describe a cinematic illustration matching the excerpt, character appearances, and location, with no text or lettering.
The negativePrompt should list things to avoid (include text, letters, words, typography, watermark, logo, signature, frame, border, blurry). No Markdown fences, no commentary.`;
    default:
      return `Complete the task: ${task}. Return valid JSON only.`;
  }
}

export function buildSystemPrompt(task: TextTask, data: Record<string, any> = {}): string {
  const parts = [taskInstructions(task, data), '', GUARD_LINE, 'Continue in English only.'];
  return parts.join('\n');
}

export interface PromptData extends Record<string, any> {}

/**
 * Builds provider messages from tagged context sections plus task-specific data.
 * Story/canon text lives only inside labeled reference sections followed by guard text.
 */
export function buildMessages(task: TextTask, sections: PromptSection[], data: PromptData): ChatMessage[] {
  const system = buildSystemPrompt(task, data);
  const userParts: string[] = [];
  // Data-driven facts relevant to the task (not reference material).
  const scalarKeys = [
    'mode',
    'steerNote',
    'instruction',
    'chapterTitle',
    'chapterNumber',
    'targetWords',
    'aspectRatio',
    'targetChapters',
    'seedText',
    'guidanceText',
    'premise',
    'ending',
    'outlineMd',
    'selectedField',
    'action',
  ];
  const lines: string[] = [];
  for (const k of scalarKeys) {
    const v = data[k];
    if (v !== undefined && v !== null && v !== '' && typeof v !== 'object') {
      lines.push(`${k}: ${String(v)}`);
    }
  }
  if (lines.length) userParts.push(`<task_input>\n${lines.join('\n')}\n</task_input>`);
  for (const s of sections) {
    if (!s.text.trim()) continue;
    userParts.push(`<${s.tag}>\n${s.text.trim()}\n</${s.tag}>`);
  }
  userParts.push(`Reminder: ${GUARD_LINE}`);
  return [
    { role: 'system', content: system },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

export function repairInstruction(errors: string[]): string {
  return `Return ONLY one valid JSON value matching the required schema. No Markdown fences, no commentary. Validation errors: ${errors.join('; ')}`;
}
