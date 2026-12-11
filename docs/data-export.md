# Operator data export

Only parents can export. Neither export works in the iOS app yet, because it can't save
files; use a browser.

## Export what you're looking at

**Transactions → Export CSV** (`GET /api/export/transactions`) downloads every transaction
matching the current filters, in the page's sort order, not only the rows on screen.

- **One row per category.** A split transaction has a row for each part, so a pivot table by
  category adds up. `Split` is Yes on those rows, and they share a `Transaction ID`.
- **Money out is negative** and money in is positive. The page, and the complete data dump
  below, use the opposite sign. The Amount column adds up to the page's Net with its sign
  flipped.
- With a category filter, only that category's part of a split is exported.
- `Type` is Income, Spending or Transfer, using the same rules as Reports. A refund is
  Spending with a positive amount. Paycheck deductions are Income with a negative amount.
- Pending and suppressed rows are marked. Filter them out, along with transfers, to match
  Reports.

## Breakdown report

`GET /api/reports/breakdown?from=2026-01-01&to=2026-12-31` totals spending or income for any
dates up to 10 years. Add `format=csv` for a file.

| Option | Values (first is the default) |
|---|---|
| `group_by` | `category`, `merchant`, `account`, `owner` |
| `interval` | `total`, `month` (a column per month) |
| `compare` | `none`, `prior_period`, `prior_year` |
| `flow` | `spending`, `income` |
| `account_id`, `category_id` | Optional filters. Category `0` is Uncategorized. |

- Both flows are positive numbers here. A negative number is a net refund.
- Every grouping of the same dates adds up to the same total. Categories kept out of spending
  reports are left out, and the JSON gives their sum as `excluded_total`.
- `prior_period` for dates starting on the 1st means the same days of the months before, so
  December 1-10 compares with November 1-10. Otherwise it's the same number of days just before.

## Monthly statement

`GET /api/reports/statement?from=2026-01&to=2026-12` is the table on the Reports page: income,
spending by category, savings & transfers, net and savings rate, for up to 36 months. Add
`format=csv` for a file.

- In every column, income - spending - savings & transfers = net.
- The average covers finished months only. Months before your first transaction are left out.
- The savings rate is the share of income that wasn't spent, so money moved to savings counts as saved.

## Budget vs actual

`GET /api/reports/budget-vs-actual?from=2026-01&to=2026-12` compares each month's budget with what
was spent, for up to 36 months. Add `format=csv` for one row per category and month.

- Spending is counted the way the Budget page counts it. Only budgeted categories are listed.
- `Budget source` is `Recorded` when Pulse saved the budget while that month was current. `Assumed`
  means it wasn't saved then, so the number is a later budget. The month in progress uses today's
  budget, like the Budget page.
- The month in progress has a full budget but not all its spending. Filter on `Month finished`.

## Year-end tax summary

Give a category a tax label, such as Medical or Charitable, in its settings. Then
`GET /api/reports/tax-summary?year=2026` totals each label for the year, with the transactions
behind it and whether they have attachments. Add `format=csv` for a file.

It's for your records or tax preparer. Pulse never picks a label, and a label doesn't mean
something is taxable or deductible.

- Money paid out and money received are separate, so a refund doesn't disappear into a total.
- A transaction counts in the year it posted. Check purchases made in the last days of December.
- Paystubs you entered are totalled by person and employer, once each, even when the pay went to
  several accounts. Those deposits aren't counted again under a label or in other income.
- Other income is everything else the reports count as income, by category, whether or not the
  category has a label. A labelled income category is in both lists, so total one `Section` at a
  time. A paycheck without a paystub is here as take-home pay.
- Transfers, pending and suppressed transactions are left out.

## Complete data dump

Parents can use **Settings → Data Export → Download complete data dump** to download
all retained transactions. This is a one-way dump, **not a backup or import format**.
`GET /api/export?format=csv` uses the same parent authorization, including when
local passphrase authentication has not been configured. No anonymous or child export.

There are no UI/date/account filters or pagination limits. Pending, transfer,
hidden duplicate, source-removed, imported, and historical/disconnected-account
transactions remain included. Rows are ordered by transaction date and ID.

Each transaction appears **once** with its original signed amount (positive means
outflow; negative means inflow). Joined data includes:

- Account identity, display name, owner, type, mask, sync state and institution.
- Original transaction fields, original source JSON, display override,
  categorization/suggestion provenance, transfer pairing and duplicate references.
- Note text, timestamps and author/editor names.
- Canonical category allocations as a JSON array, including signed amounts,
  category names, income/transfer/spending flags and author metadata.
  `category_id` / `legacy_category_name` are legacy compatibility fields, **not**
  the authority for split transactions; use `allocations` instead.
- Recurring matches as a JSON array (only actual history links, no guessed matches).
- Paycheck event and deposit-leg details as JSON objects, including gross pay,
  deductions, member/employer and reconciliation state. Multiple deposit legs can
  share one event; do not sum repeated event-level gross pay across transactions.
- Attachment metadata as a JSON array. Attachment files and internal storage paths
  are not included.

Credentials, sessions, member passphrase hashes, application configuration, Plaid
access tokens and sync cursors are excluded. The download still contains sensitive
financial data, notes and source payloads. Privacy mode does not redact the export.
Deleted/purged rows and attachment binaries cannot be recovered from it.

## Consistency, encoding and handling

- One PostgreSQL **repeatable-read, read-only** snapshot for the whole export.
- Server-side cursor fetches 500 rows at a time, writing a private temporary file
  before offering a download. Query/write failures do not offer partial exports.
  Temporary files are removed after transfer or failure; response caching is disabled.
  A process crash can leave a private temporary export for system cleanup; it is
  not an encrypted archive or a durable backup.
- UTF-8 with BOM, CRLF record separators, every field quoted, embedded quotes
  doubled. Quoted fields may contain newlines; do not parse by splitting lines.
- Dates are `YYYY-MM-DD`; top-level timestamps are UTC ISO 8601, preserving stored
  fractional seconds. Structured cells retain PostgreSQL JSON text without a
  JavaScript parse/re-serialize step, preserving large numbers and decimal scale.
  Null values are empty fields; numeric amounts keep database precision.
- Potential spreadsheet formulas in text are prefixed with an apostrophe, including
  whitespace/control-prefixed and full-width initiators. Signed database-typed
  numeric values remain numeric text. This deliberately changes affected text for
  safer spreadsheet opening; CSV is not lossless or a restore format.
- Spreadsheet software can infer types (e.g. lose leading zeroes from masks) or
  reinterpret CSV formulas after editing/re-saving. Use explicit text-column import
  when exact string handling matters; do not enable formulas from untrusted data.
- The browser buffers the completed download as a Blob; unusually large exports
  need enough browser memory and server temporary disk space.

## XLSX feasibility research (2026-11-17)

Multi-sheet XLSX is feasible. Recommended sheets are **Transactions, Accounts,
Categories, Recurring Income, Recurring Expenses**, with **Allocations, Recurring
History, Paychecks, Paycheck Deposits, Attachments, Planned Cashflow** to preserve
one-to-many details without multiplying transaction amounts. XLSX and standalone
related-table worksheets are outside the scope of this CSV-only release.

Options researched:

1. **ExcelJS**: MIT-licensed, supports multiple sheets and a streaming XLSX writer
   with committed rows. Best fit for straightforward typed data dumps, without
   browser spreadsheet code. String values must be explicit strings, never formula
   objects. Would add a production dependency and its transitive dependency tree.
   Sources: [upstream documentation](https://github.com/exceljs/exceljs#streaming-xlsx)
   and [license](https://github.com/exceljs/exceljs/blob/master/LICENSE).
2. **SheetJS Community Edition**: also supports workbook generation, but current
   Node installation uses the vendor CDN; its official docs identify the public npm
   `xlsx` release as outdated (0.18.5 versus documented CDN 0.20.3). Do not simply
   install the npm package by name. Source:
   [official installation guidance](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/).
3. **Dependency-free Open XML/ZIP**: technically possible because XLSX consists of
   workbook/worksheet XML parts and relationships inside a ZIP package. Rejected
   for now: maintaining a custom file-format/ZIP writer is disproportionate to
   this feature. Source:
   [Microsoft SpreadsheetML structure](https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/structure-of-a-spreadsheetml-document).

The operator review will assess CSV only; revisit XLSX only if a need emerges.
No spreadsheet dependencies or dormant workbook queries are included. A future
XLSX change would need explicit dependency approval. If pursued, consider ExcelJS,
write text/IDs/masks as literal string cells and amounts/booleans as typed values,
and verify generated files with an independent reader. Excel limits are 1,048,576
rows per sheet and 32,767 characters per cell; never silently truncate source JSON
or rows. Reject oversized XLSX data clearly with CSV as the fallback, or split it
with an explicitly documented scheme.
Source: [Microsoft Excel limits](https://support.microsoft.com/en-us/excel/excel-specifications-and-limits).

CSV security considerations follow [OWASP CSV Injection](https://community.owasp.org/attacks/CSV_Injection).
