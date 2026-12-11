/* eslint-disable no-unused-vars */
'use strict';

// Ignore verification replies superseded by another save, clear, or check.
const pushRegistrationRequests = new Map();

// ── State ────────────────────────────────────────────────────

let items = [];
let familyMembers = [];
let ownerTarget = null; // item id being assigned
let currentMember = null;
let deleteMode = 'disconnect';
let accountSelectionTarget = null;
let merchantRenameRules = [];
let notificationChannels = [];
let notificationEventTypes = [];

// ── Boot ─────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  // Get current member from session
  try {
    const res = await fetch('api/auth/me');
    if (res.ok) {
      currentMember = await res.json();
    } else if (res.status === 401) {
      const membersRes = await fetch('api/auth/members');
      if (membersRes.ok) {
        const members = await membersRes.json();
        if (members.some(m => m.has_passphrase)) {
          window.location.replace('login.html');
          return;
        }
      }
    }
  } catch {}

  document.getElementById('data-export-section').classList.toggle('hidden', currentMember?.role !== 'parent');
  await Promise.all([loadItems(), loadMembers(), loadDedupHistory(), loadMerchantRenameRules()]);
  loadBalancePolicy();
  loadNotificationConfig();
  loadNotificationChannels();
  loadThemeControls();
  loadPrivacyControls();
  loadAIPrompts();
  loadPassphraseManager();
  loadKidBudgets();
});

// ── Data fetching ────────────────────────────────────────────

function downloadDataExport() {
  return downloadCsv(
    'api/export?format=csv',
    document.getElementById('export-csv-btn'),
    document.getElementById('data-export-status')
  );
}

async function loadItems() {
  try {
    items = await api('api/items');
    renderItems();
  } catch (err) {
    document.getElementById('items-list').innerHTML =
      '<div class="empty-state">Error loading institutions</div>';
    console.error('Items load failed:', err);
  }
}

async function loadMembers() {
  try {
    familyMembers = await api('api/family-members');
  } catch (err) {
    console.error('Members load failed:', err);
  }
}

async function loadDedupHistory() {
  const section = document.getElementById('dedup-history-section');
  const list = document.getElementById('dedup-history-list');
  if (!section || !list) return;

  if (currentMember && currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  try {
    const runs = await api('api/transactions/dedup/runs?limit=20');
    if (!Array.isArray(runs) || runs.length === 0) {
      list.innerHTML = '<div class="empty-state">No duplicate cleanup runs yet.</div>';
      return;
    }

    list.innerHTML = runs.map(r => `
      <div class="admin-row">
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
            <strong>Run #${r.id}</strong>
            <span class="status-good">${esc(r.strategy || 'prefer_plaid')}</span>
          </div>
          <div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem">
            ${fmtDateTime(r.created_at)} · by ${esc(r.created_by || 'system')}
          </div>
        </div>
        <div style="text-align:right;font-size:0.8rem;color:var(--muted)">
          <div><span class="label">Suppressed</span> <strong>${r.txns_hidden}</strong></div>
          <div><span class="label">Category copied</span> <strong>${r.category_copied}</strong></div>
          <div><span class="label">Ambiguous skipped</span> <strong>${r.ambiguous_count}</strong></div>
        </div>
      </div>
    `).join('');
  } catch (err) {
    list.innerHTML = `<div class="empty-state">Error loading history: ${esc(err.message)}</div>`;
  }
}

async function loadMerchantRenameRules() {
  const section = document.getElementById('rename-rules-section');
  const list = document.getElementById('rename-rules-list');
  if (!section || !list) return;

  if (!currentMember || currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  try {
    const data = await api('api/merchant-rename-rules');
    merchantRenameRules = Array.isArray(data.rules) ? data.rules : [];
    renderMerchantRenameRules();
  } catch (err) {
    list.innerHTML = `<div class="empty-state">Error loading rename rules: ${esc(err.message)}</div>`;
  }
}

const RENAME_MATCH = {
  exact: { label: 'is exactly', describe: text => `from ${text} · exact match` },
  starts_with: { label: 'starts with', describe: text => `from anything starting with “${text}”` },
  contains: { label: 'contains', describe: text => `from anything containing “${text}”` }
};

const countOf = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function renderMerchantRenameRules() {
  const list = document.getElementById('rename-rules-list');
  if (!list) return;

  if (!merchantRenameRules.length) {
    list.innerHTML = '<div class="empty-state">No transaction rename rules yet.</div>';
    return;
  }

  list.innerHTML = merchantRenameRules.map(rule => `
    <div class="admin-row" data-rename-rule="${rule.id}" style="flex-wrap:wrap;gap:0.75rem">
      <div style="flex:1 1 220px;min-width:0">
        <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
          <strong>${esc(rule.display_name)}</strong>
          ${rule.enabled ? '<span class="status-good">Enabled</span>' : '<span class="status-error">Disabled</span>'}
        </div>
        <div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem;overflow-wrap:anywhere">
          ${RENAME_MATCH[rule.match_type]?.describe(esc(rule.raw_source_text)) || esc(rule.raw_source_text)}
        </div>
        <div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem">
          ${fmtDateTime(rule.created_at)}${rule.created_by_name ? ` · by ${esc(rule.created_by_name)}` : ''}${rule.last_matched_at ? ` · last matched ${timeAgo(rule.last_matched_at)}` : ''}
        </div>
      </div>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;justify-content:flex-end">
        <button class="btn-ghost" type="button" onclick="editMerchantRenameRule(${rule.id})">Edit</button>
        <button class="btn-ghost" type="button" onclick="toggleMerchantRenameRule(${rule.id}, ${rule.enabled ? 'false' : 'true'})">
          ${rule.enabled ? 'Disable' : 'Enable'}
        </button>
        <button class="btn-danger" type="button" onclick="deleteMerchantRenameRule(${rule.id})">Delete</button>
      </div>
    </div>
  `).join('');
}

// Replaces the rule's row with a form that shows what the change would match.
function editMerchantRenameRule(id) {
  renderMerchantRenameRules(); // closes any other open form
  const rule = merchantRenameRules.find(r => r.id === id);
  const row = document.querySelector(`[data-rename-rule="${id}"]`);
  if (!rule || !row) return;

  row.style.display = 'block';
  row.innerHTML = `
    <form>
      <div class="form-group"><label for="rename-rule-name">Show as</label>
        <input id="rename-rule-name" maxlength="160" required value="${esc(rule.display_name)}"></div>
      <div class="form-group"><label for="rename-rule-match">When the bank’s text</label>
        <select id="rename-rule-match">${Object.entries(RENAME_MATCH).map(([value, { label }]) => (
          `<option value="${value}"${value === rule.match_type ? ' selected' : ''}>${label}</option>`)).join('')}</select></div>
      <div class="form-group"><label for="rename-rule-text">This text</label>
        <input id="rename-rule-text" maxlength="500" required autocomplete="off" spellcheck="false" value="${esc(rule.raw_source_text)}"></div>
      <div id="rename-rule-preview" class="settings-help-copy" role="status" aria-live="polite" style="overflow-wrap:anywhere"></div>
      <div id="rename-rule-past-row" hidden><label style="display:inline-block;padding:0.35rem 0"><input type="checkbox" id="rename-rule-past"> <span></span></label></div>
      <div id="rename-rule-replace-row" hidden><label style="display:inline-block;padding:0.35rem 0"><input type="checkbox" id="rename-rule-replace" checked> <span></span></label></div>
      <div style="display:flex;gap:0.5rem;margin-top:0.75rem">
        <button class="btn-primary" type="submit" disabled>Save</button>
        <button class="btn-ghost" type="button" data-cancel>Cancel</button>
      </div>
    </form>`;
  const form = row.querySelector('form');
  const $ = part => form.querySelector(`#rename-rule-${part}`);
  const save = form.querySelector('[type="submit"]');
  let latest = 0; // only the newest preview may fill the form
  let timer;

  const changes = () => ({
    display_name: $('name').value,
    match_type: $('match').value,
    // A text box drops line breaks, so text nobody edited goes back as it came.
    raw_source_text: $('text').value === $('text').defaultValue ? rule.raw_source_text : $('text').value
  });

  function offer(name, count, text) {
    $(`${name}-row`).hidden = !(rule.enabled && count);
    $(`${name}-row`).querySelector('span').textContent = text;
  }

  async function showPreview(request) {
    try {
      const plan = await api(`api/merchant-rename-rules/${id}/preview`, { method: 'POST', body: JSON.stringify(changes()) });
      if (request !== latest) return;
      const more = plan.names - plan.examples.length;
      $('preview').innerHTML = `
        <p>${plan.transactions ? `Matches ${countOf(plan.transactions, 'transaction')} so far:` : 'Matches no transactions so far.'}</p>
        <ul style="margin:0.35rem 0 0.5rem 1.1rem">${plan.examples.map(e => `<li>${esc(e.source)} (${e.transactions})</li>`).join('')}${more > 0 ? `<li>and ${more} more ${more === 1 ? 'version' : 'versions'} of the text</li>` : ''}</ul>
        ${plan.named_by_hand ? `<p>${countOf(plan.named_by_hand, 'transaction')} you renamed yourself won’t change.</p>` : ''}
        ${rule.enabled ? '' : '<p>This rule is disabled, so saving won’t rename anything.</p>'}`;
      offer('past', plan.renamable, `Also rename ${countOf(plan.renamable, 'past transaction')}`);
      offer('replace', plan.replaces.length, `Remove ${countOf(plan.replaces.length, 'exact rule')} this one replaces`);
      save.disabled = false;
    } catch (err) {
      if (request === latest) $('preview').textContent = err.message;
    }
  }

  function changed() {
    clearTimeout(timer);
    const request = ++latest;
    // Saving must do what the preview says, so it waits for one.
    save.disabled = true;
    offer('past', 0, '');
    offer('replace', 0, '');
    $('preview').textContent = 'Checking…';
    timer = setTimeout(() => showPreview(request), 300);
  }

  for (const part of ['name', 'match', 'text']) $(part).addEventListener('input', changed);
  form.querySelector('[data-cancel]').addEventListener('click', renderMerchantRenameRules);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      await api(`api/merchant-rename-rules/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...changes(),
          rename_past: !$('past-row').hidden && $('past').checked,
          remove_replaced: !$('replace-row').hidden && $('replace').checked
        })
      });
      await loadMerchantRenameRules();
    } catch (err) {
      $('preview').textContent = `Not saved: ${err.message}`;
      save.disabled = false;
    }
  });
  changed();
  $('text').focus();
}

async function toggleMerchantRenameRule(id, enabled) {
  try {
    await api(`api/merchant-rename-rules/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    await loadMerchantRenameRules();
  } catch (err) {
    alert('Failed to update rename rule: ' + err.message);
  }
}

async function deleteMerchantRenameRule(id) {
  if (!window.confirm('Delete this rename rule? New transactions it matches will stop being renamed.')) return;
  try {
    await api(`api/merchant-rename-rules/${id}`, { method: 'DELETE' });
    await loadMerchantRenameRules();
  } catch (err) {
    alert('Failed to delete rename rule: ' + err.message);
  }
}

function loadThemeControls() {
  const el = document.getElementById('theme-switch');
  if (!el || !window.PulseTheme) return;

  const preference = window.PulseTheme.getPreference();
  const options = [
    { id: 'system', label: 'System', icon: 'Auto' },
    { id: 'light', label: 'Light', icon: 'Sun' },
    { id: 'dark', label: 'Dark', icon: 'Night' }
  ];

  el.innerHTML = options.map(option => `
    <button
      type="button"
      class="theme-option${preference === option.id ? ' active' : ''}"
      data-theme-pref="${option.id}"
      onclick="setThemePreference('${option.id}')"
    >
      <span>${esc(option.icon)}</span>
      <span>${esc(option.label)}</span>
    </button>
  `).join('');
}

async function loadBalancePolicy() {
  const section = document.getElementById('balance-policy-section');
  if (!section) return;
  if (!currentMember || currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');

  try {
    const data = await api('api/settings/balance-basis');
    const select = document.getElementById('balance-basis-select');
    select.value = data.balance_basis || 'available_preferred';
    renderBalancePolicyCopy(select.value);
  } catch (err) {
    console.error('Balance policy load failed:', err);
  }
}

async function loadNotificationConfig() {
  const section = document.getElementById('notifications-section');
  if (!section) return;
  if (!currentMember || currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');

  try {
    const config = await api('api/notification-config');
    document.getElementById('notifications-enabled').checked = config.notifications_enabled === 'true';
    document.getElementById('notification-base-url').value = config.notification_base_url || '';
    document.getElementById('notification-interruption-level').value = config.notification_default_interruption_level || 'active';
    document.getElementById('large-expense-threshold').value = config.large_expense_threshold || '1000';
    document.getElementById('budget-overrun-threshold-pct').value = config.budget_overrun_threshold_pct || '15';
    document.getElementById('price-creep-threshold-pct').value = config.price_creep_threshold_pct || '5';
  } catch (err) {
    console.error('Notification config load failed:', err);
  }
}

async function saveNotificationConfig() {
  const status = document.getElementById('notification-config-status');
  status.textContent = 'Saving...';

  try {
    await Promise.all([
      api('api/notification-config/notifications_enabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('notifications-enabled').checked })
      }),
      api('api/notification-config/notification_base_url', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('notification-base-url').value.trim() })
      }),
      api('api/notification-config/notification_default_interruption_level', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('notification-interruption-level').value })
      }),
      api('api/notification-config/large_expense_threshold', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('large-expense-threshold').value.trim() || '1000' })
      }),
      api('api/notification-config/budget_overrun_threshold_pct', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('budget-overrun-threshold-pct').value.trim() || '15' })
      }),
      api('api/notification-config/price_creep_threshold_pct', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: document.getElementById('price-creep-threshold-pct').value.trim() || '5' })
      })
    ]);
    status.textContent = 'Saved.';
  } catch (err) {
    status.textContent = `Save failed: ${err.message}`;
  }
}

async function loadNotificationChannels() {
  const section = document.getElementById('notifications-section');
  const list = document.getElementById('notification-channel-list');
  if (!section || !list) return;

  if (!currentMember || currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');

  try {
    const data = await api('api/notification-channels');
    notificationChannels = Array.isArray(data.members) ? data.members : [];
    notificationEventTypes = Array.isArray(data.event_types) ? data.event_types : [];
    renderNotificationChannels();
  } catch (err) {
    list.innerHTML = `<div class="empty-state">Error loading notification channels: ${esc(err.message)}</div>`;
  }
}

function renderNotificationChannels() {
  const list = document.getElementById('notification-channel-list');
  if (!list) return;

  if (!notificationChannels.length) {
    list.innerHTML = '<div class="empty-state">No parent members available for notification setup.</div>';
    return;
  }

  list.innerHTML = notificationChannels.map(channel => `
    <div class="admin-row" style="display:block">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;flex-wrap:wrap">
        <div style="min-width:220px">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
            <strong>${esc(channel.member_name)}</strong>
            ${channel.enabled ? '<span class="status-good">Enabled</span>' : '<span class="status-error">Disabled</span>'}
          </div>
          <div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem">
            ${esc(channel.member_role)}${channel.has_secret ? ` · saved ${esc(channel.secret_mask)}` : ' · no brrr target saved'}
          </div>
        </div>
        <div style="display:flex;gap:0.5rem;align-items:flex-end;flex-wrap:wrap">
          <label class="checkbox-row" style="margin:0">
            <input type="checkbox" id="notify-enabled-${channel.member_id}" ${channel.enabled ? 'checked' : ''}>
            Enabled
          </label>
          <input type="password" id="notify-secret-${channel.member_id}" placeholder="${channel.has_secret ? 'Leave blank to keep saved secret/webhook' : 'Paste brrr secret or webhook URL'}" class="magic-input" style="min-width:260px" autocomplete="off">
          <button class="btn-primary" onclick="saveNotificationChannel(${channel.member_id})">Save</button>
          <button class="btn-ghost" onclick="checkNotificationChannel(${channel.member_id})">Verify saved secret (no push)</button>
          <button class="btn-ghost" onclick="testNotificationChannel(${channel.member_id})">Test</button>
          ${channel.has_secret ? `<button class="btn-danger" onclick="clearNotificationChannel(${channel.member_id})">Clear</button>` : ''}
        </div>
      </div>
      <div style="margin-top:0.85rem">
        <div class="settings-help-copy" style="margin-bottom:0.4rem">Event categories</div>
        <div style="display:flex;gap:0.75rem;flex-wrap:wrap">
          ${notificationEventTypes.map(event => `
            <label class="checkbox-row" title="${esc(event.description)}">
              <input
                type="checkbox"
                id="notify-sub-${channel.member_id}-${event.key}"
                ${channel.subscriptions?.[event.key] ? 'checked' : ''}
              >
              ${esc(event.label)}
            </label>
          `).join('')}
        </div>
        <div class="form-actions" style="margin-top:0.6rem">
          <button class="btn-ghost" onclick="saveNotificationSubscriptions(${channel.member_id})">Save Event Categories</button>
          <span id="notify-status-${channel.member_id}" role="status" aria-live="polite" class="settings-help-copy"></span>
        </div>
      </div>
    </div>
  `).join('');
}

async function saveNotificationChannel(memberId) {
  const verificationRequest = Symbol();
  pushRegistrationRequests.set(memberId, verificationRequest);
  const secretInput = document.getElementById(`notify-secret-${memberId}`);
  const enabledInput = document.getElementById(`notify-enabled-${memberId}`);
  const statusEl = document.getElementById(`notify-status-${memberId}`);
  if (!statusEl) return;
  statusEl.textContent = 'Saving channel...';

  const body = { enabled: enabledInput.checked };
  if (secretInput.value.trim()) {
    body.secret = secretInput.value.trim();
  }

  try {
    const saved = await api(`api/notification-channels/${memberId}/brrr`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (pushRegistrationRequests.get(memberId) !== verificationRequest) return;
    secretInput.value = '';
    await loadNotificationChannels();
    if (pushRegistrationRequests.get(memberId) !== verificationRequest) return;
    document.getElementById(`notify-status-${memberId}`).textContent = `Saved. ${saved.verification.message}`;
  } catch (err) {
    if (pushRegistrationRequests.get(memberId) !== verificationRequest) return;
    statusEl.textContent = `Save failed: ${err.message}`;
  }
}

async function clearNotificationChannel(memberId) {
  if (!window.confirm('Clear the saved brrr target for this member?')) return;
  const verificationRequest = Symbol();
  pushRegistrationRequests.set(memberId, verificationRequest);
  const statusEl = document.getElementById(`notify-status-${memberId}`);
  if (statusEl) statusEl.textContent = 'Clearing channel...';
  try {
    await api(`api/notification-channels/${memberId}/brrr`, { method: 'DELETE' });
    if (statusEl) statusEl.textContent = 'Channel cleared.';
    if (pushRegistrationRequests.get(memberId) !== verificationRequest) return;
    await loadNotificationChannels();
  } catch (err) {
    if (pushRegistrationRequests.get(memberId) !== verificationRequest) return;
    if (statusEl) statusEl.textContent = `Clear failed: ${err.message}`;
  }
}

async function testNotificationChannel(memberId) {
  const statusEl = document.getElementById(`notify-status-${memberId}`);
  if (!statusEl) return;
  statusEl.textContent = 'Sending test...';
  try {
    await api(`api/notification-channels/${memberId}/brrr/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    statusEl.textContent = 'Test sent.';
  } catch (err) {
    statusEl.textContent = `Test failed: ${err.message}`;
  }
}

async function saveNotificationSubscriptions(memberId) {
  const statusEl = document.getElementById(`notify-status-${memberId}`);
  if (!statusEl) return;
  statusEl.textContent = 'Saving event categories...';

  const subscriptions = {};
  for (const event of notificationEventTypes) {
    const input = document.getElementById(`notify-sub-${memberId}-${event.key}`);
    subscriptions[event.key] = !!input?.checked;
  }

  try {
    await api(`api/notification-subscriptions/${memberId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscriptions })
    });
    statusEl.textContent = 'Event categories saved.';
    await loadNotificationChannels();
  } catch (err) {
    statusEl.textContent = `Save failed: ${err.message}`;
  }
}

function renderBalancePolicyCopy(balanceBasis) {
  const copy = document.getElementById('balance-policy-copy');
  if (!copy) return;

  copy.textContent = balanceBasis === 'current_only'
    ? 'Pulse will show depository balances using ledger/current balance everywhere. Investment accounts continue using ledger balance.'
    : 'Pulse will prefer a bank-provided available balance for depository accounts when present, then fall back to ledger/current balance. Investment accounts continue using ledger balance.';
}

async function saveBalancePolicy() {
  const select = document.getElementById('balance-basis-select');
  if (!select) return;

  try {
    await api('api/settings/balance-basis', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ balance_basis: select.value })
    });
    renderBalancePolicyCopy(select.value);
    select.style.borderColor = 'var(--green)';
    setTimeout(() => { select.style.borderColor = ''; }, 1500);
  } catch (err) {
    alert('Failed to save balance basis: ' + err.message);
  }
}

function setThemePreference(preference) {
  if (!window.PulseTheme) return;
  window.PulseTheme.setPreference(preference);
  loadThemeControls();
}

function loadPrivacyControls() {
  const checkbox = document.getElementById('privacy-mode-toggle');
  if (!checkbox || !window.PulsePrivacy) return;
  checkbox.checked = window.PulsePrivacy.isEnabled();
}

function togglePrivacyMode(enabled) {
  if (!window.PulsePrivacy) return;
  window.PulsePrivacy.setEnabled(enabled);
}

// ── Render ───────────────────────────────────────────────────

function renderItems() {
  const el = document.getElementById('items-list');
  if (items.length === 0) {
    el.innerHTML = '<div class="empty-state">No linked institutions yet. Tap "+ Link Bank Account" to connect your first bank.</div>';
    return;
  }

  el.innerHTML = items.map(item => {
    const normalizedStatus = item.status === 'error' ? 'sync_error' : item.status;
    const statusBadge = normalizedStatus === 'good'
      ? '<span class="status-good">Connected</span>'
      : normalizedStatus === 'disconnected'
        ? '<span class="status-error">Disconnected</span>'
      : normalizedStatus === 'needs_reauth'
        ? `<span class="status-error">Needs reauth${item.error_code ? `: ${esc(item.error_code)}` : ''}</span>`
        : `<span class="status-error">Sync issue${item.error_code ? `: ${esc(item.error_code)}` : ''}</span>`;

    const syncText = item.last_sync_at
      ? `Last synced ${timeAgo(item.last_sync_at)}`
      : 'Never synced';
    const accountSelection = item.account_selection || { mode: 'unavailable', label: null, help: null, removal_requires_bank: false };
    const accountSummary = item.historical_account_count > 0
      ? `${item.account_count} active · ${item.historical_account_count} historical`
      : `${item.account_count} account${item.account_count !== 1 ? 's' : ''}`;

    return `
      <div class="admin-row settings-item-card" data-item-id="${item.id}">
        <div class="settings-item-main">
          <div class="settings-item-title-row">
            <strong class="settings-item-title">${esc(item.institution_name)}</strong>
            ${statusBadge}
          </div>
          <div class="settings-item-meta">
            ${accountSummary}${item.owner ? ` · ${esc(item.owner)}` : ''} · ${syncText}
          </div>
        </div>
        <div class="settings-item-actions">
          ${normalizedStatus === 'needs_reauth' ? `<button class="btn-primary" onclick="fixItem(${item.id})" title="Re-link">Fix</button>` : ''}
          ${normalizedStatus !== 'disconnected' && item.liability_access_status === 'missing' ? `<button class="btn-ghost" onclick="enableLiabilities(${item.id})" title="Enable liabilities">Enable liabilities</button>` : ''}
          ${accountSelection.mode === 'editable' ? `<button class="btn-ghost" onclick="editSyncedAccounts(${item.id})" title="${esc(accountSelection.help || 'Edit synced accounts')}">${esc(accountSelection.label || 'Edit synced accounts')}</button>` : ''}
          <button class="btn-ghost" onclick="openAccountSelectionOverlay(${item.id})" title="View synced accounts">Accounts</button>
          ${normalizedStatus === 'disconnected' ? `<button class="btn-danger" onclick="openDeleteOverlay(${item.id}, '${esc(item.institution_name)}', 'purge')" title="Delete local history">Purge</button>` : ''}
          <button class="btn-ghost" onclick="openOwnerOverlay(${item.id})" title="Assign owner">Owner</button>
          ${normalizedStatus !== 'disconnected' ? `<button class="btn-ghost" onclick="syncItem(${item.id})" title="Sync now">Sync</button>` : ''}
          ${normalizedStatus !== 'disconnected' ? `<button class="btn-danger" onclick="openDeleteOverlay(${item.id}, '${esc(item.institution_name)}', 'disconnect')" title="Disconnect">Disconnect</button>` : ''}
        </div>
      </div>`;
  }).join('');
}

// ── Plaid Link ───────────────────────────────────────────────

async function startLink() {
  await startLinkFlow({
    buttonId: 'link-btn',
    label: '+ Link Institution',
    loadingLabel: 'Loading...',
    connectingLabel: 'Connecting...',
    route: 'api/link/create-token',
    failurePrefix: 'Failed to link institution'
  });
}

async function startLinkFlow(config) {
  const btn = document.getElementById(config.buttonId);
  btn.disabled = true;
  btn.textContent = config.loadingLabel;

  try {
    const data = await api(config.route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: currentMember?.name })
    });

    const handler = Plaid.create({
      token: data.link_token,
      onSuccess: async (publicToken, metadata) => {
        btn.textContent = config.connectingLabel;
        try {
          await api('api/link/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              public_token: publicToken,
              link_session_id: data.link_session_id
            })
          });
          await loadItems();
        } catch (err) {
          alert(`${config.failurePrefix}: ` + err.message);
        }
        btn.disabled = false;
        btn.textContent = config.label;
      },
      onExit: (err) => {
        if (err) console.warn('Plaid Link exit with error:', err);
        btn.disabled = false;
        btn.textContent = config.label;
      }
    });
    handler.open();
  } catch (err) {
    alert(`${config.failurePrefix}: ` + err.message);
    btn.disabled = false;
    btn.textContent = config.label;
  }
}

async function fixItem(itemId) {
  await startItemUpdateFlow({
    itemId,
    route: 'api/link/update-token',
    startError: 'Failed to start re-link',
    completeError: 'Failed to complete re-link'
  });
}

async function enableLiabilities(itemId) {
  await startItemUpdateFlow({
    itemId,
    route: 'api/link/create-liability-upgrade-token',
    startError: 'Failed to start liability upgrade',
    completeError: 'Failed to enable liabilities',
    completionRoute: 'api/link/complete-liability-upgrade'
  });
}

async function editSyncedAccounts(itemId) {
  await startItemUpdateFlow({
    itemId,
    route: 'api/link/create-account-selection-token',
    startError: 'Failed to start account selection update',
    completeError: 'Failed to refresh synced accounts',
    completionRoute: 'api/link/complete-account-selection'
  });
}

async function openAccountSelectionOverlay(itemId) {
  accountSelectionTarget = itemId;
  const title = document.getElementById('account-selection-title');
  const msg = document.getElementById('account-selection-msg');
  const summary = document.getElementById('account-selection-summary');
  const list = document.getElementById('account-selection-list');

  const item = items.find((candidate) => candidate.id === itemId);
  title.textContent = item ? `${item.institution_name} Accounts` : 'Institution Accounts';
  msg.textContent = 'Active accounts continue syncing. Historical accounts are preserved in Family Pulse but no longer updated from Plaid.';
  summary.textContent = 'Loading account state...';
  list.innerHTML = '<div class="empty-state loading-pulse">Loading...</div>';
  document.body.classList.add('modal-open');
  document.getElementById('account-selection-overlay').classList.remove('hidden');

  try {
    const data = await api(`api/items/${itemId}/accounts`);
    const active = data.accounts.filter((account) => account.sync_status === 'active');
    const historical = data.accounts.filter((account) => account.sync_status === 'historical');
    const help = data.item?.account_selection?.help;

    summary.textContent = `${active.length} active · ${historical.length} historical${help ? ` · ${help}` : ''}`;
    list.innerHTML = data.accounts.length === 0
      ? '<div class="empty-state">No accounts found for this institution.</div>'
      : data.accounts.map((account) => {
          const badge = account.sync_status === 'historical'
            ? '<span class="status-error">Historical</span>'
            : '<span class="status-good">Active</span>';
          const meta = [
            account.subtype || account.type,
            account.mask ? `••${esc(account.mask)}` : null,
            account.owner ? esc(account.owner) : null,
            account.sync_disabled_at ? `sync stopped ${timeAgo(account.sync_disabled_at)}` : null
          ].filter(Boolean).join(' · ');

          return `
            <div class="admin-row">
              <div style="flex:1;min-width:0">
                <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
                  <strong>${esc(account.official_name || account.name)}</strong>
                  ${badge}
                </div>
                <div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem">${meta}</div>
              </div>
            </div>
          `;
        }).join('');
  } catch (err) {
    summary.textContent = '';
    list.innerHTML = `<div class="empty-state">Failed to load account state: ${esc(err.message)}</div>`;
  }
}

function closeAccountSelectionOverlay() {
  document.getElementById('account-selection-overlay').classList.add('hidden');
  document.body.classList.remove('modal-open');
  accountSelectionTarget = null;
}

async function startItemUpdateFlow(config) {
  try {
    const data = await api(config.route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: config.itemId })
    });

    const handler = Plaid.create({
      token: data.link_token,
      onSuccess: async (publicToken) => {
        try {
          if (publicToken) {
            await api('api/link/exchange', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                public_token: publicToken,
                link_session_id: data.link_session_id
              })
            });
          } else if (config.completionRoute) {
            await api(config.completionRoute, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                link_session_id: data.link_session_id
              })
            });
          }
          await loadItems();
        } catch (err) {
          alert(`${config.completeError}: ` + err.message);
        }
      },
      onExit: (err) => {
        if (err) console.warn('Plaid Link update exit with error:', err);
      }
    });
    handler.open();
  } catch (err) {
    alert(`${config.startError}: ` + err.message);
  }
}

// ── Owner assignment ─────────────────────────────────────────

function openOwnerOverlay(itemId) {
  ownerTarget = itemId;
  const grid = document.getElementById('owner-member-list');
  grid.innerHTML = familyMembers.map(m => `
    <button class="member-btn" onclick="assignOwner('${esc(m.name)}')">
      <span class="member-emoji">${m.emoji || '👤'}</span>
      <span>${esc(m.name)}</span>
    </button>
  `).join('');
  document.body.classList.add('modal-open');
  document.getElementById('owner-overlay').classList.remove('hidden');
}

function closeOwnerOverlay() {
  document.getElementById('owner-overlay').classList.add('hidden');
  document.body.classList.remove('modal-open');
  ownerTarget = null;
}

async function assignOwner(name) {
  if (!ownerTarget) return;
  try {
    await api(`api/items/${ownerTarget}/owner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: name })
    });
    closeOwnerOverlay();
    await loadItems();
  } catch (err) {
    alert('Failed to assign owner: ' + err.message);
  }
}

// ── Delete ───────────────────────────────────────────────────

let deleteTarget = null;

function openDeleteOverlay(itemId, name, mode) {
  deleteTarget = itemId;
  deleteMode = mode || 'disconnect';
  const title = document.getElementById('delete-title');
  const msg = document.getElementById('delete-msg');
  const confirmBtn = document.getElementById('delete-confirm-btn');
  confirmBtn.disabled = false;

  if (deleteMode === 'purge') {
    title.textContent = 'Purge Local History';
    msg.textContent = `Permanently delete ${name} and all its local accounts and transactions? This cannot be undone.`;
    confirmBtn.textContent = 'Purge';
  } else {
    title.textContent = 'Disconnect Institution';
    msg.textContent = `Disconnect ${name} from Plaid? Future syncs will stop. Its accounts and transactions will be preserved as historical and excluded from live balance totals.`;
    confirmBtn.textContent = 'Disconnect';
  }
  document.body.classList.add('modal-open');
  document.getElementById('delete-overlay').classList.remove('hidden');
}

function closeDeleteOverlay() {
  document.getElementById('delete-overlay').classList.add('hidden');
  document.body.classList.remove('modal-open');
  deleteTarget = null;
  deleteMode = 'disconnect';
}

async function confirmDelete() {
  if (!deleteTarget) return;
  const target = deleteTarget;
  const mode = deleteMode;
  const confirmBtn = document.getElementById('delete-confirm-btn');
  const isPurge = mode === 'purge';
  confirmBtn.disabled = true;
  confirmBtn.textContent = isPurge ? 'Purging...' : 'Disconnecting...';
  try {
    const path = isPurge
      ? `api/items/${target}/purge`
      : `api/items/${target}`;
    await api(path, { method: 'DELETE' });
    closeDeleteOverlay();
    await loadItems();
  } catch (err) {
    alert(`Failed to ${isPurge ? 'purge local history' : 'disconnect institution'}: ` + err.message);
  } finally {
    if (deleteTarget === target) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = isPurge ? 'Purge' : 'Disconnect';
    }
  }
}

// ── Sync ─────────────────────────────────────────────────────

async function syncItem(itemId) {
  const el = document.getElementById('sync-result');
  el.textContent = 'Syncing...';
  try {
    const data = await api(`api/items/${itemId}/sync`, { method: 'POST' });
    el.textContent = formatSyncSummary(data);
    await loadItems();
  } catch (err) {
    el.textContent = 'Sync failed: ' + err.message;
  }
}

async function triggerFullSync() {
  const el = document.getElementById('sync-result');
  const rescanEl = document.getElementById('full-recurring-rescan');
  const fullRecurringRescan = Boolean(rescanEl && rescanEl.checked);
  el.textContent = fullRecurringRescan ? 'Syncing all (full recurring rescan)...' : 'Syncing all...';
  try {
    const data = await api('api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullRecurringRescan })
    });
    el.textContent = formatSyncSummary(data);
    await loadItems();
  } catch (err) {
    el.textContent = 'Sync failed: ' + err.message;
  }
}

function formatSyncSummary(data) {
  const synced = data.synced ?? data.items ?? 0;
  const added = data.transactions_added ?? data.txns_added ?? 0;
  const modified = data.transactions_modified ?? data.txns_modified ?? 0;
  const removed = data.transactions_removed ?? data.txns_removed ?? 0;
  return `Synced: ${synced} item(s), ${added} new, ${modified} updated, ${removed} removed`;
}

// ── Passphrase management (parents only) ────────────────────

async function loadPassphraseManager() {
  const section = document.getElementById('passphrase-section');
  if (!section) return;
  document.getElementById('link-members-section')?.classList.toggle('hidden', !(currentMember?.tailnet && currentMember.role === 'parent'));

  // Show if: no auth enabled yet (so the first passphrase can be set), or current user is parent. Tailnet mode has none.
  const isBootstrap = currentMember == null;
  if (currentMember?.tailnet || (!isBootstrap && currentMember.role !== 'parent')) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  try {
    const members = await api('api/auth/members');
    const container = document.getElementById('passphrase-list');

    // In bootstrap mode, show bootstrap secret input
    const bootstrapHtml = isBootstrap ? `
      <div class="admin-row" style="background:var(--surface-hover);margin-bottom:0.5rem">
        <div style="flex:1;min-width:0">
          <strong>Bootstrap Secret</strong>
          <div style="font-size:0.8rem;color:var(--muted)">Required for initial setup (from BOOTSTRAP_SECRET env var)</div>
        </div>
        <div style="flex-shrink:0">
          <input type="password" id="bootstrap-secret-input" placeholder="Bootstrap secret" class="login-input" style="width:180px;padding:0.4rem 0.5rem">
        </div>
      </div>
    ` : '';

    container.innerHTML = bootstrapHtml + members.map(m => `
      <div class="admin-row" data-member-id="${m.id}">
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:0.5rem">
            <span>${m.avatar_emoji || '\u{1F464}'}</span>
            <strong>${esc(m.name)}</strong>
            <span class="role-badge">${esc(m.role)}</span>
            ${m.has_passphrase ? '<span class="status-good">Set</span>' : '<span class="status-error">Not set</span>'}
          </div>
        </div>
        <div style="display:flex;gap:0.4rem;align-items:center;flex-shrink:0">
          <input type="password" id="pass-${m.id}" placeholder="New passphrase" class="login-input" style="width:150px;padding:0.4rem 0.5rem">
          <button class="btn-primary" onclick="setPassphrase(${m.id})" style="padding:0.4rem 0.75rem;font-size:0.8rem">Set</button>
        </div>
      </div>
    `).join('');
  } catch (err) {
    console.error('Passphrase manager load failed:', err);
  }
}

async function setPassphrase(memberId) {
  const input = document.getElementById('pass-' + memberId);
  const passphrase = input.value.trim();
  if (!passphrase) { alert('Enter a passphrase'); return; }
  if (passphrase.length < 4) { alert('Passphrase must be at least 4 characters'); return; }

  const body = { member_id: memberId, passphrase };
  const headers = { 'Content-Type': 'application/json' };

  // In bootstrap mode, include the bootstrap secret
  const bootstrapInput = document.getElementById('bootstrap-secret-input');
  if (bootstrapInput) {
    const secret = bootstrapInput.value.trim();
    if (!secret) { alert('Enter the bootstrap secret'); return; }
    headers['X-Bootstrap-Secret'] = secret;
  }

  try {
    await api('api/auth/passphrase', {
      method: 'PUT',
      headers,
      body: JSON.stringify(body)
    });
    input.value = '';
    input.style.borderColor = 'var(--green)';
    setTimeout(() => { input.style.borderColor = ''; }, 1500);
    await loadPassphraseManager();
  } catch (err) {
    alert('Failed to set passphrase: ' + err.message);
  }
}

// ── Helpers ──────────────────────────────────────────────────

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function timeAgo(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function fmtDateTime(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return 'Unknown time';
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

// Through passkey.js where it loaded, which asks for the passkey check a change needs in tailnet mode.
async function api(url, opts) {
  const init = { ...opts, headers: { 'Content-Type': 'application/json', ...opts?.headers } };
  const res = await (window.PulsePasskey ? window.PulsePasskey.fetch(url, init) : fetch(url, init));
  if (res.status === 401) {
    window.location.replace('login.html');
    throw new Error('Session expired');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

// ── Kid Budgets ─────────────────────────────────────────────

async function loadKidBudgets() {
  const section = document.getElementById('kid-budgets-section');
  if (!section) return;
  if (!currentMember || currentMember.role !== 'parent') {
    section.classList.add('hidden');
    return;
  }

  const kids = familyMembers.filter(m => m.role === 'kid');
  if (kids.length === 0) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');
  const list = document.getElementById('kid-budgets-list');
  list.innerHTML = kids.map(m => `
    <div class="admin-row" data-member-id="${m.id}">
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:0.5rem">
          <span>${m.avatar_emoji || '\u{1F464}'}</span>
          <strong>${esc(m.name)}</strong>
        </div>
      </div>
      <div style="display:flex;gap:0.4rem;align-items:center;flex-shrink:0">
        <span style="font-size:0.85rem;color:var(--muted)">$</span>
        <input type="number" id="kid-budget-${m.id}" placeholder="No budget"
               value="${m.monthly_budget != null ? m.monthly_budget : ''}"
               min="0" step="1" class="login-input"
               style="width:100px;padding:0.4rem 0.5rem">
        <button class="btn-primary" onclick="saveKidBudget(${m.id})" style="padding:0.4rem 0.75rem;font-size:0.8rem">Save</button>
      </div>
    </div>
  `).join('');
}

async function saveKidBudget(memberId) {
  const input = document.getElementById('kid-budget-' + memberId);
  const value = input.value.trim();
  const amount = value === '' ? null : parseFloat(value);

  try {
    await api('api/kids/budget', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_id: memberId, amount })
    });
    input.style.borderColor = 'var(--green)';
    setTimeout(() => { input.style.borderColor = ''; }, 1500);
  } catch (err) {
    alert('Failed to save budget: ' + err.message);
  }
}

// ── AI Prompts ──────────────────────────────────────────────

const PROMPT_LABELS = {
  magic_prompt_weekly_digest: 'Weekly Digest Prompt',
  magic_prompt_monthly_close: 'Monthly Close Prompt',
  magic_prompt_on_demand: 'On-Demand Analysis Prompt',
  magic_prompt_what_if: 'What-If Forecasting Prompt',
  magic_rate_limit_daily: 'Daily Query Limit',
  magic_disclaimer: 'AI Disclaimer Text'
};

const DEFAULT_PROMPTS = {};

async function loadAIPrompts() {
  if (!currentMember || currentMember.role !== 'parent') {
    document.getElementById('ai-prompts-section').classList.add('hidden');
    return;
  }

  try {
    const data = await api('api/magic/config');
    document.getElementById('ai-prompts-section').classList.remove('hidden');

    // Usage stats
    document.getElementById('usage-stats').innerHTML = `
      <span><span class="label">Queries today</span> <span class="value">${data.usage.queries_today} / ${data.usage.daily_limit}</span></span>
      <span><span class="label">Tokens this month</span> <span class="value">${data.usage.tokens_this_month.toLocaleString()}</span></span>
    `;

    // Build editors
    const container = document.getElementById('prompt-editors');
    container.innerHTML = data.config
      .filter(c => PROMPT_LABELS[c.key])
      .map(c => {
        DEFAULT_PROMPTS[c.key] = c.value;
        const isTextarea = c.key.startsWith('magic_prompt_');
        const inputEl = isTextarea
          ? `<textarea class="prompt-textarea" id="prompt-${c.key}">${esc(c.value)}</textarea>`
          : `<input type="text" class="magic-input" id="prompt-${c.key}" value="${esc(c.value)}" style="width:100%">`;

        return `
          <div class="prompt-group">
            <div class="prompt-header" onclick="togglePrompt('${c.key}')">
              <span class="prompt-label">${PROMPT_LABELS[c.key]}</span>
              <span class="prompt-toggle" id="toggle-${c.key}">+</span>
            </div>
            <div class="prompt-body hidden" id="body-${c.key}">
              ${inputEl}
              <div class="prompt-actions">
                <button class="btn-primary" onclick="savePrompt('${c.key}')">Save</button>
                <button class="btn-ghost" onclick="resetPrompt('${c.key}')">Reset to Default</button>
              </div>
            </div>
          </div>`;
      }).join('');
  } catch (err) {
    console.error('AI prompts load failed:', err);
  }
}

function togglePrompt(key) {
  const body = document.getElementById('body-' + key);
  const toggle = document.getElementById('toggle-' + key);
  const hidden = body.classList.toggle('hidden');
  toggle.textContent = hidden ? '+' : '\u2212';
}

async function savePrompt(key) {
  const el = document.getElementById('prompt-' + key);
  const value = el.value;

  try {
    await api(`api/magic/config/${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value })
    });
    DEFAULT_PROMPTS[key] = value;
    el.style.borderColor = 'var(--green)';
    setTimeout(() => { el.style.borderColor = ''; }, 1500);
  } catch (err) {
    alert('Save failed: ' + err.message);
  }
}

async function resetPrompt(key) {
  // Re-seed the default by reading seed.sql defaults
  // For simplicity, we reload from the server after resetting
  // For now, reload the current default from our stored copy.
  const el = document.getElementById('prompt-' + key);
  if (DEFAULT_PROMPTS[key] !== undefined) {
    el.value = DEFAULT_PROMPTS[key];
  }
}

async function checkNotificationChannel(memberId) {
  const verificationRequest = Symbol();
  pushRegistrationRequests.set(memberId, verificationRequest);
  const el = document.getElementById(`notify-status-${memberId}`);
  el.classList.remove('hidden', 'ok', 'error');
  el.textContent = 'Checking saved secret (no notification)…';
  try {
    const data = await api(`api/notification-channels/${memberId}/brrr/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (pushRegistrationRequests.get(memberId) === verificationRequest) el.textContent = data.message;
  } catch (err) { if (pushRegistrationRequests.get(memberId) === verificationRequest) el.textContent = err.message; }
}
