/**
 * Ordered execution of async thunks.
 *
 * Concurrency is NOT capped here: the cap is a run-global semaphore held around
 * every child spawn in `UltracodeRun.agent`, so a script that bypasses
 * `parallel()` (e.g. `Promise.all(xs.map(x => agent(x)))`) is bounded too. This
 * layer only preserves input order and implements `failFast`.
 */

import * as os from "node:os";

/** Default cap for the run-global semaphore: leave headroom, never exceed 16. */
export const defaultConcurrency = () => Math.max(1, Math.min(16, (os.cpus()?.length ?? 4) - 2));

export interface RunBoundedOptions {
  failFast?: boolean;
  /** Fired once on the first failure of a `failFast` batch, to kill work still in flight. */
  onFailFast?: () => void;
}

/**
 * Run every task, keeping results in input order.
 *
 * Default (`failFast` false): reject-tolerant — a thrown task yields `null` in
 * its slot instead of rejecting the whole batch, so callers can `.filter(Boolean)`.
 *
 * `failFast` true: `onFailFast` fires on the first failure (the caller uses it to
 * kill in-flight children), the batch waits for the cancelled siblings to settle,
 * then rejects with the first error. Waiting is what keeps the rejection free of
 * orphaned processes.
 */
export const runBounded = async <T>(
  tasks: Array<() => Promise<T>>,
  opts: RunBoundedOptions = {},
) => {
  const results: Array<T | null> = new Array(tasks.length).fill(null);
  if (tasks.length === 0) return results;
  const { failFast = false, onFailFast } = opts;
  const failures: unknown[] = [];

  await Promise.all(
    tasks.map(async (task, index) => {
      try {
        results[index] = await task();
      } catch (error) {
        results[index] = null;
        if (!failFast) return;
        failures.push(error);
        if (failures.length === 1) onFailFast?.();
      }
    }),
  );

  if (failures.length > 0) throw failures[0];
  return results;
};
