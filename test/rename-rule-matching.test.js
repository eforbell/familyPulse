'use strict';

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { app } = require('../server');
const { pool } = require('../lib/db');
const { upsertTransaction } = require('../lib/sync');
const { lockRenameRules } = require('../lib/merchant-rename-rules');

// Made-up payroll text, padded with spaces the way banks send it.
const FIRST = 'ACME CONSULT PAYRLL DEP 000000~ Tran';
const SECOND = 'ORIG CO NAME:ACME CONSULT       CO ENTRY DESCR:PAYRLL DEP';
const tokens = { parent: crypto.randomUUID(), kid: crypto.randomUUID() };
const plaidAccount = `rename-${crypto.randomUUID()}`;
let server;
let baseUrl;
let parentId;
let itemId;
let accountId;
let savedRules;

const call = async (method, path, body, token = tokens.parent) => {
  const res = await fetch(`${baseUrl}/api/${path}`, {
    method, headers: { Cookie: `fp_session=${token}`, 'Content-Type': 'application/json' }, ...(body && { body: JSON.stringify(body) })
  });
  return { status: res.status, ...(await res.json()) };
};
const edit = (id, body) => call('PUT', `merchant-rename-rules/${id}`, body);
const preview = (id, body) => call('POST', `merchant-rename-rules/${id}/preview`, body);

async function rule(text, name, type = 'exact', enabled = true) {
  const { rows } = await pool.query(
    'INSERT INTO merchant_rename_rules (raw_source_text, display_name, match_type, enabled) VALUES ($1, $2, $3, $4) RETURNING id',
    [text, name, type, enabled]
  );
  return rows[0].id;
}

// `by` is the parent who typed the name, or null when a rule gave it.
async function transaction(name, override = null, by = null) {
  const { rows } = await pool.query(`
    INSERT INTO transactions (plaid_transaction_id, account_id, amount, date, name, source,
      display_name_override, display_name_override_updated_by, display_name_override_updated_at)
    VALUES ($1, $2, 10, '2026-03-01', $3, 'test', $4, $5, CASE WHEN $5::int IS NULL THEN NULL ELSE now() END) RETURNING id
  `, [crypto.randomUUID(), accountId, name, override, by]);
  return rows[0].id;
}

const nameOf = async id => (await pool.query('SELECT display_name_override AS name FROM transactions WHERE id = $1', [id])).rows[0].name;
const ruleTexts = async () => (await pool.query('SELECT raw_source_text AS text FROM merchant_rename_rules ORDER BY id')).rows.map(r => r.text);

async function sync(name) {
  const id = crypto.randomUUID();
  await upsertTransaction(null, { transaction_id: id, account_id: plaidAccount, amount: 5, date: '2026-03-02', merchant_name: null, name, pending: false });
  return (await pool.query('SELECT name, display_name_override AS shown FROM transactions WHERE plaid_transaction_id = $1', [id])).rows[0];
}

before(async () => {
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const role of ['parent', 'kid']) {
    const { rows: [member] } = await pool.query('SELECT id FROM family_members WHERE role = $1 ORDER BY id LIMIT 1', [role]);
    if (role === 'parent') parentId = member.id;
    await pool.query("INSERT INTO sessions (token, member_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [tokens[role], member.id]);
  }
  ({ rows: [{ id: itemId }] } = await pool.query("INSERT INTO items (access_token, item_id, institution_name) VALUES ('test', $1, 'Bank') RETURNING id", [plaidAccount]));
  ({ rows: [{ id: accountId }] } = await pool.query(
    "INSERT INTO accounts (plaid_account_id, item_id, name, type) VALUES ($1, $2, 'Checking', 'depository') RETURNING id", [plaidAccount, itemId]
  ));
  ({ rows: savedRules } = await pool.query('DELETE FROM merchant_rename_rules RETURNING raw_source_text, display_name, match_type, enabled'));
});

beforeEach(async () => {
  await pool.query('DELETE FROM merchant_rename_rules');
  await pool.query('DELETE FROM transactions WHERE account_id = $1', [accountId]);
});

after(async () => {
  await pool.query('DELETE FROM merchant_rename_rules');
  for (const r of savedRules) await rule(r.raw_source_text, r.display_name, r.match_type, r.enabled);
  await pool.query('DELETE FROM items WHERE id = $1', [itemId]);
  await pool.query('DELETE FROM sessions WHERE token = ANY($1)', [Object.values(tokens)]);
  await new Promise(resolve => server.close(resolve));
  await pool.end();
});

describe('rename rule matching', () => {
  it('matches part of the bank text, whatever its case or spacing, and leaves that text alone', async () => {
    await rule('acme consult co entry', 'Acme', 'contains');
    await rule('Corner  Shop', 'Corner', 'starts_with');
    assert.deepEqual(await sync(SECOND), { name: SECOND, shown: 'Acme' });
    assert.equal((await sync('CORNER SHOP 0042')).shown, 'Corner');
    assert.equal((await sync('THE CORNER SHOP')).shown, null);
    assert.equal((await sync(FIRST)).shown, null);
  });

  it('treats % and _ as plain text', async () => {
    await rule('50%_off', 'Sale', 'contains');
    assert.equal((await sync('THE 50%_OFF STORE')).shown, 'Sale');
    assert.equal((await sync('THE 50 AND OFF STORE')).shown, null);
  });

  it('lets the closest match win: exact, then starts with, then contains, then the longer text', async () => {
    await rule('ACME', 'Contains', 'contains');
    await rule('ACME STORE', 'Contains longer', 'contains');
    await rule('ACME S', 'Starts', 'starts_with');
    await rule('ACME STORE 1', 'Exact');
    assert.equal((await sync('ACME STORE 1')).shown, 'Exact');
    assert.equal((await sync('ACME STORE 2')).shown, 'Starts');
    assert.equal((await sync('MY ACME STORE')).shown, 'Contains longer');
    assert.equal((await sync('MY ACME')).shown, 'Contains');
  });
});

describe('editing a rename rule', () => {
  it('previews and replaces several exact rules with one, and names past transactions', async () => {
    const first = await rule(FIRST, 'Acme');
    await rule(SECOND, 'Acme');
    await rule('ACME CONSULT REFUND', 'Acme refunds');
    const [unnamed, fromRule, byHand, other, refund] = [
      await transaction('ACME CONSULT PAYRLL DEP 111111~ Tran'), await transaction('ACME CONSULT BONUS', 'Acme Inc'),
      await transaction('ACME CONSULT EXPENSES', 'Travel money', parentId), await transaction('SOMEONE ELSE'),
      await transaction('ACME CONSULT REFUND', 'Acme refunds')
    ];
    await transaction(SECOND, 'Acme');

    const change = { raw_source_text: 'ACME CONSULT', match_type: 'contains' };
    const plan = await preview(first, change);
    assert.deepEqual([plan.transactions, plan.renamable, plan.named_by_hand, plan.names], [4, 2, 1, 4]);
    assert.deepEqual(plan.replaces.map(r => r.raw_source_text), [SECOND]);
    assert.equal((await ruleTexts()).length, 3, 'a preview saves nothing');
    assert.equal(await nameOf(unnamed), null);

    const saved = await edit(first, { ...change, rename_past: true, remove_replaced: true });
    assert.deepEqual([saved.status, saved.renamed, saved.removed, saved.rule.match_type], [200, 2, 1, 'contains']);
    assert.deepEqual(await ruleTexts(), ['ACME CONSULT', 'ACME CONSULT REFUND']);
    assert.deepEqual([await nameOf(unnamed), await nameOf(fromRule), await nameOf(byHand), await nameOf(other), await nameOf(refund)],
      ['Acme', 'Acme', 'Travel money', null, 'Acme refunds']);
    assert.equal((await sync(SECOND)).shown, 'Acme');
  });

  it('keeps a typed name when other transactions have the same bank text', async () => {
    const id = await rule('ACME', 'Acme', 'contains');
    const [byHand, unnamed] = [await transaction(FIRST, 'Bonus', parentId), await transaction(FIRST)];
    assert.equal((await edit(id, { display_name: 'Acme Inc', rename_past: true })).renamed, 1);
    assert.deepEqual([await nameOf(byHand), await nameOf(unnamed)], ['Bonus', 'Acme Inc']);
  });

  it('changes nothing else unless asked', async () => {
    const id = await rule(FIRST, 'Acme');
    await rule(SECOND, 'Acme');
    const past = await transaction('ACME CONSULT BONUS');
    const saved = await edit(id, { raw_source_text: 'ACME', match_type: 'starts_with' });
    assert.deepEqual([saved.renamed, saved.removed], [0, 0]);
    assert.equal(await nameOf(past), null);
    assert.equal((await ruleTexts()).length, 2);
  });

  it('keeps an exact rule that stops a different rule from winning', async () => {
    const id = await rule('PAYRLL', 'Acme', 'contains');
    await rule(FIRST, 'Acme');
    await rule('ACME CONSULT', 'Consulting', 'starts_with');
    assert.deepEqual((await preview(id, {})).replaces, []);
  });

  it('does not touch past transactions or other rules while the rule is off', async () => {
    const id = await rule('ACME', 'Acme', 'contains', false);
    await rule(FIRST, 'Acme');
    const past = await transaction('ACME CONSULT BONUS');
    const saved = await edit(id, { display_name: 'Acme', rename_past: true, remove_replaced: true });
    assert.deepEqual([saved.rule.enabled, saved.renamed, saved.removed, await nameOf(past)], [false, 0, 0, null]);
  });

  it('rejects text that is empty, too loose or already used, and kids', async () => {
    const id = await rule(FIRST, 'Acme');
    await rule(SECOND, 'Other');
    for (const [change, status] of [
      [{ raw_source_text: ' ' }, 400], [{ display_name: '' }, 400], [{ display_name: 'x'.repeat(161) }, 400],
      [{ raw_source_text: ' -a-', match_type: 'contains' }, 400], [{ match_type: 'regex' }, 400],
      [{ raw_source_text: SECOND }, 409], [{}, 400], [{ enabled: 'no' }, 400]
    ]) assert.equal((await edit(id, change)).status, status, JSON.stringify(change));
    assert.equal((await edit(0, { enabled: true })).status, 404);
    assert.equal((await preview(0, {})).status, 404);
    assert.equal((await call('POST', `merchant-rename-rules/${id}/preview`, {}, tokens.kid)).status, 403);
    assert.deepEqual(await ruleTexts(), [FIRST, SECOND]);
  });
});

describe('renaming a transaction a loose rule covers', () => {
  it('shows the rule, and adds an exact rule only for a different name', async () => {
    await rule('ACME', 'Acme', 'contains');
    const id = await transaction(FIRST, 'Acme');
    const rename = name => call('PUT', `transactions/${id}/display-name`, { display_name: name, apply_to_future: true });
    const same = await rename('Acme');
    assert.deepEqual([same.transaction.rename_rule.match_type, same.transaction.rename_rule.raw_source_text], ['contains', 'ACME']);
    assert.deepEqual(await ruleTexts(), ['ACME']);
    assert.equal((await rename('Acme payroll')).transaction.rename_rule.match_type, 'exact');
    assert.deepEqual(await ruleTexts(), ['ACME', FIRST]);
  });

  it('waits for a rule edit in progress', async () => {
    const id = await transaction(FIRST);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockRenameRules(client);
      let done = false;
      const saving = call('PUT', `transactions/${id}/display-name`, { display_name: 'Acme', apply_to_future: true }).then(r => { done = true; return r; });
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(done, false);
      await client.query('UPDATE transactions SET updated_at = now() WHERE id = $1', [id]); // would deadlock if it held the row
      await client.query('COMMIT');
      assert.equal((await saving).status, 200);
    } finally {
      client.release();
    }
  });

  it('never renames or switches on a broader rule that uses the same text', async () => {
    const broad = await rule('ACME', 'Acme', 'contains', false);
    const id = await transaction('ACME');
    const rename = future => call('PUT', `transactions/${id}/display-name`, { display_name: 'Acme Ltd', apply_to_future: future });
    assert.equal((await rename(true)).status, 409);
    assert.equal(await nameOf(id), null);
    assert.equal((await rename(false)).status, 200);
    const { rows } = await pool.query('SELECT id, display_name, match_type, enabled FROM merchant_rename_rules');
    assert.deepEqual(rows, [{ id: broad, display_name: 'Acme', match_type: 'contains', enabled: false }]);
  });
});
