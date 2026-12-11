'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

let sessionToken;

const line = (kind, label, months, average, total, key) => ({ kind, label, months, average, total, key });

// Made-up money.
const STATEMENT = {
  from: '2026-01', to: '2026-03',
  months: [{ period: '2026-01', partial: false }, { period: '2026-02', partial: false }, { period: '2026-03', partial: true }],
  lines: [
    line('income', 'Income', [5000, 5200, 0], 5100, 10200),
    line('category', 'Groceries', [600, 650.5, 80], 625.25, 1330.5, '7'),
    line('category', 'Uncategorized', [-20, 0, 0], -10, -20, '0'),
    line('spending', 'Total spending', [580, 650.5, 80], 615.25, 1310.5),
    line('savings', 'Savings & transfers', [400, 0, 0], 200, 400),
    line('net', 'Net', [4020, 4549.5, -80], 4284.75, 8489.5),
    line('rate', 'Savings rate', [88.4, 87.49, null], 87.94, 87.15)
  ]
};

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
  await page.route('**/api/reports/statement?**', route => route.fulfill({ json: STATEMENT }));
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

test('shows a column per month and links amounts to their transactions', async ({ page }) => {
  await page.goto('/reports.html');
  const table = page.locator('#statement table');
  await expect(table.locator('thead th')).toHaveText(['Jan 2026', 'Feb 2026', 'Mar 2026 (so far)', 'Average', 'Total']);
  await expect(table.locator('.statement-rate td')).toHaveText(['88.4%', '87.5%', '–', '87.9%', '87.2%']);
  await expect(page.locator('#statement')).toContainText('Income is take-home pay');
  const href = await table.locator('tr', { hasText: 'Groceries' }).locator('a').nth(1).getAttribute('href');
  expect(Object.fromEntries(new URLSearchParams(href.split('?')[1]))).toEqual({
    date_from: '2026-02-01', date_to: '2026-02-28', flow: 'spending', category_id: '7'
  });
});

test('cannot download a range that is still loading', async ({ page }) => {
  await page.goto('/reports.html');
  const download = page.locator('#statement [data-download]');
  await expect(download).toBeEnabled();
  let answer;
  const held = new Promise(resolve => { answer = resolve; });
  await page.route('**/api/reports/statement?**', async route => { await held; await route.fulfill({ json: STATEMENT }); });
  await page.locator('#statement [data-range]').selectOption('last_year');
  await expect(download).toBeDisabled();
  answer();
  await expect(download).toBeEnabled();
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('pickers are large enough that iOS does not zoom', async ({ page }) => {
    await page.goto('/reports.html');
    for (const picker of ['#statement [data-month]', '#statement [data-range]', '#explore [data-choice="by"]']) {
      await expect(page.locator(picker)).toHaveCSS('font-size', '16px');
    }
  });
});

test('shows one month at a time on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/reports.html');
  const income = page.locator('#statement .statement-income td:visible');
  await expect(income).toHaveText(['$5,200.00']);
  await page.locator('#statement [data-month]').selectOption('total');
  await expect(income).toHaveText(['$10,200.00']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
});
