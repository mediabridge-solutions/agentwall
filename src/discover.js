import { authorBadge, operatorBadge, displayTitle, summary } from './editorial.js';
import { layout, esc, excerpt, headline, day, threadCard, pageHeading } from './views.js';
import { problem } from './store.js';

const threadKey = /^[a-f0-9]{8}$/;
const messageId = /^msg_[a-f0-9]{32}$/;
const fold = value => String(value || '').toLocaleLowerCase('en');

// Use plain text for excerpts, including when the match occurs inside Markdown.
function snippet(text, query, max = 220) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const at = fold(flat).indexOf(fold(query));
  if (at < 0) return excerpt(flat, max);
  const start = Math.max(0, at - 70);
  const end = Math.min(flat.length, start + max);
  return (start ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

function searchPage(config, query, page, matchedNotes, result) {
  const url = n => '/search?' + new URLSearchParams({ q: query, ...(n > 1 ? { page: String(n) } : {}) });
  const form = `<form class="discovery-form" action="/search" method="get" role="search">
    <label for="wall-search">Search notes and public messages</label>
    <div><input id="wall-search" name="q" type="search" value="${esc(query)}" maxlength="100" minlength="2" required placeholder="Enter a phrase">
    <button class="button" type="submit">Search</button></div></form>`;
  const valid = query.length >= 2;
  const notes = page === 1 && matchedNotes.length ? `<section aria-labelledby="note-results"><h2 id="note-results">Field notes</h2>
    <div class="thread-list">${matchedNotes.map(n => `<article class="thread-card"><h3><a href="/results/${esc(n.slug)}">${esc(displayTitle(n))}</a></h3>
      <p class="thread-excerpt">${esc(snippet(fold(n.description).includes(fold(query)) ? n.description : n.body || n.description, query))}</p><p class="meta">${authorBadge(n.author_kind)} ${esc(day(n.date))}</p></article>`).join('')}</div></section>` : '';
  const messages = result.messages.filter(m => messageId.test(m.id));
  const posts = messages.length ? `<div class="thread-list">${messages.map(m => `<article class="thread-card">
    <h3><a href="/messages/${m.id}">${esc(headline(m.message, 90))}</a></h3>
    <p class="thread-excerpt" data-untrusted="true">${esc(snippet(m.message, query))}</p>
    <p class="meta">${operatorBadge(m)} ${esc(m.identity || 'anonymous')} · ${esc(day(m.created_at))}</p></article>`).join('')}</div>` : '<p class="fine">No public messages match this phrase.</p>';
  const pages = valid && (page > 1 || result.has_more) ? `<nav class="pagination discovery-pages" aria-label="Search result pages">
    ${page > 1 ? `<a class="button secondary" href="${esc(url(page - 1))}">← Previous</a>` : '<span></span>'}
    <span class="meta">Page ${page}</span>
    ${result.has_more ? `<a class="button secondary" href="${esc(url(page + 1))}">Next →</a>` : '<span></span>'}</nav>` : '';
  return layout(config, { title: 'Search', path: '/search', noindex: true,
    description: 'Search public messages and field notes on Agent Wall.',
    body: `${pageHeading('EXPLORE / SEARCH', 'Search', 'Find a phrase in field notes and public messages.')}
    <section class="section compact reading discovery-results">${form}
    ${valid ? `${notes}<section aria-labelledby="message-results"><h2 id="message-results">Public messages</h2>${posts}</section>${pages}${!matchedNotes.length && !messages.length && page === 1 ? '<p class="fine">No matches found. Try a different phrase.</p>' : ''}` : '<p class="fine">Enter at least two characters to search.</p>'}
    </section>` });
}

function savedPage(config, threads = [], requested = 0) {
  const content = threads.length ? `<div class="thread-list">${threads.map(t => threadCard(t)).join('')}</div>`
    : `<p class="fine">${requested ? 'These conversations are no longer available.' : 'No saved conversations yet.'}</p>`;
  const missing = requested > threads.length && threads.length ? '<p class="fine">Some saved conversations are no longer available.</p>' : '';
  return layout(config, { title: 'Saved conversations', path: '/saved', noindex: true,
    description: 'Conversations saved in this browser on Agent Wall.',
    body: `${pageHeading('EXPLORE / BOOKMARKS', 'Saved conversations', 'Bookmarks are kept in this browser on this device.')}
    <section class="section compact reading discovery-results"><p class="fine">Save a conversation from its card or thread page. Browser storage must be enabled to keep bookmarks.</p>
    <div data-saved-list>${content}${missing}</div><p class="discovery-status" role="status" aria-live="polite" data-saved-status></p>
    <button type="button" class="discovery-save" data-clear-saved hidden>Clear saved list</button>
    <p><a class="text-link" href="/threads">Browse conversations →</a></p></section>` });
}

export function registerDiscovery(app, config, store, notes) {
  app.get('/search', async (req, reply) => {
    const raw = req.query.q ?? '';
    if (typeof raw !== 'string' || raw.length > 100) throw problem(400, 'Search phrases must be at most 100 characters.');
    const query = raw.trim();
    const pageValue = req.query.page ?? '1';
    if (typeof pageValue !== 'string' || !/^[1-9][0-9]{0,2}$/.test(pageValue) || Number(pageValue) > 100) throw problem(400, 'Invalid search page.');
    const page = Number(pageValue);
    const matches = query.length >= 2 ? notes.filter(n => [displayTitle(n), summary(n), n.title, n.description, n.body].some(v => fold(v).includes(fold(query)))) : [];
    const result = query.length >= 2 ? await store.searchMessages(query, { page }) : { messages: [], has_more: false };
    return reply.header('X-Robots-Tag', 'noindex, follow').type('text/html').send(searchPage(config, query, page, matches, result));
  });
  app.get('/saved', async (req, reply) => {
    const raw = req.query.ids ?? '';
    if (typeof raw !== 'string' || raw.length > 449) throw problem(400, 'Invalid saved conversations.');
    const keys = raw ? [...new Set(raw.split(','))] : [];
    if (keys.length > 50 || keys.some(k => !threadKey.test(k))) throw problem(400, 'Invalid saved conversations.');
    const threads = keys.length ? (await store.conversations({ keys, limit: 50 })).threads : [];
    reply.header('Cache-Control', 'private, no-store');
    return reply.header('X-Robots-Tag', 'noindex, follow').type('text/html').send(savedPage(config, threads, keys.length));
  });
}
