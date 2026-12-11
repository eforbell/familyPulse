'use strict';

// The Transactions page's filters, shared by the list and the CSV export so both
// always cover the same rows, and the SQL that reports group by. It expects `t`
// (transactions) and `a` (accounts), and `ta` (transaction_allocations) where
// allocations are matched.

const UNCATEGORIZED = `(ta.category_id IS NULL
  OR ta.category_id IN (SELECT id FROM categories WHERE name = 'Uncategorized'))`;

// The account's owner, or the family members linked to it.
const ACCOUNT_OWNER = `COALESCE(NULLIF(a.owner, ''), (
  SELECT string_agg(m.name, ', ' ORDER BY m.name) FROM account_members am
  JOIN family_members m ON m.id = am.member_id WHERE am.account_id = a.id
))`;

// One merchant across the ways banks write it: the household's own name first,
// then the cleaned-up fingerprint. 'unknown' means no fingerprint could be made.
// Fingerprints keep only a-z and 0-9, so names in other scripts use the name itself.
const BANK_NAME = `COALESCE(NULLIF(btrim(t.merchant_name), ''), NULLIF(btrim(t.name), ''), 'Unknown merchant')`;
const MERCHANT_NAME = `COALESCE(
  NULLIF(btrim(t.display_name_override), ''),
  CASE WHEN ${BANK_NAME} !~ '[\\u0370-\\u1FFF\\u2E80-\\uFAFF]'
    THEN NULLIF(NULLIF(t.merchant_fingerprint, ''), 'unknown') END,
  ${BANK_NAME})`;
// Ignores case and ASCII punctuation. A name that is only punctuation stays as it is.
const MERCHANT_KEY = `COALESCE(
  NULLIF(btrim(regexp_replace(lower(${MERCHANT_NAME}), '[\\u0001-\\u002F\\u003A-\\u0060\\u007B-\\u007F]+', ' ', 'g')), ''),
  lower(${MERCHANT_NAME}))`;

function parseAmountParam(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * @param {object} query   request query string values
 * @param {object} member  signed-in member; a kid sees only linked accounts
 * @returns {{ where: string, params: Array, allocationMatch: string }}
 *   allocationMatch limits a split to the lines in the chosen category, or is
 *   'true' when no category is chosen.
 */
function buildTransactionFilters(query, member) {
  const conditions = [];
  const params = [];
  const param = value => `$${params.push(value)}`;

  const categoryId = query.category_id;
  const hasCategory = categoryId !== undefined && categoryId !== '';

  // Choosing a category shows its transfers too.
  if (query.show_transfers !== '1' && !hasCategory) conditions.push('t.is_transfer = false');
  if (query.show_hidden !== '1') conditions.push('t.is_hidden = false');

  const accountId = query.account_id ? parseInt(query.account_id, 10) : null;
  if (accountId) conditions.push(`t.account_id = ${param(accountId)}`);
  if (query.date_from) conditions.push(`t.date >= ${param(query.date_from)}`);
  if (query.date_to) conditions.push(`t.date <= ${param(query.date_to)}`);

  // Amount filters compare magnitude (ABS), so "over $1000" matches both
  // large expenses and large deposits.
  const amountMin = parseAmountParam(query.amount_min);
  const amountMax = parseAmountParam(query.amount_max);
  if (amountMin !== null) conditions.push(`ABS(t.amount) >= ${param(amountMin)}`);
  if (amountMax !== null) conditions.push(`ABS(t.amount) <= ${param(amountMax)}`);

  let allocationMatch = 'true';
  if (hasCategory) {
    allocationMatch = categoryId === '0' ? UNCATEGORIZED : `ta.category_id = ${param(parseInt(categoryId, 10))}`;
    conditions.push(`EXISTS (
      SELECT 1 FROM transaction_allocations ta WHERE ta.transaction_id = t.id AND ${allocationMatch}
    )`);
  }

  if (query.search) {
    const pattern = param(`%${query.search}%`);
    conditions.push(`(
      COALESCE(t.display_name_override, t.merchant_name, t.name) ILIKE ${pattern}
      OR t.merchant_name ILIKE ${pattern}
      OR t.name ILIKE ${pattern}
    )`);
  }

  const dedupRunId = query.dedup_run_id ? parseInt(query.dedup_run_id, 10) : null;
  if (dedupRunId) conditions.push(`t.dedup_run_id = ${param(dedupRunId)}`);

  if (member?.role === 'kid') {
    conditions.push(`a.id IN (SELECT account_id FROM account_members WHERE member_id = ${param(member.id)})`);
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
    allocationMatch
  };
}

function buildTransactionSort(query) {
  const field = query.sort_field === 'amount' ? 'amount' : 'date';
  const direction = query.sort_direction === 'asc' ? 'asc' : 'desc';
  return {
    field,
    direction,
    orderBy: `${field === 'amount' ? 'ABS(t.amount)' : 't.date'} ${direction.toUpperCase()}, t.date DESC, t.id DESC`
  };
}

module.exports = { ACCOUNT_OWNER, MERCHANT_KEY, UNCATEGORIZED, buildTransactionFilters, buildTransactionSort };
