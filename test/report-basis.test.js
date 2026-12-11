'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { pool, withTransaction } = require('../lib/db');
const { getMonthlyBudgetSummary, getBudgetTrends, getCategoryDetail } = require('../lib/budget-calculator');
const { getSpendingBurn, getCashFlowSankey } = require('../lib/reports');
const { detectAnomalies } = require('../lib/anomaly-detector');
const { generateSnapshot } = require('../lib/snapshot-generator');
const { replaceTransactionAllocations } = require('../lib/transaction-allocations');
const { assembleMonthlyContext, assembleQueryContext } = require('../lib/magic-actions/context-assembler');
const { getBudgetStatus, getCashFlowSummary } = require('../mcp/tools/budget');
const { getTransactions } = require('../mcp/tools/transactions');

// Months nothing else in the suite writes to: these totals cover the whole household.
const MONTH = '2036-05';
const NEXT = '2036-06';
const SPIKE = '2037-06';

let accountId;
const cat = {};

async function insert(id, amount, date, categoryId = null, { pending = false, hidden = false, transfer = false, merchant = id } = {}) {
  const { rows: [row] } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, merchant_name, source, category_id, pending, is_hidden, is_transfer)
    VALUES ($1, $2, $3, $4, $5, $5, 'test', $6, $7, $8, $9) RETURNING id
  `, [`report-basis-${id}`, accountId, amount, date, merchant, categoryId, pending, hidden, transfer]);
  return row.id;
}

async function split(id, amount, date, lines) {
  const transactionId = await insert(id, amount, date);
  await withTransaction(client => replaceTransactionAllocations(client, {
    transactionId,
    allocations: lines.map(([categoryId, value]) => ({ category_id: categoryId, amount: value }))
  }));
}

before(async () => {
  const { rows: [item] } = await pool.query(
    "INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', 'report-basis-item', 'Test Bank') RETURNING id"
  );
  const { rows: [account] } = await pool.query(
    "INSERT INTO accounts (plaid_account_id, item_id, name, type) VALUES ('report-basis-acct', $1, 'Checking', 'depository') RETURNING id",
    [item.id]
  );
  accountId = account.id;

  const { rows } = await pool.query(`
    INSERT INTO categories (name, budget_amount, is_income, is_transfer_class, exclude_from_spending) VALUES
      ('Test Basis Shopping', 100, false, false, false),
      ('Test Basis Food', 400, false, false, false),
      ('Test Basis Home', 0, false, false, false),
      ('Test Basis Work Travel', 500, false, false, true),
      ('Test Basis Savings', 0, false, true, false),
      ('Test Basis Pay', 0, true, false, false),
      ('Test Basis Spike', 0, false, false, false)
    RETURNING id, name
  `);
  for (const r of rows) cat[r.name.replace('Test Basis ', '')] = r.id;
  const { rows: payroll } = await pool.query("SELECT id, system_key FROM categories WHERE system_key LIKE 'paycheck.%'");
  for (const r of payroll) cat[r.system_key] = r.id;

  await insert('pay', -3000, `${MONTH}-01`, cat.Pay);
  await split('paystub', -2000, `${MONTH}-02`, [[cat['paycheck.gross_earnings'], '-2600.00'], [cat['paycheck.federal_tax'], '600.00']]);
  // Split by hand, with the deduction in an ordinary category.
  await split('hand-split-pay', -500, `${MONTH}-03`, [[cat.Pay, '-580.00'], [cat.Home, '80.00']]);
  await insert('deposit', -25, `${MONTH}-04`);

  await insert('shoes', 200, `${MONTH}-05`, cat.Shopping, { merchant: 'Shoe Store' });
  await insert('shoes-return', -150, `${MONTH}-12`, cat.Shopping, { merchant: 'Shoe Store' });
  await split('superstore', 100, `${MONTH}-06`, [[cat.Food, '60.00'], [cat.Home, '40.00']]);
  // An exchange: money back overall, but no income in it.
  await split('exchange', -20, `${MONTH}-07`, [[cat.Home, '-30.00'], [cat.Food, '10.00']]);
  await split('exchange-mystery', -20, `${MONTH}-13`, [[cat.Home, '-30.00'], [null, '10.00']]);
  await insert('mystery', 10, `${MONTH}-08`);
  await insert('work-trip', 70, `${MONTH}-09`, cat['Work Travel']);
  // Paid from checking, so it's spending even though payroll deductions share the category.
  await insert('tax-bill', 120, `${MONTH}-21`, cat['paycheck.federal_tax']);
  await insert('work-reimbursed', -30, `${MONTH}-20`, cat['Work Travel']);

  await insert('to-savings', 300, `${MONTH}-10`, cat.Savings);
  await insert('card-payment', 1000, `${MONTH}-10`, cat.Savings, { transfer: true });
  await insert('pending', 500, `${MONTH}-11`, cat.Food, { pending: true });
  await insert('duplicate', 90, `${MONTH}-11`, cat.Food, { hidden: true });

  // The refund for a May purchase lands in June, with nothing else bought.
  await insert('late-return', -80, `${NEXT}-03`, cat.Shopping);
});

after(async () => {
  await pool.query("DELETE FROM items WHERE item_id = 'report-basis-item'");
  await pool.query("DELETE FROM categories WHERE name LIKE 'Test Basis %'");
  await pool.query('DELETE FROM budget_snapshots WHERE period = ANY($1)', [[MONTH, NEXT]]);
  await pool.end();
});

describe('one definition of income and spending (#172)', () => {
  // income:   3000 pay + 2000 paystub + 500 hand-split pay + 25 uncategorized deposit
  // spending: 50 shopping + 70 food - 20 home + 20 uncategorized + 40 work travel + 120 tax bill
  const EXPECTED = { income: 5525, spending: 280, savings: 300, net: 4945 };

  it('gives every report the same income, spending and net', async () => {
    const today = `${MONTH}-31`;
    const summary = await getMonthlyBudgetSummary(MONTH);
    const { monthly: [trend] } = await getBudgetTrends(1, { today });
    const status = await getBudgetStatus({ period: MONTH });
    const cashFlow = await getCashFlowSummary({ start_period: MONTH, end_period: MONTH });
    const ai = await assembleMonthlyContext(MONTH);
    const { months: [aiMonth] } = await assembleQueryContext({ start_period: MONTH, end_period: MONTH, focus: 'budget' });

    const surfaces = {
      budget: [summary.income.current, summary.spending.actual, summary.savings_transfers.current, summary.net_cash_flow.current],
      trends: [trend.income, trend.spending, trend.savings_transfers, trend.net_cash_flow],
      mcpStatus: [status.income, status.spending, status.savings_transfers, status.net_cash_flow],
      mcpCashFlow: [cashFlow.totals.income, cashFlow.totals.spending, cashFlow.totals.savings_transfers, cashFlow.totals.net_cash_flow],
      aiMonthly: [ai.income, ai.total_spending, ai.savings_transfers, ai.net_cash_flow],
      aiQuery: [aiMonth.income, aiMonth.spending, aiMonth.savings_transfers, aiMonth.net_cash_flow]
    };
    for (const [name, actual] of Object.entries(surfaces)) assert.deepEqual(actual, Object.values(EXPECTED), name);

    const burn = await getSpendingBurn('month_vs_last_month', { today });
    assert.equal(burn.current.total, EXPECTED.spending);
    assert.equal(burn.current.series[10], 360, 'before the returns: 200 + 100 - 20 + 10 + 70');
    assert.equal(burn.current.series[11], 210, 'the shoe return lowers the running total');
  });

  it('accounts for every dollar that moved at the bank', async () => {
    const { rows: [bank] } = await pool.query(`
      SELECT -SUM(amount)::float8 AS net FROM transactions
      WHERE NOT pending AND NOT is_hidden AND NOT is_transfer AND to_char(date, 'YYYY-MM') = $1
    `, [MONTH]);
    assert.equal(EXPECTED.income - EXPECTED.spending - EXPECTED.savings, bank.net);

    // The Sankey draws gross pay and its deductions, so only its net is comparable.
    const sankey = await getCashFlowSankey('last_month', { today: `${NEXT}-15` });
    assert.equal(sankey.totals.net, bank.net);
  });

  it('nets a refund against its category everywhere the category is shown', async () => {
    const summary = await getMonthlyBudgetSummary(MONTH);
    const card = summary.categories.find(c => c.id === cat.Shopping);
    assert.deepEqual([card.spent, card.remaining, card.pct_used, card.status], [50, 50, 50, 'green']);

    const { monthly: [trend] } = await getBudgetTrends(1, { today: `${MONTH}-31` });
    assert.equal(trend.categories.find(c => c.id === cat.Shopping).spent, 50);

    const detail = await getCategoryDetail(cat.Shopping, MONTH);
    assert.deepEqual(detail.transactions.map(t => Number(t.amount)), [-150, 200]);

    await generateSnapshot(MONTH);
    const { rows: [snapshot] } = await pool.query(
      'SELECT actual_spent::float8 AS spent FROM budget_snapshots WHERE period = $1 AND category_id = $2', [MONTH, cat.Shopping]);
    assert.equal(snapshot.spent, 50);

    const { top_merchants: merchants } = await assembleQueryContext({ start_period: MONTH, end_period: MONTH, focus: 'merchants' });
    assert.equal(merchants.find(m => m.merchant === 'Shoe Store').total, 50);
    assert.ok(!merchants.some(m => m.merchant === 'to-savings' || m.merchant === 'hand-split-pay'));
  });

  it('shows a refund that lands in a later month as a credit, not zero', async () => {
    const summary = await getMonthlyBudgetSummary(NEXT);
    const card = summary.categories.find(c => c.id === cat.Shopping);
    assert.deepEqual([card.spent, card.remaining, card.pct_used, card.status], [-80, 180, -80, 'green']);
    assert.equal(card.avg_3mo, 50);
    assert.equal(summary.spending.actual, -80);
    assert.equal(summary.income.current, 0);

    // July's average spreads both months over the one that had a purchase.
    const july = await getMonthlyBudgetSummary('2036-07');
    assert.equal(july.categories.find(c => c.id === cat.Shopping).avg_3mo, -30);
  });

  it('compares the budget with spending in budgeted categories only', async () => {
    const { spending, uncategorized } = await getMonthlyBudgetSummary(MONTH);
    assert.equal(spending.excluded, 160, 'work travel net of its reimbursement, and the tax bill');
    assert.equal(spending.in_budgeted_categories, 120);
    assert.deepEqual(uncategorized, { spent: 20, count: 2 });
  });

  it('leaves a pending purchase out of the card but lists it', async () => {
    const summary = await getMonthlyBudgetSummary(MONTH);
    assert.equal(summary.categories.find(c => c.id === cat.Food).spent, 70);
    const { transactions } = await getCategoryDetail(cat.Food, MONTH);
    assert.deepEqual(transactions.filter(t => t.pending).map(t => Number(t.amount)), [500]);
  });

  it('splits an MCP transaction search the same way', async () => {
    const range = { date_from: `${MONTH}-01`, date_to: `${MONTH}-31`, summary_mode: true };
    const result = await getTransactions(range);
    // Unlike the reports, a search includes the $500 pending row.
    assert.deepEqual(
      [result.total_income, result.total_spending, result.total_transfers, result.net],
      [EXPECTED.income, EXPECTED.spending + 500, EXPECTED.savings, EXPECTED.net - 500]);
    const shopping = result.summary.find(r => r.category === 'Test Basis Shopping');
    assert.deepEqual([shopping.total_spending, shopping.total_income], [50, 0]);

    const withTransfers = await getTransactions({ ...range, include_transfers: true });
    assert.equal(withTransfers.total_transfers, 1300);
    assert.equal(withTransfers.total_spending, result.total_spending);
  });
});

describe('hot spots net refunds (#172)', () => {
  afterEach(async () => {
    await pool.query('DELETE FROM anomalies WHERE category_id = $1', [cat.Spike]);
    await pool.query("DELETE FROM transactions WHERE plaid_transaction_id LIKE 'report-basis-spike-%'");
  });

  const spikes = async () => (await pool.query(
    'SELECT anomaly_type, acknowledged, pct_of_3mo::float8 AS pct_of_3mo, pct_of_12mo::float8 AS pct_of_12mo FROM anomalies WHERE category_id = $1', [cat.Spike])).rows;

  async function spikingMonth() {
    for (const month of ['03', '04', '05']) await insert(`spike-${month}`, 100, `2037-${month}-10`, cat.Spike);
    await insert('spike-now', 900, `${SPIKE}-05`, cat.Spike);
    await detectAnomalies(SPIKE);
  }

  it('clears a hot spot once the purchase is returned', async () => {
    await spikingMonth();
    assert.equal((await spikes()).length, 2);
    await insert('spike-return', -850, `${SPIKE}-20`, cat.Spike);
    await detectAnomalies(SPIKE);
    assert.deepEqual(await spikes(), []);
  });

  it('keeps one a parent already acknowledged', async () => {
    await spikingMonth();
    await pool.query('UPDATE anomalies SET acknowledged = true WHERE category_id = $1', [cat.Spike]);
    await insert('spike-return', -850, `${SPIKE}-20`, cat.Spike);
    await detectAnomalies(SPIKE);
    assert.equal((await spikes()).length, 2);
  });

  it('leaves a spike that an overlapping run saved', async () => {
    await spikingMonth();
    await pool.query("UPDATE anomalies SET detected_at = now() + interval '1 minute' WHERE category_id = $1", [cat.Spike]);
    await insert('spike-return', -850, `${SPIKE}-20`, cat.Spike);
    await detectAnomalies(SPIKE);
    assert.equal((await spikes()).length, 2);
  });

  it('survives an average that refunds bring close to zero', async () => {
    // $40 a month recently, but a large earlier refund leaves the year at 10 cents.
    for (const month of ['03', '04', '05']) await insert(`spike-${month}`, 40, `2037-${month}-10`, cat.Spike);
    await insert('spike-refund', -119.9, '2037-01-10', cat.Spike);
    await insert('spike-now', 900, `${SPIKE}-05`, cat.Spike);
    await detectAnomalies(SPIKE);
    const [spike] = await spikes();
    assert.equal(spike.anomaly_type, 'spending_spike_3mo');
    assert.equal(spike.pct_of_3mo, 2250);
    assert.equal(spike.pct_of_12mo, 9999.9);
  });
});
