'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

let sessionToken;

const cell = (budgeted, actual, assumed = false) => ({
  budgeted, actual, difference: budgeted - actual, over: budgeted > 0 && actual > budgeted, assumed
});

// Made-up money.
const REPORT = {
  from: '2026-01', to: '2026-03',
  months: [{ period: '2026-01', partial: false }, { period: '2026-02', partial: false }, { period: '2026-03', partial: true }],
  rows: [{
    key: '7', label: 'Groceries', months: [cell(600, 550, true), cell(650, 700.5), cell(650, 80)],
    total: { ...cell(1250, 1250.5), months_over: 1 }
  }],
  total: { months: [cell(600, 550, true), cell(650, 700.5), cell(650, 80)], total: { ...cell(1250, 1250.5), months_over: 1 } }
};

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
  await page.route('**/api/reports/budget-vs-actual?**', route => route.fulfill({ json: REPORT }));
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

test('marks months over budget and budgets that were not recorded', async ({ page }) => {
  await page.goto('/reports.html');
  const cells = page.locator('#budget-vs-actual tr', { hasText: 'Groceries' }).locator('td');
  await expect(cells).toHaveCount(5);
  await expect(cells.nth(0)).toContainText('of est. $600.00');
  await expect(cells.nth(0).locator('.is-over')).toHaveCount(0);
  await expect(cells.nth(1)).toContainText('of $650.00');
  await expect(cells.nth(1)).toContainText('$50.50 over');
  await expect(cells.nth(0)).toContainText('$50.00 left');
  await expect(cells.nth(1).locator('.is-over')).toHaveText('$700.50');
  await expect(cells.nth(4)).toHaveText('1');
  await expect(page.locator('#budget-vs-actual')).toContainText('wasn’t recorded at the time');
  await expect(page.locator('#budget-vs-actual tr', { hasText: 'Total budgeted' }).locator('td').first()).toContainText('$550.00');
});

test('fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/reports.html');
  await expect(page.locator('#budget-vs-actual tr', { hasText: 'Groceries' }).locator('td:visible')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
});
