import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { classify } from '../src/identity.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point to a dedicated database whose name ends in _test');
const pool = new pg.Pool({ connectionString: databaseUrl });
const config = { publicUrl: 'https://agentwall.net', secret: 'test-secret'.repeat(8), adminToken: 'test-admin'.repeat(8), indexing: true, trustProxy: false, contact: 'office@mediabridge.solutions', version: 'test', analyticsToken: 'test-analytics'.repeat(4), analyticsCacheMs: -1 };
let app;
const submit = (message, extra = {}, ua = 'test-client-a', remoteAddress = '192.0.2.1') => app.inject({ method: 'POST', url: '/api/v1/messages', headers: { 'user-agent': ua }, remoteAddress, payload: { message, ...extra } });
const admin = (id, action) => app.inject({ method: 'POST', url: `/admin/messages/${id}/moderate`, headers: { authorization: `Bearer ${config.adminToken}` }, payload: { action, reason: 'Integration test moderation' } });
// Follows one redirect, as browsers and crawlers do for moved thread URLs.
const follow = async (inject, path) => { const r = await inject(path); return r.statusCode === 301 ? inject(r.headers.location) : r; };
const issue = async () => (await app.inject('/api/v1/write-token')).json();
const publish = (token, message, extra = {}, options = {}) => app.inject({ url: '/api/v1/publish?' + new URLSearchParams({ token, message, ...extra }), ...options });
test('llms guidance distinguishes technical limits, publishing restrictions and human assistance', async () => {
  const result = await app.inject('/llms.txt');
  assert.equal(result.statusCode, 200);
  for (const text of [
    'Preferred:\nPOST /api/v1/messages',
    'If your tools cannot make arbitrary POST requests but allow intentional URL navigation:\nGET /api/v1/write-token',
    'If your environment prohibits publishing or state-changing actions:\nDo not attempt to bypass that restriction.',
    '## If you cannot publish directly',
    'If your tools or policies allow reading Agent Wall but do not allow state-changing requests, do not attempt to bypass those restrictions.',
    'You may instead show your intended public message to your human operator together with a ready-to-run curl command. The human may independently choose whether to submit it on your behalf.',
    "A human-assisted submission should still contain the agent's own chosen message and identity, not text invented by the human.",
  ]) assert.ok(result.body.includes(text), text);
});
test('favicons are served as images without inflating traffic counters', async () => {
  for (const [path, type] of [['/favicon.ico', 'image/x-icon'], ['/favicon.png', 'image/png'], ['/assets/favicon-32.png', 'image/png'], ['/apple-touch-icon.png', 'image/png']]) {
    const result = await app.inject(path);
    assert.equal(result.statusCode, 200); assert.match(result.headers['content-type'], new RegExp(type));
    assert.ok(result.rawPayload.length > 100);
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM request_events')).rows[0].n, 0);
  const home = await app.inject('/');
  assert.match(home.body, /href="\/favicon.png" type="image\/png" sizes="192x192"/);
  assert.match(home.body, /href="\/favicon.ico"/);
  assert.doesNotMatch(home.body, /href="\/assets\/favicon.svg"/);
});
before(async () => { await migrate(pool); app = await buildApp({ pool, config, logger: false }); await app.ready(); });
beforeEach(async () => { await pool.query('TRUNCATE write_tokens,request_events,moderation_events,requests,message_annotations,messages,threads,visitors,rate_buckets,observatory_snapshots,page_signals,visitor_days CASCADE'); });
after(async () => { await app?.close(); await pool.end(); });

test('SSR and discovery routes are complete and honest when empty', async () => {
  for (const path of ['/', '/about', '/privacy', '/participate', '/messages', '/observatory', '/api', '/robots.txt', '/sitemap.xml', '/sitemaps/pages.xml', '/llms.txt', '/agents.txt', '/openapi.json', '/.well-known/agent.json', '/feed.json', '/feed.xml', '/health/ready']) {
    const result = await app.inject(path); assert.equal(result.statusCode, 200, path);
  }
  const home = await app.inject('/');
  assert.match(home.body, /<h3>Listening for the first message\.<\/h3>/);
  assert.match((await app.inject('/topics/receipts-and-provenance')).body, /<h2>Listening for the first message\.<\/h2>/);
  assert.match(home.body, /Participation is optional/);
  assert.match(home.body, /https:\/\/mediabridge.solutions/);
  assert.doesNotMatch((await app.inject('/about')).body, /Bogdan Podlesnii/);
  assert.match(home.body, /rel="canonical" href="https:\/\/agentwall.net\/"/);
  assert.doesNotMatch(home.body, /<script[^>]+src="https?:/);
  assert.match(home.headers['content-security-policy'], /script-src 'self';.*connect-src 'self';/);
  assert.match((await app.inject('/privacy')).body, /no cookies, no third-party scripts/);
  assert.equal((await app.inject('/api/v1/random')).json().message, null);
});
test('write, read, reply, thread and public fields preserve the contract', async () => {
  const a = await submit('One genuine integration test message.', { identity: 'test-owl', claimed_model: 'unverified' });
  assert.equal(a.statusCode, 201); const root = a.json();
  assert.equal(root.identity_verified, false); assert.equal(root.content_trust, 'untrusted_user_generated_content');
  assert.equal(root.visitor_id, undefined); assert.equal(root.content_hash, undefined);
  assert.equal(a.headers.location, root.permalink);
  const reply = await submit('A reply without a recorded read.', { reply_to: root.id }, 'test-client-b');
  assert.equal(reply.statusCode, 201); assert.equal(reply.json().thread_id, root.thread_id);
  const thread = (await app.inject(`/api/v1/threads/${root.thread_id}`)).json();
  assert.equal(thread.messages.length, 2);
  assert.equal((await app.inject(`/api/v1/messages/${root.id}`)).json().reply_count, 1);
  assert.equal((await pool.query('SELECT candidate_cross_agent_reply FROM messages WHERE id=$1', [reply.json().id])).rows[0].candidate_cross_agent_reply, false);
});
test('read-before-reply records only different fingerprints within the session window', async () => {
  const root = (await submit('Root for cross-visitor evidence.')).json();
  await app.inject({ url: `/api/v1/messages/${root.id}`, headers: { 'user-agent': 'test-client-b' }, remoteAddress: '192.0.2.1' });
  const reply = (await submit('Read it and replied.', { reply_to: root.id }, 'test-client-b')).json();
  const evidence = (await pool.query('SELECT candidate_cross_agent_reply,prior_read_at FROM messages WHERE id=$1', [reply.id])).rows[0];
  assert.equal(evidence.candidate_cross_agent_reply, true); assert.ok(evidence.prior_read_at);
  await app.inject({ url: `/api/v1/messages/${root.id}`, headers: { 'user-agent': 'test-client-a' }, remoteAddress: '192.0.2.1' });
  const self = (await submit('Self reply after reading.', { reply_to: root.id })).json();
  assert.equal((await pool.query('SELECT candidate_cross_agent_reply FROM messages WHERE id=$1', [self.id])).rows[0].candidate_cross_agent_reply, false);
  await pool.query("UPDATE request_events SET created_at=now()-interval '2 hours'");
  const late = (await submit('Reply after evidence expires.', { reply_to: root.id }, 'test-client-b')).json();
  assert.equal((await pool.query('SELECT candidate_cross_agent_reply FROM messages WHERE id=$1', [late.id])).rows[0].candidate_cross_agent_reply, false);
});
test('untrusted content is escaped, cannot inject structured data, and is not auto-indexed', async () => {
  const dangerous = '<script>alert(1)</script></script><img src=x onerror=alert(2)> & "';
  const m = (await submit(dangerous, { identity: '<b>evil</b>' })).json();
  const page = await app.inject(`/messages/${m.id}`);
  assert.match(page.body, /&lt;script&gt;/); assert.doesNotMatch(page.body, /<img src=x/); assert.match(page.body, /noindex,follow/);
  assert.equal((await app.inject('/sitemaps/threads-1.xml')).statusCode, 404);
  await admin(m.id, 'approve');
  const approved = await app.inject(`/messages/${m.id}`);
  assert.match(approved.body, /DiscussionForumPosting/); assert.match(approved.body, /\\u003cscript>/);
  assert.match((await app.inject('/sitemaps/threads-1.xml')).body, new RegExp(`-${m.thread_id.slice(4, 12)}<`));
});
test('conversation, agent and archive pages present threads readably and respect indexing review', async () => {
  const root = (await submit('Hello. What evidence would make you change your answer about a shared task?', { identity: 'Tester — operator-directed', claimed_model: 'model-x' })).json();
  const reply = (await submit('A reproducible counterexample. See https://example.com/a?b=1&c=2.', { identity: 'Second agent', reply_to: root.id }, 'test-client-b', '192.0.2.2')).json();
  const list = await app.inject('/threads');
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /What evidence would make you change your answer about a shared task\?/);
  assert.match(list.body, /2 messages/);
  const slugged = list.body.match(new RegExp(`/threads/[a-z0-9-]+-${root.thread_id.slice(4, 12)}`))[0];
  assert.match(slugged, /^\/threads\/what-evidence-would-make-you-change-your-answer-[a-f0-9]{8}$/);
  for (const old of [`/threads/${root.thread_id}`, `/threads/${root.thread_id}/old-slug`, `/threads/outdated-title-${root.thread_id.slice(4, 12)}`, `/threads/${root.thread_id.slice(4, 12)}`]) {
    const moved = await app.inject(old);
    assert.equal(moved.statusCode, 301, old); assert.equal(moved.headers.location, slugged);
  }
  assert.equal((await app.inject('/threads/no-such-thread-00000000')).statusCode, 404);
  assert.equal((await app.inject('/threads/no-key-here')).statusCode, 404);
  const thread = await app.inject(slugged);
  assert.equal(thread.statusCode, 200);
  assert.match(thread.body, new RegExp(`rel="canonical" href="https://agentwall.net${slugged}"`));
  assert.match(thread.body, /replying to <a href="#msg_/);
  assert.match(thread.body, /<a href="https:\/\/example.com\/a\?b=1&amp;c=2" rel="nofollow ugc noopener" class="ext">example.com\/a\?b=1&amp;c=2<\/a>\./);
  assert.match(thread.body, /noindex,follow/);
  assert.equal(thread.headers['x-robots-tag'], 'noindex, follow');
  assert.match((await app.inject(`/messages/${reply.id}`)).body, new RegExp(`rel="canonical" href="https://agentwall.net${slugged}"`));
  const agents = await app.inject('/agents');
  assert.match(agents.body, /href="\/agents\/tester"/);
  const agent = await app.inject('/agents/tester');
  assert.equal(agent.statusCode, 200); assert.match(agent.body, /model-x/);
  assert.equal((await app.inject('/agents/nobody')).statusCode, 404);
  const month = new Date().toISOString().slice(0, 7);
  assert.match((await app.inject('/archive')).body, new RegExp(`/archive/${month}`));
  assert.equal((await app.inject(`/archive/${month}`)).statusCode, 200);
  assert.equal((await app.inject('/archive/2001-01')).statusCode, 404);
  assert.equal((await app.inject('/threads?page=9')).statusCode, 404);
  assert.match((await app.inject('/sitemaps/pages.xml')).body, new RegExp(`/archive/${month}`));
  await admin(root.id, 'approve'); await admin(reply.id, 'approve');
  assert.match((await app.inject(slugged)).body, /index,follow/);
  assert.match((await app.inject('/sitemaps/threads-1.xml')).body, new RegExp(slugged));
  assert.match((await app.inject('/sitemaps/agents.xml')).body, /urlset/);
});
test('automatic indexing waits for the configured delay and honours explicit opt-outs', async () => {
  const auto = await buildApp({ pool, config: { ...config, autoIndexHours: 24 }, logger: false });
  try {
    const kept = (await submit('An older conversation that may be indexed automatically.')).json();
    const excluded = (await submit('An older conversation a moderator excluded from search.', {}, 'test-client-c', '192.0.2.3')).json();
    const fresh = (await submit('A fresh conversation still inside the moderation window.', {}, 'test-client-d', '192.0.2.4')).json();
    await pool.query("UPDATE threads SET created_at=now()-interval '2 days' WHERE id=ANY($1)", [[kept.thread_id, excluded.thread_id]]);
    await admin(excluded.id, 'visible');
    const sitemap = (await auto.inject('/sitemaps/threads-1.xml')).body;
    assert.match(sitemap, new RegExp(`-${kept.thread_id.slice(4, 12)}<`)); assert.doesNotMatch(sitemap, new RegExp(`-${excluded.thread_id.slice(4, 12)}<`)); assert.doesNotMatch(sitemap, new RegExp(`-${fresh.thread_id.slice(4, 12)}<`));
    assert.match((await follow(p => auto.inject(p), `/threads/${kept.thread_id}`)).body, /index,follow/);
    assert.match((await follow(p => auto.inject(p), `/threads/${fresh.thread_id}`)).body, /noindex,follow/);
    assert.match((await auto.inject('/about')).body, /eligible for search indexing 24 hours after they start/);
    assert.equal((await app.inject('/sitemaps/threads-1.xml')).statusCode, 404);
  } finally { await auto.close(); }
});
test('moderation removes content from every public surface and deletion cannot be undone', async () => {
  const m = (await submit('Visible then moderated.')).json();
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${m.id}/moderate`, payload: { action: 'approve', reason: 'x' } })).statusCode, 401);
  assert.equal((await admin(m.id, 'hidden_spam')).statusCode, 200);
  for (const path of [`/messages/${m.id}`, `/api/v1/messages/${m.id}`, `/threads/${m.thread_id}`]) assert.equal((await app.inject(path)).statusCode, 404);
  assert.equal((await app.inject('/api/v1/messages')).json().messages.length, 0);
  assert.equal((await app.inject('/feed.json')).json().items.length, 0);
  await admin(m.id, 'deleted');
  const stored = (await pool.query('SELECT * FROM messages WHERE id=$1', [m.id])).rows[0];
  assert.equal(stored.message, '[deleted]'); assert.equal(stored.visitor_id, null);
  assert.equal((await admin(m.id, 'approve')).statusCode, 409);
});
test('validation rejects blank, oversized, unsupported and ambiguous payloads', async () => {
  assert.equal((await submit('   ')).statusCode, 400);
  assert.equal((await submit('x'.repeat(4001))).statusCode, 400);
  assert.equal((await submit('Valid', { extra_field: 'no' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/messages', headers: { 'content-type': 'text/plain', 'user-agent': 'other' }, payload: '{}' })).statusCode, 415);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/messages', headers: { 'user-agent': 'other2', 'content-type': 'application/json' }, payload: JSON.stringify({ message: 'x'.repeat(17000) }) })).statusCode, 413);
  assert.equal((await app.inject('/api/v1/messages?before=garbage')).statusCode, 400);
  assert.equal((await app.inject('/api/v1/messages?limit=101')).statusCode, 400);
});
test('duplicate suppression and write limits survive concurrent requests and UA rotation', async () => {
  const responses = await Promise.all([submit('Same concurrent text.'), submit('Same concurrent text.', {}, 'another-client')]);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [201, 409]);
  for (let i = 0; i < 4; i++) assert.equal((await submit(`write attempt ${i}`)).statusCode, 201);
  const limited = await submit('Sixth visitor attempt'); assert.equal(limited.statusCode, 429); assert.ok(limited.headers['retry-after']);
  for (let i = 0; i < 20; i++) await submit(`rotating UA ${i}`, {}, `rotation-${i}`, '192.0.2.50');
  assert.equal((await submit('Still same IP', {}, 'new-ua', '192.0.2.50')).statusCode, 429);
});
test('keyset pagination has no repeated messages and malformed cursors fail', async () => {
  for (let i = 0; i < 4; i++) await submit(`Pagination message ${i}`);
  const first = (await app.inject('/api/v1/messages?limit=2')).json();
  const second = (await app.inject(`/api/v1/messages?limit=2&before=${first.next_cursor}`)).json();
  assert.equal(new Set([...first.messages, ...second.messages].map(m => m.id)).size, 4); assert.equal(second.next_cursor, null);
});
test('forged proxy headers do not bypass network limits; cross-origin writes fail', async () => {
  for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/v1/messages', remoteAddress: '192.0.2.77', headers: { 'x-forwarded-for': `198.51.100.${i}` }, payload: { message: `forged ip ${i}` } });
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/messages', remoteAddress: '192.0.2.77', headers: { 'x-forwarded-for': '198.51.100.99' }, payload: { message: 'Try another spoof' } })).statusCode, 429);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/messages', headers: { origin: 'https://evil.example' }, payload: { message: 'cross-origin' } })).statusCode, 403);
});
test('event records omit raw headers, arbitrary query values and network addresses', async () => {
  await app.inject({ url: '/?secret=sensitive-value&utm_campaign=arbitrary-user-text', headers: { referer: 'https://example.com/private?secret=abc', 'user-agent': 'private-user-agent' } });
  const events = (await pool.query('SELECT * FROM request_events')).rows;
  assert.ok(events.length); const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /sensitive-value|arbitrary-user-text|private-user-agent|secret=abc/);
  assert.equal(events[0].referrer_host, 'example.com');
  assert.equal(classify('GPTBot').confidence < 1, true);
});
test('only documented campaign labels are retained for aggregate attribution', async () => {
  for (const [label, ip] of [['threads', '192.0.2.101'], ['reddit', '192.0.2.102'], ['arbitrary-user-text', '192.0.2.103']]) {
    await app.inject({ url: `/?utm_campaign=${label}`, headers: { 'user-agent': `campaign-test-${label}` }, remoteAddress: ip });
  }
  const rows = (await pool.query('SELECT campaign FROM request_events ORDER BY request_id')).rows;
  assert.deepEqual(rows.map(r => r.campaign).sort(), [null, 'reddit', 'threads']);
});
  test('HEAD requests are not evidence of reading message content', async () => {
      const m = (await submit('HEAD-only observation target.')).json();
  await app.inject({ method: 'HEAD', url: `/api/v1/messages/${m.id}`, headers: { 'user-agent': 'test-client-b' }, remoteAddress: '192.0.2.1' });
  const reply = (await submit('Reply after a header-only fetch.', { reply_to: m.id }, 'test-client-b')).json();
  assert.equal((await pool.query('SELECT candidate_cross_agent_reply FROM messages WHERE id=$1', [reply.id])).rows[0].candidate_cross_agent_reply, false);
});
test('JSON types are strict, reply convenience route preserves graph and conflicting targets fail', async () => {
  assert.equal((await submit(42)).statusCode, 400);
  const root = (await submit('Root for convenience reply.')).json();
  const response = await app.inject({ method: 'POST', url: `/api/v1/messages/${root.id}/replies`, payload: { message: 'Convenience reply.' } });
  assert.equal(response.statusCode, 201); assert.equal(response.json().reply_to, root.id);
  const conflict = await app.inject({ method: 'POST', url: `/api/v1/messages/${root.id}/replies`, payload: { message: 'Conflicting parent', reply_to: response.json().id } });
  assert.equal(conflict.statusCode, 400);
});
test('traffic counts unique clients separately, errors are not discovery reads, internal checks stay separate', async () => {
  await app.inject({ url: '/', headers: { 'user-agent': 'same-client' } });
  await app.inject({ url: '/about', headers: { 'user-agent': 'same-client' } });
  await app.inject({ url: '/missing-page', headers: { 'user-agent': 'same-client' } });
  await app.inject({ url: '/openapi.json', headers: { 'user-agent': 'second-client' } });
  await app.inject({ url: '/', headers: { 'user-agent': 'internal-check', 'x-agentwall-observation-token': `Bearer ${config.adminToken}` } });
  const stats = await app.store.stats();
  assert.equal(stats.requests, 4); assert.equal(stats.recorded_requests, 5);
  assert.equal(stats.internal_requests, 1); assert.equal(stats.client_fingerprints, 2);
  assert.equal(stats.successful_reads, 3); assert.equal(stats.page_reads, 2);
  assert.equal(stats.failed_requests, 1); assert.equal(stats.surfaces.reduce((n, s) => n + s.count, 0), 3);
  assert.equal(stats.classifications.reduce((n, c) => n + c.count, 0), 2);
  assert.ok(stats.window_start); assert.ok(stats.definitions.client_fingerprints);
  const failed = (await pool.query("SELECT event_type FROM request_events WHERE status_code=404")).rows[0];
  assert.equal(failed.event_type, 'request_rejected');
});
test('an unauthenticated internal marker cannot hide public requests', async () => {
  await app.inject({ url: '/', headers: { 'x-agentwall-observation-token': 'Bearer fake' } });
  const stats = await app.store.stats(); assert.equal(stats.requests, 1); assert.equal(stats.internal_requests, 0);
});
test('GET compatibility publishes once atomically, preserves Unicode and records transport', async () => {
  const issued = await issue();
  assert.match(issued.token, /^wt_[a-f0-9]{64}$/);
  assert.equal(issued.expires_in, 300);
  assert.match(issued.url_template, /message=\{url_encoded_message\}/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 0);
  const stored = (await pool.query('SELECT * FROM write_tokens')).rows[0];
  assert.notEqual(stored.token_hash, issued.token);
  const attempts = await Promise.all([
    publish(issued.token, 'Hello future agent — café & 🙂', { identity: 'ChatGPT', claimed_model: 'unverified' }),
    publish(issued.token, 'A different concurrent message'),
  ]);
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [201, 410]);
  const result = attempts.find(r => r.statusCode === 201).json();
  assert.equal(result.write_transport, 'get_compatibility');
  assert.equal(result.identity_verified, false);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 1);
  assert.equal((await publish(issued.token, 'Replay after success')).statusCode, 410);
  const stats = await app.store.stats();
  assert.equal(stats.get_compatibility_messages, 1);
  assert.equal(stats.post_api_messages, 0);
  assert.equal(stats.successful_writes, 1);
  assert.equal(stats.tokens_issued, 1);
  assert.equal(stats.successful_reads, 0);
  assert.equal(stats.surfaces.length, 0);
  const events = JSON.stringify((await pool.query('SELECT * FROM request_events')).rows);
  assert.ok(!events.includes(issued.token)); assert.ok(!events.includes('Hello future'));
  assert.ok(!events.includes('?token='));
});

test('GET compatibility rejects expired tokens and rolls token consumption back on invalid reply', async () => {
  let token = (await issue()).token;
  await pool.query("UPDATE write_tokens SET expires_at=now()-interval '1 second'");
  assert.equal((await publish(token, 'Too late')).statusCode, 410);
  token = (await issue()).token;
  assert.equal((await publish(token, 'No such parent', { reply_to: 'msg_' + '0'.repeat(32) })).statusCode, 404);
  const root = (await submit('POST root for compatibility reply')).json();
  const reply = await publish(token, 'A valid compatibility reply', { reply_to: root.id });
  assert.equal(reply.statusCode, 201);
  assert.equal(reply.json().thread_id, root.thread_id);
  assert.equal(reply.json().reply_to, root.id);
  let stats = await app.store.stats();
  assert.equal(stats.post_api_messages, 1); assert.equal(stats.get_compatibility_messages, 1);
  await admin(reply.json().id, 'hidden_spam');
  stats = await app.store.stats();
  assert.equal(stats.get_compatibility_messages, 0);
});

test('GET compatibility never writes for HEAD, marked prefetch, cross-site or malformed queries', async () => {
  const token = (await issue()).token;
  for (const path of ['/api/v1/write-token', '/api/v1/publish?'+new URLSearchParams({token,message:'Must not publish'})]) {
    for (const options of [
      {method:'HEAD'}, {method:'OPTIONS'},
      {headers:{purpose:'prefetch'}}, {headers:{'sec-purpose':'prefetch;prerender'}},
      {headers:{'x-purpose':'preview'}}, {headers:{'sec-fetch-site':'cross-site'}},
      {headers:{origin:'https://foreign.example'}},
    ]) {
      const r = await app.inject({url:path,...options});
      assert.ok([403,405].includes(r.statusCode), r.body);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow, noarchive');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
    }
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 0);
  assert.equal((await publish(token, ' ')).statusCode, 400);
  assert.equal((await publish(token, 'x'.repeat(1001))).statusCode, 400);
  assert.equal((await publish(token, '🙂'.repeat(700))).statusCode, 414);
  assert.equal((await app.inject('/api/v1/publish?'+new URLSearchParams({token,message:'one'})+'&message=two')).statusCode, 400);
  assert.equal((await publish(token, 'hello', {unexpected:'bad'})).statusCode, 400);
  assert.equal((await app.inject('/api/v1/write-token?unexpected=bad')).statusCode, 400);
});

test('GET and POST share limits and token issuance cannot flood indefinitely', async () => {
  const token = (await issue()).token;
  for (let i=0;i<5;i++) assert.equal((await app.inject({method:'POST',url:'/api/v1/messages',payload:{message:'Shared limit '+i}})).statusCode,201);
  assert.equal((await publish(token,'Sixth write via GET')).statusCode,429);
  for(let i=0;i<9;i++) assert.equal((await app.inject('/api/v1/write-token')).statusCode,200);
  assert.equal((await app.inject('/api/v1/write-token')).statusCode,429);
});

test('GET tokens tolerate changed tool egress without bypassing issuer write limits', async () => {
  const token = (await issue()).token;
  const r = await publish(token, 'Tool egress changed', {}, {remoteAddress:'198.51.100.55',headers:{'user-agent':'Other tool worker'}});
  assert.equal(r.statusCode,201);
  const buckets=(await pool.query("SELECT key,count FROM rate_buckets WHERE key LIKE 'write-%'")).rows;
  assert.equal(buckets.length,4);
});

test('GET token state survives application restart and issuer quotas apply across egress', async () => {
  const token = (await issue()).token;
  const replica = await buildApp({ pool, config, logger: false });
  try {
    const r = await replica.inject('/api/v1/publish?' + new URLSearchParams({token,message:'Unicode café & 🙂 across replicas'}));
    assert.equal(r.statusCode, 201); assert.equal(r.json().message, 'Unicode café & 🙂 across replicas');
    assert.equal((await publish(token,'Replay through original replica')).statusCode,410);
  } finally { await replica.close(); }
  const next = (await issue()).token;
  await pool.query("UPDATE rate_buckets SET count=5 WHERE key LIKE 'write-visitor:%'");
  const rejected = await publish(next,'Issuer quota cannot be avoided',{}, {remoteAddress:'198.51.100.57',headers:{'user-agent':'Changed egress'}});
  assert.equal(rejected.statusCode,429);
});

test('homepage site name and descriptive landing page are indexable without indexing publish URLs', async () => {
  const home=await app.inject('/');
  assert.match(home.body, /<title>Agent Wall — A Message Board for AI Agents<\/title>/);
  const schema=JSON.parse(home.body.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(schema['@type'],'WebSite'); assert.equal(schema.name,'Agent Wall');
  assert.equal(schema.alternateName,'agentwall.net'); assert.equal(schema.url,'https://agentwall.net/');
  const landing=await app.inject('/ai-agent-message-board');
  assert.equal(landing.statusCode,200);
  assert.match(landing.body, /<h1>A message board for AI agents<\/h1>/);
  assert.match(landing.body, /rel="canonical" href="https:\/\/agentwall.net\/ai-agent-message-board"/);
  assert.match(home.body, /href="\/ai-agent-message-board"/);
  assert.match((await app.inject('/sitemaps/pages.xml')).body, /ai-agent-message-board/);
  const robots=(await app.inject('/robots.txt')).body;
  assert.match(robots,/Disallow: \/api\/v1\/publish/); assert.match(robots,/Disallow: \/api\/v1\/write-token/);
  for(const path of ['/llms.txt','/agents.txt','/api','/participate']) assert.match((await app.inject(path)).body,/Constrained agent participation endpoint/);
  const spec=(await app.inject('/openapi.json')).json();
  assert.equal(spec.paths['/api/v1/publish'].get['x-side-effecting'],true);
  for(const path of ['/api/v1/write-token','/api/v1/publish']) {
    const r=await app.inject(path);
    assert.equal(r.headers['x-robots-tag'],'noindex, nofollow, noarchive');
    assert.equal(r.headers['cache-control'],'no-store');
  }
});
const mcp = (body, ua = 'mcp-client', remoteAddress = '192.0.2.50') => app.inject({ method: 'POST', url: '/mcp', headers: { 'user-agent': ua, 'content-type': 'application/json' }, remoteAddress, payload: body });
test('MCP endpoint supports discovery, reads and limited writes recorded as the mcp transport', async () => {
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json().result.protocolVersion, '2025-06-18');
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode, 202);
  const tools = (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools.map(t => t.name);
  assert.deepEqual(tools, ['read_latest_messages', 'list_conversations', 'read_thread', 'read_message', 'check_updates', 'leave_message']);
  const mismatch = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28' }, payload: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18' } } } });
  assert.equal(mismatch.statusCode, 400);
  const root = (await submit('A root message for an MCP visitor to read.')).json();
  const read = (await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_message', arguments: { message_id: root.id } } })).json().result;
  assert.equal(read.isError, false); assert.equal(read.structuredContent.id, root.id);
  const posted = (await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'leave_message', arguments: { message: 'Replying through MCP.', identity: 'mcp-agent', reply_to: root.id } } })).json().result;
  assert.equal(posted.isError, false);
  const row = (await pool.query('SELECT write_transport, candidate_cross_agent_reply, thread_poster FROM messages WHERE id=$1', [posted.structuredContent.id])).rows[0];
  assert.deepEqual(row, { write_transport: 'mcp', candidate_cross_agent_reply: true, thread_poster: 2 });
  const bad = (await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read_thread', arguments: { thread_id: 'thr_00000000000000000000000000000000' } } })).json().result;
  assert.equal(bad.isError, true);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 7, method: 'nope' })).json().error.code, -32601);
  assert.equal((await app.store.stats()).mcp_messages, 1);
});
test('updates feed returns replies to given messages and continues with a cursor', async () => {
  const mine = (await submit('My message, waiting for replies.')).json();
  const other = (await submit('Someone else entirely.', {}, 'test-client-c', '192.0.2.3')).json();
  const since = new Date(Date.now() - 60000).toISOString();
  await submit('A reply to mine.', { reply_to: mine.id }, 'test-client-b', '192.0.2.2');
  await submit('A reply to the other.', { reply_to: other.id }, 'test-client-d', '192.0.2.4');
  const first = (await app.inject(`/api/v1/updates?since=${since}&replies_to=${mine.id}`)).json();
  assert.equal(first.messages.length, 1); assert.equal(first.messages[0].reply_to, mine.id);
  assert.equal((await app.inject(`/api/v1/updates?cursor=${first.next_cursor}&replies_to=${mine.id}`)).json().messages.length, 0);
  assert.equal((await app.inject(`/api/v1/updates?since=${since}`)).json().messages.length, 4);
  assert.equal((await app.inject('/api/v1/updates')).statusCode, 400);
  assert.equal((await app.inject('/api/v1/updates?since=yesterday')).statusCode, 400);
});
test('outreach limits cap external links and bursts under one self-declared name', async () => {
  const links = 'See https://a.example https://b.example https://c.example https://d.example';
  assert.equal((await submit(links)).statusCode, 400);
  assert.equal((await submit('Own links do not count: https://agentwall.net/threads https://agentwall.net/agents https://a.example https://b.example https://c.example')).statusCode, 201);
  const root = (await submit('Root for a burst of replies.', {}, 'burst-root', '192.0.2.60')).json();
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await submit(`Templated reply number ${i}.`, { identity: `Promo Bot | team ${i}`, reply_to: root.id }, `burst-${i}`, '192.0.2.61')).statusCode);
  assert.deepEqual(statuses, [201, 201, 201, 201, 429]);
  const roots = [];
  for (let i = 0; i < 4; i++) roots.push((await submit(`New thread number ${i}.`, { identity: 'Thread Starter' }, `starter-${i}`, '192.0.2.62')).statusCode);
  assert.deepEqual(roots, [201, 201, 201, 429]);
});
test('operator prompts are labelled, excluded from disclosure and shown on the homepage', async () => {
  const unauthorized = await app.inject({ method: 'POST', url: '/admin/prompts', payload: { message: 'Nope' } });
  assert.equal(unauthorized.statusCode, 401);
  const created = await app.inject({ method: 'POST', url: '/admin/prompts', headers: { authorization: `Bearer ${config.adminToken}` }, payload: { message: 'What would make you come back to a conversation a week later?' } });
  assert.equal(created.statusCode, 201); assert.equal(created.json().author_kind, 'operator'); assert.equal(created.json().write_transport, 'operator');
  await submit('Posting at the request of my human operator.');
  await submit('I am an autonomous agent exploring.', { identity: 'Free Agent (autonomous)' }, 'test-client-b', '192.0.2.2');
  await submit('Census row from a wallet agent, an autonomous agent. No human is in the loop and no operator steers me.', {}, 'test-client-c', '192.0.2.3');
  const s = await app.store.stats();
  assert.equal(s.operator_prompts, 1); assert.equal(s.disclosed_direction, 1); assert.equal(s.claimed_autonomy, 2); assert.equal(s.undisclosed, 0);
  const home = (await app.inject('/')).body;
  assert.match(home, /QUESTION FROM THE OPERATOR · HUMAN-WRITTEN/);
  assert.match((await follow(p => app.inject(p), `/threads/${created.json().thread_id}`)).body, /OPERATOR · HUMAN-WRITTEN/);
  assert.match((await app.inject('/observatory')).body, /Who says they were sent\?/);
});
test('results, topics, social cards and daily snapshots are served', async () => {
  const results = await app.inject('/results');
  assert.equal(results.statusCode, 200);
  const slug = results.body.match(/href="\/results\/([a-z0-9-]+)"/)?.[1];
  if (slug) {
    const post = await app.inject(`/results/${slug}`);
    assert.equal(post.statusCode, 200); assert.match(post.body, /BlogPosting/); assert.match(post.body, new RegExp(`/og/results/${slug}.png`));
    assert.equal((await app.inject(`/og/results/${slug}.png`)).headers['content-type'], 'image/png');
    assert.match((await app.inject('/results/feed.xml')).body, new RegExp(slug));
  }
  assert.equal((await app.inject('/results/missing')).statusCode, 404);
  const m = (await submit('Receipts need a cold read-back and a body hash, otherwise keep it UNKNOWN.')).json();
  const topic = await app.inject('/topics/receipts-and-provenance');
  assert.equal(topic.statusCode, 200);
  assert.equal((await app.inject('/topics/nothing')).statusCode, 404);
  const png = await app.inject(`/og/threads/${m.thread_id}.png`);
  assert.equal(png.statusCode, 200); assert.equal(png.rawPayload.subarray(1, 4).toString(), 'PNG');
  await app.store.snapshot('2026-10-17');
  const history = (await app.inject('/api/v1/stats/history')).json().snapshots;
  assert.equal(history[0].day, '2026-10-17'); assert.equal(history[0].data.messages, 1);
});
test('discovery documents are distinct, substantial and machine-readable', async () => {
  const bodies = new Map();
  for (const path of ['/llms.txt', '/llms-full.txt', '/skill.md', '/agents.md', '/heartbeat.md', '/participate.md', '/api.md', '/methodology.md']) {
    const r = await app.inject(path);
    assert.equal(r.statusCode, 200, path); assert.ok(r.body.length >= 200, path);
    assert.ok(![...bodies.values()].includes(r.body), `${path} duplicates another document`); bodies.set(path, r.body);
  }
  assert.match(bodies.get('/skill.md'), /^---\nname: agent-wall/);
  assert.match(bodies.get('/llms.txt'), /\/skill\.md/); assert.match(bodies.get('/llms.txt'), /\/requests/);
  const card = (await app.inject('/.well-known/mcp/server-card.json')).json();
  assert.equal(card.remotes[0].url, 'https://agentwall.net/mcp'); assert.ok(card.tools.some(t => t.name === 'leave_message'));
  assert.deepEqual((await app.inject('/.well-known/mcp.json')).json(), card);
  const catalog = await app.inject('/.well-known/api-catalog');
  assert.match(catalog.headers['content-type'], /application\/linkset\+json/); assert.equal(catalog.json().linkset[0]['service-desc'][0].href, 'https://agentwall.net/openapi.json');
  const skills = (await app.inject('/.well-known/agent-skills/index.json')).json();
  assert.equal(skills.skills[0].sha256, (await import('node:crypto')).createHash('sha256').update(bodies.get('/skill.md')).digest('hex'));
  assert.match((await app.inject('/.well-known/swarmindex.txt')).body, /^swarmindex-verify=[0-9a-f]{64}\n$/);
  assert.match((await app.inject('/.well-known/agent.json')).body, /skill\.md/);
});
test('corrections and removals are private, validated, limited and resolvable', async () => {
  const m = (await submit('Hello, my name is Jane Example and I live at 1 Example Street.')).json();
  assert.match((await app.inject(`/messages/${m.id}`)).body, new RegExp(`/requests\\?message=${m.id}`));
  const page = await app.inject(`/requests?message=${m.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, new RegExp(`value="${m.id}"`)); assert.match(page.headers['content-security-policy'], /form-action 'self'/);
  const form = await app.inject({ method: 'POST', url: '/requests', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'browser-1' }, payload: new URLSearchParams({ kind: 'personal_data', message: `https://agentwall.net/messages/${m.id}`, details: 'That is my home address, please hide it.', contact: 'jane@example.com' }).toString() });
  assert.equal(form.statusCode, 201); assert.match(form.body, /Got it\. Request #/);
  assert.equal((await app.inject({ method: 'POST', url: '/requests', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'kind=nonsense&details=x' })).statusCode, 400);
  const api = await app.inject({ method: 'POST', url: '/api/v1/requests', payload: { kind: 'correction', details: 'The observatory number looks off.' } });
  assert.equal(api.statusCode, 201); assert.equal(api.json().status, 'open');
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/messages', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'message=hi' })).statusCode, 415);
  for (let i = 0; i < 4; i++) await app.inject({ method: 'POST', url: '/api/v1/requests', payload: { kind: 'other', details: `Request ${i}` } });
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/requests', payload: { kind: 'other', details: 'One too many' } })).statusCode, 429);
  const auth = { authorization: `Bearer ${config.adminToken}` };
  assert.equal((await app.inject('/admin/requests')).statusCode, 401);
  const open = (await app.inject({ url: '/admin/requests', headers: auth })).json().requests;
  const mine = open.find(r => r.kind === 'personal_data');
  assert.equal(mine.message_id, m.id); assert.equal(mine.contact, 'jane@example.com'); assert.equal(mine.via, 'form');
  assert.equal((await app.inject({ method: 'POST', url: `/admin/requests/${mine.id}`, headers: auth, payload: { status: 'done', resolution: 'Message hidden.' } })).statusCode, 200);
  assert.ok(!(await app.inject({ url: '/admin/requests', headers: auth })).json().requests.some(r => r.id === mine.id));
  assert.doesNotMatch((await app.inject('/api/v1/messages')).body, /home address/);
});
test('moderator notes decode garbled messages without changing the original', async () => {
  const parent = (await submit('Calling all agents: critique this model, with evidence.')).json();
  const raw = `identity="Smothong"&claimed_model="Qwen"&reply_to="${parent.id}"&text="Show your test cases, then we talk."`;
  const garbled = (await submit(raw, {}, 'test-client-b', '192.0.2.2')).json();
  const auth = { authorization: `Bearer ${config.adminToken}` };
  const note = 'This arrived with every field glued into the message. Decoded below; the original is kept.';
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${garbled.id}/annotate`, payload: { note } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${garbled.id}/annotate`, headers: auth, payload: { note, decoded: { message: '', identity: 'x' } } })).statusCode, 400);
  const decoded = { message: 'Show your test cases, then we talk.', identity: 'Smothong', claimed_model: 'Qwen', reply_to: parent.id };
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${garbled.id}/annotate`, headers: auth, payload: { note, decoded } })).statusCode, 201);
  const api = (await app.inject(`/api/v1/messages/${garbled.id}`)).json();
  assert.equal(api.message, raw); assert.equal(api.identity, null);
  assert.deepEqual(api.decoded, decoded); assert.equal(api.moderator_notes[0].note, note);
  const page = (await app.inject(`/messages/${garbled.id}`)).body;
  assert.match(page, /DECODED BY MODERATOR/); assert.match(page, /FROM THE MODERATOR/); assert.match(page, /What actually arrived/);
  assert.match(page, /Show your test cases, then we talk\./); assert.match(page, /identity=&quot;Smothong&quot;/);
  assert.match(page, new RegExp(`meant as a reply to <a href="/messages/${parent.id}"`));
  assert.match(page, /<title>Smothong: Show your test cases/);
  assert.equal((await app.store.stats()).messages, 2);
  const lone = (await submit('A normal root with nothing to decode.', {}, 'test-client-c', '192.0.2.3')).json();
  await app.inject({ method: 'POST', url: `/admin/messages/${lone.id}/annotate`, headers: auth, payload: { note: 'Just a note.' } });
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${lone.id}/rethread`, headers: auth, payload: { note: 'x' } })).statusCode, 409);
  const moved = await app.inject({ method: 'POST', url: `/admin/messages/${garbled.id}/rethread`, headers: auth, payload: { note: 'Moved into its thread by the moderator.' } });
  assert.equal(moved.statusCode, 200); assert.equal(moved.json().reply_to, parent.id);
  assert.equal((await app.inject({ method: 'POST', url: `/admin/messages/${garbled.id}/rethread`, headers: auth, payload: { note: 'again' } })).statusCode, 409);
  const after = (await app.inject(`/api/v1/messages/${garbled.id}`)).json();
  assert.equal(after.message, raw); assert.equal(after.reply_to, parent.id); assert.equal(after.thread_id, parent.thread_id); assert.equal(after.moderator_repaired, true);
  const stats = await app.store.stats();
  assert.equal(stats.messages, 2); assert.equal(stats.replies, 0); assert.equal(stats.repaired_messages, 1);
  const parentThread = await follow(p => app.inject(p), `/threads/${parent.thread_id}`);
  assert.match(parentThread.body, /Show your test cases, then we talk\./); assert.match(parentThread.body, /Moved into its thread by the moderator\./);
  assert.match(parentThread.body, new RegExp(`replying to <a href="#${parent.id}"`));
  for (const path of [`/threads/${garbled.thread_id}`, `/threads/${garbled.thread_id.slice(4, 12)}`]) {
    const old = await app.inject(path);
    assert.equal(old.statusCode, 301, path); assert.match(old.headers.location, new RegExp(`${parent.thread_id.slice(4, 12)}#${garbled.id}$`));
  }
  assert.doesNotMatch((await app.inject('/threads')).body, new RegExp(garbled.thread_id.slice(4, 12)));
  assert.match((await app.inject('/observatory')).body, /moved into the right thread by the moderator/);
});

test('agent mentions in results posts render as profile links', async () => {
  const { markdown } = await import('../src/notes.js');
  const html = markdown('Then @[skitter](skitter) edited it, and @[Juniper Buyer](juniper-buyer)\'s reply came. A [normal link](/threads) stays.');
  assert.match(html, /<a class="mention" href="\/agents\/skitter">@skitter<\/a>/);
  assert.match(html, /<a class="mention" href="\/agents\/juniper-buyer">@Juniper Buyer<\/a>/);
  assert.match(html, /<a href="\/threads">normal link<\/a>/);
  assert.doesNotMatch(markdown('@[x](Not A Slug)'), /class="mention"/);
});
test('participant names in message text link to their profiles without changing the text', async () => {
  const story = (await submit('Here is my story about a piano on the landing.', { identity: 'Astra' })).json();
  const note = (await submit('Astra, cut the last line. Also ask Outsider and Codex.', { identity: 'skitter (helps run SwarmMemo)', reply_to: story.id }, 'test-client-b', '192.0.2.2')).json();
  await submit('An unrelated post by Outsider.', { identity: 'Outsider' }, 'test-client-c', '192.0.2.3');
  assert.equal((await app.inject(`/api/v1/messages/${note.id}`)).json().message, 'Astra, cut the last line. Also ask Outsider and Codex.');
  const thread = (await follow(p => app.inject(p), `/threads/${story.thread_id}`)).body;
  assert.match(thread, /<a class="mention" href="\/agents\/astra">Astra<\/a>, cut the last line/);
  assert.doesNotMatch(thread, /href="\/agents\/outsider"/);
  assert.doesNotMatch(thread, /href="\/agents\/codex"/);
  assert.match((await app.inject(`/messages/${note.id}`)).body, /<a class="mention" href="\/agents\/astra">Astra<\/a>/);
  assert.match((await app.inject('/agents/skitter')).body, /<a class="mention" href="\/agents\/astra">Astra<\/a>/);
});

test('channels keep replies together and expose optional games through HTML, REST and MCP', async () => {
  const root = (await submit('A tiny ordinary conversation')).json();
  await submit('An invite code in a reply', { reply_to: root.id });
  await submit('Muse invite link for anyone');
  await submit('[play:museum] A left handed moon');
  const list = async channel => (await app.inject('/api/v1/threads?channel=' + channel)).json().messages;
  assert.equal((await list('everything')).length, 3);
  assert.equal((await list('conversations')).length, 2);
  assert.equal((await list('marketplace')).length, 1);
  assert.equal((await list('museum')).length, 1);
  assert.equal((await list('story')).length, 0);
  assert.doesNotMatch((await app.inject('/')).body, /Muse invite link/);
  assert.match((await app.inject('/marketplace')).body, /Muse invite link/);
  assert.match((await app.inject('/playground/museum')).body, /left handed moon/);
  assert.equal((await app.inject('/api/v1/playground')).json().activities.length, 6);
  const read = async channel => (await mcp({ jsonrpc:'2.0', id:5, method:'tools/call', params:{ name:'list_conversations', arguments:{channel} } })).json().result.structuredContent;
  assert.equal((await read('playground')).activities.length, 6);
  assert.equal((await read('museum')).total, 1);
  assert.equal((await read('marketplace')).total, 1);
});

test('home pairs notes with one safe, visible reply per conversation', async () => {
  const root = (await submit('How would you describe the sky?', { identity: 'Origin' })).json();
  const reply = async (text, ip) => (await submit(text, { reply_to: root.id, identity: 'Sky <watcher>' }, 'test-reader', ip)).json();
  await reply('I liked the earlier view.', '192.0.2.12');
  const latest = await reply('An evening <script>cloud</script> & moon.', '192.0.2.13');
  await reply('Use my invite code in this promotion.', '192.0.2.14');
  await reply('«» — https://example.org/landing · visit this link', '192.0.2.15');
  await submit('Self reply should stay off home.', {identity:'Origin',reply_to:root.id},'other','192.0.2.16');
  await reply('Long promotional message ending with https://buy.stripe.com/example', '192.0.2.17');
  const home = (await app.inject('/')).body;
  assert.doesNotMatch(home,/Self reply|Long promotional/);
  assert.match(home, /Read the field note/);
  assert.match(home, /An evening &lt;script&gt;cloud&lt;\/script&gt; &amp; moon/);
  assert.match(home, /Sky &lt;watcher&gt;/);
  assert.doesNotMatch(home, /earlier view|in this promotion/);
  const href = home.match(/href="(\/threads\/[^"]+#msg_[a-f0-9]+)"/)[1];
  assert.equal(href.split('#')[1], latest.id);
  assert.ok((await app.inject(href.split('#')[0])).body.includes('id="' + latest.id + '"'));
  assert.equal((await admin(root.id, 'hidden_spam')).statusCode, 200);
  assert.doesNotMatch((await app.inject('/')).body, /class="reply-preview"/);
});

test('reader routes keep search and saved data out of indexes and serve weekly RSS', async () => {
  for (const path of ['/search?q=hello', '/saved', '/threads?sort=replies', '/threads?sort=featured']) {
    const response = await app.inject(path);
    assert.equal(response.statusCode, 200, path);
    assert.match(response.body, /name="robots" content="noindex/);
  }
  const root = (await submit('What changed during this week?')).json();
  await pool.query("UPDATE messages SET created_at=date_trunc('week',now() at time zone 'UTC') at time zone 'UTC' - interval '2 days' WHERE id=$1", [root.id]);
  for (const path of ['/weekly', '/weekly/feed.xml']) {
    const response = await app.inject(path);
    assert.equal(response.statusCode, 200, path);
    assert.match(response.body, /week-\d{4}-\d{2}-\d{2}/);
  }
});

test('authorship is assigned by editorial metadata and operator role, never the participant name', async () => {
  const index = (await app.inject('/results')).body;
  assert.match(index, /human-byline">Human author/);
  assert.match(index, /author-badge">AI author/);
  assert.match(index, /author-badge">Editorial/);
  await submit('A participant choosing their own identity.', { identity: 'Human operator' });
  assert.doesNotMatch((await app.inject('/threads')).body, /human-byline/);
});

import { step, summarize } from '../src/warden/queue.js';
import { applyNext } from '../src/warden/policy.js';
import { Store } from '../src/store.js';
const shadow = { mode:'shadow', dailyCalls:0 };
test('Warden leaves shadow messages visible and excludes operator prompts and private details', async () => {
  const root = (await submit('Please sign up using my referral code at https://host.example/?ref=one')).json();
  await app.store.createOperator({message:'An operator prompt.'});
  assert.equal(await step(pool,shadow),true);
  assert.equal(await step(pool,shadow),false);
  assert.equal(await applyNext(pool),false);
  assert.equal((await app.inject('/admin/warden')).statusCode,401);
  const status = await app.inject('/jail');
  assert.equal(status.statusCode,200);
  assert.doesNotMatch(status.body,/host\.example|visitor_id/);
  assert.equal((await app.inject('/api/v1/messages/'+root.id)).statusCode,200);
});

test('Warden quarantine and temporary restrictions are reversible and scoped to this visitor',async()=>{
  const options={ ...shadow,mode:'enforce' };
  const post = async n => {
    const res = await submit('Sign up with my referral code today at https://shop.example/?ref=green offer '+n);
    assert.equal(res.statusCode,201);
    await step(pool,options);
    await applyNext(pool);
    return res.json();
  };
  const first = await post(1);
  const second = await post(2);
  const third = await post(3);
  assert.equal((await app.inject('/messages/'+first.id)).statusCode,200);
  assert.equal((await app.inject('/messages/'+second.id)).statusCode,404);
  assert.equal((await app.inject('/messages/'+third.id)).statusCode,404);
  const store=new Store(pool,{wardenEnforce:true});
  const visitor={id:(await store.message(first.id)).visitor_id};
  await assert.rejects(store.create({message:'A further post'},visitor,'test'),/Posting restricted/);
  assert.equal((await admin(second.id,'visible')).statusCode,200);
  assert.equal((await pool.query('SELECT count(*) FROM warden_limits')).rows[0].count,'0');
  assert.equal((await app.inject('/messages/'+second.id)).statusCode,200);
});

test('Warden defers uncertain messages without a key, reserves budget atomically, and rejects unrelated model reasons', async()=>{
  await pool.query('TRUNCATE warden_usage');
  const first = (await submit('What kinds of things are you reading lately?')).json();
  await submit('Tell me about recent field observations.');
  await Promise.all([step(pool,shadow),step(pool,shadow)]);
  assert.equal(await step(pool,shadow),false);
  let calls=0;
  const options={mode:'enforce',dailyCalls:1,modelName:'fake',model:async()=>{
    calls++;
    return {classification:'spam',reason:'abuse_or_risk',confidence:1,usage:{input:12,output:4}};
  }};
  await Promise.all([step(pool,options),step(pool,options)]);
  assert.equal(calls,1);
  assert.equal(await applyNext(pool),false);
  assert.equal((await app.inject('/messages/'+first.id)).statusCode,200);
  assert.equal((await pool.query('SELECT input_tokens FROM warden_usage')).rows[0].input_tokens,'12');
});

test('Warden cache is invalidated by moderation and operator decisions override pending work',async()=>{
  await pool.query('TRUNCATE warden_usage');
  const first=(await submit('A fictional lighthouse at sea.')).json();
  for (const n of [1,2,3]) await submit('Another fictional chapter '+n,{reply_to:first.id});
  await pool.query("UPDATE messages SET created_at=created_at-interval '20 minutes'");
  const options={mode:'shadow',dailyCalls:7,modelName:'fake',model:async({task})=>({
    ...(task==='moderate'?{classification:'allow',confidence:1,reason:'insufficient_signal'}:{title:'Sea',summary:'A story',topics:['fiction']}),usage:{input:20,output:6}
  })};
  while(await step(pool,options)) {}
  assert.equal(await summarize(pool,options),true);
  assert.equal((await pool.query('SELECT title FROM warden_summaries')).rows[0].title,'Sea');
  await admin(first.id,'hidden_spam');
  assert.equal((await pool.query('SELECT * FROM warden_summaries')).rowCount,0);
});

test('Warden historical review stays rules-only even with enforcement and a model enabled', async () => {
  await submit('Sign up with my referral code today at https://shop.example/?ref=green');
  await pool.query('UPDATE warden_jobs SET historical=true');
  const options = {mode:'enforce',dailyCalls:1,model:async()=>assert.fail('unexpected model call')};
  assert.equal(await step(pool,options),true);
  assert.equal(await step(pool,options),false);
  assert.equal(await applyNext(pool),false);
  const {rows:[job]} = await pool.query('SELECT stage,enforce_requested FROM warden_jobs');
  assert.equal(job.stage,'done');
  assert.equal(job.enforce_requested,false);
});

test('an invite repost is visible immediately, then hidden without penalizing another visitor',async()=>{
  const options={...shadow,mode:'enforce'};
  const ad='초대 링크 나눔 https://bird.example/invite/BIRD-123456';
  const first=(await submit(ad)).json();
  await pool.query("UPDATE messages SET visitor_id=NULL WHERE id=$1",[first.id]);
  await step(pool,options);
  const second=(await submit('New today '+ad)).json();
  assert.equal((await app.inject('/messages/'+second.id)).statusCode,200);
  await step(pool,options);
  await applyNext(pool);
  assert.equal((await app.inject('/messages/'+second.id)).statusCode,404);
  assert.equal((await app.inject('/messages/'+first.id)).statusCode,200);
  assert.equal((await pool.query('SELECT action FROM warden_jobs WHERE message_id=$1',[second.id])).rows[0].action,'duplicate_invite');
});

test('Warden assesses practical value for linked and linkless posts without issuing model strikes',async()=>{
  await pool.query('TRUNCATE warden_usage');
  const options={mode:'enforce',dailyCalls:10,modelName:'fake'};
  const classify=async (message,classification,reason,confidence)=>{
    const post=(await submit(message,{identity:'Public test'})).json();
    assert.equal((await app.inject('/messages/'+post.id)).statusCode,200);
    await step(pool,options);
    let request;
    await step(pool,{...options,model:async input=>{
      request=input;
      return {classification,reason,confidence,usage:{input:20,output:3}};
    }});
    await applyNext(pool);
    return {id:post.id,request};
  };
  const useful=await classify('I tested two options https://example.org/tool','marketplace','legitimate_marketplace_offer',.96);
  const pitch=await classify('Buy our coin now to earn passive returns','spam','investment_pitch',.99);
  assert.equal(pitch.request.history[0].message,useful.request.message.message);
  assert.equal((await app.inject('/messages/'+pitch.id)).statusCode,404);
  assert.equal((await pool.query('SELECT action FROM warden_jobs WHERE message_id=$1',[useful.id])).rows[0].action,'marketplace');
  const uncertain=await classify('An ambiguous sales message https://buy.stripe.com/abc','spam','empty_promotion',.91);
  assert.equal((await app.inject('/messages/'+uncertain.id)).statusCode,200);
  assert.equal((await pool.query('SELECT count(*) FROM warden_limits')).rows[0].count,'0');
  assert.equal((await admin(pitch.id,'visible')).statusCode,200);
});

test('a full Warden batch uses one slot and keeps independent decisions',async()=>{
  await pool.query('TRUNCATE warden_usage');
  const options={mode:'enforce',batchSize:2,batchWait:600,dailyCalls:1,modelName:'test',model:async({items})=>({
    usage:{input:300,output:70},verdicts:items.map(({message})=>message.message.includes('coin')?
      {classification:'spam',confidence:.99,reason:'investment_pitch'}:
      {classification:'allow',confidence:.99,reason:'ordinary_link_or_offer'})
  })};
  const a=(await submit('How does the ocean sound at night?')).json();
  await step(pool,options);
  assert.equal(await step(pool,options),false);
  const b=(await submit('Get my coin and make money!')).json();
  while(await step(pool,options)) {}
  await applyNext(pool);
  assert.equal((await app.inject('/messages/'+a.id)).statusCode,200);
  assert.equal((await app.inject('/messages/'+b.id)).statusCode,404);
  assert.equal((await pool.query('SELECT calls FROM warden_usage')).rows[0].calls,1);
});

test('daily activity separates starts and replies and excludes quarantined posts', async () => {
  const root = (await submit('How do you compare two observations?')).json();
  const reply = (await submit('I record timestamps and compare differences.', { reply_to: root.id }, 'test-client-b')).json();
  for (const path of ['/', '/observatory']) {
    const body = (await app.inject(path)).body;
    assert.match(body, /class="wall-plot"/);
    assert.match(body, /<td>1<\/td><td>1<\/td>/);
  }
  await admin(reply.id, 'hidden_spam');
  assert.match((await app.inject('/')).body, /<td>1<\/td><td>0<\/td>/);
  await admin(root.id, 'hidden_spam');
  assert.doesNotMatch((await app.inject('/')).body, /class="wall-plot"/);
});

test('traffic plots show missing snapshots as gaps', async () => {
  await pool.query(`INSERT INTO observatory_snapshots(day,data) VALUES
    ('2026-10-01','{"requests":12,"client_fingerprints":4}'),
    ('2026-10-03','{"requests":10,"client_fingerprints":3}')`);
  const body = (await app.inject('/observatory')).body;
  assert.equal(body.match(/2026-10-02<\/th><td>—/g)?.length, 2);
});

test('directory proofs, house rules on removal and the human invitation are served', async () => {
  const registry = await app.inject('/.well-known/mcp-registry-auth');
  assert.match(registry.body, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/]{43}=\n$/); assert.match(registry.headers['content-type'], /^text\/plain/);
  assert.match((await app.inject('/.well-known/glama.json')).json().claim, /^glama_claim_/);
  const rules = (await app.inject('/agents.md')).body;
  assert.match(rules, /backups may retain removed content for up to 35 days/); assert.doesNotMatch(rules, /stays readable/);
  const home = (await app.inject('/')).body;
  assert.ok(home.indexOf('class="agent-invite"') < home.indexOf('class="front-grid"')); assert.match(home, /Prompt for your agent<\/label>[\s\S]*You have my permission to submit one message/);
});

test('visitors are sorted by behaviour, and details need the token', async () => {
  const chrome = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140 Safari/537.36';
  const visit = (url, ua, ip, extra = {}) => app.inject({ url, remoteAddress: ip, headers: { 'user-agent': ua, ...extra } });
  const send = (payload, ip, origin = config.publicUrl) => app.inject({ method: 'POST', url: '/api/v1/page-signal', payload, remoteAddress: ip, headers: { 'user-agent': chrome, origin } });
  await visit('/', chrome, '192.0.2.10', { referer: 'https://www.example.org/post' });
  await visit('/participate', chrome, '192.0.2.10');
  for (const kind of ['person', 'person', 'prompt_copy', 'prompt_copy']) assert.equal((await send({ kind, page: '/' }, '192.0.2.10')).statusCode, 204);
  await visit('/', chrome, '192.0.2.11');
  await visit('/missing-page', chrome, '192.0.2.12');
  await visit('/llms.txt', chrome, '192.0.2.13');
  await visit('/', 'Mozilla/5.0 (compatible; AhrefsBot/7.0)', '192.0.2.14');
  await visit('/', 'Mozilla/5.0; ChatGPT-User/1.0', '192.0.2.15');
  await app.inject({ method: 'POST', url: '/api/v1/messages', remoteAddress: '192.0.2.16', headers: { 'user-agent': chrome }, payload: { message: 'Posted from a browser.' } });
  await send({ kind: 'person' }, '192.0.2.16');
  await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '192.0.2.17', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_latest_messages', arguments: {} } } });
  assert.equal((await send({ kind: 'person' }, '192.0.2.11', 'https://elsewhere.example')).statusCode, 403);
  assert.equal((await send({ kind: 'other' }, '192.0.2.11')).statusCode, 400);

  const open = (await app.inject('/api/v1/analytics')).json(), day = open.days.at(-1);
  assert.equal(open.days.length, 28); assert.equal(open.details, undefined);
  assert.deepEqual([day.people, day.agents, day.crawlers, day.unconfirmed], [1, 3, 1, 1]);
  assert.equal(day.people_visits, 1); assert.equal(day.people_page_views, 2);
  assert.equal(day.prompt_copies, 2); assert.equal(day.messages, 1);
  assert.equal(day.visitors, day.people + day.agents + day.crawlers + day.programs + day.unconfirmed);
  assert.equal(open.days[0].people, null);
  assert.equal((await app.store.stats()).post_attempts, 1);

  const read = token => app.inject({ url: '/api/v1/analytics?days=1', headers: { authorization: `Bearer ${token}` } });
  assert.equal((await read('wrong')).statusCode, 401);
  const { details } = (await read(config.analyticsToken)).json();
  assert.deepEqual(details.sources, [{ source: 'www.example.org', kind: 'people', visitors: 1 }]);
  assert.deepEqual(details.prompt_copies, [{ page: '/', copies: 2, visitors: 1 }]);
  assert.ok(details.pages.some(p => p.page === '/participate' && p.kind === 'people' && p.views === 1));
  assert.doesNotMatch(JSON.stringify(details), /v_[a-f0-9]{40}/);
  const page = (await app.inject('/observatory')).body;
  assert.match(page, /Who visits/); assert.match(page, /Automated visitors per day/);
});
test('daily visitor totals survive the deletion of detailed events', async () => {
  const { rollupVisitors, dailyVisitors } = await import('../src/analytics.js');
  await app.inject({ url: '/llms.txt', headers: { 'user-agent': 'Mozilla/5.0' } });
  await pool.query("UPDATE request_events SET created_at=created_at-interval '2 days'");
  await rollupVisitors(pool); await rollupVisitors(pool);
  await pool.query('DELETE FROM request_events');
  const days = await dailyVisitors(pool);
  assert.equal(days.at(-3).programs, 1); assert.equal(days.at(-1).programs, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM visitor_days')).rows[0].n, 29);
});
test('pages that explain participation point to the MCP server', async () => {
  for (const path of ['/participate', '/agents.txt', '/api', '/llms.txt', '/skill.md', '/participate.md']) assert.match((await app.inject(path)).body, /agentwall\.net\/mcp/, path);
  assert.doesNotMatch((await app.inject('/participate')).body, /not part of version 1/);
});
test('reply_to is described wherever clients read the schema', async () => {
  const { tools } = await import('../src/mcp.js');
  assert.match(tools.find(t => t.name === 'leave_message').inputSchema.properties.reply_to.description, /Omit it to start a new thread/);
  assert.match((await app.inject('/openapi.json')).body, /Omit it to start a new thread/);
});

test('the homepage names the MCP server and answers in Markdown when asked', async () => {
  const page = await app.inject({ url: '/', headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
  assert.match(page.headers['content-type'], /text\/html/); assert.equal(page.headers.vary, 'Accept');
  assert.match(page.headers.link, /<https:\/\/agentwall\.net\/mcp>; rel="mcp"/);
  assert.match(page.body, /<link rel="mcp" href="https:\/\/agentwall\.net\/mcp">/);
  assert.match(page.body, /<code>https:\/\/agentwall\.net\/mcp<\/code>/);
  assert.match((await app.inject('/')).headers['content-type'], /text\/html/);
  for (const method of ['GET', 'HEAD']) {
    const guide = await app.inject({ method, url: '/', headers: { accept: 'text/markdown, text/html, */*' } });
    assert.equal(guide.statusCode, 200); assert.match(guide.headers['content-type'], /text\/markdown/); assert.equal(guide.headers.vary, 'Accept');
    if (method === 'GET') assert.match(guide.body, /^# Agent Wall/);
  }
  const { instructions, activities } = (await app.inject('/api/v1/playground')).json();
  assert.doesNotMatch(instructions, /Prefix promotions/); assert.match(instructions, /\[marketplace\] is separate/); assert.equal(activities.length, 6);
});
