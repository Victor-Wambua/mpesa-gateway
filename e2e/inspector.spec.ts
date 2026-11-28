import { expect, test } from '@playwright/test';

test('inspector: start a mock success payment and watch it settle', async ({ page }) => {
  const foreign: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith('http://localhost:8787/') && !r.url().startsWith('data:')) foreign.push(r.url());
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto('/');
  await expect(page.locator('h1')).toHaveCount(1);
  await expect(page.getByText('Sandbox. No real money moves.')).toBeVisible();
  await expect(page.locator('#cfg-mode')).toContainText('mock');

  await page.getByLabel('Amount (KES, whole shillings)').fill('120');
  // A fresh synthetic number per run keeps the per-phone rate limit out of the way.
  const local = `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  await page.getByLabel('Phone (synthetic test number)').fill(local);
  await page.getByLabel('Scenario (mock mode)').selectOption('success');
  await page.getByRole('button', { name: 'Send STK Push' }).click();

  await expect(page.locator('#status-line')).toContainText('Succeeded', { timeout: 20_000 });
  await expect(page.locator('#machine [aria-current="step"]')).toHaveText('succeeded');
  const timeline = page.locator('#timeline');
  for (const kind of ['request_sent', 'daraja_accepted', 'callback_received', 'query_result']) {
    await expect(timeline.getByText(kind, { exact: true }).first()).toBeVisible();
  }
  await expect(timeline).not.toContainText(local);
  await expect(timeline).not.toContainText(`254${local.slice(1)}`);
  await expect(page.locator('#rec-ledger')).toContainText('Ledger balances');

  // Responsive: no horizontal page scroll at any project viewport.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // Touch targets: every button and form control is at least 44px tall.
  const small = await page.$$eval('button:not([hidden]), input, select, summary', (els) =>
    els
      .filter((e) => (e as HTMLElement).offsetParent !== null && e.getBoundingClientRect().height < 44)
      .map((e) => e.outerHTML.slice(0, 80)),
  );
  expect(small).toEqual([]);

  expect(foreign).toEqual([]);
  expect(errors).toEqual([]);
});

test('inspector: form controls are labelled and keyboard reachable', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#cfg-mode')).toContainText('mock');
  for (const id of ['amount', 'phone', 'scenario']) {
    await expect(page.locator(`label[for="${id}"]`)).toHaveCount(1);
  }
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip')).toBeFocused();
});
