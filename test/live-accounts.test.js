'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../lib/db');
const { computeAndCacheForecast } = require('../lib/forecast-service');
const { getCoverage } = require('../lib/coverage-calculator');
const { assembleFinancialSnapshot, assembleQueryContext } = require('../lib/magic-actions/context-assembler');
const { getAccountBalances } = require('../mcp/tools/accounts');

// One linked bank. Each "old" account was deselected and kept its last balance.
const ACCOUNTS = [
  ['checking', 'depository', 1000, 'active', null, null],
  ['old savings', 'depository', 7000, 'historical', null, null],
  ['brokerage', 'investment', 500, 'active', null, null],
  ['card', 'credit', 300, 'active', 200, 25],
  ['old card', 'credit', 900, 'historical', 900, 25],
  ['loan', 'loan', 50000, 'active', null, 400],
  ['old loan', 'loan', 60000, 'historical', null, 650]
];
const LIVE = ['brokerage', 'card', 'checking', 'loan'];

let otherItems;

before(async () => {
  // Other suites may leave linked banks behind; totals here cover every bank.
  ({ rows: otherItems } = await pool.query(
    "UPDATE items i SET status = 'import' FROM items old WHERE old.id = i.id AND i.status <> 'import' RETURNING i.id, old.status"
  ));
  const { rows: [item] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('live', 'live-accounts-item', 'Live Bank') RETURNING id"
  );
  for (const [name, type, balance, status, statement, minimum] of ACCOUNTS) {
    await pool.query(`
      INSERT INTO accounts (plaid_account_id, item_id, name, type, current_balance, sync_status,
                            last_statement_balance, minimum_payment_amount, next_payment_due_date)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, current_date + 10)
    `, [`live-${name}`, item.id, name, type, balance, status, statement, minimum]);
  }
});

after(async () => {
  await pool.query("DELETE FROM items WHERE item_id = 'live-accounts-item'");
  await pool.query('DELETE FROM cash_flow_snapshots');
  for (const { id, status } of otherItems) {
    await pool.query('UPDATE items SET status = $1 WHERE id = $2', [status, id]);
  }
  await pool.end();
});

describe('deselected accounts stay out of every total', () => {
  it('forecast starting balance and loan payments', async () => {
    const { meta, projections } = await computeAndCacheForecast(async () => null);
    assert.equal(meta.starting_balance, 1000);
    const loans = projections.flatMap(d => d.events).filter(e => e.type === 'liability_payment').map(e => e.amount);
    assert.deepEqual([...new Set(loans)], [400]);
  });

  it('liability coverage', async () => {
    const coverage = await getCoverage();
    assert.equal(coverage.depository_total, 1000);
    assert.equal(coverage.obligation_total, 600);
    assert.deepEqual(coverage.cards.map(c => c.name).sort(), ['card', 'loan']);
  });

  it('AI snapshot and query context', async () => {
    const snapshot = await assembleFinancialSnapshot();
    assert.equal(snapshot.liquid_balance, 1000);
    assert.equal(snapshot.credit_balance, 300);
    assert.deepEqual(snapshot.accounts.map(a => a.name).sort(), LIVE);

    const context = await assembleQueryContext({ focus: 'accounts', start_period: '2036-01', end_period: '2036-01' });
    assert.deepEqual(context.accounts.map(a => a.name).sort(), LIVE);
  });

  it('MCP account balances', async () => {
    const result = await getAccountBalances();
    assert.equal(result.account_count, LIVE.length);
    assert.equal(result.totals.depository, 1000);
    assert.equal(result.totals.credit, 300);
  });
});

describe('net position', () => {
  it('subtracts what is owed on cards', async () => {
    assert.equal((await assembleFinancialSnapshot()).net_position, 1200);
    assert.equal((await getAccountBalances()).totals.net_position, 1200);
  });

  it('still totals the rest when one account has no balance', async () => {
    await pool.query("UPDATE accounts SET current_balance = NULL WHERE plaid_account_id = 'live-brokerage'");
    assert.equal((await assembleFinancialSnapshot()).net_position, 700);
  });
});
