/**
 * In-memory registry of currently-live ultracode runs. Stores the LIVE record
 * reference (mutated in place during a run) so the `/ultracodes` overlay can list
 * active runs alongside on-disk recent ones and keep showing fresh progress.
 */

import type { UltracodeRunRecord } from "../runtime/types.ts";

const active = new Map<string, UltracodeRunRecord>();

/** Register a live run by its runId, storing the mutable record reference. */
export const registerRun = (record: UltracodeRunRecord): void => {
  active.set(record.runId, record);
};

/** Drop a run from the registry (e.g. on finalize/cleanup). */
export const unregisterRun = (runId: string): void => {
  active.delete(runId);
};

/** All live runs, newest first by start time. */
export const listActiveRuns = (): UltracodeRunRecord[] =>
  [...active.values()].sort((a, b) => b.startTime - a.startTime);

/** Look up one live run by id. */
export const getActiveRun = (runId: string): UltracodeRunRecord | undefined =>
  active.get(runId);

/**
 * Abort handles for runs that can still be stopped. Kept here rather than in the
 * extension entry point so the overlay can cancel without importing it back.
 */
const cancellers = new Map<string, () => void>();

/** Make a run cancellable. `abort` must tolerate being called more than once. */
export const registerCancel = (runId: string, abort: () => void): void => {
  cancellers.set(runId, abort);
};

/** Drop a run's abort handle (on finalize/cleanup). */
export const unregisterCancel = (runId: string): void => {
  cancellers.delete(runId);
};

/** Ids of runs that are still cancellable. */
export const listCancellableRuns = (): string[] => [...cancellers.keys()];

/** True when this run still has a live abort handle. */
export const isCancellable = (runId: string): boolean => cancellers.has(runId);

/** Abort a live run. Returns false when that run is not live. */
export const cancelRun = (runId: string): boolean => {
  const abort = cancellers.get(runId);
  if (!abort) return false;
  abort();
  return true;
};
