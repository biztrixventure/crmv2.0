// A long list draws only its first rows, and more as the reader scrolls.
//
// First Monthly held 3,400 policies and drew every one: about 150,000 elements.
// Opening a policy tore all of them down and coming back built them again,
// which is where "20 seconds to open a policy" came from (2026-12-22).
//
// ONLY THE DRAWING IS LIMITED. Filters, sorting, counts, charts and the export
// still work on the whole list -- pass them the list, not `rows` from here.
import { useCallback, useEffect, useRef, useState } from 'react';

export const ROW_STEP = 150;

// list:     the whole filtered + sorted list
// resetKey: changes when the reader asked for a different list (tab, filter,
//           sort, search). A reload of the SAME list must not change it, or
//           logging one step would throw the reader back to the top.
// start:    how many rows were showing when this list was last on screen
export function useRowWindow(list, resetKey, start) {
  const [limit, setLimit] = useState(Math.max(ROW_STEP, start || 0));
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setLimit(ROW_STEP);
  }, [resetKey]);

  // The row under the last one drawn. Give it key={`more-${limit}`}: a new
  // element is observed afresh, so a reader already at the bottom keeps getting
  // rows (an observer says nothing about an element that STAYS in view).
  const seen = useRef(null);
  const sentinel = useCallback((el) => {
    if (seen.current) { seen.current.disconnect(); seen.current = null; }
    if (!el || typeof IntersectionObserver === 'undefined') return;
    seen.current = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((n) => n + ROW_STEP);
    });
    seen.current.observe(el);
  }, []);
  useEffect(() => () => { if (seen.current) seen.current.disconnect(); }, []);

  const total = list.length;
  return {
    rows: total > limit ? list.slice(0, limit) : list,
    limit,
    hasMore: total > limit,
    left: Math.max(0, total - limit),
    more: () => setLimit((n) => n + ROW_STEP),
    sentinel,
  };
}
