# Feature 26 Implementation Plan: Reports You Can Trust, Slice and Take With You

Drafted 2026-12-10 against `main` at 94f3a15. Approved 2026-12-10. Slice 1 is the PR that adds this file.

## Goal

Answer ordinary household questions without AI or SQL, and let a parent take any
answer into a spreadsheet:

- How much did we spend at one store this year, and how does that compare with last year?
- What did each category cost, month by month, with an average and a total?
- Did we keep to budget over the last six months?
- What do I hand the tax preparer in January?

## What exists today

| Area | Today | Gap |
|---|---|---|
| Cash flow | Sankey with six fixed ranges, desktop only | No custom dates, no phone version |
| Income vs spending | 16-month chart | No table, no drill-through |
| Categories | One-month doughnut, top-5 trend line | No full month-by-month table, no year-over-year |
| Merchants | Only inside the forecast's discretionary breakdown | No merchant report |
| Budget | Current month cards; `budget_snapshots.budgeted` is stored but never read | No budget vs actual history |
| Balances | Rebuilt from transactions, up to one year, deposit and credit accounts | No recorded history; loans and investments excluded |
| Forecast | `cash_flow_snapshots` is emptied on every refresh | Forecast accuracy can't be measured |
| Transactions page | Filters by one account, one category, dates, amount, text | Filtered results can't be exported |
| Export | Settings: every transaction, 56 columns, splits as JSON | Complete, but not usable in a pivot table |
| Tax | Nothing | No tax categories or year-end summary |

## What comparable tools offer

Checked 2026-12-10 from each vendor's help pages.

| Capability | Simplifi | YNAB | Actual | Copilot | Rocket Money | Pulse |
|---|---|---|---|---|---|---|
| Group spending by payee | Yes | Income only | Yes | n/c | n/c | No |
| Click a number to see its transactions | Yes | Yes | n/c | n/c | n/c | Sankey only |
| Compare with prior period or year | Yes (early access) | n/c | Yes | n/c | n/c | Pace chart only |
| Export a report as CSV | Yes | Yes | n/c | n/c | n/c | No |
| Export filtered transactions | n/c | Selected ones | n/c | Yes | Yes | No |
| Tax report | Yes | No | n/c | n/c | n/c | No |

"n/c" means the pages read don't cover it, not that the product lacks it.
Monarch's reports article refused automated access. A search summary of it describes
grouping by category, group or merchant, drill-through, saved reports, and CSV export of
the transactions behind a report.

Sources: [Simplifi reports](https://support.simplifi.quicken.com/en/articles/4592676-using-reports-in-quicken-simplifi),
[Simplifi tax reports](https://info.quicken.com/sim/running-tax-reports),
[YNAB export](https://support.ynab.com/en_us/how-to-export-reflection-data-Bykou09.md),
[YNAB Income v Expense](https://support.ynab.com/en_us/income-v-expense-Byu1BYWRq.md),
[YNAB tax season](https://support.ynab.com/en_us/tax-season-with-ynab-rkGAspIrT.md),
[Actual custom reports](https://actualbudget.org/docs/reports/custom-reports),
[Actual reports](https://actualbudget.org/docs/reports/),
[Copilot export](https://help.copilot.money/en/articles/5944414-exporting-your-transaction-data),
[Rocket Money export](https://help.rocketmoney.com/en/articles/10296106-exporting-transactions),
[Monarch reports](https://help.monarch.com/hc/en-us/articles/21846787088916-Using-Reports).

## Defects to fix first

Exporting numbers that disagree would make the disagreement more visible. All three were
reproduced on a disposable Postgres 16 database with synthetic data.

1. **Past months go stale (bugBase #171, slice 1).** `getBudgetTrends` reads category totals from `budget_snapshots`
   and refreshes only the current month and months with no snapshot. Moving a $100 purchase
   from Groceries to Dining Out in a past month left the doughnut at Groceries $100, while the
   Budget page and Sankey showed Dining Out $100. Category Trends reads the same data.
2. **Refunds are handled two ways (bugBase #172, slice 2).** For a $200 purchase and a $150 return, the doughnut and
   Budget page show $200 spent, and Income vs Spending adds the $150 to income. The Sankey
   shows $50 spent. Net cash flow agrees everywhere; income and spending don't.
3. **Budget history can be overwritten (bugBase #173, slice 1).** `backfillSnapshots` rewrites each past month's
   `budgeted` with today's budget. A first-time snapshot of an old month does the same.

## Rules for every report

Put these in one module, `lib/report-basis.js`, and use it everywhere.

- **Eligible rows:** not a transfer, not hidden, not pending.
- **Unit:** the category allocation, never `transactions.category_id`.
- **Take-home income:** income-category allocations plus the deduction lines of the same deposit,
  sign-flipped. This equals the net deposit, so a paystub breakdown doesn't inflate it. A tax bill
  paid from checking is spending, even in a payroll deduction category.
- **Spending:** all other non-transfer allocations, net of refunds. A category can be negative
  for a month when a refund lands later; show it as a credit, never as zero.
- **Uncategorized:** classify by sign: money in is income, money out is spending. Always show
  it as its own row.
- **Transfer-class categories on an unflagged row:** show as "Savings & transfers", outside spending.
- **`exclude_from_spending`:** left out of category reports by default, with the excluded total shown.
- **Invariant, tested:** income − spending − savings & transfers = net bank movement, to the cent.
- **Dates:** household timezone through `householdToday()`. `from` and `to` are inclusive.

## Slices

One PR each, in this order. File counts are estimates.

### 1. Past months stay current (about 5 files)
- `getBudgetTrends` computes every month's category totals live, in one grouped query.
- Snapshots keep only budget history. A month's budget is recorded nightly while that month is
  current in the household's timezone. Nothing changes it afterwards.
- Migration 031 adds `budget_snapshots.budget_source` (`recorded` or `assumed`). Existing rows
  become `assumed`, since their values can't be trusted.
- **Done when:** recategorizing a past-month transaction changes the doughnut, trends and Budget
  page together; raising a budget and backfilling leaves past budgets alone.

### 2. One definition of income and spending (about 8 files)
- Add `lib/report-basis.js`. Apply it to the Budget page, trends, spending pace, hot spots, and
  the AI and MCP summaries that read them. `context-assembler.js` has its own copies of the query.
- Leave `seasonal-baseline.js` alone: changing the forecast needs its own before-and-after check.
- **Done when:** one fixture (refund, split, paystub, uncategorized deposit, pending row, hidden
  duplicate) gives the same income, spending and net on every surface, and the invariant holds.
- **Visible change:** past totals move wherever refunds exist. Say so in the PR.

### 3. Start recording history (about 5 files)
Early because this data can't be recovered later. No UI.
- Migration 032 adds `account_balance_history` (account, date, current and available balance;
  one row per account per day) and `forecast_history` (one 90-day projection per day).
- Balances: upsert after each successful sync, only for accounts whose balance was refreshed, so a
  broken bank link leaves a gap instead of a false flat line.
- Record the balance Plaid returned, not `accounts.current_balance`: for cards, sync overwrites
  that with the last statement balance.
- Forecast: store the first projection a sync computes each day. Page views don't record, since
  their balances can be a day old. If a bank was failing, mark the row incomplete and let the first
  complete forecast that day replace it.
- **Done when:** repeated syncs in a day leave one row per account, and a failed sync writes none.

### 4. Export what you're looking at (about 9 files)
Likely the most useful slice for outside analysis. Depends on nothing above.
- Move the filter SQL out of `routes/transactions.js` into `lib/transaction-filters.js`, shared by
  the list and the export so they can't drift.
- Add `GET /api/export/transactions` and an **Export CSV** button on Transactions. It covers every
  matching row, not only the visible page.
- **One row per allocation**, so splits work in a pivot table. Columns: Date, Month, Merchant,
  Original Description, Category, Type, Amount, Account, Institution, Owner, Pending, Split, Note,
  Transaction ID.
- Amount is negative for money out. Pulse stores the opposite, so state this in the docs.
- With a category filter, export only that category's share of a split.
- Reuse the snapshot, cursor, formula-escaping and temp-file code in `lib/data-export.js`.
- Keep the Settings export unchanged and label it "Complete data dump".
- **Done when:** the CSV total equals the page's Net with the sign flipped, for every filter; a kid gets 403.

### 5. Breakdown report: API (about 4 files)
- `GET /api/reports/breakdown` with `from`, `to`, `group_by` (category, merchant, account, owner),
  `interval` (total, month), `compare` (none, prior_period, prior_year), `flow` (spending, income),
  and optional account and category filters. `format=csv` returns the same table.
- Merchant groups use the household's display name first, then `merchant_fingerprint`.
- Accept only listed values, and cap the range at 10 years.
- **Done when:** every grouping of the same range adds up to the same total.

### 6. Breakdown report: page (about 5 files)
- New "Explore" section at the top of Reports: date presets plus custom dates, group-by,
  comparison, a sortable table and **Download CSV**.
- Every number links to Transactions with matching filters. That page needs new `merchant` and
  `owner` filters for this.
- Keep the selections in the URL, so a bookmark is a saved report. No saved-reports table.
- On phones, show stacked rows (name, amount, change). This also gives phones a cash flow view.
- Check in a browser at 390px and desktop width, in both themes and in privacy mode.

### 7. Monthly statement (about 4 files)
- Income, spending by category, savings & transfers, and net, with a column per month plus Average
  and Total. Include savings rate. Averages skip the current partial month.
- CSV download. On phones, one month at a time with a month picker.

### 8. Budget vs actual (about 4 files)
- Budgeted, actual and difference per category per month, with months over budget.
- Mark `assumed` months clearly, so an estimated budget doesn't look like a recorded one.

### 9. Year-end tax summary (about 7 files)
- Migration 033 adds an optional `categories.tax_label` (for example Medical, Charitable,
  Childcare, Business). A parent sets it; Pulse never guesses.
- For a chosen year: totals by label, the transactions behind them, which have receipts attached,
  and paycheck withholding totals from recorded paystubs. CSV download.
- Count each paycheck event once, even when it was split across several deposits.
- Wording: "for your records or tax preparer". No deductibility claims, no TXF.

## Risks

- **Downloads in the iOS app don't work.** Confirmed on a phone 2026-12-10 with the Settings export;
  desktop works. SovereignShell has no download handling, so the fix belongs there (hand the file to
  the share sheet) and helps every suite app. It's a separate PR and doesn't block slice 4. Until it
  ships, the export buttons should say so in the app rather than appear to succeed.
- **Tailnet mode.** `/api/` refuses direct navigation, so downloads must use `fetch`, as Settings
  does. Kids' routes are an allowlist, so new routes stay closed to them; test it anyway.
- **Refund change.** Hot spots and budget colours may shift. That's the correction working.
- **Sensitive files.** Keep `no-store`, `requireParent`, and the note that privacy mode doesn't
  redact exports.

## Not in this plan

- **Net worth and investments:** Pulse is cash-based and Helm covers investments. Slice 3 records
  balances only for accounts Pulse already syncs, and must not be labelled net worth.
- **XLSX and PDF:** CSV opens in every spreadsheet. See the XLSX research in `docs/data-export.md`.
- **Tags:** useful for cutting across categories, but they need their own design alongside the
  existing "stamp everything as Vacation" habit.
- **Custom dashboards and a saved-reports table:** bookmarks cover this until proven otherwise.
- **Emailed or scheduled reports.**

## Decisions (2026-12-10)

1. **Refunds net against spending.** It matches the Sankey and what was actually spent.
2. **Slice 9 is in**, to ship before tax season.

## Testing

- Unit and API tests for each slice; each defect above gets a failing test first.
- `npm test` and `npm run test:e2e` share one database, so never run them together.
- Open exported files in a real spreadsheet: negative amounts, commas, quotes, emoji, a split, and a
  merchant name starting with `=`.
