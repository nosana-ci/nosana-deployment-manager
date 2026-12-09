/** Minimum delay when deferring an EXTEND, so a stale chain read cannot spin it. */
const DEFER_MIN_MS = 60_000;

/** When a deferred EXTEND runs: at `due`, but never sooner than `DEFER_MIN_MS` from now. */
export function deferredDueAt(due: Date): Date {
  return new Date(Math.max(due.getTime(), Date.now() + DEFER_MIN_MS));
}
