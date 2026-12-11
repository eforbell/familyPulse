'use strict';

const { pool } = require('./db');
const { householdToday } = require('./reports');
const { addMonths } = require('./balance-history');
const { round2, getCategorySpending } = require('./report-basis');
const { reportMonths } = require('./statement');

/**
 * Budgeted and actual spending per category and month, counted the way the
 * Budget page counts them. Only categories with a budget in one of the months.
 *
 * Budgets change, so each month uses the one recorded while it was current.
 * A month with none on record is `assumed`: it shows a budget filled in later.
 *
 * @param {object} range  result of parseMonths()
 */
async function getBudgetVsActual(range, { today = householdToday() } = {}) {
  const months = await reportMonths(range, today);
  if (!months.length) return { ...range, months, rows: [], total: null };

  const periods = months.map(m => m.period);
  const { rows: categories } = await pool.query(`
    SELECT c.id, c.name, COALESCE(c.budget_amount, 0) AS budget_now,
           COALESCE((
             SELECT jsonb_object_agg(s.period, jsonb_build_object('budgeted', s.budgeted, 'source', s.budget_source))
             FROM budget_snapshots s WHERE s.category_id = c.id AND s.period = ANY($1)
           ), '{}'::jsonb) AS snapshots
    FROM categories c
    WHERE c.is_transfer_class = false AND c.is_income = false
      AND c.exclude_from_spending = false AND c.name != 'Uncategorized'
    ORDER BY c.name
  `, [periods]);
  const spending = await getCategorySpending(`${periods[0]}-01`, addMonths(`${periods.at(-1)}-01`, 1));

  const compare = (budgeted, actual) => ({
    budgeted: round2(budgeted),
    actual: round2(actual),
    difference: round2(budgeted - actual),
    over: budgeted > 0 && round2(actual) > round2(budgeted)
  });
  // A month in progress has a whole month's budget but not its spending, so
  // totals wait until it's finished. Null when no month is.
  const totalOf = cells => {
    const finished = cells.filter((_, i) => !months[i].partial);
    const sum = field => finished.reduce((total, cell) => total + cell[field], 0);
    return finished.length ? { ...compare(sum('budgeted'), sum('actual')), months_over: finished.filter(c => c.over).length } : null;
  };

  const rows = categories.map(category => {
    const cells = months.map(({ period, partial }) => {
      const snapshot = partial ? null : category.snapshots[period];
      return {
        ...compare(
          parseFloat(snapshot ? snapshot.budgeted : category.budget_now),
          spending.inMonth(category.id, period)
        ),
        assumed: !partial && snapshot?.source !== 'recorded'
      };
    });
    return { key: String(category.id), label: category.name, months: cells, total: totalOf(cells) };
  }).filter(row => row.months.some(cell => cell.budgeted > 0));

  const totals = months.map((_, i) => ({
    ...compare(
      rows.reduce((sum, row) => sum + row.months[i].budgeted, 0),
      rows.reduce((sum, row) => sum + row.months[i].actual, 0)
    ),
    assumed: rows.some(row => row.months[i].assumed)
  }));

  return {
    from: periods[0],
    to: periods.at(-1),
    months,
    rows,
    total: rows.length ? { months: totals, total: totalOf(totals) } : null
  };
}

/** One row per category and month, ready for a pivot table. */
function budgetVsActualTable({ months, rows }) {
  return [
    ['Month', 'Category', 'Budgeted', 'Actual', 'Difference', 'Over budget', 'Budget source', 'Month finished'],
    ...months.flatMap(({ period, partial }, i) => rows.map(({ label, months: cells }) => [
      period,
      label,
      cells[i].budgeted.toFixed(2),
      cells[i].actual.toFixed(2),
      cells[i].difference.toFixed(2),
      cells[i].over ? 'Yes' : 'No',
      cells[i].assumed ? 'Assumed' : 'Recorded',
      partial ? 'No' : 'Yes'
    ]))
  ];
}

module.exports = { getBudgetVsActual, budgetVsActualTable };
