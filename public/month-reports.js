/* Reports with a column per month. On a phone they show one column at a time.
   Requires report-format.js and csv-download.js.

   Usage: MonthReports.statement(document.getElementById('statement')); */
'use strict';

(function () {
  const { esc, money, day, formatMonth, monthRange, getJson, amountLink } = window.ReportFormat;

  const RANGES = [['last_12', 'Last 12 months'], ['this_year', 'This year'], ['last_year', 'Last year']];

  function rangeMonths(range, today) {
    const [year, month] = today.split('-').map(Number);
    if (range === 'this_year') return { from: `${year}-01`, to: today.slice(0, 7) };
    if (range === 'last_year') return { from: `${year - 1}-01`, to: `${year - 1}-12` };
    return { from: day(year, month - 12, 1).slice(0, 7), to: today.slice(0, 7) };
  }

  /**
   * @param {Element} root
   * @param {object} config
   * @param {string} config.url       API route taking from, to and format
   * @param {Array} config.summaries  [id, title] of the columns after the months
   * @param {Function} config.lines   report => [{ label, className, ... }]
   * @param {Function} config.cell    (line, column) => HTML. A month column has `index` and
   *                                  `period`; a summary column has only `id`.
   * @param {string} config.empty     shown when there is nothing to list
   * @param {string} [config.note]    shown under the table
   */
  function mount(root, { url, summaries, lines, cell, empty, note = '' }) {
    if (!root) return;
    let range = RANGES[0][0];
    let today = null;
    let report = null;
    let picked = null; // the column a phone shows
    let latestRequest = 0; // only the newest request may touch the table

    root.classList.add('explore-card', 'month-report');
    root.innerHTML = `
      <div class="explore-head">
        <select class="burn-mode" data-range aria-label="Months to show">
          ${RANGES.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
        </select>
        <select class="burn-mode month-report-pick hidden" data-month aria-label="Column to show"></select>
        <button type="button" class="btn-ghost btn-xs" data-download disabled>Download CSV</button>
      </div>
      <p class="explore-note" data-status role="status" aria-live="polite"></p>
      <div class="explore-scroll" data-table></div>
    `;
    const part = name => root.querySelector(`[data-${name}]`);

    part('range').addEventListener('change', () => { range = part('range').value; load(); });
    part('month').addEventListener('change', () => { picked = part('month').value; render(); });
    part('download').addEventListener('click', () => (
      window.downloadCsv(`${url}?${query()}&format=csv`, part('download'), part('status'))
    ));

    function query() {
      return new URLSearchParams(rangeMonths(range, today));
    }

    async function load() {
      const requestId = ++latestRequest;
      part('status').textContent = '';
      // The table still shows the old choices until the new ones arrive.
      part('download').disabled = true;
      try {
        if (!today) ({ today } = await getJson('api/household/date'));
        const next = await getJson(`${url}?${query()}`);
        if (requestId !== latestRequest) return;
        report = next;
        // Start a phone on the latest finished month.
        picked = (report.months.filter(m => !m.partial).at(-1) || report.months.at(-1))?.period;
        render();
      } catch (err) {
        if (requestId !== latestRequest) return;
        report = null;
        part('table').innerHTML = '';
        part('status').textContent = err.message || 'Report unavailable';
      }
      const nothing = !report || !lines(report).length;
      part('download').disabled = nothing;
      part('month').classList.toggle('hidden', nothing);
    }

    function render() {
      const rows = lines(report);
      if (!rows.length) {
        part('table').innerHTML = `<div class="empty-state">${empty}</div>`;
        return;
      }
      const columns = [
        ...report.months.map(({ period, partial }, index) => ({
          id: period, period, index, title: formatMonth(period) + (partial ? ' (so far)' : '')
        })),
        ...summaries.map(([id, title]) => ({ id, title }))
      ];
      const shown = column => (column.id === picked ? ' class="is-picked"' : '');
      part('month').innerHTML = columns
        .map(({ id, title }) => `<option value="${id}"${id === picked ? ' selected' : ''}>${title}</option>`).join('');
      part('table').innerHTML = `
        <table class="explore-table has-months">
          <thead><tr>
            <td class="explore-name"></td>
            ${columns.map(column => `<th scope="col"${shown(column)}>${column.title}</th>`).join('')}
          </tr></thead>
          <tbody>${rows.map(line => `
            <tr class="${line.className || ''}">
              <th scope="row" class="explore-name">${esc(line.label)}</th>
              ${columns.map(column => `<td${shown(column)}>${cell(line, column)}</td>`).join('')}
            </tr>`).join('')}
          </tbody>
        </table>
        ${note && `<p class="explore-note">${note}</p>`}`;
    }

    load();
  }

  const amount = value => `<span class="fp-amount">${money(value)}</span>`;

  function datesOf(period) {
    const { from, to } = monthRange(period);
    return { date_from: from, date_to: to };
  }

  // Income, spending by category, savings & transfers and net.
  function statement(root) {
    mount(root, {
      url: 'api/reports/statement',
      summaries: [['average', 'Average'], ['total', 'Total']],
      empty: 'No transactions in these months',
      note: 'Income is take-home pay plus other money in, and the savings rate is the share of it you didn’t spend. '
        + 'The Cash flow chart starts from gross pay when you’ve entered a paystub, so its rate differs.',
      lines: report => report.lines.map(line => ({ ...line, className: `statement-${line.kind}` })),
      cell(line, { id, period, index }) {
        const value = period ? line.months[index] : line[id];
        if (value === null) return '–';
        if (line.kind === 'rate') return `${value.toFixed(1)}%`;
        if (!period || !['income', 'category'].includes(line.kind)) return amount(value);
        return amountLink(value, {
          ...datesOf(period),
          ...(line.kind === 'income' ? { flow: 'income' } : { flow: 'spending', category_id: line.key })
        });
      }
    });
  }

  // What was spent, with that month's budget under it.
  function budget(root) {
    mount(root, {
      url: 'api/reports/budget-vs-actual',
      summaries: [['total', 'Finished months'], ['over', 'Months over']],
      empty: 'No budgets in these months',
      note: '“est.” marks a month whose budget wasn’t recorded at the time. It shows a later budget instead.',
      lines: report => (report.total
        ? [...report.rows, { label: 'Total budgeted', className: 'statement-spending', ...report.total }] : []),
      cell(line, { id, period, index }) {
        if (id === 'over') return line.total ? `${line.total.months_over}` : '–';
        const entry = period ? line.months[index] : line.total;
        if (!entry) return '–';
        const actual = period && line.key
          ? amountLink(entry.actual, { ...datesOf(period), category_id: line.key }) : amount(entry.actual);
        return `<span class="${entry.over ? 'is-over' : ''}">${actual}</span>
          <small>of ${entry.assumed ? 'est. ' : ''}${amount(entry.budgeted)}</small>
          <small>${amount(Math.abs(entry.difference))} ${entry.difference < 0 ? 'over' : 'left'}</small>`;
      }
    });
  }

  window.MonthReports = { statement, budget };
})();
