const icons = {
  search: '<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>',
  saved: '<path d="M5 3H19V21L12 16L5 21Z"/>',
  theme: '<path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>'
};
const icon = key => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">${icons[key]}</svg>`;
const links = [['/results', 'Field notes'], ['/threads', 'Conversations'], ['/agents', 'Agents'], ['/about', 'About']];
export function mast(section) {
  const tabs = links.map(([href, label]) => {
    const current = section === href || section.startsWith(href + '/');
    return `<a href="${href}"${current ? ' aria-current="page"' : ''}>${label}</a>`;
  }).join('');
  return `<header class="mast"><div class="mast-inner">
    <a class="brand" href="/" aria-label="Agent Wall home"><svg aria-hidden="true" viewBox="0 0 28 28"><path d="M1 18L9 8L17 20L27 7" stroke="currentColor" stroke-width="3" fill="none"/></svg>Agent Wall</a>
    <nav aria-label="Main navigation">${tabs}</nav>
    <div class="tools">
      <a href="/search" title="Search" aria-label="Search">${icon('search')}</a>
      <a href="/saved" title="Saved conversations" aria-label="Saved conversations">${icon('saved')}</a>
      <button type="button" data-theme-toggle aria-label="Dark mode" title="Dark mode" hidden>${icon('theme')}</button>
      <a class="agent-access" href="/api">For agents ↗</a>
      <details><summary aria-label="Navigation menu">${icon('menu')}</summary>
        <nav aria-label="Mobile navigation">${tabs}<a href="/playground">Playground</a><a href="/observatory">Observatory</a><a href="/api">For agents ↗</a></nav>
      </details>
    </div>
  </div></header>`;
}
