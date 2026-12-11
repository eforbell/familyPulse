'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool, withTransaction } = require('../lib/db');
const { getMonthlyFlow } = require('../lib/report-basis');
const { replaceTransactionAllocations } = require('../lib/transaction-allocations');
const { parseBreakdownQuery, comparisonRange, getBreakdown } = require('../lib/breakdown');

const prefix = `breakdown-${crypto.randomUUID()}`;
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const category = {};
const account = {};
let server;
let baseUrl;
let itemId;
let kidName;

const RANGE = { from: '2041-05-01', to: '2041-06-30' };

function report(query = {}) {
  return getBreakdown(parseBreakdownQuery({ ...RANGE, ...query }));
}

// Labels without the per-run prefix, with their totals.
function totals(result, field = 'total') {
  return Object.fromEntries(result.rows.map(r => [r.label.replace(`${prefix} `, ''), r[field]]));
}

async function add(name, amount, date, { categoryId = null, accountId = account.joint, display = null, fingerprint = null, merchantName = null, ...flags } = {}) {
  const { rows: [{ id }] } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, merchant_name, source, category_id,
                              display_name_override, merchant_fingerprint, pending, is_transfer, is_hidden)
    VALUES ($1, $2, $3, $4, $5, $12, 'test', $6, $7, $8, $9, $10, $11) RETURNING id
  `, [`${prefix}-${crypto.randomUUID()}`, accountId, amount, date, name, categoryId, display, fingerprint,
    Boolean(flags.pending), Boolean(flags.transfer), Boolean(flags.hidden), merchantName]);
  return id;
}

async function split(id, lines) {
  await withTransaction(client => replaceTransactionAllocations(client, {
    transactionId: id,
    allocations: lines.map(([categoryId, amount]) => ({ category_id: categoryId, amount }))
  }));
}

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { rows: members } = await pool.query("SELECT id, name, role FROM family_members WHERE role IN ('parent', 'kid') ORDER BY id");
  const kid = members.find(m => m.role === 'kid');
  kidName = kid.name;
  for (const role of ['parent', 'kid']) {
    await pool.query("INSERT INTO sessions (token, member_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [tokens[role], members.find(m => m.role === role).id]);
  }
  ({ rows: [{ id: itemId }] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Bank') RETURNING id", [prefix]
  ));
  for (const [key, owner, mask] of [['joint', 'Alex', '1234'], ['teen', null, null], ['shared', '', '9']]) {
    ({ rows: [{ id: account[key] }] } = await pool.query(`
      INSERT INTO accounts (plaid_account_id, item_id, name, type, owner, mask) VALUES ($1, $2, $3, 'depository', $4, $5) RETURNING id
    `, [`${prefix}-${key}`, itemId, `${prefix} ${key}`, owner, mask]));
  }
  await pool.query('INSERT INTO account_members (account_id, member_id) VALUES ($1, $2)', [account.teen, kid.id]);
  for (const [key, income, transfer, excluded] of [
    ['food', false, false, false], ['home', false, false, false], ['pay', true, false, false],
    ['savings', false, true, false], ['reimbursed', false, false, true]
  ]) {
    ({ rows: [{ id: category[key] }] } = await pool.query(`
      INSERT INTO categories (name, is_income, is_transfer_class, exclude_from_spending) VALUES ($1, $2, $3, $4) RETURNING id
    `, [`${prefix} ${key}`, income, transfer, excluded]));
  }

  // Prior period (March and April), then the range itself.
  await add('Corner Shop', 40, '2041-04-30', { categoryId: category.food });
  await add('Gone Store', 15, '2041-03-02', { categoryId: category.home });
  await add('Corner Shop', 55, '2040-06-30', { categoryId: category.food });

  await add('CORNER SHOP #12', 30, '2041-05-01', { categoryId: category.food, fingerprint: 'corner shop' });
  await add('CRNR SHP 0099', 20, '2041-06-30', { categoryId: category.food, display: 'Corner Shop', fingerprint: 'crnr shp' });
  await add('Corner Shop', -5, '2041-06-12', { categoryId: category.food, fingerprint: 'corner shop', accountId: account.teen });
  await split(await add('Warehouse', 100, '2041-05-09', { categoryId: category.food }), [[category.food, 70], [category.home, 30]]);
  await split(await add('Payroll', -900, '2041-05-15', { categoryId: category.pay }), [[category.pay, -1000], [category.home, 100]]);
  await add('Mystery', 8, '2041-05-20', { accountId: account.shared, fingerprint: 'unknown' });
  await add('Other Mystery', 2, '2041-05-21', { accountId: account.shared, fingerprint: 'unknown' });
  await add('Work Trip', 250, '2041-05-22', { categoryId: category.reimbursed });
  await add('Unflagged saving', 300, '2041-05-23', { categoryId: category.savings });
  await add('Pending', 11, '2041-05-24', { categoryId: category.food, pending: true });
  await add('Moved', 12, '2041-05-25', { categoryId: category.food, transfer: true });
  await add('Duplicate', 13, '2041-05-26', { categoryId: category.food, hidden: true });
  await add('Next month', 999, '2041-07-01', { categoryId: category.food });
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('breakdown totals', () => {
  it('adds up to the same total however it is grouped, matching the other reports', async () => {
    const flow = await getMonthlyFlow('2041-05-01', '2041-07-01');
    const months = ['2041-05', '2041-06'].map(flow.inMonth);
    const all = field => months.reduce((sum, m) => sum + m[field], 0);
    for (const group_by of ['category', 'merchant', 'account', 'owner']) {
      for (const interval of ['total', 'month']) {
        const spending = await report({ group_by, interval });
        assert.equal(spending.total.total, 155, group_by);
        assert.equal(spending.excluded_total, 250, group_by);
        assert.equal(spending.total.total + spending.excluded_total, all('spending'), group_by);
        assert.equal(spending.rows.reduce((sum, r) => sum + r.total, 0), 155, group_by);
        const income = await report({ group_by, interval, flow: 'income' });
        assert.equal(income.total.total, 900, group_by);
        assert.equal(income.total.total, all('income'), group_by);
      }
    }
  });

  it('groups by category, with each part of a split in its own category', async () => {
    const result = await report();
    assert.deepEqual(totals(result), { food: 115, home: 30, Uncategorized: 10 });
    assert.equal(result.rows.at(-1).key, '0');
  });

  it('groups merchants by the name people see, then by fingerprint', async () => {
    const result = await report({ group_by: 'merchant' });
    assert.equal(result.rows.find(r => /corner/i.test(r.label)).total, 45);
    // "unknown" is a placeholder, not one merchant.
    assert.deepEqual([totals(result).Mystery, totals(result)['Other Mystery']], [8, 2]);

    await add('スーパー', 3, '2042-01-05');
    await add('カフェ', 4, '2042-01-06');
    await add(null, 5, '2042-01-07');
    // An imported row has no fingerprint, and a synced one drops the LLC from its own.
    await add('IMPORTED', 10, '2042-01-09', { merchantName: 'Book Barn LLC' });
    await add('SYNCED 0042', 20, '2042-01-09', { merchantName: 'Book Barn LLC', fingerprint: 'book barn' });
    await add('スーパー 1', 1, '2042-01-08', { fingerprint: '1' });
    await add('カフェ 1', 2, '2042-01-08', { fingerprint: '1' });
    const kana = await report({ group_by: 'merchant', from: '2042-01-01', to: '2042-01-31' });
    assert.deepEqual(totals(kana), { 'Book Barn LLC': 30, 'Unknown merchant': 5, 'カフェ': 4, 'スーパー': 3, 'カフェ 1': 2, 'スーパー 1': 1 });
  });

  it('groups by account and by owner, using the linked family member when no owner is set', async () => {
    assert.deepEqual(totals(await report({ group_by: 'account' })), { 'joint •••1234': 150, 'shared •••9': 10, 'teen (Bank)': -5 });
    assert.deepEqual(totals(await report({ group_by: 'owner' })), { Alex: 150, Household: 10, [kidName]: -5 });
  });

  it('counts a paycheck once, even when a deduction is in an excluded category', async () => {
    await split(await add('Other payroll', -90, '2042-03-01', { categoryId: category.pay }),
      [[category.pay, -100], [category.reimbursed, 10]]);
    const result = await report({ flow: 'income', group_by: 'merchant', from: '2042-03-01', to: '2042-03-31' });
    assert.deepEqual(result.rows.map(r => [r.total, r.transactions]), [[90, 1]]);
  });

  it('splits each row by month, including months with nothing', async () => {
    const result = await report({ interval: 'month', to: '2041-06-29' });
    assert.deepEqual(result.months, ['2041-05', '2041-06']);
    assert.deepEqual(totals(result, 'months'), { food: [100, -5], home: [30, 0], Uncategorized: [10, 0] });
    assert.deepEqual(result.total.months, [140, -5]);
  });

  it('filters by account and category, and shows an excluded category when asked for it', async () => {
    assert.equal((await report({ account_id: String(account.teen) })).total.total, -5);
    assert.equal((await report({ category_id: String(category.home) })).total.total, 30);
    assert.equal((await report({ category_id: '0' })).total.total, 10);
    const excluded = await report({ category_id: String(category.reimbursed) });
    assert.deepEqual([excluded.total.total, excluded.excluded_total], [250, 0]);
  });
});

describe('breakdown comparisons', () => {
  it('picks the range to compare with', () => {
    const cases = [
      ['2026-12-01', '2026-12-10', 'prior_period', '2026-11-01', '2026-11-10'],
      ['2026-03-01', '2026-03-31', 'prior_period', '2026-02-01', '2026-02-28'],
      ['2026-02-01', '2026-02-28', 'prior_period', '2026-01-01', '2026-01-31'],
      ['2026-01-01', '2026-12-10', 'prior_period', '2025-01-01', '2025-12-10'],
      ['2026-04-01', '2026-06-30', 'prior_period', '2026-01-01', '2026-03-31'],
      ['2026-12-03', '2026-12-09', 'prior_period', '2026-11-26', '2026-12-02'],
      ['2026-12-01', '2026-12-31', 'prior_year', '2025-12-01', '2025-12-31'],
      ['2025-02-01', '2025-02-28', 'prior_year', '2024-02-01', '2024-02-29'],
      ['2024-02-29', '2024-03-05', 'prior_year', '2023-02-28', '2023-03-05']
    ];
    for (const [from, to, compare, priorFrom, priorTo] of cases) {
      assert.deepEqual(comparisonRange(from, to, compare), { from: priorFrom, to: priorTo }, `${from} ${to} ${compare}`);
    }
    assert.equal(comparisonRange('2026-01-01', '2026-01-31', 'none'), null);
  });

  it('compares rows, including ones that only exist in the earlier range', async () => {
    const result = await report({ compare: 'prior_period' });
    assert.deepEqual(result.prior_range, { from: '2041-03-01', to: '2041-04-30' });
    const row = name => result.rows.find(r => r.label === `${prefix} ${name}`);
    assert.deepEqual([row('food').prior, row('food').change, row('food').change_pct], [40, 75, 187.5]);
    assert.deepEqual([row('home').prior, row('home').change, row('home').change_pct], [15, 15, 100]);
    assert.equal(result.rows.find(r => r.key === '0').change_pct, null);
    assert.deepEqual([result.total.prior, result.total.change], [55, 100]);

    const merchants = await report({ compare: 'prior_period', group_by: 'merchant' });
    assert.deepEqual(merchants.rows.filter(r => r.label === 'Gone Store').map(r => [r.total, r.prior, r.change]), [[0, 15, -15]]);
    assert.equal((await report({ compare: 'prior_year' })).total.prior, 55);
  });
});

describe('GET /api/reports/breakdown', () => {
  const get = (query, token = tokens.parent) => fetch(
    `${baseUrl}/api/reports/breakdown?${new URLSearchParams({ ...RANGE, ...query })}`,
    { headers: token ? { Cookie: `fp_session=${token}` } : {} }
  );

  it('is for parents only', async () => {
    assert.equal((await get({}, tokens.kid)).status, 403);
    assert.equal((await get({}, null)).status, 401);
  });

  it('accepts only listed values and real dates', async () => {
    const bad = [
      { group_by: 'name; drop table' }, { group_by: 'constructor' }, { interval: 'week' }, { compare: 'x' }, { flow: 'transfer' },
      { format: 'xlsx' }, { from: '2041-02-30' }, { from: 'yesterday' }, { from: '' }, { from: '2041-07-01' },
      { from: '2031-06-30' }, { account_id: '1 OR 1=1' }, { account_id: '0' }, { category_id: '-1' }
    ];
    for (const query of bad) {
      const response = await get(query);
      assert.equal(response.status, 400, JSON.stringify(query));
      assert.ok((await response.json()).error);
    }
    assert.equal((await get({ from: '2031-07-01' })).status, 200, 'exactly 10 years is allowed');
  });

  it('downloads the same table as CSV', async () => {
    const response = await get({ format: 'csv', interval: 'month', compare: 'prior_period' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type'), /text\/csv/);
    assert.match(response.headers.get('content-disposition'), /filename="familypulse-spending-by-category-2041-05-01-to-2041-06-30\.csv"/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf', 'tells Excel the file is UTF-8');
    assert.deepEqual(bytes.subarray(3).toString().trimEnd().split('\r\n'), [
      '"Category","2041-05","2041-06","Total","Prior (2041-03-01 to 2041-04-30)","Change","Change %","Transactions"',
      `"${prefix} food","100.00","15.00","115.00","40.00","75.00","187.50","4"`,
      `"${prefix} home","30.00","0.00","30.00","15.00","15.00","100.00","1"`,
      '"Uncategorized","10.00","0.00","10.00","0.00","10.00","","2"'
    ]);
  });

  it('keeps a negative amount a number and defuses a formula in a name', async () => {
    const text = await (await get({ format: 'csv', group_by: 'merchant', account_id: String(account.teen) })).text();
    assert.match(text, /"-5\.00"/);
    await pool.query("UPDATE transactions SET display_name_override = '=1+1' WHERE account_id = $1", [account.shared]);
    const formulas = await (await get({ format: 'csv', group_by: 'merchant', account_id: String(account.shared) })).text();
    assert.match(formulas, /"'=1\+1"/);
  });
});
