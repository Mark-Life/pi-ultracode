/**
 * Ordered execution of async thunks, and staged per-item chains.
 *
 * Concurrency is NOT capped here: the cap is a run-global semaphore held around
 * every child spawn in `UltracodeRun.agent`, so a script that bypasses
 * `parallel()` (e.g. `Promise.all(xs.map(x => agent(x)))`) is bounded too. This
 * layer only preserves input order and implements `failFast`.
 *
 * The same holds for `runPipeline`: do not add a second limiter here. Child
 * spawns are what needs bounding and they already are; a pure transform stage
 * costs nothing and gains nothing from a queue.
 */

import * as os from "node:os";

/** Default cap for the run-global semaphore: leave headroom, never exceed 16. */
export const defaultConcurrency = () => Math.max(1, Math.min(16, (os.cpus()?.length ?? 4) - 2));

export interface RunBoundedOptions {
  failFast?: boolean;
  /** Fired once on the first failure of a `failFast` batch, to kill work still in flight. */
  onFailFast?: () => void;
}

/** How an author would name what they passed, for an argument error. */
export const typeName = (value: unknown): string => (value === null ? "null" : typeof value);

/**
 * What is wrong with a `parallel()` call's arguments, or `undefined` when they
 * are usable. Split out so the runtime can raise it as a rail error, which
 * survives an enclosing batch instead of becoming a `null` slot.
 */
export const parallelArgError = (tasks: unknown): string | undefined => {
  if (!Array.isArray(tasks)) return `parallel() expects an array of tasks, got ${typeName(tasks)}`;
  const notFn = tasks.findIndex((task) => typeof task !== "function");
  if (notFn >= 0) {
    return (
      `parallel() task ${notFn + 1} is not a function (got ${typeName(tasks[notFn])}); ` +
      "pass thunks, e.g. items.map(i => () => agent(i))"
    );
  }
  return undefined;
};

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

/**
 * One stage of a pipeline. It sees the previous stage's result, plus the
 * original item and its index so late stages can label work without stage 1
 * threading context through its return value. The first stage's `prev` is the
 * item itself.
 */
export type PipelineStage<T> = (prev: unknown, item: T, index: number) => unknown;

export interface RunPipelineOptions {
  /** Checked before each stage; true leaves the item's slot `null`. */
  shouldStop?: () => boolean;
}

/** Same for `pipeline()`. */
export const pipelineArgError = <T>(
  items: readonly T[],
  stages: ReadonlyArray<PipelineStage<T>>,
): string | undefined => {
  if (!Array.isArray(items)) return `pipeline() expects an array of items, got ${typeName(items)}`;
  const notFn = stages.findIndex((stage) => typeof stage !== "function");
  if (notFn >= 0) {
    return `pipeline() stage ${notFn + 1} is not a function (got ${typeName(stages[notFn])})`;
  }
  return undefined;
};

/**
 * Run every item through every stage, with no barrier between stages: item A
 * can be in stage 3 while item B is still in stage 1, so the wall clock is the
 * slowest single-item chain rather than the sum of per-stage maxima.
 *
 * An item drops to `null` and skips its remaining stages when a stage throws or
 * returns `null`/`undefined`. Other items keep going. Results stay in input
 * order; with no stages the items pass through unchanged.
 */
export const runPipeline = async <T>(
  items: readonly T[],
  stages: ReadonlyArray<PipelineStage<T>>,
  opts: RunPipelineOptions = {},
): Promise<unknown[]> => {
  const badArgs = pipelineArgError(items, stages);
  if (badArgs) throw new TypeError(badArgs);

  const { shouldStop } = opts;
  const results: unknown[] = new Array(items.length).fill(null);

  await Promise.all(
    items.map(async (item, index) => {
      let value: unknown = item;
      for (const stage of stages) {
        if (shouldStop?.()) return;
        try {
          value = await stage(value, item, index);
        } catch {
          return;
        }
        if (value === null || value === undefined) return;
      }
      results[index] = value;
    }),
  );

  return results;
};
