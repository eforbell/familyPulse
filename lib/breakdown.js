'use strict';

const { pool } = require('./db');
const { addDays, daysBetween } = require('./reports');
const { addMonths } = require('./balance-history');
const { ELIGIBLE, FLOW_CLASS, round2 } = require('./report-basis');
const { ACCOUNT_OWNER, MERCHANT_KEY, UNCATEGORIZED } = require('./transaction-filters');

const MAX_YEARS = 10;

// Each grouping's key identifies a row and its label names it. Keys match the
// Transactions page's filters, so a row can link to what's behind it.
const GROUPS = {
  category: {
    title: 'Category',
    key: `CASE WHEN ${UNCATEGORIZED} THEN '0' ELSE ta.category_id::text END`,
    label: "COALESCE(c.name, 'Uncategorized')"
  },
  merchant: {
    title: 'Merchant',
    key: MERCHANT_KEY,
    label: `COALESCE(NULLIF(btrim(t.display_name_override), ''), NULLIF(btrim(t.merchant_name), ''),
      NULLIF(btrim(t.name), ''), 'Unknown merchant')`
  },
  account: {
    title: 'Account',
    key: 'a.id::text',
    label: `COALESCE(a.custom_name, a.name) || COALESCE(' •••' || a.mask,
      ' (' || (SELECT institution_name FROM items WHERE id = a.item_id) || ')', '')`
  },
  owner: { title: 'Owner', key: `COALESCE(${ACCOUNT_OWNER}, '')`, label: `COALESCE(${ACCOUNT_OWNER}, 'Household')` }
};

// The first of each is the default.
const OPTIONS = {
  group_by: Object.keys(GROUPS),
  interval: ['total', 'month'],
  compare: ['none', 'prior_period', 'prior_year'],
  flow: ['spending', 'income'],
  format: ['json', 'csv']
};

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function isRealDay(value) {
  return typeof value === 'string' && /^(19|20)\d{2}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value)) && addDays(value, 0) === value;
}

function parseId(value, name, min) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value) || Number(value) < min) {
    throw badRequest(`${name} is not valid`);
  }
  return Number(value);
}

/** Check a request's query string. Throws an error with status 400 for a value that isn't allowed. */
function parseBreakdownQuery(query) {
  const options = {};
  for (const [name, allowed] of Object.entries(OPTIONS)) {
    options[name] = query[name] === undefined ? allowed[0] : query[name];
    if (!allowed.includes(options[name])) throw badRequest(`${name} must be one of: ${allowed.join(', ')}`);
  }
  const { from, to } = query;
  if (!isRealDay(from) || !isRealDay(to)) throw badRequest('from and to must be dates like 2026-01-31');
  if (from > to) throw badRequest('from must not be after to');
  if (to >= addMonths(from, MAX_YEARS * 12)) throw badRequest(`Choose ${MAX_YEARS} years or less`);
  return {
    ...options,
    from,
    to,
    account_id: parseId(query.account_id, 'account_id', 1),
    category_id: parseId(query.category_id, 'category_id', 0) // 0 is Uncategorized
  };
}

function monthEnd(day) {
  return addDays(addMonths(`${day.slice(0, 7)}-01`, 1), -1);
}

/**
 * The range to compare with, both ends included.
 * - prior_year: the same dates a year earlier.
 * - prior_period: for a range starting on the 1st, the same days of the months
 *   just before it, so Dec 1-10 compares with Nov 1-10. Otherwise the same number
 *   of days just before it.
 * A range ending on the last day of a month compares through the last day of the
 * earlier month, whatever its length.
 */
function comparisonRange(from, to, compare) {
  const shift = months => {
    const end = addMonths(to, -months);
    return { from: addMonths(from, -months), to: to === monthEnd(to) ? monthEnd(end) : end };
  };
  if (compare === 'prior_year') return shift(12);
  if (compare !== 'prior_period') return null;
  if (from.endsWith('-01')) return shift(monthsIn(from, to).length);
  const days = daysBetween(from, to) + 1;
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

function monthsIn(from, to) {
  const months = [];
  for (let day = `${from.slice(0, 7)}-01`; day <= to; day = addMonths(day, 1)) months.push(day.slice(0, 7));
  return months;
}

/** Totals per group and month. Categories kept out of spending reports come back flagged. */
async function fetchLines({ from, to }, { group_by, flow, account_id, category_id }) {
  const group = GROUPS[group_by];
  const params = [from, to, flow];
  const filters = [];
  // Asking for one category shows it, even if reports normally leave it out. 0 isn't
  // one: it also covers rows with no category, which are never left out.
  const leaveOut = flow === 'spending' && !category_id;
  if (account_id !== null) filters.push(`AND t.account_id = $${params.push(account_id)}`);
  if (category_id === 0) filters.push(`AND ${UNCATEGORIZED}`);
  else if (category_id !== null) filters.push(`AND ta.category_id = $${params.push(category_id)}`);

  const { rows } = await pool.query(`
    SELECT key, period, excluded,
           mode() WITHIN GROUP (ORDER BY label) AS label,
           SUM(amount)::numeric AS amount,
           count(DISTINCT transaction_id)::int AS transactions
    FROM (
      SELECT ${group.key} AS key, ${group.label} AS label, to_char(t.date, 'YYYY-MM') AS period,
             t.id AS transaction_id, ta.amount, ${leaveOut ? 'COALESCE(c.exclude_from_spending, false)' : 'false'} AS excluded
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      JOIN transaction_allocations ta ON ta.transaction_id = t.id
      LEFT JOIN categories c ON c.id = ta.category_id
      WHERE ${ELIGIBLE} AND (${FLOW_CLASS}) = $3
        AND t.date >= $1::date AND t.date <= $2::date
        ${filters.join(' ')}
    ) lines
    GROUP BY key, period, excluded
    ORDER BY period
  `, params);

  // Plaid's sign is positive for money out. Both flows read as positive here.
  const sign = flow === 'income' ? -1 : 1;
  return rows.map(r => ({ ...r, amount: sign * parseFloat(r.amount) }));
}

function sum(lines) {
  return round2(lines.reduce((total, line) => total + line.amount, 0));
}

/**
 * Spending or income for a date range, grouped one way. Every grouping of the
 * same range adds up to the same total.
 *
 * @param {object} options  result of parseBreakdownQuery()
 */
async function getBreakdown(options) {
  const { from, to, group_by, interval, compare, flow } = options;
  const priorRange = comparisonRange(from, to, compare);
  const [lines, priorLines] = await Promise.all([
    fetchLines({ from, to }, options),
    priorRange ? fetchLines(priorRange, options) : []
  ]);
  const months = interval === 'month' ? monthsIn(from, to) : null;

  const groups = new Map();
  for (const [field, source] of [['prior', priorLines], ['current', lines]]) {
    for (const line of source) {
      if (line.excluded) continue;
      const group = groups.get(line.key) || { current: [], prior: [] };
      group[field].push(line);
      group.label = line.label; // the most recent month's name wins
      groups.set(line.key, group);
    }
  }

  const compared = (total, prior) => (priorRange ? {
    prior,
    change: round2(total - prior),
    // A percentage of zero or of a net credit says nothing useful.
    change_pct: prior > 0 ? round2(((total - prior) / prior) * 100) : null
  } : {});

  const summarize = (current, prior) => {
    const total = sum(current);
    return {
      total,
      ...(months && { months: months.map(month => sum(current.filter(line => line.period === month))) }),
      ...compared(total, sum(prior))
    };
  };

  const rows = [...groups].map(([key, { label, current, prior }]) => ({
    key,
    label,
    transactions: current.reduce((count, line) => count + line.transactions, 0),
    ...summarize(current, prior)
  }));
  rows.sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

  const counted = lines.filter(line => !line.excluded);
  return {
    from,
    to,
    group_by,
    group_title: GROUPS[group_by].title,
    flow,
    compare,
    prior_range: priorRange,
    months,
    rows,
    total: summarize(counted, priorLines.filter(line => !line.excluded)),
    // Spending in categories the household keeps out of reports.
    excluded_total: sum(lines.filter(line => line.excluded))
  };
}

/** The same table for a spreadsheet: a header row, then one array per group. */
function breakdownTable(report) {
  const money = value => value.toFixed(2);
  const { months, prior_range: prior } = report;
  return [
    [
      report.group_title,
      ...(months || []),
      'Total',
      ...(prior ? [`Prior (${prior.from} to ${prior.to})`, 'Change', 'Change %'] : []),
      'Transactions'
    ],
    ...report.rows.map(row => [
      row.label,
      ...(months ? row.months.map(money) : []),
      money(row.total),
      ...(prior ? [money(row.prior), money(row.change), row.change_pct === null ? '' : money(row.change_pct)] : []),
      String(row.transactions)
    ])
  ];
}

module.exports = { monthsIn, parseBreakdownQuery, comparisonRange, getBreakdown, breakdownTable };
