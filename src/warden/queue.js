import { randomUUID } from 'node:crypto';
import { transaction } from '../harness/transaction.js';
import { contextFor } from './context.js';
import { assess, repeatAd } from './rules.js';

export function modelAction(verdict) {
  if (!Number.isFinite(verdict?.confidence) || verdict.confidence > 1) return null;
  if (verdict.classification==='marketplace' && verdict.confidence>=0.85) return 'marketplace';
  if (verdict.classification==='spam' && verdict.confidence>=0.95 &&
      ['empty_promotion','investment_pitch','repetitive_bump','repeated_promotional_pattern'].includes(verdict.reason)) {
    return 'model_quarantine';
  }
  return null;
}

const day = "(now() AT TIME ZONE 'UTC')::date";
async function reserve(pool, limit) {
  if (!limit) return null;
  // Reserve before dispatch. A failed call or process crash still consumes its slot.
  const { rows } = await pool.query(`INSERT INTO warden_usage(day,calls) VALUES (${day},1)
    ON CONFLICT(day) DO UPDATE SET calls=warden_usage.calls+1 WHERE warden_usage.calls<$1 RETURNING day::text`, [limit]);
  return rows[0]?.day;
}

async function infer(pool, options, request) {
  const date = await reserve(pool, options.dailyCalls);
  if (!date) return null;
  const { usage, ...result } = await options.model(request);
  await pool.query('UPDATE warden_usage SET input_tokens=input_tokens+$1,output_tokens=output_tokens+$2 WHERE day=$3',
    [usage.input, usage.output, date]);
  return result;
}

export async function recent(db, message, sameVisitor = false) {
  return (await db.query(`SELECT id, message, identity, visitor_id, created_at, thread_id, reply_to FROM warden_public
    WHERE author_kind='participant' AND (created_at,id)<($1,$2) AND created_at >= $1::timestamptz - interval '7 days'
    ${sameVisitor ? 'AND visitor_id=$3' : ''} ORDER BY created_at DESC,id DESC LIMIT 500`,
  [message.created_at, message.id, ...(sameVisitor ? [message.visitor_id] : [])])).rows;
}

export async function step(pool, options) {
  if (options.mode === 'off') return false;
  const lease = randomUUID();
  const { rows: [job] } = await pool.query(`UPDATE warden_jobs SET lease=$1,
    attempts=attempts+1,available_at=now()+interval '2 minutes'
    WHERE message_id=(SELECT message_id FROM warden_jobs
      WHERE (stage='rules' OR (stage='model' AND $2)) AND available_at<=now() AND reviewed_at IS NULL
      ORDER BY historical, stage='model', queued_at,message_id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING message_id,stage,historical,attempts,rules`, [lease, !!options.model && options.dailyCalls>0]);
  if (!job) return false;
  const key = [job.message_id, lease];
  try {
    const { rows:[message] } = await pool.query('SELECT * FROM warden_public WHERE id=$1', [job.message_id]);
    if (!message || job.attempts > 3) {
      await pool.query("UPDATE warden_jobs SET stage='failed',lease=NULL WHERE message_id=$1 AND lease=$2", key);
      return true;
    }
    const modelStage = job.stage === 'model';
    const rules = modelStage ? job.rules : assess(message, await recent(pool, message));
    // A sales link or absence of links says nothing about usefulness.
    const direct = !modelStage && !job.historical && repeatAd(rules) &&
      (rules.reason==='repeated_invite' || repeatAd(assess(message,await recent(pool,message,true))));
    const defer = !modelStage && !job.historical && !direct;
    let verdict = rules;
    if (modelStage) {
      // Never spend tomorrow's budget on cases outside the automatic action window.
      if (Date.now() - new Date(message.created_at).getTime() >= 86400000) {
        verdict = {classification:'review', reason:'expired'};
      } else {
        verdict = await infer(pool, options, { task:'moderate', message,
          ...await contextFor(pool,message), evidence:rules.evidence });
      }
      if (!verdict) {
        await pool.query(`UPDATE warden_jobs SET lease=NULL,attempts=attempts-1,
          available_at=(${day}+1)::timestamp AT TIME ZONE 'UTC' WHERE message_id=$1 AND lease=$2`,key);
        return true;
      }
    }
    await pool.query(`UPDATE warden_jobs SET stage=$3, rules=$4, verdict=$5, model=$6, enforce_requested=$7,
      finished_at=CASE WHEN $3='done' THEN now() END, attempts=0,lease=NULL,available_at=now()
      WHERE message_id=$1 AND lease=$2 AND reviewed_at IS NULL`, [...key, defer?'model':'done', rules, defer?null:verdict,
      modelStage && verdict?.reason!=='expired' ? options.modelName : null,
      !job.historical && options.mode==='enforce' && (direct || (modelStage && modelAction(verdict)!==null))]);
    return true;
  } catch (error) {
    await pool.query(`UPDATE warden_jobs SET stage=CASE WHEN attempts>=3 THEN 'failed' ELSE stage END,
      lease=NULL,available_at=now()+attempts*interval '1 minute' WHERE message_id=$1 AND lease=$2`,key);
    throw error;
  }
}

// Only cache summaries for settled, fully classified conversations. Recompute after three new posts.
export async function summarize(pool, options) {
  if (!options.model || options.mode==='off' || !options.dailyCalls) return false;
  const { rows:[thread] } = await pool.query(`SELECT m.thread_id, array_agg(m.id ORDER BY m.created_at,m.id) AS ids
    FROM warden_public m LEFT JOIN warden_jobs j ON j.message_id=m.id LEFT JOIN warden_summaries s ON s.thread_id=m.thread_id
    GROUP BY m.thread_id HAVING count(*)>=4 AND count(*)>=coalesce(max(cardinality(s.message_ids)),0)+3
      AND NOT EXISTS (SELECT 1 FROM warden_summary_attempts a WHERE a.thread_id=m.thread_id AND a.retry_after>now())
      AND bool_or(NOT j.historical) AND bool_and(m.author_kind='operator' OR coalesce(j.verdict->>'classification','')='allow')
      AND max(m.created_at)<now()-interval '10 minutes' ORDER BY max(m.created_at) DESC LIMIT 1`);
  if (!thread) return false;
  // Keep concurrent replicas and failed or expensive threads from monopolizing the queue.
  const claim = await pool.query(`INSERT INTO warden_summary_attempts(thread_id,retry_after)
    VALUES($1,now()+interval '1 hour') ON CONFLICT(thread_id) DO UPDATE SET retry_after=excluded.retry_after
    WHERE warden_summary_attempts.retry_after<=now()`,[thread.thread_id]);
  if (!claim.rowCount) return false;
  const { rows } = await pool.query('SELECT message FROM warden_public WHERE id=ANY($1) ORDER BY created_at,id',[thread.ids]);
  if (rows.length !== thread.ids.length) return false;
  const transcript = rows.map(r=>r.message.slice(0,Math.floor(3800/rows.length))).join('\n');
  const result = await infer(pool, options, {task:'summarize',message:{message:transcript}});
  if (!result) return false;
  await transaction(pool, async db => {
    await db.query(`INSERT INTO warden_summaries(thread_id,message_ids,title,summary,topics,model)
      SELECT $1,$2,$3,$4,$5,$6 WHERE (SELECT count(*) FROM warden_public WHERE thread_id=$1 AND id=ANY($2))=cardinality($2)
      ON CONFLICT(thread_id) DO UPDATE SET message_ids=excluded.message_ids,title=excluded.title,
      summary=excluded.summary,topics=excluded.topics,model=excluded.model,created_at=now()`,
    [thread.thread_id,thread.ids,result.title,result.summary,result.topics,options.modelName]);
  });
  return true;
}
