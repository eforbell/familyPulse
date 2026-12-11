'use strict';

// Keeps one balance per account and one forecast per day, for later comparison.
// Days are household calendar days. Only a sync records history: it is the only
// time the figures are known to be fresh.

const { pool } = require('./db');
const { householdToday } = require('./reports');

/**
 * Record today's balances for accounts a bank just reported. A later sync the
 * same day replaces the earlier figures.
 *
 * Takes Plaid's account objects rather than reading the accounts table, where a
 * card's current_balance is overwritten with its last statement balance.
 *
 * @returns {number} accounts recorded
 */
async function recordBalances(plaidAccounts, { today = householdToday() } = {}) {
  const reported = plaidAccounts.filter(a => a.balances.current != null || a.balances.available != null);
  if (!reported.length) return 0;

  const { rowCount } = await pool.query(`
    INSERT INTO account_balance_history (account_id, balance_date, current_balance, available_balance)
    SELECT a.id, $1, b.current_balance, b.available_balance
    FROM unnest($2::text[], $3::numeric[], $4::numeric[])
      AS b(plaid_account_id, current_balance, available_balance)
    JOIN accounts a ON a.plaid_account_id = b.plaid_account_id
    ON CONFLICT (account_id, balance_date) DO UPDATE SET
      current_balance = EXCLUDED.current_balance,
      available_balance = EXCLUDED.available_balance,
      recorded_at = now()
  `, [
    today,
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
async function recordForecast({ projections, meta }, { today = householdToday() } = {}) {
  const { rowCount } = await pool.query(`
    INSERT INTO forecast_history
      (forecast_date, starting_balance, balance_basis, horizon_days, daily_projections, is_complete)
    SELECT $1, $2, $3, $4, $5, NOT EXISTS (
      -- The account types the forecast reads: deposit balances and loan payments.
      SELECT 1 FROM accounts a
      JOIN items i ON i.id = a.item_id
      WHERE i.status IN ('needs_reauth', 'sync_error')
        AND a.sync_status = 'active'
        AND a.type IN ('depository', 'loan')
    )
    ON CONFLICT (forecast_date) DO UPDATE SET
      starting_balance = EXCLUDED.starting_balance,
      balance_basis = EXCLUDED.balance_basis,
      horizon_days = EXCLUDED.horizon_days,
      daily_projections = EXCLUDED.daily_projections,
      is_complete = EXCLUDED.is_complete,
      recorded_at = now()
    WHERE EXCLUDED.is_complete AND NOT forecast_history.is_complete
  `, [today, meta.starting_balance, meta.balance_basis, meta.horizon_days, JSON.stringify(projections)]);
  return rowCount > 0;
}

module.exports = { recordBalances, recordForecast };
