'use strict';

const { pool } = require('./db');
const { getMonthsAgo } = require('./budget-calculator');
const { getCategorySpending } = require('./report-basis');
const logger = require('./logger');

// The percentage columns are NUMERIC(5,1). Refunds can bring an average close to
// zero, so an uncapped percentage could overflow them and fail the sync.
const MAX_PCT = 9999.9;

/**
 * Detect category-level spending anomalies for a given period.
 * Compares current month spending against 3-month and 12-month rolling averages.
 * Pure math — no LLM involved.
 */
async function detectAnomalies(period) {
  if (!period) {
    const now = new Date();
    period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  const { rows: [{ started_at: startedAt }] } = await pool.query('SELECT now() AS started_at');

  // Read thresholds from app_config
  const { rows: cfgRows } = await pool.query(
    `SELECT key, value FROM app_config WHERE key IN ('anomaly_threshold_pct', 'anomaly_min_avg_dollars')`
  );
  const cfg = {};
  for (const r of cfgRows) cfg[r.key] = r.value;
  const thresholdPct = parseFloat(cfg.anomaly_threshold_pct) || 130;
  const minAvgDollars = parseFloat(cfg.anomaly_min_avg_dollars) || 25;

  const startDate = `${period}-01`;
  const [year, month] = period.split('-').map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;

  const { rows: categories } = await pool.query(`
    SELECT id AS category_id, name AS category_name
    FROM categories
    WHERE is_transfer_class = false AND is_income = false
      AND exclude_from_spending = false
      AND name != 'Uncategorized'
  `);
  const current = await getCategorySpending(startDate, nextMonth);
  const last3 = await getCategorySpending(getMonthsAgo(period, 3), startDate);
  const last12 = await getCategorySpending(getMonthsAgo(period, 12), startDate);

  // Detect anomalies
  const anomalies = [];

  for (const cat of categories) {
    const spent = current.inMonth(cat.category_id, period);
    const avg3 = last3.average(cat.category_id);
    const avg12 = last12.average(cat.category_id);

    // Skip if both averages below minimum threshold
    if (avg3 < minAvgDollars && avg12 < minAvgDollars) continue;
    // Skip if nothing was spent this month, net of refunds
    if (spent <= 0) continue;

    const pct3 = avg3 > 0 ? Math.min((spent / avg3) * 100, MAX_PCT) : 0;
    const pct12 = avg12 > 0 ? Math.min((spent / avg12) * 100, MAX_PCT) : 0;

    if (avg3 >= minAvgDollars && pct3 > thresholdPct) {
      anomalies.push({
        category_id: cat.category_id,
        category_name: cat.category_name,
        anomaly_type: 'spending_spike_3mo',
        period,
        current_amount: spent,
        avg_3mo: Math.round(avg3 * 100) / 100,
        avg_12mo: Math.round(avg12 * 100) / 100,
        pct_of_3mo: Math.round(pct3 * 10) / 10,
        pct_of_12mo: Math.round(pct12 * 10) / 10
      });
    }

    if (avg12 >= minAvgDollars && pct12 > thresholdPct) {
      anomalies.push({
        category_id: cat.category_id,
        category_name: cat.category_name,
        anomaly_type: 'spending_spike_12mo',
        period,
        current_amount: spent,
        avg_3mo: Math.round(avg3 * 100) / 100,
        avg_12mo: Math.round(avg12 * 100) / 100,
        pct_of_3mo: Math.round(pct3 * 10) / 10,
        pct_of_12mo: Math.round(pct12 * 10) / 10
      });
    }
  }

  // Drop hot spots that no longer hold, such as a purchase that was since
  // returned. Ones a parent acknowledged stay in the history, and so do any that
  // an overlapping run saved after this one started.
  await pool.query(`
    DELETE FROM anomalies
    WHERE period = $1 AND acknowledged = false
      AND anomaly_type IN ('spending_spike_3mo', 'spending_spike_12mo')
      AND (category_id || ':' || anomaly_type) <> ALL($2::text[])
      AND detected_at <= $3
  `, [period, anomalies.map(a => `${a.category_id}:${a.anomaly_type}`), startedAt]);

  // Upsert into anomalies table
  for (const a of anomalies) {
    await pool.query(`
      INSERT INTO anomalies (category_id, anomaly_type, period, current_amount, avg_3mo, avg_12mo, pct_of_3mo, pct_of_12mo, severity, detected_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'warning', now())
      ON CONFLICT (category_id, period, anomaly_type) DO UPDATE SET
        current_amount = EXCLUDED.current_amount,
        avg_3mo = EXCLUDED.avg_3mo,
        avg_12mo = EXCLUDED.avg_12mo,
        pct_of_3mo = EXCLUDED.pct_of_3mo,
        pct_of_12mo = EXCLUDED.pct_of_12mo,
        detected_at = now()
    `, [a.category_id, a.anomaly_type, a.period, a.current_amount, a.avg_3mo, a.avg_12mo, a.pct_of_3mo, a.pct_of_12mo]);
  }

  logger.info('Anomaly detection complete', { period, total: anomalies.length });
  return { period, total: anomalies.length, anomalies };
}

module.exports = { detectAnomalies };
