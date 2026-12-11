'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool } = require('../lib/db');
const { getMonthlyBudgetSummary } = require('../lib/budget-calculator');
const { parseMonths } = require('../lib/statement');
const { getBudgetVsActual, budgetVsActualTable } = require('../lib/budget-vs-actual');

const prefix = `budget-vs-actual-${crypto.randomUUID()}`;
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const category = {};
let server;
let baseUrl;
let itemId;

// 2047-01 has a recorded budget, 2047-02 an assumed one, 2047-03 none at all,
// and 2047-04 is the current month.
const history = (range = { from: '2047-01', to: '2047-04' }, today = '2047-04-10') =>
  getBudgetVsActual(parseMonths(range), { today });
const row = (report, name) => report.rows.find(r => r.label === `${prefix} ${name}`);

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const role of ['parent', 'kid']) {
    await pool.query(`INSERT INTO sessions (token, member_id, expires_at)
      SELECT $1, id, now() + interval '1 hour' FROM family_members WHERE role = $2 ORDER BY id LIMIT 1`, [tokens[role], role]);
  }
  ({ rows: [{ id: itemId }] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Bank') RETURNING id", [prefix]
  ));
  const { rows: [{ id: accountId }] } = await pool.query(
    "INSERT INTO accounts (plaid_account_id, item_id, name, type) VALUES ($1, $2, $1, 'depository') RETURNING id", [prefix, itemId]
  );
  for (const [key, budget, excluded] of [['food', 500, false], ['dropped', 0, false], ['never', null, false], ['reimbursed', 100, true]]) {
    ({ rows: [{ id: category[key] }] } = await pool.query(`
      INSERT INTO categories (name, budget_amount, exclude_from_spending) VALUES ($1, $2, $3) RETURNING id
    `, [`${prefix} ${key}`, budget, excluded]));
  }
  for (const [key, period, budgeted, source] of [
    ['food', '2047-01', 300, 'recorded'], ['food', '2047-02', 400, 'assumed'], ['food', '2047-04', 1, 'recorded'],
    ['dropped', '2047-01', 50, 'recorded'], ['dropped', '2047-02', 0, 'recorded']
  ]) {
    await pool.query('INSERT INTO budget_snapshots (category_id, period, budgeted, actual_spent, budget_source) VALUES ($1, $2, $3, 9999, $4)',
      [category[key], period, budgeted, source]);
  }
  for (const [key, amount, date] of [
    ['food', 350.5, '2047-01-31'], ['food', 400, '2047-02-01'], ['food', -20, '2047-03-05'], ['food', 600, '2047-04-02'],
    ['dropped', 10, '2047-01-02'], ['dropped', 5, '2047-02-02'], ['never', 70, '2047-01-02'], ['reimbursed', 80, '2047-01-02']
  ]) {
    await pool.query(`
      INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id)
      VALUES ($1, $2, $3, $4, 'Budget vs actual test', 'test', $5)
    `, [`${prefix}-${crypto.randomUUID()}`, accountId, amount, date, category[key]]);
  }
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM budget_snapshots WHERE category_id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('budget vs actual', () => {
  it('uses each month\'s own budget and says which ones are assumed', async () => {
    const food = row(await history(), 'food').months;
    assert.deepEqual(food.map(c => [c.budgeted, c.actual, c.difference]), [
      [300, 350.5, -50.5], [400, 400, 0], [500, -20, 520], [500, 600, -100]
    ]);
    assert.deepEqual(food.map(c => c.over), [true, false, false, true]);
    assert.deepEqual(food.map(c => c.assumed), [false, true, true, false]);
  });

  it('totals finished months only', async () => {
    const food = row(await history(), 'food');
    assert.deepEqual(food.total, { budgeted: 1200, actual: 730.5, difference: 469.5, over: false, months_over: 1 });
    assert.equal(row(await history({ from: '2047-04', to: '2047-04' }), 'food').total, null);
  });

  it('lists categories with a budget in one of the months', async () => {
    const report = await history();
    assert.equal(row(report, 'dropped').months[0].budgeted, 50);
    // Spending with no budget that month isn't over budget.
    assert.deepEqual([row(report, 'dropped').months[1].actual, row(report, 'dropped').months[1].over], [5, false]);
    assert.equal(row(report, 'never'), undefined);
    assert.equal(row(report, 'reimbursed'), undefined);
    assert.equal(row(await history({ from: '2047-02', to: '2047-04' }), 'dropped'), undefined);
  });

  it('adds up, and matches the Budget page for the current month', async () => {
    const report = await history();
    assert.deepEqual(report.total.months.slice(1).map(c => c.assumed), [true, true, false]);
    report.total.months.forEach((cell, i) => {
      for (const field of ['budgeted', 'actual', 'difference']) {
        assert.ok(Math.abs(cell[field] - report.rows.reduce((sum, r) => sum + r.months[i][field], 0)) < 0.005, `${field} in month ${i}`);
      }
    });
    const page = (await getMonthlyBudgetSummary('2047-04')).categories.find(c => c.id === category.food);
    const now = row(report, 'food').months[3];
    assert.deepEqual([now.budgeted, now.actual, now.difference], [page.budgeted, page.spent, page.remaining]);
  });

  it('gives a spreadsheet one row per category and month', async () => {
    const rows = budgetVsActualTable(await history()).filter(r => r[1] === `${prefix} food`);
    assert.deepEqual(rows[0].slice(2), ['300.00', '350.50', '-50.50', 'Yes', 'Recorded', 'Yes']);
    assert.deepEqual(rows[3].slice(2), ['500.00', '600.00', '-100.00', 'Yes', 'Recorded', 'No']);
    assert.equal(rows.length, 4);
  });
});

describe('GET /api/reports/budget-vs-actual', () => {
  const get = (query, token = tokens.parent) => fetch(
    `${baseUrl}/api/reports/budget-vs-actual?${new URLSearchParams(query)}`, { headers: { Cookie: `fp_session=${token}` } }
  );

  it('is for parents only, checks its months and downloads as CSV', async () => {
    const range = { from: '2025-01', to: '2025-12' };
    assert.equal((await get(range, tokens.kid)).status, 403);
    assert.equal((await get({ from: '2025-12', to: '2025-01' })).status, 400);
    assert.equal((await get(range)).status, 200);
    const response = await get({ ...range, format: 'csv' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-disposition'), /filename="familypulse-budget-vs-actual-2025-01-to-2025-12\.csv"/);
    assert.match(await response.text(), /^"Month","Category","Budgeted"/);
  });
});
