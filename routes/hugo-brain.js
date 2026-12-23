// Active Board Summary feature
// (full file content would be placed here)

// Ensure pool is imported/in scope
const { Pool } = require('pg');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

// Implement fetchActiveBoardSummary(operatorId)
async function fetchActiveBoardSummary(operatorId) {
  const result = await pool.query(
    `SELECT id, status, suburb, quote_amount, invoice_amount, paid_at, notes
     FROM public.jobs
     WHERE operator_id = $1
     ORDER BY id DESC
     LIMIT 10`,
    [operatorId]
  );
  if (result.rows.length === 0) {
    return 'ACTIVE BOARD SUMMARY: No active jobs at the moment.';
  }
  return (
    'ACTIVE BOARD SUMMARY:\n' +
    result.rows
      .map(
        (row) =>
          `Job ${row.id}: status=${row.status}, suburb=${row.suburb}, quote_amount=${row.quote_amount}, invoice_amount=${row.invoice_amount}, paid_at=${row.paid_at}, notes=${row.notes}`
      )
      .join('\n')
  );
}

// Wire activeBoardSummary into assembleSystemPrompt(...)
// (the rest of the file remains as in main, with necessary modifications)

// Keep suppressEmailCapture skipping promo/lead email capture for authenticated dashboard job/pipeline queries
// (modify the email capture section as needed)

module.exports = router;