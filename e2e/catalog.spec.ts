import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox', { name: 'Search tools' })).toBeVisible();
});

// The catalog grows continuously (daily automation, ongoing curation), so tests read the
// live total instead of hardcoding a count that goes stale on the next catalog update.
async function readTotal(page: Page): Promise<string> {
  const text = await page.getByText(/^\d+ \/ \d+ tools$/).textContent();
  return text!.match(/\/ (\d+) tools/)![1];
}

test('loads, searches, opens details, favorites, and restores the URL state', async ({ page }) => {
  const total = await readTotal(page);
  const search = page.getByRole('searchbox', { name: 'Search tools' });
  await search.fill('Ollama');
  await expect(page).toHaveURL(/q=Ollama/);
  await expect(page.getByText(new RegExp(`^\\d+ / ${total} tools$`))).toBeVisible();

  await page.getByRole('button', { name: 'Open details for Ollama', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Add Ollama to favorites', exact: true }).click();
  await page.getByRole('button', { name: /Show favorites/ }).click();
  await expect(page.getByText(`1 / ${total} tools`, { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('searchbox', { name: 'Search tools' })).toHaveValue('Ollama');
});

test('returns a useful empty state and can reset it', async ({ page }) => {
  const total = await readTotal(page);
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('no-such-atlas-tool-xyz');
  await expect(page.getByText('No tools match your filters')).toBeVisible();
  await expect(page.getByText('0%')).toBeVisible();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(page.getByText(`${total} / ${total} tools`, { exact: true })).toBeVisible();
});

test('has no automatically detectable serious accessibility violations', async ({ page }) => {
  const total = await readTotal(page);
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('Ollama');
  await expect(page.getByText(new RegExp(`^\\d+ / ${total} tools$`))).toBeVisible();
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).exclude('[data-sonner-toaster]').analyze();
  const serious = results.violations.filter(v => ['serious', 'critical'].includes(v.impact ?? ''));
  expect(serious).toEqual([]);
});

for (const view of ['grid', 'table', 'analytics', 'compare'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`${view} view (${theme}) has no errors, overflow or serious accessibility violations`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => {
        // Owner avatars come from github.com and may be unavailable to a test runner.
        if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text());
      });
      await page.addInitScript(value => localStorage.setItem('osi-atlas-theme-v1', value), theme);
      await page.goto(`/?view=${view}`);
      await expect(page.getByRole('searchbox', { name: 'Search tools' })).toBeVisible();
      await expect(page.getByRole('status')).toHaveCount(0);
      await page.waitForTimeout(800);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, 'horizontal page overflow').toBeLessThanOrEqual(0);
      const results = await new AxeBuilder({ page }).exclude('[data-sonner-toaster]').analyze();
      const serious = results.violations
        .filter(v => ['serious', 'critical'].includes(v.impact ?? ''))
        .map(v => ({ id: v.id, nodes: v.nodes.length, first: v.nodes[0]?.html }));
      expect(serious).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test('mounts the grid one page at a time and loads more on demand', async ({ page }) => {
  const total = Number(await readTotal(page));
  const cards = page.getByRole('article');
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeLessThan(total);
  const before = await cards.count();
  await page.getByRole('button', { name: /Show more/ }).scrollIntoViewIfNeeded();
  await expect.poll(() => cards.count()).toBeGreaterThan(before);
});

// Tablet and narrow widths: the desktop and phone projects alone missed a header
// that overflowed at 820px and a view switcher that overflowed at 320px (400% zoom).
for (const width of [320, 768, 820, 1024]) {
  test(`has no horizontal page overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.getByRole('searchbox', { name: 'Search tools' })).toBeVisible();
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'horizontal page overflow').toBeLessThanOrEqual(0);
    await expect(page.getByRole('button', { name: 'Toggle theme' })).toBeInViewport({ ratio: 1 });
    // The sync status and rate-limit notice stay visible from tablet width up.
    if (width >= 768) await expect(page.getByText(/ live · |Snapshot data|Rate limit/)).toBeInViewport({ ratio: 1 });
  });
}

test('returns focus to the opening control when the detail panel closes', async ({ page }) => {
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('Ollama');
  const opener = page.getByRole('button', { name: 'Open details for Ollama', exact: true });
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('moves focus to the results when a tool opened from the command palette closes', async ({ page }) => {
  const paletteInput = page.getByPlaceholder('Search tools, jump to a view, toggle theme…');
  // The palette is lazy-loaded; its shortcut listener exists once the chunk arrives.
  await expect(async () => {
    await page.keyboard.press('Control+k');
    await expect(paletteInput).toBeVisible({ timeout: 2000 });
  }).toPass();
  await paletteInput.fill('Ollama');
  await page.getByRole('option', { name: /^Ollama/ }).first().click();
  await expect(page.getByRole('dialog', { name: /Ollama/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#tool-results')).toBeFocused();
});

test('header controls meet the 24px minimum target size', async ({ page }) => {
  for (const name of ['Dismiss', 'Toggle theme', 'GitHub token settings']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box, name).not.toBeNull();
    expect(Math.min(box!.width, box!.height), name).toBeGreaterThanOrEqual(24);
  }
});

test('switching category does not blank the top cards', async ({ page }) => {
  await page.waitForTimeout(1200); // let the first-load fade finish
  const category = page.getByRole('button', { name: /^Workflow & Low-Code/ }).first();
  await category.scrollIntoViewIfNeeded();
  const frames = await page.evaluate(async () => {
    const button = [...document.querySelectorAll('button')].find(b => /^Workflow & Low-Code/.test(b.textContent?.trim() ?? ''))!;
    button.click();
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      for (const card of [...document.querySelectorAll('article')].slice(0, 4)) {
        const inner = card.querySelector('p') ?? card;
        const opacity = Number(getComputedStyle(card).opacity);
        if (opacity < 1 || !inner.checkVisibility({ contentVisibilityAuto: true })) seen.push(`frame ${i}: opacity ${opacity}`);
      }
    }
    return seen;
  });
  expect(frames).toEqual([]);
});
