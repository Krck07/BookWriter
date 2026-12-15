import { describe, expect, test } from 'bun:test';
import { nowMs, uuidv7 } from '@bookwriter/shared';
import { configureMockProfiles, createTestEnv, waitForRun } from '../test-helpers';

function para(id: string, text: string) {
  return [{ id, type: 'paragraph', content: [{ type: 'text', text }] }];
}

describe('Review regressions â€” server', () => {
  test('memory context for a pinned revision uses that revision, not the currently active one', async () => {
    const env = await createTestEnv();
    try {
      configureMockProfiles(env.ctx);
      const create = await env.api('POST', '/api/books', { title: 'Revision Precedence' });
      const bookId = create.body.book.id;
      const branchId = create.body.book.branches[0].id;
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const ch = await env.api('POST', `${base}/chapters`, { title: 'One', text: 'A test chapter premise' });
      const chapterId = ch.body.chapter.id;
      const r1 = await env.api('POST', `${base}/chapters/${chapterId}/revisions`, { docJson: para('b1', 'Alpha first revision text about the gate.') });
      expect(r1.status).toBe(201);
      const r1Id = r1.body.revision.id;
      const r2 = await env.api('POST', `${base}/chapters/${chapterId}/revisions`, { docJson: para('b1', 'Beta second revision text about the harbor.') });
      expect(r2.status).toBe(201);
      const r2Id = r2.body.revision.id;
      expect(r2Id).not.toBe(r1Id);

      const builtR1 = await env.ctx.services.contextBuilder.build({
        task: 'chapter_summary',
        bookId,
        branchId,
        chapterId,
        extraData: { revisionId: r1Id },
      });
      const textR1 = builtR1.sections.find((s) => s.tag === 'chapter_text')?.text ?? '';
      expect(textR1).toContain('Alpha first revision');
      expect(textR1).not.toContain('Beta second revision');
      const slotR1 = builtR1.manifest.slots.find((s) => s.slot === 'chapter_text');
      expect(slotR1?.items[0]?.id).toBe(r1Id);

      const builtR2 = await env.ctx.services.contextBuilder.build({
        task: 'chapter_summary',
        bookId,
        branchId,
        chapterId,
        extraData: { revisionId: r2Id },
      });
      expect(builtR2.sections.find((s) => s.tag === 'chapter_text')?.text ?? '').toContain('Beta second revision');
    } finally {
      await env.close();
    }
  });

  test('book embedding settings saved without a dim start unpinned (0) and pin the detected dim on first embed', async () => {
    const env = await createTestEnv();
    try {
      configureMockProfiles(env.ctx);
      const create = await env.api('POST', '/api/books', { title: 'Embedding Dims' });
      const bookId = create.body.book.id;
      const branchId = create.body.book.branches[0].id;
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const ch = await env.api('POST', `${base}/chapters`, { title: 'One', text: 'A test chapter premise' });
      const chapterId = ch.body.chapter.id;
      const rev = await env.api('POST', `${base}/chapters/${chapterId}/revisions`, { docJson: para('b1', 'Some prose to embed.') });
      expect(rev.status).toBe(201);

      const put = await env.api('PUT', `/api/books/${bookId}/embedding-settings`, { provider: 'mock', model: 'mock-embed-64' });
      expect(put.status).toBe(200);
      // No dim supplied â†’ stored as 0 (not pinned to a fabricated value like 1).
      expect(put.body.settings.dim).toBe(0);

      const reembed = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      expect(reembed.status).toBe(202);
      const run = await waitForRun(env.ctx, reembed.body.runId, 20000);
      expect(run.status).toBe('completed');
      const row = env.ctx.db.get<any>('SELECT * FROM book_embedding_settings WHERE book_id = ?', [bookId]);
      expect(row.dim).toBe(64);

      // Switching the model without a dim must not inherit the previous model's dimension.
      const put2 = await env.api('PUT', `/api/books/${bookId}/embedding-settings`, { provider: 'mock', model: 'mock-embed-32' });
      expect(put2.status).toBe(200);
      expect(put2.body.settings.dim).toBe(0);
      const reembed2 = await env.api('POST', `/api/books/${bookId}/embeddings/reembed`);
      const run2 = await waitForRun(env.ctx, reembed2.body.runId, 20000);
      expect(run2.status).toBe('completed');
      expect(env.ctx.db.get<any>('SELECT dim FROM book_embedding_settings WHERE book_id = ?', [bookId])?.dim).toBe(32);
    } finally {
      await env.close();
    }
  });

  test('forking a branch with a staged (uncommitted) world is rejected; pins are copied on a canon fork', async () => {
    const env = await createTestEnv();
    try {
      configureMockProfiles(env.ctx);
      const create = await env.api('POST', '/api/books', { title: 'Fork Rules' });
      const bookId = create.body.book.id;
      const branchId = create.body.book.branches[0].id;
      const base = `/api/books/${bookId}/branches/${branchId}`;
      const seed = await env.api('POST', `${base}/world/seed`, { seedText: 'A city above a sealed gate' });
      expect(seed.status).toBe(202);
      const seedRun = await waitForRun(env.ctx, seed.body.runId, 20000);
      expect(seedRun.status).toBe('completed');

      // Still in staging â†’ fork refused.
      const stagedFork = await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, orderIndex: 0, name: 'Too Early' });
      expect(stagedFork.status).toBe(409);

      const commit = await env.api('POST', `${base}/world/commit`);
      expect(commit.status).toBe(200);
      const world = (await env.api('GET', `${base}/world`)).body.world;
      const entity = world.entities[0];
      expect(entity).toBeTruthy();
      const pin = await env.api('POST', `/api/books/${bookId}/context-pins`, { branchId, targetKind: 'entity', targetId: entity.id, mode: 'always_include' });
      expect(pin.status).toBe(201);

      const fork = await env.api('POST', `/api/books/${bookId}/branches/fork`, { fromBranchId: branchId, orderIndex: 0, name: 'Canon Fork' });
      expect(fork.status).toBe(202);
      const forkRun = await waitForRun(env.ctx, fork.body.runId, 20000);
      expect(forkRun.status).toBe('completed');
      const newBranchId = (forkRun.result as any).branchId;
      expect(newBranchId).toBeTruthy();
      const copiedPins = (await env.api('GET', `/api/books/${bookId}/context-pins?branchId=${newBranchId}`)).body.pins;
      expect(copiedPins).toHaveLength(1);
      expect(copiedPins[0]).toMatchObject({ targetKind: 'entity', targetId: entity.id, mode: 'always_include' });
    } finally {
      await env.close();
    }
  });

  test('entity_linking never touches mention rows outside the job chapter/branch', async () => {
    const env = await createTestEnv();
    try {
      configureMockProfiles(env.ctx);
      const mk = async (title: string) => {
        const c = await env.api('POST', '/api/books', { title });
        const bookId = c.body.book.id;
        const branchId = c.body.book.branches[0].id;
        const base = `/api/books/${bookId}/branches/${branchId}`;
        const ch = await env.api('POST', `${base}/chapters`, { title: 'One', text: 'A test chapter premise' });
        const chapterId = ch.body.chapter.id;
        const rev = await env.api('POST', `${base}/chapters/${chapterId}/revisions`, { docJson: para('blk-1', 'Mara walked into the hall.') });
        return { bookId, branchId, base, chapterId, revisionId: rev.body.revision.id };
      };
      const a = await mk('Book A');
      const b = await mk('Book B');
      const now = nowMs();
      const mentionB = uuidv7();
      env.ctx.db.run(
        `INSERT INTO mention_links (id, book_id, branch_id, chapter_id, revision_id, block_id, start_offset, end_offset, mention_text, entity_id, confidence, method, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'blk-1', 0, 4, 'Mara', NULL, 0.6, 'llm_extraction', 'pending', ?)`,
        [mentionB, b.bookId, b.branchId, b.chapterId, b.revisionId, now],
      );
      // Call entity-linking on book A, attempting to smuggle book B's mention row through the payload.
      const start = await env.api('POST', `${a.base}/chapters/${a.chapterId}/mentions/entity-linking`, {
        mentions: [{ id: mentionB, text: 'Mara', context: 'Mara walked', candidates: [{ id: 'forged-entity', name: 'Forged', summary: '' }] }],
      });
      expect(start.status).toBe(202);
      const run = await waitForRun(env.ctx, start.body.runId, 20000);
      expect(run.status).toBe('completed');
      const rowB = env.ctx.db.get<any>('SELECT * FROM mention_links WHERE id = ?', [mentionB]);
      expect(rowB.status).toBe('pending');
      expect(rowB.entity_id).toBeNull();
    } finally {
      await env.close();
    }
  });
});

