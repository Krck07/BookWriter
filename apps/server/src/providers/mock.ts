import {
  AppError,
  type ImageBrief,
  type WorldDraft,
  type WorldAssistResult,
  type ArcOutlineInput,
  type CanonExtraction,
} from '@bookwriter/shared';
import {
  aspectDimensions,
  buildDeterministicCoverPrompt,
  buildDeterministicScenePrompt,
  encodePngRgb,
  generatePlaceholderArt,
  sha256Hex,
} from '@bookwriter/core';
import type {
  EmbeddingModelInfo,
  EmbeddingProvider,
  EmbeddingRequest,
  EmbeddingResult,
  ImageDiscovery,
  ImageProvider,
  ImageRequest,
  ImageResult,
  TextModelInfo,
  TextProvider,
  TextRequest,
  TextStreamEvent,
  Usage,
} from './types';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('cancelled', 'Generation cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AppError('cancelled', 'Generation cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function chunkString(text: string, size: number): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + size);
    if (end < text.length) {
      const nextSpace = text.lastIndexOf(' ', end);
      if (nextSpace > i + Math.floor(size * 0.4)) end = nextSpace + 1;
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

function asRecord(v: unknown): Record<string, any> {
  return v && typeof v === 'object' ? (v as Record<string, any>) : {};
}

// Deterministic mock fixtures for every task. Used by tests, E2E, and dev demo mode.
function buildWorldDraft(input: Record<string, any>): WorldDraft {
  const seed = String(input.seedText ?? '').trim();
  const guidance = asRecord(input.guidance);
  const genre = String(guidance.genre || (seed ? 'speculative fiction' : 'fantasy'));
  const tone = String(guidance.tone || 'atmospheric and tense');
  const seedLine = seed ? ` Rooted in the seed: "${seed.slice(0, 160)}".` : '';
  const worldSummary = `A fragile peace hangs over the Ashfall Reach, a realm built on the bones of an older empire. Its people survive between crumbling walls, old oaths, and rumours that the sealed gate beneath the citadel has begun to whisper again.${seedLine}\n\nPower is divided between the Lantern Order, keepers of the old laws, and the merchant houses that fund them. When a courier is entrusted with a key that should not exist, old alliances begin to crack and every faction wants to decide what the gate remembers.`;
  const entities = [
    {
      tempId: 'c1',
      type: 'character' as const,
      name: 'Mara Voss',
      aliases: ['The Grey Fox'],
      summary: 'A sharp-eyed courier who trusts roads more than people and carries a secret she cannot read.',
      details: {
        appearance: 'Weathered travelling coat, a scar across one eyebrow, quick hands.',
        personality: 'Guarded, dryly funny, fiercely loyal once trust is earned.',
        background: 'Raised among the caravan wards of the lower city.',
        goals: 'Deliver the sealed key before the Lantern Order finds her.',
        conflicts: 'Her brother serves the very order hunting her.',
        voice: 'Clipped, observant, rarely wastes a word.',
      },
    },
    {
      tempId: 'c2',
      type: 'character' as const,
      name: 'Ilyan Corr',
      aliases: ['The Archivist'],
      summary: 'A disgraced scholar who knows the history of the gate better than he admits.',
      details: {
        appearance: 'Ink-stained cuffs, round spectacles, hair that refuses order.',
        personality: 'Curious, anxious, quietly brave when it matters.',
        background: 'Expelled from the Lantern Order for reading forbidden ledgers.',
        goals: 'Prove what really happened when the gate was sealed.',
        voice: 'Precise and tangential; quotes half-remembered texts.',
      },
    },
    {
      tempId: 'l1',
      type: 'location' as const,
      name: 'Ashfall Citadel',
      aliases: ['The Grey Keep'],
      summary: 'A tiered fortress-city where the old gate sleeps beneath the market district.',
      details: {
        atmosphere: 'Smoke, wet stone, lantern light through mist.',
        features: 'Nine bridges, a sunken archive, and the sealed gate.',
        dangers: 'Collapsed tunnels and patrols that ask too many questions.',
      },
    },
    {
      tempId: 'f1',
      type: 'faction' as const,
      name: 'The Lantern Order',
      aliases: ['The Keepers'],
      summary: 'An ancient order devoted to keeping the gate sealed at any cost.',
      details: {
        goals: 'Preserve the seal and control who learns the truth.',
        beliefs: 'Memory is dangerous; silence is mercy.',
        resources: 'Old laws, spies in every guild, and the Citadel watch.',
        methods: 'Ledgers, leverage, and quiet disappearances.',
      },
    },
    {
      tempId: 'i1',
      type: 'item' as const,
      name: 'The Sealed Key',
      aliases: [],
      summary: 'A black iron key that grows warm near the gate.',
      details: {
        appearance: 'Palm-length, etched with rings of unknown script.',
        significance: 'It should not exist; the gate was sealed without one.',
        powers: 'Opens what the Order insists cannot be opened.',
      },
    },
    {
      tempId: 'r1',
      type: 'rule' as const,
      name: 'The Law of Silence',
      aliases: [],
      summary: 'Speaking the gate\'s true name within the citadel is punishable by exile.',
      details: {
        statement: 'No citizen may speak the gate\'s true name within the walls.',
        scope: 'Ashfall Citadel and its outer wards.',
        consequences: 'Exile, or a visit from the Order.',
      },
    },
  ];
  const charCount = typeof guidance.characterCount === 'number' ? guidance.characterCount : entities.filter((e) => e.type === 'character').length;
  const selected = entities.filter((e) => {
    if (charCount === 0 && e.type === 'character') return false;
    return true;
  });
  const ids = new Set(selected.map((e) => e.tempId));
  const relations = [
    { from: 'c1', to: 'l1', kind: 'located_in', description: 'Mara arrives in Ashfall Citadel with the key.' },
    { from: 'c2', to: 'f1', kind: 'rival', description: 'Ilyan was cast out by the Lantern Order.' },
    { from: 'c1', to: 'c2', kind: 'knows', description: 'They have crossed paths once before.' },
    { from: 'i1', to: 'c1', kind: 'owned_by', description: 'The key was entrusted to Mara.' },
  ].filter((r) => ids.has(r.from) && ids.has(r.to));
  return {
    worldSummary,
    genre,
    tone,
    entities: selected as any,
    relations,
    hooks: [
      { title: 'The key that should not exist', description: 'Mara must discover who forged the key and why.' },
      { title: 'The gate whispers', description: 'People near the gate begin repeating memories that are not theirs.' },
      { title: 'Ilyan\'s forbidden ledger', description: 'A missing ledger could prove the Order lied about the sealing.' },
    ],
  };
}

function buildWorldAssist(input: Record<string, any>): WorldAssistResult {
  const board = asRecord(input.board);
  const entities: any[] = Array.isArray(board.entities) ? board.entities : [];
  const threads: any[] = Array.isArray(board.threads) ? board.threads : [];
  const instruction = String(input.instruction ?? '').trim();
  const mode = input.mode === 'canon' ? 'canon' : 'draft';
  const action = input.action;
  const changes: WorldAssistResult['changes'] = [];

  const pickEntity = () => {
    if (input.entityId) {
      const found = entities.find((e) => e.id === input.entityId);
      if (found) return found;
    }
    return entities[0] ?? null;
  };

  if (action === 'regenerate') {
    const ent = pickEntity();
    if (!ent) {
      return { reply: 'There are no entities to regenerate yet.', changes: [] };
    }
    const locked: string[] = Array.isArray(ent.lockedFields) ? ent.lockedFields : [];
    const field = typeof input.field === 'string' && input.field ? input.field : null;
    const isLocked = (p: string) => locked.some((l) => p === l || p.startsWith(`${l}.`) || l.startsWith(`${p}.`));
    if (field) {
      if (isLocked(field)) {
        return { reply: `The field "${field}" is locked, so I left it untouched. Unlock it first if you want a new version.`, changes: [] };
      }
      const after: Record<string, unknown> = {};
      const value = `${String(fieldValue(ent, field) || ent.name)} — reimagined with sharper detail and a stronger tie to the story's central conflict.`;
      setNested(after, field, value);
      changes.push({ targetKind: 'entity', op: 'update', targetId: ent.id, after, rationale: `Regenerated ${field} for ${ent.name}.`, confidence: 0.9 });
      return { reply: `I drafted a fresh take on ${ent.name}'s ${field}. Review it below.`, changes };
    }
    const candidates = ['summary', 'details.appearance', 'details.goals', 'details.personality', 'details.background'];
    const chosen = candidates.find((f) => !isLocked(f) && fieldValue(ent, f) !== undefined && fieldValue(ent, f) !== '');
    if (!chosen) {
      return { reply: `${ent.name}'s fields are all locked or empty; unlock a field to regenerate it.`, changes: [] };
    }
    const after: Record<string, unknown> = {};
    const base = String(fieldValue(ent, chosen) || ent.name);
    setNested(
      after,
      chosen,
      chosen === 'summary'
        ? `${ent.name} is ${base.replace(/\.$/, '')}, now driven by a secret that could topple the Lantern Order.`
        : `${base} Now marked by a quiet determination that unsettles allies and enemies alike.`,
    );
    changes.push({ targetKind: 'entity', op: 'update', targetId: ent.id, after, rationale: `Regenerated ${chosen} for ${ent.name}.`, confidence: 0.88 });
    return { reply: `Here is a regenerated version of ${ent.name}. Locked fields were left alone.`, changes };
  }

  // General assist.
  const target = pickEntity();
  const lower = instruction.toLowerCase();
  const replyParts: string[] = [];
  if (lower.includes('add') && lower.includes('character')) {
    changes.push({
      targetKind: 'entity',
      op: 'add',
      tempId: 'new1',
      after: {
        type: 'character',
        name: 'Tamsin Vale',
        aliases: ['The Lamplighter'],
        summary: 'A lantern-maker who sees the gate in her dreams and keeps a careful list of everyone who asks about it.',
        details: {
          appearance: 'Cropped silver hair, soot-stained apron, a row of brass keys on her belt.',
          personality: 'Warm, watchful, impossible to hurry.',
          goals: 'Keep the gate closed long enough to learn who opened it before.',
        },
      },
      rationale: 'Added a new character connected to the gate mystery.',
      confidence: 0.9,
    });
    changes.push({
      targetKind: 'thread',
      op: 'add',
      tempId: 'thr1',
      after: { title: 'The Lamplighter\'s list', description: 'Tamsin Vale knows who has been asking about the gate.' },
      rationale: 'Gives the new character an immediate hook into the story.',
      confidence: 0.82,
    });
    replyParts.push('I added Tamsin Vale, a lantern-maker tied to the gate, plus a thread to pull her into the plot.');
  } else if (target) {
    const locked: string[] = Array.isArray(target.lockedFields) ? target.lockedFields : [];
    const lockedHit = (p: string) => locked.some((l) => p === l);
    if (!lockedHit('summary')) {
      const oldSummary = String(target.summary || '').replace(/\.\s*$/, '');
      const addition = instruction
        ? ` Their role grows clearer: ${instruction.slice(0, 120).replace(/\.$/, '')}.`
        : ' A hidden connection to the sealed gate reshapes how others see them.';
      changes.push({
        targetKind: 'entity',
        op: 'update',
        targetId: target.id,
        after: { summary: `${oldSummary || target.name}.${addition}`.replace('..', '.') },
        rationale: `Deepened ${target.name} to reflect the request.`,
        confidence: 0.87,
      });
      replyParts.push(`I proposes a richer summary for ${target.name}.`);
    } else {
      const detailKey = ['goals', 'personality', 'background', 'appearance'].find((k) => !lockedHit(`details.${k}`));
      if (detailKey) {
        changes.push({
          targetKind: 'entity',
          op: 'update',
          targetId: target.id,
          after: { details: { [detailKey]: `${String(target.details?.[detailKey] || target.name)} Now driven by the consequences of the sealed gate.` } },
          rationale: `${target.name}'s summary is locked, so I extended ${detailKey} instead.`,
          confidence: 0.84,
        });
        replyParts.push(`${target.name}'s summary is locked, so I extended their ${detailKey} instead.`);
      }
    }
    const existingThread = threads.find((t) => t.title === 'The cost of the key');
    if (!existingThread && threads.length < 4) {
      changes.push({
        targetKind: 'thread',
        op: 'add',
        tempId: 'thr-new',
        after: { title: 'The cost of the key', description: 'Every use of the sealed key takes a memory from someone nearby.' },
        rationale: 'Adds a rising cost to the central mystery.',
        confidence: 0.8,
      });
      replyParts.push('I also suggest a new thread about the price of using the key.');
    }
  } else {
    changes.push({
      targetKind: 'entity',
      op: 'add',
      tempId: 'new1',
      after: {
        type: 'character',
        name: 'Tamsin Vale',
        aliases: ['The Lamplighter'],
        summary: 'A lantern-maker who sees the gate in her dreams.',
        details: { appearance: 'Cropped silver hair, soot-stained apron.' },
      },
      rationale: 'Starts the cast with a character tied to the gate.',
      confidence: 0.9,
    });
    replyParts.push('The board was empty, so I added a first character: Tamsin Vale.');
  }
  if (instruction) replyParts.push(`Request noted: "${instruction.slice(0, 140)}".`);
  return {
    reply: `${mode === 'canon' ? 'For the canon world' : 'For the draft world'}: ${replyParts.join(' ')} Review each proposed change below — nothing is applied until you accept it.`,
    changes,
  };
}

function setNested(obj: Record<string, any>, path: string, value: unknown) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function fieldValue(ent: any, path: string): unknown {
  const parts = path.split('.');
  let cur: any = ent;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function buildIdeas(kind: string, input: Record<string, any>): { ideas: Array<{ text: string }> } {
  const genre = String(input.genre || 'speculative');
  const premise = String(input.premise || input.worldSummary || 'a fragile world on the edge of change').trim();
  const steer = String(input.steerNote || '').trim();
  const steerBit = steer ? ` (steered by: ${steer.slice(0, 80)})` : '';
  if (kind === 'book_premise') {
    return {
      ideas: [
        { text: `When a courier discovers the key she carries can wake a sealed gate, she must decide whether to deliver it to the order that hunts her or open a door her world buried.${steerBit}` },
        { text: `In a ${genre} city where memories can be taxed and traded, a disgraced archivist and a streetwise smuggler uncover a ledger that proves the founding peace was a lie.` },
        { text: `A reluctant heir returns to a fortress built on a forgotten battlefield and learns that the family oath binding the realm is also a prison.${steerBit}` },
        { text: `After a failed ritual leaves one citizen able to hear the thoughts of the dead, rival factions race to control the only witness to a crime that never happened.` },
      ],
    };
  }
  const outline = input.outlined ? String(input.outlineHint || 'the next arc milestone') : '';
  if (kind === 'ending_ideas') {
    return {
      ideas: [
        { text: `The gate opens, but not to an army — to the memory of the city's founding betrayal, forcing the survivors to choose what truth they can live with.` },
        { text: `The key is destroyed at the cost of the courier's last tie to her old life, and the order's silence is broken by the people it tried to protect.` },
        { text: `A bargain with the order trades the secret for peace, until the archivist reveals the bargain only postpones the reckoning by one generation.` },
        { text: `The sealed gate is revealed to be a door the founders built to trap something worse than war; closing it again requires the one thing nobody is willing to give.` },
      ],
    };
  }
  // chapter_premise
  const prev = String(input.previousSummary || '').trim();
  const prevBit = prev ? ` Continuing from: ${prev.slice(0, 90)}` : '';
  return {
    ideas: [
      { text: `A tense arrival forces the courier to hide the key in plain sight while an old contact offers help with strings attached.${prevBit}${steerBit}` },
      { text: `An unexpected ally reveals a fragment of the truth about the gate, but demands a dangerous favour in return.${outline ? ` Moves toward: ${outline.slice(0, 90)}.` : ''}${steerBit}` },
      { text: `A quiet night turns into a chase when the order's watchers close in, and a stranger's warning proves impossible to ignore.${steerBit}` },
      { text: `A public ceremony becomes the stage for a private betrayal as someone close to the heroes makes a choice that cannot be undone.${outline ? ` Advances the arc toward: ${outline.slice(0, 90)}.` : ''}${steerBit}` },
    ],
  };
}

function buildArcOutline(input: Record<string, any>): ArcOutlineInput {
  const ending = String(input.ending || 'The gate opens and the city must choose what truth to live with.');
  const target = typeof input.targetChapters === 'number' ? input.targetChapters : 12;
  const count = Math.max(4, Math.min(10, Math.round(target / 2) || 6));
  const titles = ['The Key and the Road', 'Ashfall', 'The Archivist', 'The Order Closes In', 'The Sealed Stair', 'What the Gate Remembers', 'The Price of Opening', 'The Choice'];
  const milestones = Array.from({ length: count }, (_, i) => ({
    title: titles[Math.min(i, titles.length - 1)] + (i >= titles.length ? ` ${i + 1}` : ''),
    summary: `The story escalates through beat ${i + 1}: alliances shift, a secret about the gate surfaces, and the heroes pay a cost that pushes them toward the ending.${i === count - 1 ? ` Final movement: ${ending.slice(0, 120)}` : ''}`,
  }));
  return {
    ending,
    milestones,
    notes: 'Milestones are flexible guideposts; adjust as the draft discovers better turns.',
  };
}

function buildBeats(input: Record<string, any>): { beats: Array<{ text: string }> } {
  const premise = String(input.premise || 'the next chapter').trim();
  const steer = String(input.steerNote || '').trim();
  const steerBit = steer ? ` Include: ${steer.slice(0, 100)}.` : '';
  return {
    beats: [
      { text: `Opening: establish the situation around "${premise.slice(0, 110)}" with a concrete sensory detail and a hint of trouble.${steerBit}` },
      { text: 'Development: the protagonist pursues a small goal and meets resistance that reveals how the balance of power has shifted.' },
      { text: 'Turn: a new piece of information or an unexpected visitor changes what the protagonist thought they wanted.' },
      { text: 'Complication: a choice forces a cost — an ally is alienated or a secret is exposed.' },
      { text: 'Hook: end on a decision or discovery that makes the next chapter impossible to resist.' },
    ],
  };
}

const NAMES = ['Mara', 'Ilyan', 'Tamsin', 'Corr', 'Vale', 'Ashfall'];
const SENSORY = [
  'Rain worried at the shutters like fingers looking for a way in.',
  'The lanterns along the lower street guttered, each one a small orange argument against the dark.',
  'Somewhere beneath the stones, the gate hummed a note too low for any living throat.',
  'The smell of wet iron and old smoke hung in the air, familiar as a scar.',
  'A shutter banged twice and went still, as if embarrassed to have been heard.',
  'Frost had gathered on the window latch, though the season was too warm for it.',
  'The floorboards remembered every footstep that had crossed them that night.',
];
const ACTIONS = [
  'Mara turned the key over in her palm, its iron warming against the calluses she had earned on too many roads.',
  'Ilyan pressed his spectacles up his nose and read the same line a third time, hoping it would become less impossible.',
  'She checked the door, then the window, then the narrow crack beneath the wardrobe where a draft moved like a whisper.',
  'He counted the steps to the door without meaning to, an old habit from years of leaving rooms before they became traps.',
  'Tamsin set down her hammer and studied the list nailed beside the forge, one name circled twice in red charcoal.',
  'They moved through the market as the stalls folded shut, keeping to the edges where the lantern light gave out.',
  'The message was short, unsigned, and folded with a precision that felt like a threat.',
];

function buildDraft(input: Record<string, any>): string {
  const title = String(input.title || 'Chapter');
  const premise = String(input.premise || 'the story continues').trim();
  const beats: Array<{ text: string }> = Array.isArray(input.beats) ? input.beats : [];
  const steer = String(input.steerNote || '').trim();
  const characters: string[] = Array.isArray(input.characterNames) && input.characterNames.length ? input.characterNames : ['Mara', 'Ilyan'];
  const targetWords = Math.max(250, Math.min(6000, Number(input.targetWords || 700)));
  const seedNum = Number.parseInt(sha256Hex(premise + title).slice(0, 8), 16);
  const pick = <T,>(arr: T[], offset: number) => arr[(seedNum + offset) % arr.length];
  const paragraphs: string[] = [];
  const hero = characters[0] || 'Mara';
  const ally = characters[1] || 'Ilyan';
  paragraphs.push(
    `${pick(SENSORY, 0)} ${hero} stood at the edge of the room with the message half-crushed in one hand. The chapter's trouble had a name now, and the name was "${premise.slice(0, 160).replace(/["\n]/g, '')}".`,
  );
  paragraphs.push(
    `${pick(ACTIONS, 1)} ${ally} had said it would be simple, and for a little while it had been. That was how ${hero} knew to be careful.`,
  );
  const beatTexts = beats.map((b) => b.text.replace(/\s+/g, ' ').trim());
  if (steer) {
    paragraphs.push(
      `There was one thing ${hero} could not stop thinking about: ${steer.slice(0, 180).replace(/\.$/, '')}. It sat in the back of every thought like a stone in a boot.`,
    );
  }
  const dialogueTemplates = [
    `"You know what this means," ${ally} said quietly. "If we are wrong about even one name on this page, we will not get another chance."`,
    `"I know," ${hero} said. "That is why we are going to be certain."`,
    `"Certain," ${ally} repeated, as though tasting the word. "I have not been certain of anything since the gate started singing."`,
    `"Then start with what we can prove." ${hero} slid the message across the table. "Start there."`,
    `"It will not be enough," said ${ally}. "But it is a beginning."`,
    `"A beginning is all I need," ${hero} said, and meant it.`,
  ];
  let wordCount = paragraphs.join(' ').split(/\s+/).length;
  let beatIdx = 0;
  let dialogIdx = 0;
  let fillerIdx = 0;
  while (wordCount < targetWords * 0.92) {
    if (beatIdx < beatTexts.length) {
      const beat = beatTexts[beatIdx++];
      const intro = beat.split(':')[0] && beat.includes(':') ? '' : '';
      const p = `${intro}${beat} ${pick(ACTIONS, beatIdx + 2)} ${pick(SENSORY, beatIdx + 3)} ${hero} let the moment settle before deciding what to do next.`;
      paragraphs.push(p);
      wordCount += p.split(/\s+/).length;
    } else if (dialogIdx < dialogueTemplates.length) {
      const p = dialogueTemplates[dialogIdx++];
      paragraphs.push(p);
      wordCount += p.split(/\s+/).length;
    } else {
      fillerIdx++;
      const p = `${pick(SENSORY, beatIdx + fillerIdx)} ${pick(ACTIONS, fillerIdx + 4)} The plan had more holes than cloth, but it was theirs, and the night was already turning toward morning. ${hero} counted to three, opened the door, and stepped through.`;
      paragraphs.push(p);
      wordCount += p.split(/\s+/).length;
    }
    if (fillerIdx > 0 && fillerIdx % 4 === 0 && wordCount < targetWords * 0.9) {
      paragraphs.push('---');
    }
  }
  // Ensure a scene break in longer drafts.
  if (!paragraphs.includes('---') && paragraphs.length > 4) {
    paragraphs.splice(Math.floor(paragraphs.length / 2), 0, '---');
  }
  return paragraphs.join('\n\n');
}

function buildChatEdit(input: Record<string, any>): string {
  const instruction = String(input.instruction || '').toLowerCase();
  const targetText = String(input.targetText || '').trim();
  const chapterTitle = String(input.chapterTitle || 'the chapter');
  const scope = String(input.scope || 'blocks');
  const synonyms: Array<[RegExp, string]> = [
    [/\bwalked\b/gi, 'strode'],
    [/\bsaid\b/gi, 'murmured'],
    [/\bdark\b/gi, 'shadowed'],
    [/\bold\b/gi, 'weathered'],
    [/\blooked\b/gi, 'gazed'],
    [/\bbig\b/gi, 'vast'],
    [/\bquiet\b/gi, 'hushed'],
    [/\bcold\b/gi, 'chill'],
    [/\bquickly\b/gi, 'without warning'],
  ];
  const rewrite = (text: string) => {
    let out = text;
    for (const [re, rep] of synonyms) out = out.replace(re, rep);
    return out;
  };
  if (scope === 'insert' || instruction.includes('continue')) {
    const endWord = targetText ? targetText.trim().split(/\s+/).slice(-1)[0]?.replace(/[^A-Za-z']/g, '') : '';
    return [
      `The door closed behind them with a sound like a held breath finally let go.${endWord ? ` ${endWord} did not look back.` : ''}`,
      `Outside, the street had changed. Lantern light pooled in the gutters, and somewhere beyond the rooftops a bell began to ring — slow, deliberate, counting something none of them could see. "We should hurry," someone whispered. Nobody argued.`,
    ].join('\n\n');
  }
  if (instruction.includes('shorten')) {
    if (!targetText) return 'They moved on in silence, and the night kept its counsel.';
    const sentences = targetText.match(/[^.!?]+[.!?]+/g) ?? [targetText];
    const keep = Math.max(1, Math.ceil(sentences.length * 0.55));
    return sentences.slice(0, keep).join(' ').trim();
  }
  if (instruction.includes('expand')) {
    const base = targetText || `The scene in ${chapterTitle} waits for detail.`;
    if (base.includes('\n\n') || base.length > 280) {
      return `${base}\n\nThe silence that followed was not empty. It was full of small sounds — a floorboard settling, rain ticking against glass, the distant clatter of a cart over cobbles. ${rewrite(base.split(/\n\n/)[0].slice(0, 120))} The moment stretched, and neither of them was willing to be the first to break it.`;
    }
    return `${base} The air had changed around them, carrying the smell of rain and old stone. A shadow moved at the edge of the lantern light, hesitated, and was gone. Neither of them spoke until the silence had settled again, heavier than before.`;
  }
  if (instruction.includes('dialogue')) {
    const base = targetText || `A conversation about ${chapterTitle}.`;
    return `${rewrite(base)}\n\n"You are sure about this?" one asked.\n\n"No," the other admitted. "But I am sure we cannot stay here."\n\nThey looked at each other, and the decision was made without another word.`;
  }
  // Rewrite / regenerate / default.
  if (!targetText) {
    return `The scene opened on ${chapterTitle.toLowerCase()}, where every small detail seemed to be waiting for something to happen. A floorboard creaked underfoot, and the room held its breath.`;
  }
  const paragraphs = targetText.split(/\n{2,}/);
  const rewritten = paragraphs.map((p) => {
    const r = rewrite(p);
    return r;
  });
  if (instruction.includes('regenerate')) {
    rewritten.push(
      `What happened next would be remembered differently by everyone who saw it. For now, it was only a door opening, and a face in the gap that did not belong there.`,
    );
  }
  return rewritten.join('\n\n');
}

function buildSummary(input: Record<string, any>): { summary: string; scenes: Array<{ chunkId: string; summary: string }> } {
  const chunks: Array<{ id: string; text: string }> = Array.isArray(input.chunks) ? input.chunks : [];
  const title = String(input.chapterTitle || 'The chapter');
  if (!chunks.length) {
    const summary = `In ${title}, the characters confront the consequences of the sealed gate and take a risky step toward the truth. Their choices deepen old tensions and set up the next complication.`;
    return { summary, scenes: [] };
  }
  const sent = (text: string, max = 160) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    const m = clean.match(/[^.!?]+[.!?]+/);
    const s = (m ? m[0] : clean).trim();
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
  };
  const scenes = chunks.slice(0, 8).map((c, i) => ({ chunkId: c.id, summary: `Part ${i + 1}: ${sent(c.text)}` }));
  const summaryParts = chunks.slice(0, 6).map((c) => sent(c.text, 140));
  let summary = `In ${title}, ${summaryParts.join(' ')}`;
  if (summary.length < 110) summary += ' The chapter closes on a fresh complication that pushes the story toward its next turn.';
  if (summary.length > 1300) summary = summary.slice(0, 1290) + '…';
  return { summary, scenes };
}

function buildExtraction(input: Record<string, any>): CanonExtraction {
  const roster: Array<{ id: string; name: string; aliases?: string[]; summary?: string; lockedFields?: string[]; type?: string }> = Array.isArray(input.roster)
    ? input.roster
    : [];
  const blocks: Array<{ id: string; text: string }> = Array.isArray(input.blocks) ? input.blocks : [];
  const openThreads: Array<{ id: string; title: string; description?: string }> = Array.isArray(input.openThreads) ? input.openThreads : [];
  const chapterOrder = Number(input.chapterOrder || 1);
  const chapterTitle = String(input.chapterTitle || `Chapter ${chapterOrder}`);
  const fullText = blocks.map((b) => b.text).join('\n\n');
  const mentions: CanonExtraction['mentions'] = [];
  for (const ent of roster) {
    const aliases = [ent.name, ...(ent.aliases ?? [])].filter(Boolean);
    let found: { blockId: string; text: string; alias: string } | null = null;
    for (const alias of aliases) {
      const re = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      for (const b of blocks) {
        const m = re.exec(b.text);
        if (m) {
          found = { blockId: b.id, text: b.text.slice(m.index, m.index + m[0].length), alias };
          break;
        }
      }
      if (found) break;
    }
    if (found) {
      const exactName = found.text.toLowerCase() === ent.name.toLowerCase();
      mentions.push({
        text: found.text,
        blockId: found.blockId,
        entityId: ent.id,
        confidence: exactName ? 0.93 : 0.68,
      });
    }
  }
  // Ensure at least one mention if roster and blocks exist (useful for demo/UI).
  if (!mentions.length && roster.length && blocks.length) {
    const firstText = blocks.map((b) => b.text).join(' ').trim();
    const word = firstText.split(/\s+/).find((w) => /^[A-Z][a-z]{2,}$/.test(w)) || roster[0].name;
    const block = blocks.find((b) => b.text.includes(word)) ?? blocks[0];
    mentions.push({ text: word, blockId: block.id, entityId: roster[0].id, confidence: 0.62 });
  }
  const participants = mentions.slice(0, 2).map((m) => m.entityId).filter(Boolean) as string[];
  const timelineEvents: CanonExtraction['timelineEvents'] = [
    {
      title: `${chapterTitle.replace(/^Chapter\s+\d+[:\s-]*/i, '') || 'A turning point'}: the gate stirs`.slice(0, 140),
      summary: `In chapter ${chapterOrder}, the characters act on what they learned in "${chapterTitle}" and the balance of power shifts.`,
      participants,
      details: {},
    },
  ];
  const threadUpdates: CanonExtraction['threadUpdates'] = [];
  if (openThreads.length) {
    const t = openThreads[0];
    threadUpdates.push({
      action: 'update',
      threadId: t.id,
      title: t.title,
      description: `${(t.description || '').trim()} Progress in chapter ${chapterOrder}: new evidence surfaces and the stakes rise.`.trim(),
    });
  }
  threadUpdates.push({
    action: 'open',
    title: `The aftermath of chapter ${chapterOrder}`,
    description: `Questions raised in "${chapterTitle}" demand an answer in the chapters ahead.`,
  });
  const canonChanges: CanonExtraction['canonChanges'] = [];
  if (roster.length) {
    const ent = roster[0];
    const locked = ent.lockedFields ?? [];
    const after: Record<string, unknown> = {};
    if (!locked.includes('summary')) {
      const base = (ent.summary || '').replace(/\.\s*$/, '');
      after.summary = `${base}${base ? '.' : ''} After chapter ${chapterOrder}, their path bends toward the secret of the sealed gate.`.trim();
    } else {
      const key = ['goals', 'arc_notes', 'background', 'personality'].find((k) => !locked.includes(`details.${k}`)) ?? 'notes';
      if (!locked.includes(`details.${key}`)) {
        after.details = { [key]: `Chapter ${chapterOrder} forces ${ent.name} to choose between safety and the truth.` };
      }
    }
    if (Object.keys(after).length) {
      canonChanges.push({
        targetKind: 'entity',
        op: 'update',
        targetId: ent.id,
        after,
        rationale: `${ent.name} changes as a result of chapter ${chapterOrder}.`,
        confidence: 0.88,
        excerpt: blocks[0]?.text.slice(0, 120) ?? '',
      });
    }
  }
  // Add a new lore entity discovered in the chapter.
  const vaultNames = ['The Hollow Vault', 'The Whispering Stair', 'The Sunken Archive', 'The Ember Door', 'The Lantern Well'];
  const newName = vaultNames[(chapterOrder - 1) % vaultNames.length];
  canonChanges.push({
    targetKind: 'entity',
    op: 'add',
    tempId: 'new:1',
    after: {
      type: 'lore',
      name: newName,
      aliases: [],
      summary: `A hidden place beneath Ashfall mentioned in chapter ${chapterOrder} ("${chapterTitle}").`,
      details: { facts: `Its entrance is tied to the sealed gate and appears only when the key is near.` },
    },
    rationale: `The chapter introduces ${newName}.`,
    confidence: 0.84,
    excerpt: blocks[0]?.text.slice(0, 120) ?? '',
  });
  if (roster.length) {
    canonChanges.push({
      targetKind: 'relation',
      op: 'add',
      tempId: 'rel:1',
      after: {
        from: roster[0].id,
        to: 'new:1',
        kind: 'knows',
        description: `${roster[0].name} learns of ${newName}.`,
      },
      rationale: 'Connects the new discovery to the main cast.',
      confidence: 0.8,
      excerpt: blocks[0]?.text.slice(0, 120) ?? '',
    });
  }
  return { mentions, timelineEvents, threadUpdates, canonChanges };
}

function buildTaskJson(task: string, input: Record<string, any>): unknown {
  switch (task) {
    case 'world_seed':
      return buildWorldDraft(input);
    case 'world_assist':
      return buildWorldAssist(input);
    case 'book_premise':
    case 'ending_ideas':
    case 'chapter_premise':
      return buildIdeas(task, input);
    case 'arc_outline':
      return buildArcOutline(input);
    case 'chapter_beats':
      return buildBeats(input);
    case 'chapter_summary':
      return buildSummary(input);
    case 'canon_extraction':
      return buildExtraction(input);
    case 'entity_linking': {
      const mentions: Array<{ id: string; candidates?: Array<{ id: string }> }> = Array.isArray(input.mentions) ? input.mentions : [];
      return {
        resolutions: mentions.map((m) => ({
          mentionId: m.id,
          entityId: m.candidates?.[0]?.id ?? null,
          confidence: m.candidates?.length ? 0.78 : 0.2,
        })),
      };
    }
    case 'image_brief': {
      if (input.kind === 'scene') {
        return buildDeterministicScenePrompt({
          excerpt: String(input.excerpt || ''),
          characters: Array.isArray(input.characters) ? input.characters : [],
          location: input.location ?? null,
          artStyle: input.artStyle ?? null,
          aspectRatio: input.aspectRatio,
        });
      }
      return buildDeterministicCoverPrompt({
        title: input.title,
        author: input.author,
        premise: input.premise,
        worldSummary: input.worldSummary,
        genre: input.genre,
        tone: input.tone,
        styleTone: input.styleTone,
        artStyle: input.artStyle,
      });
    }
    default:
      return { ok: true, task };
  }
}

function buildTaskProse(task: string, input: Record<string, any>): string {
  switch (task) {
    case 'chapter_draft':
      return buildDraft(input);
    case 'chapter_chat_edit':
      return buildChatEdit(input);
    case 'arc_recap': {
      const summaries: string[] = Array.isArray(input.summaries) ? input.summaries : [];
      const joined = summaries.map((s, i) => `Part ${i + 1}: ${s}`).join(' ');
      return `Previously, the story moved through ${summaries.length} chapter${summaries.length === 1 ? '' : 's'}. ${joined.slice(0, 1400)}`.trim();
    }
    default:
      return 'The story continues.';
  }
}

export class MockTextProvider implements TextProvider {
  readonly id = 'mock' as const;
  private delayMs: number;
  constructor(opts: { delayMs?: number } = {}) {
    this.delayMs = opts.delayMs ?? 8;
  }
  setDelay(ms: number) {
    this.delayMs = ms;
  }

  async listModels(_signal?: AbortSignal): Promise<TextModelInfo[]> {
    return [
      { id: 'mock-text', contextWindow: 16384, maxOutputTokens: 4096, capabilities: ['completion', 'json'] },
      { id: 'mock-text-repair-once', contextWindow: 16384, maxOutputTokens: 4096, capabilities: ['completion', 'json'] },
      { id: 'mock-text-invalid', contextWindow: 16384, maxOutputTokens: 4096, capabilities: ['completion', 'json'] },
      { id: 'mock-text-fail', contextWindow: 16384, maxOutputTokens: 4096, capabilities: ['completion'] },
    ];
  }

  async *generateText(req: TextRequest, signal: AbortSignal): AsyncIterable<TextStreamEvent> {
    const scenario = req.model.includes('fail')
      ? 'fail'
      : req.model.includes('rate-limit')
        ? 'rate_limit'
        : req.model.includes('always-invalid')
          ? 'invalid'
          : req.model.includes('repair-once')
            ? 'repair-once'
            : req.model.includes('empty')
              ? 'empty'
              : 'ok';
    const json = Boolean(req.params.jsonMode);
    const delay = this.delayMs > 0 ? this.delayMs : 0;
    if (scenario === 'fail') {
      await sleep(Math.min(delay, 10), signal);
      throw new AppError('provider_unreachable', 'Mock provider: simulated connection failure', { provider: 'mock', retryable: true });
    }
    if (scenario === 'rate_limit') {
      throw new AppError('rate_limited', 'Mock provider: rate limited (retry after 15s)', { provider: 'mock', retryable: false, details: { retryAfter: 15 } });
    }
    await sleep(Math.min(delay, 5), signal);
    if (scenario === 'empty') {
      yield { type: 'done' };
      return;
    }
    let output: string;
    if (scenario === 'invalid' || (scenario === 'repair-once' && !req.repair)) {
      if (json) output = '{"ideas": [{"text": "first idea"'; // truncated/malformed JSON
      else output = '';
      if (scenario === 'repair-once' && !req.repair) output = '{"ideas": [{"text": "unterminated';
    } else if (json) {
      const taskInput = req.taskInput ?? {};
      const value = buildTaskJson(req.task, taskInput);
      output = JSON.stringify(value);
    } else {
      output = buildTaskProse(req.task, req.taskInput ?? {});
    }
    const chunkSize = json ? 28 : 52;
    const chunks = chunkString(output, chunkSize);
    for (const c of chunks) {
      if (signal.aborted) throw new AppError('cancelled', 'Generation cancelled');
      await sleep(delay, signal);
      yield { type: 'text_delta', text: c };
    }
    const promptTokens = Math.ceil(req.messages.reduce((a, m) => a + m.content.length, 0) / 4);
    const completionTokens = Math.ceil(output.length / 4);
    yield {
      type: 'usage',
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costUsd: 0 },
    };
    yield { type: 'done' };
  }
}

/** Deterministic hash-based embedding vectors. Shared tokens produce similar directions. */
export function mockEmbedText(text: string, dim = 64): Float32Array {
  const vec = new Float32Array(dim);
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const add = (token: string, weight: number) => {
    const h = sha256Hex(token);
    // Add a few signed components per token for spread while keeping token sharing meaningful.
    for (let k = 0; k < 4; k++) {
      const idx = Number.parseInt(h.slice(k * 8, k * 8 + 8), 16) % dim;
      const sign = Number.parseInt(h.slice(32 + k * 2, 34 + k * 2), 16) % 2 === 0 ? 1 : -1;
      vec[idx] += sign * weight;
    }
    const index = Number.parseInt(h.slice(40, 48), 16) % dim;
    vec[index] += weight;
  };
  for (const t of tokens) {
    add(t, 1);
    if (t.length >= 4) {
      for (let i = 0; i < t.length - 2; i++) add(t.slice(i, i + 3), 0.35);
    }
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly id = 'mock' as const;
  async listEmbeddingModels(_signal?: AbortSignal): Promise<EmbeddingModelInfo[]> {
    return [{ id: 'mock-embed-64', dim: 64, contextWindow: 8192 }];
  }
  async embed(req: EmbeddingRequest, signal?: AbortSignal): Promise<EmbeddingResult> {
    if (signal?.aborted) throw new AppError('cancelled', 'Embedding cancelled');
    const dimMatch = /(\d+)$/.exec(req.model);
    const dim = req.model.includes('mock-embed') && dimMatch ? Math.max(8, Math.min(1024, Number(dimMatch[1]))) : 64;
    const vectors = req.inputs.map((t) => mockEmbedText(t, dim));
    return {
      vectors,
      dim,
      model: req.model,
      usage: { promptTokens: Math.ceil(req.inputs.join('').length / 4) },
    };
  }
}

export class MockImageProvider implements ImageProvider {
  readonly id = 'mock' as const;
  constructor(private opts: { delayMs?: number } = {}) {}
  async discover(_signal?: AbortSignal): Promise<ImageDiscovery> {
    return {
      models: [
        {
          id: 'mock-image',
          label: 'Mock Image (deterministic placeholder art)',
          aspectRatios: ['2:3', '3:2', '16:9', '1:1'],
          resolutions: ['1K'],
          supportsReferences: true,
          maxReferences: 4,
          priceHint: 'Free (mock)',
        },
      ],
    };
  }
  async generateImage(req: ImageRequest, opts: { signal?: AbortSignal; onProgress?: (p: any) => void }): Promise<ImageResult> {
    const { signal, onProgress } = opts;
    const delay = this.opts.delayMs ?? 10;
    const stages: Array<{ stage: string; fraction: number }> = [
      { stage: 'queued', fraction: 0.05 },
      { stage: 'generating', fraction: 0.25 },
      { stage: 'generating', fraction: 0.5 },
      { stage: 'generating', fraction: 0.75 },
      { stage: 'downloading', fraction: 0.95 },
    ];
    for (const s of stages) {
      if (signal?.aborted) throw new AppError('cancelled', 'Image generation cancelled');
      await sleep(Math.max(1, delay), signal);
      onProgress?.({ stage: s.stage, label: s.stage === 'generating' ? 'Painting the scene…' : s.stage, fraction: s.fraction, indeterminate: false });
    }
    const dims = req.kind === 'cover' ? { width: 384, height: 576 } : aspectDimensions(req.aspectRatio ?? '3:2', 'scene_insert');
    const scale = req.kind === 'cover' ? 1 : Math.min(1, 512 / Math.max(dims.width, dims.height));
    const w = Math.max(64, Math.round(dims.width * scale));
    const h = Math.max(64, Math.round(dims.height * scale));
    const art = generatePlaceholderArt(`${req.prompt}|${req.kind}|${req.seed ?? 0}`, w, h);
    const bytes = encodePngRgb(art);
    return {
      bytes,
      mime: 'image/png',
      width: w,
      height: h,
      usage: { costUsd: 0, provider: 'mock' },
    };
  }
}
