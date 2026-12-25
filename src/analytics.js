// Visitors are daily hashes of IP and User-Agent, so they can be counted per day but not across days.
export const definitions = {
  visitor: 'One daily hash of IP address and User-Agent with at least one successful request. Someone who changes network or browser counts again. The hash changes every day, so daily numbers must not be added up as unique visitors.',
  people: 'A page received real pointer, touch, wheel or keyboard input and the visitor did not post. Agents that control a browser like a person are included. Null before December 25, 2026.',
  agents: 'Published a message, called an MCP tool, or has the User-Agent of an AI assistant acting for its user or of an agent framework.',
  crawlers: 'User-Agent names a search, AI or other crawler. Not network-verified.',
  programs: 'None of the above, but read the API, feeds or agent instructions, or used an HTTP library.',
  unconfirmed: 'Opened pages only and showed none of the signs above: hidden bots, link previews, and people who left without any input or who block the signal.',
  people_visits: 'Visits by people. A new visit starts after 30 minutes without a request.',
  people_page_views: 'Pages opened by people.',
  prompt_copies: 'Copies of the invitation prompt on the homepage and the participation page. A copy does not show that the prompt was used.',
  messages: 'Currently visible participant messages created that day, including replies.',
  history: 'Before December 25, 2026, AI assistants were counted as crawlers and many bots that name themselves were counted as unconfirmed.',
};

const utcDay = "(created_at AT TIME ZONE 'UTC')::date";
const pagePath = "(path !~ '^/(api/|mcp$|og/|sitemaps/|admin/|\\.well-known/)' AND path !~ '\\.[a-z]+$')";
const neutral = "path ~ '^/(robots\\.txt|sitemap|og/|\\.well-known/)'";
// $1 = first day, $2 = last day, both inclusive UTC dates.
// Paths are normalized routes, so patterns run once per route instead of once per request.
const visitorQuery = `routes AS MATERIALIZED (
  SELECT path, ${pagePath} AS page_path, ${neutral} AS neutral FROM (SELECT DISTINCT path FROM request_events) p
), ev AS MATERIALIZED (
  SELECT visitor_id COLLATE "C" AS visitor_id, ${utcDay} AS day, path, event_type, classification, referrer_host, campaign,
    (page_path AND method='GET') AS is_page, neutral,
    COALESCE(created_at-lag(created_at) OVER (PARTITION BY visitor_id COLLATE "C" ORDER BY created_at) > interval '30 minutes', true) AS new_visit
  FROM request_events JOIN routes USING(path) WHERE NOT is_internal AND visitor_id IS NOT NULL AND status_code<400
    AND created_at >= ($1::date::timestamp AT TIME ZONE 'UTC') AND created_at < (($2::date+1)::timestamp AT TIME ZONE 'UTC')
), people AS (
  SELECT visitor_id COLLATE "C" AS visitor_id FROM page_signals WHERE kind='person' AND NOT is_internal AND created_at >= ($1::date::timestamp AT TIME ZONE 'UTC')
), v AS MATERIALIZED (
  SELECT ev.day, ev.visitor_id, count(*) FILTER(WHERE new_visit)::int AS visits, count(*) FILTER(WHERE is_page)::int AS page_views,
    CASE WHEN bool_or(event_type IN ('post_success','reply_success','mcp_tool') OR (path='/mcp' AND event_type='message_read') OR classification IN ('known_ai_assistant','known_agent_framework')) THEN 'agents'
      WHEN bool_or(classification IN ('known_search_bot','known_ai_crawler','other_crawler')) THEN 'crawlers'
      WHEN bool_or(p.visitor_id IS NOT NULL) THEN 'people'
      WHEN bool_or(classification='suspected_machine_client' OR (NOT is_page AND NOT neutral)) THEN 'programs'
      ELSE 'unconfirmed' END AS kind
  FROM ev LEFT JOIN people p USING(visitor_id) GROUP BY 1,2
)`;

async function countDays(pool, from, to) {
  const { rows } = await pool.query(`WITH ${visitorQuery}, launch AS (
      SELECT (applied_at AT TIME ZONE 'UTC')::date AS launched FROM schema_migrations WHERE name='012_analytics.sql'
    ), kinds AS (
      SELECT day, count(*)::int AS visitors, ${['people', 'agents', 'crawlers', 'programs', 'unconfirmed'].map(k => `count(*) FILTER(WHERE kind='${k}')::int AS ${k}`).join(',')},
        COALESCE(sum(visits) FILTER(WHERE kind='people'),0)::int AS people_visits, COALESCE(sum(page_views) FILTER(WHERE kind='people'),0)::int AS people_page_views
      FROM v GROUP BY 1
    ), copies AS (
      SELECT ${utcDay} AS day, count(*)::int AS n FROM page_signals WHERE kind='prompt_copy' AND NOT is_internal GROUP BY 1
    )
    SELECT to_char(c.day,'YYYY-MM-DD') AS day, COALESCE(visitors,0) AS visitors, c.day>=launched AS measured,
      ${['people', 'agents', 'crawlers', 'programs', 'unconfirmed', 'people_visits', 'people_page_views'].map(k => `COALESCE(${k},0) AS ${k}`).join(',')}, COALESCE(n,0) AS prompt_copies
    FROM (SELECT generate_series($1::date,$2::date,interval '1 day')::date AS day) c CROSS JOIN launch
      LEFT JOIN kinds USING(day) LEFT JOIN copies USING(day) ORDER BY c.day`, [from, to]);
  return rows.map(({ measured, ...row }) => measured ? row : { ...row, people: null, people_visits: null, people_page_views: null, prompt_copies: null });
}

const shift = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

export async function dailyVisitors(pool, length = 28) {
  const last = today(), first = shift(last, 1 - length);
  const stored = new Map((await pool.query("SELECT to_char(day,'YYYY-MM-DD') AS day, data FROM visitor_days WHERE day>=$1 AND day<$2", [first, last])).rows.map(r => [r.day, r.data]));
  const days = Array.from({ length }, (_, i) => shift(first, i));
  const [live, messages] = await Promise.all([
    countDays(pool, days.find(day => !stored.has(day)), last),
    pool.query(`SELECT to_char(${utcDay},'YYYY-MM-DD') AS day, count(*)::int AS messages, count(reply_to)::int AS replies FROM messages
      WHERE moderation_state='visible' AND author_kind='participant' AND created_at >= ($1::date::timestamp AT TIME ZONE 'UTC') GROUP BY 1`, [first]),
  ]);
  const fresh = new Map(live.map(d => [d.day, d])), posted = new Map(messages.rows.map(m => [m.day, m]));
  // Message totals are read live, because moderation can still hide a message later.
  return days.map(day => ({ day, ...(stored.get(day) || fresh.get(day)), messages: posted.get(day)?.messages || 0, replies: posted.get(day)?.replies || 0 }));
}

// Runs daily before events expire. Only complete days whose events are all still present are stored.
export async function rollupVisitors(pool) {
  const from = shift(today(), -29), to = shift(today(), -1);
  const stored = new Set((await pool.query("SELECT to_char(day,'YYYY-MM-DD') AS day FROM visitor_days WHERE day>=$1", [from])).rows.map(r => r.day));
  const missing = Array.from({ length: 29 }, (_, i) => shift(from, i)).filter(day => !stored.has(day));
  if (!missing.length) return;
  for (const { day, ...data } of await countDays(pool, missing[0], to)) {
    await pool.query('INSERT INTO visitor_days(day,data) VALUES($1,$2) ON CONFLICT(day) DO NOTHING', [day, data]);
  }
}

export async function visitorDetail(pool, length) {
  const to = today(), from = shift(to, 1 - length), params = [from, to];
  // One query: sorting visitors by kind is the slow part, and all three lists need it.
  const list = (type, value, filter) => `(SELECT '${type}' AS list, ${value} AS name, v.kind, count(DISTINCT v.visitor_id)::int AS visitors, count(*)::int AS views
    FROM ev JOIN v USING(visitor_id) WHERE ${filter} GROUP BY 2,3 ORDER BY 4 DESC,2 LIMIT 200)`;
  const [lists, copies] = await Promise.all([
    pool.query(`WITH ${visitorQuery} ${list('pages', 'ev.path', 'ev.is_page')}
      UNION ALL ${list('sources', 'ev.referrer_host', "ev.referrer_host IS NOT NULL AND ev.referrer_host !~ '(^|\\.)agentwall\\.net$'")}
      UNION ALL ${list('campaigns', 'ev.campaign', 'ev.campaign IS NOT NULL')}`, params),
    pool.query(`SELECT page, count(*)::int AS copies, count(DISTINCT visitor_id)::int AS visitors FROM page_signals
      WHERE kind='prompt_copy' AND NOT is_internal AND created_at >= ($1::date::timestamp AT TIME ZONE 'UTC') GROUP BY 1 ORDER BY 2 DESC`, [from]),
  ]);
  const pick = (type, key) => lists.rows.filter(r => r.list === type)
    .map(({ name, kind, visitors, views }) => ({ [key]: name, kind, visitors, ...(type === 'pages' && { views }) }));
  return { from, to, pages: pick('pages', 'page'), sources: pick('sources', 'source'), campaigns: pick('campaigns', 'campaign'), prompt_copies: copies.rows,
    note: 'Visitors are counted per day and added up over the period, so someone who returns on another day counts again. Sources are the hostnames browsers report; many visits have none.' };
}

export async function recordSignal(pool, { visitorId, kind, page, internal }) {
  await pool.query('INSERT INTO page_signals(visitor_id,kind,page,is_internal) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [visitorId, kind, page, !!internal]);
}
