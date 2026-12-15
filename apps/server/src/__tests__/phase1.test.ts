import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { AppError, nowMs, uuidv7 } from '@bookwriter/shared';
import { hashRecordOrAbsent } from '@bookwriter/core';
import { createTestEnv, configureMockProfiles, waitForRun, waitForJob, sleep } from '../test-helpers';
import type { TestEnv } from '../test-helpers';

async function createBookApi(env: TestEnv, title = 'Ashen Reach') {
  const res = await env.api('POST', '/api/books', { title, authorName: 'Test Author' });
  expect(res.status).toBe(201);
  const book = res.body.book;
  return { book, bookId: book.id as string, branchId: book.branches[0].id as string };
}

async function seedWorld(env: TestEnv, title = 'Ashen Reach') {
  configureMockProfiles(env.ctx);
  const { bookId, branchId } = await createBookApi(env, title);
  const start = await env.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, { seedText: 'A sealed gate beneath a dying empire', guidance: { genre: 'fantasy', tone: 'grim', characterCount: 3 } });
  expect(start.status).toBe(202);
  const run = await waitForRun(env.ctx, start.body.runId);
  expect(run.status).toBe('completed');
  return { bookId, branchId, run, ...start.body };
}

describe('Phase 1 — world seed, staging, canon', () => {
  test('world seed streams items, persists proposed staging rows only, never canon', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      configureMockProfiles(env.ctx);
      const { bookId, branchId } = await createBookApi(env);
      const empty = await env.api('GET', `/api/books/${bookId}/branches/${branchId}/world`);
      expect(empty.body.world.mode).toBe('draft');
      expect(empty.body.world.entities).toHaveLength(0);

      const start = await env.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, {
        seedText: 'A sealed gate beneath a dying empire',
        guidance: { genre: 'fantasy', tone: 'grim', characterCount: 3, locationCount: 2, factionCount: 1 },
      });
      expect(start.status).toBe(202);
      const run = await waitForRun(env.ctx, start.body.runId);
      expect(run.status).toBe('completed');
      expect((run.result as any).entities).toBeGreaterThan(0);
      const events = env.ctx.hub.eventsSince(start.body.runId, 0);
      expect(events.some((e) => e.type === 'run.item')).toBe(true);
      expect(events[events.length - 1].type).toBe('run.completed');
      // Manifest persisted with cutoff/notes
      expect(run.contextManifest.version).toBe(1);
      expect((run.contextManifest as any).task).toBe('world_seed');

      const world = (await env.api('GET', `/api/books/${bookId}/branches/${branchId}/world`)).body.world;
      expect(world.mode).toBe('draft');
      expect(world.profile.summary.length).toBeGreaterThan(20);
      expect(world.profile.seedText).toContain('sealed gate');
      expect(world.entities.length).toBeGreaterThanOrEqual(4);
      expect(world.entities.every((e: any) => e.status === 'proposed')).toBe(true);
      expect(world.relations.length).toBeGreaterThan(0);
      expect(world.threads.length).toBeGreaterThanOrEqual(2);
      expect(world.threads.every((t: any) => t.state === 'open' && t.canonStatus === 'proposed')).toBe(true);
      // All versions are proposed at effective_pos 0; no canon rows and no FTS entities
      const statuses = env.ctx.db.all<any>('SELECT DISTINCT status FROM entity_versions WHERE branch_id = ?', [branchId]).map((r) => r.status);
      expect(statuses).toEqual(['proposed']);
      expect(env.ctx.db.all('SELECT * FROM fts_entities WHERE branch_id = ?', [branchId])).toHaveLength(0);
      expect(env.ctx.services.world.canonEntitiesAt(branchId, 0)).toHaveLength(0);

      // Seeding again on non-empty staging is refused
      const again = await env.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, { seedText: 'x' });
      expect(again.status).toBe(409);
      // Invalid input rejected
      const bad = await env.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, { seedText: 123 });
      expect(bad.status).toBe(400);
    } finally {
      await env.close();
    }
  });

  test('world seed failure/invalid output scenario creates no staging rows', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      configureMockProfiles(env.ctx, { textModel: 'mock-text-repair-once' });
      const { bookId, branchId } = await createBookApi(env);
      const start = await env.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, { seedText: 'test' });
      const run = await waitForRun(env.ctx, start.body.runId);
      expect(run.status).toBe('completed');
      expect(run.validation?.attempts).toBe(1);
      expect((run.result as any).entities).toBeGreaterThan(0);
      // repair-once model: first pass invalid, repair succeeds -> final world exists
      const world = (await env.api('GET', `/api/books/${bookId}/branches/${branchId}/world`)).body.world;
      expect(world.entities.length).toBeGreaterThan(0);
    } finally {
      await env.close();
    }
    // always-invalid yields invalid_output with raw output retained and no rows
    const env2 = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      configureMockProfiles(env2.ctx, { textModel: 'mock-text-always-invalid' });
      const { bookId, branchId } = await createBookApi(env2);
      const start = await env2.api('POST', `/api/books/${bookId}/branches/${branchId}/world/seed`, { seedText: 'test' });
      const run = await waitForRun(env2.ctx, start.body.runId);
      expect(run.status).toBe('failed');
      expect((run.error as any).code).toBe('invalid_output');
      expect(run.outputText).toBeTruthy();
      expect(run.validation?.ok).toBe(false);
      const world = (await env2.api('GET', `/api/books/${bookId}/branches/${branchId}/world`)).body.world;
      expect(world.entities).toHaveLength(0);
      expect(world.profile.summary).toBe('');
    } finally {
      await env2.close();
    }
  });

  test('staging edits, locks, relations, threads, profile and duplicates', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      expect(mara).toBeTruthy();
      // Edit with lock
      const patched = await env.api('PATCH', `${base}/entities/${mara.id}`, {
        summary: 'Updated summary for Mara.',
        lockedFields: ['summary', 'details.appearance'],
      });
      expect(patched.status).toBe(200);
      expect(patched.body.entity.summary).toBe('Updated summary for Mara.');
      expect(patched.body.entity.lockedFields).toEqual(['summary', 'details.appearance']);
      expect(patched.body.entity.versionNo).toBe(2);
      // Old version retained immutably
      const versions = env.ctx.db.all<any>('SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? ORDER BY version_no', [branchId, mara.id]);
      expect(versions).toHaveLength(2);
      expect(versions[0].summary).not.toBe('Updated summary for Mara.');
      expect(versions.every((v) => v.status === 'proposed' && v.effective_pos === 0)).toBe(true);
      // Create entity + relation + thread + profile edit
      const created = await env.api('POST', `${base}/entities`, { type: 'character', name: 'Tamsin Vale', aliases: ['The Lamplighter', 'the lamplighter'], summary: 'A lamplighter.', details: { personality: 'Watchful' } });
      expect(created.status).toBe(201);
      const tamsin = created.body.entity;
      expect(tamsin.aliases).toEqual(['The Lamplighter']);
      const rel = await env.api('POST', `${base}/relations`, { fromEntityId: tamsin.id, toEntityId: mara.id, kind: 'knows', description: 'Old friends.' });
      expect(rel.status).toBe(201);
      const relPatched = await env.api('PATCH', `${base}/relations/${rel.body.relation.id}`, { description: 'Old friends with secrets.' });
      expect(relPatched.body.relation.description).toBe('Old friends with secrets.');
      expect(relPatched.body.relation.id).toBe(rel.body.relation.id);
      const thread = await env.api('POST', `${base}/threads`, { title: 'The Lamplighter List', description: 'Names to watch.' });
      expect(thread.status).toBe(201);
      const threadPatched = await env.api('PATCH', `${base}/threads/${thread.body.thread.id}`, { description: 'Names to watch closely.', state: 'open' });
      expect(threadPatched.body.thread.description).toBe('Names to watch closely.');
      const prof = await env.api('PATCH', `${base}/profile`, { genre: 'dark fantasy', tone: 'ominous' });
      expect(prof.body.profile.genre).toBe('dark fantasy');
      // Duplicate alias detection
      const dup = await env.api('POST', `${base}/entities`, { type: 'other', name: 'The Grey Fox', summary: 'Someone who claims the alias.' });
      expect(dup.status).toBe(201);
      const world2 = (await env.api('GET', `${base}/world`)).body.world;
      expect(world2.duplicates.some((d: any) => d.entityIds.includes(mara.id) && d.entityIds.includes(dup.body.entity.id))).toBe(true);
      // Delete an entity -> staging relations touching it removed, version status deleted
      const delRel = await env.api('POST', `${base}/relations`, { fromEntityId: dup.body.entity.id, toEntityId: tamsin.id, kind: 'knows', description: 'temp' });
      const del = await env.api('DELETE', `${base}/entities/${dup.body.entity.id}`);
      expect(del.status).toBe(200);
      const world3 = (await env.api('GET', `${base}/world`)).body.world;
      expect(world3.entities.some((e: any) => e.id === dup.body.entity.id)).toBe(false);
      expect(world3.relations.some((r: any) => r.fromEntityId === dup.body.entity.id || r.toEntityId === dup.body.entity.id)).toBe(false);
      // Ownership: wrong book id cannot access branch
      const wrongBook = await env.api('GET', `/api/books/nonexistent/branches/${branchId}/world`);
      expect(wrongBook.status).toBe(404);
    } finally {
      await env.close();
    }
  });

  test('regenerate respects locked fields; locked patches stripped server-side', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      // Lock summary
      await env.api('PATCH', `${base}/entities/${mara.id}`, { lockedFields: ['summary'] });
      // Regenerate locked summary -> no change set
      const regenLocked = await env.api('POST', `${base}/entities/${mara.id}/regenerate`, { action: 'regenerate', field: 'summary', instruction: 'Make it scarier' });
      expect(regenLocked.status).toBe(202);
      const runLocked = await waitForRun(env.ctx, regenLocked.body.runId);
      expect(runLocked.status).toBe('completed');
      expect((runLocked.result as any).changeSetId).toBeNull();
      expect((runLocked.result as any).reply.toLowerCase()).toContain('locked');
      // Regenerate entry -> change set with unlocked field; summary must stay locked
      const regen = await env.api('POST', `${base}/entities/${mara.id}/regenerate`, { action: 'regenerate', instruction: 'Fresh take' });
      const run = await waitForRun(env.ctx, regen.body.runId);
      expect(run.status).toBe('completed');
      expect((run.result as any).changeSetId).toBeTruthy();
      const cs = (await env.api('GET', `/api/change-sets/${(run.result as any).changeSetId}`)).body.changeSet;
      expect(cs.scope).toBe('world_draft');
      expect(cs.changes).toHaveLength(1);
      const lockedSummaryBefore = env.ctx.services.world.getEntityView(branchId, mara.id).summary;
      expect(cs.changes[0].after.summary).toBe(lockedSummaryBefore);
      expect(cs.changes[0].diffs.some((d: any) => d.path === 'summary')).toBe(false);
      // Accepting applies new proposed version and keeps lock/summary
      const accepted = await env.api('POST', `/api/change-sets/${cs.id}/changes/${cs.changes[0].id}/accept`);
      expect(accepted.status).toBe(200);
      const after = (await env.api('GET', `${base}/world`)).body.world.entities.find((e: any) => e.id === mara.id);
      expect(after.summary).toBe(lockedSummaryBefore);
      expect(after.lockedFields).toContain('summary');
      expect(after.versionNo).toBeGreaterThanOrEqual(3);
      // Direct processing: model returns a patch touching locked field + unlocked field -> locked field stripped
      const processed = env.ctx.services.world.processWorldAssistChanges(bookId, branchId, 'draft', [
        { targetKind: 'entity', op: 'update', targetId: mara.id, after: { summary: 'HACKED', details: { appearance: 'New appearance', goals: 'New goals' } }, rationale: 'test' },
      ], { reply: 'test', runId: null, threadId: null });
      expect(processed.changeSetId).toBeTruthy();
      expect(processed.notes.join(' ')).toContain('summary');
      const cs2 = (await env.api('GET', `/api/change-sets/${processed.changeSetId}`)).body.changeSet;
      expect(cs2.changes[0].after.summary).toBe(after.summary);
      expect(cs2.changes[0].after.details.appearance).toBe('New appearance');
      // Bypass server stripping by inserting a malicious pending change and trying to accept -> locked_field rejection
      const set = env.ctx.db.get<any>('SELECT * FROM change_sets WHERE id = ?', [cs2.id]);
      const badChangeId = uuidv7();
      const before = JSON.parse(cs2.changes[0].beforeJson);
      const badAfter = { ...before, summary: 'MALICIOUS' };
      env.ctx.db.run(
        `INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_version_id, base_hash, status, created_at)
         VALUES (?, ?, 2, 'update', 'entity', ?, ?, ?, NULL, ?, 'pending', ?)`,
        [badChangeId, cs2.id, mara.id, JSON.stringify(before), JSON.stringify(badAfter), hashRecordOrAbsent(before), nowMs()],
      );
      const rejectBad = await env.api('POST', `/api/change-sets/${cs2.id}/changes/${badChangeId}/accept`);
      // seq duplicate or locked_field; either way it must not apply and not change summary
      expect([409, 400]).toContain(rejectBad.status);
      const entNow = env.ctx.services.world.getEntityView(branchId, mara.id);
      expect(entNow.summary).not.toBe('MALICIOUS');
    } finally {
      await env.close();
    }
  });

  test('world assist chat streams reply + changes, accept/reject per change, thread persisted', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const start = await env.api('POST', `${base}/world/assist`, { message: 'Add a character tied to the gate and suggest a thread' });
      expect(start.status).toBe(202);
      expect(start.body.threadId).toBeTruthy();
      const run = await waitForRun(env.ctx, start.body.runId);
      expect(run.status).toBe('completed');
      const result = run.result as any;
      expect(result.changeSetId).toBeTruthy();
      const events = env.ctx.hub.eventsSince(start.body.runId, 0);
      expect(events.some((e) => e.type === 'run.delta' && (e.data as any).channel === 'reply')).toBe(true);
      expect(events.some((e) => e.type === 'run.item' && (e.data as any).kind === 'change_preview')).toBe(true);
      const cs = (await env.api('GET', `/api/change-sets/${result.changeSetId}`)).body.changeSet;
      expect(cs.scope).toBe('world_draft');
      expect(cs.status).toBe('pending');
      expect(cs.changes.length).toBeGreaterThanOrEqual(2);
      const thread = (await env.api('GET', `/api/threads/${start.body.threadId}`)).body;
      expect(thread.messages.length).toBe(2);
      expect(thread.messages[1].changeSetId).toBe(result.changeSetId);
      // Accept one change, reject another
      const [c1, c2] = cs.changes;
      const acc = await env.api('POST', `/api/change-sets/${cs.id}/changes/${c1.id}/accept`);
      expect(acc.status).toBe(200);
      expect(acc.body.changeSet.status).toBe('partially_accepted');
      // Idempotent double accept of same change
      const accAgain = await env.api('POST', `/api/change-sets/${cs.id}/changes/${c1.id}/accept`);
      expect(accAgain.status).toBe(200);
      expect(accAgain.body.alreadyAccepted).toBe(true);
      const rej = await env.api('POST', `/api/change-sets/${cs.id}/changes/${c2.id}/reject`);
      expect(rej.status).toBe(200);
      expect(rej.body.changeSet.status).toBe('partially_accepted');
      const world = (await env.api('GET', `${base}/world`)).body.world;
      if (c1.op === 'add' && c1.targetKind === 'entity') {
        expect(world.entities.some((e: any) => e.id === c1.targetId)).toBe(true);
      }
      // Whole-set accept with dependency ordering (add entity + thread)
      const start2 = await env.api('POST', `${base}/world/assist`, { message: 'Add another character' });
      const run2 = await waitForRun(env.ctx, start2.body.runId);
      const cs2 = (await env.api('GET', `/api/change-sets/${(run2.result as any).changeSetId}`)).body.changeSet;
      const acceptAll = await env.api('POST', `/api/change-sets/${cs2.id}/accept`);
      expect(acceptAll.status).toBe(200);
      expect(acceptAll.body.changeSet.status).toBe('accepted');
      const world2 = (await env.api('GET', `${base}/world`)).body.world;
      expect(world2.entities.some((e: any) => e.name === 'Tamsin Vale')).toBe(true);
    } finally {
      await env.close();
    }
  });

  test('merge duplicates combines aliases/details, archives merged entity, re-points relations', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const other = world.entities.find((e: any) => e.name !== 'Mara Voss' && e.type === 'character') ?? world.entities.find((e: any) => e.id !== mara.id);
      const dup = await env.api('POST', `${base}/entities`, { type: 'character', name: 'Mara Voss', aliases: ['The Grey Fox', 'Mara'], summary: 'Duplicate Mara.', details: { secrets: 'Has a twin.' } });
      const dupId = dup.body.entity.id;
      const rel = await env.api('POST', `${base}/relations`, { fromEntityId: dupId, toEntityId: other.id, kind: 'mentor_of', description: 'from dup' });
      // Pending patch touching duplicated entity should be superseded
      const assist = await env.api('POST', `${base}/world/assist`, { message: 'Deepen this one', selectedEntityId: dupId });
      const assistRun = await waitForRun(env.ctx, assist.body.runId);
      const pendingSetId = (assistRun.result as any).changeSetId;
      const merge = await env.api('POST', `${base}/entities/merge`, {
        survivorId: mara.id,
        mergedId: dupId,
        preview: { name: 'Mara Voss', aliases: ['The Grey Fox', 'Mara'], summary: 'Combined Mara.', details: { secrets: 'Has a twin.' } },
      });
      expect(merge.status).toBe(200);
      expect(merge.body.survivor.aliases).toContain('The Grey Fox');
      expect(merge.body.survivor.summary).toBe('Combined Mara.');
      expect(merge.body.survivor.details.secrets).toBe('Has a twin.');
      const world2 = (await env.api('GET', `${base}/world`)).body.world;
      expect(world2.entities.some((e: any) => e.id === dupId)).toBe(false);
      // merged entity identity archived + merged_into set
      const mergedIdentity = env.ctx.db.get<any>('SELECT * FROM entities WHERE branch_id = ? AND id = ?', [branchId, dupId]);
      expect(mergedIdentity.merged_into_entity_id).toBe(mara.id);
      const mergedLatest = env.ctx.db.get<any>('SELECT * FROM entity_versions WHERE branch_id = ? AND entity_id = ? ORDER BY version_no DESC LIMIT 1', [branchId, dupId]);
      expect(mergedLatest.status).toBe('archived');
      // relation re-pointed to survivor
      const relNow = env.ctx.db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, rel.body.relation.id]);
      expect(relNow.from_entity_id).toBe(mara.id);
      // pending patch touching merged entity was superseded
      if (pendingSetId) {
        const cs = (await env.api('GET', `/api/change-sets/${pendingSetId}`)).body.changeSet;
        const touching = cs.changes.filter((c: any) => c.targetId === dupId);
        expect(touching.length).toBeGreaterThan(0);
        expect(touching.every((c: any) => c.status === 'superseded')).toBe(true);
      }
    } finally {
      await env.close();
    }
  });

  test('commit to canon: preconditions, atomic promotion, FTS index, double-commit rejected', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      // Empty manual world cannot commit
      configureMockProfiles(env.ctx);
      const empty = await createBookApi(env, 'Empty');
      const emptyCommit = await env.api('POST', `/api/books/${empty.bookId}/branches/${empty.branchId}/world/commit`);
      expect(emptyCommit.status).toBe(400);
      expect(emptyCommit.body.error.code).toBe('validation_failed');

      const { bookId, branchId } = await seedWorld(env, 'Commit Book');
      const base = `/api/books/${bookId}/branches/${branchId}`;
      // Start assist to create pending patch -> commit blocked
      const assist = await env.api('POST', `${base}/world/assist`, { message: 'Suggest something' });
      const assistRun = await waitForRun(env.ctx, assist.body.runId);
      const pendingId = (assistRun.result as any).changeSetId;
      const blocked = await env.api('POST', `${base}/world/commit`);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.message).toContain('pending');
      await env.api('POST', `/api/change-sets/${pendingId}/reject`);
      const commit = await env.api('POST', `${base}/world/commit`);
      expect(commit.status).toBe(200);
      expect(commit.body.committed).toBe(true);
      expect(commit.body.entities).toBeGreaterThan(0);
      // Canon view
      const world = (await env.api('GET', `${base}/world`)).body.world;
      expect(world.mode).toBe('canon');
      expect(world.entities.length).toBe(commit.body.entities);
      expect(world.entities.every((e: any) => e.status === 'canon' && e.effectivePos === 0)).toBe(true);
      expect(world.relations.length).toBeGreaterThan(0);
      expect(world.relations.every((r: any) => r.canonStatus === 'canon' && r.removedPos === null)).toBe(true);
      expect(world.threads.length).toBeGreaterThan(0);
      // Old proposed versions retained
      const proposedCount = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM entity_versions WHERE branch_id = ? AND status = 'proposed'", [branchId])?.c ?? 0;
      expect(proposedCount).toBeGreaterThan(0);
      // FTS synced with canon versions only
      const ftsRows = env.ctx.db.all<any>('SELECT * FROM fts_entities WHERE branch_id = ?', [branchId]);
      expect(ftsRows.length).toBe(world.entities.length);
      // Canon queries ignore staging proposals
      const canon = env.ctx.services.world.canonEntitiesAt(branchId, 0);
      expect(canon.length).toBe(world.entities.length);
      // Double commit rejected
      const second = await env.api('POST', `${base}/world/commit`);
      expect(second.status).toBe(409);
      // New seed after commit rejected
      const seedAgain = await env.api('POST', `${base}/world/seed`, { seedText: 'new' });
      expect(seedAgain.status).toBe(409);
    } finally {
      await env.close();
    }
  });

  test('canon editing: head edits versioned, as-of visibility, history and restore', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      expect((await env.api('POST', `${base}/world/commit`)).status).toBe(200);
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      const originalSummary = mara.summary;
      // Before any chapters, canon edits apply at base position 0 so chapter 1 sees them
      const preEdit = await env.api('PATCH', `${base}/entities/${mara.id}`, { summary: 'Pre-chapter canon tweak.' });
      expect(preEdit.body.entity.effectivePos).toBe(0);
      expect(env.ctx.services.world.canonEntitiesAt(branchId, 0).find((e: any) => e.id === mara.id)?.summary).toBe('Pre-chapter canon tweak.');
      // Create chapter 1 -> head=1
      const ch = env.ctx.services.chapters.createChapter(bookId, branchId, { text: 'Opening chapter premise.' });
      expect(ch.orderIndex).toBe(1);
      // Manual canon edit at head=1 -> effective_pos=2, not visible at cutoff 1
      const edit1 = await env.api('PATCH', `${base}/entities/${mara.id}`, { summary: 'Edited at head 1.' });
      expect(edit1.body.entity.effectivePos).toBe(2);
      expect(edit1.body.entity.versionNo).toBeGreaterThanOrEqual(3);
      expect(env.ctx.services.world.canonEntitiesAt(branchId, 1).find((e: any) => e.id === mara.id)?.summary).toBe('Pre-chapter canon tweak.');
      expect(env.ctx.services.world.canonEntitiesAt(branchId, 2).find((e: any) => e.id === mara.id)?.summary).toBe('Edited at head 1.');
      // Current World view shows the edit
      const worldNow = (await env.api('GET', `${base}/world`)).body.world;
      expect(worldNow.entities.find((e: any) => e.id === mara.id).summary).toBe('Edited at head 1.');
      // Relations edit at head -> effective pos 2; as-of cutoff 1 still sees old relation description
      const rel = world.relations[0];
      const relEdit = await env.api('PATCH', `${base}/relations/${rel.id}`, { description: 'Changed at head 1.' });
      expect(relEdit.status).toBe(200);
      expect(relEdit.body.relation.effectivePos).toBe(2);
      const relsAt1 = env.ctx.services.world.relationsAsOf(branchId, 1, true);
      expect(relsAt1.find((r: any) => r.id === rel.id)?.description).toBe(rel.description);
      const relsAt2 = env.ctx.services.world.relationsAsOf(branchId, 2, true);
      expect(relsAt2.find((r: any) => r.id === relEdit.body.relation.id)?.description).toBe('Changed at head 1.');
      expect(relsAt2.some((r: any) => r.id === rel.id)).toBe(false);
      // Old relation row got removed_pos 2
      const oldRel = env.ctx.db.get<any>('SELECT * FROM relations WHERE branch_id = ? AND id = ?', [branchId, rel.id]);
      expect(oldRel.removed_pos).toBe(2);
      // Thread edit at head -> new version effective 2; profile edit -> version effective 2
      const thread = world.threads[0];
      const thEdit = await env.api('PATCH', `${base}/threads/${thread.id}`, { state: 'resolved', description: 'Resolved at head 1.' });
      expect(thEdit.body.thread.state).toBe('resolved');
      const threadsAt1 = env.ctx.services.world.threadsAsOf(branchId, 1, true).find((t: any) => t.id === thread.id);
      expect(threadsAt1.state).toBe('open');
      const threadsAt2 = env.ctx.services.world.threadsAsOf(branchId, 2, true).find((t: any) => t.id === thread.id);
      expect(threadsAt2.state).toBe('resolved');
      const profEdit = await env.api('PATCH', `${base}/profile`, { summary: 'Profile edited at head 1.' });
      expect(profEdit.body.profile.summary).toBe('Profile edited at head 1.');
      expect(env.ctx.services.world.getProfileAt(branchId, 1)?.summary).not.toBe('Profile edited at head 1.');
      expect(env.ctx.services.world.getProfileAt(branchId, 2)?.summary).toBe('Profile edited at head 1.');
      // History includes all versions; restore creates a new canon version copying old snapshot at head+1
      const history = (await env.api('GET', `${base}/entities/${mara.id}/history`)).body.history;
      expect(history.length).toBeGreaterThanOrEqual(3);
      expect(history[0].isCurrent).toBe(true);
      const oldest = history[history.length - 1];
      const restored = await env.api('POST', `${base}/entities/${mara.id}/restore`, { versionId: oldest.id });
      expect(restored.status).toBe(200);
      expect(restored.body.entity.versionNo).toBeGreaterThan(edit1.body.entity.versionNo);
      expect(restored.body.entity.sourceKind).toBe('restore');
      expect(restored.body.entity.summary).toBe(oldest.summary);
      // Create entity/delete entity in canon create versions at head+1 and soft-remove relations
      const newEnt = await env.api('POST', `${base}/entities`, { type: 'location', name: 'New Place' });
      expect(newEnt.body.entity.effectivePos).toBe(2);
      const delMara = await env.api('DELETE', `${base}/entities/${mara.id}`);
      expect(delMara.status).toBe(200);
      const worldAfterDel = (await env.api('GET', `${base}/world`)).body.world;
      expect(worldAfterDel.entities.some((e: any) => e.id === mara.id)).toBe(false);
      const activeRelsWithMara = worldAfterDel.relations.filter((r: any) => r.fromEntityId === mara.id || r.toEntityId === mara.id);
      expect(activeRelsWithMara).toHaveLength(0);
    } finally {
      await env.close();
    }
  });

  test('world canon assist: world_canon change set, acceptance at now position, conflicts and locked rejection', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      await env.api('POST', `${base}/world/commit`);
      const ch = env.ctx.services.chapters.createChapter(bookId, branchId, { text: 'Chapter one.' });
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const mara = world.entities.find((e: any) => e.name === 'Mara Voss');
      // Canon assist
      const assist = await env.api('POST', `${base}/world/assist`, { message: 'Deepen Mara', selectedEntityId: mara.id });
      const run = await waitForRun(env.ctx, assist.body.runId);
      expect(run.status).toBe('completed');
      const csId = (run.result as any).changeSetId;
      expect(csId).toBeTruthy();
      const cs = (await env.api('GET', `/api/change-sets/${csId}`)).body.changeSet;
      expect(cs.scope).toBe('world_canon');
      expect(cs.targetPos).toBe(2); // head=1 -> now position 2
      const entityChange = cs.changes.find((c: any) => c.targetKind === 'entity');
      expect(entityChange).toBeTruthy();
      // Create a second canon assist based on same base before accepting any
      const assist2 = await env.api('POST', `${base}/world/assist`, { message: 'Deepen Mara again', selectedEntityId: mara.id });
      const run2 = await waitForRun(env.ctx, assist2.body.runId);
      const cs2 = (await env.api('GET', `/api/change-sets/${(run2.result as any).changeSetId}`)).body.changeSet;
      // Accept first set
      const acc = await env.api('POST', `/api/change-sets/${csId}/accept`);
      expect(acc.status).toBe(200);
      const canonAfter = env.ctx.services.world.canonEntitiesAt(branchId, Number.MAX_SAFE_INTEGER).find((e: any) => e.id === mara.id)!;
      expect(canonAfter.effectivePos).toBe(2);
      expect(canonAfter.versionNo).toBeGreaterThan(mara.versionNo);
      // Second set now conflicts on accept (baseline changed)
      const conflict = await env.api('POST', `/api/change-sets/${cs2.id}/accept`);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('conflict_stale');
      const cs2After = (await env.api('GET', `/api/change-sets/${cs2.id}`)).body.changeSet;
      expect(cs2After.changes.some((c: any) => c.status === 'conflict')).toBe(true);
      // Locked field on canon change set: lock summary, craft change set manually with changed summary, accept -> locked_field
      await env.api('PATCH', `${base}/entities/${mara.id}`, { lockedFields: ['summary'] });
      const current = env.ctx.services.world.getEntityView(branchId, mara.id);
      const before = { name: current.name, aliases: current.aliases, summary: current.summary, details: current.details, lockedFields: current.lockedFields };
      const after = { ...before, summary: 'LOCKED VIOLATION' };
      const setId = uuidv7();
      const changeId = uuidv7();
      const now = nowMs();
      env.ctx.db.tx(() => {
        env.ctx.db.run(
          "INSERT INTO change_sets (id, book_id, branch_id, scope, target_pos, status, summary, created_at) VALUES (?, ?, ?, 'world_canon', 2, 'pending', 'locked test', ?)",
          [setId, bookId, branchId, now],
        );
        env.ctx.db.run(
          "INSERT INTO changes (id, change_set_id, seq, op, target_kind, target_id, before_json, after_json, base_hash, status, created_at) VALUES (?, ?, 1, 'update', 'entity', ?, ?, ?, ?, 'pending', ?)",
          [changeId, setId, mara.id, JSON.stringify(before), JSON.stringify(after), hashRecordOrAbsent(before), now],
        );
      });
      const lockedRes = await env.api('POST', `/api/change-sets/${setId}/changes/${changeId}/accept`);
      expect(lockedRes.status).toBe(409);
      expect(lockedRes.body.error.code).toBe('locked_field');
      expect(env.ctx.services.world.getEntityView(branchId, mara.id).summary).not.toBe('LOCKED VIOLATION');
    } finally {
      await env.close();
    }
  });

  test('review inbox aggregates pending world change sets and history filters', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId } = await seedWorld(env);
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const assist = await env.api('POST', `${base}/world/assist`, { message: 'Add a character' });
      const run = await waitForRun(env.ctx, assist.body.runId);
      const inbox = (await env.api('GET', `/api/books/${bookId}/review-inbox?branchId=${branchId}`)).body;
      expect(inbox.changeSets).toHaveLength(1);
      expect(inbox.changeSets[0].id).toBe((run.result as any).changeSetId);
      expect(inbox.changeSets[0].scope).toBe('world_draft');
      expect(inbox.changeSets[0].pendingCount).toBeGreaterThan(0);
      const pendingList = (await env.api('GET', `${base}/change-sets?status=pending`)).body.changeSets;
      expect(pendingList).toHaveLength(1);
      await env.api('POST', `/api/change-sets/${inbox.changeSets[0].id}/reject`);
      const pendingAfter = (await env.api('GET', `${base}/change-sets?status=pending`)).body.changeSets;
      expect(pendingAfter).toHaveLength(0);
      const history = (await env.api('GET', `${base}/change-sets?status=history`)).body.changeSets;
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe('rejected');
    } finally {
      await env.close();
    }
  });
});
