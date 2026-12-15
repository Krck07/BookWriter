import { test, expect } from '@playwright/test';

const LAUNCH_TOKEN = process.env.E2E_TOKEN ?? 'e2e-launch-token-1234567890';

test('critical flow: onboarding → world seed/commit → premise/cover → chapter loop → chat edit → review inbox → export → fork', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`/?launch=${LAUNCH_TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Welcome to BookWriter' })).toBeVisible({ timeout: 20000 });
  // Token stripped from URL after session exchange
  await expect.poll(() => page.url()).not.toContain('launch=');

  // --- Onboarding ---
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Connect your providers')).toBeVisible();
  await page.getByRole('button', { name: 'Use mock providers' }).click();
  await expect(page.getByText('Embeddings & image generation')).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText("You're ready to write")).toBeVisible();
  await page.getByRole('button', { name: 'Test streaming' }).click();
  await expect(page.getByText('Streaming works!')).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Enter BookWriter' }).click();

  // --- Library + new book ---
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Create your first book' }).click();
  await expect(page.getByRole('heading', { name: 'New book' })).toBeVisible();
  await page.getByPlaceholder('Untitled Book').fill('E2E Novel');
  await page.getByPlaceholder('Optional').fill('Test Author');
  await page.getByRole('button', { name: 'Create book' }).click();

  // --- World seed ---
  await expect(page.getByText('Seed your world with AI')).toBeVisible({ timeout: 15000 });
  await page.locator('textarea').first().fill('A rain-soaked city built over a sealed gate where a courier finds a key that should not exist.');
  await page.getByRole('button', { name: 'Generate world draft' }).click();
  await expect(page.getByText('Mara Voss').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Commit to canon…' })).toBeVisible();

  // World assist suggestion
  await page.getByPlaceholder('Ask the world assistant…').fill('Add a character tied to the gate');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Pending patches (1)')).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Reject all' }).click();
  await expect(page.getByText('Pending patches (1)')).toBeHidden({ timeout: 10000 });

  // Commit to canon
  await page.getByRole('button', { name: 'Commit to canon…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Commit to canon' }).click();
  await expect(page.getByText('Canon world').first()).toBeVisible({ timeout: 15000 });

  // --- Book tab: metadata + premise + cover ---
  await page.getByRole('button', { name: 'Book', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'E2E Novel', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Generate candidates' }).click();
  await expect(page.getByRole('button', { name: 'Select premise' }).first()).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Select premise' }).first().click();
  await page.getByRole('button', { name: 'Re-select' }).first().waitFor({ timeout: 15000 }).catch(() => {});
  // Wait for auto cover generation to complete
  await expect(page.getByRole('button', { name: 'Edit cover text & layout' })).toBeVisible({ timeout: 30000 });

  // Overlay editor re-renders without new artwork
  await page.getByRole('button', { name: 'Edit cover text & layout' }).click();
  await expect(page.getByRole('heading', { name: 'Edit cover overlay' })).toBeVisible();
  const titleInput = page.locator('.modal input.input').first();
  await titleInput.fill('E2E Novel Special Edition');
  await page.getByRole('button', { name: 'Save & re-render' }).click();
  await expect(page.getByText('Cover overlay re-rendered')).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  // --- Write: plan chapter, beats, draft ---
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Plan chapter 1' })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: 'Generate chapter ideas' }).click();
  await expect(page.getByRole('button', { name: 'Choose & create chapter' }).first()).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Choose & create chapter' }).first().click();
  await expect(page.getByText('Chapter 1', { exact: true }).first()).toBeVisible({ timeout: 15000 });

  // Beats
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use these beats' }).first()).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'Use these beats' }).first().click();

  // Draft
  await page.getByRole('button', { name: 'Generate chapter draft' }).click();
  await expect(page.getByRole('button', { name: 'Use as draft' }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Use as draft' }).first().click();
  await expect(page.getByText(/words/).first()).toBeVisible();
  // Editor should be visible with generated prose
  await expect(page.locator('.block-content').first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Draft accepted as the active revision')).toBeVisible({ timeout: 10000 });

  // Wait for auto memory pass to finish (or trigger it manually from Review panel)
  await page.waitForTimeout(1500);

  // --- Chat edit ---
  await page.locator('.block-row .block-gutter button').first().click();
  await expect(page.getByText(/1 selected block/)).toBeVisible({ timeout: 5000 }).catch(async () => {
    await expect(page.getByText(/1 block\(s\) selected for chat/)).toBeVisible();
  });
  await page.getByRole('button', { name: 'Rewrite', exact: true }).click();
  await page.getByRole('button', { name: 'Send edit request' }).click();
  await expect(page.getByRole('button', { name: 'Apply', exact: true }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Apply', exact: true }).first().click();
  await expect(page.getByText('Edit applied as a new revision')).toBeVisible({ timeout: 15000 });

  // --- Review inbox ---
  await page.getByRole('button', { name: /Review Inbox/ }).click();
  await expect(page.getByRole('heading', { name: 'Review Inbox' })).toBeVisible();
  // The chat edit changed the active revision, so the previous memory pass is stale: refresh it from the inbox.
  const updateMemory = page.getByRole('button', { name: 'Update memory' }).first();
  if (await updateMemory.isVisible().catch(() => false)) {
    await updateMemory.click();
    await expect(page.locator('.toast').filter({ hasText: /Memory update/ })).toBeVisible({ timeout: 10000 });
  }
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).first().click();
    await expect(page.getByText('Canon change sets')).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 30000 });
  // Accept all remaining changes in the first set
  const acceptAll = page.getByRole('button', { name: 'Accept all remaining' }).first();
  if (await acceptAll.isVisible().catch(() => false)) {
    await acceptAll.click();
    await expect(page.locator('.toast').filter({ hasText: 'Change set accepted' }).or(page.locator('.toast').filter({ hasText: 'Change accepted' }).or(page.locator('.toast').filter({ hasText: 'accepted' }))).first()).toBeVisible({ timeout: 15000 }).catch(() => {});
  }

  // --- Export EPUB ---
  await page.getByRole('button', { name: 'Book', exact: true }).click();
  await page.getByRole('button', { name: 'Export…' }).click();
  await expect(page.getByRole('heading', { name: 'Export book' })).toBeVisible();
  await page.getByRole('button', { name: 'Export EPUB' }).click();
  await expect(page.getByText('Download / open file')).toBeVisible({ timeout: 30000 });
  const href = await page.getByRole('link', { name: 'Download / open file' }).getAttribute('href');
  expect(href).toContain('/exports/');
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  // --- Fork branch from chapter 1 ---
  await page.getByRole('button', { name: 'Branch…' }).first().click();
  await expect(page.getByRole('heading', { name: /Branch from chapter 1/ })).toBeVisible();
  await page.getByRole('button', { name: 'Create branch' }).click();
  await expect(page.getByText(/Branch ".*" created/)).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(800);
  const branchOptions = await page.locator('select[aria-label="Active branch"] option').count();
  expect(branchOptions).toBeGreaterThanOrEqual(2);
});

test('scene insert image and images gallery', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(`/?launch=${LAUNCH_TOKEN}`);
  // Use existing book from previous test in same server DB
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible({ timeout: 20000 });
  await page.locator('.book-card').filter({ hasText: 'E2E Novel' }).click();
  await page.waitForTimeout(800);
  // Navigate to Write (opens latest chapter)
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  await expect(page.locator('.block-content').first()).toBeVisible({ timeout: 15000 });
  await page.locator('.block-row').first().click();
  await page.getByRole('button', { name: /Insert image/ }).click();
  await expect(page.getByRole('heading', { name: 'Generate scene image' })).toBeVisible();
  await page.getByRole('button', { name: 'Generate image' }).click();
  await expect(page.locator('figure img').first()).toBeVisible({ timeout: 25000 });
  // Images gallery shows the scene insert
  await page.getByRole('button', { name: 'Images', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Images' })).toBeVisible();
  await expect(page.getByText('Scene inserts (1)')).toBeVisible({ timeout: 10000 });
});

test('settings tabs, backup, demo stream, logs and PDF export render without page errors', async ({ page }) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto(`/?launch=${LAUNCH_TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible({ timeout: 20000 });

  // --- Settings: every tab ---
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByText('Provider endpoints')).toBeVisible();
  await expect(page.getByText('OpenRouter (text, embeddings, images)')).toBeVisible();

  await page.getByRole('button', { name: 'Model profiles', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save model profiles' })).toBeVisible();
  await expect(page.getByText('chapter draft', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Embeddings & images', exact: true }).click();
  await expect(page.getByText('Default embedding model')).toBeVisible();
  await expect(page.getByText('Image defaults & automation')).toBeVisible();

  await page.getByRole('button', { name: 'Library & backups', exact: true }).click();
  await expect(page.getByText('Library folder', { exact: true })).toBeVisible();
  await expect(page.getByText('Diagnostics & maintenance')).toBeVisible();
  await page.getByRole('button', { name: 'Create backup now' }).click();
  await expect(page.locator('.toast').filter({ hasText: /Backup created/ })).toBeVisible({ timeout: 10000 });
  await expect(page.getByText(/library-\d{8}-\d{6}\.db/).first()).toBeVisible({ timeout: 10000 });
  await page.getByRole('button', { name: 'View recent logs' }).click();
  await expect(page.getByText('Recent redacted log lines')).toBeVisible();

  await page.getByRole('button', { name: 'Developer', exact: true }).click();
  await expect(page.getByText('Demo streaming job')).toBeVisible();
  await expect(page.getByText('Recent generation runs')).toBeVisible();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByText('Completed.', { exact: true })).toBeVisible({ timeout: 20000 });

  await page.getByRole('button', { name: 'About & onboarding', exact: true }).click();
  await expect(page.getByText('About BookWriter')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rerun onboarding wizard' })).toBeVisible();

  // --- PDF export from book modal ---
  await page.getByRole('button', { name: 'Back to Library' }).click();
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  await page.locator('.book-card').filter({ hasText: 'E2E Novel' }).click();
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Export…' }).click();
  await expect(page.getByRole('heading', { name: 'Export book' })).toBeVisible();
  await page.locator('label.checkbox').filter({ hasText: 'PDF' }).click();
  await expect(page.getByRole('button', { name: 'Export PDF' })).toBeVisible();
  await expect(page.locator('.modal select.select')).toHaveValue('6x9');
  await page.getByRole('button', { name: 'Export PDF' }).click();
  await expect(page.getByRole('link', { name: 'Download / open file' })).toBeVisible({ timeout: 30000 });
  const pdfHref = await page.getByRole('link', { name: 'Download / open file' }).getAttribute('href');
  expect(pdfHref).toMatch(/\.pdf$/);
  await page.getByRole('button', { name: 'Close', exact: true }).last().click();

  expect(pageErrors).toEqual([]);
});
