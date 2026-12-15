import { describe, expect, test } from 'bun:test';
import { unzipSync, strFromU8 } from 'fflate';
import {
  applyEditProposalDoc,
  applyEditProposalDoc as apply,
  allocateBudget,
  buildDefaultLayout,
  buildEpub,
  buildPdf,
  canonicalHash,
  chunkDoc,
  computeTargetWords,
  deriveDocFields,
  diffDocsSummary,
  diffStreamedItems,
  diffRecords,
  docFromText,
  docToMarkdown,
  docToPlainText,
  extractCompletedArrayItems,
  extractJsonValue,
  extractStringField,
  generatePlaceholderPng,
  lastTailByTokens,
  lockedPathsChanged,
  markdownToDoc,
  normalizeAliases,
  parseInlineMarkdown,
  pathTouchesLocked,
  pickEffectiveVersion,
  planDraftBudget,
  readImageHeader,
  renderCoverSvg,
  resolveEffectiveEntities,
  resolveOpenThreadsAt,
  resolveTimelineEventsAt,
  sha256Hex,
  stripLockedPaths,
  stripJsonFence,
  validateAndParseDoc,
  isRelationActiveAt,
  isThreadOpenAt,
  buildDeterministicCoverPrompt,
  enforceImageConstraints,
  decodePng,
  decodedPngToRgb,
  chunkText,
  docToXhtml,
  escapeHtml,
  inlineToHtml,
} from './index';
import { DocSchema, type Doc } from '@bookwriter/shared';

describe('hash', () => {
  test('sha256 known vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(canonicalHash({ b: 1, a: [2, 3] })).toBe(canonicalHash({ a: [2, 3], b: 1 }));
  });
});

describe('document pipeline', () => {
  test('markdown -> doc -> markdown roundtrip supports core constructs', () => {
    const md = [
      '## A Quiet Morning',
      '',
      'Mara woke with **steel** in her *heart* and `ice` in her veins.',
      '',
      '> The gate remembers every name.',
      '',
      '- First item',
      '- Second item with **bold**',
      '',
      '1. One',
      '2. Two',
      '',
      '---',
      '',
      'A final paragraph with a [link](https://example.com).',
    ].join('\n');
    const doc = markdownToDoc(md);
    const types = doc.map((b) => b.type);
    expect(types).toEqual([
      'heading',
      'paragraph',
      'quote',
      'bulletListItem',
      'bulletListItem',
      'numberedListItem',
      'numberedListItem',
      'divider',
      'paragraph',
    ]);
    const out = docToMarkdown(doc);
    const doc2 = markdownToDoc(out);
    expect(docToMarkdown(doc2)).toBe(out);
    expect(docToPlainText(doc)).toContain('Mara woke with steel in her heart and ice in her veins.');
    const derived = deriveDocFields(doc);
    expect(derived.wordCount).toBeGreaterThan(20);
    expect(derived.contentHash).toBe(sha256Hex(derived.markdown));
    expect(derived.contentHash).toBe(deriveDocFields(doc2).contentHash);
  });

  test('inline markdown parser handles nested emphasis and escapes', () => {
    const content = parseInlineMarkdown('A **bold *and italic*** word \\*literal\\*');
    const texts = content.map((c) => (c.type === 'text' ? c.text : ''));
    expect(texts.join('')).toContain('bold and italic');
    expect(texts.join('')).toContain('*literal*');
    const doc = [...docFromText('One')];
    expect(doc).toHaveLength(1);
  });

  test('unknown markdown constructs become paragraphs preserving text', () => {
    const doc = markdownToDoc('| a | b |\n| - | - |');
    expect(doc.every((b) => b.type === 'paragraph')).toBe(true);
    expect(docToPlainText(doc)).toContain('| a | b |');
  });

  test('validate doc rejects duplicate ids', () => {
    const doc = [
      { id: 'x', type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'a' }] },
      { id: 'x', type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'b' }] },
    ];
    expect(() => validateAndParseDoc(doc)).toThrow();
  });

  test('applyEditProposal supports full draft, replace selection, insert and rewrite', () => {
    const base: Doc = [
      { id: 'b1', type: 'paragraph', content: [{ type: 'text', text: 'One' }] },
      { id: 'b2', type: 'paragraph', content: [{ type: 'text', text: 'Two' }] },
      { id: 'b3', type: 'paragraph', content: [{ type: 'text', text: 'Three' }] },
    ];
    const repl: Doc = [{ id: 'r1', type: 'paragraph', content: [{ type: 'text', text: 'TWO' }] }];
    const r1 = applyEditProposalDoc(base, 'replace_selection', { scope: 'blocks', blockIds: ['b2'] }, repl);
    expect(r1.map((b) => b.id)).toEqual(['b1', 'r1', 'b3']);
    const r2 = applyEditProposalDoc(base, 'insert_blocks', { scope: 'insert', afterBlockId: 'b1' }, [{ id: 'i1', type: 'paragraph', content: [] }]);
    expect(r2.map((b) => b.id)).toEqual(['b1', 'i1', 'b2', 'b3']);
    const r3 = applyEditProposalDoc(base, 'insert_blocks', { scope: 'insert', position: 'start' }, [{ id: 'i0', type: 'paragraph', content: [] }]);
    expect(r3[0].id).toBe('i0');
    const r4 = applyEditProposalDoc(base, 'rewrite_chapter', { scope: 'whole_chapter' }, repl);
    expect(r4.map((b) => b.id)).toEqual(['r1']);
    expect(() => applyEditProposalDoc(base, 'replace_selection', { scope: 'blocks', blockIds: ['b1', 'b3'] }, repl)).toThrow(/contiguous/);
    expect(() => applyEditProposalDoc(base, 'replace_selection', { scope: 'blocks', blockIds: ['zzz'] }, repl)).toThrow();
    // base doc not mutated
    expect(base.map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    const summary = diffDocsSummary(base, r4);
    expect(summary.proposedWords).toBe(1);
    expect(summary.baseWords).toBe(3);
    expect(summary.wordDelta).toBe(-2);
  });
});

describe('json stream parser', () => {
  test('extracts completed array items progressively across arbitrary chunk splits', () => {
    const json = JSON.stringify({
      reply: 'Here is a new hero',
      ideas: [{ text: 'Idea one' }, { text: 'Idea two â€” with unicode "quotes"' }],
      nested: { list: [1, 2, 3] },
    });
    let raw = '';
    let counts: Record<string, number> = {};
    const emitted: string[] = [];
    const step = (len: number) => {
      raw += json.slice(raw.length, raw.length + len);
      const res = diffStreamedItems(counts, raw, ['ideas']);
      counts = res.counts;
      for (const it of res.items) emitted.push((it.value as { text: string }).text);
    };
    for (let i = 0; i < 200; i++) step(3);
    step(50);
    expect(emitted).toEqual(['Idea one', 'Idea two â€” with unicode "quotes"']);
    expect(extractStringField(raw, 'reply')).toEqual({ value: 'Here is a new hero', complete: true, found: true });
  });

  test('partial string extraction handles escapes and incomplete values', () => {
    expect(extractStringField('{"reply":"Hello wor', 'reply').value).toBe('Hello wor');
    expect(extractStringField('{"reply":"line\\nnext","x":1}', 'reply')).toEqual({ value: 'line\nnext', complete: true, found: true });
    expect(extractStringField('{"other":1}', 'reply').found).toBe(false);
  });

  test('extractJsonValue strips fences and tolerates prose around JSON', () => {
    expect(stripJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJsonValue('Sure:\n```json\n{"a":[1,2]}\n```\nDone')).toEqual({ a: [1, 2] });
    expect(extractJsonValue('prefix {"a":{"b":"x}"}} suffix')).toEqual({ a: { b: 'x}' } });
    expect(extractCompletedArrayItems('{"beats":[{"text":"a"},{"text":"b"', ['beats'])).toHaveLength(1);
  });
});

describe('chunker', () => {
  test('respects headings, dividers, block count and oversized block splits', () => {
    const para = (id: string, words: number) => ({
      id,
      type: 'paragraph' as const,
      content: [{ type: 'text' as const, text: Array.from({ length: words }, () => 'word').join(' ') }],
    });
    const big = { id: 'big', type: 'paragraph' as const, content: [{ type: 'text' as const, text: (Array.from({ length: 900 }, (_, i) => `Sentence number ${i}.`).join(' ')) }] };
    const doc: Doc = [
      { id: 'h1', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Opening' }] },
      para('p1', 20),
      para('p2', 20),
      { id: 'hr', type: 'divider' },
      big,
      { id: 'empty', type: 'paragraph', content: [] },
      para('p3', 30),
    ];
    const chunks = chunkDoc(doc);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0].text.startsWith('Opening')).toBe(true);
    expect(chunks[0].blockIds).toContain('p1');
    // Divider forces boundary; oversized block split references big block multiple times.
    const bigChunks = chunks.filter((c) => c.blockIds.includes('big'));
    expect(bigChunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.tokenEstimate).toBe(Math.ceil(c.text.length / 4));
      expect(c.contentHash).toBe(sha256Hex(c.text));
      expect(c.tokenEstimate).toBeLessThanOrEqual(600);
    }
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i));
    expect(chunkDoc(doc).map((c) => c.contentHash)).toEqual(chunks.map((c) => c.contentHash));
  });
});

describe('context budget', () => {
  test('mandatory slots always included; later low-priority items dropped when over budget', () => {
    const res = allocateBudget(
      [
        { slot: 'retrieved', priority: 30, capTokens: 100, items: [{ id: 'r1', tokens: 60 }, { id: 'r2', tokens: 60 }] },
        { slot: 'system', priority: 100, mandatory: true, items: [{ id: 'sys', tokens: 150 }] },
        { slot: 'style', priority: 95, mandatory: true, items: [{ id: 'style', tokens: 80 }] },
        { slot: 'summaries', priority: 50, items: [{ id: 's1', tokens: 50 }, { id: 's2', tokens: 50 }] },
      ],
      300,
    );
    expect(res.slots.map((s) => s.slot).slice(0, 2)).toEqual(['system', 'style']);
    const bySlot = Object.fromEntries(res.slots.map((s) => [s.slot, s]));
    expect(bySlot.system.included).toBe(true);
    expect(bySlot.style.items).toHaveLength(1);
    expect(bySlot.summaries.items.map((i) => i.id)).toEqual(['s1']);
    expect(bySlot.summaries.dropped.map((i) => i.id)).toEqual(['s2']);
    expect(bySlot.retrieved.included).toBe(false);
    expect(res.totalTokens).toBe(280);
    expect(res.overBudget).toBe(false);
    const forced = allocateBudget(
      [{ slot: 'system', priority: 100, mandatory: true, items: [{ id: 'sys', tokens: 400 }] }],
      300,
    );
    expect(forced.overBudget).toBe(true);
    expect(forced.slots[0].included).toBe(true);
  });

  test('target word and draft budget planning clamps to output caps', () => {
    expect(computeTargetWords(null, null)).toBe(2500);
    expect(computeTargetWords(90000, 30)).toBe(3000);
    expect(computeTargetWords(1000, 10)).toBe(800);
    const plan = planDraftBudget({ bookTargetWords: 90000, bookTargetChapters: 30, modelContextWindow: 8192, modelMaxOutputTokens: 2048 });
    expect(plan.targetWords).toBe(3000);
    expect(plan.outputReserve).toBe(2048);
    expect(plan.effectiveTargetWords).toBe(Math.floor((2048 - 200) / 1.6));
    expect(plan.note).toContain('Target lowered');
    const ok = planDraftBudget({ bookTargetWords: 24000, bookTargetChapters: 10, modelContextWindow: 16384, modelMaxOutputTokens: 4096 });
    expect(ok.effectiveTargetWords).toBe(2400);
    expect(ok.usable).toBe(16384 - ok.outputReserve - 256);
    expect(ok.note).toBeNull();
  });
});

describe('as-of helpers', () => {
  const versions = [
    { id: 'v1', entityId: 'e1', versionNo: 1, effectivePos: 0, status: 'proposed' },
    { id: 'v2', entityId: 'e1', versionNo: 2, effectivePos: 0, status: 'canon' },
    { id: 'v3', entityId: 'e1', versionNo: 3, effectivePos: 3, status: 'canon' },
    { id: 'v4', entityId: 'e1', versionNo: 4, effectivePos: 4, status: 'deleted' },
    { id: 'v5', entityId: 'e2', versionNo: 1, effectivePos: 2, status: 'canon' },
  ];
  test('resolves effective canon versions at cutoffs', () => {
    expect(pickEffectiveVersion(versions, 0)?.id).toBe('v2');
    const at0 = resolveEffectiveEntities(versions, 0).map((v) => v.id);
    expect(at0).toEqual(['v2']);
    expect(resolveEffectiveEntities(versions, 2).map((v) => v.id).sort()).toEqual(['v2', 'v5']);
    expect(resolveEffectiveEntities(versions, 3).map((v) => v.id).sort()).toEqual(['v3', 'v5']);
    expect(resolveEffectiveEntities(versions, 4).map((v) => v.id)).toEqual(['v5']);
  });
  test('relations, threads and events as-of', () => {
    const rel = { id: 'r', canonStatus: 'canon', effectivePos: 1, removedPos: 3 };
    expect(isRelationActiveAt(rel, 0)).toBe(false);
    expect(isRelationActiveAt(rel, 1)).toBe(true);
    expect(isRelationActiveAt(rel, 2)).toBe(true);
    expect(isRelationActiveAt(rel, 3)).toBe(false);
    expect(isRelationActiveAt({ ...rel, canonStatus: 'proposed' }, 1)).toBe(false);
    const threads = [
      { id: 't1', canonStatus: 'canon', introducedPos: 1 },
      { id: 't2', canonStatus: 'canon', introducedPos: 1 },
      { id: 't3', canonStatus: 'proposed', introducedPos: 0 },
    ];
    const tv = [
      { id: 'a', threadId: 't1', versionNo: 1, effectivePos: 1, state: 'open' },
      { id: 'b', threadId: 't1', versionNo: 2, effectivePos: 3, state: 'resolved' },
      { id: 'c', threadId: 't2', versionNo: 1, effectivePos: 1, state: 'open' },
    ];
    expect(isThreadOpenAt(threads[0], tv, 2)).toBe(true);
    expect(isThreadOpenAt(threads[0], tv, 3)).toBe(false);
    expect(resolveOpenThreadsAt(threads, tv, 2).map((x) => x.thread.id).sort()).toEqual(['t1', 't2']);
    expect(resolveOpenThreadsAt(threads, tv, 3).map((x) => x.thread.id)).toEqual(['t2']);
    const events = [
      { id: 'e1', position: 1, deletedPos: null },
      { id: 'e2', position: 2, deletedPos: 4 },
      { id: 'e3', position: 5, deletedPos: null },
    ];
    expect(resolveTimelineEventsAt(events, 3).map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(resolveTimelineEventsAt(events, 4).map((e) => e.id)).toEqual(['e1']);
  });
});

describe('diff and locked fields', () => {
  test('diffRecords reports leaf changes; locked paths stripped and detected', () => {
    const before = { name: 'Mara', summary: 'Old', details: { appearance: 'Tall', goals: 'Escape' } };
    const after = { name: 'Mara', summary: 'New', details: { appearance: 'Short', goals: 'Escape' } };
    const diffs = diffRecords(before, after);
    expect(diffs.map((d) => d.path).sort()).toEqual(['details.appearance', 'summary']);
    const patch = { summary: 'New', details: { appearance: 'Short', goals: 'Rule the world' } };
    const stripped = stripLockedPaths(patch, ['details.appearance']);
    expect(stripped.stripped).toEqual(['details.appearance']);
    expect(stripped.patch as any).toEqual({ summary: 'New', details: { goals: 'Rule the world' } });
    expect(lockedPathsChanged(before, after, ['details.appearance'])).toEqual(['details.appearance']);
    expect(lockedPathsChanged(before, after, ['name'])).toEqual([]);
    expect(pathTouchesLocked('details.appearance.hair', ['details.appearance'])).toBe(true);
    expect(pathTouchesLocked('details.goals', ['details.appearance'])).toBe(false);
  });
  test('tail helper and alias normalization', () => {
    const long = 'A'.repeat(100) + ' End of chapter.';
    const tail = lastTailByTokens(long, 5);
    expect(tail.length).toBeLessThanOrEqual(22);
    expect(tail.endsWith('End of chapter.')).toBe(true);
    expect(normalizeAliases([' Mara ', 'mara', 'The Courier', ''])).toEqual(['Mara', 'The Courier']);
  });
});

describe('png, cover and PDF', () => {
  test('placeholder png encodes/decodes and header parser reads dims', () => {
    const png = generatePlaceholderPng('seed-1', 64, 96);
    const info = readImageHeader(png);
    expect(info).toMatchObject({ mime: 'image/png', ext: 'png', width: 64, height: 96 });
    const dec = decodePng(png);
    expect(dec.width).toBe(64);
    expect(dec.height).toBe(96);
    expect(dec.channels).toBe(3);
    const rgb = decodedPngToRgb(dec);
    expect(rgb.data.length).toBe(64 * 96 * 3);
  });

  test('cover SVG contains art, scrim and typography layers', () => {
    const layout = buildDefaultLayout({ preset: 'classic_serif', title: 'The Ashen Crown', subtitle: 'A novel of dust', author: 'K. Writer' });
    const svg = renderCoverSvg({ layout, artHref: 'data:image/png;base64,AAAA', width: 800, height: 1200 });
    expect(svg).toContain('<svg');
    expect(svg).toContain('data:image/png;base64,AAAA');
    expect(svg).toContain('The Ashen');
    expect(svg).toContain('Crown');
    expect(svg).toContain('K. Writer');
    expect(svg).toContain('scrim-grad');
    expect(svg).toContain('width="800"');
  });

  test('deterministic image prompts enforce negative constraints additively', () => {
    const brief = buildDeterministicCoverPrompt({ title: 'T', premise: 'A courier must open a gate.', genre: 'fantasy', artStyle: 'oil painting' });
    expect(brief.prompt.toLowerCase()).toContain('textless');
    expect(brief.negativePrompt).toContain('watermark');
    const enforced = enforceImageConstraints({ prompt: 'A castle', negativePrompt: 'ugly' }, 'cover');
    expect(enforced.prompt.toLowerCase()).toContain('negative space');
    expect(enforced.negativePrompt).toContain('ugly');
    expect(enforced.negativePrompt).toContain('signature');
  });

  test('EPUB zip has stored mimetype first, container, opf, nav, chapters, cover and images', () => {
    const art = generatePlaceholderPng('cover-art', 48, 72);
    const scene = generatePlaceholderPng('scene', 64, 40);
    const doc: Doc = [
      { id: 'b1', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Dawn' }] },
      { id: 'b2', type: 'paragraph', content: [{ type: 'text', text: 'The gate & the <b>wind</b>.' }] },
      { id: 'b3', type: 'divider' },
      { id: 'b4', type: 'paragraph', content: [{ type: 'text', text: 'Later.' }] },
    ];
    const epub = buildEpub({
      bookId: 'bk1',
      title: 'Test & Book',
      author: 'A. Author',
      chapters: [{ id: 'c1', title: 'Chapter One', doc, images: [{ id: 'img1', afterBlockId: 'b2', bytes: scene, mime: 'image/png', ext: 'png', alt: 'A gate' }] }],
      cover: { bytes: art, mime: 'image/png', ext: 'png' },
    });
    // mimetype must be first entry and stored (uncompressed) in the local file header.
    const view = new DataView(epub.buffer, epub.byteOffset, epub.byteLength);
    // first local header at 0: sig 4 bytes, version 2, flags 2, method 2 at offset 8
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(8, true)).toBe(0); // stored
    const nameLen = view.getUint16(26, true);
    const firstName = strFromU8(epub.subarray(30, 30 + nameLen));
    expect(firstName).toBe('mimetype');
    const files = unzipSync(epub);
    expect(strFromU8(files['mimetype'])).toBe('application/epub+zip');
    expect(files['META-INF/container.xml']).toBeDefined();
    const opf = strFromU8(files['OEBPS/content.opf']);
    expect(opf).toContain('<dc:title>Test &amp; Book</dc:title>');
    expect(opf).toContain('properties="cover-image"');
    expect(opf).toContain('properties="nav"');
    const ch1 = strFromU8(files['OEBPS/chapters/ch1.xhtml']);
    expect(ch1).toContain('The gate &amp; the &lt;b&gt;wind&lt;/b&gt;.');
    expect(ch1).not.toContain('<b>wind</b>');
    expect(ch1).toContain('scene-image');
    expect(ch1).toContain('../images/img1.png');
    expect(files['OEBPS/images/cover.png']).toBeDefined();
    expect(files['OEBPS/images/img1.png']).toBeDefined();
    const nav = strFromU8(files['OEBPS/nav.xhtml']);
    expect(nav).toContain('Chapter One');
    expect(files['OEBPS/cover.xhtml']).toBeDefined();
  });

  test('PDF export produces valid PDF structure with cover, chapters and scene image', () => {
    const art = generatePlaceholderPng('pdf-cover', 96, 144);
    const scene = generatePlaceholderPng('pdf-scene', 80, 50);
    const layout = buildDefaultLayout({ preset: 'classic_serif', title: 'The Long Road', subtitle: 'A tale', author: 'J. Doe' });
    const doc: Doc = [
      { id: 'p1', type: 'paragraph', content: [{ type: 'text', text: 'First paragraph with ' }, { type: 'text', text: 'bold', styles: { bold: true } }, { type: 'text', text: ' and a very long sentence that should be wrapped across multiple lines by the PDF layout engine. '.repeat(4) }] },
      { id: 'h', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'A Heading' }] },
      { id: 'b', type: 'paragraph', content: [{ type: 'text', text: 'After image.' }] },
      { id: 'd', type: 'divider' },
      { id: 'l', type: 'bulletListItem', content: [{ type: 'text', text: 'A bullet' }] },
      { id: 'q', type: 'quote', content: [{ type: 'text', text: 'A quote â€” with unicode â€œquotesâ€.' }] },
    ];
    const pdf = buildPdf({
      title: 'The Long Road',
      author: 'J. Doe',
      chapters: [{ title: 'The Beginning', doc, images: [{ id: 's1', afterBlockId: 'p1', bytes: scene, mime: 'image/png' }] }],
      cover: { bytes: art, mime: 'image/png', layout },
      pageSize: '6x9',
    });
    const head = strFromU8(pdf.subarray(0, 8));
    expect(head).toBe('%PDF-1.4');
    const text = strFromU8(pdf);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('/Type /Pages');
    expect(text).toContain('/Count ');
    expect(text).toContain('startxref');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Subtype /Image');
    // xref offset points at "xref"
    const startxref = Number(/startxref\s+(\d+)/.exec(text)![1]);
    expect(strFromU8(pdf.subarray(startxref, startxref + 4))).toBe('xref');
    // MediaBox 6x9 in points
    expect(text).toContain('/MediaBox [0 0 432 648]');
  });
});

describe('review regressions', () => {
  test('chunker keeps punctuation runs that start a segment or follow whitespace', () => {
    const leading = '...and then there was light. ' + 'word '.repeat(400);
    const parts = chunkText(leading, 450);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0].startsWith('...and then there was light.')).toBe(true);
    const mid = 'A first sentence. ' + 'alpha '.repeat(500) + '\n...Or was it? ' + 'beta '.repeat(100);
    expect(chunkText(mid, 450).join('\n')).toContain('...Or was it?');
  });

  test('as-of entity resolution ignores proposed versions when picking the canon version', () => {
    const versions = [
      { entityId: 'e1', id: 'v1', versionNo: 1, effectivePos: 2, status: 'canon' },
      { entityId: 'e1', id: 'v2', versionNo: 2, effectivePos: 4, status: 'proposed' },
    ];
    expect(resolveEffectiveEntities(versions, 3).map((v) => v.id)).toEqual(['v1']);
    expect(resolveEffectiveEntities(versions, 4).map((v) => v.id)).toEqual(['v1']);
  });

  test('stream parser ignores nested keys with the same name as a top-level key', () => {
    const raw = '{"changes":[{"after":{"reply":"WRONG"}}],"reply":"RIGHT"}';
    expect(extractStringField(raw, 'reply')).toMatchObject({ value: 'RIGHT', complete: true, found: true });
    const streamed = '{"changes":[{"after":{"reply":"WRONG"}}],"reply":"RIG';
    expect(extractStringField(streamed, 'reply')).toMatchObject({ value: 'RIG', complete: false, found: true });
    const items = extractCompletedArrayItems('{"meta":{"ideas":[{"text":"nested"}]},"ideas":[{"text":"top"}]}', ['ideas']);
    expect(items.map((i) => (i.value as any).text)).toEqual(['top']);
  });

  test('doc XHTML groups consecutive list items, sanitizes links and strips control chars', () => {
    const doc: Doc = [
      { id: 'a', type: 'bulletListItem', content: [{ type: 'text', text: 'one' }] },
      { id: 'b', type: 'bulletListItem', content: [{ type: 'text', text: 'two' }] },
      { id: 'c', type: 'paragraph', content: [{ type: 'link', href: 'javascript:alert(1)', content: [{ type: 'text', text: 'bad' }] }] },
    ];
    const html = docToXhtml(doc);
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('bad');
    expect(escapeHtml('a\u0001b\u0008c')).toBe('abc');
    expect(inlineToHtml([{ type: 'link', href: 'https://example.com/a b', content: [{ type: 'text', text: 'ok' }] }])).toContain('href="https://example.com/a b"');
  });

  test('DocSchema rejects duplicate ids inside nested children', () => {
    const res = DocSchema.safeParse([
      { id: 'p', type: 'paragraph', content: [], children: [{ id: 'p', type: 'paragraph', content: [] }] },
    ]);
    expect(res.success).toBe(false);
  });

  test('PNG gray+alpha composites over white and JPEG header scan skips 0xFF fill bytes', () => {
    const rgb = decodedPngToRgb({ width: 1, height: 1, channels: 2, data: new Uint8Array([0, 128]) });
    expect(Array.from(rgb.data)).toEqual([127, 127, 127]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x02, 0x00]);
    const info = readImageHeader(jpeg);
    expect(info.mime).toBe('image/jpeg');
    expect(info.height).toBe(256);
    expect(info.width).toBe(512);
  });
});

