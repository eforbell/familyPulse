'use strict';

const { pool } = require('./db');
const { householdToday } = require('./reports');
const { ELIGIBLE, FLOW_CLASS, round2 } = require('./report-basis');

const PAYCHECK_FIELDS = [
  ['gross_earnings', 'Gross pay'],
  ['federal_tax', 'Federal income tax'],
  ['social_security_tax', 'Social Security tax'],
  ['medicare_tax', 'Medicare tax'],
  ['retirement_401k', '401(k) contributions'],
  ['health_insurance', 'Health insurance premiums']
];

/** Check `year`. Throws an error with status 400. */
function parseYear(value) {
  if (typeof value !== 'string' || !/^(19|20)\d{2}$/.test(value)) {
    throw Object.assign(new Error('year must be a year like 2026'), { status: 400 });
  }
  return Number(value);
}

/** Category lines posted in `year`, leaving out deposits the paystub section covers. */
async function categoryLines(year, condition) {
  const { rows } = await pool.query(`
    SELECT c.tax_label, COALESCE(c.id, 0) AS category_id, COALESCE(c.name, 'Uncategorized') AS category,
           t.id AS transaction_id, to_char(t.date, 'YYYY-MM-DD') AS date, ta.amount,
           COALESCE(NULLIF(btrim(t.display_name_override), ''), NULLIF(btrim(t.merchant_name), ''), t.name) AS description,
           COALESCE(a.custom_name, a.name) AS account,
           (SELECT count(*)::int FROM transaction_attachments att WHERE att.transaction_id = t.id) AS attachments
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    JOIN transaction_allocations ta ON ta.transaction_id = t.id
    LEFT JOIN categories c ON c.id = ta.category_id
    WHERE ${condition} AND ${ELIGIBLE} AND EXTRACT(YEAR FROM t.date) = $1
      AND NOT EXISTS (SELECT 1 FROM paycheck_deposits pd WHERE pd.transaction_id = t.id)
    ORDER BY t.date, t.id, ta.position, ta.id
  `, [year]);
  // Plaid's sign is positive for money out.
  return rows.map(({ amount, ...line }) => {
    const value = parseFloat(amount);
    return { ...line, paid: value > 0 ? value : 0, received: value < 0 ? -value : 0 };
  });
}

const sum = (list, field) => round2(list.reduce((total, item) => total + item[field], 0));

/** Group lines by `keyOf`, named by `nameOf` the first one, with totals. */
function groupLines(lines, keyOf, nameOf) {
  const groups = new Map();
  for (const line of lines) {
    const key = keyOf(line);
    if (!groups.has(key)) groups.set(key, { ...nameOf(line), items: [] });
    const { tax_label: label, ...item } = line;
    groups.get(key).items.push(item);
  }
  return [...groups.values()].map(group => {
    const transactions = new Map(group.items.map(item => [item.transaction_id, item]));
    return {
      ...group,
      paid: sum(group.items, 'paid'),
      received: sum(group.items, 'received'),
      transactions: transactions.size,
      with_attachments: [...transactions.values()].filter(item => item.attachments > 0).length
    };
  });
}

/**
 * What a household might hand a tax preparer for one calendar year: money in and
 * out of the categories a parent gave a tax label, paystub totals, and all other
 * income by category. Pulse doesn't decide what is taxable or deductible.
 *
 * Deposits with a paystub appear only in the paystub section. A tax bill paid from
 * checking still counts under its category's label. Other income doesn't depend on
 * labels, so a labelled income category is in both lists.
 */
async function getTaxSummary(year) {
  const labelled = await categoryLines(year, 'c.tax_label IS NOT NULL AND c.is_transfer_class = false');
  // The money in a deposit, not the deductions split out of it.
  const income = await categoryLines(year, `(${FLOW_CLASS}) = 'income' AND (c.is_income OR ta.amount < 0)`);

  // One row per paycheck, however many deposits it was split across. A paystub
  // entered on a deposit later suppressed as a duplicate doesn't count.
  const { rows: events } = await pool.query(`
    SELECT pe.*, to_char(pe.pay_date, 'YYYY-MM-DD') AS pay_day, m.name AS person
    FROM paycheck_events pe JOIN family_members m ON m.id = pe.member_id
    WHERE EXTRACT(YEAR FROM pe.pay_date) = $1
      AND EXISTS (SELECT 1 FROM paycheck_deposits pd JOIN transactions t ON t.id = pd.transaction_id
        WHERE pd.paycheck_event_id = pe.id AND t.is_hidden = false)
    ORDER BY pe.pay_date, pe.id
  `, [year]);

  const paychecks = new Map();
  for (const event of events) {
    const key = `${event.member_id}:${event.employer.trim().toLowerCase()}`;
    if (!paychecks.has(key)) paychecks.set(key, { person: event.person, employer: event.employer.trim(), events: [] });
    paychecks.get(key).events.push({
      date: event.pay_day,
      lines: [
        ...PAYCHECK_FIELDS.map(([field, name]) => ({ name, amount: parseFloat(event[field]), gross: field === 'gross_earnings' })),
        ...event.other_deductions.map(({ name, amount }) => ({ name, amount: parseFloat(amount), gross: false }))
      ].filter(line => line.amount > 0)
    });
  }

  return {
    year,
    // The year isn't over, or only just: more can still post.
    complete: String(year) < householdToday().slice(0, 4),
    // "medical" and "Medical" are one label.
    labels: groupLines(labelled, line => line.tax_label.toLowerCase(), line => ({ label: line.tax_label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    other_income: groupLines(income, line => line.category,
      line => ({ category: line.category, tax_label: line.tax_label || null }))
      .map(group => ({ ...group, total: round2(group.received - group.paid) }))
      .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category)),
    paychecks: [...paychecks.values()].map(group => {
      const totals = new Map();
      for (const line of group.events.flatMap(event => event.lines)) {
        // A deduction someone named "Gross pay" is still a deduction.
        const key = `${line.gross}:${line.name}`;
        const total = totals.get(key) || { name: line.name, gross: line.gross, amount: 0 };
        total.amount = round2(total.amount + line.amount);
        totals.set(key, total);
      }
      return { ...group, paychecks: group.events.length, totals: [...totals.values()] };
    })
  };
}

/** One row per labelled transaction line, paystub line and other income line. */
function taxSummaryTable({ labels, paychecks, other_income: otherIncome }) {
  const money = value => (value ? value.toFixed(2) : '');
  const lines = (section, name, items) => items.map(item => [
    section, name, item.date, item.description || '', item.category, item.account, '',
    money(item.paid), money(item.received), String(item.attachments), String(item.transaction_id)
  ]);
  return [
    ['Section', 'Label', 'Date', 'Description', 'Category', 'Account', 'Person', 'Paid out', 'Received', 'Attachments', 'Transaction ID'],
    ...labels.flatMap(({ label, items }) => lines('Tax label', label, items)),
    ...paychecks.flatMap(({ person, employer, events }) => events.flatMap(({ date, lines }) => lines.map(line => [
      'Paycheck', line.name, date, employer, '', '', person,
      line.gross ? '' : money(line.amount), line.gross ? money(line.amount) : '', '', ''
    ]))),
    ...otherIncome.flatMap(({ category, items }) => lines('Other income', category, items))
  ];
}

module.exports = { parseYear, getTaxSummary, taxSummaryTable };
