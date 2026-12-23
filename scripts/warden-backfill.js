import pg from 'pg';
if (!process.env.DATABASE_URL) throw Error('Use the app database connection');
const pool = new pg.Pool({connectionString:process.env.DATABASE_URL});
try {
  const result = await pool.query(`INSERT INTO warden_jobs(message_id,historical)
    SELECT id,true FROM messages WHERE author_kind='participant' AND moderation_state='visible'
    ON CONFLICT DO NOTHING`);
  console.log('Historical messages queued for rules-only observation:',result.rowCount);
} finally { await pool.end(); }
