'use strict';

const { pool } = require('./db');
const { getRecurringSummary } = require('./recurring-detector');
const { householdToday } = require('./reports');
const { ELIGIBLE, FLOW_CLASS, round2, getMonthlyFlow, getCategorySpending } = require('./report-basis');

/**
 * Get full budget summary for a given period (YYYY-MM).
 * Returns category cards, income, spending totals, net cash flow, uncategorized.
 */
async function getMonthlyBudgetSummary(period) {
  if (!period) {
    const now = new Date();
    period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  const startDate = `${period}-01`;
  const [year, month] = period.split('-').map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;

  // Prior month for comparison
  const priorMonth = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
  const priorStart = `${priorMonth}-01`;

  // ── Category spending: this period, and a rolling average of
  //    up to 3 complete months before it ─────────────────────
  const { rows: categoryRows } = await pool.query(`
    SELECT id, name, icon, color, budget_amount
    FROM categories
    WHERE is_transfer_class = false AND is_income = false
      AND exclude_from_spending = false
      AND name != 'Uncategorized'
    ORDER BY name
  `);
  const current = await getCategorySpending(startDate, nextMonth);
  const recent = await getCategorySpending(getMonthsAgo(period, 3), startDate);

  // ── Build category cards ──────────────────────────────────
  const cards = categoryRows.map(c => {
    const budgeted = parseFloat(c.budget_amount) || 0;
    const spent = current.inMonth(c.id, period);
    const remaining = round2(budgeted - spent);
    const pctUsed = budgeted > 0 ? (spent / budgeted) * 100 : 0;
    const status = pctUsed >= 100 ? 'red' : pctUsed >= 70 ? 'yellow' : 'green';

    return {
      id: c.id,
      name: c.name,
      icon: c.icon,
      color: c.color,
      budgeted,
      spent,
      remaining,
      pct_used: Math.round(pctUsed) || 0,
      status,
      avg_3mo: round2(recent.average(c.id))
    };
  });

  // Sort: over-budget first (red, then yellow, then green), then by name
  const statusOrder = { red: 0, yellow: 1, green: 2 };
  cards.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.name.localeCompare(b.name));

  // ── Spending totals ───────────────────────────────────────
  const totalBudgeted = cards.reduce((sum, c) => sum + c.budgeted, 0);

  // ── Uncategorized ─────────────────────────────────────────
  const { rows: [uncatRow] } = await pool.query(`
    SELECT
      COALESCE(SUM(ta.amount), 0)::numeric AS spent,
      COUNT(DISTINCT t.id)::int AS count
    FROM transactions t
    JOIN transaction_allocations ta ON ta.transaction_id = t.id
    LEFT JOIN categories c ON c.id = ta.category_id
    WHERE (ta.category_id IS NULL OR c.name = 'Uncategorized')
      AND (${FLOW_CLASS}) = 'spending'
      AND ${ELIGIBLE}
      AND t.date >= $1::date AND t.date < $2::date
  `, [startDate, nextMonth]);

  const flow = await getMonthlyFlow(priorStart, nextMonth);
  const totals = flow.inMonth(period);
  const priorTotals = flow.inMonth(priorMonth);
  let recurringSummary = {
    committed_monthly_total: 0,
    recurring_income_monthly_total: 0,
    active_count: 0,
    price_increase_count: 0,
    stale_count: 0
  };

  try {
    recurringSummary = await getRecurringSummary();
  } catch {
    // Recurring tables may not exist until migration 014 is applied.
  }

  return {
    period,
    categories: cards,
    income: {
      current: totals.income,
      prior: priorTotals.income
    },
    // Budgets leave out categories excluded from spending reports, so over/under
    // checks must use in_budgeted_categories rather than actual.
    spending: {
      actual: totals.spending,
      budgeted: round2(totalBudgeted),
      excluded: totals.excluded_spending,
      in_budgeted_categories: round2(totals.spending - totals.excluded_spending)
    },
    savings_transfers: {
      current: totals.savings_transfers,
      prior: priorTotals.savings_transfers
    },
    net_cash_flow: {
      current: totals.net,
      prior: priorTotals.net
    },
    committed_total: recurringSummary.committed_monthly_total,
    discretionary_total: Math.round((totalBudgeted - recurringSummary.committed_monthly_total) * 100) / 100,
    recurring_income_total: recurringSummary.recurring_income_monthly_total,
    recurring_count: recurringSummary.active_count,
    uncategorized: {
      spent: parseFloat(uncatRow.spent),
      count: uncatRow.count
    }
  };
}

/**
 * Get transactions for a specific category in a period, refunds included.
 * Pending rows are listed but aren't part of the card's total until they post.
 */
async function getCategoryDetail(categoryId, period) {
  if (!period) {
    const now = new Date();
    period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  const startDate = `${period}-01`;
  const [year, month] = period.split('-').map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;

  const { rows: category } = await pool.query(
    'SELECT id, name, icon, color, budget_amount, exclude_from_baseline FROM categories WHERE id = $1',
    [categoryId]
  );

  if (category.length === 0) return null;

  const { rows: transactions } = await pool.query(`
    SELECT t.id, t.merchant_name, t.name, ta.amount, t.amount AS transaction_amount, t.date, t.pending,
           a.name AS account_name, a.mask AS account_mask
    FROM transactions t
    JOIN transaction_allocations ta ON ta.transaction_id = t.id
    JOIN accounts a ON t.account_id = a.id
    WHERE ta.category_id = $1
      AND t.is_transfer = false
      AND t.is_hidden = false
      AND t.date >= $2::date AND t.date < $3::date
    ORDER BY t.date DESC
  `, [categoryId, startDate, nextMonth]);

  let recurringForecast = {
    recurring_count: 0,
    recurring_monthly_total: 0
  };

  try {
    const { rows: [recurringRow] } = await pool.query(`
      SELECT
        COUNT(DISTINCT re.id)::int AS recurring_count,
        COALESCE(SUM(
          CASE re.frequency
            WHEN 'weekly' THEN category_allocation.amount * 52.0 / 12.0
            WHEN 'biweekly' THEN category_allocation.amount * 26.0 / 12.0
            WHEN 'semimonthly' THEN category_allocation.amount * 2.0
            WHEN 'monthly' THEN category_allocation.amount
            WHEN 'quarterly' THEN category_allocation.amount / 3.0
            WHEN 'annual' THEN category_allocation.amount / 12.0
            ELSE 0
          END
        ), 0)::numeric AS recurring_monthly_total
      FROM recurring_expenses re
      JOIN LATERAL (
        SELECT ABS(SUM(ta.amount))::numeric AS amount
        FROM transaction_allocations ta
        WHERE ta.transaction_id = (
          SELECT reh.transaction_id
          FROM recurring_expense_history reh
          WHERE reh.recurring_expense_id = re.id
            AND reh.transaction_id IS NOT NULL
          ORDER BY reh.transaction_date DESC, reh.id DESC
          LIMIT 1
        )
          AND ta.category_id = $1
        HAVING COUNT(*) > 0
      ) category_allocation ON true
      WHERE re.cashflow_type = 'expense'
        AND re.status = 'active'
    `, [categoryId]);

    recurringForecast = {
      recurring_count: recurringRow?.recurring_count || 0,
      recurring_monthly_total: Math.round((parseFloat(recurringRow?.recurring_monthly_total) || 0) * 100) / 100
    };
  } catch {
    // Recurring tables may not exist yet in early environments.
  }

  const categoryData = category[0];
  const includeInDiscretionaryBaseline = !categoryData.exclude_from_baseline;
  const recurringCount = recurringForecast.recurring_count;
  const recurringMonthlyTotal = recurringForecast.recurring_monthly_total;
  let forecastExplanation = includeInDiscretionaryBaseline
    ? 'This category stays in the forecast discretionary baseline, which means Pulse uses its past non-recurring spending to estimate future day-to-day spending.'
    : 'This category is excluded from the forecast discretionary baseline, so Pulse does not use its past spending here to estimate future day-to-day spending.';

  if (recurringCount > 0) {
    forecastExplanation += ` ${recurringCount} recurring item${recurringCount === 1 ? '' : 's'} tied to this category are forecast separately.`;
  } else {
    forecastExplanation += ' Recurring bills are forecast separately when Pulse detects a repeating merchant pattern.';
  }

  return {
    ...categoryData,
    period,
    transactions,
    forecast: {
      include_in_discretionary_baseline: includeInDiscretionaryBaseline,
      recurring_count: recurringCount,
      recurring_monthly_total: recurringMonthlyTotal,
      explanation: forecastExplanation
    }
  };
}

/**
 * Get the YYYY-MM string for N months before a given period.
 */
function getMonthsAgo(period, n) {
  const [year, month] = period.split('-').map(Number);
  const d = new Date(year, month - 1 - n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * Get multi-month trend data for charts.
 * Returns per-month income, spending, net cash flow, and category breakdown.
 */
async function getBudgetTrends(months = 6, { today = householdToday() } = {}) {
  months = Math.max(1, Math.min(months, 24));

  const currentPeriod = today.slice(0, 7);

  // Build period list (oldest first)
  const periods = [];
  for (let i = months - 1; i >= 0; i--) {
    periods.push(getMonthsAgo(currentPeriod, i).slice(0, 7));
  }

  // Keep this month's recorded budget up to date (budget history only: nothing
  // below reads snapshots, so past months always reflect current categorization)
  const { generateSnapshot } = require('./snapshot-generator');
  await generateSnapshot(currentPeriod, { today });

  // Date range for the queries below
  const rangeStart = `${periods[0]}-01`;
  const lastPeriod = periods[periods.length - 1];
  const [ly, lm] = lastPeriod.split('-').map(Number);
  const rangeEnd = lm === 12 ? `${ly + 1}-01-01` : `${ly}-${String(lm + 1).padStart(2, '0')}-01`;

  // ── Category spending per month ─────────────────────────
  const { rows: categories } = await pool.query(`
    SELECT id, name, color, icon
    FROM categories
    WHERE is_transfer_class = false AND is_income = false
      AND exclude_from_spending = false
      AND name != 'Uncategorized'
    ORDER BY name
  `);
  const categorySpending = await getCategorySpending(rangeStart, rangeEnd);
  const flow = await getMonthlyFlow(rangeStart, rangeEnd);

  // ── Assemble per-month results ──────────────────────────
  const monthly = periods.map(period => {
    const cats = categories.map(c => ({
      id: c.id,
      name: c.name,
      color: c.color,
      icon: c.icon,
      spent: categorySpending.inMonth(c.id, period)
    }));

    const totals = flow.inMonth(period);

    return {
      period,
      income: totals.income,
      spending: totals.spending,
      savings_transfers: totals.savings_transfers,
      net_cash_flow: totals.net,
      categories: cats
    };
  });

  return { periods, monthly };
}

module.exports = { getMonthlyBudgetSummary, getCategoryDetail, getMonthsAgo, getBudgetTrends };
