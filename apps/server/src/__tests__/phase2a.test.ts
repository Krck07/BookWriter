import { describe, expect, test } from 'bun:test';
import { nowMs, isUuid as isUuidShared } from '@bookwriter/shared';
import { createTestEnv, configureMockProfiles, createCanonBook, waitForRun, sleep } from '../test-helpers';
import type { TestEnv } from '../test-helpers';

function docWith(paragraphs: string[]) {
  return paragraphs.map((text, i) => ({
    id: `blk_${i + 1}_${Math.random().toString(36).slice(2, 8)}`,
    type: 'paragraph',
    content: [{ type: 'text', text }],
  }));
}

describe('Phase 2A — book setup, planning modes, chapter planning', () => {
  test('book metadata, style guide, book premise generation/select/edit/regenerate/custom', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      configureMockProfiles(env.ctx, { withImages: false });
      const created = await env.api('POST', '/api/books', { title: 'Premise Book' });
      const bookId = created.body.book.id;
      const branchId = created.body.book.branches[0].id;
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const patched = await env.api('PATCH', `/api/books/${bookId}`, {
        title: 'Renamed Book',
        authorName: 'A. Author',
        styleGuide: { pov: 'first', tense: 'present', tone: 'wry', genre: 'mystery', prose_rules: ['Short sentences'] },
        artStyleText: 'ink and watercolor',
        targetWordCount: 60000,
        targetChapterCount: 20,
      });
      expect(patched.body.book.title).toBe('Renamed Book');
      expect(patched.body.book.styleGuide.pov).toBe('first');
      expect(patched.body.book.styleGuide.prose_rules).toEqual(['Short sentences']);
      expect(patched.body.book.styleGuide.penalty).toBeUndefined();
      expect(patched.body.book.targetWordCount).toBe(60000);
      expect((await env.api('PATCH', `/api/books/${bookId}`, { styleGuide: { pov: 'invalid' } })).status).toBe(400);
      // Premise generation requires committed world
      const before = await env.api('POST', `${base}/book-premise/generate`, {});
      expect(before.status).toBe(400);
      expect(before.body.error.code).toBe('validation_failed');
      // Seed + commit
      const seed = await env.api('POST', `${base}/world/seed`, { seedText: 'A city of clocks' });
      await waitForRun(env.ctx, seed.body.runId);
      expect((await env.api('POST', `${base}/world/commit`)).status).toBe(200);
      // Generate premise candidates
      const gen = await env.api('POST', `${base}/book-premise/generate`, { steerNote: 'focus on a heist' });
      expect(gen.status).toBe(202);
      const run = await waitForRun(env.ctx, gen.body.runId);
      expect(run.status).toBe('completed');
      const cands = (run.result as any).candidates;
      expect(cands.length).toBeGreaterThanOrEqual(4);
      const ideas = (await env.api('GET', `${base}/ideas?kind=book_premise`)).body.ideas;
      expect(ideas).toHaveLength(cands.length);
      expect(ideas.every((i: any) => i.status === 'candidate' && i.origin === 'ai')).toBe(true);
      // Select first then second (supersedes first)
      const sel1 = await env.api('POST', `${base}/ideas/${cands[0].id}/select`);
      expect(sel1.body.idea.status).toBe('selected');
      expect(sel1.body.book.premise).toBe(cands[0].text);
      const sel2 = await env.api('POST', `${base}/ideas/${cands[1].id}/select`);
      expect(sel2.body.book.premise).toBe(cands[1].text);
      const afterSelect = (await env.api('GET', `${base}/ideas?kind=book_premise`)).body.ideas;
      expect(afterSelect.find((i: any) => i.id === cands[0].id).status).toBe('superseded');
      expect(afterSelect.find((i: any) => i.id === cands[1].id).status).toBe('selected');
      // Inline edit updates book + selected idea text
      const edit = await env.api('PATCH', `/api/books/${bookId}`, { premise: 'An edited premise about a clockwork heist.' });
      expect(edit.body.book.premise).toBe('An edited premise about a clockwork heist.');
      expect(edit.body.book.premiseIdeaId).toBe(cands[1].id);
      const ideaEdited = (await env.api('GET', `${base}/ideas?kind=book_premise`)).body.ideas.find((i: any) => i.id === cands[1].id);
      expect(ideaEdited.text).toBe('An edited premise about a clockwork heist.');
      // Regenerate keeps selected, retires old candidates
      const gen2 = await env.api('POST', `${base}/book-premise/generate`, {});
      const run2 = await waitForRun(env.ctx, gen2.body.runId);
      expect((run2.result as any).candidates).toHaveLength(4);
      const afterRegen = (await env.api('GET', `${base}/ideas?kind=book_premise`)).body.ideas;
      expect(afterRegen.find((i: any) => i.id === cands[1].id).status).toBe('selected');
      expect(['rejected', 'superseded']).toContain(afterRegen.find((i: any) => i.id === cands[0].id).status);
      expect(afterRegen.find((i: any) => i.id === cands[2].id).status).toBe('rejected');
      // Custom premise on a fresh book creates user idea and selects it
      const b2 = (await env.api('POST', '/api/books', { title: 'Custom Premise' })).body.book;
      const b2Base = `/api/books/${b2.id}/branches/${b2.branches[0].id}`;
      const customPatch = await env.api('PATCH', `/api/books/${b2.id}`, { premise: 'A custom premise written by the author.' });
      expect(customPatch.body.book.premise).toBe('A custom premise written by the author.');
      const customIdeas = (await env.api('GET', `${b2Base}/ideas?kind=book_premise`)).body.ideas;
      expect(customIdeas).toHaveLength(1);
      expect(customIdeas[0]).toMatchObject({ status: 'selected', origin: 'user', text: 'A custom premise written by the author.' });
      expect(customIdeas[0].id).toBe(customPatch.body.book.premiseIdeaId);
    } finally {
      await env.close();
    }
  });

  test('planning modes: ending ideas, custom ending, arc outline generate/activate/edit, mode switching keeps data', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { planningMode: 'outlined', title: 'Outline Book' });
      // Book premise needed for planning context
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open a sealed gate.' });
      const gen = await env.api('POST', `${base}/outlines/generate`, { kind: 'ending' });
      expect(gen.status).toBe(202);
      const run = await waitForRun(env.ctx, gen.body.runId);
      expect(run.status).toBe('completed');
      expect((run.result as any).candidates.length).toBeGreaterThanOrEqual(3);
      const endings = (await env.api('GET', `${base}/outlines?kind=ending`)).body.outlines;
      expect(endings.length).toBeGreaterThanOrEqual(3);
      expect(endings.every((o: any) => o.status === 'candidate' && o.contentMd.length > 10)).toBe(true);
      // Activate first
      const act1 = await env.api('POST', `${base}/outlines/${endings[0].id}/activate`);
      expect(act1.body.outline.status).toBe('active');
      // Activate second supersedes first
      const act2 = await env.api('POST', `${base}/outlines/${endings[1].id}/activate`);
      expect(act2.body.outline.status).toBe('active');
      const endings2 = (await env.api('GET', `${base}/outlines?kind=ending`)).body.outlines;
      expect(endings2.find((o: any) => o.id === endings[0].id).status).toBe('superseded');
      // Custom ending activate
      const custom = await env.api('POST', `${base}/outlines`, { kind: 'ending', text: 'The gate opens and the courier walks through.', activate: true });
      expect(custom.status).toBe(201);
      expect(custom.body.outline.status).toBe('active');
      // Edit active ending
      const edited = await env.api('PATCH', `${base}/outlines/${custom.body.outline.id}`, { contentMd: 'A revised ending.' });
      expect(edited.body.outline.contentMd).toBe('A revised ending.');
      // Generate arc from active ending
      const arcGen = await env.api('POST', `${base}/outlines/generate`, { kind: 'arc', steerNote: 'lean into sacrifice' });
      const arcRun = await waitForRun(env.ctx, arcGen.body.runId);
      expect(arcRun.status).toBe('completed');
      const arcId = (arcRun.result as any).outlineId;
      expect(arcId).toBeTruthy();
      const arc = (await env.api('GET', `${base}/outlines?kind=arc`)).body.outlines.find((o: any) => o.id === arcId);
      expect(arc.status).toBe('candidate');
      expect(arc.contentJson.milestones.length).toBeGreaterThanOrEqual(4);
      expect(arc.contentJson.milestones.every((m: any) => isUuidShared(m.id))).toBe(true);
      expect(arc.contentMd).toContain('Milestones:');
      expect(arc.contentMd).toContain('Ending:');
      // Activate and edit arc
      expect((await env.api('POST', `${base}/outlines/${arcId}/activate`)).body.outline.status).toBe('active');
      const newContent = { ending: 'A revised ending.', milestones: [{ id: arc.contentJson.milestones[0].id, title: 'New First', summary: 'Updated first summary.' }, { title: 'Brand New', summary: 'Added milestone.' }], notes: 'edited' };
      const arcEdit = await env.api('PATCH', `${base}/outlines/${arcId}`, { content: newContent });
      expect(arcEdit.body.outline.contentJson.milestones).toHaveLength(2);
      expect(isUuidShared(arcEdit.body.outline.contentJson.milestones[1].id)).toBe(true);
      expect(arcEdit.body.outline.contentMd).toContain('1. New First');
      // 21 milestones rejected
      const tooMany = { ending: 'x', milestones: Array.from({ length: 21 }, (_, i) => ({ title: `T${i}`, summary: `S${i}` })) };
      expect((await env.api('PATCH', `${base}/outlines/${arcId}`, { content: tooMany })).status).toBe(400);
      // Switch to discovery: outlines kept, ending_ideas generation job fails validation
      await env.api('PATCH', `/api/books/${bookId}`, { planningMode: 'discovery' });
      expect((await env.api('GET', `${base}/outlines?kind=arc`)).body.outlines.length).toBeGreaterThanOrEqual(1);
      const outOfMode = await env.api('POST', `${base}/outlines/generate`, { kind: 'ending' });
      const outRun = await waitForRun(env.ctx, outOfMode.body.runId);
      expect(outRun.status).toBe('failed');
      expect((outRun.error as any).code).toBe('validation_failed');
      // Switch back outlined
      await env.api('PATCH', `/api/books/${bookId}`, { planningMode: 'outlined' });
      const activeArc = (await env.api('GET', `${base}/outlines?kind=arc`)).body.outlines.find((o: any) => o.status === 'active');
      expect(activeArc.id).toBe(arcId);
    } finally {
      await env.close();
    }
  });

  test('chapter premise ideas, chapter creation guards, beats generation/select/edit', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { title: 'Chapter Plan Book' });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open a sealed gate.' });
      // First chapter ideas (empty branch -> cutoff 0, parent null)
      const gen = await env.api('POST', `${base}/chapter-premise/generate`, { steerNote: 'start with a chase' });
      expect(gen.status).toBe(202);
      const run = await waitForRun(env.ctx, gen.body.runId);
      expect(run.status).toBe('completed');
      const cands = (run.result as any).candidates;
      expect(cands).toHaveLength(4);
      expect(run.contextManifest.cutoff).toBe(0);
      expect((run.contextManifest as any).slots.find((s: any) => s.slot === 'plan').items[0].snippet).toContain('discovery');
      // Select idea alone does not create chapter
      const sel = await env.api('POST', `${base}/ideas/${cands[0].id}/select`);
      expect(sel.body.idea.status).toBe('selected');
      expect((await env.api('GET', `${base}/chapters`)).body.chapters).toHaveLength(0);
      // Create chapter from selected idea
      const chCreate = await env.api('POST', `${base}/chapters`, { ideaId: cands[0].id });
      expect(chCreate.status).toBe(201);
      const ch1 = chCreate.body.chapter;
      expect(ch1.orderIndex).toBe(1);
      expect(ch1.premise).toBe(cands[0].text);
      expect(ch1.premiseIdeaId).toBe(cands[0].id);
      expect(ch1.status).toBe('planned');
      expect(ch1.beats).toEqual([]);
      // Generate ideas for chapter 2 (parent = head chapter 1, cutoff 1)
      const gen2 = await env.api('POST', `${base}/chapter-premise/generate`, {});
      const run2 = await waitForRun(env.ctx, gen2.body.runId);
      expect(run2.status).toBe('completed');
      expect(run2.contextManifest.cutoff).toBe(1);
      expect((run2.result as any).parentChapterId).toBe(ch1.id);
      // Custom chapter 2
      const custom = await env.api('POST', `${base}/chapters`, { text: 'A custom second chapter premise.' });
      expect(custom.status).toBe(201);
      expect(custom.body.chapter.orderIndex).toBe(2);
      expect(custom.body.chapter.premise).toBe('A custom second chapter premise.');
      // Reusing chapter-2 ideas (generated when head was chapter 1) now fails since head moved
      const staleIdeaId = (run2.result as any).candidates[0].id;
      const staleCreate = await env.api('POST', `${base}/chapters`, { ideaId: staleIdeaId });
      expect(staleCreate.status).toBe(409);
      expect(staleCreate.body.error.code).toBe('conflict_stale');
      // Editing chapter 2 title/premise (planned chapters cannot be marked final without content)
      const patchCh = await env.api('PATCH', `${base}/chapters/${custom.body.chapter.id}`, { title: 'The Second Gate', premise: 'Updated second premise.' });
      expect(patchCh.status).toBe(200);
      expect(patchCh.body.chapter.title).toBe('The Second Gate');
      expect((await env.api('PATCH', `${base}/chapters/${custom.body.chapter.id}`, { status: 'final' })).status).toBe(400);
      // planned chapter cannot be final without content
      const badFinal = await env.api('PATCH', `${base}/chapters/${ch1.id}`, { status: 'final' });
      expect(badFinal.status).toBe(400);
      // Beats for chapter 1
      const beatsGen = await env.api('POST', `${base}/chapters/${ch1.id}/beats/generate`, { steerNote: 'end with a door opening' });
      expect(beatsGen.status).toBe(202);
      const beatsRun = await waitForRun(env.ctx, beatsGen.body.runId);
      expect(beatsRun.status).toBe('completed');
      expect((beatsRun.result as any).beats).toHaveLength(5);
      expect((beatsRun.result as any).beats.every((b: any) => isUuidShared(b.id))).toBe(true);
      const events = env.ctx.hub.eventsSince(beatsGen.body.runId, 0);
      expect(events.filter((e) => e.type === 'run.item' && (e.data as any).kind === 'beat').length).toBe(5);
      const candidates = (await env.api('GET', `${base}/chapters/${ch1.id}/beat-candidates`)).body.candidates;
      expect(candidates).toHaveLength(1);
      // Manual beats edit with validation
      const manualBeats = [{ id: 'beat-a', text: 'Opening beat.' }, { id: 'beat-b', text: 'Closing beat.' }];
      const beatsPatch = await env.api('PATCH', `${base}/chapters/${ch1.id}`, { beats: manualBeats });
      expect(beatsPatch.body.chapter.beats.map((b: any) => b.id)).toEqual(['beat-a', 'beat-b']);
      expect((await env.api('PATCH', `${base}/chapters/${ch1.id}`, { beats: [{ id: 'x', text: 'A' }, { id: 'x', text: 'B' }] })).status).toBe(400);
      expect((await env.api('PATCH', `${base}/chapters/${ch1.id}`, { beats: [{ id: 'x', text: '   ' }] })).status).toBe(400);
      expect((await env.api('PATCH', `${base}/chapters/${ch1.id}`, { beats: Array.from({ length: 13 }, (_, i) => ({ id: `b${i}`, text: 'x' })) })).status).toBe(400);
      // Select candidate -> copies beats to chapter and marks candidate selected
      const selected = await env.api('POST', `${base}/chapters/${ch1.id}/beat-candidates/${candidates[0].id}/select`);
      expect(selected.status).toBe(200);
      expect(selected.body.chapter.beats).toHaveLength(5);
      const candsAfter = (await env.api('GET', `${base}/chapters/${ch1.id}/beat-candidates`)).body.candidates;
      expect(candsAfter.find((c: any) => c.id === candidates[0].id).status).toBe('selected');
    } finally {
      await env.close();
    }
  });

  test('outlined chapter premise context includes active outline and next milestone hint', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { planningMode: 'outlined', targetChapters: 6 });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open a sealed gate.' });
      await env.api('POST', `${base}/outlines`, { kind: 'ending', text: 'The gate opens at a terrible price.', activate: true });
      const arc = await env.api('POST', `${base}/outlines`, {
        kind: 'arc',
        content: { ending: 'The gate opens at a terrible price.', milestones: [{ title: 'The Road', summary: 'Setup.' }, { title: 'The Gate', summary: 'Confrontation.' }, { title: 'The Price', summary: 'Resolution.' }] },
        activate: true,
      });
      expect(arc.status).toBe(201);
      const gen = await env.api('POST', `${base}/chapter-premise/generate`, {});
      const run = await waitForRun(env.ctx, gen.body.runId);
      expect(run.status).toBe('completed');
      const planSlot = (run.contextManifest as any).slots.find((s: any) => s.slot === 'plan');
      expect(planSlot.items[0].snippet).toContain('Arc outline');
      expect(planSlot.items[0].snippet).toContain('The gate opens at a terrible price');
      const cands = (run.result as any).candidates;
      expect(cands.some((c: any) => /Moves toward|Advances|steer/i.test(c.text))).toBe(true);
    } finally {
      await env.close();
    }
  });
});

describe('Phase 2A — editor revisions, drafts, proposals, chat edits', () => {
  test('revision history: validation, derived fields, chunks, restore, immutable old revisions', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env);
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'Chapter about a gate.' })).body.chapter;
      const doc1 = [
        { id: 'b1', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Dawn' }] },
        { id: 'b2', type: 'paragraph', content: [{ type: 'text', text: 'The gate stood silent in the mist.' }] },
      ];
      const save1 = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: doc1, label: 'First draft' });
      expect(save1.status).toBe(201);
      expect(save1.body.created).toBe(true);
      const rev1 = save1.body.revision;
      expect(rev1.markdown).toContain('## Dawn');
      expect(rev1.plainText).toContain('The gate stood silent');
      expect(rev1.wordCount).toBe(8);
      expect(rev1.contentHash).toHaveLength(64);
      expect(rev1.createdBy).toBe('user');
      expect(save1.body.chapter.activeRevisionId).toBe(rev1.id);
      expect(save1.body.chapter.status).toBe('drafted');
      // Invalid doc rejected
      const bad = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'x', type: 'nope' }] });
      expect(bad.status).toBe(400);
      const dupIds = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'x', type: 'paragraph' }, { id: 'x', type: 'paragraph' }] });
      expect(dupIds.status).toBe(400);
      // Saving identical content is a no-op
      const same = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: doc1 });
      expect(same.status).toBe(200);
      expect(same.body.created).toBe(false);
      expect(same.body.revision.id).toBe(rev1.id);
      // Chunks materialized for revision
      const chunks = env.ctx.db.all<any>('SELECT * FROM revision_chunks WHERE revision_id = ? ORDER BY seq', [rev1.id]);
      expect(chunks.length).toBeGreaterThan(0);
      expect(env.ctx.db.all('SELECT * FROM fts_chunks WHERE revision_id = ?', [rev1.id]).length).toBe(chunks.length);
      // Edit creates seq 2 with parent link
      const doc2 = [...doc1, { id: 'b3', type: 'paragraph', content: [{ type: 'text', text: 'A second paragraph arrives with tension.' }] }];
      const save2 = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: doc2 });
      expect(save2.body.created).toBe(true);
      expect(save2.body.revision.parentRevisionId).toBe(rev1.id);
      const list = (await env.api('GET', `${base}/chapters/${ch.id}/revisions`)).body.revisions;
      expect(list.map((r: any) => r.seq)).toEqual([2, 1]);
      expect(list[0].kind).toBe('manual');
      const full = (await env.api('GET', `/api/revisions/${rev1.id}`)).body.revision;
      expect(full.docJson).toEqual(doc1);
      // Restore revision 1 creates a new revision copying its content
      const restored = await env.api('POST', `${base}/chapters/${ch.id}/restore-revision`, { revisionId: rev1.id });
      expect(restored.status).toBe(200);
      const rev3 = restored.body.revision;
      expect(rev3.parentRevisionId).toBe(save2.body.revision.id);
      expect(rev3.createdBy).toBe('restore');
      expect(rev3.docJson).toEqual(doc1);
      expect(rev3.contentHash).toBe(rev1.contentHash);
      const list2 = (await env.api('GET', `${base}/chapters/${ch.id}/revisions`)).body.revisions;
      expect(list2.map((r: any) => r.seq)).toEqual([3, 2, 1]);
      expect(list2[0].kind).toBe('restore');
      expect(list2[0].label).toContain('Restored from #1');
      // Old revision still immutable
      expect((await env.api('GET', `/api/revisions/${rev1.id}`)).body.revision.docJson).toEqual(doc1);
      // Mark final and back
      const final1 = await env.api('PATCH', `${base}/chapters/${ch.id}`, { status: 'final' });
      expect(final1.body.chapter.status).toBe('final');
      expect(final1.body.chapter.finalizedAt).toBeTruthy();
      const back = await env.api('PATCH', `${base}/chapters/${ch.id}`, { status: 'drafted' });
      expect(back.body.chapter.status).toBe('drafted');
      expect((await env.api('PATCH', `${base}/chapters/${ch.id}`, { status: 'planned' })).status).toBe(400);
    } finally {
      await env.close();
    }
  });

  test('chapter draft proposal: stream, accept/reject, supersede, stale conflict, auto memory jobs', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Draft Book' });
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'Mara arrives at the citadel with the key.' })).body.chapter;
      // Draft 1
      const draft1 = await env.api('POST', `${base}/chapters/${ch.id}/draft`, { steerNote: 'Include a sudden storm.' });
      expect(draft1.status).toBe(202);
      const run1 = await waitForRun(env.ctx, draft1.body.runId);
      expect(run1.status).toBe('completed');
      const result1 = run1.result as any;
      expect(result1.proposalId).toBeTruthy();
      expect(result1.wordCount).toBeGreaterThan(200);
      expect(result1.short).toBe(false);
      const events = env.ctx.hub.eventsSince(draft1.body.runId, 0);
      expect(events.some((e) => e.type === 'run.delta' && (e.data as any).channel === 'text')).toBe(true);
      expect(events[events.length - 1].type).toBe('run.completed');
      // Manifest persisted with cutoff 0, style/plan/retrieval slots
      expect(run1.contextManifest.cutoff).toBe(0);
      expect((run1.contextManifest as any).slots.some((s: any) => s.slot === 'plan')).toBe(true);
      expect((run1.contextManifest as any).slots.some((s: any) => s.slot === 'style_contract')).toBe(true);
      // Proposal details
      const prop1 = (await env.api('GET', `/api/edit-proposals/${result1.proposalId}`)).body.proposal;
      expect(prop1.kind).toBe('full_draft');
      expect(prop1.status).toBe('pending');
      expect(prop1.baseRevisionId).toBeNull();
      expect(prop1.stale).toBe(false);
      expect(Array.isArray(prop1.proposal)).toBe(true);
      expect(prop1.proposal.length).toBeGreaterThan(3);
      expect(prop1.diffSummary).toContain('New chapter text');
      // Reject then cannot accept
      const rej = await env.api('POST', `/api/edit-proposals/${prop1.id}/reject`);
      expect(rej.body.proposal.status).toBe('rejected');
      expect((await env.api('POST', `/api/edit-proposals/${prop1.id}/accept`)).status).toBe(409);
      // Draft 2 accept
      const draft2 = await env.api('POST', `${base}/chapters/${ch.id}/draft`, { steerNote: 'Open with rain.' });
      const run2 = await waitForRun(env.ctx, draft2.body.runId);
      const p2 = (await env.api('GET', `/api/edit-proposals/${(run2.result as any).proposalId}`)).body.proposal;
      // Another pending draft generated before accepting p2
      const draft3 = await env.api('POST', `${base}/chapters/${ch.id}/draft`, {});
      const run3 = await waitForRun(env.ctx, draft3.body.runId);
      const p3id = (run3.result as any).proposalId;
      const acc = await env.api('POST', `/api/edit-proposals/${p2.id}/accept`);
      expect(acc.status).toBe(200);
      expect(acc.body.proposal.status).toBe('accepted');
      expect(acc.body.revision.createdBy).toBe('ai');
      expect(acc.body.chapter.status).toBe('drafted');
      expect(acc.body.chapter.activeRevisionId).toBe(acc.body.revision.id);
      expect(acc.body.proposal.acceptedRevisionId).toBe(acc.body.revision.id);
      // auto memory disabled -> no jobs
      expect(acc.body.memoryJobs).toEqual([]);
      // other pending proposal was superseded
      const p3After = (await env.api('GET', `/api/edit-proposals/${p3id}`)).body.proposal;
      expect(p3After.status).toBe('superseded');
      expect((await env.api('POST', `/api/edit-proposals/${p3id}/accept`)).status).toBe(409);
      // Idempotent accept returns existing revision without duplicating
      const accAgain = await env.api('POST', `/api/edit-proposals/${p2.id}/accept`);
      expect(accAgain.status).toBe(200);
      expect(accAgain.body.alreadyAccepted).toBe(true);
      expect(accAgain.body.revision.id).toBe(acc.body.revision.id);
      const revCount = env.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM chapter_revisions WHERE chapter_id = ?', [ch.id])?.c ?? 0;
      expect(revCount).toBe(1);
      // Stale proposal: draft based on current revision, then manual save changes active
      const draft4 = await env.api('POST', `${base}/chapters/${ch.id}/draft`, {});
      const run4 = await waitForRun(env.ctx, draft4.body.runId);
      const p4id = (run4.result as any).proposalId;
      const active = (await env.api('GET', `${base}/chapters/${ch.id}`)).body.chapter.activeRevision;
      const manualDoc = [...active.docJson, { id: 'extra-block', type: 'paragraph', content: [{ type: 'text', text: 'Author inserted a new line.' }] }];
      const manualSave = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: manualDoc });
      expect(manualSave.body.created).toBe(true);
      const p4 = (await env.api('GET', `/api/edit-proposals/${p4id}`)).body.proposal;
      expect(p4.stale).toBe(true);
      const staleAccept = await env.api('POST', `/api/edit-proposals/${p4id}/accept`);
      expect(staleAccept.status).toBe(409);
      expect(staleAccept.body.error.code).toBe('conflict_stale');
      expect((await env.api('POST', `/api/edit-proposals/${p4id}/reject`)).status).toBe(200);
      // Auto memory after draft accept (enable setting, start another draft accept)
      await env.api('PUT', '/api/settings/app', { auto_memory_after_draft_accept: true });
      const draft5 = await env.api('POST', `${base}/chapters/${ch.id}/draft`, {});
      const run5 = await waitForRun(env.ctx, draft5.body.runId);
      const acc5 = await env.api('POST', `/api/edit-proposals/${(run5.result as any).proposalId}/accept`);
      expect(acc5.status).toBe(200);
      expect(acc5.body.memoryJobs).toHaveLength(2);
      expect(acc5.body.memoryJobs.map((j: any) => j.task).sort()).toEqual(['canon_extraction', 'chapter_summary']);
      // Guard against duplicate in-flight group
      const dup = env.ctx.services.memory.startMemoryJobsForChapter(bookId, branchId, ch.id, { auto: true });
      expect(dup).toEqual([]);
      // wait in-flight jobs settle before closing
      for (const j of acc5.body.memoryJobs) await waitForRun(env.ctx, j.runId);
    } finally {
      await env.close();
    }
  });

  test('keep partial after cancelling a prose draft run', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 3 });
    try {
      const { base } = await createCanonBook(env, { autoMemory: false, targetWords: 8000, targetChapters: 1 });
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'A long chapter with many events.' })).body.chapter;
      const draft = await env.api('POST', `${base}/chapters/${ch.id}/draft`, {});
      expect(draft.status).toBe(202);
      // Wait for a meaningful amount of partial output to be checkpointed
      let partial = '';
      for (let i = 0; i < 400; i++) {
        const r = env.ctx.jobs.getRun(draft.body.runId);
        if (r?.partialOutput && r.partialOutput.length > 1500) {
          partial = r.partialOutput;
          break;
        }
        await sleep(10);
      }
      expect(partial.length).toBeGreaterThan(1500);
      const cancel = await env.api('POST', `/api/runs/${draft.body.runId}/cancel`);
      expect(cancel.status).toBe(200);
      const run = await waitForRun(env.ctx, draft.body.runId);
      expect(run.status).toBe('cancelled');
      expect(run.partialOutput).toBeTruthy();
      const events = env.ctx.hub.eventsSince(draft.body.runId, 0);
      const terminal = events[events.length - 1];
      expect(terminal.type).toBe('run.cancelled');
      expect((terminal.data as any).partialAvailable).toBe(true);
      // No proposal automatically created
      expect((await env.api('GET', `${base}/chapters/${ch.id}/proposals`)).body.proposals).toHaveLength(0);
      // Keep partial
      const keep = await env.api('POST', `/api/runs/${draft.body.runId}/keep-partial`);
      expect(keep.status).toBe(200);
      expect(keep.body.proposal.kind).toBe('full_draft');
      expect(keep.body.proposal.status).toBe('pending');
      expect(keep.body.proposal.diffSummary).toContain('Partial');
      // Keep partial again is idempotent
      const keep2 = await env.api('POST', `/api/runs/${draft.body.runId}/keep-partial`);
      expect(keep2.body.alreadyKept).toBe(true);
      expect(keep2.body.proposal.id).toBe(keep.body.proposal.id);
      const acc = await env.api('POST', `/api/edit-proposals/${keep.body.proposal.id}/accept`);
      expect(acc.status).toBe(200);
      expect(acc.body.revision.wordCount).toBeGreaterThan(20);
    } finally {
      await env.close();
    }
  });

  test('editor chat edits: selection replacement, insert, rewrite, validation, stale conflict', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { base } = await createCanonBook(env, { autoMemory: false, title: 'Chat Book' });
      await env.api('PATCH', `/api/books/${env.ctx.db.get<any>('SELECT id FROM books LIMIT 1').id}`, { premise: 'Mara must open the gate.' });
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'Mara reaches the gate.' })).body.chapter;
      const initialDoc = [
        { id: 'blk-1', type: 'paragraph', content: [{ type: 'text', text: 'The wind howled across the moor.' }] },
        { id: 'blk-2', type: 'paragraph', content: [{ type: 'text', text: 'Mara pulled her coat tight and walked on.' }] },
        { id: 'blk-3', type: 'paragraph', content: [{ type: 'text', text: 'The gate loomed ahead.' }] },
      ];
      const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: initialDoc });
      const activeId = save.body.revision.id;
      const thread = await env.api('POST', `${base}/chapters/${ch.id}/threads`, { title: 'Line edits' });
      expect(thread.status).toBe(201);
      const threadId = thread.body.thread.id;
      // Validation failures
      expect((await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'x', scope: { scope: 'blocks', blockIds: ['blk-1', 'blk-3'] }, baseRevisionId: activeId })).status).toBe(400);
      expect((await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'x', scope: { scope: 'blocks', blockIds: ['missing'] }, baseRevisionId: activeId })).status).toBe(409);
      expect((await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'x', scope: { scope: 'blocks', blockIds: ['blk-1'] }, baseRevisionId: 'wrong-rev' })).status).toBe(409);
      // Replacement of 2 contiguous blocks
      const msg1 = await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'Rewrite this to be more tense.', scope: { scope: 'blocks', blockIds: ['blk-1', 'blk-2'] }, baseRevisionId: activeId });
      expect(msg1.status).toBe(202);
      const run1 = await waitForRun(env.ctx, msg1.body.runId);
      expect(run1.status).toBe('completed');
      expect((run1.result as any).proposalId).toBeTruthy();
      const events1 = env.ctx.hub.eventsSince(msg1.body.runId, 0);
      expect(events1.some((e) => e.type === 'run.delta' && (e.data as any).channel === 'text')).toBe(true);
      const prop1 = (await env.api('GET', `/api/edit-proposals/${(run1.result as any).proposalId}`)).body.proposal;
      expect(prop1.kind).toBe('replace_selection');
      expect(prop1.target).toEqual({ scope: 'blocks', blockIds: ['blk-1', 'blk-2'] });
      expect(prop1.baseRevisionId).toBe(activeId);
      expect(prop1.proposal.length).toBeGreaterThan(0);
      expect(prop1.diffSummary).toContain('Replaces 2 blocks');
      expect(prop1.threadId).toBe(threadId);
      const threadData = (await env.api('GET', `/api/threads/${threadId}`)).body;
      expect(threadData.messages.some((m: any) => m.role === 'assistant' && m.editProposalId === prop1.id)).toBe(true);
      const acc1 = await env.api('POST', `/api/edit-proposals/${prop1.id}/accept`);
      expect(acc1.status).toBe(200);
      expect(acc1.body.revision.createdBy).toBe('ai_edit');
      const rev2 = acc1.body.revision;
      const ids2 = rev2.docJson.map((b: any) => b.id);
      expect(ids2).toContain('blk-3');
      expect(ids2).not.toContain('blk-1');
      expect(ids2.length).toBe(prop1.proposal.length + 1);
      const list = (await env.api('GET', `${base}/chapters/${ch.id}/revisions`)).body.revisions;
      expect(list[0].kind).toBe('ai_edit_accepted');
      expect(list[0].revisionId).toBe(rev2.id);
      // Insert after last block ("continue")
      const lastBlockId = rev2.docJson[rev2.docJson.length - 1].id;
      const msg2 = await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'Continue seamlessly from the end for about 80 words.', scope: { scope: 'insert', afterBlockId: lastBlockId }, baseRevisionId: rev2.id });
      const run2 = await waitForRun(env.ctx, msg2.body.runId);
      expect(run2.status).toBe('completed');
      const prop2 = (await env.api('GET', `/api/edit-proposals/${(run2.result as any).proposalId}`)).body.proposal;
      expect(prop2.kind).toBe('insert_blocks');
      expect(prop2.target).toEqual({ scope: 'insert', afterBlockId: lastBlockId });
      expect(prop2.diffSummary).toContain('Inserts');
      const acc2 = await env.api('POST', `/api/edit-proposals/${prop2.id}/accept`);
      expect(acc2.status).toBe(200);
      expect(acc2.body.revision.docJson.length).toBe(rev2.docJson.length + prop2.proposal.length);
      expect(acc2.body.revision.docJson[rev2.docJson.length - 1].id).toBe(lastBlockId);
      expect(acc2.body.revision.docJson[rev2.docJson.length].id).toBe(prop2.proposal[0].id);
      // Whole chapter rewrite
      const rev3 = acc2.body.revision;
      const msg3 = await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'Regenerate the whole chapter.', scope: { scope: 'whole_chapter' }, baseRevisionId: rev3.id });
      const run3 = await waitForRun(env.ctx, msg3.body.runId);
      expect(run3.status).toBe('completed');
      const prop3 = (await env.api('GET', `/api/edit-proposals/${(run3.result as any).proposalId}`)).body.proposal;
      expect(prop3.kind).toBe('rewrite_chapter');
      expect(prop3.target).toEqual({ scope: 'whole_chapter' });
      expect(prop3.diffSummary).toContain('Replaces whole chapter');
      const acc3 = await env.api('POST', `/api/edit-proposals/${prop3.id}/accept`);
      expect(acc3.status).toBe(200);
      expect(acc3.body.revision.docJson.map((b: any) => b.id)).toEqual(prop3.proposal.map((b: any) => b.id));
      // Stale base at accept time
      const rev4 = acc3.body.revision;
      const msg4 = await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'Shorten this.', scope: { scope: 'blocks', blockIds: [rev4.docJson[0].id] }, baseRevisionId: rev4.id });
      const run4 = await waitForRun(env.ctx, msg4.body.runId);
      const prop4id = (run4.result as any).proposalId;
      const manual = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [...rev4.docJson, { id: 'manual-add', type: 'paragraph', content: [{ type: 'text', text: 'Author change.' }] }] });
      expect(manual.body.created).toBe(true);
      const staleProp = (await env.api('GET', `/api/edit-proposals/${prop4id}`)).body.proposal;
      expect(staleProp.stale).toBe(true);
      const staleAccept = await env.api('POST', `/api/edit-proposals/${prop4id}/accept`);
      expect(staleAccept.status).toBe(409);
      expect(staleAccept.body.error.code).toBe('conflict_stale');
      // Idempotent reject
      expect((await env.api('POST', `/api/edit-proposals/${prop4id}/reject`)).status).toBe(200);
      expect((await env.api('POST', `/api/edit-proposals/${prop4id}/reject`)).body.alreadyRejected).toBe(true);
    } finally {
      await env.close();
    }
  });

  test('chat edit becomes stale mid-run and records a discarded message without proposal', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 3 });
    try {
      const { base } = await createCanonBook(env, { autoMemory: false });
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'A chapter.' })).body.chapter;
      const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'a1', type: 'paragraph', content: [{ type: 'text', text: 'The road was long and quiet. It went on forever.' }] }] });
      const activeId = save.body.revision.id;
      const threadId = (await env.api('POST', `${base}/chapters/${ch.id}/threads`, {})).body.thread.id;
      const msg = await env.api('POST', `/api/threads/${threadId}/messages`, { content: 'Expand this passage.', scope: { scope: 'blocks', blockIds: ['a1'] }, baseRevisionId: activeId });
      expect(msg.status).toBe(202);
      // Immediately change active revision
      const newSave = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'a1', type: 'paragraph', content: [{ type: 'text', text: 'The road was long and quiet. It went on forever. Then it ended.' }] }] });
      expect(newSave.body.created).toBe(true);
      const run = await waitForRun(env.ctx, msg.body.runId);
      expect(run.status).toBe('failed');
      expect((run.error as any).code).toBe('conflict_stale');
      const proposals = (await env.api('GET', `${base}/chapters/${ch.id}/proposals`)).body.proposals;
      expect(proposals.filter((p: any) => p.originRunId === msg.body.runId)).toHaveLength(0);
      const thread = (await env.api('GET', `/api/threads/${threadId}`)).body;
      const staleMsg = thread.messages.find((m: any) => m.role === 'assistant' && m.runId === msg.body.runId);
      expect(staleMsg).toBeTruthy();
      expect(staleMsg.content.toLowerCase()).toContain('changed');
    } finally {
      await env.close();
    }
  });
});
