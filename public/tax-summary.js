/* Year-end tax summary: totals per tax label with the transactions behind them,
   paystub totals, and other income by category. Requires report-format.js and csv-download.js.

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
      part('download').disabled = !summary || !(summary.labels.length || summary.paychecks.length || summary.other_income.length);
    }

    // Through April, the year people are working on is the last one.
    function fillYears(today) {
      const [year, month] = today.split('-').map(Number);
      const chosen = month <= 4 ? year - 1 : year;
      part('year').innerHTML = Array.from({ length: YEARS }, (_, i) => year - i)
        .map(y => `<option value="${y}"${y === chosen ? ' selected' : ''}>${y}${y === year ? ' (so far)' : ''}</option>`).join('');
    }

    function item({ date, description, category, attachments }, link, note) {
      return `<li>
        <span class="tax-what">${esc(description || 'Transaction')}<small>${formatDay(date)} · ${esc(category)}${attachments ? ` · ${plural(attachments, 'attachment')}` : ''}</small></span>
        <span class="tax-amount">${link}${note ? `<small>${note}</small>` : ''}</span>
      </li>`;
    }

    function group(title, note, total, items) {
      return `<details class="tax-group">
        <summary>
          <span class="tax-what">${esc(title)}<small>${esc(note)}</small></span>
          <span class="tax-amount">${total}</span>
        </summary>
        <ul class="tax-list">${items.join('')}</ul>
      </details>`;
    }

    function labelGroup({ label, paid, received, transactions, with_attachments: attached, items }) {
      return group(label, `${plural(transactions, 'transaction')}, ${attached} with attachments`,
        `${paid || !received ? `<span>${amount(paid)}</span>` : ''}
         ${received ? `<small>${amount(received)} received</small>` : ''}`,
        items.map(line => item(line, amountLink(line.received || line.paid, {
          date_from: line.date, date_to: line.date, category_id: line.category_id
        }), line.received ? 'received' : '')));
    }

    function incomeGroup({ category, tax_label: label, total, transactions, items }) {
      return group(category, plural(transactions, 'transaction') + (label ? `, also under ${label} above` : ''), amount(total),
        items.map(line => item(line, amountLink(line.received - line.paid, {
          date_from: line.date, date_to: line.date, category_id: line.category_id, flow: 'income'
        }))));
    }

    function paycheckGroup(group) {
      return `<div class="tax-group">
        <h3>${esc(group.employer)}<small>${esc(group.person)} · ${plural(group.paychecks, 'paycheck')} entered</small></h3>
        <ul class="tax-list">${group.totals.map(total => `
          <li><span class="tax-what">${esc(total.name)}</span><span class="tax-amount">${amount(total.amount)}</span></li>`).join('')}
        </ul>
      </div>`;
    }

    function render({ year, labels, paychecks, other_income: otherIncome }) {
      part('body').innerHTML = `
        ${labels.map(labelGroup).join('') || `<div class="empty-state">No transactions with a tax label in ${year}</div>`}
        ${paychecks.map(paycheckGroup).join('')}
        ${otherIncome.length ? `<h3 class="tax-heading">Other income</h3>
          <p class="explore-note">Everything else counted as income, by category, taxable or not. A paycheck with no paystub entered shows here as take-home pay.</p>
          ${otherIncome.map(incomeGroup).join('')}` : ''}`;
    }

    load();
  }

  window.TaxSummary = { mount };
})();
