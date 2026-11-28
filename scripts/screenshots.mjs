/* global document, window */
// Captures inspector screenshots for docs/screenshots against a running `npm run dev`.
// Usage: PW_CHROMIUM=/path/to/chrome node scripts/screenshots.mjs
import { chromium } from '@playwright/test';

const base = process.env.BASE_URL || 'http://localhost:8787';
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || process.env.CHROME_PATH });

async function capture(scenario, file, waitFor, timeout) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  await page.goto(base);
  await page.locator('#cfg-mode').filter({ hasText: 'mock' }).waitFor();
  await page.getByLabel('Amount (KES, whole shillings)').fill('150');
  await page
    .getByLabel('Phone (synthetic test number)')
    .fill(`07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`);
  await page.getByLabel('Scenario (mock mode)').selectOption(scenario);
  await page.getByRole('button', { name: 'Send STK Push' }).click();
  await page.locator('#status-line').filter({ hasText: waitFor }).waitFor({ timeout });
  await page.waitForTimeout(1500);
  // Open the callback JSON so the redaction is visible.
  const cb = page.locator('#timeline li').filter({ hasText: 'callback_received' }).locator('details').first();
  if (await cb.count()) await cb.locator('summary').click();
  // Header, form and live timeline only, to keep each PNG small.
  const height = await page.evaluate(() => {
    const card = document.getElementById('live-h').closest('section');
    return Math.ceil(card.getBoundingClientRect().bottom + window.scrollY + 16);
  });
  await page.screenshot({
    path: `docs/screenshots/${file}`,
    fullPage: true,
    clip: { x: 0, y: 0, width: 1280, height },
  });
  await page.close();
}

await capture('success', 'inspector-success.png', 'Succeeded', 30_000);
await capture('late_success', 'inspector-late-success.png', 'Needs review', 180_000);
await browser.close();
