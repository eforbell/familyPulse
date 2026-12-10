'use strict';

const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { pool, withTransaction } = require('../lib/db');
const { addDays, householdToday } = require('../lib/reports');
const { getMonthlyBudgetSummary, getBudgetTrends } = require('../lib/budget-calculator');
const { generateSnapshot, backfillSnapshots } = require('../lib/snapshot-generator');
const { setSingleTransactionCategory, replaceTransactionAllocations } = require('../lib/transaction-allocations');

const CURRENT = householdToday().slice(0, 7);
const PAST_END = addDays(`${CURRENT}-01`, -1);
const PAST = PAST_END.slice(0, 7);

let accountId;
let fromId;
let toId;

async function insertTransaction(id, amount, categoryId, date = `${PAST}-10`) {
  const { rows: [row] } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source, category_id)
    VALUES ($1, $2, $3, $4, 'Corner Store', 'test', $5) RETURNING id
  `, [`budget-history-${id}`, accountId, amount, date, categoryId]);
  return row.id;
}

async function trendSpent(categoryId, period = PAST) {
  const { monthly } = await getBudgetTrends(3);
  return monthly.find(m => m.period === period).categories.find(c => c.id === categoryId)?.spent;
}

async function cardSpent(categoryId) {
  return (await getMonthlyBudgetSummary(PAST)).categories.find(c => c.id === categoryId).spent;
}

async function snapshot(period, categoryId = fromId) {
  const { rows } = await pool.query(
    'SELECT budgeted::float8 AS budgeted, budget_source FROM budget_snapshots WHERE period = $1 AND category_id = $2',
    [period, categoryId]
  );
  return rows[0];
}

async function setBudget(amount) {
  await pool.query('UPDATE categories SET budget_amount = $1 WHERE id = $2', [amount, fromId]);
}

before(async () => {
  const { rows: [item] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', 'budget-history-item', 'Test Bank') RETURNING id"
  );
  const { rows: [account] } = await pool.query(
    "INSERT INTO accounts (plaid_account_id, item_id, name, type) VALUES ('budget-history-acct', $1, 'Checking', 'depository') RETURNING id",
    [item.id]
  );
  accountId = account.id;
  const { rows } = await pool.query(`
    INSERT INTO categories (name, budget_amount) VALUES ('Test History From', 300), ('Test History To', 300) RETURNING id
  `);
  [fromId, toId] = rows.map(r => r.id);
});

beforeEach(async () => {
  await pool.query("DELETE FROM transactions WHERE plaid_transaction_id LIKE 'budget-history-%'");
  await pool.query('DELETE FROM budget_snapshots WHERE category_id = ANY($1)', [[fromId, toId]]);
  await setBudget(300);
});

after(async () => {
  await pool.query("DELETE FROM items WHERE item_id = 'budget-history-item'");
  await pool.query('DELETE FROM categories WHERE id = ANY($1)', [[fromId, toId]]);
  await pool.end();
});

describe('past-month category totals (#171)', () => {
  it('follow a recategorized transaction, like the Budget page', async () => {
    const id = await insertTransaction('move', 100, fromId);
    await generateSnapshot(PAST);
    assert.equal(await trendSpent(fromId), 100);

    await withTransaction(client => setSingleTransactionCategory(client, { transactionId: id, categoryId: toId }));

    assert.equal(await trendSpent(fromId), 0);
    assert.equal(await trendSpent(toId), 100);
    assert.equal(await cardSpent(fromId), 0);
    assert.equal(await cardSpent(toId), 100);
  });

  it('follow a split, a hidden row, a transfer flag and a late arrival', async () => {
    const split = await insertTransaction('split', 100, fromId);
    const hidden = await insertTransaction('hidden', 40, fromId);
    const transfer = await insertTransaction('transfer', 25, fromId);
    await generateSnapshot(PAST);
    assert.equal(await trendSpent(fromId), 165);

    await withTransaction(client => replaceTransactionAllocations(client, {
      transactionId: split,
      allocations: [{ category_id: fromId, amount: '70.25' }, { category_id: toId, amount: '29.75' }]
    }));
    await pool.query('UPDATE transactions SET is_hidden = true WHERE id = $1', [hidden]);
    await pool.query('UPDATE transactions SET is_transfer = true WHERE id = $1', [transfer]);
    await insertTransaction('late', 10, toId);

    assert.equal(await trendSpent(fromId), 70.25);
    assert.equal(await trendSpent(toId), 39.75);
    assert.equal(await cardSpent(fromId), 70.25);
    assert.equal(await cardSpent(toId), 39.75);
  });

  it('keep each month separate, including its first and last day', async () => {
    await insertTransaction('first', 1, fromId, `${PAST}-01`);
    await insertTransaction('last', 2, fromId, PAST_END);
    await insertTransaction('next', 4, fromId, `${CURRENT}-01`);
    assert.equal(await trendSpent(fromId, PAST), 3);
    assert.equal(await trendSpent(fromId, CURRENT), 4);
  });
});

describe('budget history (#173)', () => {
  it('records the current month and follows a change made during it', async () => {
    await generateSnapshot(CURRENT);
    assert.deepEqual(await snapshot(CURRENT), { budgeted: 300, budget_source: 'recorded' });
    await setBudget(500);
    await getBudgetTrends(1);
    assert.deepEqual(await snapshot(CURRENT), { budgeted: 500, budget_source: 'recorded' });
  });

  it('never changes a past month once it is recorded', async () => {
    await insertTransaction('old', 100, fromId);
    await generateSnapshot(PAST, { today: PAST_END });
    await setBudget(1500);

    await backfillSnapshots();
    await generateSnapshot(PAST);
    await getBudgetTrends(3);

    assert.deepEqual(await snapshot(PAST), { budgeted: 300, budget_source: 'recorded' });
  });

  it('marks a past month it has to guess, and keeps that first guess', async () => {
    await insertTransaction('old', 100, fromId);
    await backfillSnapshots();
    assert.deepEqual(await snapshot(PAST), { budgeted: 300, budget_source: 'assumed' });
    await setBudget(1500);
    await backfillSnapshots();
    assert.deepEqual(await snapshot(PAST), { budgeted: 300, budget_source: 'assumed' });
  });

  it('keeps the budget a month ended on when the next month starts with a new one', async () => {
    await insertTransaction('old', 100, fromId);
    await generateSnapshot(PAST, { today: `${PAST}-02` });
    await setBudget(400);
    await generateSnapshot(PAST, { today: PAST_END });
    await setBudget(450);
    await generateSnapshot(CURRENT);
    await backfillSnapshots();
    assert.deepEqual(await snapshot(PAST), { budgeted: 400, budget_source: 'recorded' });
    assert.deepEqual(await snapshot(CURRENT), { budgeted: 450, budget_source: 'recorded' });
  });

  it('goes by the household month, not the server clock', async () => {
    // Still December in UTC and New York; already January in Tokyo.
    const timezone = process.env.HOUSEHOLD_TIMEZONE;
    process.env.HOUSEHOLD_TIMEZONE = 'Asia/Tokyo';
    mock.timers.enable({ apis: ['Date'], now: new Date('2034-12-31T20:00:00Z') });
    try {
      const { periods } = await getBudgetTrends(2);
      assert.deepEqual(periods, ['2034-12', '2035-01']);
      assert.deepEqual(await snapshot('2035-01'), { budgeted: 300, budget_source: 'recorded' });

      await insertTransaction('december', 100, fromId, '2034-12-10');
      const { results } = await backfillSnapshots();
      assert.equal(results.at(-1).period, '2034-12');
      assert.deepEqual(await snapshot('2034-12'), { budgeted: 300, budget_source: 'assumed' });
    } finally {
      mock.timers.reset();
      if (timezone === undefined) delete process.env.HOUSEHOLD_TIMEZONE;
      else process.env.HOUSEHOLD_TIMEZONE = timezone;
      await pool.query('DELETE FROM budget_snapshots WHERE period > $1', [CURRENT]);
    }
  });

  it('does not let viewing trends invent budgets for past months', async () => {
    await getBudgetTrends(3);
    assert.equal(await snapshot(PAST), undefined);
  });
});
