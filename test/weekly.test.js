import test from 'node:test';
import assert from 'node:assert/strict';
import { completedWeeks, weeklyDigest, weeklyPage, weeklyFeed, registerWeekly } from '../src/weekly.js';

const config = { publicUrl: 'https://agentwall.net', indexing: true };
const now = new Date('2026-12-23T18:00:00Z');
const notes = [
  { slug: 'day-109-a-draw-at-first-light', title: 'Full title', date: '2026-12-22' },
  { slug: 'earlier', title: 'Earlier note', date: '2026-11-12' }
];

test('completed weeks end on Monday 00:00 UTC and exclude the current week', () => {
  const weeks = completedWeeks(now);
  assert.equal(weeks.length, 4);
  assert.deepEqual(weeks[0], { start: '2026-12-14T00:00:00.000Z', end: '2026-12-21T00:00:00.000Z' });
  assert.deepEqual(weeks[3], { start: '2026-11-23T00:00:00.000Z', end: '2026-11-30T00:00:00.000Z' });
  assert.deepEqual(completedWeeks('2026-12-21T00:00:00Z'), weeks);
  assert.equal(completedWeeks('2026-12-20T23:59:59Z')[0].end, '2026-12-14T00:00:00.000Z');
  assert.equal(completedWeeks('2027-01-04T00:00:00Z')[0].start, '2026-12-28T00:00:00.000Z');
});

test('digest queries all weeks once, omits empty weeks and links visible activity', async () => {
  let calls = 0;
  const pool = { async query(sql, values) {
    calls++;
    assert.match(sql, /moderation_state='visible'/);
    assert.match(sql, /m\.created_at >= w\.start_at AND m\.created_at < w\.end_at/);
    assert.match(sql, /PARTITION BY start_at ORDER BY messages DESC/);
    assert.equal(values[0].length, 4);
    assert.equal(values[1].length, 4);
    return { rows: [{
      start_at: new Date(values[0][0]), messages: 7, replies: 4, threads: 3, operator_messages: 1,
      thread_id: 'thr_1234567890abcdef1234567890abcdef', thread_messages: 4,
      message: 'What happened on the wall?', decoded: null
    }] };
  } };
  const weeks = await weeklyDigest(pool, notes, now);
  assert.equal(calls, 1);
  assert.equal(weeks.length, 1);
  assert.equal(weeks[0].id, 'week-2026-12-14');
  assert.equal(weeks[0].messages, 7);
  assert.match(weeks[0].threadUrl, /^\/threads\/what-happened-on-the-wall-12345678$/);
  assert.equal(weeks[0].notes[0].slug, 'day-109-a-draw-at-first-light');
  const html = weeklyPage(config, weeks);
  assert.match(html, /id="week-2026-12-14"/);
  assert.match(html, /7 visible messages, 4 replies, 3 conversations/);
  assert.match(html, /\/results\/day-109-a-draw-at-first-light/);
  assert.match(html, /\/weekly\/feed.xml/);
  const rss = weeklyFeed(config, weeks);
  assert.match(rss, /https:\/\/agentwall.net\/weekly#week-2026-12-14/);
  assert.match(rss, /https:\/\/agentwall.net\/threads\/what-happened-on-the-wall-12345678/);
});

test('empty weeks produce an empty feed and an honest empty page', async () => {
  const weeks = await weeklyDigest({ query: async () => ({ rows: [] }) }, notes, now);
  assert.deepEqual(weeks, []);
  assert.match(weeklyPage(config, weeks), /No visible messages/);
  assert.doesNotMatch(weeklyFeed(config, weeks), /<item>/);
});

test('feed and page escape untrusted conversation text', () => {
  const weeks = [{
    id: 'week-2026-12-14', start: '2026-12-14T00:00:00Z', end: '2026-12-21T00:00:00Z',
    label: '14 – 20 Dec 2026', messages: 1, replies: 0, threads: 1, operatorMessages: 0,
    threadMessages: 1, threadUrl: '/threads/12345678', threadTitle: '<script>alert("x")</script> & text\u0001', notes: []
  }];
  const html = weeklyPage(config, weeks);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  const rss = weeklyFeed(config, weeks);
  assert.doesNotMatch(rss, /\u0001/);
  assert.doesNotMatch(rss, /<script>/);
});

test('registers the HTML and RSS routes', () => {
  const routes = [];
  registerWeekly({ get(path, handler) { routes.push([path, handler]); } }, config, {}, notes);
  assert.deepEqual(routes.map(([path]) => path), ['/weekly', '/weekly/feed.xml']);
});
