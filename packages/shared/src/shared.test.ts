import { describe, expect, test } from 'bun:test';
import {
  CHANGE_SET_SCOPES,
  CoverLayoutSchema,
  DocSchema,
  ERROR_CODES,
  JOB_KINDS,
  JOB_LANES,
  SSE_EVENT_TYPES,
  StyleGuideSchema,
  TASK_DEFAULTS,
  TEXT_TASKS,
  WorldDraftSchema,
  AppError,
  isUuid,
  normalizeError,
  uuidv7,
  uuidv7Timestamp,
  EDIT_PROPOSAL_KINDS,
  ENTITY_TYPES,
  IMAGE_KINDS,
} from './index';

describe('shared ids', () => {
  test('uuidv7 is valid, timestamp-ordered and monotonic', () => {
    const base = Date.now();
    const ids = [uuidv7(base), uuidv7(base), uuidv7(base + 1), uuidv7(base + 1), uuidv7(base + 5)];
    for (const id of ids) {
      expect(isUuid(id)).toBe(true);
      expect(id[14]).toBe('7');
      expect(['8', '9', 'a', 'b']).toContain(id[19]);
    }
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
    expect(uuidv7Timestamp(ids[0])).toBe(base);
    expect(uuidv7Timestamp(ids[4])).toBe(base + 5);
  });
});

describe('shared schemas', () => {
  test('StyleGuide fills defaults and round-trips', () => {
    const g = StyleGuideSchema.parse({});
    expect(g.pov).toBe('third_limited');
    expect(g.tense).toBe('past');
    expect(g.prose_rules).toEqual([]);
    const parsed = StyleGuideSchema.parse({ pov: 'first', tense: 'present', prose_rules: ['No adverbs'], tone: 'lyrical' });
    expect(parsed.tone).toBe('lyrical');
    expect(StyleGuideSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  test('DocSchema validates unique block ids and rejects malformed docs', () => {
    const doc = [
      { id: 'b1', type: 'paragraph', content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world', styles: { bold: true } }] },
      { id: 'b2', type: 'divider' },
    ];
    expect(DocSchema.parse(doc)).toHaveLength(2);
    expect(DocSchema.safeParse([{ id: 'b1', type: 'paragraph' }, { id: 'b1', type: 'paragraph' }]).success).toBe(false);
    expect(DocSchema.safeParse([{ id: 'b1', type: 'unknownType' }]).success).toBe(false);
    expect(DocSchema.safeParse('not-an-array').success).toBe(false);
  });

  test('WorldDraftSchema rejects duplicate tempIds and unresolved relations', () => {
    const ok = {
      worldSummary: 'A dying empire',
      genre: 'fantasy',
      tone: 'grim',
      entities: [
        { tempId: 'c1', type: 'character', name: 'Mara', aliases: [], summary: 'A courier', details: {} },
        { tempId: 'l1', type: 'location', name: 'Ashfall', aliases: [], summary: 'A city', details: {} },
      ],
      relations: [{ from: 'c1', to: 'l1', kind: 'located_in', description: 'lives there' }],
      hooks: [{ title: 'The sealed gate', description: 'It is opening.' }],
    };
    expect(WorldDraftSchema.parse(ok).entities).toHaveLength(2);
    const dup = { ...ok, entities: [ok.entities[0], ok.entities[0]] };
    expect(WorldDraftSchema.safeParse(dup).success).toBe(false);
    const badRel = { ...ok, relations: [{ from: 'c1', to: 'nope', kind: 'knows', description: '' }] };
    expect(WorldDraftSchema.safeParse(badRel).success).toBe(false);
    expect(WorldDraftSchema.safeParse({ entities: 'nope' }).success).toBe(false);
  });

  test('CoverLayoutSchema accepts full layout and rejects bad values', () => {
    const layout = {
      fonts: { title: 'cinzel_bold', subtitle: 'inter_medium', author: 'lora_regular' },
      title: { text: 'Title', size: 0.12, color: '#fff', x: 0.5, y: 0.18, maxWidth: 0.8, align: 'center', lineHeight: 1.05, shadow: true },
      subtitle: { text: '', size: 0.045, color: '#eee', x: 0.5, y: 0.3, maxWidth: 0.7, align: 'center', lineHeight: 1.2 },
      author: { text: 'A', size: 0.055, color: '#fff', x: 0.5, y: 0.88, maxWidth: 0.8, align: 'center' },
      scrim: { enabled: true, position: 'top', opacity: 0.35, color: '#000' },
    };
    expect(CoverLayoutSchema.parse(layout).title.text).toBe('Title');
    expect(CoverLayoutSchema.safeParse({ ...layout, title: { ...layout.title, size: 4 } }).success).toBe(false);
    expect(CoverLayoutSchema.safeParse({ ...layout, title: { ...layout.title, align: 'justify' } }).success).toBe(false);
  });

  test('AppError normalizes to JSON with HTTP status and normalizes unknown errors', () => {
    const err = new AppError('conflict_stale', 'Base revision changed', { details: { base: 'r1' }, retryable: false });
    expect(err.httpStatus).toBe(409);
    expect(err.toJSON().code).toBe('conflict_stale');
    const norm = normalizeError(new Error('boom'));
    expect(norm.code).toBe('internal');
    expect(norm.message).toBe('boom');
  });

  test('enums are exhaustive with no duplicates', () => {
    const lists = [ERROR_CODES, JOB_KINDS, JOB_LANES, SSE_EVENT_TYPES, EDIT_PROPOSAL_KINDS, ENTITY_TYPES, IMAGE_KINDS, CHANGE_SET_SCOPES];
    for (const l of lists) expect(new Set(l).size).toBe(l.length);
    for (const t of TEXT_TASKS) {
      expect(TASK_DEFAULTS[t]).toBeDefined();
      expect(JOB_KINDS).toContain(t);
    }
    expect(SSE_EVENT_TYPES).toContain('run.completed');
    expect(SSE_EVENT_TYPES).toContain('run.failed');
    expect(SSE_EVENT_TYPES).toContain('run.cancelled');
  });
});
