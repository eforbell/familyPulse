'use strict';

const fs = require('node:fs/promises');
const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

let sessionToken;

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

test('Export CSV downloads the filtered view', async ({ page }) => {
  await page.goto('/transactions.html?date_from=2020-01-01&search=coffee');
  const [request, download] = await Promise.all([
    page.waitForRequest('**/api/export/transactions?**'),
    page.waitForEvent('download'),
    page.locator('#export-csv-btn').click()
  ]);
  const params = new URL(request.url()).searchParams;
  expect(params.get('search')).toBe('coffee');
  expect(params.get('date_from')).toBe('2020-01-01');
  expect(download.suggestedFilename()).toMatch(/^familypulse-filtered-transactions-.*\.csv$/);
  expect(await fs.readFile(await download.path(), 'utf8')).toContain('"Date","Month","Merchant"');
  await expect(page.locator('#export-csv-status')).toContainText('Export downloaded');
});

test('an export in privacy mode says the file shows amounts', async ({ page }) => {
  await page.goto('/transactions.html');
  await page.evaluate(() => window.PulsePrivacy.setEnabled(true));
  await page.locator('#export-csv-btn').click();
  await expect(page.locator('#export-csv-status')).toContainText('Privacy mode doesn’t hide amounts in the file');
});

test('the iOS app is told it cannot save files', async ({ page }) => {
  await page.addInitScript(() => { window.sovereign = { version: 1 }; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/transactions.html');
  await page.locator('#export-csv-btn').click();
  await expect(page.locator('#export-csv-status')).toContainText('Open Family Pulse in a browser');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});
