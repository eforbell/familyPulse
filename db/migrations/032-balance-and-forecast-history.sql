-- 032-balance-and-forecast-history.sql — keep what can't be worked out later.
--
-- The Accounts chart rebuilds deposit and credit balances from transactions.
-- Loan, investment and available balances can't be rebuilt, and a past forecast
-- is gone as soon as the next one replaces it.

-- The bank's latest figures for each day. A day the account didn't sync has no
-- row: a gap, never a repeat of the day before.
CREATE TABLE IF NOT EXISTS account_balance_history (
  account_id        INT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  balance_date      DATE NOT NULL,
  current_balance   NUMERIC(12,2),
  available_balance NUMERIC(12,2),
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, balance_date),
  CHECK (current_balance IS NOT NULL OR available_balance IS NOT NULL)
);

-- The first forecast a sync produced each day, for comparing with what happened.
-- is_complete is false when a linked bank the forecast depends on was failing,
-- so its money is missing from starting_balance.
CREATE TABLE IF NOT EXISTS forecast_history (
  forecast_date     DATE PRIMARY KEY,
  starting_balance  NUMERIC(12,2) NOT NULL,
  balance_basis     TEXT NOT NULL,
  horizon_days      INT NOT NULL,
  is_complete       BOOLEAN NOT NULL,
  daily_projections JSONB NOT NULL,
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
