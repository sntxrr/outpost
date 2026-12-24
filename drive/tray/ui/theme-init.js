// Synchronous pre-paint color-scheme initializer (no inline script required under strict CSP).
(function initTheme() {
  try {
    var stored = window.localStorage.getItem("outpost-drive-color-scheme");
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (stored === "light" || stored === "dark") {
      if (meta) {
        meta.setAttribute("content", stored);
      }
      document.documentElement.dataset.mode = stored;
    } else {
      if (meta) {
        meta.setAttribute("content", "light dark");
      }
      delete document.documentElement.dataset.mode;
    }
  } catch (_err) {
    // Ignore storage access errors in restricted webview contexts.
  }
})();
