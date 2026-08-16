/**
 * SDK backend: children run as in-process pi sessions inside a supervised
 * worker thread — one worker per cwd, created lazily and reused.
 *
 * The worker is there for containment, not for parallelism. pi's interactive
 * mode turns any uncaught exception into `process.exit(1)`, so one stray
 * rejection from a child would take the host TUI down with it. A worker thread
 * contains that, but only while the parent listens for `"error"`: without that
 * listener node re-raises the failure here and the TUI dies anyway. Sessions
 * inside one worker overlap freely, since the thread is idle during a provider
 * round trip.
 *
 * The cost of the trade: a worker that dies fails every child running in it.
 * Those become ordinary agent failures, so the run continues and a resume
 * replays whatever the journal already holds.
 */

import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { emptyUsage } from "../types.ts";
import type {
  AgentBackend,
  AgentProgressPatch,
  ChildRunRequest,
  ChildSpec,
  SpawnOutcome,
} from "./types.ts";

/** Parent to worker. Structured-clone-safe: plain data only. */
export interface WorkerRunRequest {
  kind: "run";
  id: number;
  prompt: string;
  spec: ChildSpec;
}

export interface WorkerCancelRequest {
  kind: "cancel";
  id: number;
}

export type WorkerInbound = WorkerRunRequest | WorkerCancelRequest;

/** Worker to parent. */
export interface WorkerProgressMessage {
  kind: "progress";
  id: number;
  patch: AgentProgressPatch;
}

export interface WorkerResultMessage {
  kind: "result";
  id: number;
  outcome: SpawnOutcome;
  /** True when the child stopped because it was canceled, not because it answered. */
  aborted: boolean;
}

export type WorkerOutbound = WorkerProgressMessage | WorkerResultMessage;

/** How long a canceled child may take to wind itself down before the worker dies. */
const CANCEL_GRACE_MS = 5_000;

/**
 * How long an idle worker is kept for the next child before it is terminated.
 *
 * Not just housekeeping: node's worker stdio capture holds a referenced
 * MessagePort that `worker.unref()` does not release, so an idle worker keeps
 * the host process alive on its own. Only `terminate()` lets it go, and a
 * non-interactive host (`pi -p`) would otherwise never exit.
 */
const IDLE_SHUTDOWN_MS = 2_000;

/** Captured worker output kept for failure reports, newest bytes only. */
const OUTPUT_TAIL_CHARS = 4_000;

const isBunHost = (): boolean => typeof process.versions.bun === "string";

const canceledOutcome = (): SpawnOutcome => ({
  messages: [],
  usage: emptyUsage(),
  toolCalls: 0,
  exitCode: 1,
  stderr: "canceled",
});

/** Every parent-side failure is a transport failure: no child ever ran for it. */
const failureOutcome = (stderr: string): SpawnOutcome => ({
  messages: [],
  usage: emptyUsage(),
  toolCalls: 0,
  exitCode: 1,
  stderr,
  transportFailure: true,
});

const SDK_SPECIFIER = "@earendil-works/pi-coding-agent";

/**
 * Where the worker finds pi.
 *
 * The extension itself never resolves this specifier by node's rules: pi loads
 * it through jiti with an alias map pointing at pi's own copy. A worker thread
 * gets none of that, and on an installed extension there is no
 * pi-coding-agent above the worker file to find. So resolve it here, where the
 * alias applies, and hand the worker the absolute path — which also means the
 * children run the host's pi rather than a second copy.
 */
const sdkEntry = ((): string | undefined => {
  try {
    return import.meta.resolve(SDK_SPECIFIER);
  } catch {
    return undefined;
  }
})();

const workerEntry = new URL("./worker.ts", import.meta.url);

/**
 * Node refuses to strip types from a `.ts` file under `node_modules`, which is
 * exactly where an installed extension lives. jiti — pi's own extension loader
 * — has no such rule, so bootstrap the worker through it in that case. Bun
 * loads TypeScript from anywhere and needs none of this.
 */
const transpileBootstrap = (): string | undefined => {
  if (isBunHost()) return undefined;
  if (!workerEntry.pathname.includes("/node_modules/")) return undefined;
  let jitiPath: string;
  try {
    jitiPath = createRequire(sdkEntry ?? import.meta.url).resolve("jiti");
  } catch {
    return undefined;
  }
  const entry = JSON.stringify(workerEntry.href);
  // The same alias pi's loader passes, so a value import of the SDK anywhere
  // under the worker resolves to the host's copy too.
  const options = sdkEntry
    ? `{ alias: { ${JSON.stringify(SDK_SPECIFIER)}: ${JSON.stringify(fileURLToPath(sdkEntry))} } }`
    : "{}";
  return [
    `const { createJiti } = await import(${JSON.stringify(jitiPath)});`,
    `await createJiti(${entry}, ${options}).import(${entry});`,
  ].join("\n");
};

const createWorkerThread = (cwd: string): Worker => {
  const options: WorkerOptions = {
    // The recursion guard the subprocess backend sets travels the same way: the
    // worker gets its own copy of the environment.
    env: { ...process.env, PI_ULTRACODE_CHILD: "1" },
    workerData: { cwd, sdkEntry },
    // Captured, never inherited: anything a child prints would otherwise land
    // in the host terminal and corrupt the TUI.
    stdout: true,
    stderr: true,
  };
  const bootstrap = transpileBootstrap();
  return bootstrap
    ? new Worker(bootstrap, { ...options, eval: true })
    : new Worker(workerEntry, options);
};

interface PendingChild {
  settle: (outcome: SpawnOutcome) => void;
  onProgress?: (patch: AgentProgressPatch) => void;
  /** Detach the abort listener and the cancel escalation timer. */
  release: () => void;
}

interface WorkerHandle {
  worker: Worker;
  /** Resolved directory this worker is pinned to; also its key in `workers`. */
  cwd: string;
  pending: Map<number, PendingChild>;
  /** Tail of the worker's captured stdout+stderr, reported when it dies. */
  output: string;
  /** Pending termination of an idle worker, cancelled when work arrives. */
  idleTimer?: ReturnType<typeof setTimeout>;
}

const workers = new Map<string, WorkerHandle>();
let nextRequestId = 0;

const cancelIdleShutdown = (handle: WorkerHandle): void => {
  if (!handle.idleTimer) return;
  clearTimeout(handle.idleTimer);
  handle.idleTimer = undefined;
};

/** Retire a worker that has been idle long enough, freeing the thread and the host process. */
const scheduleIdleShutdown = (handle: WorkerHandle): void => {
  cancelIdleShutdown(handle);
  handle.idleTimer = setTimeout(() => {
    handle.idleTimer = undefined;
    if (handle.pending.size > 0) return;
    if (workers.get(handle.cwd) === handle) workers.delete(handle.cwd);
    void handle.worker.terminate();
  }, IDLE_SHUTDOWN_MS);
  handle.idleTimer.unref?.();
};

/** Fail every child of a dead worker and drop it, so the next call starts a fresh one. */
const discardWorker = (handle: WorkerHandle, reason: string): void => {
  if (workers.get(handle.cwd) === handle) workers.delete(handle.cwd);
  cancelIdleShutdown(handle);
  const tail = handle.output.trim();
  const detail = tail ? `${reason}\n${tail}` : reason;
  const orphans = [...handle.pending.values()];
  handle.pending.clear();
  for (const child of orphans) {
    child.release();
    child.settle(failureOutcome(detail));
  }
};

const handleWorkerMessage = (handle: WorkerHandle, message: WorkerOutbound): void => {
  const child = handle.pending.get(message.id);
  if (!child) return;
  if (message.kind === "progress") {
    child.onProgress?.(message.patch);
    return;
  }
  handle.pending.delete(message.id);
  child.release();
  // An idle worker must not hold the host process open.
  if (handle.pending.size === 0) {
    handle.worker.unref();
    scheduleIdleShutdown(handle);
  }
  child.settle(message.aborted ? canceledOutcome() : message.outcome);
};

/** `cwd` is already resolved: one directory is one worker, whatever string reached it. */
const ensureWorker = (cwd: string): WorkerHandle => {
  const existing = workers.get(cwd);
  if (existing) {
    cancelIdleShutdown(existing);
    return existing;
  }
  const worker = createWorkerThread(cwd);
  const handle: WorkerHandle = { worker, cwd, pending: new Map(), output: "" };
  workers.set(cwd, handle);

  const drain = (chunk: unknown): void => {
    handle.output = `${handle.output}${String(chunk)}`.slice(-OUTPUT_TAIL_CHARS);
  };
  // Null on bun, which ignores the capture options.
  worker.stdout?.on("data", drain);
  worker.stderr?.on("data", drain);

  // Attached before any work is sent: this is the whole containment story.
  worker.on("message", (message: WorkerOutbound) => handleWorkerMessage(handle, message));
  worker.on("error", (error) => discardWorker(handle, `sdk worker crashed: ${String(error)}`));
  // Exit codes differ by runtime, so the code is a detail in the message and
  // never a branch.
  worker.on("exit", (code) => discardWorker(handle, `sdk worker exited (code ${code})`));
  worker.unref();
  return handle;
};

const runChild = ({
  prompt,
  spec,
  attempt,
  signal,
  onProgress,
}: ChildRunRequest): Promise<SpawnOutcome> => {
  if (signal?.aborted) return Promise.resolve(canceledOutcome());
  // A relative cwd is legal — the subprocess backend hands it to `spawn`, which
  // resolves it — so resolve it here too, or one directory reached by two
  // strings would cost two workers and two copies of the SDK module graph.
  const cwd = path.resolve(spec.cwd);
  const resolvedSpec: ChildSpec = { ...spec, cwd };
  let handle: WorkerHandle;
  try {
    handle = ensureWorker(cwd);
  } catch (error) {
    return Promise.resolve(failureOutcome(`sdk worker could not start: ${String(error)}`));
  }

  const id = ++nextRequestId;
  return new Promise<SpawnOutcome>((resolve) => {
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      handle.worker.postMessage({ kind: "cancel", id } satisfies WorkerInbound);
      // A cancel the worker cannot answer — a wedged provider stream, say —
      // costs the whole worker. Its other children fail with that reason in
      // their stderr, which is where the run transcript picks it up.
      cancelTimer = setTimeout(() => {
        if (!handle.pending.has(id)) return;
        void handle.worker.terminate();
        discardWorker(
          handle,
          `sdk worker terminated: a canceled child did not stop within ${CANCEL_GRACE_MS} ms`,
        );
      }, CANCEL_GRACE_MS);
      cancelTimer.unref?.();
    };

    const release = (): void => {
      if (cancelTimer) clearTimeout(cancelTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    handle.pending.set(id, { settle: resolve, onProgress, release });
    handle.worker.ref();
    onProgress?.({ state: "running", attempt });
    handle.worker.postMessage({
      kind: "run",
      id,
      prompt,
      spec: resolvedSpec,
    } satisfies WorkerInbound);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
};

/** Terminate every worker. For host shutdown and harnesses; in-flight children fail. */
export const disposeSdkWorkers = async (): Promise<void> => {
  const handles = [...workers.values()];
  workers.clear();
  await Promise.all(
    handles.map(async (handle) => {
      discardWorker(handle, "sdk worker shut down");
      await handle.worker.terminate();
    }),
  );
};

export const sdkBackend: AgentBackend = {
  name: "sdk",
  runChild,
};
