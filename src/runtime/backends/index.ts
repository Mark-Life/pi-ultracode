/**
 * Which transport a child agent runs through.
 *
 * `PI_ULTRACODE_BACKEND=spawn|sdk`, default `spawn`. The SDK backend is faster
 * — no `pi` process to boot per child — but it has not yet carried a wide
 * fan-out inside a live TUI, so opting in stays explicit for now.
 *
 * Two refusals matter here. A value nobody can read stops the run at the entry
 * point instead of quietly reverting to the default, because a backend someone
 * asked for and silently lost is worse than none. And on bun, `sdk` steps aside
 * for `spawn`: bun ignores the worker's `stdout`/`stderr` capture options, so a
 * child's `console.log` would print straight into the user's terminal and
 * corrupt the TUI.
 *
 * `parseBackendChoice` is what an entry point calls (re-exported from
 * `resolve.ts` beside the rail limits). `activeBackend` is what `agent.ts`
 * calls per child: same environment, same function, so the transport the run
 * records is the transport it used.
 */

import { sdkBackend } from "./sdk.ts";
import { spawnBackend } from "./spawn.ts";
import type { AgentBackend, BackendName } from "./types.ts";

export const BACKEND_ENV = "PI_ULTRACODE_BACKEND";

export const DEFAULT_BACKEND: BackendName = "spawn";

const BACKEND_NAMES: readonly BackendName[] = ["spawn", "sdk"];

const isBackendName = (value: string): value is BackendName =>
  (BACKEND_NAMES as readonly string[]).includes(value);

/** The host runtime, not the platform: bun on linux has the same limitation. */
const runningOnBun = (): boolean => typeof process.versions.bun === "string";

export interface BackendChoice {
  backend: BackendName;
  /** Set when the choice was overridden; the caller shows it once per run. */
  warning?: string;
}

/**
 * Read the backend from the environment. An unset variable leaves the default
 * in place, an unusable value is refused by name, and `sdk` on a bun host falls
 * back to `spawn` with the reason attached.
 */
export const parseBackendChoice = (
  env: Record<string, string | undefined> = process.env,
  onBun: boolean = runningOnBun(),
): BackendChoice | { error: string } => {
  const raw = env[BACKEND_ENV]?.trim();
  if (!raw) return { backend: DEFAULT_BACKEND };
  if (!isBackendName(raw)) {
    return {
      error: `${BACKEND_ENV} must be one of ${BACKEND_NAMES.join(", ")}, got "${raw}"`,
    };
  }
  if (raw === "sdk" && onBun) {
    return {
      backend: "spawn",
      warning:
        `${BACKEND_ENV}=sdk needs a node host: bun cannot capture a worker's output, so a ` +
        "child agent would print into this terminal. Running the spawn backend instead.",
    };
  }
  return { backend: raw };
};

/**
 * The backend for this environment, with no refusal to report. An unusable
 * value lands on the default here: the entry points already stop the run for
 * it, and by the time a child is being spawned there is nobody left to tell.
 */
export const activeBackendName = (
  env: Record<string, string | undefined> = process.env,
): BackendName => {
  const choice = parseBackendChoice(env);
  return "error" in choice ? DEFAULT_BACKEND : choice.backend;
};

export const backendFor = (name: BackendName): AgentBackend =>
  name === "sdk" ? sdkBackend : spawnBackend;

/** Transport for every child, resolved per call so the environment always wins. */
export const activeBackend = (
  env: Record<string, string | undefined> = process.env,
): AgentBackend => backendFor(activeBackendName(env));
