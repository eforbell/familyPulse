'use strict';

// Keeps one balance per account and one forecast per day, for later comparison.
// Only a sync records history: it is the only time the figures are known to be
// fresh. Each row is filed under the household day its data was read, however
// long the sync took to finish.

const { pool } = require('./db');
const { householdToday } = require('./reports');

/**
 * Record the balances a bank just reported. A later fetch the same day replaces
 * an earlier one, even if their syncs finish in the other order.
 *
 * Takes Plaid's account objects rather than reading the accounts table, where a
 * card's current_balance is overwritten with its last statement balance.
 *
 * @returns {number} accounts recorded
 */
async function recordBalances(plaidAccounts, fetchedAt) {
  const reported = plaidAccounts.filter(a => a.balances.current != null || a.balances.available != null);
  if (!reported.length) return 0;

  const { rowCount } = await pool.query(`
    INSERT INTO account_balance_history (account_id, balance_date, current_balance, available_balance, fetched_at)
    SELECT a.id, $1, b.current_balance, b.available_balance, $2
    FROM unnest($3::text[], $4::numeric[], $5::numeric[])
      AS b(plaid_account_id, current_balance, available_balance)
    JOIN accounts a ON a.plaid_account_id = b.plaid_account_id
    ON CONFLICT (account_id, balance_date) DO UPDATE SET
      current_balance = EXCLUDED.current_balance,
      available_balance = EXCLUDED.available_balance,
      fetched_at = EXCLUDED.fetched_at
    WHERE EXCLUDED.fetched_at >= account_balance_history.fetched_at
  `, [
    householdToday(fetchedAt),
    fetchedAt,
    reported.map(a => a.account_id),
    reported.map(a => a.balances.current ?? null),
    reported.map(a => a.balances.available ?? null)
  ]);
  return rowCount;
}

/**
 * Keep the day's first forecast. The one exception: if a bank was failing at the
 * time, the first complete forecast later that day replaces it.
 *
 * @param {object} forecast  result of computeAndCacheForecast()
 * @returns {boolean} whether this forecast was kept
 */
async function recordForecast({ projections, meta }) {
  const { rowCount } = await pool.query(`
    INSERT INTO forecast_history
      (forecast_date, starting_balance, balance_basis, horizon_days, is_complete, daily_projections, computed_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (forecast_date) DO UPDATE SET
      starting_balance = EXCLUDED.starting_balance,
      balance_basis = EXCLUDED.balance_basis,
      horizon_days = EXCLUDED.horizon_days,
      is_complete = EXCLUDED.is_complete,
      daily_projections = EXCLUDED.daily_projections,
      computed_at = EXCLUDED.computed_at
    WHERE EXCLUDED.is_complete AND NOT forecast_history.is_complete
  `, [
    householdToday(new Date(meta.computed_at)),
    meta.starting_balance,
    meta.balance_basis,
    meta.horizon_days,
    meta.is_complete,
    JSON.stringify(projections),
    meta.computed_at
  ]);
  return rowCount > 0;
}

module.exports = { recordBalances, recordForecast };
