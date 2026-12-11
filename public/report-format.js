/* Small helpers shared by the report tables on the Reports page. */
'use strict';

window.ReportFormat = (function () {
  function esc(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function money(n) {
    return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Dates are plain YYYY-MM-DD strings, worked out in UTC so no timezone can shift a day.
  // As with Date.UTC, month 0 is January and day 0 is the last day of the month before.
  function day(year, month, date) {
    return new Date(Date.UTC(year, month, date)).toISOString().slice(0, 10);
  }

  function formatDay(value) {
    return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }

  function formatMonth(period) {
    return new Date(`${period}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  function monthRange(period) {
    const [year, month] = period.split('-').map(Number);
    return { from: day(year, month - 1, 1), to: day(year, month, 0) };
  }

  async function getJson(url) {
    const res = await fetch(url);
    if (res.status === 401) { window.location.replace('login.html'); throw new Error('Session expired'); }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    return res.json();
  }

  // An amount that opens Transactions on the rows behind it.
  function amountLink(value, params) {
    return `<a href="transactions.html?${esc(new URLSearchParams(params))}"><span class="fp-amount">${money(value)}</span></a>`;
  }

  return { esc, money, day, formatDay, formatMonth, monthRange, getJson, amountLink };
})();
