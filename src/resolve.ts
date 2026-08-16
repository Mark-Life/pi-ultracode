/**
 * Turning a `/ultracode` command line into something runnable.
 *
 * Three jobs. Parsing splits the raw argument string into flags, an optional
 * script path and a JSON tail, tolerating flags before the path, after it, and
 * after the JSON. Resolution then finds the script itself: an explicit path is
 * looked up against cwd and `.pi/ultracode`, while `--resume <runId>` opens the
 * prior run's journal and falls back to the script copy saved in its run dir.
 *
 * Every path that ends up executed goes through `contain` first. Scripts run as
 * host-privileged JavaScript, so a path that resolves through symlinks outside
 * cwd is refused unless the caller opts out via the environment.
 *
 * The third job is reading the runtime ceilings out of the environment. It sits
 * with the entry points on purpose: a value nobody can parse must stop the run
 * before it starts, never be dropped for a default the user did not ask for.
 * The backend choice obeys the same rule; it is parsed next to the backends
 * themselves and re-exported here, so an entry point reads its whole
 * environment from one place.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type ReplayStore, loadJournal } from "./runtime/journal.ts";
import type { UltracodeRunOptions } from "./runtime/run.ts";

export { BACKEND_ENV, parseBackendChoice } from "./runtime/backends/index.ts";
export type { BackendChoice } from "./runtime/backends/index.ts";

const CANDIDATE_SUFFIXES = ["", ".js", ".mjs", ".ultracode.js"];

const ALLOW_OUTSIDE_ENV = "PI_ULTRACODE_ALLOW_OUTSIDE";

/** Real path of `p`, falling back to `p` itself when it cannot be resolved. */
const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** True when `target` is a strict descendant of `root`. */
const isInside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Real path of `candidate`, or a refusal when it resolves (through symlinks)
 * outside cwd. Scripts run as host-privileged JavaScript, so every path that
 * ends up executed goes through here unless the caller opts out via the
 * environment.
 */
const contain = (cwd: string, candidate: string): { path: string } | { error: string } => {
  const root = realOrSelf(path.resolve(cwd));
  const real = realOrSelf(candidate);
  if (process.env[ALLOW_OUTSIDE_ENV] === "1" || isInside(root, real)) return { path: real };
  return {
    error:
      `Refusing to run ${candidate}: it resolves to ${real}, outside ${root}. ` +
      `Set ${ALLOW_OUTSIDE_ENV}=1 to allow scripts from outside the working directory.`,
  };
};

/** Resolve an ultracode path argument against cwd and `.pi/ultracode`. */
const resolveScriptPath = (cwd: string, arg: string): { path: string } | { error: string } => {
  const bases = [path.resolve(cwd, arg), path.resolve(cwd, ".pi", "ultracode", arg)];
  for (const base of bases) {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = base + suffix;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      return contain(cwd, candidate);
    }
  }
  return { error: `Ultracode script not found: ${arg}` };
};

/** The JSON tail of a command: parsed when it is JSON, kept raw when it is not. */
const parseTail = (rest: string): unknown => {
  if (!rest) return undefined;
  try {
    return JSON.parse(rest);
  } catch {
    return rest;
  }
};

interface CommandArgs {
  pathArg?: string;
  scriptArgs: unknown;
  resumeFrom?: string;
  retryFailed: boolean;
  /** Set when the flags cannot be honoured; the caller must refuse the run. */
  error?: string;
}

export const USAGE =
  "Usage: /ultracode <path> [jsonArgs] — or /ultracode [<path>] --resume <runId> [--retry-failed] [jsonArgs]";

/** True for a token that starts the JSON tail rather than a path or a flag. */
const startsTail = (token: string): boolean => /^[[{"]/.test(token);

interface FlagRun {
  text: string;
  resumeFrom?: string;
  retryFailed: boolean;
  sawResume: boolean;
}

/**
 * Peel a run of flags off the end of the JSON tail, so `{"a":1} --resume uc_x`
 * resumes instead of handing the script a string with a flag glued to it. Only
 * whitespace-delimited flag tokens after the JSON are taken.
 */
const takeTrailingFlags = (tail: string): FlagRun => {
  let text = tail;
  let resumeFrom: string | undefined;
  let retryFailed = false;
  let sawResume = false;
  for (;;) {
    const retry = /\s--retry-failed$/.exec(text);
    if (retry) {
      retryFailed = true;
      text = text.slice(0, retry.index);
      continue;
    }
    const inline = /\s--resume=(\S*)$/.exec(text);
    if (inline) {
      sawResume = true;
      resumeFrom ??= inline[1] || undefined;
      text = text.slice(0, inline.index);
      continue;
    }
    const spaced = /\s--resume\s+([^\s-]\S*)$/.exec(text);
    if (spaced) {
      sawResume = true;
      resumeFrom ??= spaced[1];
      text = text.slice(0, spaced.index);
      continue;
    }
    const bare = /\s--resume$/.exec(text);
    if (bare) {
      sawResume = true;
      text = text.slice(0, bare.index);
      continue;
    }
    return { text: text.trim(), resumeFrom, retryFailed, sawResume };
  }
};

/**
 * Split the raw command args into flags, an optional script path and the JSON
 * tail. Flags may sit before or after the path, and after the JSON tail.
 * A resume flag that carries no run id is an error, not a silent full re-run.
 */
export const parseArgs = (raw: string): CommandArgs => {
  let rest = raw.trim();
  let pathArg: string | undefined;
  let resumeFrom: string | undefined;
  let retryFailed = false;
  let sawResume = false;
  const peek = (): string | undefined => /^\S+/.exec(rest)?.[0];
  const eat = (token: string): void => {
    rest = rest.slice(token.length).trimStart();
  };
  for (;;) {
    const token = peek();
    if (!token) break;
    if (token === "--retry-failed") {
      retryFailed = true;
      eat(token);
    } else if (token === "--resume") {
      sawResume = true;
      eat(token);
      const id = peek();
      if (id && !id.startsWith("--") && !startsTail(id)) {
        resumeFrom ??= id;
        eat(id);
      }
    } else if (token.startsWith("--resume=")) {
      sawResume = true;
      resumeFrom ??= token.slice("--resume=".length) || undefined;
      eat(token);
    } else if (pathArg === undefined && !startsTail(token)) {
      pathArg = token;
      eat(token);
    } else break;
  }

  const trailing = takeTrailingFlags(rest);
  const resume = resumeFrom ?? trailing.resumeFrom;
  const retry = retryFailed || trailing.retryFailed;
  const parsed: CommandArgs = {
    pathArg,
    scriptArgs: parseTail(trailing.text),
    resumeFrom: resume,
    retryFailed: retry,
  };
  if ((sawResume || trailing.sawResume) && !resume) {
    return { ...parsed, error: `--resume needs a run id.\n${USAGE}` };
  }
  if (retry && !resume) {
    return { ...parsed, error: `--retry-failed only applies to a resume.\n${USAGE}` };
  }
  return parsed;
};

/** The runtime ceilings an entry point may pass to a run. */
export type RailLimits = Pick<
  UltracodeRunOptions,
  "maxAgents" | "maxBatchItems" | "agentTimeoutMs" | "maxCost"
>;

type RailEnvName =
  | "PI_ULTRACODE_MAX_AGENTS"
  | "PI_ULTRACODE_MAX_BATCH"
  | "PI_ULTRACODE_AGENT_TIMEOUT_MS"
  | "PI_ULTRACODE_MAX_COST";

const RAIL_ENV: ReadonlyArray<{ key: keyof RailLimits; env: RailEnvName; whole: boolean }> = [
  { key: "maxAgents", env: "PI_ULTRACODE_MAX_AGENTS", whole: true },
  { key: "maxBatchItems", env: "PI_ULTRACODE_MAX_BATCH", whole: true },
  { key: "agentTimeoutMs", env: "PI_ULTRACODE_AGENT_TIMEOUT_MS", whole: true },
  { key: "maxCost", env: "PI_ULTRACODE_MAX_COST", whole: false },
];

/**
 * Read the ceilings from the environment. Every unset variable leaves the
 * runtime default in place; every unusable value is refused by name, because a
 * ceiling someone tried to set and silently lost is worse than none.
 */
export const parseRailLimits = (
  env: Record<string, string | undefined> = process.env,
): RailLimits | { error: string } => {
  const limits: RailLimits = {};
  const problems: string[] = [];
  for (const { key, env: name, whole } of RAIL_ENV) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    // Plain decimal only: `Number("0x10")` is 16 and `Number("1e3")` is 1000,
    // neither of which is what someone typing them meant by a ceiling.
    const written = whole ? /^\d+$/.test(raw) : /^\d+(\.\d+)?$|^\.\d+$/.test(raw);
    const value = Number(raw);
    const usable =
      written && Number.isFinite(value) && value > 0 && (!whole || Number.isInteger(value));
    if (!usable) {
      problems.push(
        `${name} must be a positive ${whole ? "whole number" : "number"}, got "${raw}"`,
      );
      continue;
    }
    limits[key] = value;
  }
  return problems.length > 0 ? { error: problems.join("\n") } : limits;
};

/** What a prior run left behind: its journal, its record and its run dir. */
export interface PriorRun {
  runId: string;
  dir: string;
  replay: ReplayStore;
  loaded: number;
  /** Journal lines that could not be read back. */
  skipped: number;
  scriptPath?: string;
  args?: unknown;
}

const runsDir = (cwd: string): string => path.resolve(cwd, ".pi", "ultracode", "runs");

/**
 * Open a prior run for replay. A run id with no journal is refused rather than
 * quietly run live: a resume that spawns everything again is a billing surprise.
 */
export const loadPriorRun = (
  cwd: string,
  runId: string,
  retryFailed: boolean,
): PriorRun | { error: string } => {
  // Leading dot excluded so `..` cannot walk out of the runs directory.
  if (!/^\w[\w.-]*$/.test(runId)) return { error: `Not a valid ultracode run id: ${runId}` };
  const dir = path.join(runsDir(cwd), runId);
  const journalFile = path.join(dir, "journal.jsonl");
  let replay: ReplayStore;
  try {
    replay = loadJournal(journalFile, { retryFailed });
  } catch {
    return { error: `Cannot resume ${runId}: no journal at ${journalFile}` };
  }
  const { loaded, skipped } = replay.stats();
  if (loaded === 0) {
    return {
      error:
        `Cannot resume ${runId}: its journal holds no reusable agent results` +
        `${retryFailed ? " once --retry-failed drops the failed ones" : ""}.`,
    };
  }
  let record: { scriptPath?: unknown; args?: unknown } = {};
  try {
    record = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8"));
  } catch {
    /* the journal alone is enough to replay */
  }
  return {
    runId,
    dir,
    replay,
    loaded,
    skipped,
    scriptPath: typeof record.scriptPath === "string" ? record.scriptPath : undefined,
    args: record.args,
  };
};

interface ScriptSource {
  path: string;
  source: string;
  /** Set when the source did not come from where the caller asked. */
  note?: string;
}

const readSource = (file: string): ScriptSource | { error: string } => {
  try {
    return { path: file, source: fs.readFileSync(file, "utf8") };
  } catch (e) {
    return { error: `Cannot read ${file}: ${(e as Error).message}` };
  }
};

/**
 * Pick the script to run. An explicit path always wins; a resume without one
 * re-reads the prior run's script, falling back to the copy in its run dir.
 */
export const resolveScript = (
  cwd: string,
  pathArg: string | undefined,
  prior?: PriorRun,
): ScriptSource | { error: string } => {
  if (pathArg !== undefined) {
    const resolved = resolveScriptPath(cwd, pathArg);
    return "error" in resolved ? resolved : readSource(resolved.path);
  }
  if (!prior) return { error: "Ultracode script not specified" };
  if (prior.scriptPath) {
    const resolved = resolveScriptPath(cwd, prior.scriptPath);
    if (!("error" in resolved)) {
      const read = readSource(resolved.path);
      if (!("error" in read)) return read;
    }
  }
  // The saved copy is executed like any other script, so it passes the same
  // containment check: the run dir may hold a symlink out of the tree.
  const saved = path.join(prior.dir, "script.js");
  const contained = contain(cwd, saved);
  if ("error" in contained) return contained;
  const read = readSource(contained.path);
  if ("error" in read) {
    return {
      error:
        `Cannot resume ${prior.runId}: ${prior.scriptPath ?? "the original script"} is gone ` +
        `and ${saved} cannot be read. Pass a path explicitly.`,
    };
  }
  return { ...read, note: `Original script unavailable — running the copy saved in ${prior.dir}` };
};
