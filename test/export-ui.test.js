'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../public/csv-download.js'), 'utf8');

function setup(response, window = {}) {
  const button = { disabled: false }, status = { textContent: '' };
  const actions = [];
  const link = { click() { actions.push('click'); }, remove() { actions.push('remove'); } };
  const context = {
    window,
    document: {
      createElement: () => link,
      body: { appendChild: () => actions.push('append') }
    },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL: value => actions.push(value) },
    setTimeout: (fn, delay) => { assert.equal(delay, 60_000); fn(); },
    fetch: async (url, options) => { actions.push(url); assert.equal(options.cache, 'no-store'); return response; }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  const download = () => context.downloadCsv('api/export?format=csv', button, status);
  return { context, button, status, actions, link, download };
}

test('downloads an authenticated relative URL, uses server filename, and releases resources', async () => {
  const fixture = setup({ ok: true, blob: async () => ({}), headers: new Map([['Content-Disposition', 'attachment; filename="familypulse-export.csv"']]) });
  await fixture.download();
  assert.equal(fixture.link.download, 'familypulse-export.csv');
  assert.equal(fixture.link.href, 'blob:test');
  assert.equal(fixture.button.disabled, false);
  assert.match(fixture.status.textContent, /downloaded/);
  assert.deepEqual(fixture.actions, ['api/export?format=csv', 'append', 'click', 'remove', 'blob:test']);
});

test('shows server/network errors, restores the button, and permits retry', async () => {
  const fixture = setup({ ok: false, json: async () => ({ error: 'Parent access required' }) });
  await fixture.download();
  assert.equal(fixture.status.textContent, 'Parent access required');
  assert.equal(fixture.button.disabled, false);
  fixture.context.fetch = async () => { throw new Error('Network unavailable'); };
  await fixture.download();
  assert.equal(fixture.status.textContent, 'Network unavailable');
  assert.equal(fixture.button.disabled, false);
  assert.ok(!fixture.actions.includes('click'));
});

test('ignores repeated clicks while preparing an export', async () => {
  const fixture = setup({});
  fixture.button.disabled = true;
  await fixture.download();
  assert.deepEqual(fixture.actions, []);
});

test('says the iOS app cannot save files instead of appearing to work', async () => {
  const fixture = setup({}, { sovereign: { version: 1 } });
  await fixture.download();
  assert.match(fixture.status.textContent, /iOS app can’t save files/);
  assert.deepEqual(fixture.actions, []);
});
