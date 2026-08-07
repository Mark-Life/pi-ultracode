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
