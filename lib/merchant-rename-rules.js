'use strict';

const { pool } = require('./db');

const CHECK_LIKE_PATTERN = /^\s*check(?:\s*#)?\s*\d+\s*$/i;

function getRawSourceText(tx) {
  return tx?.merchant_name || tx?.name || '';
}

function computeEffectiveDisplayName(tx) {
  return tx?.display_name_override || getRawSourceText(tx);
}

function isCheckLikeRawSourceText(text) {
  return CHECK_LIKE_PATTERN.test(String(text || ''));
}

const MATCH_TYPES = ['exact', 'starts_with', 'contains']; // closest match first
const MAX_LENGTH = { display_name: 160, raw_source_text: 500 };
const RULE_COLUMNS = `id, raw_source_text, display_name, match_type, enabled, created_by,
  last_matched_at, created_at, updated_at`;

// The text a rule is matched against, in SQL. The same as getRawSourceText.
const RAW_SOURCE = "btrim(COALESCE(NULLIF(merchant_name, ''), name, ''))";

// Banks pad their text with runs of spaces that the page doesn't show.
function looseText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function ruleMatches(rule, sourceText) {
  if (rule.match_type === 'exact') return rule.raw_source_text === sourceText.trim();
  const at = looseText(sourceText).indexOf(looseText(rule.raw_source_text));
  return rule.match_type === 'starts_with' ? at === 0 : at >= 0;
}

/**
 * The one rule that names a transaction. Exact beats starts-with, which beats
 * contains. Between two of a kind the longer text wins, then the older rule.
 */
function pickRenameRule(rules, sourceText) {
  const rank = rule => MATCH_TYPES.indexOf(rule.match_type);
  return rules.filter(rule => ruleMatches(rule, sourceText)).sort((a, b) => (
    rank(a) - rank(b) || looseText(b.raw_source_text).length - looseText(a.raw_source_text).length || a.id - b.id
  ))[0] || null;
}

async function loadEnabledRules(db) {
  const { rows } = await db.query(`SELECT ${RULE_COLUMNS} FROM merchant_rename_rules WHERE enabled = true`);
  return rows;
}

async function getEnabledRenameRuleForRawSource(client, rawSourceText, options = {}) {
  const sourceText = String(rawSourceText || '').trim();
  if (!sourceText) return null;

  const db = client || pool;
  const rule = pickRenameRule(await loadEnabledRules(db), sourceText);
  if (!rule || !options.touchLastMatchedAt) return rule;

  // Returns the rule that matched, even if someone has edited it since.
  await db.query('UPDATE merchant_rename_rules SET last_matched_at = now(), updated_at = now() WHERE id = $1', [rule.id]);
  return rule;
}

/**
 * One change to the rules at a time, until the transaction ends, so nobody plans
 * around a rule someone else is changing. Take it before locking any transaction
 * rows: a rule edit updates those too, and the other order could deadlock.
 */
async function lockRenameRules(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('merchant_rename_rules'))");
}

function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** `rule` with the fields in `changes` applied. Throws an error with status 400. */
function changeRule(rule, changes) {
  const next = { ...rule };
  for (const [field, label] of [['display_name', 'Name'], ['raw_source_text', 'Text to match']]) {
    if (changes[field] === undefined) continue;
    next[field] = typeof changes[field] === 'string' ? changes[field].trim() : '';
    if (!next[field]) throw invalid(`${label} is required`);
    if (next[field].length > MAX_LENGTH[field]) throw invalid(`${label} must be ${MAX_LENGTH[field]} characters or fewer`);
  }
  if (changes.match_type !== undefined) {
    if (!MATCH_TYPES.includes(changes.match_type)) throw invalid(`match_type must be one of ${MATCH_TYPES.join(', ')}`);
    next.match_type = changes.match_type;
  }
  // One letter would rename most of the household's transactions.
  if (next.match_type !== 'exact' && (next.raw_source_text.match(/[\p{L}\p{N}]/gu) || []).length < 2) {
    throw invalid('Text to match needs at least two letters or numbers');
  }
  return next;
}

/**
 * What `rule` would do if saved and on, without changing anything.
 *
 * `replaces` are exact rules giving the same name to text this rule now covers, so
 * removing them changes nothing. `rename` is the bank text whose past transactions
 * would get a new name. Names typed on a transaction are never replaced: those have
 * display_name_override_updated_at set, and names from rules don't.
 */
async function planRule(db, rule) {
  const others = (await loadEnabledRules(db)).filter(other => other.id !== rule.id);
  const candidates = others.filter(other => (
    other.match_type === 'exact' && other.display_name === rule.display_name && ruleMatches(rule, other.raw_source_text)
  ));
  const kept = others.filter(other => !candidates.includes(other));
  const replaces = rule.match_type === 'exact' ? []
    : candidates.filter(other => pickRenameRule([...kept, rule], other.raw_source_text) === rule);
  const rules = [...others.filter(other => !replaces.includes(other)), rule];

  const { rows } = await db.query(`
    SELECT ${RAW_SOURCE} AS source, count(*)::int AS transactions,
           count(*) FILTER (WHERE COALESCE(NULLIF(display_name_override, ''), ${RAW_SOURCE}) <> $1)::int AS different,
           count(*) FILTER (WHERE COALESCE(NULLIF(display_name_override, ''), ${RAW_SOURCE}) <> $1
             AND display_name_override_updated_at IS NULL)::int AS renamable
    FROM transactions GROUP BY 1 ORDER BY 2 DESC, 1
  `, [rule.display_name]);
  const matched = rows.filter(row => row.source && pickRenameRule(rules, row.source) === rule);
  const total = field => matched.reduce((sum, row) => sum + row[field], 0);
  return {
    matched: matched.map(({ source, transactions }) => ({ source, transactions })),
    transactions: total('transactions'),
    renamable: total('renamable'),
    named_by_hand: total('different') - total('renamable'),
    rename: matched.filter(row => row.renamable).map(row => row.source),
    replaces: replaces.map(({ id, raw_source_text }) => ({ id, raw_source_text }))
  };
}

/**
 * Save changes to a rule. `renamePast` also names past transactions it matches, and
 * `removeReplaced` deletes the exact rules it makes unnecessary. Neither applies to
 * a rule that is off.
 */
async function updateRenameRule(client, id, changes, { renamePast = false, removeReplaced = false } = {}) {
  await lockRenameRules(client);
  const { rows: [current] } = await client.query(`SELECT ${RULE_COLUMNS} FROM merchant_rename_rules WHERE id = $1`, [id]);
  if (!current) throw invalid('Rename rule not found', 404);
  const rule = changeRule({ ...current, ...(typeof changes.enabled === 'boolean' && { enabled: changes.enabled }) }, changes);

  const plan = rule.enabled && (renamePast || removeReplaced) ? await planRule(client, rule) : null;
  const removed = plan && removeReplaced ? plan.replaces.map(other => other.id) : [];
  if (removed.length) await client.query('DELETE FROM merchant_rename_rules WHERE id = ANY($1)', [removed]);

  const { rows: clash } = await client.query(
    'SELECT 1 FROM merchant_rename_rules WHERE raw_source_text = $1 AND id <> $2', [rule.raw_source_text, id]
  );
  if (clash.length) throw invalid('Another rule already uses this text', 409);
  const { rows: [saved] } = await client.query(
    `UPDATE merchant_rename_rules
     SET raw_source_text = $1, display_name = $2, match_type = $3, enabled = $4, updated_at = now()
     WHERE id = $5 RETURNING ${RULE_COLUMNS}`,
    [rule.raw_source_text, rule.display_name, rule.match_type, rule.enabled, id]
  );

  let renamed = 0;
  if (plan && renamePast && plan.rename.length) {
    ({ rowCount: renamed } = await client.query(`
      UPDATE transactions SET display_name_override = $1, updated_at = now()
      WHERE ${RAW_SOURCE} = ANY($2) AND display_name_override_updated_at IS NULL
        AND COALESCE(NULLIF(display_name_override, ''), ${RAW_SOURCE}) <> $1
    `, [rule.display_name, plan.rename]));
  }
  return { rule: saved, renamed, removed: removed.length };
}

async function upsertMerchantRenameRule(client, { rawSourceText, displayName, createdBy }) {
  const sourceText = String(rawSourceText || '').trim();
  const cleanDisplayName = String(displayName || '').trim();
  if (!sourceText) {
    throw Object.assign(new Error('Transaction has no raw synced source text to bind a future rename rule'), { status: 400 });
  }
  if (!cleanDisplayName) {
    throw Object.assign(new Error('Display name is required to create a future rename rule'), { status: 400 });
  }

  const db = client || pool;
  // A looser rule may already give this name. An exact copy of it would be clutter.
  const existing = pickRenameRule(await loadEnabledRules(db), sourceText);
  if (existing?.display_name === cleanDisplayName) return existing;

  // Text is unique. Reusing a looser rule's text would rename everything that rule covers,
  // and switch it on if it was off.
  const { rows: [loose] } = await db.query(
    "SELECT match_type FROM merchant_rename_rules WHERE raw_source_text = $1 AND match_type <> 'exact'", [sourceText]
  );
  if (loose) {
    throw invalid('A broader rename rule already uses this text. Change that rule in Settings, or save without applying to future matches.', 409);
  }

  const { rows } = await db.query(
    `INSERT INTO merchant_rename_rules (raw_source_text, display_name, match_type, enabled, created_by, last_matched_at)
     VALUES ($1, $2, 'exact', true, $3, now())
     ON CONFLICT (raw_source_text) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       enabled = true,
       created_by = EXCLUDED.created_by,
       updated_at = now()
     RETURNING ${RULE_COLUMNS}`,
    [sourceText, cleanDisplayName, createdBy || null]
  );

  return rows[0] || null;
}

module.exports = {
  getRawSourceText,
  computeEffectiveDisplayName,
  isCheckLikeRawSourceText,
  getEnabledRenameRuleForRawSource,
  lockRenameRules,
  changeRule,
  planRule,
  updateRenameRule,
  upsertMerchantRenameRule
};
