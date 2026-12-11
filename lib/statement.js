'use strict';

const { pool } = require('./db');
const { householdToday, addDays } = require('./reports');
const { addMonths } = require('./balance-history');
const { ELIGIBLE, round2, getMonthlyFlow } = require('./report-basis');
const { parseBreakdownQuery, getBreakdown, monthsIn } = require('./breakdown');

const MAX_MONTHS = 36;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Check `from` and `to` (YYYY-MM, both included). Throws an error with status 400. */
function parseMonths({ from, to }) {
  for (const month of [from, to]) {
    if (typeof month !== 'string' || !/^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
      throw badRequest('from and to must be months like 2026-01');
    }
  }
  if (from > to) throw badRequest('from must not be after to');
  if (to >= addMonths(`${from}-01`, MAX_MONTHS).slice(0, 7)) throw badRequest(`Choose ${MAX_MONTHS} months or less`);
  return { from, to };
}

/**
 * The months to show: no later than this month, and no earlier than the first
 * transaction, so an average isn't diluted by months before Pulse had data.
 */
async function reportMonths({ from, to }, today) {
  const { rows: [{ first }] } = await pool.query(
    `SELECT to_char(MIN(t.date), 'YYYY-MM') AS first FROM transactions t WHERE ${ELIGIBLE}`
  );
  const current = today.slice(0, 7);
  const start = first && first > from ? first : from;
  const end = to < current ? to : current;
  if (!first || start > end) return [];
  return monthsIn(`${start}-01`, `${end}-01`).map(period => ({ period, partial: period === current }));
}

/** Total, and the average over finished months (null when there are none). */
function withTotals(months, values) {
  const finished = values.filter((_, i) => !months[i].partial);
  const sum = list => list.reduce((total, value) => total + value, 0);
  return {
    months: values.map(round2),
    average: finished.length ? round2(sum(finished) / finished.length) : null,
    total: round2(sum(values))
  };
}

// The share of income that wasn't spent. Money moved to savings counts as saved.
function savingsRate(income, spending) {
  return income > 0 ? round2(((income - spending) / income) * 100) : null;
}

/**
 * Income, spending by category, savings & transfers and net, month by month.
 * Income - spending - savings & transfers = net, in every column.
 *
 * @param {object} range  result of parseMonths()
 */
async function getStatement(range, { today = householdToday() } = {}) {
  const months = await reportMonths(range, today);
  if (!months.length) return { ...range, months, lines: [] };

  const start = `${months[0].period}-01`;
  const end = addMonths(`${months.at(-1).period}-01`, 1);
  const [flow, categories] = await Promise.all([
    getMonthlyFlow(start, end),
    getBreakdown(parseBreakdownQuery({ from: start, to: addDays(end, -1), interval: 'month' }))
  ]);
  const byMonth = field => withTotals(months, months.map(({ period }) => flow.inMonth(period)[field]));

  const income = byMonth('income');
  const spending = byMonth('spending');
  const savings = byMonth('savings_transfers');
  const net = byMonth('net');
  // Each average is rounded on its own, so take net from the ones shown beside it.
  if (net.average !== null) net.average = round2(income.average - spending.average - savings.average);
  const excluded = byMonth('excluded_spending');
  const rate = (a, b) => (a === null || b === null ? null : savingsRate(a, b));

  return {
    from: months[0].period,
    to: months.at(-1).period,
    months,
    lines: [
      { kind: 'income', label: 'Income', ...income },
      ...categories.rows.map(row => ({ kind: 'category', key: row.key, label: row.label, ...withTotals(months, row.months) })),
      ...(excluded.months.some(Boolean)
        ? [{ kind: 'excluded', label: 'Kept out of spending reports', ...excluded }] : []),
      { kind: 'spending', label: 'Total spending', ...spending },
      { kind: 'savings', label: 'Savings & transfers', ...savings },
      { kind: 'net', label: 'Net', ...net },
      {
        kind: 'rate',
        label: 'Savings rate',
        months: income.months.map((value, i) => rate(value, spending.months[i])),
        average: rate(income.average, spending.average),
        total: rate(income.total, spending.total)
      }
    ]
  };
}

/** The same table for a spreadsheet. A month still in progress is marked. */
function statementTable({ months, lines }) {
  const cell = value => (value === null ? '' : value.toFixed(2));
  return [
    ['Line', ...months.map(m => (m.partial ? `${m.period} (so far)` : m.period)), 'Average', 'Total'],
    ...lines.map(line => [line.kind === 'rate' ? 'Savings rate %' : line.label, ...line.months.map(cell), cell(line.average), cell(line.total)])
  ];
}

module.exports = { parseMonths, reportMonths, withTotals, getStatement, statementTable };
