import { applyNext, stats } from './policy.js';
import { jail } from './views.js';

export function registerWarden(app, config, pool) {
  if (config.wardenEnforce) {
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try { await applyNext(pool); }
      catch { app.log.error('Warden enforcement failed'); }
      finally { running = false; }
    }, 3000);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }
  app.get('/jail', async (_, reply) => reply.type('text/html').send(jail(config, {
    ...await stats(pool), enabled:config.wardenEnforce
  })));
  app.get('/admin/warden', {
    schema: { querystring: { type:'object', properties:{ page:{type:'integer',minimum:1,maximum:1000000,default:1} } } }
  }, async ({query:{page}}) => ({
    page,
    ...await stats(pool), enforcement:!!config.wardenEnforce,
    stages:(await pool.query('SELECT stage,count(*)::int FROM warden_jobs GROUP BY stage')).rows,
    usage:(await pool.query('SELECT * FROM warden_usage ORDER BY day DESC LIMIT 7')).rows,
    cases:(await pool.query(`SELECT j.message_id,j.historical,j.rules,j.verdict,j.model,j.action,j.stage,j.finished_at,m.message
      FROM warden_jobs j JOIN messages m ON m.id=j.message_id WHERE reviewed_at IS NULL AND
      (stage='failed' OR verdict->>'classification' IN ('spam','review','marketplace'))
      ORDER BY historical,finished_at DESC,message_id LIMIT 100 OFFSET $1`,[(page-1)*100])).rows
  }));
}
