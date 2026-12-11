'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool, withTransaction } = require('../lib/db');
const { savePaycheck } = require('../lib/paychecks');
const { replaceTransactionAllocations } = require('../lib/transaction-allocations');
const { getTaxSummary, taxSummaryTable } = require('../lib/tax-summary');

const prefix = `tax-${crypto.randomUUID()}`;
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const YEAR = 2049;
const category = {};
const transaction = {};
let server;
let baseUrl;
let itemId;
let parent;
let federalTax; // the real paycheck category, with the label it had before

function request(path, { token = tokens.parent, ...options } = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...options, headers: { Cookie: `fp_session=${token}`, ...(options.body && { 'Content-Type': 'application/json' }) }
  });
}

const save = (id, body) => request(`/api/categories/${id}`, { method: 'PUT', body: JSON.stringify(body) });

// Saved the way the app saves one: deductions on the first deposit only.
function paycheck(employer, deposits, values) {
  const [first] = deposits;
  return withTransaction(client => savePaycheck(client, {
    transactionId: transaction[first],
    createdBy: parent.id,
    input: {
      member_id: parent.id, employer, gross_earnings: '1000.00', federal_tax: '150.00', medicare_tax: '14.50',
      deposit_transaction_ids: deposits.map(key => transaction[key]), ...values
    }
  }));
}

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { rows: members } = await pool.query("SELECT id, name, role FROM family_members WHERE role IN ('parent', 'kid') ORDER BY id");
  parent = members.find(m => m.role === 'parent');
  for (const role of ['parent', 'kid']) {
    await pool.query("INSERT INTO sessions (token, member_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [tokens[role], members.find(m => m.role === role).id]);
  }
  ({ rows: [{ id: itemId }] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Bank') RETURNING id", [prefix]
  ));
  const { rows: [{ id: accountId }] } = await pool.query(
    "INSERT INTO accounts (plaid_account_id, item_id, name, type) VALUES ($1, $2, 'Joint', 'depository') RETURNING id", [prefix, itemId]
  );
  for (const [key, label, income] of [
    ['doctor', 'Medical', false], ['dentist', 'medical', false],
    ['interest', 'Interest', true], ['benefits', null, true], ['food', null, false]
  ]) {
    ({ rows: [{ id: category[key] }] } = await pool.query(
      'INSERT INTO categories (name, tax_label, is_income) VALUES ($1, $2, $3) RETURNING id', [`${prefix} ${key}`, label, income]
    ));
  }
  ({ rows: [federalTax] } = await pool.query(`SELECT c.id, c.tax_label FROM categories c
    JOIN paycheck_category_mappings m ON m.category_id = c.id WHERE m.field_key = 'federal_tax'`));
  await pool.query("UPDATE categories SET tax_label = 'Estimated tax' WHERE id = $1", [federalTax.id]);
  for (const [key, amount, date, categoryKey, flags = {}] of [
    ['visit', 100, '2049-01-01', 'doctor'], ['refund', -30, '2049-12-31', 'doctor'], ['cleaning', 80.1, '2049-06-01', 'dentist'],
    ['lastYear', 500, '2048-12-31', 'doctor'], ['nextYear', 500, '2050-01-01', 'doctor'],
    ['pending', 7, '2049-03-01', 'doctor', { pending: true }], ['hidden', 7, '2049-03-01', 'doctor', { hidden: true }],
    ['taxBill', 900, '2049-04-15', 'taxes'], ['bank', -12, '2049-05-01', 'interest'], ['groceries', 60, '2049-05-02', 'food'],
    ['mixed', 50, '2049-05-03', 'food'], ['payA', -600, '2049-02-01', 'interest'], ['payB', -200, '2049-02-01', 'interest'],
    ['payLast', -835.5, '2049-12-31', 'interest'], ['payCopy', -835.5, '2049-12-31', 'interest'],
    ['payOdd', -810.5, '2049-07-01', 'interest'],
    ['disabilityA', -700, '2049-08-01', 'benefits'], ['disabilityB', -700.25, '2049-09-01', 'benefits'], ['clawback', 50, '2049-10-01', 'benefits'],
    ['mystery', -20, '2049-08-02', null], ['mysteryBill', 20, '2049-08-03', null], ['sideJob', -450, '2049-08-04', 'benefits'],
    ['benefitsHidden', -9, '2049-08-05', 'benefits', { hidden: true }], ['benefitsNext', -9, '2050-01-02', 'benefits'], ['payNext', -835.5, '2050-01-01', 'interest']
  ]) {
    ({ rows: [{ id: transaction[key] }] } = await pool.query(`
      INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id, pending, is_hidden)
      VALUES ($1, $2, $3, $4, $5, 'test', $6, $7, $8) RETURNING id
    `, [`${prefix}-${key}`, accountId, amount, date, key, categoryKey === 'taxes' ? federalTax.id : category[categoryKey], Boolean(flags.pending), Boolean(flags.hidden)]));
  }
  await withTransaction(client => replaceTransactionAllocations(client, {
    transactionId: transaction.mixed,
    allocations: [{ category_id: category.food, amount: 35 }, { category_id: category.dentist, amount: 15 }]
  }));
  // Pay of 500 with 50 taken out of it. The deduction isn't income.
  await withTransaction(client => replaceTransactionAllocations(client, {
    transactionId: transaction.sideJob,
    allocations: [{ category_id: category.benefits, amount: -500 }, { category_id: category.food, amount: 50 }]
  }));
  for (const name of ['a', 'b']) {
    await pool.query(`INSERT INTO transaction_attachments (transaction_id, original_filename, stored_filename, mime_type, byte_size)
      VALUES ($1, 'receipt.pdf', $2, 'application/pdf', 1)`, [transaction.visit, `${prefix}-${name}`]);
  }
  await paycheck('Acme', ['payA', 'payB'], { other_deductions: [{ name: 'Parking', amount: '35.50' }] });
  await paycheck('ACME ', ['payLast']);
  await paycheck('Acme', ['payNext']);
  await paycheck('Acme', ['payCopy']);
  await pool.query('UPDATE transactions SET is_hidden = true WHERE id = $1', [transaction.payCopy]);
  await paycheck('Odd Jobs', ['payOdd'], { other_deductions: [{ name: 'Gross pay', amount: '25.00' }] });
});

after(async () => {
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('UPDATE categories SET tax_label = $2 WHERE id = $1', [federalTax.id, federalTax.tax_label]);
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [Object.values(category)]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('tax summary', () => {
  // The $900 tax bill shares a category with paycheck withholding, which must not join it.
  it('totals each label for the year, with money in and out kept apart', async () => {
    const { labels } = await getTaxSummary(YEAR);
    assert.deepEqual(labels.map(l => [l.label, l.paid, l.received, l.transactions, l.with_attachments]), [
      ['Estimated tax', 900, 0, 1, 0],
      ['Interest', 0, 12, 1, 0],
      ['Medical', 195.1, 30, 4, 1]
    ]);
    const medical = labels.at(-1).items;
    assert.deepEqual(medical.map(i => [i.date, i.description, i.paid, i.received, i.attachments]), [
      ['2049-01-01', 'visit', 100, 0, 2], ['2049-05-03', 'mixed', 15, 0, 0],
      ['2049-06-01', 'cleaning', 80.1, 0, 0], ['2049-12-31', 'refund', 0, 30, 0]
    ]);
  });

  it('counts a paycheck once, even when it was split across deposits', async () => {
    const { paychecks } = await getTaxSummary(YEAR);
    assert.deepEqual(paychecks.map(p => p.employer), ['Acme', 'Odd Jobs']);
    assert.deepEqual([paychecks[0].person, paychecks[0].employer, paychecks[0].paychecks], [parent.name, 'Acme', 2]);
    assert.deepEqual(paychecks[0].totals.map(t => [t.name, t.amount]), [
      ['Gross pay', 2000], ['Federal income tax', 300], ['Medicare tax', 29], ['Parking', 35.5]
    ]);
    assert.deepEqual(paychecks[1].totals.filter(t => t.name === 'Gross pay').map(t => [t.gross, t.amount]), [[true, 1000], [false, 25]]);
  });

  it('lists all other income by category, labelled or not', async () => {
    const { other_income: income } = await getTaxSummary(YEAR);
    const short = name => name.replace(`${prefix} `, '');
    assert.deepEqual(income.map(g => [short(g.category), g.tax_label, g.total, g.transactions]), [
      ['benefits', null, 1850.25, 4], ['Uncategorized', null, 20, 1], ['interest', 'Interest', 12, 1]
    ]);
    assert.deepEqual(income[0].items.map(i => [i.description, i.received - i.paid]), [
      ['disabilityA', 700], ['sideJob', 500], ['disabilityB', 700.25], ['clawback', -50]
    ]);
    assert.equal(income[1].items[0].category_id, 0);
  });

  it('gives a spreadsheet every line behind the totals', async () => {
    const summary = await getTaxSummary(YEAR);
    const [, ...rows] = taxSummaryTable(summary);
    const total = (test, column) => rows.filter(test).reduce((sum, r) => sum + Number(r[column]), 0);
    assert.equal(total(r => r[1] === 'Medical', 7), 195.1);
    assert.equal(total(r => r[1] === 'Medical', 8), 30);
    assert.equal(total(r => r[0] === 'Paycheck' && r[1] === 'Gross pay', 8), 3000);
    assert.equal(total(r => r[0] === 'Paycheck', 7), 554);
    assert.equal(total(r => r[0] === 'Other income', 8) - total(r => r[0] === 'Other income', 7), 1882.25);
  });
});

describe('GET /api/reports/tax-summary', () => {
  it('is for parents only, checks the year and downloads as CSV', async () => {
    assert.equal((await request(`/api/reports/tax-summary?year=${YEAR}`, { token: tokens.kid })).status, 403);
    for (const year of ['', '26', '2026; --']) {
      assert.equal((await request(`/api/reports/tax-summary?year=${encodeURIComponent(year)}`)).status, 400, year);
    }
    assert.equal((await (await request(`/api/reports/tax-summary?year=${YEAR}`)).json()).complete, false);
    const response = await request(`/api/reports/tax-summary?year=${YEAR}&format=csv`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-disposition'), /filename="familypulse-tax-summary-2049\.csv"/);
    assert.match(await response.text(), /^"Section","Label","Date"/);
  });
});

describe('setting a tax label', () => {
  it('saves, clears and leaves it alone when it is not sent', async () => {
    assert.equal((await (await save(category.food, { tax_label: '  Business ' })).json()).tax_label, 'Business');
    assert.equal((await (await save(category.food, { color: '#123456' })).json()).tax_label, 'Business');
    assert.equal((await (await save(category.food, { tax_label: '' })).json()).tax_label, null);
    assert.equal((await save(category.food, { tax_label: 'x'.repeat(61) })).status, 400);
    assert.equal((await save(category.food, { tax_label: 5 })).status, 400);
  });

  it('can be set on a new category, but is never kept on a transfer category', async () => {
    const response = await request('/api/categories', {
      method: 'POST', body: JSON.stringify({ name: `${prefix} new`, tax_label: 'Charitable' })
    });
    const created = await response.json();
    category.new = created.id;
    assert.equal(created.tax_label, 'Charitable');
    assert.equal((await (await save(created.id, { is_transfer_class: true })).json()).tax_label, null);
    assert.equal((await (await save(created.id, { tax_label: 'Business' })).json()).tax_label, null);
  });
});
