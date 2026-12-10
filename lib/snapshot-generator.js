'use strict';

const { pool } = require('./db');
const { householdToday } = require('./reports');

/**
 * Generate a budget snapshot for a single period (YYYY-MM).
 *
 * Snapshots are the history of each month's budget; reports compute spending
 * live. A month's budget is recorded only while that month is current in the
 * household's timezone: nightly, and whenever trends are viewed. Any other month
 * keeps the budget it already has, and one with none gets today's, marked assumed.
 */
async function generateSnapshot(period, { today = householdToday() } = {}) {
  const recordBudget = period === today.slice(0, 7);
  const startDate = `${period}-01`;
  const [year, month] = period.split('-').map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;

  const { rowCount } = await pool.query(`
    INSERT INTO budget_snapshots (category_id, period, budgeted, actual_spent, budget_source, updated_at)
    SELECT
      c.id,
      $1,
      COALESCE(c.budget_amount, 0),
      COALESCE(ABS(SUM(ta.amount) FILTER (
        WHERE ta.amount > 0
          AND t.is_transfer = false
          AND t.is_hidden = false
          AND t.date >= $2::date AND t.date < $3::date
      )), 0),
      CASE WHEN $4::boolean THEN 'recorded' ELSE 'assumed' END,
      now()
    FROM categories c
    LEFT JOIN transaction_allocations ta ON ta.category_id = c.id
    LEFT JOIN transactions t ON t.id = ta.transaction_id
    WHERE c.is_transfer_class = false AND c.is_income = false
      AND c.name != 'Uncategorized'
    GROUP BY c.id
    ON CONFLICT (category_id, period)
    DO UPDATE SET
      budgeted = CASE WHEN $4::boolean THEN EXCLUDED.budgeted ELSE budget_snapshots.budgeted END,
      budget_source = CASE WHEN $4::boolean THEN EXCLUDED.budget_source ELSE budget_snapshots.budget_source END,
      actual_spent = EXCLUDED.actual_spent,
      updated_at = now()
  `, [period, startDate, nextMonth, recordBudget]);

  return { period, rows_upserted: rowCount };
}

/**
 * Backfill snapshots from earliest transaction through last complete month.
 */
async function backfillSnapshots({ today = householdToday() } = {}) {
  const { rows: [earliest] } = await pool.query(
    `SELECT to_char(MIN(date), 'YYYY-MM') AS period FROM transactions WHERE is_transfer = false AND is_hidden = false`
  );

  if (!earliest || !earliest.period) {
    return { periods: 0, message: 'No transactions found' };
  }

  const currentPeriod = today.slice(0, 7);
  const results = [];
  let [y, m] = earliest.period.split('-').map(Number);
  let period = earliest.period;

  while (period < currentPeriod) {
    results.push(await generateSnapshot(period, { today }));
    m++;
    if (m > 12) { m = 1; y++; }
    period = `${y}-${String(m).padStart(2, '0')}`;
  }

  return { periods: results.length, results };
}

module.exports = { generateSnapshot, backfillSnapshots };
