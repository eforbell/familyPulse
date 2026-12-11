'use strict';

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

test('a parent labels a category, but not a transfer', async ({ page }) => {
  const saved = [];
  await page.route('**/api/categories/*', route => {
    if (route.request().method() !== 'PUT') return route.continue();
    saved.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin.html');
  const groceries = page.locator('.admin-row', { hasText: 'Groceries' }).first();
  await groceries.getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#cat-tax-labels option')).not.toHaveCount(0);
  await page.locator('#cat-tax-label').fill(' Medical ');
  await page.locator('#category-form-overlay').getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => saved.at(-1)?.tax_label).toBe('Medical');

  await groceries.getByRole('button', { name: 'Edit' }).click();
  await page.locator('#cat-transfer').check();
  await expect(page.locator('#cat-tax-label')).toBeDisabled();
});
