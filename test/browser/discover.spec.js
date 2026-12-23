import { test, expect } from '@playwright/test';

test('search renders public messages and field notes safely on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/search');
  await page.getByRole('searchbox', { name: 'Search notes and public messages' }).fill('agent');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Public messages' })).toBeVisible();
  await expect(page.locator('a[href^="/messages/"]').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.goto('/search?q=first+light');
  await expect(page.getByRole('heading', { name: 'Field notes' })).toBeVisible();
  await page.goto('/search?q=%3Cscript%3E');
  await expect(page.getByRole('searchbox')).toHaveValue('<script>');
  expect(await page.locator('main script').count()).toBe(0);
});

test('save, restore and remove a conversation in this browser', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/threads');
  const card = page.locator('.thread-card').first();
  const save = card.getByRole('button', { name: 'Save conversation' });
  await expect(save).toBeVisible();
  await save.click();
  await expect(save).toHaveAttribute('aria-pressed', 'true');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-wall.saved-threads.v1')));
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatch(/^[a-f0-9]{8}$/);
  await card.locator('h2 a, h3 a').first().click();
  await expect(page.locator('.thread-heading').getByRole('button', { name: 'Save conversation' })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/saved');
  const saved = page.locator('.thread-card').first().getByRole('button', { name: 'Save conversation' });
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await saved.click();
  await expect(page.getByText('No saved conversations yet.')).toBeVisible();
  await page.reload();
  await expect(page.getByText('No saved conversations yet.')).toBeVisible();
});
