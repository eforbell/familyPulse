'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../lib/db');
const plaid = require('../lib/plaid-client');
const { syncAll } = require('../lib/sync');
const { householdToday } = require('../lib/reports');
const { computeAndCacheForecast } = require('../lib/forecast-service');
const { recordBalances, recordForecast } = require('../lib/history-recorder');

const original = {
  getAccounts: plaid.getAccounts,
  syncTransactions: plaid.syncTransactions,
  getLiabilities: plaid.getLiabilities
};
const DAY = '2036-04-10';
const NEXT_DAY = '2036-04-11';

let otherItems;

function account(id, type, current, available = null) {
  return {
    account_id: `history-${id}`, name: id, official_name: null, type, subtype: null, mask: null,
    balances: { current, available, iso_currency_code: 'USD' }
  };
}

async function balances(id) {
  const { rows } = await pool.query(`
    SELECT h.balance_date::text AS day, h.current_balance::float8 AS current, h.available_balance::float8 AS available
    FROM account_balance_history h JOIN accounts a ON a.id = h.account_id
    WHERE a.plaid_account_id = $1 ORDER BY h.balance_date
  `, [`history-${id}`]);
  return rows;
}

async function forecasts() {
  const { rows } = await pool.query(`
    SELECT forecast_date::text AS day, starting_balance::float8 AS starting, balance_basis, horizon_days,
           is_complete, daily_projections
    FROM forecast_history ORDER BY forecast_date
  `);
  return rows;
}

function forecast(starting, { day = DAY, complete = true } = {}) {
  return {
    projections: [{ date: day, projected_balance: starting, events: [] }],
    meta: {
      starting_balance: starting, balance_basis: 'available_preferred', horizon_days: 90,
      is_complete: complete, computed_at: `${day}T16:00:00Z`
    }
  };
}

async function setStatus(token, status) {
  await pool.query('UPDATE items SET status = $1 WHERE access_token = $2', [status, token]);
}

// What each bank returns on the next sync; an Error makes that bank fail.
let bankA;
let bankB;
let transactionsFail;

before(async () => {
  // Other suites may leave Items behind; only these two should sync here.
  ({ rows: otherItems } = await pool.query(
    "UPDATE items i SET status = 'import' FROM items old WHERE old.id = i.id AND i.status <> 'import' RETURNING i.id, old.status"
  ));
  await pool.query(`
    INSERT INTO items (access_token, item_id, institution_name) VALUES
      ('history-a', 'history-item-a', 'Bank A'), ('history-b', 'history-item-b', 'Bank B')
  `);
  plaid.getAccounts = async token => {
    const accounts = token === 'history-a' ? bankA : bankB;
    if (accounts instanceof Error) throw accounts;
    return { accounts };
  };
  plaid.syncTransactions = async token => {
    if (transactionsFail === token) throw Object.assign(new Error('down'), { code: 'INSTITUTION_DOWN' });
    return { added: [], modified: [], removed: [], cursor: 'c' };
  };
  plaid.getLiabilities = async () => ({ data: null, errorCode: null });
});

beforeEach(async () => {
  bankA = [account('checking', 'depository', 1000, 900)];
  bankB = [account('savings', 'depository', 5000, 5000)];
  transactionsFail = null;
  plaid.getLiabilities = async () => ({ data: null, errorCode: null });
  await pool.query('DELETE FROM forecast_history');
  await pool.query("DELETE FROM accounts WHERE plaid_account_id LIKE 'history-%'");
  await pool.query("UPDATE items SET status = 'good' WHERE item_id LIKE 'history-item-%'");
});

after(async () => {
  Object.assign(plaid, original);
  await pool.query('DELETE FROM forecast_history');
  await pool.query('DELETE FROM cash_flow_snapshots');
  await pool.query("DELETE FROM items WHERE item_id LIKE 'history-item-%'");
  for (const { id, status } of otherItems) {
    await pool.query('UPDATE items SET status = $1 WHERE id = $2', [status, id]);
  }
  await pool.end();
});

describe('balance history', () => {
  it('keeps one row per account per day, with the latest figures', async () => {
    const first = await syncAll();
    assert.equal(first.balances_recorded, 2);
    bankA = [account('checking', 'depository', 750, 700)];
    await syncAll();

    assert.deepEqual(await balances('checking'), [{ day: householdToday(), current: 750, available: 700 }]);
    assert.equal((await balances('savings')).length, 1);
  });

  it('starts a new row on a new day', async () => {
    await syncAll();
    await pool.query('DELETE FROM account_balance_history');
    await recordBalances([account('checking', 'depository', 10)], new Date(`${DAY}T16:00:00Z`));
    await recordBalances([account('checking', 'depository', 20)], new Date(`${NEXT_DAY}T16:00:00Z`));
    assert.deepEqual((await balances('checking')).map(r => [r.day, r.current]), [[DAY, 10], [NEXT_DAY, 20]]);
  });

  it('keeps the newer balance when an older sync finishes last', async () => {
    await syncAll();
    await pool.query('DELETE FROM account_balance_history');
    await recordBalances([account('checking', 'depository', 800)], new Date(`${DAY}T16:05:00Z`));
    await recordBalances([account('checking', 'depository', 1000)], new Date(`${DAY}T16:00:00Z`));
    assert.deepEqual((await balances('checking')).map(r => r.current), [800]);
  });

  it('files a balance under the household day it was fetched', async () => {
    await syncAll();
    await pool.query('DELETE FROM account_balance_history');
    // 11:59 p.m. on April 10 in New York is already April 11 in UTC.
    await recordBalances([account('checking', 'depository', 10)], new Date('2036-04-11T03:59:00Z'));
    assert.deepEqual((await balances('checking')).map(r => r.day), [DAY]);
  });

  it('leaves a gap for a bank that fails, without losing the others', async () => {
    await syncAll();
    await pool.query('DELETE FROM account_balance_history');
    bankA = Object.assign(new Error('login'), { code: 'ITEM_LOGIN_REQUIRED' });

    const result = await syncAll();
    assert.equal(result.errors.length, 1);
    assert.deepEqual(await balances('checking'), []);
    assert.equal((await balances('savings')).length, 1);
  });

  it('writes nothing when a bank returns balances but the sync then fails', async () => {
    transactionsFail = 'history-a';
    await syncAll();
    assert.deepEqual(await balances('checking'), []);
    assert.equal((await balances('savings')).length, 1);
  });

  it("records a card's real balance, not its last statement balance", async () => {
    bankA = [account('card', 'credit', 640, 4360)];
    plaid.getLiabilities = async () => ({
      data: { liabilities: { credit: [{ account_id: 'history-card', last_statement_balance: 450 }] } },
      errorCode: null
    });
    await syncAll();
    assert.deepEqual((await balances('card')).map(r => r.current), [640]);
  });

  it('records loans and investments, and skips an account with no balance', async () => {
    bankA = [account('loan', 'loan', 210000), account('brokerage', 'investment', 0), account('blank', 'other', null)];
    await syncAll();
    assert.deepEqual((await balances('loan')).map(r => [r.current, r.available]), [[210000, null]]);
    assert.deepEqual((await balances('brokerage')).map(r => r.current), [0]);
    assert.deepEqual(await balances('blank'), []);
  });

  it('does not mark a bank as failing when only the history write fails', async () => {
    await pool.query('ALTER TABLE account_balance_history RENAME TO account_balance_history_off');
    try {
      const result = await syncAll();
      assert.deepEqual(result.errors, []);
      assert.equal(result.items, 2);
      assert.equal(result.balances_recorded, 0);
    } finally {
      await pool.query('ALTER TABLE account_balance_history_off RENAME TO account_balance_history');
    }
  });
});

describe('forecast history', () => {
  it('keeps the first forecast of the day', async () => {
    const first = await syncAll();
    assert.equal(first.forecast_recorded, true);
    bankA = [account('checking', 'depository', 1, 1)];
    const second = await syncAll();
    assert.equal(second.forecast_refreshed, true);
    assert.equal(second.forecast_recorded, false);

    const [row, ...rest] = await forecasts();
    assert.equal(rest.length, 0);
    assert.equal(row.day, householdToday());
    assert.equal(row.starting, 5900);
    assert.equal(row.balance_basis, 'available_preferred');
    assert.equal(row.is_complete, true);
    assert.equal(row.daily_projections.length, row.horizon_days);
    assert.ok('projected_balance' in row.daily_projections[0]);
  });

  it('replaces a forecast that was missing a bank once the bank is back', async () => {
    await syncAll();
    await pool.query('DELETE FROM forecast_history');

    const working = bankA;
    bankA = Object.assign(new Error('down'), { code: 'INSTITUTION_DOWN' });
    await syncAll();
    assert.deepEqual((await forecasts()).map(r => [r.starting, r.is_complete]), [[5000, false]]);

    bankA = working;
    await syncAll();
    assert.deepEqual((await forecasts()).map(r => [r.starting, r.is_complete]), [[5900, true]]);
  });

  it('never replaces a complete forecast, or one incomplete forecast with another', async () => {
    const next = { day: NEXT_DAY, complete: false };
    await recordForecast(forecast(100));
    assert.equal(await recordForecast(forecast(200, { complete: false })), false);
    await recordForecast(forecast(300, next));
    assert.equal(await recordForecast(forecast(400, next)), false);

    assert.deepEqual((await forecasts()).map(r => [r.day, r.starting, r.is_complete]), [
      [DAY, 100, true], [NEXT_DAY, 300, false]
    ]);
  });

  it('files a forecast under the household day it was computed', async () => {
    const late = forecast(100);
    late.meta.computed_at = '2036-04-11T03:59:00Z';
    await recordForecast(late);
    assert.deepEqual((await forecasts()).map(r => r.day), [DAY]);
  });

  it('is incomplete only while a failing bank holds a deposit or loan account', async () => {
    const isComplete = async () => (await computeAndCacheForecast(async () => null)).meta.is_complete;
    for (const [type, expected] of [['depository', false], ['loan', false], ['credit', true], ['investment', true]]) {
      bankA = [account(type, type, 640)];
      await syncAll();
      await setStatus('history-a', 'needs_reauth');
      assert.equal(await isComplete(), expected, type);
      await setStatus('history-a', 'good');
      assert.equal(await isComplete(), true, `${type}, working`);
      await pool.query("DELETE FROM accounts WHERE plaid_account_id LIKE 'history-%'");
    }
  });

  it('ignores a deselected account when its bank is failing', async () => {
    await syncAll();
    await pool.query("UPDATE accounts SET sync_status = 'historical' WHERE plaid_account_id = 'history-checking'");
    await setStatus('history-a', 'needs_reauth');
    assert.equal((await computeAndCacheForecast(async () => null)).meta.is_complete, true);
  });

  it('still refreshes the forecast when the history write fails', async () => {
    await pool.query('ALTER TABLE forecast_history RENAME TO forecast_history_off');
    try {
      const result = await syncAll();
      assert.equal(result.forecast_refreshed, true);
      assert.equal(result.forecast_recorded, false);
    } finally {
      await pool.query('ALTER TABLE forecast_history_off RENAME TO forecast_history');
    }
  });
});
