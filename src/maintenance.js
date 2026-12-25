import pg from 'pg';
import { Store } from './store.js';
import { rollupVisitors } from './analytics.js';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  // Snapshot aggregates before detailed request events and visitor records expire.
  try { await new Store(pool).snapshot(new Date().toISOString().slice(0, 10)); } catch (error) { console.error('Observatory snapshot failed', error.code || error.message); }
  // Without this day's totals the expiring events would be lost, so a failure must stop the job.
  await rollupVisitors(pool);
  await pool.query('DELETE FROM write_tokens WHERE expires_at<now()');
  await pool.query("DELETE FROM rate_buckets WHERE expires_at<now()-interval '1 day'");
  await pool.query("DELETE FROM request_events WHERE created_at<now()-interval '30 days'");
  await pool.query("DELETE FROM visitors WHERE last_seen_at<now()-interval '30 days'");
  await pool.query("DELETE FROM page_signals WHERE created_at<now()-interval '30 days'");
  // Contact details on requests are kept only while needed: erased 90 days after resolution.
  await pool.query("UPDATE requests SET contact=NULL WHERE contact IS NOT NULL AND resolved_at<now()-interval '90 days'");
  console.log('Retention maintenance complete');
} finally { await pool.end(); }
