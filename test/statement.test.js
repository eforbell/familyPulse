'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool } = require('../lib/db');
const { parseMonths, getStatement } = require('../lib/statement');

const prefix = `statement-${crypto.randomUUID()}`;
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const category = {};
let server;
let baseUrl;
let itemId;

// Far in the future, so nothing else in the test database lands in these months.
const RANGE = { from: '2045-01', to: '2045-03' };
const statement = (range = RANGE, today = '2045-03-10') => getStatement(parseMonths(range), { today });
const line = (report, kind) => report.lines.find(l => l.kind === kind);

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
  for (const [key, income, transfer, excluded] of [
    ['food', false, false, false], ['home', false, false, false], ['pay', true, false, false],
    ['savings', false, true, false], ['reimbursed', false, false, true]
  ]) {
    ({ rows: [{ id: category[key] }] } = await pool.query(`
      INSERT INTO categories (name, is_income, is_transfer_class, exclude_from_spending) VALUES ($1, $2, $3, $4) RETURNING id
    `, [`${prefix} ${key}`, income, transfer, excluded]));
  }
  for (const [amount, date, categoryId] of [
    [-1000, '2045-01-15', category.pay], [-1200, '2045-02-15', category.pay],
    [200, '2045-01-05', category.food], [300.1, '2045-02-28', category.food], [40, '2045-03-02', category.food],
    [100, '2045-01-06', category.home], [-30, '2045-02-06', category.home],
    [50, '2045-02-07', category.reimbursed], [150, '2045-01-20', category.savings], [9, '2045-03-03', null]
  ]) {
    await pool.query(`
      INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id)
      VALUES ($1, $2, $3, $4, 'Statement test', 'test', $5)
    `, [`${prefix}-${crypto.randomUUID()}`, accountId, amount, date, categoryId]);
  }
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('monthly statement', () => {
  it('adds up in every column', async () => {
    const report = await statement();
    const columns = l => [...l.months, l.total];
    const [income, spending, savings, net] = ['income', 'spending', 'savings', 'net'].map(kind => columns(line(report, kind)));
    assert.deepEqual(income, [1000, 1200, 0, 2200]);
    assert.deepEqual(spending, [300, 320.1, 49, 669.1]);
    assert.deepEqual(savings, [150, 0, 0, 150]);
    const parts = report.lines.filter(l => ['category', 'excluded'].includes(l.kind)).map(columns);
    income.forEach((value, i) => {
      assert.ok(Math.abs(value - spending[i] - savings[i] - net[i]) < 0.005, `net in column ${i}`);
      assert.ok(Math.abs(parts.reduce((sum, part) => sum + part[i], 0) - spending[i]) < 0.005, `spending in column ${i}`);
    });
    assert.deepEqual(line(report, 'excluded').months, [0, 50, 0]);
  });

  it('averages finished months only, and leaves the average blank when there are none', async () => {
    const report = await statement();
    assert.deepEqual(report.months, [
      { period: '2045-01', partial: false }, { period: '2045-02', partial: false }, { period: '2045-03', partial: true }
    ]);
    assert.equal(line(report, 'income').average, 1100);
    assert.equal(line(report, 'spending').average, 310.05);
    assert.equal(line(await statement({ from: '2045-03', to: '2045-03' }), 'income').average, null);
    assert.equal(line(await statement(RANGE, '2045-04-01'), 'income').average, 733.33);
  });

  it('keeps the average column adding up when its parts round', async () => {
    const { rows: [{ id }] } = await pool.query('SELECT id FROM accounts WHERE plaid_account_id = $1', [prefix]);
    for (const [amount, date] of [[-100, '2046-01-05'], [-100, '2046-02-05'], [0.25, '2046-02-06']]) {
      await pool.query(`INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id)
        VALUES ($1, $2, $3, $4, 'Rounding', 'test', $5)`,
      [`${prefix}-${crypto.randomUUID()}`, id, amount, date, amount < 0 ? category.pay : category.food]);
    }
    const report = await statement({ from: '2046-01', to: '2046-02' }, '2046-03-01');
    assert.deepEqual(['income', 'spending', 'net'].map(kind => line(report, kind).average), [100, 0.13, 99.87]);
  });

  it('counts money moved to savings as saved', async () => {
    const rate = line(await statement(), 'rate');
    assert.deepEqual(rate.months, [70, 73.32, null]);
    assert.equal(rate.total, 69.59);
  });

  it('stops at the current month and is empty for a future one', async () => {
    assert.deepEqual((await statement(RANGE, '2045-02-10')).months.map(m => m.period), ['2045-01', '2045-02']);
    assert.deepEqual((await statement({ from: '2045-05', to: '2045-06' })).lines, []);
  });

  it('starts at the first transaction', async () => {
    const { rows: [{ first }] } = await pool.query(`SELECT to_char(MIN(date), 'YYYY-MM') AS first FROM transactions
      WHERE is_transfer = false AND is_hidden = false AND pending = false`);
    const from = `${Number(first.slice(0, 4)) - 1}-12`;
    const report = await statement({ from, to: first });
    assert.equal(report.months[0].period, first);
  });
});

describe('GET /api/reports/statement', () => {
  const get = (query, token = tokens.parent) => fetch(
    `${baseUrl}/api/reports/statement?${new URLSearchParams(query)}`, { headers: { Cookie: `fp_session=${token}` } }
  );

  it('is for parents only and checks its months', async () => {
    assert.equal((await get({ from: '2025-01', to: '2025-12' }, tokens.kid)).status, 403);
    for (const query of [{}, { from: '2025-13', to: '2026-01' }, { from: '2026-02', to: '2026-01' }, { from: '2023-01', to: '2026-01' }]) {
      assert.equal((await get(query)).status, 400, JSON.stringify(query));
    }
    assert.equal((await get({ from: '2023-02', to: '2026-01' })).status, 200, 'exactly 36 months is allowed');
  });

  it('downloads as CSV', async () => {
    const response = await get({ from: '2025-01', to: '2025-12', format: 'csv' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-disposition'), /filename="familypulse-statement-2025-01-to-2025-12\.csv"/);
    assert.match(await response.text(), /^"Line",.*"Average","Total"\r\n/);
  });
});
