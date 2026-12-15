// What HR says about a person, for the screens: left / on leave today / leave
// coming up. Read from GET /hrms/people (the CRM's cache of the HRMS roster,
// mig 371). One fetch shared by every component on the page, kept 2 minutes.
//
// Nothing is shown unless a superadmin switched "Read people and leave" on
// for an HR link: until then the list is empty and every badge renders
// nothing. A role the server does not answer (403) is the same empty list --
// the badge is extra information, never a reason to break a screen.
import { useEffect, useState } from 'react';
import client from '../api/client';

const TTL = 2 * 60 * 1000;
let cache = { at: 0, map: new Map() };
let inflight = null;

function load() {
  if (Date.now() - cache.at < TTL) return Promise.resolve(cache.map);
  if (!inflight) {
    inflight = client.get('hrms/people')
      .then((r) => new Map((r.data?.people || []).map((p) => [p.user_id, p])))
      .catch(() => new Map())
      .then((map) => { cache = { at: Date.now(), map }; inflight = null; return map; });
  }
  return inflight;
}

/** Map(user_id -> { left, on_leave_today, leave_until, upcoming_leave, department, designation, manager_name }) */
export default function useHrPeople(enabled = true) {
  const [map, setMap] = useState(cache.map);
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    load().then((m) => { if (alive) setMap(m); });
    return () => { alive = false; };
  }, [enabled]);
  return map;
}
