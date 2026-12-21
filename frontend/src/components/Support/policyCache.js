// One policy's answer, kept for a minute, so opening it does not wait.
//
// - Pointing at a customer's name asks for the policy BEFORE the click
//   (`prefetchPolicy`), and the click then reuses that same request.
// - A policy opened a moment ago shows at once and is re-read behind the
//   screen, so what is shown is never older than the last look for long.
//
// Memory only, this tab only: it is customer data, nothing is written to
// storage. `forgetPolicy` after any change to a policy.
import client from '../../api/client';

const TTL_MS = 60 * 1000;
const MAX = 40;
const store = new Map();          // saleId -> { at, data, promise }

const trim = () => {
  while (store.size > MAX) store.delete(store.keys().next().value);
};

// What is held for this policy, however old (the screen re-reads it anyway).
export const peekPolicy = (saleId) => store.get(saleId)?.data || null;

export const forgetPolicy = (saleId) => { if (saleId) store.delete(saleId); else store.clear(); };

// The policy, from the server unless a request for it is already on its way
// or the answer held is younger than maxAge (0 = always ask).
export function fetchPolicy(saleId, { maxAge = 0 } = {}) {
  const hit = store.get(saleId);
  if (hit?.promise) return hit.promise;
  if (maxAge && hit?.data && Date.now() - hit.at < maxAge) return Promise.resolve(hit.data);
  const promise = client.get(`support/policies/${saleId}`).then(
    (res) => {
      store.delete(saleId);                              // newest last
      store.set(saleId, { at: Date.now(), data: res.data, promise: null });
      trim();
      return res.data;
    },
    (err) => {
      const cur = store.get(saleId);
      if (cur?.data) store.set(saleId, { ...cur, promise: null }); else store.delete(saleId);
      throw err;
    },
  );
  store.set(saleId, { at: hit?.at || 0, data: hit?.data || null, promise });
  return promise;
}

// Pointer resting on a row for a moment = about to click it.
let timer = null;
export function prefetchPolicy(saleId) {
  if (!saleId) return;
  clearTimeout(timer);
  timer = setTimeout(() => { fetchPolicy(saleId, { maxAge: TTL_MS }).catch(() => {}); }, 120);
}
export const cancelPrefetch = () => clearTimeout(timer);

// For a row's name button: {...warm(id)}.
export const warm = (saleId) => ({
  onMouseEnter: () => prefetchPolicy(saleId),
  onFocus: () => prefetchPolicy(saleId),
  onMouseLeave: cancelPrefetch,
});
