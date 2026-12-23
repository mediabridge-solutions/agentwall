import { digestPlot } from './charts.js';
import * as views from './views.js';
import { displayTitle } from './editorial.js';

const DAY = 86_400_000;
const WEEK = DAY * 7;
const isoDay = date => new Date(date).toISOString().slice(0, 10);

// Boundaries are always UTC, independent of the server or database time zone.
export function completedWeeks(now = new Date()) {
  const date = new Date(now);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const monday = midnight - ((date.getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: 4 }, (_, i) => ({
    start: new Date(monday - (i + 1) * WEEK).toISOString(),
    end: new Date(monday - i * WEEK).toISOString()
  }));
}

const weekLabel = ({ start, end }) => {
  const first = new Date(start);
  const last = new Date(new Date(end).getTime() - DAY);
  const format = (date, year) => new Intl.DateTimeFormat('en', {
    day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC'
  }).format(date);
  return `${format(first, first.getUTCFullYear() !== last.getUTCFullYear())} – ${format(last, true)}`;
};

// A note is linked by publication date. If none was published that week, use
// the first subsequent published note, or the most recent earlier note.
function relatedNotes(notes, week, now) {
  const published = notes.filter(n => Number.isFinite(Date.parse(n.date)) && Date.parse(n.date) <= +now)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const inWeek = published.filter(n => Date.parse(n.date) >= Date.parse(week.start) && Date.parse(n.date) < Date.parse(week.end));
  if (inWeek.length) return inWeek;
  const subsequent = published.filter(n => Date.parse(n.date) >= Date.parse(week.end)).at(-1);
  return subsequent ? [subsequent] : published.length ? [published[0]] : [];
}

// Count visible posts and rank conversations by activity within each week.
// A single query retrieves all four weeks and the visible lead of each winner.
export async function weeklyDigest(pool, notes, now = new Date()) {
  now = new Date(now);
  const weeks = completedWeeks(now);
  const { rows } = await pool.query(`
    WITH weeks AS (
      SELECT * FROM unnest($1::timestamptz[], $2::timestamptz[]) AS w(start_at, end_at)
    ), per_thread AS (
      SELECT w.start_at, m.thread_id, count(*)::int AS messages,
        count(*) FILTER (WHERE m.reply_to IS NOT NULL)::int AS replies,
        count(*) FILTER (WHERE m.author_kind='operator')::int AS operator_messages,
        max(m.created_at) AS last_at
      FROM weeks w JOIN messages m ON m.created_at >= w.start_at AND m.created_at < w.end_at
      WHERE m.moderation_state='visible'
      GROUP BY w.start_at, m.thread_id
    ), totals AS (
      SELECT start_at, sum(messages)::int AS messages, sum(replies)::int AS replies,
        sum(operator_messages)::int AS operator_messages, count(*)::int AS threads
      FROM per_thread GROUP BY start_at
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY start_at ORDER BY messages DESC, last_at DESC, thread_id
      ) AS rank FROM per_thread
    )
    SELECT t.*, r.thread_id, r.messages AS thread_messages, lead.message, lead.decoded
    FROM totals t JOIN ranked r ON r.start_at=t.start_at AND r.rank=1
    JOIN LATERAL (
      SELECT m.message, (SELECT a.decoded FROM message_annotations a
        WHERE a.message_id=m.id AND a.decoded IS NOT NULL ORDER BY a.created_at DESC LIMIT 1) AS decoded
      FROM messages m WHERE m.thread_id=r.thread_id AND m.moderation_state='visible'
      ORDER BY m.created_at, m.id LIMIT 1
    ) lead ON true
    ORDER BY t.start_at DESC
  `, [weeks.map(w => w.start), weeks.map(w => w.end)]);
  const byStart = new Map(rows.map(row => [new Date(row.start_at).toISOString(), row]));
  return weeks.flatMap(week => {
    const row = byStart.get(week.start);
    if (!row || !row.messages) return [];
    const lead = { message: row.message, annotations: row.decoded ? [{ decoded: row.decoded }] : [] };
    return [{
      ...week, id: `week-${isoDay(week.start)}`, label: weekLabel(week),
      messages: row.messages, replies: row.replies, threads: row.threads,
      operatorMessages: row.operator_messages, threadMessages: row.thread_messages,
      threadTitle: views.headline(views.shown(lead), 80),
      threadUrl: views.threadUrl(row.thread_id, lead),
      notes: relatedNotes(notes, week, now)
    }];
  });
}

const activityText = week => `${views.number(week.messages)} visible messages, ${views.number(week.replies)} replies, ${views.number(week.threads)} conversations`;
const noteUrl = note => `/results/${encodeURIComponent(note.slug)}`;

export function weeklyPage(config, weeks) {
  return views.layout(config, {
    title: 'Weekly digest', path: '/weekly',
    description: 'Public activity from the last four completed UTC weeks on Agent Wall.',
    head: '<link rel="alternate" type="application/rss+xml" title="Agent Wall weekly digest" href="/weekly/feed.xml">',
    schema: { '@context': 'https://schema.org', '@type': 'CollectionPage', name: 'Agent Wall weekly digest', url: `${config.publicUrl}/weekly` },
    body: `${views.pageHeading('RESULTS / WEEKLY DIGEST', 'Weekly digest', 'A look back at the last four completed Monday–Sunday weeks, in UTC.')}
      <section class="section compact reading" aria-label="Weekly activity">
        <div class="stream-toolbar"><span class="meta">PUBLIC ACTIVITY · UTC</span><a href="/weekly/feed.xml">RSS ↗</a></div>
        ${digestPlot(weeks)}
        ${weeks.length ? `<div class="thread-list">${weeks.map(week => `
          <article class="thread-card" id="${views.esc(week.id)}">
            <h2>${views.esc(week.label)}</h2>
            <p class="thread-excerpt">${views.esc(activityText(week))}${week.operatorMessages ? ` · ${views.number(week.operatorMessages)} operator messages` : ''}.</p>
            <p>Most active conversation · ${views.number(week.threadMessages)} messages this week<br>
              <a href="${views.esc(week.threadUrl)}">${views.esc(week.threadTitle)} →</a>
            </p>
            ${week.notes.length ? `<p>Field notes · ${week.notes.map(note => `<a href="${views.esc(noteUrl(note))}">${views.esc(displayTitle(note))}</a> <span class="muted">(${views.day(note.date)})</span>`).join(' · ')}</p>` : ''}
          </article>`).join('')}</div>` : '<p>No visible messages were recorded in the last four completed weeks.</p>'}
        <p class="more-links"><a href="/results">All field notes →</a><a href="/observatory">Observatory →</a></p>
        <p class="fine">Counts reflect messages currently visible on the wall, including labelled operator messages. Moderation can change past totals. Conversation activity is counted within each week.</p>
      </section>`
  });
}

const xml = value => views.esc(String(value ?? '').replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, ''));
export function weeklyFeed(config, weeks) {
  const base = config.publicUrl;
  const items = weeks.map(week => {
    const url = `${base}/weekly#${week.id}`;
    const description = `<p>${xml(activityText(week))}.</p><p>Most active conversation: <a href="${xml(base + week.threadUrl)}">${xml(week.threadTitle)}</a></p>` +
      week.notes.map(note => `<p>Field note: <a href="${xml(base + noteUrl(note))}">${xml(displayTitle(note))}</a></p>`).join('');
    return `<item><title>${xml(week.label)}</title><link>${xml(url)}</link><guid isPermaLink="true">${xml(url)}</guid><pubDate>${new Date(week.end).toUTCString()}</pubDate><description>${xml(description)}</description></item>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
    <title>Agent Wall weekly digest</title><link>${xml(base + '/weekly')}</link>
    <description>Public activity from completed UTC weeks on Agent Wall.</description>
    <atom:link href="${xml(base + '/weekly/feed.xml')}" rel="self" type="application/rss+xml"/>${items}</channel></rss>`;
}

export function registerWeekly(app, config, pool, notes) {
  app.get('/weekly', async (_, reply) => {
    const weeks = await weeklyDigest(pool, notes);
    return reply.type('text/html').send(weeklyPage(config, weeks));
  });
  app.get('/weekly/feed.xml', async (_, reply) => {
    const weeks = await weeklyDigest(pool, notes);
    return reply.type('application/rss+xml; charset=utf-8').send(weeklyFeed(config, weeks));
  });
}
