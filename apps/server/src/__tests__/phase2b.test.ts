import { describe, expect, test } from 'bun:test';
import { unzipSync, strFromU8 } from 'fflate';
import { hashRecordOrAbsent, deriveDocFields, canonicalHash } from '@bookwriter/core';
import { nowMs, uuidv7 } from '@bookwriter/shared';
import { createTestEnv, configureMockProfiles, createCanonBook, waitForRun, sleep } from '../test-helpers';
import type { TestEnv } from '../test-helpers';

async function contentChapter(env: TestEnv, opts: { title?: string; blocks?: any[]; empty?: boolean } = {}) {
  const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: opts.title ?? 'Memory Book' });
  await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open the sealed gate before the Lantern Order stops her.' });
  const ch = (
    await env.api('POST', `${base}/chapters`, {
      text: 'Mara Voss reaches Ashfall Citadel with the Sealed Key while Ilyan Corr watches from the shadows.',
    })
  ).body.chapter;
  let revision: any = null;
  let doc: any[] = [];
  if (!opts.empty) {
    doc =
      opts.blocks ??
      [
        { id: 'blk-1', type: 'paragraph', content: [{ type: 'text', text: 'Mara Voss walked into Ashfall Citadel with the Sealed Key hidden in her coat.' }] },
        { id: 'blk-2', type: 'paragraph', content: [{ type: 'text', text: 'Ilyan Corr waited by the lantern, watching the gate and the Lantern Order guards.' }] },
        { id: 'blk-3', type: 'paragraph', content: [{ type: 'text', text: 'The Law of Silence hung over the market like a held breath.' }] },
      ];
    const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: doc });
    expect(save.status).toBe(201);
    revision = save.body.revision;
  }
  return { bookId, branchId, base, chapter: ch, revision, doc };
}

async function refreshMemory(env: TestEnv, base: string, chapterId: string) {
  const res = await env.api('POST', `${base}/chapters/${chapterId}/memory/refresh`, {});
  expect(res.status).toBe(202);
  const runs = [];
  for (const j of res.body.jobs) {
    runs.push(await waitForRun(env.ctx, j.runId, 15000));
  }
  return { jobs: res.body.jobs, runs, summaryRun: runs.find((r: any) => r.task === 'chapter_summary') as any, extractionRun: runs.find((r: any) => r.task === 'canon_extraction') as any };
}

describe('Phase 2B — memory pass, canon extraction, review, mentions, EPUB', () => {
  test('memory refresh: summary + extraction artifacts, change set diffs, accept/reject with as-of canon effects, mentions', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base, chapter, revision } = await contentChapter(env);
      const { jobs, summaryRun, extractionRun } = await refreshMemory(env, base, chapter.id);
      expect(jobs.map((j: any) => j.task).sort()).toEqual(['canon_extraction', 'chapter_summary']);
      expect(summaryRun.status).toBe('completed');
      expect((summaryRun.result as any).revisionId).toBe(revision.id);
      expect((summaryRun.result as any).summary.length).toBeGreaterThan(40);
      expect((summaryRun.contextManifest as any).cutoff).toBe(0);
      // revision_memories row with scenes referencing block IDs
      const memRow = env.ctx.db.get<any>('SELECT * FROM revision_memories WHERE revision_id = ?', [revision.id]);
      expect(memRow).toBeTruthy();
      const scenes = JSON.parse(memRow.scenes_json);
      expect(scenes.length).toBeGreaterThan(0);
      expect(scenes.some((s: any) => s.blockIds.includes('blk-1'))).toBe(true);
      // Extraction results
      expect(extractionRun.status).toBe('completed');
      const ext = extractionRun.result as any;
      expect(ext.changeSetId).toBeTruthy();
      expect(ext.mentionsCreated).toBeGreaterThan(0);
      const cs = (await env.api('GET', `/api/change-sets/${ext.changeSetId}`)).body.changeSet;
      expect(cs.scope).toBe('chapter_canon');
      expect(cs.chapterId).toBe(chapter.id);
      expect(cs.targetPos).toBe(1);
      expect(cs.baseRevisionId).toBe(revision.id);
      expect(cs.status).toBe('pending');
      const kinds = new Set(cs.changes.map((c: any) => `${c.targetKind}:${c.op}`));
      expect(kinds.has('entity:update')).toBe(true);
      expect(kinds.has('entity:add')).toBe(true);
      expect(kinds.has('relation:add')).toBe(true);
      expect(kinds.has('timeline_event:add')).toBe(true);
      expect(kinds.has('thread:add')).toBe(true);
      expect(kinds.has('thread:update')).toBe(true);
      for (const c of cs.changes) {
        expect(Array.isArray(c.diffs)).toBe(true);
        if (c.op !== 'add') expect(c.diffs.length).toBeGreaterThan(0);
      }
      // Chapter memory status
      const memStatus = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(memStatus.state).toBe('needs_review');
      expect(memStatus.summary).toBe(memRow.summary);
      expect(memStatus.pendingChangeSets).toBe(1);
      expect(memStatus.activeRevisionId).toBe(revision.id);
      // Chapter mentions active revision
      const mentions = (await env.api('GET', `${base}/chapters/${chapter.id}/mentions`)).body.mentions;
      expect(mentions.length).toBeGreaterThan(0);
      const autoMara = mentions.find((m: any) => m.mentionText === 'Mara Voss' && m.status === 'auto');
      expect(autoMara).toBeTruthy();
      expect(autoMara.method).toBe('alias_rule');
      expect(autoMara.confidence).toBe(1);
      expect(autoMara.entity.name).toBe('Mara Voss');
      // Add a pending mention manually in DB to exercise review inbox/confirm/reject flows
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const keyEnt = world.entities.find((e: any) => e.name === 'The Sealed Key');
      const pendingId = uuidv7();
      const now = nowMs();
      env.ctx.db.run(
        `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'blk-1', 0, 4, 'Mara', ?, 0.62, 'llm_extraction', 'pending', ?)`,
        [pendingId, bookId, branchId, chapter.id, revision.id, mara.id, now],
      );
      let inbox = (await env.api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`)).body;
      expect(inbox.changeSets.some((s: any) => s.id === cs.id && s.pendingCount > 0)).toBe(true);
      expect(inbox.mentions.some((m: any) => m.id === pendingId)).toBe(true);
      const confirm = await env.api('POST', `/api/mentions/${pendingId}/confirm`, { entityId: mara.id });
      expect(confirm.body.mention.status).toBe('confirmed');
      expect(confirm.body.mention.entityId).toBe(mara.id);
      inbox = (await env.api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`)).body;
      expect(inbox.mentions.some((m: any) => m.id === pendingId)).toBe(false);
      const pending2 = uuidv7();
      env.ctx.db.run(
        `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'blk-3', 4, 15, 'Silence', ?, 0.55, 'llm_extraction', 'pending', ?)`,
        [pending2, bookId, branchId, chapter.id, revision.id, mara.id, now],
      );
      const rejMention = await env.api('POST', `/api/mentions/${pending2}/reject`);
      expect(rejMention.body.mention.status).toBe('rejected');
      // Manual mention creation
      const manual = await env.api('POST', `${base}/chapters/${chapter.id}/mentions`, { blockId: 'blk-1', startOffset: 47, endOffset: 57, mentionText: 'Sealed Key', entityId: keyEnt.id });
      expect(manual.status).toBe(201);
      expect(manual.body.mention).toMatchObject({ method: 'user', status: 'confirmed', entityId: keyEnt.id });
      // Span must actually match the selected text.
      expect((await env.api('POST', `${base}/chapters/${chapter.id}/mentions`, { blockId: 'blk-1', startOffset: 47, endOffset: 57, mentionText: 'Wrong', entityId: keyEnt.id })).status).toBe(400);
      expect((await env.api('POST', `${base}/chapters/${chapter.id}/mentions`, { blockId: 'blk-1', startOffset: 500, endOffset: 510, mentionText: 'x', entityId: keyEnt.id })).status).toBe(400);
      // Dependency rule: rejecting the entity add makes accepting the dependent relation fail
      const entityAdd = cs.changes.find((c: any) => c.targetKind === 'entity' && c.op === 'add');
      const relationAdd = cs.changes.find((c: any) => c.targetKind === 'relation' && c.op === 'add');
      const timelineAdd = cs.changes.find((c: any) => c.targetKind === 'timeline_event' && c.op === 'add');
      const entityUpdate = cs.changes.find((c: any) => c.targetKind === 'entity' && c.op === 'update');
      const targetEnt = world.entities.find((e: any) => e.id === entityUpdate.targetId);
      const beforeAcceptSummary = targetEnt.summary;
      // Reject one change (timeline event) -> partially accepted; accept rest atomically
      const rejectFirst = await env.api('POST', `/api/change-sets/${cs.id}/changes/${timelineAdd.id}/reject`);
      expect(rejectFirst.status).toBe(200);
      expect(rejectFirst.body.changeSet.status).toBe('partially_accepted');
      const acceptRest = await env.api('POST', `/api/change-sets/${cs.id}/accept`);
      expect(acceptRest.status).toBe(200);
      expect(acceptRest.body.changeSet.status).toBe('partially_accepted');
      // No pending changes remain; set not fully accepted because one rejected
      expect(acceptRest.body.changeSet.changes.every((c: any) => c.status !== 'pending')).toBe(true);
      // Rejected timeline event was NOT applied; accepted entity add was applied at pos 1 only
      const canon0 = env.ctx.services.world.canonEntitiesAt(branchId, 0);
      const canon1 = env.ctx.services.world.canonEntitiesAt(branchId, 1);
      expect(canon0.some((e: any) => e.id === entityAdd.targetId)).toBe(false);
      expect(canon1.some((e: any) => e.id === entityAdd.targetId)).toBe(true);
      // Entity update applied at position 1, not visible at cutoff 0
      const maraAt0 = canon0.find((e: any) => e.id === entityUpdate.targetId)!;
      const maraAt1 = canon1.find((e: any) => e.id === entityUpdate.targetId)!;
      expect(maraAt0.summary).toBe(beforeAcceptSummary);
      expect(maraAt1.summary).not.toBe(beforeAcceptSummary);
      expect(maraAt1.summary).toBe(entityUpdate.after.summary);
      expect(maraAt1.effectivePos).toBe(1);
      expect(maraAt1.sourceKind).toBe('ai_chapter_change');
      // Applied change stores resulting_version_id and version links change_id
      const updatedChange = (await env.api('GET', `/api/change-sets/${cs.id}`)).body.changeSet.changes.find((c: any) => c.id === entityUpdate.id);
      expect(updatedChange.status).toBe('accepted');
      expect(updatedChange.resultingVersionId).toBeTruthy();
      const versionRow = env.ctx.db.get<any>('SELECT * FROM entity_versions WHERE branch_id = ? AND id = ?', [branchId, updatedChange.resultingVersionId]);
      expect(versionRow.change_id).toBe(entityUpdate.id);
      expect(versionRow.effective_pos).toBe(1);
      // Thread updates visible as-of 1; thread add introduced at 1; timeline event at 1
      const threadAdd = cs.changes.find((c: any) => c.targetKind === 'thread' && c.op === 'add');
      const threadsAt0 = env.ctx.services.world.threadsAsOf(branchId, 0, true);
      const threadsAt1 = env.ctx.services.world.threadsAsOf(branchId, 1, true);
      expect(threadsAt0.some((t: any) => t.id === threadAdd.targetId)).toBe(false);
      expect(threadsAt1.some((t: any) => t.id === threadAdd.targetId && t.title === threadAdd.after.title)).toBe(true);
      const events0 = env.ctx.services.world.timelineEventsAsOf(branchId, 0);
      const events1 = env.ctx.services.world.timelineEventsAsOf(branchId, 1);
      expect(events0.some((e: any) => e.id === timelineAdd.targetId)).toBe(false);
      expect(events1.some((e: any) => e.id === timelineAdd.targetId)).toBe(false);
      // FTS index includes the new canon version
      const ftsCount = env.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM fts_entities WHERE branch_id = ?', [branchId])?.c ?? 0;
      expect(ftsCount).toBeGreaterThan(canon1.length);
      // Memory now current (accepted/rejected all changes, mentions decided)
      const memAfter = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(memAfter.pendingChangeSets).toBe(0);
      expect(memAfter.pendingMentions).toBe(0);
      expect(memAfter.state).toBe('current');
    } finally {
      await env.close();
    }
  });

  test('review inbox aggregates stale memory and pending edit proposals', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base, chapter } = await contentChapter(env, { empty: true });
      // Fresh chapter with content but no memory -> stale memory entry
      await env.api('POST', `${base}/chapters/${chapter.id}/revisions`, { docJson: [{ id: 'p1', type: 'paragraph', content: [{ type: 'text', text: 'A chapter without memory.' }] }] });
      // Pending edit proposal via draft
      const draft = await env.api('POST', `${base}/chapters/${chapter.id}/draft`, {});
      await waitForRun(env.ctx, draft.body.runId);
      const inbox = (await env.api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`)).body;
      expect(inbox.staleMemories.some((s: any) => s.chapterId === chapter.id)).toBe(true);
      expect(inbox.editProposals.some((p: any) => p.chapterId === chapter.id && p.kind === 'full_draft' && p.stale === false)).toBe(true);
      expect(inbox.counts.staleMemories).toBeGreaterThanOrEqual(1);
      expect(inbox.counts.editProposals).toBeGreaterThanOrEqual(1);
    } finally {
      await env.close();
    }
  });

  test('extraction server-side validation: locked fields stripped, low-confidence dropped, conflicts, locked rejection, whole-set atomic rollback, profile/timeline/thread application', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Extraction Book' });
      // Lock Mara summary before any chapters -> applies at base pos 0 so it is visible at cutoff 0
      let world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const locked = await env.api('PATCH', `${base}/entities/${mara.id}`, { lockedFields: ['summary'] });
      expect(locked.body.entity.effectivePos).toBe(0);
      const ch = (await env.api('POST', `${base}/chapters`, { text: 'Mara Voss enters the Hollow Vault.' })).body.chapter;
      const save = await env.api('POST', `${base}/chapters/${ch.id}/revisions`, { docJson: [{ id: 'blk-1', type: 'paragraph', content: [{ type: 'text', text: 'Mara Voss stepped into the Hollow Vault beneath Ashfall Citadel.' }] }] });
      const revisionId = save.body.revision.id;
      const summaryBefore = env.ctx.services.world.getEntityView(branchId, mara.id).summary;
      // Craft extraction with locked patch, low-confidence add, relation, thread open, timeline event, profile update
      const extraction = {
        mentions: [],
        timelineEvents: [{ title: 'Mara enters the vault', summary: 'She descends beneath the citadel.', participants: [mara.id], details: {} }],
        threadUpdates: [{ action: 'open', title: 'The Hollow Vault', description: 'What sleeps beneath the city?' }],
        canonChanges: [
          { targetKind: 'entity', op: 'update', targetId: mara.id, after: { summary: 'LOCKED OVERWRITE', details: { goals: 'Find the vault truth.', personality: 'Steady under pressure.' } }, rationale: 'growth', confidence: 0.9, excerpt: '' },
          { targetKind: 'entity', op: 'add', tempId: 'new:low', after: { type: 'lore', name: 'Low Confidence Lore', aliases: [], summary: 'Should be dropped.', details: {} }, rationale: 'weak', confidence: 0.2, excerpt: '' },
          { targetKind: 'entity', op: 'add', tempId: 'new:1', after: { type: 'lore', name: 'Vault Echo', aliases: [], summary: 'A voice in the vault.', details: { facts: 'It knows names.' } }, rationale: 'introduced', confidence: 0.8, excerpt: '' },
          { targetKind: 'relation', op: 'add', tempId: 'rel:1', after: { from: mara.id, to: 'new:1', kind: 'knows', description: 'Mara hears the echo.' }, rationale: 'connection', confidence: 0.8, excerpt: '' },
        ],
      };
      const processed = await env.ctx.services.memory.processExtraction({ bookId, branchId, chapter: ch, revisionId, extraction: extraction as any, runId: uuidv7() });
      expect(processed.changeSetId).toBeTruthy();
      expect(processed.dropped.some((d) => d.reason.includes('Low-confidence'))).toBe(true);
      expect(processed.notes.some((n) => n.includes('Locked') && n.includes('summary'))).toBe(true);
      const cs = (await env.api('GET', `/api/change-sets/${processed.changeSetId}`)).body.changeSet;
      const updateChange = cs.changes.find((c: any) => c.targetKind === 'entity' && c.op === 'update');
      expect(updateChange.after.summary).toBe(summaryBefore);
      expect(updateChange.after.details.goals).toBe('Find the vault truth.');
      expect(updateChange.diffs.some((d: any) => d.path === 'summary')).toBe(false);
      // No low-confidence add entity present
      expect(cs.changes.some((c: any) => c.targetKind === 'entity' && c.op === 'add' && c.after.name === 'Low Confidence Lore')).toBe(false);
      // Locked rejection at acceptance: craft change with correct base hash but violating locked summary
      const beforePayload = JSON.parse(updateChange.beforeJson);
      const currentBefore = env.ctx.services.changeSets.resolveBaseline('chapter_canon', branchId, 'entity', mara.id, 0);
      expect(canonicalHash(beforePayload)).toBe(canonicalHash(currentBefore));
      const badSetId = uuidv7();
      const badChangeId = uuidv7();
      const badAfter = { ...beforePayload, summary: 'LOCKED VIOLATION' };
      const now = nowMs();
      env.ctx.db.tx(() => {
        env.ctx.db.run("INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, status, summary, created_at) VALUES (?, ?, ?, ?, 'chapter_canon', 1, ?, 'pending', 'bad', ?)", [badSetId, bookId, branchId, ch.id, revisionId, now]);
        env.ctx.db.run(
          "INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 1, 'update', 'entity', ?, ?, ?, ?, 'pending', ?)",
          [badChangeId, badSetId, mara.id, JSON.stringify(beforePayload), JSON.stringify(badAfter), hashRecordOrAbsent(currentBefore), now],
        );
      });
      const lockedAccept = await env.api('POST', `/api/change-sets/${badSetId}/changes/${badChangeId}/accept`);
      expect(lockedAccept.status).toBe(409);
      expect(lockedAccept.body.error.code).toBe('locked_field');
      expect(env.ctx.services.world.getEntityView(branchId, mara.id).summary).toBe(summaryBefore);
      // Conflict acceptance: stale base hash -> 409 conflict_stale, status conflict
      const conflictChangeId = uuidv7();
      env.ctx.db.tx(() => {
        env.ctx.db.run("INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 2, 'update', 'entity', ?, ?, ?, ?, 'pending', ?)", [conflictChangeId, badSetId, mara.id, JSON.stringify(beforePayload), JSON.stringify({ ...beforePayload, details: { ...beforePayload.details, goals: 'Other goal' } }), hashRecordOrAbsent({ different: true }), now]);
      });
      const conflictAccept = await env.api('POST', `/api/change-sets/${badSetId}/changes/${conflictChangeId}/accept`);
      expect(conflictAccept.status).toBe(409);
      expect(conflictAccept.body.error.code).toBe('conflict_stale');
      const badSetAfter = (await env.api('GET', `/api/change-sets/${badSetId}`)).body.changeSet;
      expect(badSetAfter.changes.find((c: any) => c.id === conflictChangeId).status).toBe('conflict');
      // Whole-set rollback on conflict: one valid add + one conflicting update -> nothing applied
      const rbSetId = uuidv7();
      const addId = uuidv7();
      const addAfter = { type: 'lore', name: 'Rollback Lore', aliases: [], summary: 'Should not persist yet.', details: {}, lockedFields: [] };
      const newAddTarget = uuidv7();
      env.ctx.db.tx(() => {
        env.ctx.db.run("INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, status, summary, created_at) VALUES (?, ?, ?, ?, 'chapter_canon', 1, ?, 'pending', 'rollback', ?)", [rbSetId, bookId, branchId, ch.id, revisionId, now]);
        env.ctx.db.run("INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 1, 'add', 'entity', ?, NULL, ?, ?, 'pending', ?)", [addId, rbSetId, newAddTarget, JSON.stringify(addAfter), hashRecordOrAbsent(null), now]);
        env.ctx.db.run("INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 2, 'update', 'entity', ?, ?, ?, ?, 'pending', ?)", [uuidv7(), rbSetId, mara.id, JSON.stringify(beforePayload), JSON.stringify(beforePayload), hashRecordOrAbsent({ different: true }), now]);
      });
      const rb = await env.api('POST', `/api/change-sets/${rbSetId}/accept`);
      expect(rb.status).toBe(409);
      expect(rb.body.error.code).toBe('conflict_stale');
      // Nothing applied: rollback lore not in entities, valid add change still pending, conflict marked
      expect(env.ctx.db.get('SELECT 1 AS x FROM entities WHERE branch_id = ? AND id = ?', [branchId, newAddTarget])).toBeNull();
      const rbSet = (await env.api('GET', `/api/change-sets/${rbSetId}`)).body.changeSet;
      expect(rbSet.changes.find((c: any) => c.id === addId).status).toBe('pending');
      expect(rbSet.changes.filter((c: any) => c.status === 'conflict')).toHaveLength(1);
      // Accept legitimate extraction set: locked summary unchanged, details goals updated; profile/timeline/thread tests
      const legitAccept = await env.api('POST', `/api/change-sets/${processed.changeSetId}/accept`);
      expect(legitAccept.status).toBe(200);
      const maraAt1 = env.ctx.services.world.canonEntitiesAt(branchId, 1).find((e: any) => e.id === mara.id)!;
      expect(maraAt1.summary).toBe(summaryBefore);
      expect(maraAt1.details.goals).toBe('Find the vault truth.');
      expect(maraAt1.lockedFields).toEqual(['summary']);
      expect(maraAt1.effectivePos).toBe(1);
      const entitiesAt1 = env.ctx.services.world.canonEntitiesAt(branchId, 1);
      const vaultEcho = entitiesAt1.find((e: any) => e.name === 'Vault Echo')!;
      expect(vaultEcho).toBeTruthy();
      expect(vaultEcho.type).toBe('lore');
      expect(entitiesAt1.some((e: any) => e.id === newAddTarget)).toBe(false);
      const relAt1 = env.ctx.services.world.relationsAsOf(branchId, 1, true);
      expect(relAt1.some((r: any) => r.fromEntityId === mara.id && r.toEntityId === vaultEcho.id && r.kind === 'knows' && r.effectivePos === 1)).toBe(true);
      const threadsAt1 = env.ctx.services.world.threadsAsOf(branchId, 1, true);
      expect(threadsAt1.some((t: any) => t.title === 'The Hollow Vault' && t.introducedPos === 1 && t.state === 'open')).toBe(true);
      const eventsAt1 = env.ctx.services.world.timelineEventsAsOf(branchId, 1);
      expect(eventsAt1.some((e: any) => e.title === 'Mara enters the vault' && e.position === 1)).toBe(true);
      // Profile change via change set creates a profile version at target pos
      const profBefore = env.ctx.services.world.getProfileAt(branchId, 0)!;
      const profAfterPayload = { summary: 'Updated world after chapter one.', genre: profBefore.genre, tone: profBefore.tone };
      const profSetId = uuidv7();
      const profChangeId = uuidv7();
      env.ctx.db.tx(() => {
        env.ctx.db.run("INSERT INTO change_sets (id, book_id, branch_id, chapter_id, scope, target_pos, base_revision_id, status, summary, created_at) VALUES (?, ?, ?, ?, 'chapter_canon', 1, ?, 'pending', 'profile', ?)", [profSetId, bookId, branchId, ch.id, revisionId, now]);
        env.ctx.db.run("INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 1, 'update', 'world_profile', ?, ?, ?, ?, 'pending', ?)", [profChangeId, profSetId, branchId, JSON.stringify(profBefore), JSON.stringify(profAfterPayload), hashRecordOrAbsent(profBefore), now]);
      });
      expect((await env.api('POST', `/api/change-sets/${profSetId}/accept`)).status).toBe(200);
      expect(env.ctx.services.world.getProfileAt(branchId, 0)?.summary).toBe(profBefore.summary);
      expect(env.ctx.services.world.getProfileAt(branchId, 1)?.summary).toBe('Updated world after chapter one.');
    } finally {
      await env.close();
    }
  });

  test('stale memory and pending change set superseding on new revision; restore reuses cached memory; refresh creates new base set', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { base, chapter, revision } = await contentChapter(env);
      const first = await refreshMemory(env, base, chapter.id);
      expect(first.summaryRun.status).toBe('completed');
      const cs1Id = (first.extractionRun.result as any).changeSetId;
      expect(cs1Id).toBeTruthy();
      expect((await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory.state).toBe('needs_review');
      // Save a new revision -> pending old change set superseded, memory becomes stale
      const active = (await env.api('GET', `${base}/chapters/${chapter.id}`)).body.chapter.activeRevision;
      const editedDoc = [...active.docJson, { id: 'blk-new', type: 'paragraph', content: [{ type: 'text', text: 'A new paragraph changes the chapter.' }] }];
      const save2 = await env.api('POST', `${base}/chapters/${chapter.id}/revisions`, { docJson: editedDoc });
      expect(save2.body.created).toBe(true);
      const cs1 = (await env.api('GET', `/api/change-sets/${cs1Id}`)).body.changeSet;
      expect(cs1.status).toBe('superseded');
      expect(cs1.changes.every((c: any) => c.status === 'superseded' || c.status === 'pending' ? c.status === 'superseded' : true)).toBe(true);
      const memStale = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(memStale.state).toBe('stale');
      expect(memStale.staleMemory).toBe(true);
      expect(memStale.pendingChangeSets).toBe(0);
      // Old pending set cannot be accepted
      expect((await env.api('POST', `/api/change-sets/${cs1Id}/accept`)).status).toBe(409);
      // Mentions active revision are now empty; revision=all keeps history
      expect((await env.api('GET', `${base}/chapters/${chapter.id}/mentions`)).body.mentions).toHaveLength(0);
      expect((await env.api('GET', `${base}/chapters/${chapter.id}/mentions?revision=all`)).body.mentions.length).toBeGreaterThan(0);
      // Refresh memory on new revision -> new summary + new change set with baseRevisionId = new active revision
      const second = await refreshMemory(env, base, chapter.id);
      expect(second.summaryRun.status).toBe('completed');
      const cs2Id = (second.extractionRun.result as any).changeSetId;
      expect(cs2Id).toBeTruthy();
      expect(cs2Id).not.toBe(cs1Id);
      const cs2 = (await env.api('GET', `/api/change-sets/${cs2Id}`)).body.changeSet;
      expect(cs2.baseRevisionId).toBe(save2.body.revision.id);
      const mem2 = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(mem2.state).toBe('needs_review');
      expect(mem2.activeRevisionId).toBe(save2.body.revision.id);
      // Restore original revision R1 -> new revision R3 with same content hash; cached memory is reused
      const restored = await env.api('POST', `${base}/chapters/${chapter.id}/restore-revision`, { revisionId: revision.id });
      expect(restored.status).toBe(200);
      const r3 = restored.body.revision.id;
      expect(r3).not.toBe(revision.id);
      // cs2 superseded by new active revision
      expect((await env.api('GET', `/api/change-sets/${cs2Id}`)).body.changeSet.status).toBe('superseded');
      const memRestored = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(memRestored.activeRevisionId).toBe(r3);
      expect(memRestored.hasMemory).toBe(true);
      expect(memRestored.staleMemory).toBe(false);
      const memRowR3 = env.ctx.db.get<any>('SELECT summary FROM revision_memories WHERE revision_id = ?', [revision.id]);
      expect(memRestored.summary).toBe(memRowR3.summary);
      expect(memRestored.state).toBe('current');
      expect(env.ctx.db.get<any>('SELECT revision_id FROM revision_memories WHERE revision_id = ?', [r3])).toBeTruthy();
    } finally {
      await env.close();
    }
  });

  test('memory partial failure tolerance: summary fails while extraction succeeds, then retry repairs', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base, chapter } = await contentChapter(env);
      const profiles = env.ctx.services.settings.listModelProfiles();
      // Make chapter_summary fail; keep canon_extraction working
      const modified = profiles.map((p: any) => (p.task === 'chapter_summary' ? { ...p, model: 'mock-text-fail' } : p));
      env.ctx.services.settings.putModelProfiles(modified);
      const res = await env.api('POST', `${base}/chapters/${chapter.id}/memory/refresh`, {});
      expect(res.status).toBe(202);
      const runs: any[] = [];
      for (const j of res.body.jobs) runs.push(await waitForRun(env.ctx, j.runId));
      const summaryRun = runs.find((r: any) => r.task === 'chapter_summary');
      const extractionRun = runs.find((r: any) => r.task === 'canon_extraction');
      expect(summaryRun.status).toBe('failed');
      expect((summaryRun.error as any).code).toBe('provider_unreachable');
      expect(extractionRun.status).toBe('completed');
      expect((extractionRun.result as any).changeSetId).toBeTruthy();
      const mem = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(mem.state).toBe('failed');
      expect(mem.summary).toBeNull();
      expect(mem.lastFailedRun?.task).toBe('chapter_summary');
      // Succeeded extraction artifact still valid in Review Inbox
      const inbox = (await env.api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`)).body;
      expect(inbox.changeSets.some((s: any) => s.id === (extractionRun.result as any).changeSetId)).toBe(true);
      // Retry after fixing profile
      env.ctx.services.settings.putModelProfiles(profiles);
      const retry = await refreshMemory(env, base, chapter.id);
      expect(retry.summaryRun.status).toBe('completed');
      expect(retry.extractionRun.status).toBe('completed');
      // Old extraction set for same chapter/base revision was superseded by retry
      const firstSetId = (extractionRun.result as any).changeSetId;
      expect((await env.api('GET', `/api/change-sets/${firstSetId}`)).body.changeSet.status).toBe('superseded');
      const mem2 = (await env.api('GET', `${base}/chapters/${chapter.id}/memory`)).body.memory;
      expect(mem2.state).toBe('needs_review');
      expect(mem2.summary).toBeTruthy();
    } finally {
      await env.close();
    }
  });

  test('EPUB and PDF export: structure, skipped planned chapters, chapter selection, downloads', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base } = await createCanonBook(env, { autoMemory: false, title: 'Export & Book' });
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'An exportable tale.' });
      const ch1 = (await env.api('POST', `${base}/chapters`, { text: 'First chapter.' })).body.chapter;
      await env.api('PATCH', `${base}/chapters/${ch1.id}`, { title: 'The <Gate> & Dawn' });
      const doc1 = [
        { id: 'h1', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Dawn' }] },
        { id: 'p1', type: 'paragraph', content: [{ type: 'text', text: 'The gate stood ' }, { type: 'text', text: 'silent', styles: { italic: true } }, { type: 'text', text: ' in the & mist.' }] },
        { id: 'q1', type: 'quote', content: [{ type: 'text', text: 'Remember the silence.' }] },
        { id: 'd1', type: 'divider' },
        { id: 'l1', type: 'bulletListItem', content: [{ type: 'text', text: 'A list item' }] },
        { id: 'p2', type: 'paragraph', content: [{ type: 'text', text: 'Late paragraph.' }] },
      ];
      await env.api('POST', `${base}/chapters/${ch1.id}/revisions`, { docJson: doc1 });
      const ch2 = (await env.api('POST', `${base}/chapters`, { text: 'Planned but empty.' })).body.chapter;
      const ch3 = (await env.api('POST', `${base}/chapters`, { text: 'Third chapter.' })).body.chapter;
      await env.api('PATCH', `${base}/chapters/${ch3.id}`, { title: 'Third Chapter Title' });
      await env.api('POST', `${base}/chapters/${ch3.id}/revisions`, { docJson: [{ id: 'tp', type: 'paragraph', content: [{ type: 'text', text: 'Third chapter content here.' }] }] });
      // EPUB export with all chapters
      const start = await env.api('POST', `/api/books/${bookId}/export`, { format: 'epub', branchId, includeImages: false, includeCover: false });
      expect(start.status).toBe(202);
      const run = await waitForRun(env.ctx, start.body.runId);
      expect(run.status).toBe('completed');
      const result = run.result as any;
      expect(result.fileName.endsWith('.epub')).toBe(true);
      expect(result.chapters).toBe(2);
      expect(result.warnings.some((w: any) => w.includes('skipped') && w.includes('Chapter 2'))).toBe(true);
      expect(result.downloadUrl).toContain(`/api/books/${bookId}/exports/`);
      // List exports
      const list = (await env.api('GET', `/api/books/${bookId}/exports`)).body.exports;
      expect(list.some((e: any) => e.fileName === result.fileName && e.format === 'epub')).toBe(true);
      // Download and verify zip structure
      const dl = await env.app.request(result.downloadUrl, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-type')).toContain('application/epub+zip');
      const bytes = new Uint8Array(await dl.arrayBuffer());
      expect(bytes.length).toBe(result.sizeBytes);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint32(0, true)).toBe(0x04034b50);
      expect(view.getUint16(8, true)).toBe(0); // stored mimetype
      const files = unzipSync(bytes);
      expect(strFromU8(files['mimetype'])).toBe('application/epub+zip');
      expect(files['META-INF/container.xml']).toBeDefined();
      const opf = strFromU8(files['OEBPS/content.opf']);
      expect(opf).toContain('<dc:title>Export &amp; Book</dc:title>');
      expect(opf).toContain('<dc:creator>Test Author</dc:creator>');
      expect(opf).toContain('<dc:language>en</dc:language>');
      const nav = strFromU8(files['OEBPS/nav.xhtml']);
      expect(nav).toContain('The &lt;Gate&gt; &amp; Dawn');
      expect(nav).toContain('Third Chapter Title');
      const ch1x = strFromU8(files['OEBPS/chapters/ch1.xhtml']);
      expect(ch1x).toContain('The &lt;Gate&gt; &amp; Dawn');
      expect(ch1x).toContain('<em>silent</em>');
      expect(ch1x).not.toContain('<silent>');
      expect(ch1x).toContain('in the &amp; mist.');
      expect(ch1x).toContain('<hr class="scene-break"/>');
      expect(ch1x).toContain('<blockquote>');
      expect(ch1x).toContain('<ul><li>');
      const ch2x = strFromU8(files['OEBPS/chapters/ch2.xhtml']);
      expect(ch2x).toContain('Third chapter content here.');
      expect(files['OEBPS/images/cover.png']).toBeUndefined();
      // Export subset of chapters
      const sub = await env.api('POST', `/api/books/${bookId}/export`, { format: 'epub', branchId, chapterIds: [ch3.id], includeImages: false, includeCover: false });
      const subRun = await waitForRun(env.ctx, sub.body.runId);
      expect(subRun.status).toBe('completed');
      expect((subRun.result as any).chapters).toBe(1);
      const subDl = await env.app.request(`/api/books/${bookId}/exports/${encodeURIComponent((subRun.result as any).fileName)}`, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      const subFiles = unzipSync(new Uint8Array(await subDl.arrayBuffer()));
      const subNav = strFromU8(subFiles['OEBPS/nav.xhtml']);
      expect(subNav).toContain('Third Chapter Title');
      expect(subNav).not.toContain('Dawn');
      // PDF export
      const pdfStart = await env.api('POST', `/api/books/${bookId}/export`, { format: 'pdf', branchId, pageSize: 'a5', includeImages: false, includeCover: false });
      const pdfRun = await waitForRun(env.ctx, pdfStart.body.runId);
      expect(pdfRun.status).toBe('completed');
      const pdfResult = pdfRun.result as any;
      expect(pdfResult.fileName.endsWith('.pdf')).toBe(true);
      expect(pdfResult.chapters).toBe(2);
      const pdfDl = await env.app.request(pdfResult.downloadUrl, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      expect(pdfDl.headers.get('content-type')).toBe('application/pdf');
      const pdfBytes = new Uint8Array(await pdfDl.arrayBuffer());
      expect(strFromU8(pdfBytes.subarray(0, 8))).toBe('%PDF-1.4');
      expect(strFromU8(pdfBytes)).toContain('/MediaBox [0 0 419.53 595.28]');
      // Export with no content chapters in selection fails with validation_failed
      const emptySel = await env.api('POST', `/api/books/${bookId}/export`, { format: 'epub', branchId, chapterIds: [ch2.id], includeImages: false, includeCover: false });
      const emptyRun = await waitForRun(env.ctx, emptySel.body.runId);
      expect(emptyRun.status).toBe('failed');
      expect((emptyRun.error as any).code).toBe('validation_failed');
      // Export path guard rejects traversal-ish names
      const bad = await env.api('GET', `/api/books/${bookId}/exports/..%2F..%2Flibrary.db`);
      expect([400, 404]).toContain(bad.status);
    } finally {
      await env.close();
    }
  });
});
