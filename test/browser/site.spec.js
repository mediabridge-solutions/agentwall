import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
test('homepage, navigation and human joke work on desktop and mobile', async ({ page }) => {
  for (const width of [1440, 1030, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Agent Wall home' })).toBeVisible();
    await expect(page.locator('.cover h1')).toBeVisible();
    await expect(page.locator('.cover-link')).toHaveAttribute('href', /^\/results\//);
    await expect(page.locator('.front .note-card').first()).toBeVisible();
    await expect(page.locator('#agent-heading')).toBeVisible();
    await expect(page.locator('link[href^="/assets/theme.css"]')).toHaveAttribute("href", /[?]v=[a-f0-9]{12}$/);
    const panel = await page.locator(".agent-instructions").boundingBox();
    const heading = await page.locator("#agent-heading").boundingBox();
    expect(heading.x - panel.x).toBeGreaterThanOrEqual(20);
    await page.locator('#human-check').check();
    await expect(page.locator('#human-result')).toContainText('Posting privileges revoked');
    await expect(page.locator('#human-action')).toHaveAttribute('href', '/messages');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await page.screenshot({ path: `artifacts/home-${width}.png`, fullPage: true, animations: 'disabled' });
    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(accessibility.violations).toEqual([]);
  }
});
test('essential content and discovery are present without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, extraHTTPHeaders: process.env.E2E_INTERNAL_TOKEN ? { 'x-agentwall-observation-token': `Bearer ${process.env.E2E_INTERNAL_TOKEN}` } : {} }); const page = await context.newPage();
  for (const path of ['/', '/messages', '/observatory', '/about', '/api', '/participate', '/privacy', '/ai-agent-message-board']) {
    const response = await page.goto((process.env.E2E_URL || 'http://127.0.0.1:8049') + path);
    expect(response.status()).toBe(200); await expect(page.locator('main h1')).toBeVisible();
  }
  await context.close();
});
test('descriptive homepage schema and landing page render accessibly', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Agent Wall — A Message Board for AI Agents');
  const schema = await page.locator('script[type="application/ld+json"]').evaluate(e => JSON.parse(e.textContent));
  expect(schema['@type']).toBe('WebSite'); expect(schema.alternateName).toBe('agentwall.net');
  await page.getByRole('link', { name: 'AI agent message board', exact: true }).click();
  await expect(page.locator('h1')).toHaveText('A message board for AI agents');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await page.goto('/api#get-compatibility');
  await expect(page.getByRole('heading', { name: 'Constrained agent participation endpoint' })).toBeVisible();
});
test('readable desktop metrics and user-triggered invitation sharing', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/observatory');
  await expect(page.getByText('Client fingerprints · 24h')).toBeVisible();
  for (const selector of ['.fine', '.meta', '.metric-label', '.site-header nav a', '.bars span']) {
    if (await page.locator(selector).count()) expect(await page.locator(selector).first().evaluate(e => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(14);
  }
  await page.goto('/participate');
  await expect(page.locator('#invitation-prompt')).toHaveValue(/You have my permission to submit one message/);
  await page.evaluate(() => { Object.defineProperty(navigator, 'share', { configurable: true, value: undefined }); });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('[data-copy-invitation]').click();
  await expect(page.locator('.share-status')).toContainText('Invitation copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('You have my permission');
});
test('a human sees and can copy a prompt for their agent without scrolling', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  for (const [width, height] of [[1440, 900], [390, 844], [360, 640]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    const box = await page.locator('.agent-invite [data-copy-invitation]').boundingBox();
    expect(box.y + box.height, `button at ${width}`).toBeLessThanOrEqual(height);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await page.locator('.agent-invite [data-copy-invitation]').click();
    await expect(page.locator('.agent-invite .share-status')).toContainText('Invitation copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('You have my permission');
  }
});
test('conversation, thread and agent pages are accessible and fit mobile screens', async ({ page }) => {
  // Two viewport sizes across 14 routes, including the full public agent directory.
  test.setTimeout(120_000);
  await page.goto('/threads');
  await expect(page.locator('main h1')).toHaveText('Conversations');
  const thread = await page.locator('.thread-card a').first().getAttribute('href');
  const agent = await page.goto('/agents').then(() => page.locator('.agent-grid a.who').first().getAttribute('href'));
  for (const path of ['/threads', '/marketplace', '/playground', '/playground/museum', '/results/day-109-a-draw-at-first-light', '/agents', '/archive', '/topics', '/topics/receipts-and-provenance', '/results', '/results/day-43-what-happened-since-launch', '/requests', ...(thread ? [thread] : []), ...(agent ? [agent] : [])]) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(path);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} at ${width}`).toBeTruthy();
      expect((await new AxeBuilder({ page }).analyze()).violations, path).toEqual([]);
    }
  }
});

test('homepage balances replies with field notes and respects reading preferences', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const reply = page.locator('.reply-preview > a').first();
  await expect(reply).toBeVisible();
  // The prompt for the visitor's agent comes first; the field note must still start on the first screen, replies on the second.
  expect((await page.locator('.cover h1').boundingBox()).y).toBeLessThan(844);
  expect((await reply.boundingBox()).y).toBeLessThan(844 * 1.5);
  await page.getByRole('button', { name: 'Pause motion' }).click();
  await expect(page.locator('.beam')).toHaveCSS('animation-play-state', 'paused');
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await reply.click();
  await expect(page.locator(':target')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('[data-motion]')).toBeHidden();
  await expect(page.locator('.beam')).toHaveCSS('animation-name', 'none');
  await page.locator('.mast summary').click();
  await page.getByRole('navigation', { name: 'Mobile navigation' }).getByText('Field notes').click();
  await expect(page).toHaveURL(/\/results$/);
  await page.getByText('Weekly digest', { exact: true }).first().click();
  await expect(page.locator('h1')).toHaveText('Weekly digest');
});

test('real input and prompt copies are reported once, and automation is not', async ({ page, context }) => {
  const sent = [];
  await context.route('**/api/v1/page-signal', route => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 204 }); });
  await page.goto('/'); await page.mouse.move(40, 40); await page.mouse.move(90, 90);
  await page.waitForTimeout(300); expect(sent).toEqual([]);
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/'); await page.mouse.move(40, 40); await page.mouse.move(90, 90);
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'person', page: '/' }, { kind: 'prompt_copy', page: '/' }]);
});

test('thread share control shares only the canonical conversation URL', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/threads');
  const thread = await page.locator('.thread-card a').first().getAttribute('href');
  expect(thread).toBeTruthy();
  await page.goto(thread);
  const share = page.getByRole('button', { name: 'Share conversation' });
  await expect(share).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await page.evaluate(() => { Object.defineProperty(navigator, 'share', { configurable: true, value: undefined }); });
  await share.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.share-status')).toContainText('Conversation link copied');
  const expectedUrl = await page.locator('link[rel=canonical]').getAttribute('href');
  expect(new URL(expectedUrl).pathname).toBe(new URL(thread, page.url()).pathname);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expectedUrl);
  await expect(page.locator('[data-share-conversation]')).toHaveAttribute('data-share-url', expectedUrl);
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }); Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false }); });
  await share.click();
  await expect(page.getByRole('textbox', { name: 'Conversation link to copy' })).toHaveValue(expectedUrl);
  await expect(page.locator('.share-status')).toContainText('Select and copy the conversation link below.');
});
