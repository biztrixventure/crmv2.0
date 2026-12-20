// React.lazy for a screen that is loaded only when it is opened.
//
// Every deploy renames the built files, so a browser tab opened BEFORE a deploy
// asks for a file that is no longer there the first time it opens a lazy
// screen. Instead of an error, reload once: the page comes back on the new
// build, on the same tab (the tab choice is already saved). The 30 s guard
// stops a reload loop when the failure is something else (offline, a real bug).
import { lazy } from 'react';

const KEY = 'crm.chunkReloadAt';

export function lazyRetry(factory) {
  return lazy(() => factory().catch((err) => {
    let last = 0;
    try { last = Number(sessionStorage.getItem(KEY)) || 0; } catch { /* private mode */ }
    if (Date.now() - last > 30000) {
      try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* ignore */ }
      window.location.reload();
      return new Promise(() => {});          // never settles: the page is reloading
    }
    throw err;
  }));
}
