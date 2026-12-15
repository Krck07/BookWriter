import { describe, expect, test } from 'bun:test';
import { nowMs, uuidv7 } from '@bookwriter/shared';
import { sha256Hex } from '@bookwriter/core';
import { createTestEnv, configureMockProfiles, createCanonBook, waitForRun, waitForIdle, sleep } from '../test-helpers';
import type { TestEnv } from '../test-helpers';

async function publishChapter(env: TestEnv, base: string, text: string, title: string, blocks: string[]) {
  const ch = (await env.api('POST', `${base}/chapters`, { text })).body.chapter;
  await env.api('PATCH', `${base}/chapters/${ch.id}`, { title });
  const doc = blocks.map((t, i) => ({ id: `p-${ch.orderIndex}-${i}`, type: 'paragraph', content: [{ type: 'text', text: t }] }));
  const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: doc });
  return { chapter: ch, revision: save.body.revision };
}

describe('Phase 3A — embeddings pipeline, hybrid retrieval, pins, recap cache', () => {
  test('embed_book builds chunk/owner embeddings with cache reuse; retrieval structurally respects cutoff and branch', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Retrieval Book' });
      await waitForIdle(env.ctx);
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'Mara Voss must carry the Sealed Key through Ashfall Citadel.' });
      const ch1 = await publishChapter(env, base, 'Chapter one', 'The Key', [
        'Mara Voss carried the Sealed Key into Ashfall Citadel while the Lantern Order watched the streets.',
        'The gate hummed beneath the market like a buried heart.',
      ]);
      const ch2 = await publishChapter(env, base, 'Chapter two', 'The Archive', [
        'Ilyan Corr studied the forbidden ledger in the Sunken Archive.',
        'The Sealed Key pulsed warmly in the pocket of Mara Voss.',
      ]);
      const ch3 = await publishChapter(env, base, 'Chapter three', 'The Opening', [
        'FutureSecret: in chapter three the gate opens and the Lantern Order falls.',
      ]);
      await waitForIdle(env.ctx);
      // Embedding settings show configured mock default; run explicit reembed job
      const status0 = (await env.api('GET', `/api/books/${bookId}/embeddings/status`)).body;
      expect(status0.configured).toBe(true);
      expect(status0.chunks.total).toBeGreaterThanOrEqual(3);
      const reembed = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      expect(reembed.status).toBe(202);
      const run = await waitForRun(env.ctx, reembed.body.runId, 15000);
      expect(run.status).toBe('completed');
      const r1 = run.result as any;
      expect(r1.embedded).toBeGreaterThan(0);
      expect(r1.dim).toBe(64);
      // Embeddings exist for chunks and branch-scoped canon owners
      const chunkEmbeddings = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM embeddings WHERE book_id = ? AND owner_kind = 'revision_chunk' AND model = 'mock-embed-64'", [bookId])?.c ?? 0;
      expect(chunkEmbeddings).toBeGreaterThanOrEqual(3);
      for (const kind of ['entity_version', 'relation', 'thread_version', 'world_profile']) {
        const c = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM embeddings WHERE book_id = ? AND owner_kind = ? AND branch_id = ?", [bookId, kind, branchId])?.c ?? 0;
        expect(c).toBeGreaterThan(0);
      }
      // Cache reuse / idempotency: second run embeds nothing new
      const reembed2 = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      const run2 = await waitForRun(env.ctx, reembed2.body.runId, 15000);
      expect(run2.status).toBe('completed');
      expect((run2.result as any).embedded).toBe(0);
      const status1 = (await env.api('GET', `/api/books/${bookId}/embeddings/status`)).body;
      expect(status1.complete).toBe(true);
      expect(status1.chunks.embedded).toBe(status1.chunks.total);
      // ---- Direct retrieval: cutoff 2 excludes chapter 3 ----
      env.ctx.services.settings.setSetting('retrieval_thresholds', { high: 0.5, low: 0.2 });
      const ret2 = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 2, queries: ['Mara Voss Sealed Key'] });
      expect(ret2.vectorUsed).toBe(true);
      expect(ret2.keywordUsed).toBe(true);
      expect(ret2.candidates.length).toBeGreaterThan(3);
      expect(ret2.candidates.some((c) => c.text.includes('FutureSecret'))).toBe(false);
      expect(ret2.candidates.every((c) => (c.chapterOrder ?? 0) <= 2)).toBe(true);
      expect(ret2.candidates.some((c) => c.band === 'high')).toBe(true);
      const highMara = ret2.candidates.find((c) => c.band === 'high' && (c.entityId === env.ctx.services.world.canonEntitiesAt(branchId, 2).find((e: any) => e.name === 'Mara Voss')?.id || c.text.includes('Mara Voss')));
      expect(highMara).toBeTruthy();
      // Sorted by score desc
      const scores = ret2.candidates.map((c) => c.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      // Cutoff 3 includes future chapter when queried
      const ret3 = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 3, queries: ['FutureSecret gate opens'] });
      const futureHit = ret3.candidates.find((c) => c.text.includes('FutureSecret'));
      expect(futureHit).toBeTruthy();
      expect(futureHit!.chapterOrder).toBe(3);
      // Cutoff 1 excludes chapter 2
      const ret1 = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 1, queries: ['Ilyan Corr ledger Sunken Archive'] });
      expect(ret1.candidates.some((c) => c.text.includes('Sunken Archive'))).toBe(false);
      expect(ret1.candidates.every((c) => (c.chapterOrder ?? 0) <= 1)).toBe(true);
      // Future chapter embeddings exist in DB but cannot leak through scoring
      expect(env.ctx.db.all<any>("SELECT 1 AS x FROM embeddings e WHERE e.owner_kind = 'revision_chunk' AND e.owner_id IN (SELECT id FROM revision_chunks WHERE revision_id = ?)", [ch3.revision.id]).length).toBeGreaterThan(0);
    } finally {
      await env.close();
    }
  });

  test('pins, FTS-only fallback, mid-band candidates in manifest', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Pins Book' });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'Mara Voss must carry the Sealed Key.' });
      await publishChapter(env, base, 'One', 'One', ['Mara Voss carried the Sealed Key through Ashfall Citadel.']);
      const ch2 = (await env.api('POST', `${base}/chapters`, { text: 'Mara Voss must find the key before the Order does.' })).body.chapter;
      await waitForIdle(env.ctx);
      const embed = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      const embedRun = await waitForRun(env.ctx, embed.body.runId, 15000);
      expect(embedRun.status).toBe('completed');
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const ilyan = world.entities.find((e: any) => e.name === 'Ilyan Corr');
      // Pins API: never Mara, always Ilyan
      const pinMara = await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: mara.id, mode: 'never_include', note: 'not needed' });
      expect(pinMara.status).toBe(201);
      const pinMaraDup = await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: mara.id, mode: 'never_include' });
      expect(pinMaraDup.body.pin.id).toBe(pinMara.body.pin.id);
      const pinIlyan = await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: ilyan.id, mode: 'always_include' });
      expect(pinIlyan.status).toBe(201);
      const pins = (await env.api('GET', `/api/books/${bookId}/context-pins?branchId=${branchId}`)).body.pins;
      expect(pins).toHaveLength(2);
      // Opposite mode replaces existing pin for same target
      const replace = await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: mara.id, mode: 'always_include' });
      const pinsAfter = (await env.api('GET', `/api/books/${bookId}/context-pins?branchId=${branchId}`)).body.pins;
      expect(pinsAfter.filter((p: any) => p.targetId === mara.id)).toHaveLength(1);
      expect(pinsAfter.find((p: any) => p.targetId === mara.id).mode).toBe('always_include');
      // Restore never for Mara
      await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: mara.id, mode: 'never_include' });
      // Direct retrieval excludes never-pinned Mara, includes always-pinned Ilyan with score 1
      const ret = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 1, queries: ['Mara Voss Sealed Key'] });
      expect(ret.candidates.some((c) => c.entityId === mara.id)).toBe(false);
      const pinnedIlyan = ret.candidates.find((c) => c.entityId === ilyan.id);
      expect(pinnedIlyan?.score).toBe(1);
      expect(pinnedIlyan?.band).toBe('high');
      expect(pinnedIlyan?.pinned).toBe(true);
      expect(ret.pinsApplied.length).toBe(2);
      // Build chapter plan context: pinned slot gets Ilyan; never-pinned Mara excluded from explicit slot with note
      const built = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch2.id });
      expect(built.manifest.pinsApplied.length).toBe(2);
      expect(built.manifest.slots.find((s) => s.slot === 'pinned')?.items.some((i: any) => i.id === ilyan.versionId)).toBe(true);
      expect(built.manifest.slots.find((s) => s.slot === 'explicit_entities')?.items.some((i: any) => i.title === 'Mara Voss') ?? false).toBe(false);
      expect((built.manifest.notes ?? []).some((n) => n.includes('never_include') && n.includes('Mara Voss'))).toBe(true);
      expect(built.messages[built.messages.length - 1].content).toContain('Ilyan Corr');
      // Mid-band candidates surface as possibly relevant, not auto-included
      for (const p of pins) await env.api('DELETE', `/api/books/${bookId}/context-pins/${p.id}`);
      env.ctx.services.settings.setSetting('retrieval_thresholds', { high: 0.999, low: 0.001 });
      const builtMid = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch2.id });
      const retSlot = builtMid.manifest.slots.find((s) => s.slot === 'retrieved_evidence');
      expect(retSlot).toBeTruthy();
      expect(retSlot!.items).toHaveLength(0);
      const dropped = (retSlot as any).dropped ?? [];
      expect(dropped.some((d: any) => d.band === 'mid' && d.reason === 'possibly_relevant')).toBe(true);
      const midDrop = dropped.find((d: any) => d.band === 'mid');
      expect(midDrop.snippet).toBeTruthy();
      const lowDrop = dropped.find((d: any) => d.band === 'low');
      if (lowDrop) expect(lowDrop.snippet).toBeUndefined();
      env.ctx.services.settings.setSetting('retrieval_thresholds', { high: 0.72, low: 0.4 });
      // FTS-only fallback when pinned model has no embeddings
      await env.api('PUT', `/api/books/${bookId}/embedding-settings`, { provider: 'mock', model: 'mock-embed-32', dim: 32 });
      const retFallback = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 1, queries: ['Mara Voss Sealed Key'] });
      expect(retFallback.vectorUsed).toBe(false);
      expect(retFallback.fallbacks.some((f: any) => f.leg === 'vector' && f.reason === 'no_embeddings')).toBe(true);
      expect(retFallback.keywordUsed).toBe(true);
      expect(retFallback.candidates.some((c) => c.band === 'high')).toBe(true);
      const builtFallback = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch2.id });
      expect(builtFallback.manifest.fallbacks.some((f: any) => f.leg === 'vector' && f.reason === 'no_embeddings')).toBe(true);
      expect((builtFallback.manifest.fallbacks as any[]).length).toBeGreaterThan(0);
      // Context manifest persists on the generation run when a draft job runs under fallback
      const draft = await env.api('POST', `${base}/chapters/${ch2.id}/draft`, {});
      const draftRun = await waitForRun(env.ctx, draft.body.runId, 15000);
      expect(draftRun.status).toBe('completed');
      expect((draftRun.contextManifest as any).fallbacks.some((f: any) => f.leg === 'vector')).toBe(true);
    } finally {
      await env.close();
    }
  });

  test('arc recap is generated on demand and cached by inputs_hash', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, targetChapters: 9, title: 'Recap Book' });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A long quest through the gate.' });
      const chapterIds: string[] = [];
      for (let i = 1; i <= 8; i++) {
        const pub = await publishChapter(env, base, `Chapter ${i} premise.`, `Chapter ${i}`, [`Mara and Ilyan advance the gate plot toward consequence number ${i}.`]);
        chapterIds.push(pub.chapter.id);
        env.ctx.db.run('INSERT INTO revision_memories (revision_id, summary, scenes_json, created_at) VALUES (?, ?, ?, ?)', [
          pub.revision.id,
          `Chapter ${i}: Mara and Ilyan follow the key toward the gate and face consequence number ${i} with growing danger.`,
          JSON.stringify([{ index: 0, summary: 'Scene summary', blockIds: [`p-${i}-0`] }]),
          nowMs(),
        ]);
      }
      const ch9 = (await env.api('POST', `${base}/chapters`, { text: 'Chapter nine begins.' })).body.chapter;
      const built1 = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch9.id });
      const recapSlot1 = built1.manifest.slots.find((s) => s.slot === 'arc_recap');
      expect(recapSlot1?.items).toHaveLength(1);
      expect(recapSlot1!.items[0].reason).toBe('recap');
      const recapRow1 = env.ctx.db.get<any>("SELECT * FROM recaps WHERE branch_id = ? AND upto_order_index = 7 AND kind = 'arc'", [branchId]);
      expect(recapRow1).toBeTruthy();
      expect(recapRow1.content.length).toBeGreaterThan(20);
      // Second build uses cached recap
      const built2 = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch9.id });
      const recapSlot2 = built2.manifest.slots.find((s) => s.slot === 'arc_recap');
      expect(recapSlot2?.items[0].reason).toBe('cached_recap');
      const recapRow2 = env.ctx.db.get<any>('SELECT * FROM recaps WHERE branch_id = ? AND upto_order_index = 7', [branchId]);
      expect(recapRow2.inputs_hash).toBe(recapRow1.inputs_hash);
      // Change a summary -> inputs hash mismatch -> recap regenerated in place
      const rev1 = env.ctx.db.get<any>('SELECT revision_id FROM chapter_revisions cr JOIN chapters c ON c.id = cr.chapter_id WHERE c.branch_id = ? AND c.order_index = 4 LIMIT 1', [branchId]);
      env.ctx.db.run('UPDATE revision_memories SET summary = ? WHERE revision_id = ?', ['Chapter 4 now includes a dragon that changed everything.', rev1.revision_id]);
      const built3 = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: ch9.id });
      const recapSlot3 = built3.manifest.slots.find((s) => s.slot === 'arc_recap');
      expect(recapSlot3?.items[0].reason).toBe('recap');
      const recapRow3 = env.ctx.db.get<any>('SELECT * FROM recaps WHERE branch_id = ? AND upto_order_index = 7', [branchId]);
      expect(recapRow3.inputs_hash).not.toBe(recapRow1.inputs_hash);
      expect(recapRow3.content).toContain('dragon');
      expect(env.ctx.db.all('SELECT * FROM recaps WHERE branch_id = ? AND upto_order_index = 7', [branchId])).toHaveLength(1);
      // Existing summary rows retained and recent summaries slot included newest (chapter 7)
      const summariesSlot = built3.manifest.slots.find((s) => s.slot === 'summaries');
      expect(summariesSlot?.items.length).toBeGreaterThan(0);
      expect(summariesSlot!.items[0].chapterOrder).toBe(7);
    } finally {
      await env.close();
    }
  });

  test('entity linking job refines pending mention without auto-confirming', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Linking Book' });
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'Mara enters the citadel.' })).body.chapter;
      const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'lb1', type: 'paragraph', content: [{ type: 'text', text: 'Mara walked past the Lantern Order guards near Ashfall Citadel.' }] }] });
      const revId = save.body.revision.id;
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const mentionId = uuidv7();
      env.ctx.db.run(
        "INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at) VALUES (?, ?, ?, ?, ?, 'lb1', 0, 4, 'Mara', ?, 0.62, 'llm_extraction', 'pending', ?)",
        [mentionId, bookId, branchId, ch.id, revId, mara.id, nowMs()],
      );
      const start = await env.api('POST', `${base}/chapters/${ch.id}/mentions/entity-linking`, {});
      expect(start.status).toBe(202);
      const run = await waitForRun(env.ctx, start.body.runId);
      expect(run.status).toBe('completed');
      expect((run.result as any).updated).toBeGreaterThanOrEqual(1);
      const row = env.ctx.db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionId]);
      expect(row.status).toBe('pending');
      expect(row.confidence).toBeGreaterThan(0.5);
      const confirm = await env.api('POST', `/api/mentions/${mentionId}/confirm`, { entityId: mara.id });
      expect(confirm.body.mention.status).toBe('confirmed');
    } finally {
      await env.close();
    }
  });
});

describe('Phase 3B — branching fork copy, isolation, rebuild derived', () => {
  test('fork copies canon/chapters/plan as-of k, excludes pending/candidates, isolates branches, k=0 baseline works', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { planningMode: 'outlined', autoMemory: false, targetChapters: 6, title: 'Fork Book' });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open the sealed gate.' });
      // Active outlines + one candidate outline (should not be copied)
      const ending = await env.api('POST', `${base}/outlines`, { kind: 'ending', text: 'The gate opens at a cost.', activate: true });
      const arc = await env.api('POST', `${base}/outlines`, {
        kind: 'arc',
        content: { ending: 'The gate opens at a cost.', milestones: [{ title: 'Road', summary: 'Setup.' }, { title: 'Gate', summary: 'Climax.' }] },
        activate: true,
      });
      await env.api('POST', `${base}/outlines`, { kind: 'ending', text: 'Unused candidate ending.' });
      await env.api('POST', `${base}/ideas`, { kind: 'book_premise', text: 'Unused candidate idea.' });
      // Chapters 1-3
      const c1 = await publishChapter(env, base, 'Chapter one premise', 'One', ['BranchOneContent: Mara Voss entered Ashfall Citadel.', 'The Sealed Key felt warm.']);
      const c2 = await publishChapter(env, base, 'Chapter two premise', 'Two', ['BranchTwoContent: Ilyan Corr opened the forbidden ledger.', 'The Lantern Order patrols the bridges.']);
      const c3 = await publishChapter(env, base, 'Chapter three premise', 'Three', ['BranchASecret original chapter three content about the gate.']);
      // Memories for ch1/ch2
      for (const [idx, pub] of [c1, c2].entries()) {
        env.ctx.db.run('INSERT INTO revision_memories (revision_id, summary, scenes_json, created_at) VALUES (?, ?, ?, ?)', [
          pub.revision.id,
          `Chapter ${idx + 1} summary: events unfold at the gate.`,
          JSON.stringify([{ index: 0, summary: 'Scene', blockIds: [`p-${idx + 1}-0`] }]),
          nowMs(),
        ]);
      }
      // Manual canon edit after chapter 3 (effective_pos 4) -> must not be in fork at k=2
      const worldA = (await env.api('GET', `${base}/world`)).body.world;
      const maraA = worldA.entities.find((e: any) => e.name === 'Mara Voss');
      const ilyanA = worldA.entities.find((e: any) => e.name === 'Ilyan Corr');
      const edited = await env.api('PATCH', `${base}/entities/${maraA.id}`, { summary: 'Edited after chapter three.' });
      expect(edited.body.entity.effectivePos).toBe(4);
      // Manual thread resolution at head too
      // Add chat thread, beat candidate, pending edit proposal, pending world change set, mention link, accepted/rejected change sets
      const chatThread = (await env.api('POST', `${base}/chapters/${c1.chapter.id}/threads`, { title: 'A chat thread' })).body.thread;
      env.ctx.db.run("INSERT INTO beat_candidates (id, chapter_id, beats_json, status, created_at) VALUES (?, ?, ?, 'candidate', ?)", [uuidv7(), c1.chapter.id, JSON.stringify([{ id: 'b1', text: 'Candidate beat' }]), nowMs()]);
      const pendingProposalId = uuidv7();
      env.ctx.db.run(
        "INSERT INTO edit_proposals (id, chapter_id, base_revision_id, kind, proposal_json, diff_summary, status, created_at) VALUES (?, ?, ?, 'full_draft', ?, 'pending draft', 'pending', ?)",
        [pendingProposalId, c1.chapter.id, c1.revision.id, JSON.stringify([{ id: 'x', type: 'paragraph', content: [{ type: 'text', text: 'x' }] }]), nowMs()],
      );
      const assist = await env.api('POST', `${base}/world/assist`, { message: 'Suggest something' });
      const assistRun = await waitForRun(env.ctx, assist.body.runId);
      const pendingWorldSet = (assistRun.result as any).changeSetId;
      expect(pendingWorldSet).toBeTruthy();
      // Accepted + rejected change sets for ch1 (audit copy)
      const acceptedSetId = uuidv7();
      const acceptedChangeId = uuidv7();
      const rejectedSetId = uuidv7();
      const now = nowMs();
      env.ctx.db.tx(() => {
        env.ctx.db.run("INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, status, summary, created_at, decided_at) VALUES (?, ?, ?, ?, 'chapter_canon', 1, ?, 'accepted', 'accepted set', ?, ?)", [acceptedSetId, bookId, branchId, c1.chapter.id, c1.revision.id, now, now]);
        env.ctx.db.run("INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at, decided_at) VALUES (?, ?, 1, 'add', 'timeline_event', ?, NULL, ?, ?, 'accepted', ?, ?)", [acceptedChangeId, acceptedSetId, uuidv7(), JSON.stringify({ title: 'Past event', summary: '', participants: [], details: {} }), 'h', now, now]);
        env.ctx.db.run("INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, status, summary, created_at, decided_at) VALUES (?, ?, ?, ?, 'chapter_canon', 1, ?, 'rejected', 'rejected set', ?, ?)", [rejectedSetId, bookId, branchId, c1.chapter.id, c1.revision.id, now, now]);
      });
      // Mention link for ch1 active revision
      const mentionId = uuidv7();
      env.ctx.db.run(
        "INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at, decided_at) VALUES (?, ?, ?, ?, ?, 'p-1-0', 16, 26, 'Mara Voss', ?, 1, 'alias_rule', 'confirmed', ?, ?)",
        [mentionId, bookId, branchId, c1.chapter.id, c1.revision.id, maraA.id, now, now],
      );
      // Embeddings before fork
      await waitForIdle(env.ctx);
      const reembed = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      const embedRun = await waitForRun(env.ctx, reembed.body.runId, 20000);
      expect(embedRun.status).toBe('completed');
      await waitForIdle(env.ctx);
      const blockEmbeddings = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM embeddings WHERE branch_id = ?", [branchId])?.c ?? 0;
      expect(blockEmbeddings).toBeGreaterThan(0);
      const sharedChunkEmbeddingsBefore = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM embeddings WHERE branch_id IS NULL AND owner_kind = 'revision_chunk'")?.c ?? 0;
      const ftsBefore = env.ctx.db.all<any>('SELECT * FROM fts_entities WHERE branch_id = ?', [branchId]);
      const revCountBefore = env.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM content_revisions')?.c ?? 0;
      // Fork at chapter 2
      const fork = await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, chapterId: c2.chapter.id, name: 'Alternate Path', note: 'What if Ilyan acted sooner?' });
      expect(fork.status).toBe(202);
      expect(fork.body.forkedFromOrderIndex).toBe(2);
      const forkRun = await waitForRun(env.ctx, fork.body.runId, 20000);
      expect(forkRun.status).toBe('completed');
      const res = forkRun.result as any;
      const branchB = res.branchId as string;
      expect(res.chaptersCopied).toBe(2);
      expect(res.outlinesCopied).toBe(2);
      expect(res.mentionsCopied).toBe(1);
      expect(res.imagesCopied).toBe(0);
      expect(res.embeddingsCopied).toBeGreaterThan(0);
      const branches = (await env.api('GET', `/api/books/${bookId}/branches`)).body.branches;
      expect(branches).toHaveLength(2);
      const bBranch = branches.find((b: any) => b.id === branchB);
      expect(bBranch).toMatchObject({ name: 'Alternate Path', isMain: false, parentBranchId: branchId, forkedFromOrderIndex: 2, chapterCount: 2, headOrderIndex: 2, note: 'What if Ilyan acted sooner?' });
      // B chapters copied with new ids, shared revisions
      const bBase = `/api/books/${bookId}/branches/${branchB}`;
      const bChapters = (await env.api('GET', `${bBase}/chapters`)).body.chapters;
      expect(bChapters.map((c: any) => c.orderIndex)).toEqual([1, 2]);
      expect(bChapters[0].id).not.toBe(c1.chapter.id);
      expect(bChapters[0].title).toBe('One');
      expect(bChapters[0].premise).toBe('Chapter one premise');
      expect(bChapters[0].activeRevisionId).toBe(c1.revision.id);
      expect(bChapters[0].forkSourceChapterId).toBe(c1.chapter.id);
      expect(bChapters[1].activeRevisionId).toBe(c2.revision.id);
      // content revisions shared (no duplicates)
      expect(env.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM content_revisions')?.c).toBe(revCountBefore);
      const bLinks = env.ctx.db.all<any>('SELECT cr.* FROM chapter_revisions cr JOIN chapters c ON c.id = cr.chapter_id WHERE c.branch_id = ?', [branchB]);
      expect(bLinks).toHaveLength(2);
      // B canon as-of 2: excludes manual pos4 edit; profile/relations/threads/events as-of
      const worldB = (await env.api('GET', `${bBase}/world`)).body.world;
      expect(worldB.mode).toBe('canon');
      const maraB = worldB.entities.find((e: any) => e.id === maraA.id);
      expect(maraB.summary).not.toBe('Edited after chapter three.');
      expect(maraB.summary).toBe(maraA.summary);
      const maraBVersions = env.ctx.db.all<any>('SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? ORDER BY effective_pos, version_no', [branchB, maraA.id]);
      expect(maraBVersions.every((v) => v.effective_pos <= 2 && v.status !== 'proposed')).toBe(true);
      expect(maraBVersions.some((v) => v.summary === 'Edited after chapter three.')).toBe(false);
      const profileVersionsB = env.ctx.db.all<any>('SELECT * FROM world_profile_versions WHERE branch_id = ?', [branchB]);
      expect(profileVersionsB.length).toBeGreaterThan(0);
      expect(profileVersionsB.every((v) => v.effective_pos <= 2)).toBe(true);
      // A current still has manual edit
      const worldA2 = (await env.api('GET', `${base}/world`)).body.world;
      expect(worldA2.entities.find((e: any) => e.id === maraA.id).summary).toBe('Edited after chapter three.');
      // Outlines: active copied only; ideas/candidates not copied
      const bOutlines = (await env.api('GET', `${bBase}/outlines`)).body.outlines;
      expect(bOutlines).toHaveLength(2);
      expect(bOutlines.every((o: any) => o.status === 'active')).toBe(true);
      expect(bOutlines.map((o: any) => o.kind).sort()).toEqual(['arc', 'ending']);
      expect(bOutlines.every((o: any) => o.id !== ending.body.outline.id && o.id !== arc.body.outline.id)).toBe(true);
      expect((await env.api('GET', `${bBase}/ideas`)).body.ideas).toHaveLength(0);
      expect(env.ctx.db.all('SELECT * FROM beat_candidates WHERE chapter_id IN (?, ?)', [bChapters[0].id, bChapters[1].id])).toHaveLength(0);
      expect(env.ctx.db.all('SELECT * FROM edit_proposals WHERE chapter_id IN (?, ?)', [bChapters[0].id, bChapters[1].id])).toHaveLength(0);
      expect(env.ctx.db.all('SELECT * FROM chat_threads WHERE branch_id = ?', [branchB])).toHaveLength(0);
      // Change sets: accepted chapter set copied (new ids), rejected/pending not copied
      const bSets = env.ctx.db.all<any>("SELECT * FROM change_sets WHERE branch_id = ? AND scope = 'chapter_canon'", [branchB]);
      expect(bSets).toHaveLength(1);
      expect(bSets[0].status).toBe('accepted');
      expect(bSets[0].id).not.toBe(acceptedSetId);
      expect(bSets[0].chapter_id).toBe(bChapters[0].id);
      const bChanges = env.ctx.db.all<any>('SELECT * FROM changes WHERE change_set_id = ?', [bSets[0].id]);
      expect(bChanges).toHaveLength(1);
      expect(bChanges[0].id).not.toBe(acceptedChangeId);
      expect(env.ctx.db.all('SELECT * FROM change_sets WHERE branch_id = ? AND status = ?', [branchB, 'pending'])).toHaveLength(0);
      expect(env.ctx.db.all('SELECT * FROM change_sets WHERE branch_id = ? AND status = ?', [branchB, 'rejected'])).toHaveLength(0);
      // Mention links copied for active revision of copied chapter
      const bMentions = env.ctx.db.all<any>('SELECT * FROM mention_links WHERE branch_id = ?', [branchB]);
      expect(bMentions).toHaveLength(1);
      expect(bMentions[0].chapter_id).toBe(bChapters[0].id);
      expect(bMentions[0].revision_id).toBe(c1.revision.id);
      expect(bMentions[0].status).toBe('confirmed');
      // Embeddings copied for branch-scoped owners, chunks shared not duplicated
      const bEmbeddings = env.ctx.db.all<any>('SELECT * FROM embeddings WHERE branch_id = ?', [branchB]);
      expect(bEmbeddings.length).toBeGreaterThan(0);
      expect(bEmbeddings.every((e) => ['entity_version', 'relation', 'thread_version', 'timeline_event', 'world_profile'].includes(e.owner_kind))).toBe(true);
      expect(env.ctx.db.all<any>("SELECT * FROM embeddings WHERE branch_id = ? AND owner_kind = 'revision_chunk'", [branchB])).toHaveLength(0);
      const sharedChunkEmbeddingsAfter = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM embeddings WHERE branch_id IS NULL AND owner_kind = 'revision_chunk'")?.c ?? 0;
      expect(sharedChunkEmbeddingsAfter).toBe(sharedChunkEmbeddingsBefore);
      // World profile embeddings map to new profile version IDs
      const bProfileVersionIds = new Set(profileVersionsB.map((v) => v.id));
      for (const em of bEmbeddings.filter((e) => e.owner_kind === 'world_profile')) expect(bProfileVersionIds.has(em.owner_id)).toBe(true);
      // FTS entities copied
      const bFts = env.ctx.db.all<any>('SELECT * FROM fts_entities WHERE branch_id = ?', [branchB]);
      expect(bFts.length).toBeGreaterThanOrEqual(worldB.entities.length);
      expect(bFts.every((f) => f.branch_id === branchB)).toBe(true);
      // A data intact
      expect((await env.api('GET', `${base}/chapters`)).body.chapters).toHaveLength(3);
      expect((await env.api('GET', `${base}/change-sets?status=pending`)).body.changeSets.length).toBeGreaterThanOrEqual(1);

      // ---- Isolation after fork ----
      // New chapter 3 in B (own revision); new chapter 4 in A (own revision); different secrets
      const bCh3 = (await env.api('POST', `${bBase}/chapters`, { text: 'Branch B chapter three premise.' })).body.chapter;
      expect(bCh3.orderIndex).toBe(3);
      const bDoc = [{ id: 'b3-1', type: 'paragraph', content: [{ type: 'text', text: 'BranchBSecret unique continuation about Mara Voss and the Sealed Key.' }] }];
      const bSave = await env.api('POST', `${bBase}/chapters/${bCh3.id}/revisions`, { docJson: bDoc });
      expect(bSave.status).toBe(201);
      const aCh4 = (await env.api('POST', `${base}/chapters`, { text: 'Branch A chapter four premise.' })).body.chapter;
      expect(aCh4.orderIndex).toBe(4);
      const aDoc = [{ id: 'a4-1', type: 'paragraph', content: [{ type: 'text', text: 'BranchASecret unique continuation about Ilyan Corr and the Lantern Order.' }] }];
      const aSave = await env.api('POST', `${base}/chapters/${aCh4.id}/revisions`, { docJson: aDoc });
      expect(aSave.status).toBe(201);
      // Retrieval in B cutoff 3 never sees A-only chapter 3/4 content; retrieval in A never sees B secret
      const retB = await env.ctx.services.retrieval.retrieve({ bookId, branchId: branchB, cutoff: 3, queries: ['BranchASecret', 'BranchBSecret'] });
      const textB = retB.candidates.map((c) => c.text).join('\n');
      expect(textB).toContain('BranchBSecret');
      expect(textB).not.toContain('BranchASecret');
      const retA = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 4, queries: ['BranchASecret', 'BranchBSecret'] });
      const textA = retA.candidates.map((c) => c.text).join('\n');
      expect(textA).toContain('BranchASecret');
      expect(textA).not.toContain('BranchBSecret');
      // Build context manifests for next chapters in each branch: no cross-branch secret anywhere
      const bCh4 = (await env.api('POST', `${bBase}/chapters`, { text: 'Branch B chapter four premise.' })).body.chapter;
      const aCh5 = (await env.api('POST', `${base}/chapters`, { text: 'Branch A chapter five premise.' })).body.chapter;
      const builtB = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId: branchB, chapterId: bCh4.id });
      const builtA = await env.ctx.services.contextBuilder.build({ task: 'chapter_draft', bookId, branchId, chapterId: aCh5.id });
      const allTextB = JSON.stringify(builtB.manifest) + builtB.messages.map((m) => m.content).join('\n');
      const allTextA = JSON.stringify(builtA.manifest) + builtA.messages.map((m) => m.content).join('\n');
      expect(allTextB).not.toContain('BranchASecret');
      expect(allTextA).not.toContain('BranchBSecret');
      expect(builtB.cutoff).toBe(3);
      expect(builtA.cutoff).toBe(4);
      // A edits chapter 1 -> B chapter 1 revision pointer unchanged; B canon edit doesn't affect A
      const aActive1 = c1.revision.id;
      await env.api('POST', `${base}/chapters/${c1.chapter.id}/revisions`, { docJson: [{ id: 'a1-edit', type: 'paragraph', content: [{ type: 'text', text: 'Branch A edited chapter one.' }] }] });
      expect((await env.api('GET', `${bBase}/chapters`)).body.chapters[0].activeRevisionId).toBe(aActive1);
      const bEdit = await env.api('PATCH', `${bBase}/entities/${ilyanA.id}`, { summary: 'Branch B changed Ilyan at head.' });
      expect(bEdit.status).toBe(200);
      expect(bEdit.body.entity.effectivePos).toBe(5); // B head=4 after creating chapter 4 -> now pos 5
      expect(env.ctx.services.world.getEntityView(branchId, ilyanA.id).summary).not.toBe('Branch B changed Ilyan at head.');
      const bNew = await env.api('POST', `${bBase}/entities`, { type: 'location', name: 'Branch B Only Place' });
      expect(bNew.status).toBe(201);
      expect((await env.api('GET', `${base}/world`)).body.world.entities.some((e: any) => e.name === 'Branch B Only Place')).toBe(false);
      // ---- Fork from beginning (k=0) ----
      const fork0 = await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, orderIndex: 0, name: 'From Start' });
      expect(fork0.status).toBe(202);
      const fork0Run = await waitForRun(env.ctx, fork0.body.runId, 20000);
      expect(fork0Run.status).toBe('completed');
      const branchC = (fork0Run.result as any).branchId;
      expect((fork0Run.result as any).chaptersCopied).toBe(0);
      expect((await env.api('GET', `/api/books/${bookId}/branches/${branchC}/chapters`)).body.chapters).toHaveLength(0);
      const worldC = (await env.api('GET', `/api/books/${bookId}/branches/${branchC}/world`)).body.world;
      expect(worldC.entities.find((e: any) => e.id === maraA.id).summary).not.toBe('Edited after chapter three.');
      expect(worldC.entities.length).toBe(worldA.entities.length);
      const cOutlines = (await env.api('GET', `/api/books/${bookId}/branches/${branchC}/outlines`)).body.outlines;
      expect(cOutlines).toHaveLength(2);
      expect(env.ctx.db.all<any>("SELECT * FROM embeddings WHERE branch_id = ? AND owner_kind = 'revision_chunk'", [branchC])).toHaveLength(0);
      // ---- Fork validation ----
      expect((await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, chapterId: c1.chapter.id, name: 'alternate path' })).status).toBe(400);
      expect((await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, chapterId: bCh3.id, name: 'Bad Chapter' })).status).toBe(400);
      expect((await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, orderIndex: 99, name: 'Too Far' })).status).toBe(400);
      // ---- Rebuild derived restores chunks/FTS/embeddings ----
      const recapsBefore = env.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM recaps WHERE branch_id = ?', [branchId])?.c ?? 0;
      const rebuild = await env.api('POST', '/api/maintenance/rebuild-derived', { bookId });
      expect(rebuild.status).toBe(202);
      const rebuildRun = await waitForRun(env.ctx, rebuild.body.runId, 30000);
      expect(rebuildRun.status).toBe('completed');
      const rr = rebuildRun.result as any;
      expect(rr.revisions).toBeGreaterThanOrEqual(4);
      expect(rr.chunks).toBeGreaterThan(0);
      expect(rr.embedJobs).toBeGreaterThanOrEqual(3);
      expect(env.ctx.db.all('SELECT * FROM recaps')).toHaveLength(0);
      await waitForIdle(env.ctx, 30000);
      const afterRet = await env.ctx.services.retrieval.retrieve({ bookId, branchId, cutoff: 4, queries: ['BranchASecret'] });
      expect(afterRet.candidates.some((c) => c.text.includes('BranchASecret'))).toBe(true);
      // Chunk embeddings rebuilt for new chunk IDs
      const newChunkEmbeddings = env.ctx.db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM embeddings e JOIN revision_chunks rc ON rc.id = e.owner_id WHERE e.owner_kind = 'revision_chunk' AND e.book_id = ?",
        [bookId],
      )?.c ?? 0;
      expect(newChunkEmbeddings).toBeGreaterThan(0);
      // Diagnostics healthy
      const diag = (await env.api('GET', '/api/maintenance/diagnostics')).body;
      expect(diag.integrity).toBe('ok');
      expect(diag.foreignKeyViolations).toBe(0);
    } finally {
      await env.close();
    }
  }, 60000);
});
