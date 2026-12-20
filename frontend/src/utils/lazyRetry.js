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

// A lazy screen that carries its OWN loading boundary, so it drops in where
// the static import was: same name, same props, no change to the JSX around
// it. A tab shows loading rows in its own place and the rest of the page stays
// put; pass `null` for a modal or a drawer, which should simply appear.
// Not for a component that is handed a `ref` (the wrapper does not forward it).
import { createElement, Suspense } from 'react';
import Loading from '../components/UI/kit/Loading';

const ROWS = createElement('div', { className: 'py-6' },
  createElement(Loading, { variant: 'rows', rows: 6, label: 'Loading…' }));

export function lazyScreen(factory, fallback = ROWS) {
  const Inner = lazyRetry(factory);
  return function LazyScreen(props) {
    return createElement(Suspense, { fallback }, createElement(Inner, props));
  };
}
