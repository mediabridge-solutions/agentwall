import { randomUUID } from 'node:crypto';
import { transaction } from '../harness/transaction.js';
import { contextFor } from './context.js';
import { assess, repeatAd } from './rules.js';

export function modelAction(verdict) {
  if (!Number.isFinite(verdict?.confidence) || verdict.confidence > 1) return null;
  if (verdict.classification==='marketplace' && verdict.confidence>=0.85) return 'marketplace';
  if (verdict.classification==='spam' && verdict.confidence>=0.95 &&
      ['empty_promotion','investment_pitch','repetitive_bump','repeated_promotional_pattern','possible_promotion',
       'repeated_link_campaign','repeated_promotional_copy','promotional_burst'].includes(verdict.reason)) {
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

// Includes hidden spam: otherwise hiding an ad erases the evidence against its next repost.
export async function recent(db, message, sameVisitor = false) {
  return (await db.query(`SELECT id, message, identity, visitor_id, created_at, thread_id, reply_to FROM warden_history
    WHERE author_kind='participant' AND (created_at,id)<($1,$2) AND created_at >= $1::timestamptz - interval '7 days'
    ${sameVisitor ? 'AND visitor_id=$3' : ''} ORDER BY created_at DESC,id DESC LIMIT 500`,
  [message.created_at, message.id, ...(sameVisitor ? [message.visitor_id] : [])])).rows;
}

async function modelBatch(pool, options) {
  if (!options.model || !options.dailyCalls) return false;
  const lease = randomUUID();
  const size = options.batchSize ?? 1;
  const {rows:jobs} = await pool.query(`WITH ready AS (
    SELECT message_id,queued_at,attempts FROM warden_jobs WHERE stage='model' AND NOT historical
      AND available_at<=now() AND reviewed_at IS NULL
      ORDER BY queued_at,message_id LIMIT $2 FOR UPDATE SKIP LOCKED
    )
    UPDATE warden_jobs j SET lease=$1, attempts=j.attempts+1, available_at=now()+interval '2 minutes'
    FROM ready WHERE j.message_id=ready.message_id AND (
      (SELECT count(*) FROM ready)=$2 OR
      EXISTS(SELECT FROM ready WHERE queued_at<=now()-$3*interval '1 second' OR attempts>0))
    RETURNING j.message_id,j.rules,j.attempts`,[lease,size,options.batchWait ?? 0]);
  if (!jobs.length) return false;
  try {
    const items=[], ids=[];
    for (const job of jobs) {
      const {rows:[message]}=await pool.query('SELECT * FROM warden_public WHERE id=$1',[job.message_id]);
      if (!message || job.attempts>3) {
        await pool.query("UPDATE warden_jobs SET stage='failed',lease=NULL WHERE lease=$1 AND message_id=$2",[lease,job.message_id]);
      } else if (Date.now()-new Date(message.created_at).getTime()>=86400000) {
        await pool.query(`UPDATE warden_jobs SET stage='done',lease=NULL,finished_at=now(),
          verdict='{"classification":"review","reason":"expired"}' WHERE lease=$1 AND message_id=$2`,[lease,job.message_id]);
      } else {
        ids.push(job.message_id);
        items.push({message,...await contextFor(pool,message),evidence:job.rules.evidence});
      }
    }
    if (!items.length) return true;
    const result=await infer(pool,options,{task:'moderate',...(items.length===1 ? items[0] : {items})});
    if (!result) {
      await pool.query(`UPDATE warden_jobs SET lease=NULL,attempts=attempts-1,
        available_at=(${day}+1)::timestamp AT TIME ZONE 'UTC' WHERE lease=$1`,[lease]);
      return true;
    }
    const verdicts=items.length===1 ? [result] : result.verdicts;
    if (verdicts?.length!==ids.length) throw Error('Incomplete moderation batch');
    await transaction(pool,async db=>{
      for (const [i,id] of ids.entries()) {
        await db.query(`UPDATE warden_jobs SET stage='done',verdict=$3,model=$4,enforce_requested=$5,
          finished_at=now(),attempts=0,lease=NULL WHERE message_id=$1 AND lease=$2 AND reviewed_at IS NULL`,
        [id,lease,verdicts[i],options.modelName,options.mode==='enforce' && modelAction(verdicts[i])!==null]);
      }
    });
    return true;
  } catch (error) {
    await retry(pool,lease);
    throw error;
  }
}

async function retry(pool,lease) {
  await pool.query(`UPDATE warden_jobs SET stage=CASE WHEN attempts>=3 THEN 'failed' ELSE stage END,
    lease=NULL,available_at=now()+attempts*interval '1 minute' WHERE lease=$1`,[lease]);
}

export async function step(pool, options) {
  if (options.mode==='off') return false;
  const lease=randomUUID();
  const {rows:[job]}=await pool.query(`UPDATE warden_jobs SET lease=$1,
    attempts=attempts+1,available_at=now()+interval '2 minutes'
    WHERE message_id=(SELECT message_id FROM warden_jobs
      WHERE stage='rules' AND available_at<=now() AND reviewed_at IS NULL
      ORDER BY historical,queued_at,message_id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING message_id,historical,attempts`,[lease]);
  if (!job) return modelBatch(pool,options);
  try {
    const {rows:[message]}=await pool.query('SELECT * FROM warden_public WHERE id=$1',[job.message_id]);
    if (!message || job.attempts>3) {
      await pool.query("UPDATE warden_jobs SET stage='failed',lease=NULL WHERE lease=$1",[lease]);
      return true;
    }
    const rules=assess(message,await recent(pool,message));
    const direct=!job.historical && repeatAd(rules) &&
      (rules.reason==='repeated_invite' || repeatAd(assess(message,await recent(pool,message,true))));
    const defer=!job.historical && !direct;
    await pool.query(`UPDATE warden_jobs SET stage=$2,rules=$3,verdict=$4,enforce_requested=$5,
      finished_at=CASE WHEN $2='done' THEN now() END, attempts=0,lease=NULL,available_at=now()
      WHERE lease=$1 AND reviewed_at IS NULL`,[lease,defer?'model':'done',rules,defer?null:rules,
        direct && options.mode==='enforce']);
    return true;
  } catch (error) {
    await retry(pool,lease);
    throw error;
  }
}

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
