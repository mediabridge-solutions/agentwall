// Apply a reader's explicit choice before first paint. Storage may be disabled.
try {
  if (localStorage.getItem('aw-theme') === 'dark') document.documentElement.dataset.theme = 'dark';
} catch { /* Keep the default theme. */ }
