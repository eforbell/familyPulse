'use strict';

const { pool } = require('./db');

// One definition of income and spending for every report.
//
// Amounts follow Plaid: positive is money out, negative is money in. The unit is
// the category allocation, and a report counts an allocation when its transaction
// is posted, visible and not a transfer. The SQL below expects the aliases
// `ta` (transaction_allocations), `t` (transactions) and `c` (categories, LEFT JOIN).

const ELIGIBLE = 't.is_transfer = false AND t.is_hidden = false AND t.pending = false';

// - transfer: savings and other transfer-class money. Neither income nor spending.
// - income:   take-home pay and other income. Deductions are the positive lines of a
//             deposit that also has an income line, whatever their category. They
//             count as negative income, so a paystub breakdown totals the net deposit.
// - spending: everything else, so a refund reduces what its category spent.
// Uncategorized money has no category to go by, so direction decides: income is
// money in on a deposit. An uncategorized purchase inside an exchange is spending.
const FLOW_CLASS = `
  CASE
    WHEN t.is_transfer OR c.is_transfer_class THEN 'transfer'
    WHEN c.is_income THEN 'income'
    WHEN t.amount < 0 AND ta.amount < 0 AND (c.id IS NULL OR c.name = 'Uncategorized') THEN 'income'
    WHEN t.amount < 0 AND ta.amount > 0 AND EXISTS (
      SELECT 1 FROM transaction_allocations pay_line
      JOIN categories pay_category ON pay_category.id = pay_line.category_id
      WHERE pay_line.transaction_id = t.id AND pay_category.is_income
    ) THEN 'income'
    ELSE 'spending'
  END`;

function round2(n) {
  // `|| 0` turns -0 into 0.
  return Math.round(n * 100) / 100 || 0;
}

const FLOW_FIELDS = ['income', 'spending', 'savings_transfers', 'net', 'excluded_spending'];

/**
 * Income, spending, savings & transfers and net per month for [start, end).
 * net = income - spending - savings_transfers, and equals the bank movement.
 * excluded_spending is the part of spending in categories the household keeps
 * out of spending reports.
 */
async function getMonthlyFlow(start, end) {
  const { rows } = await pool.query(`
    SELECT period,
           COALESCE(-SUM(amount) FILTER (WHERE flow = 'income'), 0)::numeric AS income,
           COALESCE(SUM(amount) FILTER (WHERE flow = 'spending'), 0)::numeric AS spending,
           COALESCE(SUM(amount) FILTER (WHERE flow = 'transfer'), 0)::numeric AS savings_transfers,
           COALESCE(-SUM(amount), 0)::numeric AS net,
           COALESCE(SUM(amount) FILTER (WHERE flow = 'spending' AND excluded), 0)::numeric AS excluded_spending
    FROM (
      SELECT to_char(t.date, 'YYYY-MM') AS period, ta.amount, ${FLOW_CLASS} AS flow,
             COALESCE(c.exclude_from_spending, false) AS excluded
      FROM transactions t
      JOIN transaction_allocations ta ON ta.transaction_id = t.id
      LEFT JOIN categories c ON c.id = ta.category_id
      WHERE ${ELIGIBLE} AND t.date >= $1::date AND t.date < $2::date
    ) allocations
    GROUP BY period
  `, [start, end]);

  const months = new Map(rows.map(r => [r.period, r]));
  const total = field => rows.reduce((sum, r) => sum + parseFloat(r[field]), 0);
  return {
    inMonth: period => Object.fromEntries(
      FLOW_FIELDS.map(field => [field, round2(parseFloat(months.get(period)?.[field] || 0))])
    ),
    // Over the number of months in the range, so a month with no activity counts as zero.
    average: (field, monthCount) => round2(total(field) / monthCount)
  };
}

/**
 * Net spending per category and month for [start, end). A category is negative
 * in a month when its refunds outweigh its purchases.
 */
async function getCategorySpending(start, end) {
  const { rows } = await pool.query(`
    SELECT ta.category_id, to_char(t.date, 'YYYY-MM') AS period,
           SUM(ta.amount)::numeric AS spent, bool_or(ta.amount > 0) AS has_purchase
    FROM transactions t
    JOIN transaction_allocations ta ON ta.transaction_id = t.id
    WHERE ta.category_id IS NOT NULL
      AND ${ELIGIBLE} AND t.date >= $1::date AND t.date < $2::date
    GROUP BY ta.category_id, to_char(t.date, 'YYYY-MM')
  `, [start, end]);

  const spent = new Map(rows.map(r => [`${r.category_id}:${r.period}`, round2(parseFloat(r.spent))]));
  const totals = new Map();
  for (const r of rows) {
    const total = totals.get(r.category_id) || { spent: 0, months: 0 };
    total.spent += parseFloat(r.spent);
    if (r.has_purchase) total.months += 1;
    totals.set(r.category_id, total);
  }

  return {
    inMonth: (categoryId, period) => spent.get(`${categoryId}:${period}`) || 0,
    // Average over the months that had a purchase, so an occasional category
    // isn't diluted and a refund-only month doesn't count as a month of spending.
    average: categoryId => {
      const total = totals.get(categoryId);
      return total ? total.spent / (total.months || 1) : 0;
    }
  };
}

module.exports = { ELIGIBLE, FLOW_CLASS, round2, getMonthlyFlow, getCategorySpending };
