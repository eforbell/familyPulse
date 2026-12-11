/* Explore: spending or income for any dates, grouped one way, as a sortable
   table. The choices live in the page's address, so a bookmark is a saved report.
   Every number links to the transactions behind it. Requires
   report-format.js and csv-download.js.

   Usage: Explore.mount(document.getElementById('explore')); */
'use strict';

(function () {
  const { esc, money, day, formatDay, formatMonth, monthRange, getJson, amountLink } = window.ReportFormat;

  // The first of each list is the default and is left out of the address.
  const CHOICES = {
    show: [['spending', 'Spending'], ['income', 'Income']],
    by: [['category', 'Category'], ['merchant', 'Merchant'], ['account', 'Account'], ['owner', 'Owner']],
    range: [
      ['this_month', 'This month'], ['last_month', 'Last month'], ['last_90_days', 'Last 90 days'],
      ['this_year', 'This year'], ['last_year', 'Last year'], ['custom', 'Custom dates']
    ],
    compare: [['none', 'No comparison'], ['prior_period', 'Period before'], ['prior_year', 'Year before']],
    months: [['0', 'Totals'], ['1', 'By month']]
  };
  const LABELS = { show: 'Show', by: 'Group by', range: 'Dates', compare: 'Compare with', months: 'Columns' };
  const FIRST_ROWS = 25;
  const FILTER_PARAM = { category: 'category_id', account: 'account_id', merchant: 'merchant', owner: 'owner' };

  function presetDates(range, today) {
    const [y, m, d] = today.split('-').map(Number);
    switch (range) {
      case 'last_month': return { from: day(y, m - 2, 1), to: day(y, m - 1, 0) };
      case 'last_90_days': return { from: day(y, m - 1, d - 89), to: today };
      case 'this_year': return { from: day(y, 0, 1), to: today };
      case 'last_year': return { from: day(y - 1, 0, 1), to: day(y - 1, 11, 31) };
      default: return { from: day(y, m - 1, 1), to: today };
    }
  }

  function readState() {
    const params = new URLSearchParams(window.location.search);
    const state = {};
    for (const [name, options] of Object.entries(CHOICES)) {
      const value = params.get(name);
      state[name] = options.some(([option]) => option === value) ? value : options[0][0];
    }
    state.from = params.get('from') || '';
    state.to = params.get('to') || '';
    return state;
  }

  function writeState(state) {
    const url = new URL(window.location.href);
    for (const [name, options] of Object.entries(CHOICES)) {
      if (state[name] === options[0][0]) url.searchParams.delete(name);
      else url.searchParams.set(name, state[name]);
    }
    for (const name of ['from', 'to']) {
      if (state.range === 'custom' && state[name]) url.searchParams.set(name, state[name]);
      else url.searchParams.delete(name);
    }
    window.history.replaceState(null, '', url);
  }

  function mount(root) {
    if (!root) return;
    const state = readState();
    let today = null;
    let report = null;
    let sort = { column: 'total', descending: true };
    let showAll = false;
    let latestRequest = 0; // only the newest request may touch the table

    root.classList.add('explore-card');
    root.innerHTML = `
      <div class="explore-controls">
        ${Object.entries(CHOICES).map(([name, options]) => `
          <label class="explore-field explore-${name}">
            <span>${LABELS[name]}</span>
            <select data-choice="${name}">
              ${options.map(([value, label]) => `<option value="${value}"${state[name] === value ? ' selected' : ''}>${label}</option>`).join('')}
            </select>
          </label>`).join('')}
        <label class="explore-field explore-custom"><span>From</span><input type="date" data-date="from"></label>
        <label class="explore-field explore-custom"><span>To</span><input type="date" data-date="to"></label>
      </div>
      <div class="explore-head">
        <p class="explore-dates" data-dates></p>
        <button type="button" class="btn-ghost btn-xs" data-download disabled>Download CSV</button>
      </div>
      <p class="explore-note" data-status role="status" aria-live="polite"></p>
      <div class="explore-scroll" data-table></div>
      <p class="explore-note" data-hint hidden>Select a name or an amount to see its transactions.</p>
      <p class="explore-note" data-excluded></p>
    `;
    const part = name => root.querySelector(`[data-${name}]`);

    root.querySelectorAll('[data-choice]').forEach(select => select.addEventListener('change', () => {
      const { choice } = select.dataset;
      // Custom dates start from the dates already showing.
      if (choice === 'range' && select.value === 'custom' && state.range !== 'custom' && today) {
        Object.assign(state, presetDates(state.range, today));
      }
      state[choice] = select.value;
      load();
    }));
    root.querySelectorAll('[data-date]').forEach(input => input.addEventListener('change', () => {
      state[input.dataset.date] = input.value;
      load();
    }));
    part('download').addEventListener('click', () => (
      window.downloadCsv(`api/reports/breakdown?${query()}&format=csv`, part('download'), part('status'))
    ));
    part('table').addEventListener('click', event => {
      const header = event.target.closest('[data-sort]');
      if (header) {
        const column = header.dataset.sort;
        sort = { column, descending: sort.column === column ? !sort.descending : column !== 'label' };
        render();
        root.querySelector(`[data-sort="${column}"]`).focus();
      } else if (event.target.closest('[data-show-all]')) {
        showAll = true;
        render();
      }
    });

    function dates() {
      return state.range === 'custom' ? { from: state.from, to: state.to } : presetDates(state.range, today);
    }

    function query() {
      return new URLSearchParams({
        ...dates(), group_by: state.by, flow: state.show, compare: state.compare,
        interval: state.months === '1' ? 'month' : 'total'
      });
    }

    async function load() {
      const requestId = ++latestRequest;
      showAll = false;
      writeState(state);
      root.classList.toggle('is-custom', state.range === 'custom');
      root.querySelectorAll('[data-date]').forEach(input => { input.value = state[input.dataset.date]; });
      part('status').textContent = '';
      part('hint').hidden = true;
      // The table still shows the old choices until the new ones arrive.
      part('download').disabled = true;
      try {
        if (!today) ({ today } = await getJson('api/household/date'));
        const next = await getJson(`api/reports/breakdown?${query()}`);
        if (requestId !== latestRequest) return;
        report = next;
        if (sort.column !== 'label' && sort.column !== 'total') sort = { column: 'total', descending: true };
        render();
      } catch (err) {
        if (requestId !== latestRequest) return;
        report = null;
        part('table').innerHTML = '';
        part('dates').textContent = '';
        part('excluded').textContent = '';
        part('status').textContent = err.message || 'Report unavailable';
      }
      part('download').disabled = !report;
    }

    // What Transactions needs to show exactly the rows behind a number.
    function filters({ from, to }, row) {
      return { date_from: from, date_to: to, flow: report.flow, ...(row && { [FILTER_PARAM[report.group_by]]: row.key }) };
    }

    const link = (value, dates, row) => amountLink(value, filters(dates, row));

    function nameLink(row) {
      return `<a href="transactions.html?${esc(new URLSearchParams(filters(report, row)))}">${esc(row.label)}</a>`;
    }

    // A month's dates, cut to the report's when it starts or ends mid-month.
    function datesIn(period) {
      const { from, to } = monthRange(period);
      return { from: from > report.from ? from : report.from, to: to < report.to ? to : report.to };
    }

    function changeCell(entry) {
      const worse = report.flow === 'spending' ? entry.change > 0 : entry.change < 0;
      const tone = Math.abs(entry.change) < 0.005 ? '' : (worse ? ' is-over' : ' is-under');
      const percent = entry.change_pct === null ? '' : ` <span class="explore-pct">${entry.change_pct > 0 ? '+' : ''}${Math.round(entry.change_pct)}%</span>`;
      return `<td class="explore-change${tone}"><span class="fp-amount">${entry.change > 0 ? '+' : ''}${money(entry.change)}</span>${percent}</td>`;
    }

    function cells(entry, row) {
      return `
        ${(report.months || []).map((period, i) => `<td class="explore-month">${link(entry.months[i], datesIn(period), row)}</td>`).join('')}
        <td class="explore-total">${link(entry.total, report, row)}</td>
        ${report.prior_range ? `<td class="explore-prior">${link(entry.prior, report.prior_range, row)}</td>${changeCell(entry)}` : ''}`;
    }

    function header(column, label, className = '') {
      const active = sort.column === column;
      const direction = active ? (sort.descending ? 'descending' : 'ascending') : 'none';
      const arrow = active ? (sort.descending ? ' ↓' : ' ↑') : '';
      return `<th scope="col" class="${className}" aria-sort="${direction}"><button type="button" data-sort="${column}">${esc(label)}${arrow}</button></th>`;
    }

    function sortedRows() {
      const value = row => (sort.column.startsWith('month-') ? row.months[Number(sort.column.slice(6))] : row[sort.column]);
      const direction = sort.descending ? -1 : 1;
      return [...report.rows].sort((a, b) => (sort.column === 'label'
        ? a.label.localeCompare(b.label) * direction
        : (value(a) - value(b)) * direction || a.label.localeCompare(b.label)));
    }

    function render() {
      const { prior_range: prior } = report;
      part('dates').textContent = `${formatDay(report.from)} – ${formatDay(report.to)}`
        + (prior ? `, compared with ${formatDay(prior.from)} – ${formatDay(prior.to)}` : '');
      part('excluded').innerHTML = report.excluded_total
        ? `Not included: <span class="fp-amount">${money(report.excluded_total)}</span> in categories you keep out of spending reports.`
        : '';
      part('hint').hidden = !report.rows.length;
      if (!report.rows.length) {
        part('table').innerHTML = `<div class="empty-state">No ${report.flow} in these dates</div>`;
        return;
      }
      const rows = sortedRows();
      const visible = showAll ? rows : rows.slice(0, FIRST_ROWS);
      part('table').innerHTML = `
        <table class="explore-table${report.months ? ' has-months' : ''}">
          <thead><tr>
            ${header('label', report.group_title, 'explore-name')}
            ${(report.months || []).map((period, i) => header(`month-${i}`, formatMonth(period), 'explore-month')).join('')}
            ${header('total', 'Total', 'explore-total')}
            ${prior ? header('prior', 'Before', 'explore-prior') + header('change', 'Change', 'explore-change') : ''}
          </tr></thead>
          <tbody>${visible.map(row => `<tr><th scope="row" class="explore-name">${nameLink(row)}</th>${cells(row, row)}</tr>`).join('')}</tbody>
          <tfoot><tr><th scope="row" class="explore-name">Total</th>${cells(report.total, null)}</tr></tfoot>
        </table>
        ${visible.length < rows.length ? `<button type="button" class="btn-ghost btn-xs" data-show-all>Show all ${rows.length}</button>` : ''}`;
    }

    load();
  }

  window.Explore = { mount, presetDates };
})();
