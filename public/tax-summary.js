/* Year-end tax summary: totals per tax label with the transactions behind them,
   and paystub totals. Requires report-format.js and csv-download.js.

   Usage: TaxSummary.mount(document.getElementById('tax-summary')); */
'use strict';

(function () {
  const { esc, money, formatDay, getJson, amountLink } = window.ReportFormat;
  const YEARS = 7;

  const amount = value => `<span class="fp-amount">${money(value)}</span>`;
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

  function mount(root) {
    if (!root) return;
    let latestRequest = 0; // only the newest request may touch the page

    root.classList.add('explore-card', 'tax-card');
    root.innerHTML = `
      <div class="explore-head">
        <select class="burn-mode" data-year aria-label="Tax year"></select>
        <button type="button" class="btn-ghost btn-xs" data-download disabled>Download CSV</button>
      </div>
      <p class="explore-note" data-status role="status" aria-live="polite"></p>
      <div data-body></div>
      <p class="explore-note">For your records or tax preparer. Pulse doesn’t decide what’s taxable or deductible.
        Transactions count in the year they posted, so check purchases from late December.
        Set labels in <a class="section-link" href="admin.html">Categories</a>.</p>
    `;
    const part = name => root.querySelector(`[data-${name}]`);

    part('year').addEventListener('change', load);
    part('download').addEventListener('click', () => (
      window.downloadCsv(`api/reports/tax-summary?year=${part('year').value}&format=csv`, part('download'), part('status'))
    ));

    async function load() {
      const requestId = ++latestRequest;
      part('status').textContent = '';
      // The page still shows the old year until the new one arrives.
      part('download').disabled = true;
      let summary = null;
      try {
        if (!part('year').value) fillYears((await getJson('api/household/date')).today);
        summary = await getJson(`api/reports/tax-summary?year=${part('year').value}`);
        if (requestId !== latestRequest) return;
        render(summary);
      } catch (err) {
        if (requestId !== latestRequest) return;
        part('body').innerHTML = '';
        part('status').textContent = err.message || 'Tax summary unavailable';
      }
      part('download').disabled = !summary || !(summary.labels.length || summary.paychecks.length);
    }

    // Through April, the year people are working on is the last one.
    function fillYears(today) {
      const [year, month] = today.split('-').map(Number);
      const chosen = month <= 4 ? year - 1 : year;
      part('year').innerHTML = Array.from({ length: YEARS }, (_, i) => year - i)
        .map(y => `<option value="${y}"${y === chosen ? ' selected' : ''}>${y}${y === year ? ' (so far)' : ''}</option>`).join('');
    }

    function item({ date, description, category, category_id, paid, received, attachments }) {
      const link = amountLink(received || paid, { date_from: date, date_to: date, category_id });
      return `<li>
        <span class="tax-what">${esc(description || 'Transaction')}<small>${formatDay(date)} · ${esc(category)}${attachments ? ` · ${plural(attachments, 'attachment')}` : ''}</small></span>
        <span class="tax-amount">${link}${received ? '<small>received</small>' : ''}</span>
      </li>`;
    }

    function labelGroup(group) {
      return `<details class="tax-group">
        <summary>
          <span class="tax-what">${esc(group.label)}<small>${plural(group.transactions, 'transaction')}, ${group.with_attachments} with attachments</small></span>
          <span class="tax-amount">
            ${group.paid || !group.received ? `<span>${amount(group.paid)}</span>` : ''}
            ${group.received ? `<small>${amount(group.received)} received</small>` : ''}
          </span>
        </summary>
        <ul class="tax-list">${group.items.map(item).join('')}</ul>
      </details>`;
    }

    function paycheckGroup(group) {
      return `<div class="tax-group">
        <h3>${esc(group.employer)}<small>${esc(group.person)} · ${plural(group.paychecks, 'paycheck')} entered</small></h3>
        <ul class="tax-list">${group.totals.map(total => `
          <li><span class="tax-what">${esc(total.name)}</span><span class="tax-amount">${amount(total.amount)}</span></li>`).join('')}
        </ul>
      </div>`;
    }

    function render({ year, labels, paychecks }) {
      part('body').innerHTML = `
        ${labels.map(labelGroup).join('') || `<div class="empty-state">No transactions with a tax label in ${year}</div>`}
        ${paychecks.map(paycheckGroup).join('')}`;
    }

    load();
  }

  window.TaxSummary = { mount };
})();
