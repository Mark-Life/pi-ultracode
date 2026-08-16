/**
 * Agent journal: the append-only `journal.jsonl` a run writes next to
 * `run.json`, and the replay store a resumed run reads it back through.
 *
 * Every `agent()` call is keyed by its content — prompt plus the options that
 * change what the child does (schema, model, agentType, tools, system, effort,
 * cwd). `label` and `phase` are display-only and stay out of the key, so
 * renaming a call does not throw its result away.
 *
 * Replay is prefix-only: the store closes on the first key it cannot serve,
 * after which everything runs live. A barrier is the honest rule here — with
 * content keys, an unchanged call downstream of a changed one would otherwise
 * be served a result computed from input that no longer exists, and "first
 * miss" is order-sensitive under concurrency anyway.
 *
 * Results for one key form a queue. Two calls sharing a key are interchangeable
 * (nothing outside the key reaches the child), but the queue is built in
 * completion order while it is drained in call order, so a replayed entry's
 * `label`, `attempts` and timings may come from a sibling call.
 *
 * Failed calls are journaled and replayed like any other, so a resume does not
 * silently re-bill a dead agent. `retryFailed` turns them into tombstones: that
 * one call runs live, the store stays open, and every later result still
 * replays.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeTools } from "./agent.ts";
import type { AgentOptions } from "./types.ts";

/** Last-resort serializer: survives cycles, `Map`/`Set` and `BigInt`. */
export const safeStringify = (value: unknown, space: number = 2): string => {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(
      value,
      (_key, v: unknown) => {
        if (typeof v === "bigint") return `${v}`;
        if (v instanceof Map) return Object.fromEntries(v);
        if (v instanceof Set) return [...v];
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[circular]";
          seen.add(v);
        }
        return v;
      },
      space,
    ) ?? "null"
  );
};

// ------------------------------------------------------------------- keys

/**
 * Deterministic JSON: object keys sorted, `undefined` members dropped, arrays
 * left in order. Structurally equal inputs produce byte-equal output.
 */
const canonicalJson = (value: unknown): string => {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): string => {
    if (v === undefined) return "null";
    if (v === null || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v) ?? "null";
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "bigint") return JSON.stringify(`${v}`);
    if (typeof v !== "object") return JSON.stringify(String(v));
    if (seen.has(v)) return '"[circular]"';
    seen.add(v);
    if (Array.isArray(v)) return `[${v.map(walk).join(",")}]`;
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, member]) => `${JSON.stringify(k)}:${walk(member)}`).join(",")}}`;
  };
  return walk(value);
};

/** Content address of one `agent()` call. Display-only options are excluded. */
export const agentKey = (prompt: string, options: AgentOptions = {}): string =>
  crypto
    .createHash("sha256")
    .update(
      canonicalJson({
        prompt,
        schema: options.schema,
        model: options.model,
        agentType: options.agentType,
        tools: normalizeTools(options.tools),
        system: options.system,
        effort: options.effort,
        cwd: options.cwd,
      }),
    )
    .digest("hex");

// ----------------------------------------------------------------- writer

export interface JournalStarted {
  key: string;
  agentIndex: number;
  label: string;
}

export interface JournalResult {
  key: string;
  agentIndex: number;
  label: string;
  ok: boolean;
  /** Resolved value; may be `null`, and is `null` after a terminal failure. */
  value?: unknown;
  error?: string;
  attempts?: number;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  durationMs?: number;
}

export interface JournalWriter {
  appendStarted: (entry: JournalStarted) => void;
  appendResult: (entry: JournalResult) => void;
}

/**
 * Open an append-only journal at `file`. Writes are synchronous so the bytes
 * are on disk before the caller's promise resolves. Persistence is best-effort,
 * but the first failure is reported through `onError` instead of vanishing.
 */
export const openJournal = (file: string, onError?: (message: string) => void): JournalWriter => {
  let reported = false;
  let dirReady = false;

  const write = (line: object): void => {
    try {
      if (!dirReady) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        dirReady = true;
      }
      fs.appendFileSync(file, `${safeStringify(line, 0)}\n`, "utf8");
    } catch (error) {
      if (reported) return;
      reported = true;
      onError?.((error as Error).message);
    }
  };

  return {
    appendStarted: (entry) => write({ type: "started", ...entry, ts: Date.now() }),
    appendResult: (entry) => {
      const ts = Date.now();
      try {
        // Force the value through the serializer here: a value that cannot be
        // written must still produce a line, or the replay multiset shifts.
        safeStringify(entry.value, 0);
      } catch (error) {
        write({
          type: "result",
          key: entry.key,
          agentIndex: entry.agentIndex,
          label: entry.label,
          ok: false,
          value: null,
          error: `result could not be serialized: ${(error as Error).message}`,
          ts,
        });
        return;
      }
      write({ type: "result", ...entry, ts });
    },
  };
};

// ----------------------------------------------------------- replay store

/** One journaled result, as replayed into a later run. */
export interface ReplayEntry {
  key: string;
  ok: boolean;
  value: unknown;
  error?: string;
  attempts: number;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  durationMs?: number;
  /** Label the call carried in the journaled run, for reference only. */
  label?: string;
}

export interface ReplayStats {
  /** Results available to serve (failed ones excluded under `retryFailed`). */
  loaded: number;
  /** Results handed out so far. */
  served: number;
  /** Lines that could not be read as a journal result. */
  skipped: number;
  /** True once a miss has closed the store: everything after runs live. */
  closed: boolean;
}

export interface ReplayStore {
  /**
   * Next journaled result for `key`. `undefined` means run the call live: that
   * closes the store unless the slot was a `retryFailed` tombstone.
   */
  take: (key: string) => ReplayEntry | undefined;
  stats: () => ReplayStats;
}

const toEntry = (raw: Record<string, unknown>): ReplayEntry | undefined => {
  if (raw.type !== "result" || typeof raw.key !== "string") return undefined;
  const attempts = typeof raw.attempts === "number" ? raw.attempts : 1;
  return {
    key: raw.key,
    ok: raw.ok === true,
    value: raw.value ?? null,
    error: typeof raw.error === "string" ? raw.error : undefined,
    attempts,
    tokens: typeof raw.tokens === "number" ? raw.tokens : undefined,
    cost: typeof raw.cost === "number" ? raw.cost : undefined,
    toolCalls: typeof raw.toolCalls === "number" ? raw.toolCalls : undefined,
    durationMs: typeof raw.durationMs === "number" ? raw.durationMs : undefined,
    label: typeof raw.label === "string" ? raw.label : undefined,
  };
};

/**
 * Read a prior run's journal into a replay store. Throws when the file cannot
 * be read; an existing but useless journal shows up as `stats().loaded === 0`.
 */
export const loadJournal = (file: string, opts?: { retryFailed?: boolean }): ReplayStore => {
  const text = fs.readFileSync(file, "utf8");
  // `null` is a tombstone: a slot `retryFailed` emptied, kept so the calls
  // after it still line up with their results.
  const queues = new Map<string, Array<ReplayEntry | null>>();
  let loaded = 0;
  let skipped = 0;
  let served = 0;
  let closed = false;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (typeof raw !== "object" || raw === null) {
      skipped++;
      continue;
    }
    const entry = toEntry(raw as Record<string, unknown>);
    if (!entry) {
      // `started` lines are expected and not counted as damage.
      if ((raw as Record<string, unknown>).type !== "started") skipped++;
      continue;
    }
    const slot = !entry.ok && opts?.retryFailed ? null : entry;
    const queue = queues.get(entry.key);
    if (queue) queue.push(slot);
    else queues.set(entry.key, [slot]);
    if (slot) loaded++;
  }

  return {
    take: (key) => {
      if (closed) return undefined;
      const queue = queues.get(key);
      if (!queue || queue.length === 0) {
        closed = true;
        return undefined;
      }
      const hit = queue.shift();
      // Tombstone: this one call runs live, the rest of the journal still serves.
      if (!hit) return undefined;
      served++;
      return hit;
    },
    stats: () => ({ loaded, served, skipped, closed }),
  };
};
