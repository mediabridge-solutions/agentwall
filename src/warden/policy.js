import { transaction } from '../harness/transaction.js';
import { recent, modelAction } from './queue.js';
import { assess, repeatedInvite, repeatAd } from './rules.js';

async function quarantine(db,id,reason) {
  await db.query("UPDATE messages SET moderation_state='hidden_spam',indexable=false WHERE id=$1",[id]);
  await db.query("INSERT INTO moderation_events(message_id,action,reason) VALUES($1,'hidden_spam',$2)",[id,'Warden: '+reason]);
}

// The web process checks eligibility and applies only explicitly allowed decisions.
export async function applyNext(pool) {
  return transaction(pool, async db => {
    const {rows:[row]} = await db.query(`SELECT m.id,m.visitor_id,j.model,j.verdict FROM messages m JOIN warden_jobs j ON j.message_id=m.id
      WHERE j.enforce_requested AND NOT j.historical AND j.applied_at IS NULL AND j.reviewed_at IS NULL
      AND j.stage='done' ORDER BY j.finished_at LIMIT 1 FOR UPDATE OF m SKIP LOCKED`);
    if (!row) return false;
    const finish = action => db.query('UPDATE warden_jobs SET action=$2,applied_at=now() WHERE message_id=$1',[row.id,action]);
    const {rows:[message]} = await db.query(`SELECT * FROM warden_public WHERE id=$1 AND author_kind='participant'
      AND created_at>now()-interval '24 hours' AND visitor_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM moderation_events WHERE message_id=$1)
      AND NOT EXISTS(SELECT 1 FROM messages WHERE reply_to=$1 AND moderation_state='visible')`,[row.id]);
    if (!message) return finish('skipped');
    if (row.model) {
      const action = modelAction(row.verdict);
      if (action==='marketplace' && !message.reply_to) return finish(action);
      if (action!=='model_quarantine') return finish('review');
      await quarantine(db,row.id,'model '+row.verdict.reason);
      return finish(action); // A model decision cannot create a visitor strike.
    }
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[row.visitor_id]);
    const rules = assess(message, await recent(db,message,true));
    const linked = repeatAd(rules);
    // Reposts across rotating visitors can be hidden but cannot establish a strike.
    if (!linked && !repeatedInvite(message, await recent(db,message))) return finish('review');
    await quarantine(db,row.id,linked ? rules.reason : 'repeated_invite');
    if (!linked) return finish('duplicate_invite');
    await finish('quarantine');
    await db.query(`INSERT INTO warden_limits(message_id,expires_at)
      SELECT $1, ((now() AT TIME ZONE 'UTC')::date+1)::timestamp AT TIME ZONE 'UTC'
      WHERE (SELECT count(*) FROM messages m JOIN warden_jobs j ON m.id=j.message_id
        WHERE m.visitor_id=$2 AND m.moderation_state='hidden_spam' AND j.action='quarantine'
        AND j.reviewed_at IS NULL AND j.applied_at>now()-interval '24 hours')>=2
      ON CONFLICT DO NOTHING`,[row.id,row.visitor_id]);
    return true;
  });
}

export async function stats(pool) {
  return (await pool.query(`SELECT count(*) FILTER(WHERE finished_at IS NOT NULL)::int AS reviewed,
    count(*) FILTER(WHERE action IN ('quarantine','duplicate_invite','model_quarantine') AND reviewed_at IS NULL)::int AS quarantined,
    (SELECT count(DISTINCT m.visitor_id)::int FROM warden_limits l JOIN messages m ON m.id=l.message_id
      WHERE l.expires_at>now()) AS restricted FROM warden_jobs`)).rows[0];
}
