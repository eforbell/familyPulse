'use strict';

const { Router } = require('express');
const { BURN_MODES, SANKEY_RANGES, addDays, householdToday, getSpendingBurn, getCashFlowSankey } = require('../reports');
const { parseBreakdownQuery, getBreakdown, breakdownTable } = require('../breakdown');
const { parseMonths, getStatement, statementTable } = require('../statement');
const { getBudgetVsActual, budgetVsActualTable } = require('../budget-vs-actual');
const { parseYear, getTaxSummary, taxSummaryTable } = require('../tax-summary');
const { tableToCsv } = require('../data-export');
const { requireAuth, requireParent } = require('../auth');

const router = Router();

// ── GET /api/reports/spending-burn ──────────────────────────

router.get('/api/reports/spending-burn', requireParent, async (req, res) => {
  try {
    const mode = req.query.mode || 'month_vs_last_month';
    if (!Object.hasOwn(BURN_MODES, mode)) {
      return res.status(400).json({ error: `mode must be one of: ${Object.keys(BURN_MODES).join(', ')}` });
    }
    res.json(await getSpendingBurn(mode));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/reports/cash-flow-sankey ───────────────────────

router.get('/api/reports/cash-flow-sankey', requireParent, async (req, res) => {
  try {
    const range = req.query.range || 'this_month';
    if (!Object.hasOwn(SANKEY_RANGES, range)) {
      return res.status(400).json({ error: `range must be one of: ${Object.keys(SANKEY_RANGES).join(', ')}` });
    }
    res.json(await getCashFlowSankey(range));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/reports/breakdown ──────────────────────────────
// Spending or income for any dates, by category, merchant, account or owner.

router.get('/api/reports/breakdown', requireParent, async (req, res) => {
  try {
    const options = parseBreakdownQuery(req.query);
    const report = await getBreakdown(options);
    if (options.format === 'csv') {
      const { flow, group_by, from, to } = options;
      return sendTable(res, `familypulse-${flow}-by-${group_by}-${from}-to-${to}.csv`, breakdownTable(report));
    }
    res.json(report);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/reports/statement ──────────────────────────────
// Income, spending by category, savings and net, a column per month.

router.get('/api/reports/statement', requireParent, async (req, res) => {
  try {
    const range = parseMonths(req.query);
    const statement = await getStatement(range);
    if (req.query.format === 'csv') {
      return sendTable(res, `familypulse-statement-${range.from}-to-${range.to}.csv`, statementTable(statement));
    }
    res.json(statement);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/reports/budget-vs-actual ───────────────────────
// Each month's own budget next to what was spent.

router.get('/api/reports/budget-vs-actual', requireParent, async (req, res) => {
  try {
    const range = parseMonths(req.query);
    const report = await getBudgetVsActual(range);
    if (req.query.format === 'csv') {
      return sendTable(res, `familypulse-budget-vs-actual-${range.from}-to-${range.to}.csv`, budgetVsActualTable(report));
    }
    res.json(report);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/reports/tax-summary ────────────────────────────
// Labelled categories and paystub totals for one calendar year.

router.get('/api/reports/tax-summary', requireParent, async (req, res) => {
  try {
    const year = parseYear(req.query.year);
    const summary = await getTaxSummary(year);
    if (req.query.format === 'csv') {
      return sendTable(res, `familypulse-tax-summary-${year}.csv`, taxSummaryTable(summary));
    }
    res.json(summary);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

function sendTable(res, filename, rows) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.attachment(filename);
  res.type('csv').send(tableToCsv(rows));
}

// ── GET /api/household/date ─────────────────────────────────
// Calendar "today" for the household. Browsers can sit in other timezones,
// so date windows the household reasons about come from here.

router.get('/api/household/date', requireAuth, (req, res) => {
  const today = householdToday();
  res.json({ today, yesterday: addDays(today, -1) });
});

module.exports = router;
