'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, cleanupSession, closePool } = require('./helpers/auth');

let sessionToken;
let years;

// Made-up money.
const summary = year => ({
  year, complete: true,
  labels: [{
    label: 'Medical <b>', paid: 195.1, received: 30, transactions: 2, with_attachments: 1,
    items: [
      { date: '2026-01-05', description: 'Clinic', category: 'Doctor', category_id: 7, paid: 195.1, received: 0, attachments: 2 },
      { date: '2026-02-05', description: 'Clinic refund', category: 'Doctor', category_id: 7, paid: 0, received: 30, attachments: 0 }
    ]
  }],
  paychecks: [{
    person: 'Alex', employer: 'Acme', paychecks: 2, events: [],
    totals: [{ name: 'Gross pay', amount: 2000, gross: true }, { name: 'Federal income tax', amount: 300, gross: false }]
  }],
  other_income: [{
    category: 'Interest', tax_label: '1099-INT', total: 11.5, paid: 0.5, received: 12, transactions: 2, with_attachments: 0,
    items: [
      { date: '2026-03-31', description: 'Bank interest', category: 'Interest', category_id: 9, paid: 0, received: 12, attachments: 0 },
      { date: '2026-04-01', description: 'Correction', category: 'Interest', category_id: 9, paid: 0.5, received: 0, attachments: 0 }
    ]
  }]
});

test.beforeEach(async ({ page }) => {
  ({ token: sessionToken } = await loginAs(page, { role: 'parent', name: 'Eric' }));
  years = [];
  await page.route('**/api/reports/tax-summary?**', route => {
    const year = Number(new URL(route.request().url()).searchParams.get('year'));
    years.push(year);
    return route.fulfill({ json: summary(year) });
  });
});

test.afterEach(async () => {
  await cleanupSession(sessionToken);
});

test.afterAll(async () => {
  await closePool();
});

for (const [today, expected] of [['2027-02-01', 2026], ['2026-12-10', 2026]]) {
  test(`opens on ${expected} when today is ${today}`, async ({ page }) => {
    await page.route('**/api/household/date', route => route.fulfill({ json: { today, yesterday: today } }));
    await page.goto('/reports.html');
    await expect(page.locator('#tax-summary [data-year]')).toHaveValue(String(expected));
    await expect.poll(() => years.at(-1)).toBe(expected);
  });
}

test('cannot download a year that is still loading', async ({ page }) => {
  await page.goto('/reports.html');
  const download = page.locator('#tax-summary [data-download]');
  await expect(download).toBeEnabled();
  let answer;
  const held = new Promise(resolve => { answer = resolve; });
  await page.route('**/api/reports/tax-summary?**', async route => { await held; await route.fulfill({ json: summary(2025) }); });
  await page.locator('#tax-summary [data-year]').selectOption({ index: 1 });
  await expect(download).toBeDisabled();
  answer();
  await expect(download).toBeEnabled();
});

test('lists the transactions behind a label and the paystub totals, on a phone too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/reports.html');
  const card = page.locator('#tax-summary');
  const label = card.locator('details').first();
  await expect(label.locator('summary')).toContainText('Medical <b>');
  await expect(label.locator('summary')).toContainText('2 transactions, 1 with attachments');
  await expect(label.locator('li').first()).toBeHidden();
  await label.locator('summary').click();
  await expect(label.locator('li').first()).toContainText('2 attachments');
  await expect(label.locator('li').nth(1)).toContainText('received');
  await expect(card).toContainText('2 paychecks entered');
  await expect(card).toContainText('$2,000.00');
  const income = card.locator('details').nth(1);
  await expect(income.locator('summary')).toContainText('2 transactions, also under 1099-INT above');
  await expect(income.locator('summary')).toContainText('$11.50');
  await income.locator('summary').click();
  await expect(income.locator('li').nth(1)).toContainText('-$0.50');
  await expect(income.locator('li a').first()).toHaveAttribute('href', /date_from=2026-03-31&date_to=2026-03-31&category_id=9&flow=income$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
});
