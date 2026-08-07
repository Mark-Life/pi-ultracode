/**
 * Bounded-concurrency execution of async thunks, preserving input order.
 */

import * as os from "node:os";

/** Default concurrency cap: leave headroom on the machine, never exceed 16. */
export const defaultConcurrency = (): number => Math.max(1, Math.min(16, (os.cpus()?.length ?? 4) - 2));

/**
 * Run `tasks` with at most `concurrency` in flight. Results keep input order.
 * `onSettle` fires as each task resolves/rejects (for live progress).
 *
 * Default (`failFast` false): reject-tolerant — a thrown task yields `null` in
 * its slot instead of rejecting the whole batch, so callers can `.filter(Boolean)`.
 *
 * `failFast` true: like `Promise.all` — reject with the first task's error and
 * stop scheduling further tasks. In-flight siblings are not force-killed (their
 * results are discarded), but no new task starts after the first failure.
 */
export const runBounded = async <T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
  onSettle?: (index: number, error: unknown | null) => void,
  failFast = false,
): Promise<Array<T | null>> => {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const results: Array<T | null> = new Array(tasks.length).fill(null);
  let next = 0;
  let aborted = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (aborted) return;
      const index = next++;
      if (index >= tasks.length) return;
      try {
        const value = await tasks[index]!();
        if (aborted) return;
        results[index] = value;
        onSettle?.(index, null);
      } catch (error) {
        onSettle?.(index, error);
        if (failFast) {
          // First failure rejects the batch; later in-flight failures are
          // swallowed (the batch is already rejecting) to avoid unhandled rejections.
          if (!aborted) {
            aborted = true;
            throw error;
          }
          return;
        }
        results[index] = null;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
};
