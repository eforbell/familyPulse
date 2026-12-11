'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

const RULES = [
  { id: 1, raw_source_text: 'ACME CONSULT  PAYRLL 000 <b>', display_name: 'Acme', match_type: 'exact', enabled: true, created_at: '2026-03-01T12:00:00Z' },
  { id: 2, raw_source_text: 'CORNER', display_name: 'Corner', match_type: 'contains', enabled: false, created_at: '2026-03-01T12:00:00Z' }
];
let sessionToken;
let saves;

// Answers like the server does, with made-up names.
function plan({ raw_source_text: text }) {
  return text === 'ACME'
    ? { transactions: 12, renamable: 9, named_by_hand: 1, names: 10, examples: [{ source: 'ACME <i>', transactions: 3 }], replaces: [{ id: 5, raw_source_text: 'x' }] }
    : { transactions: 1, renamable: 0, named_by_hand: 0, names: 1, examples: [{ source: text, transactions: 1 }], replaces: [] };
}

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
  saves = [];
  await page.route('**/api/merchant-rename-rules', route => route.fulfill({ json: { rules: RULES } }));
  await page.route('**/api/merchant-rename-rules/*/preview', route => route.fulfill({ json: plan(route.request().postDataJSON()) }));
  await page.route(/merchant-rename-rules\/\d+$/, route => {
    saves.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.goto('/settings.html');
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

const row = (page, id) => page.locator(`[data-rename-rule="${id}"]`);

test('loosens an exact rule after showing what it would match', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(row(page, 1)).toContainText('ACME CONSULT PAYRLL 000 <b> · exact match');
  await expect(row(page, 2)).toContainText('from anything containing “CORNER”');

  await row(page, 1).getByRole('button', { name: 'Edit' }).click();
  const save = row(page, 1).getByRole('button', { name: 'Save' });
  await expect(save).toBeEnabled();
  await expect(page.locator('#rename-rule-past-row')).toBeHidden();

  await page.locator('#rename-rule-match').selectOption('contains');
  await page.locator('#rename-rule-text').fill('ACME');
  await expect(save).toBeDisabled();
  await expect(page.locator('#rename-rule-preview')).toContainText('Matches 12 transactions so far');
  await expect(page.locator('#rename-rule-preview')).toContainText('ACME <i> (3)');
  await expect(page.locator('#rename-rule-preview')).toContainText('and 9 more');
  await expect(page.locator('#rename-rule-preview')).toContainText('1 transaction you renamed yourself');
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);

  // Renaming the past is offered, not assumed.
  await expect(page.getByLabel('Also rename 9 past transactions')).not.toBeChecked();
  await expect(page.getByLabel('Remove 1 exact rule this one replaces')).toBeChecked();
  await page.getByLabel('Also rename 9 past transactions').check();
  await save.click();
  await expect(page.locator('#rename-rule-text')).toHaveCount(0);
  expect(saves).toEqual([{ display_name: 'Acme', match_type: 'contains', raw_source_text: 'ACME', rename_past: true, remove_replaced: true }]);
});

test('leaves the text alone when only the name changes', async ({ page }) => {
  await row(page, 1).getByRole('button', { name: 'Edit' }).click();
  await page.locator('#rename-rule-name').fill('Acme Inc');
  await row(page, 1).getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => saves).toEqual([{
    display_name: 'Acme Inc', match_type: 'exact', raw_source_text: RULES[0].raw_source_text, rename_past: false, remove_replaced: false
  }]);
});

test('says a disabled rule renames nothing, and why a save failed', async ({ page }) => {
  await row(page, 2).getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#rename-rule-preview')).toContainText('This rule is disabled');
  await page.route(/merchant-rename-rules\/\d+$/, route => route.fulfill({ status: 409, json: { error: 'Another rule already uses this text' } }));
  await page.locator('#rename-rule-text').fill('ACME');
  await row(page, 2).getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#rename-rule-preview')).toContainText('Not saved: Another rule already uses this text');
  await expect(page.locator('#rename-rule-past-row')).toBeHidden();
  await row(page, 2).getByRole('button', { name: 'Cancel' }).click();
  await expect(row(page, 2).getByRole('button', { name: 'Edit' })).toBeVisible();
});
