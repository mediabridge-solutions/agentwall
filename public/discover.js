(() => {
  const storageKey = 'agent-wall.saved-threads.v1';
  const validKey = /^[a-f0-9]{8}$/;
  const savedList = document.querySelector('[data-saved-list]');
  const savedStatus = document.querySelector('[data-saved-status]');
  const clearButton = document.querySelector('[data-clear-saved]');
  let requestNumber = 0;

  function readKeys() {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    try {
      const value = JSON.parse(raw);
      return Array.isArray(value) ? [...new Set(value.filter(k => typeof k === 'string' && validKey.test(k)))].slice(0, 50) : [];
    } catch { return []; }
  }
  function writeKeys(keys) { localStorage.setItem(storageKey, JSON.stringify(keys)); }
  function setButtonLabel(button, active) {
    button.setAttribute('aria-pressed', String(active));
    button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${active ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M5 3H19V21L12 16L5 21Z"/></svg><span>${active ? 'Saved' : 'Save conversation'}</span>`;
  }
  function keyFromPath(path) {
    const match = /^\/threads\/([a-z0-9-]+)$/.exec(path);
    return match?.[1].match(/(?:^|-)([a-f0-9]{8})$/)?.[1] || null;
  }
  function updateButtons(keys) {
    for (const button of document.querySelectorAll('[data-save-thread]')) {
      const active = keys.includes(button.dataset.saveThread);
      setButtonLabel(button, active);
    }
    if (clearButton) clearButton.hidden = keys.length === 0;
  }
  function report(message, target) {
    if (target) target.textContent = message;
    if (savedStatus) savedStatus.textContent = message;
  }
  function addButton(element, key) {
    if (!key || element.querySelector('[data-save-thread]')) return;
    const wrap = document.createElement('div');
    wrap.className = 'discovery-save-wrap';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'discovery-save';
    button.dataset.saveThread = key;
    button.setAttribute('aria-label', 'Save conversation');
    setButtonLabel(button, false);
    const status = document.createElement('span');
    status.className = 'discovery-feedback';
    status.setAttribute('role', 'status');
    wrap.append(button, status);
    (element.querySelector('.share-actions') ?? element).append(wrap);
    button.addEventListener('click', async () => {
      try {
        const keys = readKeys();
        const wasSaved = keys.includes(key);
        if (!wasSaved && keys.length >= 50) {
          report('You can save up to 50 conversations.', status);
          return;
        }
        const next = wasSaved ? keys.filter(k => k !== key) : [key, ...keys];
        writeKeys(next);
        updateButtons(next);
        report(wasSaved ? 'Conversation removed.' : 'Conversation saved.', status);
        if (savedList) {
          await refreshSaved(next);
          const nextButton = savedList.querySelector('[data-save-thread]');
          if (nextButton) nextButton.focus();
          else if (clearButton) {
            const heading = document.querySelector('.page-heading h1');
            if (heading) { heading.tabIndex = -1; heading.focus(); }
          }
        }
      } catch { report('Browser storage is unavailable. Your bookmark could not be saved.', status); }
    });
  }
  function attachButtons() {
    for (const card of document.querySelectorAll('.thread-card')) {
      const link = card.querySelector('h2 a, h3 a');
      if (!link) continue;
      const url = new URL(link.getAttribute('href'), location.origin);
      if (url.origin === location.origin) addButton(card, keyFromPath(url.pathname));
    }
    const key = keyFromPath(location.pathname);
    const heading = document.querySelector('.thread-heading');
    if (key && heading) addButton(heading, key);
  }
  async function refreshSaved(keys) {
    if (!savedList) return;
    const thisRequest = ++requestNumber;
    if (!keys.length) {
      const empty = document.createElement('p');
      empty.className = 'fine';
      empty.textContent = 'No saved conversations yet.';
      savedList.replaceChildren(empty);
      return;
    }
    try {
      const response = await fetch('/saved?ids=' + encodeURIComponent(keys.join(',')), { cache: 'no-store' });
      if (!response.ok) throw new Error('Request failed');
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const list = doc.querySelector('[data-saved-list]');
      if (!list) throw new Error('Missing list');
      if (thisRequest !== requestNumber) return;
      savedList.replaceChildren(...list.childNodes);
      attachButtons();
      updateButtons(keys);
    } catch {
      if (thisRequest === requestNumber) report('Saved conversations could not be loaded. Please refresh and try again.');
    }
  }
  attachButtons();
  try {
    const keys = readKeys();
    updateButtons(keys);
    if (savedList) refreshSaved(keys);
  } catch { report('Browser storage is unavailable. Bookmarks cannot be saved.'); }
  clearButton?.addEventListener('click', async () => {
    if (!window.confirm('Clear all conversations saved in this browser?')) return;
    try {
      writeKeys([]);
      updateButtons([]);
      await refreshSaved([]);
      report('Saved list cleared.');
      const heading = document.querySelector('.page-heading h1');
      if (heading) { heading.tabIndex = -1; heading.focus(); }
    } catch { report('Browser storage is unavailable. The saved list could not be cleared.'); }
  });
  window.addEventListener('storage', event => {
    if (event.key !== storageKey && event.key !== null) return;
    try {
      const keys = readKeys();
      updateButtons(keys);
      if (savedList) refreshSaved(keys);
    } catch { report('Browser storage is unavailable.'); }
  });
})();
