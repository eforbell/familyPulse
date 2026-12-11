'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool, withTransaction } = require('../lib/db');
const { replaceTransactionAllocations } = require('../lib/transaction-allocations');

const prefix = `filtered-export-${crypto.randomUUID()}`;
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const category = {};
let server;
let baseUrl;
let itemId;
let accountId;
let otherAccountId;
let kidId;

// Every field is quoted and only the note fixture has an embedded quote.
function parseCsv(text) {
  const [head, ...lines] = text.replace(/^﻿/, '').trimEnd().split('\r\n')
    .map(line => line.slice(1, -1).split('","').map(cell => cell.replace(/""/g, '"')));
  return lines.map(cells => Object.fromEntries(head.map((name, i) => [name, cells[i]])));
}

function get(path, token = tokens.parent) {
  return fetch(`${baseUrl}/api/${path}`, { headers: token ? { Cookie: `fp_session=${token}` } : {} });
}

async function exportRows(filters = {}) {
  const response = await get(`export/transactions?${new URLSearchParams({ search: prefix, ...filters })}`);
  assert.equal(response.status, 200);
  return parseCsv(await response.text());
}

async function add(name, amount, date, categoryId, fields = {}) {
  const row = { pending: false, is_transfer: false, is_hidden: false, account: accountId, ...fields };
  const { rows: [{ id }] } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id,
                              pending, is_transfer, is_hidden)
    VALUES ($1, $2, $3, $4, $5, 'test', $6, $7, $8, $9) RETURNING id
  `, [`${prefix}-${name}`, row.account, amount, date, `${prefix} ${name}`, categoryId, row.pending, row.is_transfer, row.is_hidden]);
  return id;
}

async function split(id, lines) {
  await withTransaction(client => replaceTransactionAllocations(client, {
    transactionId: id,
    allocations: lines.map(([categoryId, amount]) => ({ category_id: categoryId, amount })),
    memberId: null
  }));
}

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { rows: members } = await pool.query("SELECT id, role FROM family_members WHERE role IN ('parent', 'kid') ORDER BY id");
  kidId = members.find(m => m.role === 'kid').id;
  for (const role of ['parent', 'kid']) {
    await pool.query("INSERT INTO sessions (token, member_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [tokens[role], members.find(m => m.role === role).id]);
  }
  ({ rows: [{ id: itemId }] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Export Bank') RETURNING id", [prefix]
  ));
  const addAccount = async (name, owner) => (await pool.query(`
    INSERT INTO accounts (plaid_account_id, item_id, name, custom_name, type, owner)
    VALUES ($1, $2, 'Raw name', $3, 'depository', $4) RETURNING id
  `, [`${prefix}-${name}`, itemId, name, owner])).rows[0].id;
  accountId = await addAccount('Joint Checking', 'Household');
  otherAccountId = await addAccount('Teen Checking', null);
  await pool.query('INSERT INTO account_members (account_id, member_id) VALUES ($1, $2)', [otherAccountId, kidId]);

  for (const [key, flags] of Object.entries({
    food: [false, false], home: [false, false], pay: [true, false], savings: [false, true]
  })) {
    const { rows: [row] } = await pool.query(
      'INSERT INTO categories (name, is_income, is_transfer_class) VALUES ($1, $2, $3) RETURNING id',
      [`${prefix} ${key}`, ...flags]
    );
    category[key] = row.id;
  }

  const groceries = await add('=groceries', 60, '2036-03-05', category.food);
  await pool.query('INSERT INTO transaction_notes (transaction_id, note) VALUES ($1, $2)', [groceries, 'Weekly "big" shop']);
  const warehouse = await add('warehouse', 100, '2036-03-06', category.food);
  await split(warehouse, [[category.food, 70], [category.home, 30]]);
  await add('refund', -25, '2036-03-07', category.food);
  const paycheck = await add('paycheck', -900, '2036-03-08', category.pay);
  await split(paycheck, [[category.pay, -1000], [category.home, 100]]);
  await add('pending', 12, '2036-03-09', category.food, { pending: true });
  await add('moved', 500, '2036-03-10', category.savings, { is_transfer: true });
  await add('duplicate', 60, '2036-03-05', category.food, { is_hidden: true });
  await add('mystery', 8, '2036-04-01', null);
  await add('teen', 5, '2036-04-02', category.food, { account: otherAccountId });
  for (let i = 0; i < 60; i++) await add(`bulk ${i}`, 1.01, '2036-05-01', category.home);
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('filtered transaction export', () => {
  it('is for parents only, whatever the letter case', async () => {
    assert.equal((await get('export/transactions', tokens.kid)).status, 403);
    assert.equal((await get('EXPORT/TRANSACTIONS', tokens.kid)).status, 403);
    assert.equal((await get('export/transactions', null)).status, 401);
  });

  it('matches the page for every filter: same transactions, and Net with the sign flipped', async () => {
    const filters = [
      {}, { show_transfers: '1' }, { show_hidden: '1' }, { show_transfers: '1', show_hidden: '1' },
      { account_id: accountId }, { date_from: '2036-03-06', date_to: '2036-03-08' },
      { amount_min: '50' }, { amount_max: '10' }, { amount_min: '50', amount_max: '100' },
      { category_id: '0' }, { search: `${prefix} re` }, { dedup_run_id: '999999' },
      { sort_field: 'amount', sort_direction: 'asc' },
      ...Object.values(category).map(id => ({ category_id: id }))
    ];
    for (const filter of filters) {
      const page = await (await get(`transactions?${new URLSearchParams({ search: prefix, limit: 500, ...filter })}`)).json();
      const rows = await exportRows(filter);
      const label = JSON.stringify(filter);
      const ids = [...new Set(rows.map(r => Number(r['Transaction ID'])))];
      assert.deepEqual(ids, page.transactions.map(t => t.id), label);
      const total = rows.reduce((sum, r) => sum + Math.round(Number(r.Amount) * 100), 0);
      assert.equal(total, Math.round(-page.sum * 100) + 0, label);
    }
  });

  it('covers every matching row, not one page', async () => {
    const rows = await exportRows({ date_from: '2036-05-01', limit: '50', offset: '50' });
    assert.equal(rows.length, 60);
  });

  it('describes each row with readable columns', async () => {
    const [row] = await exportRows({ search: `${prefix} =groceries` });
    assert.deepEqual(row, {
      Date: '2036-03-05', Month: '2036-03',
      Merchant: `${prefix} =groceries`, 'Original Description': `${prefix} =groceries`,
      Category: `${prefix} food`, Type: 'Spending', Amount: '-60.00',
      Account: 'Joint Checking', Institution: 'Export Bank', Owner: 'Household',
      Pending: 'No', Split: 'No', Suppressed: 'No', Note: 'Weekly "big" shop',
      'Transaction ID': row['Transaction ID']
    });
  });

  it('gives a split one row per category, and only the chosen category when filtered', async () => {
    const lines = rows => rows.map(r => [r.Category, r.Amount, r.Split]);
    assert.deepEqual(lines(await exportRows({ search: `${prefix} warehouse` })), [
      [`${prefix} food`, '-70.00', 'Yes'], [`${prefix} home`, '-30.00', 'Yes']
    ]);
    assert.deepEqual(lines(await exportRows({ search: `${prefix} warehouse`, category_id: category.home })), [
      [`${prefix} home`, '-30.00', 'Yes']
    ]);
  });

  it('labels income, spending and transfers the way reports do', async () => {
    const rows = await exportRows({ date_to: '2036-04-30', show_transfers: '1', show_hidden: '1' });
    const label = name => rows.filter(r => r.Merchant === `${prefix} ${name}`).map(r => [r.Type, r.Amount]);
    assert.deepEqual(label('refund'), [['Spending', '25.00']]);
    assert.deepEqual(label('paycheck'), [['Income', '1000.00'], ['Income', '-100.00']]);
    assert.deepEqual(label('moved'), [['Transfer', '-500.00']]);
    const find = name => rows.find(r => r.Merchant === `${prefix} ${name}`);
    assert.equal(find('mystery').Category, 'Uncategorized');
    assert.equal(find('pending').Pending, 'Yes');
    assert.equal(find('duplicate').Suppressed, 'Yes');
    assert.ok(find('teen').Owner, 'falls back to the linked family member');
  });

  it('returns an error instead of a file when a filter is invalid', async () => {
    const response = await get('export/transactions?date_from=not-a-date');
    assert.equal(response.status, 500);
    assert.match(response.headers.get('content-type'), /json/);
  });

  it("keeps the list limited to a kid's linked accounts", async () => {
    const page = await (await get(`transactions?search=${prefix}`, tokens.kid)).json();
    assert.deepEqual(page.transactions.map(t => t.account_name), ['Teen Checking']);
  });
});
