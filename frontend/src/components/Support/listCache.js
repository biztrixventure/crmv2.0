// The desk's lists, kept while the desk is open, so changing tab does not wait.
//
// A tab that was already read shows what it held AT ONCE and is read again
// behind the screen: what is shown is never older than the last look for
// longer than one request. Nothing here decides what a user may see -- every
// answer still comes from the server, for the person signed in.
//
// Memory only, this browser tab only: it is customer data, nothing is written
// to storage. `setListOwner` empties it when another person signs in.
import client from '../../api/client';

const MAX = 24;
const store = new Map();          // key -> { data, seq, warm }
let owner = null;

const clean = (params) => Object.fromEntries(
  Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)));
const keyOf = (url, params) => `${url}?${JSON.stringify(clean(params))}`;

const trim = () => {
  for (const k of store.keys()) {
    if (store.size <= MAX) break;
    if (!store.get(k).warm) store.delete(k);
  }
};

export const clearLists = () => store.clear();

// The lists belong to one person. A different one starts with none.
// Answers true when the person changed (the caller drops its other caches).
export const setListOwner = (id) => {
  if (!id || id === owner) return false;
  const changed = owner !== null;
  owner = id; store.clear();
  return changed;
};

// A list the caller put together itself (several requests drained into one).
export const putList = (url, params, data) => {
  const key = keyOf(url, params);
  const seq = (store.get(key)?.seq || 0) + 1;
  store.delete(key);
  store.set(key, { data, seq, warm: null });
  trim();
};

// What is held for this list, however old (the caller re-reads it anyway).
export const peekList = (url, params) => store.get(keyOf(url, params))?.data;

// The list from the server, always asked again -- with ONE exception: a read
// started by pointing at the tab (`warmList`) is taken over by the click that
// follows, once. A reload after a change must never be handed a read that
// began before the change, so two ordinary reads are never shared; `seq`
// keeps the older of two answers from overwriting the newer one.
export function getList(url, params) {
  const key = keyOf(url, params);
  const hit = store.get(key);
  if (hit?.warm) {
    const p = hit.warm;
    hit.warm = null;
    return p;
  }
  return ask(key, url, params, false);
}

function ask(key, url, params, warm) {
  const cur = store.get(key) || {};
  const seq = (cur.seq || 0) + 1;
  const asker = owner;
  const promise = client.get(url, { params }).then(
    (r) => {
      const now = store.get(key);
      if (asker !== owner) return r.data;      // another person signed in meanwhile
      if (!now || now.seq === seq) {
        store.delete(key);                     // newest last
        store.set(key, { data: r.data, seq, warm: null });
        trim();
      }
      return r.data;
    },
    (e) => {
      const now = store.get(key);
      if (now && now.warm === promise) now.warm = null;
      if (now && now.data === undefined && !now.warm && now.seq === seq) store.delete(key);
      throw e;
    },
  );
  store.set(key, { data: cur.data, seq, warm: warm ? promise : (cur.warm || null) });
  return promise;
}

// Ask ahead (pointer resting on a tab). Errors are the real load's to report.
export const warmList = (url, params) => {
  const key = keyOf(url, params);
  const hit = store.get(key);
  if (hit && (hit.data !== undefined || hit.warm)) return;
  ask(key, url, params, true).catch(() => {});
};
