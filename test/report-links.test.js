'use strict';

// Every number in a breakdown links to Transactions. The page's Net must equal it.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool, withTransaction } = require('../lib/db');
const { replaceTransactionAllocations } = require('../lib/transaction-allocations');
const { parseBreakdownQuery, getBreakdown } = require('../lib/breakdown');

const prefix = `report-links-${crypto.randomUUID()}`;
const token = crypto.randomUUID();
const RANGE = { from: '2043-05-01', to: '2043-06-30' };
const PARAM = { category: 'category_id', merchant: 'merchant', account: 'account_id', owner: 'owner' };
const category = {};
const account = {};
let itemId;
let server;
let baseUrl;

async function list(query) {
  const params = new URLSearchParams({ date_from: RANGE.from, date_to: RANGE.to, show_transfers: '1', ...query });
  const response = await fetch(`${baseUrl}/api/transactions?${params}`, { headers: { Cookie: `fp_session=${token}` } });
  assert.equal(response.status, 200);
  return response.json();
}

async function add(name, amount, date, { categoryId = null, accountId = account.owned, lines, ...flags } = {}) {
  const { rows: [{ id }] } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id, pending, is_transfer, is_hidden)
    VALUES ($1, $2, $3, $4, $5, 'test', $6, $7, $8, $9) RETURNING id
  `, [`${prefix}-${crypto.randomUUID()}`, accountId, amount, date, name, categoryId,
    Boolean(flags.pending), Boolean(flags.transfer), Boolean(flags.hidden)]);
  if (lines) {
    await withTransaction(client => replaceTransactionAllocations(client, {
      transactionId: id,
      allocations: lines.map(([lineCategory, lineAmount]) => ({ category_id: lineCategory, amount: lineAmount }))
    }));
  }
}

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  await pool.query(`INSERT INTO sessions (token, member_id, expires_at)
    SELECT $1, id, now() + interval '1 hour' FROM family_members WHERE role = 'parent' ORDER BY id LIMIT 1`, [token]);
  ({ rows: [{ id: itemId }] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Bank') RETURNING id", [prefix]
  ));
  for (const [key, owner] of [['owned', 'Alex'], ['shared', null]]) {
    ({ rows: [{ id: account[key] }] } = await pool.query(`
      INSERT INTO accounts (plaid_account_id, item_id, name, type, owner) VALUES ($1, $2, $3, 'depository', $4) RETURNING id
    `, [`${prefix}-${key}`, itemId, `${prefix} ${key}`, owner]));
  }
  for (const [key, income, transfer, excluded] of [
    ['food', false, false, false], ['home', false, false, false], ['pay', true, false, false],
    ['savings', false, true, false], ['reimbursed', false, false, true]
  ]) {
    ({ rows: [{ id: category[key] }] } = await pool.query(`
      INSERT INTO categories (name, is_income, is_transfer_class, exclude_from_spending) VALUES ($1, $2, $3, $4) RETURNING id
    `, [`${prefix} ${key}`, income, transfer, excluded]));
  }

  const { food, home, pay, savings, reimbursed } = category;
  await add('Corner Shop #12', 30, '2043-05-01', { categoryId: food });
  await add('CORNER SHOP 12', -5, '2043-06-30', { categoryId: food, accountId: account.shared });
  await add('Warehouse', 100, '2043-05-09', { lines: [[food, 65], [home, 25], [reimbursed, 10]] });
  await add('Unflagged saving', 300, '2043-05-10', { categoryId: savings });
  await add('Payroll', -900, '2043-05-15', { lines: [[pay, -1000], [home, 100]] });
  await add('Unknown deposit', -40, '2043-05-16', { accountId: account.shared });
  await add('Unknown purchase', 8, '2043-06-20', { accountId: account.shared });
  await add('Work trip', 250, '2043-05-22', { categoryId: reimbursed });
  await add('Pending', 11, '2043-05-24', { categoryId: food, pending: true });
  await add('Moved', 12, '2043-05-25', { categoryId: food, transfer: true });
  await add('Duplicate', 13, '2043-05-26', { categoryId: food, hidden: true });
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('links from a report number', () => {
  it('show transactions that add up to it, for every grouping', async () => {
    for (const flow of ['spending', 'income']) {
      const sign = flow === 'spending' ? 1 : -1;
      for (const [group_by, name] of Object.entries(PARAM)) {
        const report = await getBreakdown(parseBreakdownQuery({ ...RANGE, group_by, flow }));
        assert.ok(report.rows.length, `${flow} by ${group_by}`);
        assert.equal((await list({ flow })).sum * sign, report.total.total, `${flow} total`);
        for (const row of report.rows) {
          const page = await list({ flow, [name]: row.key });
          assert.equal(page.sum * sign, row.total, `${flow} by ${group_by}: ${row.label}`);
          assert.equal(page.total, row.transactions, `${flow} by ${group_by}: ${row.label}`);
        }
      }
    }
  });

  it('match when Uncategorized itself is kept out of reports', async () => {
    const { rows: [{ id, was }] } = await pool.query(
      "SELECT id, exclude_from_spending AS was FROM categories WHERE name = 'Uncategorized'"
    );
    const range = { date_from: '2043-08-01', date_to: '2043-08-31' };
    await add('No category', 50, '2043-08-01');
    await add('Uncategorized', 30, '2043-08-02', { categoryId: id });
    // A row saved without a category gets the real one, so clear it to test both kinds.
    await pool.query(`UPDATE transaction_allocations SET category_id = NULL WHERE transaction_id =
      (SELECT id FROM transactions WHERE name = 'No category' AND account_id = $1)`, [account.owned]);
    await pool.query('UPDATE categories SET exclude_from_spending = true WHERE id = $1', [id]);
    try {
      const report = await getBreakdown(parseBreakdownQuery({ from: range.date_from, to: range.date_to }));
      assert.deepEqual(report.rows.map(r => [r.key, r.total]), [['0', 50]]);
      assert.equal(report.excluded_total, 30);
      assert.equal((await list({ ...range, flow: 'spending', category_id: '0' })).sum, 50);
      assert.equal((await getBreakdown(parseBreakdownQuery({ from: range.date_from, to: range.date_to, category_id: '0' }))).total.total, 50);
    } finally {
      await pool.query('UPDATE categories SET exclude_from_spending = $2 WHERE id = $1', [id, was]);
    }
  });

  it('leaves the page alone without a known flow', async () => {
    assert.equal((await list({ flow: 'transfer' })).total, (await list({})).total);
  });

  it('shows a category kept out of reports when it is asked for', async () => {
    assert.equal((await list({ flow: 'spending', category_id: String(category.reimbursed) })).sum, 260);
  });
});
