// Feeds the engine-hours model (lib/engineActivity) from Firestore.
//
// Lifetime hours need every engine edge the unit has ever logged, which the
// generic 50/500-event feeds can't promise (motion and schedule events crowd
// engine edges out of a fixed-size page). So this hook queries engine edges
// only, in two parts:
//   • a live listener on the newest LIVE_LIMIT edges, so a start/stop shows
//     up immediately, and
//   • a one-time paged backfill of everything older.
// Both land in a per-unit cache keyed by document id. Events are append-only,
// so the cache only grows and reopening the tab costs no extra history reads.
//
// The (kind, at desc) composite index this relies on already exists — the
// Sentry tab's motion filter uses it.

import { useEffect, useMemo, useState } from 'react';
import {
  collection,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { getFirebase } from '../firebase/config';
import { computeEngineActivity, type EngineActivity } from '../lib/engineActivity';
import type { RawFuelEvent } from '../lib/fuelModel';

const ENGINE_KINDS = ['engine.start', 'engine.stop'];
const LIVE_LIMIT = 200;
const BACKFILL_PAGE = 1000;
const BACKFILL_MAX_PAGES = 20;       // 20k edges ≈ many years of runs
const TICK_MS = 30_000;

type UnitCache = {
  events: Map<string, RawFuelEvent>;
  backfilled: boolean;
  truncated: boolean;                // hit BACKFILL_MAX_PAGES; total is a floor
};

const caches = new Map<string, UnitCache>();

function cacheFor(unitId: string): UnitCache {
  let c = caches.get(unitId);
  if (!c) {
    c = { events: new Map(), backfilled: false, truncated: false };
    caches.set(unitId, c);
  }
  return c;
}

function ingest(cache: UnitCache, docs: QueryDocumentSnapshot[]): void {
  for (const d of docs) {
    const data = d.data();
    // Skip docs whose server timestamp hasn't materialized yet.
    if (!data.at || typeof data.at.toMillis !== 'function') continue;
    cache.events.set(d.id, {
      kind: String(data.kind),
      atMs: data.at.toMillis(),
      payload: (data.payload ?? {}) as Record<string, unknown>,
    });
  }
}

export interface UseEngineActivity {
  loading: boolean;                  // first load, including the history backfill
  activity: EngineActivity;
  /** True when history was too long to read in full; totalHours is a minimum. */
  truncated: boolean;
  error: Error | null;
}

export function useEngineActivity(
  unitId: string | null,
  timeZone: string | null | undefined,
): UseEngineActivity {
  // Bumped whenever the cache changes, to recompute the memo below.
  const [version, setVersion] = useState(0);
  const [liveLoaded, setLiveLoaded] = useState(false);
  const [backfilled, setBackfilled] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    setError(null);
    if (!unitId) {
      setLiveLoaded(false);
      setBackfilled(false);
      return;
    }
    const cache = cacheFor(unitId);
    setLiveLoaded(cache.events.size > 0);
    setBackfilled(cache.backfilled);
    setVersion((v) => v + 1);

    let cancelled = false;
    const { db } = getFirebase();
    const col = collection(db, 'units', unitId, 'events');
    const base = [where('kind', 'in', ENGINE_KINDS), orderBy('at', 'desc')] as const;

    const backfill = async (after: QueryDocumentSnapshot) => {
      let cursor = after;
      for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
        const snap = await getDocs(
          query(col, ...base, startAfter(cursor), limit(BACKFILL_PAGE)),
        );
        if (cancelled) return;
        ingest(cache, snap.docs);
        if (snap.size < BACKFILL_PAGE) {
          cache.backfilled = true;
          return;
        }
        cursor = snap.docs[snap.docs.length - 1];
      }
      cache.backfilled = true;
      cache.truncated = true;
    };

    let backfillStarted = cache.backfilled;
    const unsub = onSnapshot(
      query(col, ...base, limit(LIVE_LIMIT)),
      (snap) => {
        ingest(cache, snap.docs);
        setLiveLoaded(true);
        setVersion((v) => v + 1);
        if (backfillStarted) return;
        backfillStarted = true;
        if (snap.size < LIVE_LIMIT) {
          // The live page already holds the unit's whole history.
          cache.backfilled = true;
          setBackfilled(true);
          return;
        }
        backfill(snap.docs[snap.docs.length - 1])
          .catch((e) => {
            // Show what we have rather than nothing; flag it as incomplete.
            cache.truncated = true;
            if (!cancelled) setError(e as Error);
          })
          .finally(() => {
            if (cancelled) return;
            setBackfilled(true);
            setVersion((v) => v + 1);
          });
      },
      (err) => {
        setError(err);
        setLiveLoaded(true);
        setBackfilled(true);
      },
    );
    return () => {
      cancelled = true;
      unsub();
    };
  }, [unitId]);

  // Re-evaluate on a slow tick so a running engine's hours keep counting.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

  const activity = useMemo(() => {
    const events = unitId ? [...cacheFor(unitId).events.values()] : [];
    return computeEngineActivity(events, nowMs, timeZone);
    // `version` stands in for the mutable cache contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitId, version, nowMs, timeZone]);

  return {
    loading: unitId !== null && !(liveLoaded && backfilled),
    activity,
    truncated: unitId ? cacheFor(unitId).truncated : false,
    error,
  };
}
