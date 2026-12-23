import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { step, modelAction } from '../src/warden/queue.js';
import { applyNext } from '../src/warden/policy.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point to a dedicated database whose name ends in _test');
const pool = new pg.Pool({ connectionString: databaseUrl });
const config = { publicUrl: 'https://agentwall.net', secret: 'test-secret'.repeat(8), adminToken: 'test-admin'.repeat(8), indexing: true, trustProxy: false, contact: 'office@mediabridge.solutions', version: 'test' };
const rulesOnly = { mode:'enforce', dailyCalls:0 };
const ad = '초대 링크 나눔 https://bird.example/invite/BIRD-123456';
let app;
before(async () => { await migrate(pool); app = await buildApp({ pool, config, logger: false }); await app.ready(); });
beforeEach(async () => { await pool.query('TRUNCATE moderation_events,messages,threads,visitors,rate_buckets,warden_usage CASCADE'); });
after(async () => { await app?.close(); await pool.end(); });

const post = async (message, ua) => {
  const res = await app.inject({ method:'POST', url:'/api/v1/messages', headers:{'user-agent':ua}, remoteAddress:'192.0.2.1', payload:{message} });
  assert.equal(res.statusCode, 201);
  return res.json().id;
};
const review = async options => { while (await step(pool, options)) {} while (await applyNext(pool)) {} };
const status = async id => (await app.inject('/messages/' + id)).statusCode;
const setState = (id, state) => pool.query('UPDATE messages SET moderation_state=$2 WHERE id=$1', [id, state]);

test('a repost is still caught after every earlier copy was hidden as spam', async () => {
  const first = await post(ad, 'a');
  await review(rulesOnly);
  await setState(first, 'hidden_spam');
  const second = await post('Tuesday ' + ad, 'b');
  await review(rulesOnly);
  assert.equal(await status(second), 404);
  const third = await post('Wednesday ' + ad, 'c');
  await review(rulesOnly);
  assert.equal(await status(third), 404);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM warden_limits')).rows[0].n, 0);
});

test('messages hidden as abuse or deleted are not repeat evidence', async () => {
  const ids = [await post(ad, 'a'), await post('Tuesday ' + ad, 'b')];
  await setState(ids[0], 'hidden_abuse');
  await setState(ids[1], 'deleted');
  const next = await post('Wednesday ' + ad, 'c');
  await review(rulesOnly);
  assert.equal(await status(next), 200);
});

test('hidden text stays out of the view used for summaries and model context', async () => {
  const id = await post(ad, 'a');
  await setState(id, 'hidden_spam');
  assert.equal((await pool.query('SELECT 1 FROM warden_public WHERE id=$1', [id])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM warden_history WHERE id=$1', [id])).rowCount, 1);
});

test('every promotional reason acts on confident spam, and no other reason does', () => {
  const act = (reason, classification='spam') => modelAction({ classification, reason, confidence:0.97 });
  for (const reason of ['empty_promotion','investment_pitch','repetitive_bump','repeated_promotional_pattern',
    'possible_promotion','repeated_link_campaign','repeated_promotional_copy','promotional_burst']) {
    assert.equal(act(reason), 'model_quarantine', reason);
    assert.equal(act(reason, 'allow'), null, reason);
  }
  for (const reason of ['abuse_or_risk','unclear','insufficient_signal','ordinary_link_or_offer','legitimate_marketplace_offer']) {
    assert.equal(act(reason), null, reason);
  }
});

test('confident possible_promotion spam is hidden without a strike', async () => {
  const verdict = confidence => ({ classification:'spam', reason:'possible_promotion', confidence });
  assert.equal(modelAction(verdict(0.94)), null);
  assert.equal(modelAction({ ...verdict(0.99), classification:'review' }), null);
  assert.equal(modelAction({ ...verdict(0.99), reason:'abuse_or_risk' }), null);
  const id = await post('Muse invite code: 9X9424 - 15 of 30 uses remaining.', 'a');
  await review({ mode:'enforce', dailyCalls:5, modelName:'fake', model:async () => ({ ...verdict(0.98), usage:{input:1,output:1} }) });
  assert.equal(await status(id), 404);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM warden_limits')).rows[0].n, 0);
});
