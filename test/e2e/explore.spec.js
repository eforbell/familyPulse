'use strict';

const fs = require('node:fs/promises');
const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

let sessionToken;
let requests;

function row(key, label, total, prior) {
  const change = total - prior;
  return { key, label, transactions: 1, total, prior, change, change_pct: prior > 0 ? (change / prior) * 100 : null };
}

// Answers like the server does, with made-up money.
function fakeReport(params) {
  const months = params.get('interval') === 'month' ? ['2026-01', '2026-02'] : null;
  const compare = params.get('compare') !== 'none';
  const shape = entry => {
    const { prior, change, change_pct, ...rest } = entry;
    return { ...rest, ...(months && { months: [entry.total, 0] }), ...(compare && { prior, change, change_pct }) };
  };
  const rows = [row('7', 'Groceries', 300, 200), row('8', 'Zoo <b>trips</b>', 120.5, 0), row('0', 'Uncategorized', -20, 40)];
  return {
    from: params.get('from'), to: params.get('to'), group_by: params.get('group_by'), group_title: 'Category',
    flow: params.get('flow'), compare: params.get('compare'), months,
    prior_range: compare ? { from: '2025-01-01', to: '2025-02-28' } : null,
    rows: rows.map(shape), total: shape(row('', '', 400.5, 240)), excluded_total: 55
  };
}

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
  requests = [];
  await page.route('**/api/reports/breakdown?**', route => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    if (params.get('format') === 'csv') return route.continue();
    return route.fulfill({ json: fakeReport(params) });
  });
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

const names = page => page.locator('.explore-table tbody .explore-name').allTextContents();

test('choices are saved in the address and survive a reload', async ({ page }) => {
  await page.goto('/reports.html');
  await expect(page.locator('.explore-table')).toBeVisible();
  expect(requests[0].get('group_by')).toBe('category');

  await page.locator('[data-choice="by"]').selectOption('merchant');
  await page.locator('[data-choice="range"]').selectOption('last_year');
  await page.locator('[data-choice="compare"]').selectOption('prior_year');
  await expect(page).toHaveURL(/by=merchant/);
  await page.reload();
  await expect(page.locator('[data-choice="by"]')).toHaveValue('merchant');
  await expect(page.locator('[data-choice="range"]')).toHaveValue('last_year');
  const last = requests.at(-1);
  expect([last.get('group_by'), last.get('compare')]).toEqual(['merchant', 'prior_year']);
  expect(last.get('from')).toMatch(/-01-01$/);
  expect(last.get('to')).toMatch(/-12-31$/);
});

test('custom dates start from the dates showing', async ({ page }) => {
  await page.goto('/reports.html?range=last_year');
  await expect(page.locator('.explore-table')).toBeVisible();
  await page.locator('[data-choice="range"]').selectOption('custom');
  await expect(page.locator('[data-date="from"]')).toHaveValue(/-01-01$/);
  await page.locator('[data-date="from"]').fill('2024-03-05');
  await expect(page).toHaveURL(/from=2024-03-05/);
  await expect.poll(() => requests.at(-1).get('from')).toBe('2024-03-05');
});

test('sorts, escapes names and links to the rows behind a number', async ({ page }) => {
  await page.goto('/reports.html?compare=prior_year');
  await expect(page.locator('.explore-table')).toBeVisible();
  expect(await names(page)).toEqual(['Groceries', 'Zoo <b>trips</b>', 'Uncategorized']);
  await page.locator('[data-sort="label"]').click();
  expect(await names(page)).toEqual(['Groceries', 'Uncategorized', 'Zoo <b>trips</b>']);
  await page.locator('[data-sort="change"]').click();
  expect(await names(page)).toEqual(['Zoo <b>trips</b>', 'Groceries', 'Uncategorized']);
  await expect(page.locator('#explore [data-excluded]')).toContainText('$55.00');

  await page.locator('tr', { hasText: 'Uncategorized' }).locator('.explore-total a').click();
  await expect(page).toHaveURL(/transactions\.html\?.*flow=spending.*category_id=0/);
  const chips = page.locator('#filter-chips');
  await expect(chips).toContainText('Counted as spending');
  await expect(chips).toContainText('Uncategorized');
  await chips.getByRole('button', { name: 'Counted as spending' }).click();
  await expect(chips).not.toContainText('Counted as spending');
});

test('names look like links and open the same rows as the total', async ({ page }) => {
  await page.goto('/reports.html?by=merchant&range=last_year&compare=prior_year');
  await expect(page.locator('#explore [data-hint]')).toBeVisible();
  const row = page.locator('tr', { hasText: 'Groceries' });
  const name = row.locator('.explore-name a');
  expect(await name.getAttribute('href')).toBe(await row.locator('.explore-total a').getAttribute('href'));
  const color = locator => locator.evaluate(el => getComputedStyle(el).color);
  expect(await color(name)).not.toBe(await color(row.locator('.explore-total')));
  await expect(row.locator('.explore-total a .fp-amount')).toHaveCSS('text-decoration-line', 'underline');

  // Sorting the old rows while an empty report loads must not leave the hint behind.
  let answer;
  const held = new Promise(resolve => { answer = resolve; });
  await page.route('**/api/reports/breakdown?**', async route => {
    await held;
    await route.fulfill({ json: { ...fakeReport(new URL(route.request().url()).searchParams), rows: [] } });
  }, { times: 1 });
  await page.locator('[data-choice="by"]').selectOption('owner');
  await page.locator('[data-sort="label"]').click();
  answer();
  await expect(page.locator('#explore .empty-state')).toBeVisible();
  await expect(page.locator('#explore [data-hint]')).toBeHidden();
  await page.locator('[data-choice="by"]').selectOption('merchant');

  await name.click();
  await expect(page).toHaveURL(/transactions\.html\?date_from=\d{4}-01-01&date_to=\d{4}-12-31&flow=spending&merchant=7$/);
});

test('downloads the table shown', async ({ page }) => {
  await page.goto('/reports.html?by=account');
  await expect(page.locator('.explore-table')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#explore [data-download]').click()]);
  expect(download.suggestedFilename()).toMatch(/^familypulse-spending-by-account-.*\.csv$/);
  expect(await fs.readFile(await download.path(), 'utf8')).toContain('"Account","Total","Transactions"');
});

test('fits a phone, and hides amounts in privacy mode', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const months of ['0', '1']) {
    await page.goto(`/reports.html?compare=prior_year&months=${months}`);
    await expect(page.locator('.explore-table')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  }
  await page.evaluate(() => window.PulsePrivacy.setEnabled(true));
  await expect(page.locator('.explore-total .fp-amount').first()).toHaveCSS('filter', 'blur(7px)');
});
