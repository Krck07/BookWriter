import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { AppError, nowMs, uuidv7, type ImageProviderId } from '@bookwriter/shared';
import { readImageHeader } from '@bookwriter/core';
import { createTestEnv, configureMockProfiles, createCanonBook, waitForRun, waitForIdle, sleep } from '../test-helpers';
import type { TestEnv } from '../test-helpers';

async function imageReadyBook(env: TestEnv, title = 'Image Book') {
  const setup = await createCanonBook(env, { autoMemory: false, title, planningMode: 'outlined' });
  await env.api('PATCH', `/api/books/${setup.bookId}`, { premise: 'A courier carries a sealed key across a dying empire.' });
  const ch = (await env.api('POST', `${setup.base}/chapters`, { text: 'Mara reaches the gate.' })).body.chapter;
  await env.api('PATCH', `${setup.base}/chapters/${ch.id}`, { title: 'The Gate' });
  const doc = [
    { id: 'img-blk-1', type: 'paragraph', content: [{ type: 'text', text: 'Mara Voss stood before the sealed gate as mist rolled over the stones.' }] },
    { id: 'img-blk-2', type: 'paragraph', content: [{ type: 'text', text: 'The Lantern Order guards watched from the bridge.' }] },
  ];
  const save = await env.api('POST', `${setup.base}/chapters/${ch.id}/revisions`, { docJson: doc });
  // Remove any auto-triggered cover job noise by waiting idle; image tests set defaults explicitly
  await waitForIdle(env.ctx);
  return { ...setup, chapter: ch, revision: save.body.revision, doc };
}

describe('Phase 4 — images, scene inserts, covers, export integration', () => {
  test('image defaults validation, scene image generation, file serving, archive/activate, cancel cleanup', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base, chapter } = await imageReadyBook(env);
      // Defaults unset -> generation refused
      const noCfg = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'A gate' });
      expect(noCfg.status).toBe(400);
      expect(noCfg.body.error.code).toBe('not_configured');
      // Invalid defaults rejected
      expect((await env.api('PUT', '/api/settings/image-defaults', { scene: { provider: 'unknown' } })).status).toBe(400);
      // OpenRouter image defaults refused without key
      expect((await env.api('PUT', '/api/settings/image-defaults', { scene: { provider: 'openrouter', model: 'x' } })).status).toBe(400);
      // Configure mock image defaults
      const put = await env.api('PUT', '/api/settings/image-defaults', {
        cover: { provider: 'mock', model: 'mock-image' },
        scene: { provider: 'mock', model: 'mock-image' },
        aspectScene: '3:2',
      });
      expect(put.status).toBe(200);
      expect(put.body.defaults.scene.provider).toBe('mock');
      // Anchor validation
      const badAnchor = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'A gate', anchor: { blockId: 'missing' } });
      expect(badAnchor.status).toBe(400);
      // Generate scene image anchored after block 1
      const gen = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, {
        prompt: 'A sealed gate in the mist, textless',
        negativePrompt: 'people, faces',
        aspectRatio: '3:2',
        anchor: { blockId: 'img-blk-1', after: true },
      });
      expect(gen.status).toBe(202);
      const run = await waitForRun(env.ctx, gen.body.runId, 15000);
      expect(run.status).toBe('completed');
      const imageId = gen.body.imageId;
      expect((run.result as any).imageId).toBe(imageId);
      const events = env.ctx.hub.eventsSince(gen.body.runId, 0);
      expect(events.some((e) => e.type === 'run.progress')).toBe(true);
      const img = (await env.api('GET', `/api/images/${imageId}`)).body.image;
      expect(img.status).toBe('completed');
      expect(img.kind).toBe('scene_insert');
      expect(img.provider).toBe('mock');
      expect(img.model).toBe('mock-image');
      expect(img.prompt).toBe('A sealed gate in the mist, textless');
      expect(img.negativePrompt).toBe('people, faces');
      expect(img.anchor).toEqual({ blockId: 'img-blk-1', after: true });
      expect(img.mime).toBe('image/png');
      expect(img.width).toBeGreaterThan(0);
      expect(img.height).toBeGreaterThan(0);
      expect(img.filePath).toMatch(new RegExp(`^images/${bookId}/${imageId}\\.png$`));
      expect(img.url).toBe(`/api/images/${imageId}/file`);
      // File stored inside assets, PNG signature valid
      const fsPath = join(env.ctx.library.assetsDir, img.filePath);
      expect(existsSync(fsPath)).toBe(true);
      const fileBytes = new Uint8Array(readFileSync(fsPath));
      expect(readImageHeader(fileBytes)).toMatchObject({ mime: 'image/png', width: img.width, height: img.height });
      const served = await env.app.request(`/api/images/${imageId}/file`, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toContain('image/png');
      const servedBytes = new Uint8Array(await served.arrayBuffer());
      expect(servedBytes[0]).toBe(0x89);
      // Unauthenticated file access denied
      const unauth = await env.app.request(`/api/images/${imageId}/file`);
      expect(unauth.status).toBe(401);
      // Generate a second image at same anchor and a third at block 2
      const gen2 = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'Alternative gate', anchor: { blockId: 'img-blk-1' } });
      const run2 = await waitForRun(env.ctx, gen2.body.runId, 15000);
      expect(run2.status).toBe('completed');
      const gen3 = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'Guards on bridge', anchor: { blockId: 'img-blk-2' } });
      const run3 = await waitForRun(env.ctx, gen3.body.runId, 15000);
      expect(run3.status).toBe('completed');
      const listAll = (await env.api('GET', `/api/books/${bookId}/images?kind=scene_insert&chapterId=${chapter.id}`)).body.images;
      expect(listAll).toHaveLength(3);
      // Activate older image at block 1 -> newer sibling at block 1 archived; image at block 2 untouched
      const act = await env.api('POST', `/api/images/${imageId}/activate`);
      expect(act.status).toBe(200);
      const afterAct = (await env.api('GET', `/api/books/${bookId}/images?kind=scene_insert&chapterId=${chapter.id}`)).body.images;
      expect(afterAct.map((i: any) => i.id).sort()).toEqual([imageId, gen3.body.imageId].sort());
      const allInc = (await env.api('GET', `/api/books/${bookId}/images?kind=scene_insert&chapterId=${chapter.id}&includeArchived=1`)).body.images;
      expect(allInc.find((i: any) => i.id === gen2.body.imageId).archivedAt).toBeTruthy();
      // Archive target
      const arch = await env.api('POST', `/api/images/${imageId}/archive`);
      expect(arch.body.image.archivedAt).toBeTruthy();
      // Cancel with a slow fake provider: image marked cancelled, no leftover file/tmp
      env.ctx.services.settings.setSetting('auto_cover_enabled', false);
      const originalMock = env.ctx.adapters.images.mock;
      (env.ctx.adapters.images as any).mock = {
        id: 'mock' as ImageProviderId,
        discover: async () => ({ models: [] }),
        generateImage: async (req: any, opts: any) => {
          await new Promise<void>((resolve, reject) => {
            if (opts.signal?.aborted) return reject(new AppError('cancelled', 'Cancelled'));
            const t = setTimeout(resolve, 600);
            opts.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new AppError('cancelled', 'Cancelled'));
            }, { once: true });
          });
          throw new AppError('cancelled', 'Cancelled');
        },
      };
      const slow = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'Slow image', anchor: { blockId: 'img-blk-1' } });
      expect(slow.status).toBe(202);
      await sleep(40);
      const cancel = await env.api('POST', `/api/runs/${slow.body.runId}/cancel`);
      expect(cancel.status).toBe(200);
      const slowRun = await waitForRun(env.ctx, slow.body.runId, 5000);
      expect(slowRun.status).toBe('cancelled');
      const cancelledImg = (await env.api('GET', `/api/images/${slow.body.imageId}`)).body.image;
      expect(cancelledImg.status).toBe('cancelled');
      expect(cancelledImg.filePath).toBeNull();
      const tmpFiles = env.ctx.db.all<any>('SELECT * FROM images WHERE id = ?', [slow.body.imageId]);
      expect(tmpFiles).toHaveLength(1);
      (env.ctx.adapters.images as any).mock = originalMock;
    } finally {
      await env.close();
    }
  });

  test('scene brief endpoint with image_brief profile; missing profile surfaces not_configured', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, base, chapter } = await imageReadyBook(env);
      const start = await env.api('POST', `${base}/chapters/${chapter.id}/images/brief`, { blockIds: ['img-blk-1'], instruction: 'make it more dramatic', aspectRatio: '16:9' });
      expect(start.status).toBe(202);
      const run = await waitForRun(env.ctx, start.body.runId, 15000);
      expect(run.status).toBe('completed');
      const res = run.result as any;
      expect(res.prompt.length).toBeGreaterThan(30);
      expect(res.prompt).toContain('Mara Voss');
      expect(res.negativePrompt).toContain('watermark');
      expect(res.prompt.toLowerCase()).not.toContain('book title');
      // Remove image_brief profile -> refinement job fails not_configured
      const profiles = env.ctx.services.settings.listModelProfiles().filter((p: any) => p.task !== 'image_brief');
      await env.api('PUT', '/api/settings/model-profiles', { profiles });
      const failStart = await env.api('POST', `${base}/chapters/${chapter.id}/images/brief`, { blockIds: ['img-blk-1'] });
      const failRun = await waitForRun(env.ctx, failStart.body.runId);
      expect(failRun.status).toBe('failed');
      expect((failRun.error as any).code).toBe('not_configured');
      // Deterministic cover prompt preview works without any model profile
      const preview = await env.api('POST', `/api/books/${bookId}/cover/prompts/preview`);
      expect(preview.status).toBe(200);
      expect(preview.body.prompt.toLowerCase()).toContain('textless');
      expect(preview.body.negativePrompt).toContain('signature');
    } finally {
      await env.close();
    }
  });

  test('cover auto-trigger, idempotent guard, overlay rerender without art regeneration, history activation, failure path', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      configureMockProfiles(env.ctx, { withImages: false });
      env.ctx.services.settings.setSetting('auto_cover_enabled', true);
      // No provider configured yet -> state not_configured, generate refused
      const b0 = (await env.api('POST', '/api/books', { title: 'No Provider Book' })).body.book;
      const cover0 = (await env.api('GET', `/api/books/${b0.id}/cover`)).body;
      expect(cover0.status.state).toBe('not_configured');
      expect((await env.api('POST', `/api/books/${b0.id}/cover/generate`, {})).status).toBe(400);
      // Configure mock image defaults
      await env.api('PUT', '/api/settings/image-defaults', { cover: { provider: 'mock', model: 'mock-image' }, scene: { provider: 'mock', model: 'mock-image' }, aspectScene: '3:2' });
      // Create a book with style/tone; setting premise triggers auto cover
      const created = await env.api('POST', '/api/books', { title: 'The Ashen Crown', authorName: 'K. Writer' });
      const bookId = created.body.book.id;
      await env.api('PATCH', `/api/books/${bookId}`, { styleGuide: { genre: 'epic fantasy', tone: 'heroic' } });
      const patch = await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open a sealed gate before an empire falls.' });
      expect(patch.status).toBe(200);
      // Auto cover job should have been queued
      const coverJobs = env.ctx.db.all<any>("SELECT j.id, r.id AS run_id FROM jobs j JOIN generation_runs r ON r.job_id = j.id WHERE j.kind = 'image_cover'");
      expect(coverJobs).toHaveLength(1);
      const autoRun = await waitForRun(env.ctx, coverJobs[0].run_id, 15000);
      expect(autoRun.status).toBe('completed');
      expect((autoRun.result as any).source).toBe('auto');
      const cover1 = (await env.api('GET', `/api/books/${bookId}/cover`)).body;
      expect(cover1.status.state).toBe('ready');
      expect(cover1.active).toBeTruthy();
      expect(cover1.active.title).toBe('The Ashen Crown');
      expect(cover1.active.author).toBe('K. Writer');
      expect(cover1.active.preset).toBe('epic_fantasy');
      expect(cover1.active.artUrl).toBe(`/api/images/${cover1.active.artImageId}/file`);
      expect(cover1.active.coverUrl).toBe(`/api/images/${cover1.active.renderedImageId}/file`);
      const artId = cover1.active.artImageId;
      const renderedId = cover1.active.renderedImageId;
      const compId = cover1.active.id;
      // Art PNG and final SVG file
      const art = (await env.api('GET', `/api/images/${artId}`)).body.image;
      expect(art.kind).toBe('cover_art');
      expect(art.status).toBe('completed');
      expect(art.provider).toBe('mock');
      expect(art.filePath).toMatch(new RegExp(`^images/${bookId}/`));
      const finalImg = (await env.api('GET', `/api/images/${renderedId}`)).body.image;
      expect(finalImg.kind).toBe('cover_final');
      expect(finalImg.mime).toBe('image/svg+xml');
      expect(finalImg.width).toBe(1600);
      expect(finalImg.height).toBe(2400);
      const svgRes = await env.app.request(`/api/images/${renderedId}/file`, { headers: { Authorization: `Bearer ${env.launchToken}` } });
      const svg = await svgRes.text();
      expect(svg).toContain('<svg');
      expect(svg).toContain('The Ashen');
      expect(svg).toContain('K. Writer');
      expect(svg).toContain('data:image/png;base64,');
      // Auto guard: editing premise again does not queue a duplicate cover job
      await env.api('PATCH', `/api/books/${bookId}`, { premise: 'A courier must open a sealed gate before an empire falls. Revised.' });
      await sleep(80);
      const coverJobsAfterEdit = env.ctx.db.all<any>("SELECT j.id FROM jobs j JOIN generation_runs r ON r.job_id = j.id WHERE j.kind = 'image_cover' AND r.book_id = ?", [bookId]);
      expect(coverJobsAfterEdit).toHaveLength(1);
      // Manual regenerate creates new art + new active composition; old kept in history
      const regen = await env.api('POST', `/api/books/${bookId}/cover/generate`, { prompt: 'A darker gate under a blood moon, textless' });
      expect(regen.status).toBe(202);
      const regenRun = await waitForRun(env.ctx, regen.body.runId, 15000);
      expect(regenRun.status).toBe('completed');
      const cover2 = (await env.api('GET', `/api/books/${bookId}/cover`)).body;
      expect(cover2.active.id).not.toBe(compId);
      expect(cover2.active.artImageId).not.toBe(artId);
      expect(cover2.history.compositions.length).toBe(2);
      expect(cover2.history.images.filter((i: any) => i.kind === 'cover_art').length).toBe(2);
      const art2 = cover2.active.artImageId;
      const rendered2 = cover2.active.renderedImageId;
      const coverJobsBeforeOverlay = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE kind = 'image_cover'")?.c ?? 0;
      // Overlay update: no new art job; rerenders cover_final only
      const compSave = await env.api('PUT', `/api/books/${bookId}/cover/composition`, {
        title: 'A New Title',
        subtitle: 'A Subtitle',
        author: 'Another Author',
        preset: 'modern_minimal',
        layout: {
          fonts: { title: 'inter_bold', subtitle: 'inter_regular', author: 'inter_medium' },
          title: { text: 'ignored on purpose', size: 0.1, color: '#FF0000', x: 0.5, y: 0.12, maxWidth: 0.8, align: 'center', lineHeight: 1.1, shadow: false },
          subtitle: { text: '', size: 0.04, color: '#FFFFFF', x: 0.5, y: 0.26, maxWidth: 0.7, align: 'center', lineHeight: 1.2 },
          author: { text: '', size: 0.04, color: '#FFFFFF', x: 0.5, y: 0.9, maxWidth: 0.8, align: 'center' },
          scrim: { enabled: true, position: 'bottom', opacity: 0.4, color: '#000000' },
        },
      });
      expect(compSave.status).toBe(202);
      expect(compSave.body.composition.title).toBe('A New Title');
      expect(compSave.body.composition.layout.title.text).toBe('A New Title');
      const compRun = await waitForRun(env.ctx, compSave.body.runId, 15000);
      expect(compRun.status).toBe('completed');
      const coverJobsAfterOverlay = env.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs WHERE kind = 'image_cover'")?.c ?? 0;
      expect(coverJobsAfterOverlay).toBe(coverJobsBeforeOverlay);
      const cover3 = (await env.api('GET', `/api/books/${bookId}/cover`)).body;
      expect(cover3.active.artImageId).toBe(art2);
      expect(cover3.active.renderedImageId).not.toBe(rendered2);
      expect(cover3.active.title).toBe('A New Title');
      expect(cover3.active.subtitle).toBe('A Subtitle');
      expect(cover3.active.author).toBe('Another Author');
      expect(cover3.active.layout.title.color).toBe('#FF0000');
      const svg3 = await (await env.app.request(`/api/images/${cover3.active.renderedImageId}/file`, { headers: { Authorization: `Bearer ${env.launchToken}` } })).text();
      expect(svg3).toContain('A New Title');
      expect(svg3).toContain('A Subtitle');
      expect(svg3).toContain('Another Author');
      expect(svg3).toContain('#FF0000');
      expect(svg3).toContain('data:image/png;base64,');
      // Activate old cover_final image -> switches active composition back to old
      const actOld = await env.api('POST', `/api/images/${renderedId}/activate`);
      expect(actOld.status).toBe(200);
      expect(actOld.body.compositionId).toBe(compId);
      const cover4 = (await env.api('GET', `/api/books/${bookId}/cover`)).body;
      expect(cover4.active.id).toBe(compId);
      expect(cover4.active.artImageId).toBe(artId);
      // Composer failure path on a fresh book with no active cover
      const originalMock = env.ctx.adapters.images.mock;
      (env.ctx.adapters.images as any).mock = {
        id: 'mock' as ImageProviderId,
        discover: async () => ({ models: [] }),
        generateImage: async () => {
          throw new AppError('provider_unreachable', 'Simulated image outage', { provider: 'mock', retryable: true });
        },
      };
      env.ctx.services.settings.setSetting('auto_cover_enabled', true);
      const bFail = (await env.api('POST', '/api/books', { title: 'Failure Book' })).body.book;
      await env.api('PATCH', `/api/books/${bFail.id}`, { premise: 'A premise that triggers an auto cover.' });
      await sleep(100);
      await waitForIdle(env.ctx, 5000);
      const failCover = (await env.api('GET', `/api/books/${bFail.id}/cover`)).body;
      expect(failCover.status.state).toBe('failed');
      expect(failCover.status.error.code).toBe('provider_unreachable');
      expect(failCover.active).toBeNull();
      (env.ctx.adapters.images as any).mock = originalMock;
      const retry = await env.api('POST', `/api/books/${bFail.id}/cover/generate`, {});
      expect(retry.status).toBe(202);
      const retryRun = await waitForRun(env.ctx, retry.body.runId, 15000);
      expect(retryRun.status).toBe('completed');
      expect((await env.api('GET', `/api/books/${bFail.id}/cover`)).body.status.state).toBe('ready');
    } finally {
      await env.close();
    }
  });

  test('EPUB/PDF export integrates active cover and anchored scene images; omits archived/unattached', async () => {
    const env = await createTestEnv({ startWorker: true, mockDelayMs: 0 });
    try {
      const { bookId, branchId, base, chapter } = await imageReadyBook(env, 'Illustrated Book');
      await env.api('PUT', '/api/settings/image-defaults', { cover: { provider: 'mock', model: 'mock-image' }, scene: { provider: 'mock', model: 'mock-image' }, aspectScene: '3:2' });
      // Generate cover
      const cg = await env.api('POST', `/api/books/${bookId}/cover/generate`, {});
      const cgRun = await waitForRun(env.ctx, cg.body.runId, 15000);
      expect(cgRun.status).toBe('completed');
      const cover = (await env.api('GET', `/api/books/${bookId}/cover`)).body;
      expect(cover.active).toBeTruthy();
      // Scene image anchored after block 1
      const gen = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'The sealed gate in mist', anchor: { blockId: 'img-blk-1' } });
      const genRun = await waitForRun(env.ctx, gen.body.runId, 15000);
      expect(genRun.status).toBe('completed');
      const imgId = gen.body.imageId;
      // Second scene image anchored to a block that will later be removed from active revision (orphan)
      const orphanGen = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'A doomed guard', anchor: { blockId: 'img-blk-2' } });
      const orphanRun = await waitForRun(env.ctx, orphanGen.body.runId, 15000);
      expect(orphanRun.status).toBe('completed');
      const orphanId = orphanGen.body.imageId;
      // Third image archived -> excluded
      const archGen = await env.api('POST', `${base}/chapters/${chapter.id}/images/generate`, { prompt: 'Archived image', anchor: { blockId: 'img-blk-1' } });
      await waitForRun(env.ctx, archGen.body.runId, 15000);
      await env.api('POST', `/api/images/${archGen.body.imageId}/archive`);
      // Rewrite chapter revision keeping block 1 but removing block 2 (orphans orphanId)
      await env.api('POST', `${base}/chapters/${chapter.id}/revisions`, {
        docJson: [{ id: 'img-blk-1', type: 'paragraph', content: [{ type: 'text', text: 'Mara Voss stood before the sealed gate as mist rolled over the stones.' }] }],
      });
      // Export EPUB with cover + images
      const epubStart = await env.api('POST', `/api/books/${bookId}/export`, { format: 'epub', branchId, includeImages: true, includeCover: true });
      const epubRun = await waitForRun(env.ctx, epubStart.body.runId, 20000);
      expect(epubRun.status).toBe('completed');
      const epubResult = epubRun.result as any;
      expect(epubResult.hasCover).toBe(true);
      expect(epubResult.images).toBe(1);
      expect(epubResult.warnings.some((w: any) => w.includes('unattached'))).toBe(true);
      const bytes = new Uint8Array(await (await env.app.request(epubResult.downloadUrl, { headers: { Authorization: `Bearer ${env.launchToken}` } })).arrayBuffer());
      const files = unzipSync(bytes);
      const opf = strFromU8(files['OEBPS/content.opf']);
      expect(opf).toContain('properties="cover-image"');
      expect(opf).toContain('images/cover.svg');
      expect(files['OEBPS/cover.xhtml']).toBeDefined();
      expect(files['OEBPS/images/cover.svg']).toBeDefined();
      const coverSvgText = strFromU8(files['OEBPS/images/cover.svg']);
      expect(coverSvgText).toContain('>Illustrated<');
      expect(coverSvgText).toContain('>Book<');
      expect(coverSvgText).toContain('Test Author');
      const chXhtml = strFromU8(files['OEBPS/chapters/ch1.xhtml']);
      expect(chXhtml).toContain('scene-image');
      expect(chXhtml).toContain(`../images/${imgId}.png`);
      expect(chXhtml).not.toContain(orphanId);
      expect(chXhtml).not.toContain(archGen.body.imageId);
      expect(files[`OEBPS/images/${imgId}.png`]).toBeDefined();
      expect(strFromU8(files['OEBPS/nav.xhtml'])).toContain('The Gate');
      // EPUB without cover/images
      const epub2Start = await env.api('POST', `/api/books/${bookId}/export`, { format: 'epub', branchId, includeImages: false, includeCover: false });
      const epub2Run = await waitForRun(env.ctx, epub2Start.body.runId, 20000);
      expect(epub2Run.status).toBe('completed');
      const files2 = unzipSync(new Uint8Array(await (await env.app.request((epub2Run.result as any).downloadUrl, { headers: { Authorization: `Bearer ${env.launchToken}` } })).arrayBuffer()));
      expect(strFromU8(files2['OEBPS/content.opf'])).not.toContain('cover-image');
      expect(strFromU8(files2['OEBPS/chapters/ch1.xhtml'])).not.toContain('scene-image');
      // PDF with cover + image
      const pdfStart = await env.api('POST', `/api/books/${bookId}/export`, { format: 'pdf', branchId, includeImages: true, includeCover: true, pageSize: '6x9' });
      const pdfRun = await waitForRun(env.ctx, pdfStart.body.runId, 20000);
      expect(pdfRun.status).toBe('completed');
      const pdfResult = pdfRun.result as any;
      expect(pdfResult.hasCover).toBe(true);
      expect(pdfResult.images).toBe(1);
      const pdfBytes = new Uint8Array(await (await env.app.request(pdfResult.downloadUrl, { headers: { Authorization: `Bearer ${env.launchToken}` } })).arrayBuffer());
      const pdfText = strFromU8(pdfBytes);
      expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
      const imageObjects = pdfText.match(/\/Subtype \/Image/g) ?? [];
      expect(imageObjects.length).toBeGreaterThanOrEqual(2); // cover art + scene image
      expect(pdfText).toContain('/MediaBox [0 0 432 648]');
    } finally {
      await env.close();
    }
  });
});
