-- 031-budget-snapshot-source.sql — say which past budgets can be trusted.
--
-- budget_snapshots.budgeted is the only record of what a month's budget was.
-- Until now a backfill rewrote it for every past month with today's budget, so
-- no existing row can be relied on.
--   recorded: captured while the month was current, or as it closed
--   assumed:  filled in later with the budget in force at that time

ALTER TABLE budget_snapshots
ADD COLUMN IF NOT EXISTS budget_source TEXT NOT NULL DEFAULT 'assumed'
  CHECK (budget_source IN ('recorded', 'assumed'));
