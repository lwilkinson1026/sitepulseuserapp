// Engine hour meter.
//
// Keeps units/{unitId}/current/engineStats — lifetime engine run seconds —
// from state changes on units/{unitId}/current/engine.
//
// Why this exists when the app can already add up engine.start / engine.stop
// events: those events are emitted by the Pi from an in-memory edge tracker
// (pi/engine.py _emit_engine_edge_event). When the engine listener restarts
// mid-run the tracker is reset, the boot-time 'idle' write emits no stop
// event, and the run's end is lost for good. The app then has to guess how
// long that run lasted. On UNIT-001 three such lost stops accounted for a
// fifth of the displayed engine hours.
//
// The engine doc itself does not have that hole: the listener always writes
// 'idle' on boot, so a running → not-running change is visible here even when
// no stop event was written. Counting from the doc's transitions, server-side,
// means a restart can no longer lose a run's end.
//
// What it still cannot know: if the Pi loses power mid-run, the engine doc
// stays 'running' until the Pi is back. That span is capped at
// MAX_SPAN_SEC and counted as estimated.
//
// First run for a unit folds the existing event history in as a baseline
// (seed), so the meter starts at the unit's real lifetime figure instead of
// zero. Nothing needs to be run by hand.

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions';
import * as admin from 'firebase-admin';

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

// Mirrors _ENGINE_RUNNING_STATES in pi/engine.py.
const RUNNING_STATES = new Set(['running', 'charging']);

const MAX_SPAN_SEC = 8 * 3600;        // longest a single span may count for
const MIN_UNPAIRED_CAP_SEC = 30 * 60; // floor for the learned lost-stop cap
// History newer than this is left to the live transitions, so the transition
// that triggered the seed is never counted twice.
const SEED_MARGIN_MS = 60_000;
const SEED_PAGE = 1000;
const SEED_MAX_PAGES = 20;

interface Seed {
  runSec: number;
  sessionCount: number;
  estimatedSessions: number;
  openStartMs: number | null;         // a start with no stop yet, at the cut-off
}

// Lifetime runtime from the event log, up to `beforeMs`. Same rules as the
// app's pairEngineSessions (src/lib/fuelModel.ts) — keep the two in step:
// only edges carrying payload.state are real, a start while one is open
// closes the earlier one as "stop lost", and a lost-stop session counts for
// no longer than the longest run actually measured.
async function seedFromEvents(unitId: string, beforeMs: number): Promise<Seed> {
  const col = db.collection(`units/${unitId}/events`);
  const edges: { start: boolean; atMs: number }[] = [];
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  for (let page = 0; page < SEED_MAX_PAGES; page++) {
    let q = col
      .where('kind', 'in', ['engine.start', 'engine.stop'])
      .orderBy('at', 'desc')
      .limit(SEED_PAGE);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    for (const d of snap.docs) {
      const at = d.get('at');
      const state = d.get('payload.state');
      if (!at || typeof at.toMillis !== 'function' || typeof state !== 'string') continue;
      const atMs = at.toMillis();
      if (atMs >= beforeMs) continue;
      edges.push({ start: d.get('kind') === 'engine.start', atMs });
    }
    if (snap.size < SEED_PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  edges.sort((a, b) => a.atMs - b.atMs);

  const paired: number[] = [];
  const unpaired: number[] = [];
  let open: number | null = null;
  for (const e of edges) {
    if (e.start) {
      if (open !== null) unpaired.push((e.atMs - open) / 1000);
      open = e.atMs;
    } else if (open !== null) {
      paired.push((e.atMs - open) / 1000);
      open = null;
    }
  }
  const longest = paired.length ? Math.max(...paired) : 0;
  const cap = longest > 0 ? Math.max(longest, MIN_UNPAIRED_CAP_SEC) : MAX_SPAN_SEC;
  const runSec =
    paired.reduce((a, b) => a + b, 0) +
    unpaired.reduce((a, b) => a + Math.min(b, cap, MAX_SPAN_SEC), 0);
  return {
    runSec,
    sessionCount: paired.length + unpaired.length,
    estimatedSessions: unpaired.length,
    openStartMs: open,
  };
}

export const engineStatsOnEngine = onDocumentWritten(
  { document: 'units/{unitId}/current/engine' },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    const wasRunning = RUNNING_STATES.has(before?.state);
    const isRunning = RUNNING_STATES.has(after?.state);
    // The engine doc is rewritten on every supervisor tick; only a change in
    // running-ness matters here.
    if (wasRunning === isRunning) return;

    const unitId = event.params.unitId;
    const atMs = Date.parse(event.time);
    const ref = db.doc(`units/${unitId}/current/engineStats`);

    // Seeding reads the whole engine history, so do it outside the
    // transaction and only when the meter doesn't exist yet.
    let seed: Seed | null = null;
    if (!(await ref.get()).exists) {
      seed = await seedFromEvents(unitId, atMs - SEED_MARGIN_MS);
    }
    // The listener's boot write carries bootedAt: the run was ended by a
    // restart, not by a stop we observed, so its true end is uncertain.
    const closedByRestart =
      !isRunning && after?.bootedAt != null && !after.bootedAt.isEqual?.(before?.bootedAt);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.data();
      const ts = admin.firestore.Timestamp;

      let totalRunSec: number;
      let sessionCount: number;
      let estimatedSessions: number;
      let runStartedMs: number | null;
      const patch: Record<string, unknown> = {};

      if (cur) {
        // At-least-once delivery: skip a redelivered or out-of-order event.
        if (cur.lastEventId === event.id) return;
        if (typeof cur.lastTransitionMs === 'number' && atMs < cur.lastTransitionMs) return;
        totalRunSec = cur.totalRunSec ?? 0;
        sessionCount = cur.sessionCount ?? 0;
        estimatedSessions = cur.estimatedSessions ?? 0;
        runStartedMs = cur.runStartedAt ? cur.runStartedAt.toMillis() : null;
      } else {
        // Another invocation may have seeded between our read and this
        // transaction; `cur` would be set in that case, so reaching here
        // means the seed is ours to write.
        const s = seed ?? { runSec: 0, sessionCount: 0, estimatedSessions: 0, openStartMs: null };
        totalRunSec = s.runSec;
        sessionCount = s.sessionCount;
        estimatedSessions = s.estimatedSessions;
        runStartedMs = s.openStartMs;
        patch.seededAt = ts.fromMillis(atMs);
        patch.seedRunSec = s.runSec;
      }

      if (isRunning) {
        if (runStartedMs !== null) {
          // History left a start open and the engine is starting again: that
          // earlier run's stop was lost. Unknown length — count none of it.
          estimatedSessions += 1;
          sessionCount += 1;
        }
        runStartedMs = atMs;
      } else if (runStartedMs !== null) {
        const rawSec = Math.max(0, (atMs - runStartedMs) / 1000);
        const spanSec = Math.min(rawSec, MAX_SPAN_SEC);
        totalRunSec += spanSec;
        sessionCount += 1;
        if (closedByRestart || rawSec > MAX_SPAN_SEC) estimatedSessions += 1;
        patch.lastRunEndedAt = ts.fromMillis(atMs);
        patch.lastRunSec = Math.round(spanSec);
        runStartedMs = null;
      }

      tx.set(
        ref,
        {
          ...patch,
          totalRunSec: Math.round(totalRunSec),
          sessionCount,
          estimatedSessions,
          runStartedAt: runStartedMs === null ? null : ts.fromMillis(runStartedMs),
          lastTransitionMs: atMs,
          lastEventId: event.id,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });

    logger.info(`[engineStats] ${unitId}: ${before?.state ?? '∅'} → ${after?.state ?? '∅'}`, {
      seeded: seed !== null,
      closedByRestart,
    });
  },
);
